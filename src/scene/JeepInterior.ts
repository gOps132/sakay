import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { disposeObject } from '../engine/Engine';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { Spring2, randRange } from '../engine/Spring';
import {
  buildCardReader,
  buildCeilingShell,
  buildFareBox,
  buildHammer,
  buildSignboard,
  buildStanchions,
  buildStepTrim,
  buildWheelWells,
  buildWindowFittings,
  paintCardReader,
  paintSignboard,
  ribbedFloor,
  type Kit,
} from './interior/CabinFixtures';
import { Strap, buildGrabHandles, coupleStraps, type HandleBuild } from './interior/GrabHandles';
import { PartBatch } from './interior/Parts';
import { createFilmMaterial, createRainGlassMaterial, type FilmUniforms, type RainUniforms } from '../shaders/windows';
import { CABIN } from './layout';
import { box, canvasTexture, createRimMaterial } from './materials';

export { Strap };

export interface InteriorLook {
  ledIntensity: number;
  ledColor: THREE.Color;
  rain: number;
  windshieldGlow: THREE.Color;
}

/** The Class 2 modern jeepney: shell, benches, rails, straps, cab and door. */
export class JeepInterior {
  readonly group = new THREE.Group();
  readonly straps: Strap[] = [];

  private readonly floorMaterial: THREE.MeshStandardMaterial;
  private readonly ledMaterial = new THREE.MeshStandardMaterial({ color: '#2b2520', emissive: '#ffd9a8' });
  private readonly ledLights: THREE.PointLight[] = [];
  private readonly rainPanes: THREE.Mesh[] = [];
  private readonly windshieldMaterial = new THREE.MeshBasicMaterial({
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  private doorHinge!: THREE.Group;
  private doorFold!: THREE.Group;
  private charm!: THREE.Group;
  private wheel!: THREE.Object3D;
  private signMaterial!: THREE.MeshStandardMaterial;
  private cardReaderTexture!: THREE.CanvasTexture;
  private readonly charmSwing = new Spring2(1.3, 0.06);

  private readonly shell = createRimMaterial({ color: '#d9d2c4', roughness: 0.65 }, 0.25);
  private readonly trim = createRimMaterial({ color: '#8f8a82', roughness: 0.55 }, 0.4);
  private readonly dark = createRimMaterial({ color: '#2b2a2c', roughness: 0.7 }, 0.5);
  private readonly steel = new THREE.MeshStandardMaterial({ color: '#c9c6be', metalness: 0.92, roughness: 0.36 });
  private readonly vinyl = createRimMaterial({ color: '#2f5b6e', roughness: 0.5 }, 0.5);

  constructor(film: FilmUniforms, rain: RainUniforms) {
    this.floorMaterial = ribbedFloor();
    this.buildShell();
    this.buildWindows(film, rain);
    this.buildBenches();
    const handles: HandleBuild = buildGrabHandles(this.group);
    this.straps.push(...handles.straps);
    const kit = this.kit();
    buildStanchions(this.group, kit, handles.hangerZ);
    buildCeilingShell(this.group, kit, this.ledMaterial);
    this.buildCeilingLights();
    buildWindowFittings(this.group, kit);
    buildHammer(this.group, kit);
    buildWheelWells(this.group);
    buildStepTrim(this.group);
    this.buildDoor();
    this.buildCab();
    this.signMaterial = buildSignboard(this.group, kit);
    this.cardReaderTexture = buildCardReader(this.group, kit);
    buildFareBox(this.group, kit);
    this.group.userData.semanticClass = 'cabin';
  }

  /** Repaints the overhead cabin signboard & card-reader LCD in place for the active route. */
  setRouteSign(code: string, name: string): void {
    if (this.signMaterial.map instanceof THREE.CanvasTexture) {
      paintSignboard(this.signMaterial.map, code, name);
    }
    paintCardReader(this.cardReaderTexture, code);
  }

  dispose(): void {
    disposeObject(this.group);
    this.group.removeFromParent();
  }

  step(dt: number, physics: JeepPhysics): void {
    for (const strap of this.straps) strap.step(dt, physics.inertiaX, physics.inertiaZ);
    coupleStraps(this.straps, dt);
    for (const strap of this.straps) strap.pose();
    this.charmSwing.step(dt, physics.inertiaX / 9.8, physics.inertiaZ / 9.8);
  }

  jolt(strength: number): void {
    for (const strap of this.straps) strap.jolt(strength);
    this.charmSwing.impulse(randRange(-1, 1) * strength, strength * 0.8);
  }

  update(physics: JeepPhysics, look: InteriorLook): void {
    const open = physics.doorOpen;
    this.doorHinge.rotation.y = -open * 1.45;
    this.doorFold.rotation.y = open * 2.82;
    this.charm.rotation.set(-this.charmSwing.y.value, 0, this.charmSwing.x.value);
    this.wheel.rotation.z = -physics.curve * 1.5 * Math.min(1, physics.speed / 2);

    this.ledMaterial.emissive.copy(look.ledColor);
    this.ledMaterial.emissiveIntensity = look.ledIntensity * 2.2;
    for (const light of this.ledLights) {
      light.color.copy(look.ledColor);
      light.intensity = look.ledIntensity * 0.95;
    }
    this.floorMaterial.roughness = 0.72 - look.rain * 0.52;
    for (const pane of this.rainPanes) pane.visible = look.rain > 0.01;
    this.windshieldMaterial.color.copy(look.windshieldGlow);
    this.signMaterial.emissiveIntensity = 0.35 + look.ledIntensity * 1.1;
  }

  private kit(): Kit {
    return { shell: this.shell, trim: this.trim, dark: this.dark, steel: this.steel, vinyl: this.vinyl };
  }

  private buildShell(): void {
    const { halfWidth: w, front, rear, nose, ceiling, sill, windowTop, doorFront, doorBack } = CABIN;
    const length = rear - nose;
    const midZ = (rear + nose) / 2;

    box(this.group, [w * 2 + 0.2, 0.08, length], [0, -0.04, midZ], this.floorMaterial);
    box(this.group, [w * 2 + 0.2, 0.08, length + 0.1], [0, ceiling + 0.04, midZ], this.shell);

    const wallX = w + 0.05;
    const wall = (side: 1 | -1, from: number, to: number) => {
      const size = to - from;
      const z = (from + to) / 2;
      box(this.group, [0.08, sill, size], [side * wallX, sill / 2, z], this.shell);
      box(this.group, [0.08, ceiling - windowTop, size], [side * wallX, (ceiling + windowTop) / 2, z], this.shell);
      // Sill ledge and window gasket.
      box(this.group, [0.14, 0.035, size], [side * (wallX - 0.02), sill, z], this.trim);
      box(this.group, [0.1, 0.03, size], [side * (wallX - 0.01), windowTop, z], this.dark);
    };
    wall(-1, nose, rear);
    wall(1, doorBack, rear);
    wall(1, nose, doorFront);
    box(this.group, [0.08, ceiling - 1.94, doorBack - doorFront], [wallX, (ceiling + 1.94) / 2, (doorFront + doorBack) / 2], this.shell);

    const pillar = (side: 1 | -1, z: number, width = 0.09) =>
      box(this.group, [0.09, windowTop - sill, width], [side * wallX, (windowTop + sill) / 2, z], this.dark);
    for (const z of [doorBack, -0.7, 0.5, 1.72, rear - 0.04]) pillar(1, z);
    for (const z of [front, -1.55, -0.35, 0.95, 2.1, rear - 0.04]) pillar(-1, z);
    pillar(1, doorFront);
    pillar(1, nose + 0.05);
    pillar(-1, nose + 0.05);

    // Rear wall with a back window.
    box(this.group, [w * 2, 1.1, 0.08], [0, 0.55, rear], this.shell);
    box(this.group, [w * 2, 0.34, 0.08], [0, ceiling - 0.17, rear], this.shell);
    for (const x of [-0.85, 0.85]) box(this.group, [0.42, 0.66, 0.08], [x, 1.43, rear], this.shell);
  }

  private buildWindows(film: FilmUniforms, rain: RainUniforms): void {
    const { halfWidth: w, sill, filmBottom, windowTop, doorBack, front, rear } = CABIN;
    const filmHeight = windowTop - filmBottom;
    const add = (side: 1 | -1, from: number, to: number) => {
      const length = to - from;
      const z = (from + to) / 2;
      const yaw = (-side * Math.PI) / 2;

      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(length, filmHeight), createFilmMaterial(length, filmHeight, film));
      mesh.position.set(side * (w + 0.06), filmBottom + filmHeight / 2, z);
      mesh.rotation.y = yaw;
      mesh.renderOrder = 2;
      this.group.add(mesh);

      const height = windowTop - sill;
      const pane = new THREE.Mesh(new THREE.PlaneGeometry(length, height), createRainGlassMaterial(length, height, rain));
      pane.position.set(side * (w + 0.045), sill + height / 2, z);
      pane.rotation.y = yaw;
      pane.renderOrder = 3;
      this.group.add(pane);
      this.rainPanes.push(pane);
    };
    add(1, doorBack, rear - 0.08);
    add(-1, front, rear - 0.08);
  }

  private buildBenches(): void {
    const { halfWidth: w, seatHeight, doorBack, front, rear } = CABIN;
    const batch = new PartBatch();
    const seam = createRimMaterial({ color: '#1d3a48', roughness: 0.6 }, 0.3);
    const paint = createRimMaterial({ color: '#8a857c', roughness: 0.5, metalness: 0.2 }, 0.5);
    const cushions = new Map<number, THREE.BufferGeometry[]>();
    const geometriesFor = (segment: number) => {
      let set = cushions.get(segment);
      if (!set) {
        set = [
          new RoundedBoxGeometry(0.43, 0.11, segment - 0.025, 4, 0.045),
          new RoundedBoxGeometry(0.09, 0.34, segment - 0.025, 4, 0.04),
          new THREE.CapsuleGeometry(0.036, segment - 0.13, 4, 10),
          new THREE.CapsuleGeometry(0.03, segment - 0.15, 4, 10),
        ];
        cushions.set(segment, set);
      }
      return set as [THREE.BufferGeometry, THREE.BufferGeometry, THREE.BufferGeometry, THREE.BufferGeometry];
    };
    const bench = (side: 1 | -1, from: number, to: number) => {
      const length = to - from;
      const z = (from + to) / 2;
      const segments = Math.max(1, Math.round(length / 1.15));
      const segment = length / segments;
      const [pan, back, lip, bolster] = geometriesFor(segment);
      for (let i = 0; i < segments; i++) {
        const sz = from + segment * (i + 0.5);
        batch.to(this.vinyl).add(pan, [side * (w - 0.23), seatHeight - 0.055, sz]);
        batch.to(this.vinyl).add(back, [side * (w - 0.035), 0.74, sz], [0, 0, -side * 0.06]);
        // Sculpted thigh bolster along the front lip, lumbar and shoulder bolsters on the back.
        batch.to(this.vinyl).add(lip, [side * (w - 0.43), seatHeight - 0.045, sz], [Math.PI / 2, 0, 0]);
        batch.to(this.vinyl).add(bolster, [side * (w - 0.1), 0.6, sz], [Math.PI / 2, 0, 0]);
        batch.to(this.vinyl).add(bolster, [side * (w - 0.1), 0.88, sz], [Math.PI / 2, 0, 0]);
        // Stitched, segmented pan and back.
        for (const t of [-1, 1]) {
          batch.to(seam, false).box([0.36, 0.003, 0.006], [side * (w - 0.23), seatHeight + 0.0005, sz + (t * segment) / 6]);
          batch.to(seam, false).box([0.006, 0.28, 0.006], [side * (w - 0.093), 0.74, sz + (t * segment) / 6]);
        }
      }
      // Painted metal seat-frame skirt with a dark kick rail.
      batch.to(paint).box([0.3, seatHeight - 0.15, length], [side * (w - 0.17), (seatHeight - 0.15) / 2 + 0.07, z]);
      batch.to(this.dark).box([0.3, 0.07, length], [side * (w - 0.17), 0.035, z]);
    };
    bench(1, doorBack + 0.08, rear - 0.06);
    bench(-1, front + 0.5, rear - 0.06);
    batch.flush(this.group, 'bench');
  }

  private buildCeilingLights(): void {
    for (const z of [-1.4, 1.2]) {
      const light = new THREE.PointLight('#ffd9a8', 0.2, 4.5, 1.6);
      light.position.set(0, CABIN.ceiling - 0.14, z);
      this.ledLights.push(light);
      this.group.add(light);
    }
  }

  private buildDoor(): void {
    const { halfWidth: w, doorFront, doorBack } = CABIN;
    const width = (doorBack - doorFront) / 2;
    const glass = new THREE.MeshStandardMaterial({
      color: '#8fb0b8',
      roughness: 0.12,
      metalness: 0.2,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const panel = (parent: THREE.Group) => {
      const height = 1.9;
      for (const z of [0.018, width - 0.018]) box(parent, [0.035, height, 0.036], [0, height / 2, z], this.dark);
      for (const y of [0.04, 0.7, height - 0.02]) box(parent, [0.035, 0.07, width], [0, y, width / 2], this.dark);
      box(parent, [0.022, 0.62, width - 0.05], [0, 0.37, width / 2], this.trim);
      box(parent, [0.008, height - 0.78, width - 0.05], [0, 0.74 + (height - 0.78) / 2, width / 2], glass, false);
    };
    this.doorHinge = new THREE.Group();
    this.doorHinge.position.set(w + 0.04, 0, doorFront);
    panel(this.doorHinge);
    this.doorFold = new THREE.Group();
    this.doorFold.position.z = width;
    panel(this.doorFold);
    this.doorHinge.add(this.doorFold);
    this.group.add(this.doorHinge);

    // Entry step and the pneumatic cylinder housing.
    box(this.group, [0.34, 0.08, width * 2], [w + 0.24, -0.34, (doorFront + doorBack) / 2], this.dark);
    box(this.group, [0.12, 0.09, width * 1.6], [w - 0.03, 1.99, (doorFront + doorBack) / 2], this.trim);
  }

  private buildCab(): void {
    const { nose, halfWidth: w, ceiling } = CABIN;
    box(this.group, [w * 2, 0.92, 0.1], [0, 0.46, nose], this.shell);
    box(this.group, [w * 2, ceiling - 1.88, 0.1], [0, (ceiling + 1.88) / 2, nose], this.dark);
    box(this.group, [0.05, 0.96, 0.06], [0.05, 1.4, nose], this.dark);

    const dash = new THREE.Mesh(new RoundedBoxGeometry(w * 2 - 0.1, 0.18, 0.42, 3, 0.07), this.dark);
    dash.position.set(0, 0.88, nose + 0.24);
    dash.receiveShadow = true;
    this.group.add(dash);

    this.windshieldMaterial.map = windshieldTexture();
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(w * 2, 0.96), this.windshieldMaterial);
    glow.position.set(0, 1.4, nose + 0.06);
    glow.renderOrder = 4;
    this.group.add(glow);

    const column = new THREE.Group();
    column.position.set(-0.55, 0.99, -3.73);
    column.rotation.x = -0.55;
    this.wheel = new THREE.Group();
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.022, 12, 40), this.dark);
    rim.castShadow = true;
    this.wheel.add(rim);
    for (const angle of [0, 2.2, -2.2]) {
      const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.2, 0.014), this.dark);
      spoke.position.set(Math.sin(angle) * -0.1, Math.cos(angle) * -0.1, 0);
      spoke.rotation.z = angle + Math.PI;
      this.wheel.add(spoke);
    }
    column.add(this.wheel);
    this.group.add(column);

    // Driver seat.
    box(this.group, [0.46, 0.12, 0.42], [-0.55, 0.46, -3.28], this.vinyl);
    box(this.group, [0.46, 0.6, 0.1], [-0.55, 0.82, -3.04], this.vinyl);
    box(this.group, [0.12, 0.4, 0.12], [-0.55, 0.2, -3.25], this.dark);

    // Charm swinging above the windshield.
    this.charm = new THREE.Group();
    this.charm.position.set(-0.2, 1.88, nose + 0.18);
    box(this.charm, [0.003, 0.2, 0.003], [0, -0.1, 0], this.dark, false);
    const bead = new THREE.Mesh(new THREE.SphereGeometry(0.024, 20, 14), createRimMaterial({ color: '#d33a2c' }, 1.5));
    bead.position.y = -0.21;
    const tassel = new THREE.Mesh(new THREE.ConeGeometry(0.022, 0.09, 14), createRimMaterial({ color: '#f0b43c' }, 1.5));
    tassel.position.y = -0.275;
    this.charm.add(bead, tassel);
    this.group.add(this.charm);
  }
}

function windshieldTexture(): THREE.CanvasTexture {
  return canvasTexture(256, 128, (ctx) => {
    const gradient = ctx.createLinearGradient(0, 0, 0, 128);
    gradient.addColorStop(0, '#ffffff');
    gradient.addColorStop(0.6, '#8a8a8a');
    gradient.addColorStop(1, '#202020');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 256, 128);
    ctx.globalCompositeOperation = 'multiply';
    ctx.translate(128, 64);
    ctx.rotate(-0.35);
    const streak = ctx.createLinearGradient(-100, 0, 100, 0);
    streak.addColorStop(0, '#999999');
    streak.addColorStop(0.5, '#ffffff');
    streak.addColorStop(1, '#999999');
    ctx.fillStyle = streak;
    ctx.fillRect(-200, -140, 400, 280);
  });
}

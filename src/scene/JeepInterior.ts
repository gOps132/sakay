import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { disposeObject } from '../engine/Engine';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { Spring2, randRange } from '../engine/Spring';
import { createFilmMaterial, createRainGlassMaterial, type FilmUniforms, type RainUniforms } from '../shaders/windows';
import { CABIN } from './layout';
import { box, canvasTexture, createRimMaterial } from './materials';

const STRAP_LENGTH = 0.27;
const Y_UP = new THREE.Vector3(0, 1, 0);

/** One hanging grab strap, a 2D pendulum. */
export class Strap {
  readonly pivot = new THREE.Group();
  /** Someone is holding on: the strap follows the body instead of swinging free. */
  held = false;
  private readonly swing: Spring2;

  constructor(readonly x: number, readonly z: number) {
    this.pivot.position.set(x, CABIN.strapRailY, z);
    this.swing = new Spring2(randRange(0.86, 1.02), 0.07);
  }

  step(dt: number, inertiaX: number, inertiaZ: number): void {
    const damping = this.held ? 0.7 : 0.07;
    const frequency = this.held ? 1.4 : 0.94;
    this.swing.x.tune(frequency, damping);
    this.swing.y.tune(frequency, damping);
    const gain = this.held ? 0.5 : 1;
    this.swing.step(dt, (inertiaX / 9.8) * gain, (inertiaZ / 9.8) * gain);
    this.pivot.rotation.set(-this.swing.y.value, 0, this.swing.x.value);
  }

  jolt(strength: number): void {
    if (this.held) return;
    this.swing.impulse(randRange(-0.5, 0.5) * strength, randRange(-0.7, 0.7) * strength);
  }

  /** World position of the hand grip. */
  grip(out: THREE.Vector3): THREE.Vector3 {
    out.set(0, -STRAP_LENGTH - 0.02, 0);
    out.applyEuler(this.pivot.rotation);
    return out.add(this.pivot.position);
  }
}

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
  private readonly charmSwing = new Spring2(1.3, 0.06);

  private readonly shell = createRimMaterial({ color: '#d9d2c4', roughness: 0.65 }, 0.25);
  private readonly trim = createRimMaterial({ color: '#8f8a82', roughness: 0.55 }, 0.4);
  private readonly dark = createRimMaterial({ color: '#2b2a2c', roughness: 0.7 }, 0.5);
  private readonly steel = new THREE.MeshStandardMaterial({ color: '#c9c6be', metalness: 0.92, roughness: 0.36 });
  private readonly vinyl = createRimMaterial({ color: '#2f5b6e', roughness: 0.5 }, 0.5);

  constructor(film: FilmUniforms, rain: RainUniforms) {
    this.floorMaterial = new THREE.MeshStandardMaterial({ map: floorTexture(), roughness: 0.72, metalness: 0.05 });
    this.buildShell();
    this.buildWindows(film, rain);
    this.buildBenches();
    this.buildRails();
    this.buildStraps();
    this.buildCeiling();
    this.buildHammer();
    this.buildDoor();
    this.buildCab();
  }

  dispose(): void {
    disposeObject(this.group);
    this.group.removeFromParent();
  }

  step(dt: number, physics: JeepPhysics): void {
    for (const strap of this.straps) strap.step(dt, physics.inertiaX, physics.inertiaZ);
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

      // Slim mullion where the film meets clear glass.
      box(this.group, [0.03, 0.018, length], [side * (w + 0.05), filmBottom, z], this.dark, false);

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
    const bench = (side: 1 | -1, from: number, to: number) => {
      const length = to - from;
      const z = (from + to) / 2;
      const segments = Math.max(1, Math.round(length / 1.15));
      const segment = length / segments;
      for (let i = 0; i < segments; i++) {
        const sz = from + segment * (i + 0.5);
        const cushion = new THREE.Mesh(new RoundedBoxGeometry(0.43, 0.11, segment - 0.025, 4, 0.045), this.vinyl);
        cushion.position.set(side * (w - 0.23), seatHeight - 0.055, sz);
        cushion.castShadow = cushion.receiveShadow = true;
        const back = new THREE.Mesh(new RoundedBoxGeometry(0.09, 0.34, segment - 0.025, 4, 0.04), this.vinyl);
        back.position.set(side * (w - 0.035), 0.74, sz);
        back.rotation.z = -side * 0.06;
        back.castShadow = back.receiveShadow = true;
        this.group.add(cushion, back);
      }
      box(this.group, [0.3, seatHeight - 0.11, length], [side * (w - 0.17), (seatHeight - 0.11) / 2, z], this.dark);
    };
    bench(1, doorBack + 0.08, rear - 0.06);
    bench(-1, front + 0.5, rear - 0.06);
  }

  private tube(from: THREE.Vector3Tuple, to: THREE.Vector3Tuple, radius = 0.017): void {
    const a = new THREE.Vector3(...from);
    const b = new THREE.Vector3(...to);
    const direction = b.clone().sub(a);
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, direction.length(), 14), this.steel);
    mesh.position.copy(a).addScaledVector(direction, 0.5);
    mesh.quaternion.setFromUnitVectors(Y_UP, direction.normalize());
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  private buildRails(): void {
    const { ceiling, strapRailX, strapRailY, rear, front, doorBack } = CABIN;
    for (const side of [-1, 1]) {
      const x = side * strapRailX;
      this.tube([x, strapRailY, front + 0.2], [x, strapRailY, rear - 0.1]);
      for (const z of [front + 0.2, -1.1, 0.45, 1.7, rear - 0.1]) this.tube([x, strapRailY, z], [x, ceiling, z], 0.012);
    }
    // Floor-to-ceiling poles at bench ends.
    const poles: [number, number][] = [
      [0.6, doorBack + 0.02],
      [0.6, -0.68],
      [0.6, rear - 0.12],
      [-0.58, front + 0.42],
      [-0.6, rear - 0.12],
    ];
    for (const [x, z] of poles) this.tube([x, 0, z], [x, ceiling, z], 0.019);
    // Low grab bar across the cab partition.
    this.tube([-1.02, 1.05, front], [-0.22, 1.05, front]);
    this.tube([-0.22, 0, front], [-0.22, ceiling, front]);
  }

  private buildStraps(): void {
    const { strapRailX } = CABIN;
    const band = createRimMaterial({ color: '#c9c3b4', roughness: 0.6, transparent: true, opacity: 0.82 }, 1.4);
    const grip = createRimMaterial({ color: '#efe7d4', roughness: 0.35, transparent: true, opacity: 0.88 }, 1.8);
    const ads = [
      adTexture('#f6c9b8', 'AMPING', 'ride safe'),
      adTexture('#bfe0d2', 'KAPE TA', 'bag-ong timpla'),
      adTexture('#c9d6f2', 'SALAMAT', 'balik-balik'),
      adTexture('#f4e2a8', 'SAKAY NA', 'maayong biyahe'),
    ].map((map) => new THREE.MeshStandardMaterial({ map, roughness: 0.5, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: 0.12, side: THREE.DoubleSide }));

    const bandGeometry = new THREE.BoxGeometry(0.028, STRAP_LENGTH - 0.05, 0.006);
    const ringGeometry = new THREE.TorusGeometry(0.05, 0.011, 10, 28);
    const adGeometry = new RoundedBoxGeometry(0.014, 0.1, 0.078, 2, 0.006);

    let index = 0;
    for (const side of [-1, 1]) {
      for (let z = -2.25 + (side > 0 ? 0.55 : 0.28); z <= 2.55; z += 0.54) {
        const strap = new Strap(side * strapRailX, z);
        const strapBand = new THREE.Mesh(bandGeometry, band);
        strapBand.position.y = -(STRAP_LENGTH - 0.05) / 2;
        const ring = new THREE.Mesh(ringGeometry, grip);
        ring.position.y = -STRAP_LENGTH - 0.002;
        ring.rotation.y = Math.PI / 2;
        ring.castShadow = true;
        strap.pivot.add(strapBand, ring);
        if (index % 2 === 0) {
          const ad = new THREE.Mesh(adGeometry, ads[(index / 2) % ads.length]!);
          ad.position.y = -0.13;
          strap.pivot.add(ad);
        }
        index++;
        this.straps.push(strap);
        this.group.add(strap.pivot);
      }
    }
  }

  private buildCeiling(): void {
    const { ceiling, rear, front, halfWidth: w } = CABIN;
    const length = rear - front - 0.2;
    const midZ = (rear + front) / 2;
    const duct = createRimMaterial({ color: '#cfc8ba', roughness: 0.55 }, 0.2);
    const ventGeometry = new THREE.BoxGeometry(0.008, 0.07, 0.24);
    const slatGeometry = new THREE.BoxGeometry(0.012, 0.007, 0.22);
    for (const side of [-1, 1]) {
      const body = new THREE.Mesh(new RoundedBoxGeometry(0.34, 0.15, length, 3, 0.06), duct);
      body.position.set(side * (w - 0.2), ceiling - 0.08, midZ);
      body.receiveShadow = true;
      this.group.add(body);
      for (let z = front + 0.55; z < rear - 0.3; z += 0.72) {
        const vent = new THREE.Mesh(ventGeometry, this.dark);
        vent.position.set(side * (w - 0.372), ceiling - 0.085, z);
        this.group.add(vent);
        for (let k = -2; k <= 2; k++) {
          const slat = new THREE.Mesh(slatGeometry, this.trim);
          slat.position.set(side * (w - 0.377), ceiling - 0.085 + k * 0.014, z);
          this.group.add(slat);
        }
      }
    }
    for (const x of [-0.14, 0.14]) {
      const strip = new THREE.Mesh(new RoundedBoxGeometry(0.055, 0.02, length - 0.3, 2, 0.008), this.ledMaterial);
      strip.position.set(x, ceiling - 0.008, midZ);
      this.group.add(strip);
    }
    for (const z of [-1.4, 1.2]) {
      const light = new THREE.PointLight('#ffd9a8', 0.2, 4.5, 1.6);
      light.position.set(0, ceiling - 0.14, z);
      this.ledLights.push(light);
      this.group.add(light);
    }
  }

  private buildHammer(): void {
    const red = createRimMaterial({ color: '#c4231b', roughness: 0.35, emissive: '#3a0502' }, 0.8);
    const holder = new THREE.Group();
    holder.position.set(CABIN.halfWidth - 0.005, 1.5, 0.5);
    box(holder, [0.018, 0.2, 0.075], [0, 0, 0], this.shell, false);
    box(holder, [0.03, 0.13, 0.028], [-0.022, -0.02, 0], red, false);
    box(holder, [0.034, 0.034, 0.085], [-0.024, 0.055, 0], red, false);
    for (const z of [-0.05, 0.05]) {
      const tip = new THREE.Mesh(new THREE.ConeGeometry(0.012, 0.028, 10), this.steel);
      tip.rotation.x = (Math.sign(z) * Math.PI) / 2;
      tip.position.set(-0.024, 0.055, z);
      holder.add(tip);
    }
    this.group.add(holder);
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

    // Fare box and card reader by the door.
    const fare = new THREE.Mesh(new RoundedBoxGeometry(0.2, 0.26, 0.18, 3, 0.025), this.trim);
    fare.position.set(0.42, 0.98, -2.92);
    fare.castShadow = true;
    this.group.add(fare);
    this.tube([0.42, 0, -2.92], [0.42, 0.86, -2.92], 0.022);
    const readerLight = new THREE.MeshStandardMaterial({ color: '#0c1512', emissive: '#5cffb0', emissiveIntensity: 1.4 });
    box(this.group, [0.1, 0.006, 0.07], [0.42, 1.114, -2.9], readerLight, false);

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

function floorTexture(): THREE.CanvasTexture {
  const texture = canvasTexture(256, 256, (ctx) => {
    ctx.fillStyle = '#6d655c';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 2600; i++) {
      ctx.fillStyle = Math.random() > 0.5 ? 'rgba(255,240,220,0.14)' : 'rgba(20,14,10,0.22)';
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
    }
  });
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(2, 7);
  return texture;
}

function adTexture(background: string, title: string, subtitle: string): THREE.CanvasTexture {
  return canvasTexture(160, 204, (ctx) => {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, 160, 204);
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.beginPath();
    ctx.arc(80, 66, 40, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#4a3b34';
    ctx.textAlign = 'center';
    ctx.font = '700 27px system-ui, sans-serif';
    ctx.fillText(title, 80, 148);
    ctx.font = '400 15px system-ui, sans-serif';
    ctx.fillText(subtitle, 80, 174);
  });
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

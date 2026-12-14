import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { CABIN } from '../layout';
import { canvasTexture, createRimMaterial } from '../materials';
import { PartBatch, lathe } from './Parts';

export interface Kit {
  shell: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  dark: THREE.MeshStandardMaterial;
  steel: THREE.MeshStandardMaterial;
  vinyl: THREE.MeshStandardMaterial;
}

/** Radial inset of the moulded side coves. */
const COVE = 0.34;
const COVE_START = CABIN.windowTop + 0.03;
const CROWN_DEPTH = 0.045;

/** Point and room-facing normal on a side cove's curve, for placing vents on it. */
function covePoint(side: 1 | -1, t: number): { x: number; y: number; angle: number } {
  const x0 = side * (CABIN.halfWidth + 0.01);
  const x1 = side * (CABIN.halfWidth - COVE);
  const y0 = COVE_START;
  const y2 = CABIN.ceiling;
  // Quadratic Bezier (x0,y0) -> (x1,y0) -> (x1,y2).
  const u = 1 - t;
  const x = u * u * x0 + 2 * u * t * x1 + t * t * x1;
  const y = u * u * y0 + 2 * u * t * y0 + t * t * y2;
  const tx = 2 * u * (x1 - x0);
  const ty = 2 * t * (y2 - y0);
  let nx = ty;
  let ny = -tx;
  // Pick the normal that faces down and toward the aisle.
  if (nx * -side + ny * -1 < 0) {
    nx = -nx;
    ny = -ny;
  }
  return { x, y, angle: Math.atan2(ny, nx) };
}

/** Moulded cream fibreglass ceiling: twin side coves and a gentle centre crown. */
export function buildCeilingShell(parent: THREE.Object3D, kit: Kit, ledMaterial: THREE.Material): THREE.Material {
  const { ceiling, halfWidth: w, nose, rear, front } = CABIN;
  const cream = createRimMaterial({ color: '#e9e0cc', roughness: 0.5 }, 0.45);
  const batch = new PartBatch();

  const coveLength = rear - 0.04 - (nose + 0.05);
  for (const side of [-1, 1] as const) {
    const shape = new THREE.Shape();
    shape.moveTo(side * (w + 0.01), COVE_START);
    shape.quadraticCurveTo(side * (w - COVE), COVE_START, side * (w - COVE), ceiling);
    shape.lineTo(side * (w - COVE), ceiling + 0.03);
    shape.lineTo(side * (w + 0.01), ceiling + 0.03);
    const cove = new THREE.ExtrudeGeometry(shape, { depth: coveLength, bevelEnabled: false, curveSegments: 18 });
    cove.translate(0, 0, nose + 0.05);
    batch.to(cream).add(cove);
    // Slim trim line where the cove meets the window header.
    batch.to(kit.dark, false).box([0.03, 0.012, coveLength], [side * (w + 0.0), COVE_START - 0.006, (nose + 0.05 + rear - 0.04) / 2]);
  }

  // Centre crown: a shallow arch lowering to CROWN_DEPTH on the centreline.
  const a = w - COVE;
  const crown = new THREE.Shape();
  crown.moveTo(-a, ceiling + 0.03);
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const x = -a + (2 * a * i) / steps;
    crown.lineTo(x, ceiling - CROWN_DEPTH * (1 - (x / a) ** 2));
  }
  crown.lineTo(a, ceiling + 0.03);
  const length = rear - 0.04 - (front - 0.02);
  const crownGeometry = new THREE.ExtrudeGeometry(crown, { depth: length, bevelEnabled: false });
  crownGeometry.translate(0, 0, front - 0.02);
  batch.to(cream).add(crownGeometry);

  // Recessed slatted louver grilles in the cove, and round swivel nozzles above them.
  const louverFrame = new THREE.BoxGeometry(0.012, 0.085, 0.5);
  const slat = new THREE.BoxGeometry(0.005, 0.006, 0.46);
  const bezel = new THREE.TorusGeometry(0.036, 0.0065, 8, 24);
  const housing = new THREE.CylinderGeometry(0.033, 0.033, 0.02, 20);
  const ball = new THREE.SphereGeometry(0.025, 14, 10);
  const fin = new THREE.BoxGeometry(0.008, 0.0035, 0.05);
  const base = new THREE.Matrix4();
  const euler = new THREE.Euler();
  const place = (side: 1 | -1, t: number, z: number, build: (b: THREE.Matrix4) => void) => {
    const p = covePoint(side, t);
    base.makeRotationFromEuler(euler.set(0, 0, p.angle));
    base.setPosition(p.x, p.y, z);
    build(base);
  };
  for (const side of [-1, 1] as const) {
    for (let z = -2.2; z < rear - 0.5; z += 0.95) {
      place(side, 0.3, z, (b) => {
        batch.to(kit.dark, false).addIn(b, louverFrame, [-0.003, 0, 0]);
        for (let k = -2; k <= 2; k++) batch.to(kit.trim, false).addIn(b, slat, [0.004, k * 0.014, 0], [0, 0, 0.5]);
      });
    }
    for (let z = -1.725; z < rear - 0.5; z += 0.95) {
      place(side, 0.74, z, (b) => {
        batch.to(kit.trim, false).addIn(b, bezel, [0, 0, 0], [0, Math.PI / 2, 0]);
        batch.to(kit.dark, false).addIn(b, housing, [-0.004, 0, 0], [0, 0, Math.PI / 2]);
        batch.to(kit.shell, false).addIn(b, ball, [-0.004, 0, 0]);
        for (let k = -1; k <= 1; k++) batch.to(kit.dark, false).addIn(b, fin, [0.012, k * 0.011, 0], [0, 0, 0.45]);
      });
    }
  }

  // Warm LED strips set into the crown.
  const strip = new RoundedBoxGeometry(0.055, 0.02, length - 0.3, 2, 0.008);
  for (const x of [-0.14, 0.14]) {
    const mesh = new THREE.Mesh(strip, ledMaterial);
    mesh.position.set(x, ceiling - CROWN_DEPTH - 0.004, (rear + front) / 2);
    parent.add(mesh);
  }
  batch.flush(parent, 'ceiling');
  return cream;
}

/** Slim gaskets, transom bars, emergency exit latches and sash locks on both window lines. */
export function buildWindowFittings(parent: THREE.Object3D, kit: Kit): void {
  const { halfWidth: w, sill, windowTop, filmBottom, doorBack, front, rear } = CABIN;
  const batch = new PartBatch();
  const rubber = createRimMaterial({ color: '#171617', roughness: 0.9 }, 0.3);
  const red = createRimMaterial({ color: '#c4231b', roughness: 0.4, emissive: '#3a0502' }, 1);
  const plate = new THREE.BoxGeometry(0.012, 0.07, 0.045);
  const lever = new THREE.BoxGeometry(0.016, 0.052, 0.016);
  const ring = new THREE.TorusGeometry(0.009, 0.0028, 6, 12);
  const lockBody = new THREE.BoxGeometry(0.026, 0.02, 0.05);
  const lockKnob = new THREE.CylinderGeometry(0.008, 0.008, 0.016, 10);

  const pillars: Record<'-1' | '1', number[]> = {
    '1': [doorBack, -0.7, 0.5, 1.72, rear - 0.04],
    '-1': [front, -1.55, -0.35, 0.95, 2.1, rear - 0.04],
  };
  for (const side of [-1, 1] as const) {
    const zs = pillars[String(side) as '-1' | '1'];
    const from = side > 0 ? doorBack : front;
    const to = rear - 0.08;
    // Horizontal transom where the film meets clear glass, and rubber gaskets top and bottom.
    batch.to(kit.dark, false).box([0.045, 0.03, to - from], [side * (w + 0.035), filmBottom, (from + to) / 2]);
    for (const y of [windowTop - 0.012, sill + 0.012]) {
      batch.to(rubber, false).box([0.03, 0.016, to - from], [side * (w + 0.03), y, (from + to) / 2]);
    }
    for (const z of zs) {
      for (const dz of [-0.05, 0.05]) {
        batch.to(rubber, false).box([0.03, windowTop - sill, 0.012], [side * (w + 0.03), (windowTop + sill) / 2, z + dz]);
      }
    }
    for (const z of zs.slice(1, -1)) {
      // Emergency exit latch on the frame beside each pillar, with a red release lever.
      if (side > 0 && Math.abs(z - 0.5) < 0.2) continue;
      const lz = z + 0.07;
      const x = side * (w - 0.004);
      batch.to(kit.steel, false).add(plate, [x, 1.24, lz]);
      batch.to(red, false).add(lever, [x - side * 0.012, 1.24, lz], [0, 0, side * 0.1]);
      batch.to(red, false).add(ring, [x - side * 0.02, 1.208, lz], [0, Math.PI / 2, 0]);
      // Sliding-sash lock on the sill.
      const sz = z + 0.4;
      batch.to(kit.steel, false).add(lockBody, [side * (w - 0.015), sill + 0.03, sz]);
      batch.to(kit.dark, false).add(lockKnob, [side * (w - 0.015), sill + 0.047, sz]);
    }
  }
  batch.flush(parent, 'window-fittings');
}

/** Pillar-mounted red glass-breaker hammer on the +X window pillar, at shoulder height. */
export function buildHammer(parent: THREE.Object3D, kit: Kit): void {
  const red = createRimMaterial(
    { color: '#c4231b', roughness: 0.3, emissive: '#4a0803', transparent: true, opacity: 0.9 },
    1.6,
  );
  const holder = new THREE.Group();
  holder.name = 'hammer';
  holder.position.set(CABIN.halfWidth - 0.002, 1.5, 0.5);
  const batch = new PartBatch();
  const x = -0.03;
  batch.to(kit.dark, false).add(new RoundedBoxGeometry(0.014, 0.25, 0.08, 2, 0.004));
  // Cradle blocks, and the retention clip as a partial band round the grip.
  batch.to(kit.steel, false).box([0.03, 0.012, 0.04], [-0.014, -0.075, 0]).box([0.03, 0.012, 0.04], [-0.014, 0.02, 0]);
  batch.to(kit.steel, false).add(new THREE.TorusGeometry(0.0155, 0.0032, 8, 18, Math.PI * 1.55), [x, -0.03, 0], [Math.PI / 2, 0, -0.4]);
  // Contoured ergonomic grip with finger ridges.
  const grip = lathe([
    [0, -0.1],
    [0.0095, -0.098],
    [0.0128, -0.088],
    [0.0118, -0.07],
    [0.0132, -0.056],
    [0.0118, -0.042],
    [0.0132, -0.028],
    [0.0118, -0.014],
    [0.0128, 0.0],
    [0.0135, 0.03],
    [0.0128, 0.05],
    [0, 0.054],
  ]);
  batch.to(red, false).add(grip, [x, 0, 0]);
  // Moulded head with two steel pointed strikers.
  batch.to(red, false).add(new RoundedBoxGeometry(0.03, 0.034, 0.1, 3, 0.01), [x, 0.07, 0]);
  const tip = new THREE.ConeGeometry(0.0125, 0.034, 10);
  batch.to(kit.steel, false).add(tip, [x, 0.07, 0.066], [Math.PI / 2, 0, 0]).add(tip, [x, 0.07, -0.066], [-Math.PI / 2, 0, 0]);
  batch.flush(holder, 'hammer');

  const decal = new THREE.Mesh(
    new THREE.PlaneGeometry(0.07, 0.02),
    new THREE.MeshStandardMaterial({
      map: canvasTexture(256, 72, (ctx) => {
        ctx.fillStyle = '#c4231b';
        ctx.fillRect(0, 0, 256, 72);
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.font = '800 38px system-ui, sans-serif';
        ctx.fillText('EMERGENCY', 128, 52, 236);
      }),
      roughness: 0.6,
    }),
  );
  decal.rotation.y = -Math.PI / 2;
  decal.position.set(-0.0075, -0.1, 0);
  holder.add(decal);
  parent.add(holder);
}

/** Procedural ribbed anti-slip rubber: colour, plus one greyscale relief shared by bump and roughness. */
export function ribbedFloor(): THREE.MeshStandardMaterial {
  const pitch = 16;
  const relief = canvasTexture(128, 64, (ctx) => {
    ctx.fillStyle = '#9a9a9a';
    ctx.fillRect(0, 0, 128, 64);
    for (let x = 0; x < 128; x += pitch) {
      const gradient = ctx.createLinearGradient(x, 0, x + pitch, 0);
      gradient.addColorStop(0, '#9a9a9a');
      gradient.addColorStop(0.3, '#f2f2f2');
      gradient.addColorStop(0.7, '#f2f2f2');
      gradient.addColorStop(1, '#9a9a9a');
      ctx.fillStyle = gradient;
      ctx.fillRect(x, 0, pitch, 64);
    }
    for (let i = 0; i < 260; i++) {
      ctx.fillStyle = Math.random() > 0.5 ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.2)';
      ctx.fillRect(Math.random() * 128, Math.random() * 64, 1, 2);
    }
  });
  relief.colorSpace = THREE.NoColorSpace;
  const color = canvasTexture(128, 64, (ctx) => {
    ctx.fillStyle = '#4b4640';
    ctx.fillRect(0, 0, 128, 64);
    for (let x = 0; x < 128; x += pitch) {
      const gradient = ctx.createLinearGradient(x, 0, x + pitch, 0);
      gradient.addColorStop(0, '#544f48');
      gradient.addColorStop(0.3, '#6a645b');
      gradient.addColorStop(0.7, '#6a645b');
      gradient.addColorStop(1, '#544f48');
      ctx.fillStyle = gradient;
      ctx.fillRect(x, 0, pitch, 64);
    }
    for (let i = 0; i < 400; i++) {
      ctx.fillStyle = Math.random() > 0.5 ? 'rgba(255,240,220,0.1)' : 'rgba(10,8,6,0.18)';
      ctx.fillRect(Math.random() * 128, Math.random() * 64, 1, 2);
    }
  });
  for (const texture of [relief, color]) {
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(16, 14);
    texture.anisotropy = 8;
  }
  return new THREE.MeshStandardMaterial({
    map: color,
    bumpMap: relief,
    bumpScale: 0.9,
    roughnessMap: relief,
    roughness: 0.72,
    metalness: 0.04,
  });
}

/** Brushed-aluminium threshold and yellow safety nosing along the front entry stepwell. */
export function buildStepTrim(parent: THREE.Object3D): void {
  const { halfWidth: w, doorFront, doorBack } = CABIN;
  const mid = (doorFront + doorBack) / 2;
  const span = doorBack - doorFront;
  const aluminium = new THREE.MeshStandardMaterial({ color: '#b9bcc0', metalness: 0.9, roughness: 0.48 });
  const yellow = createRimMaterial({ color: '#f2b705', roughness: 0.5, emissive: '#2a2000' }, 0.8);
  const batch = new PartBatch();
  batch.to(aluminium, false).box([0.07, 0.012, span], [w + 0.03, 0.004, mid]);
  for (let z = doorFront + 0.06; z < doorBack - 0.04; z += 0.04) batch.to(aluminium, false).box([0.06, 0.004, 0.008], [w + 0.03, 0.012, z]);
  batch.to(yellow, false).box([0.05, 0.012, span], [w + 0.4, -0.294, mid]);
  batch.flush(parent, 'step-trim');
}

/** Stainless stanchions: flanged mounts, T and elbow fittings, and an entry assist bar. */
export function buildStanchions(parent: THREE.Object3D, kit: Kit, hangerZ: Record<'-1' | '1', number[]>): void {
  const { ceiling, strapRailX, strapRailY, rear, front, doorBack, halfWidth: w } = CABIN;
  const batch = new PartBatch();
  const steel = batch.to(kit.steel);
  const radius = 0.017;
  const flange = new THREE.CylinderGeometry(0.04, 0.045, 0.012, 20);
  const collar = new THREE.CylinderGeometry(0.026, 0.03, 0.026, 18);
  const joint = new THREE.SphereGeometry(0.0215, 14, 10);
  const mount = (x: number, z: number, y: number, up: 1 | -1) => {
    steel.add(flange, [x, y, z]);
    steel.add(collar, [x, y + up * 0.016, z]);
  };
  const crownBottom = (x: number) => ceiling - CROWN_DEPTH * Math.max(0, 1 - (x / (w - COVE)) ** 2);

  for (const side of [-1, 1] as const) {
    const x = side * strapRailX;
    steel.tube([x, strapRailY, front + 0.2], [x, strapRailY, rear - 0.1], radius);
    // Rounded rail ends.
    steel.add(joint, [x, strapRailY, front + 0.2]).add(joint, [x, strapRailY, rear - 0.1]);
    for (const z of hangerZ[String(side) as '-1' | '1']) {
      const top = crownBottom(x);
      steel.tube([x, strapRailY, z], [x, top, z], 0.012);
      steel.add(joint, [x, strapRailY, z], [0, 0, 0], 0.85);
      mount(x, z, top - 0.006, -1);
    }
  }

  // Floor-to-ceiling poles at the bench ends, each joined to its rail with a curved elbow.
  const poles: [number, number][] = [
    [0.6, doorBack + 0.02],
    [0.6, -0.68],
    [0.6, rear - 0.12],
    [-0.58, front + 0.42],
    [-0.6, rear - 0.12],
  ];
  for (const [x, z] of poles) {
    const top = crownBottom(x);
    steel.tube([x, 0.012, z], [x, top, z], 0.019);
    mount(x, z, 0.006, 1);
    mount(x, z, top - 0.006, -1);
    const s = Math.sign(x);
    const rx = s * strapRailX;
    steel.curve(
      [
        [x, strapRailY - 0.26, z],
        [x, strapRailY - 0.08, z],
        [x - s * 0.03, strapRailY, z],
        [rx + s * 0.05, strapRailY, z],
        [rx, strapRailY, z],
      ],
      radius * 0.9,
    );
    steel.add(joint, [rx, strapRailY, z]);
  }

  // Low grab bar across the cab partition on a floor-to-ceiling post.
  steel.tube([-1.02, 1.05, front], [-0.22, 1.05, front], radius);
  steel.tube([-0.22, 0.012, front], [-0.22, crownBottom(-0.22), front], 0.019);
  mount(-0.22, front, 0.006, 1);
  mount(-0.22, front, crownBottom(-0.22) - 0.006, -1);
  steel.add(joint, [-0.22, 1.05, front]);

  // Entry assist bar on the door jamb, curving down into the stepwell.
  const z = doorBack + 0.07;
  steel.curve(
    [
      [w - 0.07, 1.38, z],
      [w - 0.07, 0.9, z],
      [w - 0.07, 0.5, z],
      [w - 0.045, 0.26, z],
      [w - 0.0, 0.1, z],
    ],
    radius * 0.95,
    32,
  );
  steel.add(new THREE.CylinderGeometry(0.03, 0.03, 0.012, 16), [w - 0.07, 1.4, z], [0, 0, Math.PI / 2]);
  batch.flush(parent, 'stanchions');
}

/** Wheel-arch humps under the bench bases, clear of seated riders' legs. */
export function buildWheelWells(parent: THREE.Object3D): void {
  const rubber = createRimMaterial({ color: '#242325', roughness: 0.82 }, 0.5);
  const lip = createRimMaterial({ color: '#3a393b', roughness: 0.6 }, 0.6);
  const batch = new PartBatch();
  // Half-ellipse arch: the axle runs along X, so the hump is a squashed cylinder along X.
  const arch = new THREE.CylinderGeometry(1, 1, 1, 28, 1, false, 0, Math.PI * 2);
  const hump = (side: 1 | -1, z: number) => {
    const length = 0.3;
    const x = side * (0.66 + length / 2);
    batch.to(rubber).add(arch, [x, -0.02, z], [0, 0, Math.PI / 2], [0.33, length, 0.36]);
    batch.to(lip).add(arch, [side * 0.655, -0.02, z], [0, 0, Math.PI / 2], [0.345, 0.014, 0.375]);
  };
  for (const side of [-1, 1] as const) {
    hump(side, -1.1);
    hump(side, 1.9);
  }
  batch.flush(parent, 'wheel-well');
}

/** Repaints the overhead route signboard canvas in place (zero GPU allocations). */
export function paintSignboard(texture: THREE.CanvasTexture, code: string, name: string): void {
  const canvas = texture.image as HTMLCanvasElement;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = '#1b1612';
  ctx.fillRect(0, 0, 1024, 192);
  ctx.fillStyle = '#f2a81d';
  ctx.fillRect(0, 0, 210, 192);
  ctx.fillStyle = '#1b1612';
  ctx.textAlign = 'center';
  ctx.font = '900 40px system-ui, sans-serif';
  ctx.fillText('MANGO', 105, 92);
  ctx.fillText('JEEP', 105, 138);
  ctx.fillStyle = '#fff1d2';
  ctx.textAlign = 'left';
  ctx.font = '800 66px system-ui, sans-serif';
  ctx.fillText(`${code} · ${name.toUpperCase()}`, 236, 104, 766);
  ctx.fillStyle = '#f2b24a';
  ctx.font = '600 36px system-ui, sans-serif';
  ctx.fillText('CEBU MODERN JEEPNEY  ·  SAKAY', 238, 158, 760);
  texture.needsUpdate = true;
}

/** Repaints the tap-card reader LCD route code in place (zero GPU allocations). */
export function paintCardReader(texture: THREE.CanvasTexture, code: string): void {
  const canvas = texture.image as HTMLCanvasElement;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = '#10161a';
  ctx.fillRect(0, 0, 128, 200);
  ctx.strokeStyle = '#7fe8ff';
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  for (let i = 1; i <= 3; i++) {
    ctx.beginPath();
    ctx.arc(46, 66, 10 + i * 14, -0.9, 0.9);
    ctx.stroke();
  }
  ctx.fillStyle = '#7fe8ff';
  ctx.beginPath();
  ctx.arc(46, 66, 7, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeRect(76, 40, 40, 52);
  ctx.fillStyle = '#16301f';
  ctx.fillRect(10, 118, 108, 56);
  ctx.fillStyle = '#9dffb8';
  ctx.textAlign = 'center';
  ctx.font = '700 17px ui-monospace, monospace';
  ctx.fillText(code, 64, 140, 98);
  ctx.fillText('TAP CARD', 64, 164);
  texture.needsUpdate = true;
}

/** Overhead route signboard above the windshield header, in the cab. */
export function buildSignboard(parent: THREE.Object3D, kit: Kit, code = '01Kx', name = 'SM Seaside – Parkmall'): THREE.MeshStandardMaterial {
  const { nose } = CABIN;
  const map = canvasTexture(1024, 192, () => {});
  paintSignboard(map, code, name);
  const lit = new THREE.MeshStandardMaterial({ map, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: 0.5, roughness: 0.5 });
  const amber = new THREE.MeshStandardMaterial({ color: '#7a4a00', emissive: '#ffb02e', emissiveIntensity: 1.1 });
  const group = new THREE.Group();
  group.position.set(0, 1.99, nose + 0.05);
  const housing = new THREE.Mesh(new RoundedBoxGeometry(1.08, 0.2, 0.06, 3, 0.02), kit.dark);
  housing.position.z = 0.03;
  const face = new THREE.Mesh(new THREE.PlaneGeometry(1.0, 0.1875), lit);
  face.position.set(0, 0.002, 0.0615);
  const bar = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.014, 0.012), amber);
  bar.position.set(0, -0.101, 0.05);
  group.name = 'signboard';
  group.add(housing, face, bar);
  parent.add(group);
  return lit;
}

/** AFCS tap-card validator on a stainless pedestal beside the front doorway. */
export function buildCardReader(parent: THREE.Object3D, kit: Kit, code = '01Kx'): THREE.CanvasTexture {
  const { doorFront } = CABIN;
  const pedestal = new THREE.Group();
  pedestal.position.set(0.8, 0, doorFront + 0.1);
  const batch = new PartBatch();
  batch.to(kit.steel).tube([0, 0.012, 0], [0, 0.98, 0], 0.02).add(new THREE.CylinderGeometry(0.06, 0.065, 0.012, 20), [0, 0.006, 0]);
  batch.to(kit.steel).add(new THREE.CylinderGeometry(0.03, 0.03, 0.04, 16), [0, 0.99, 0]);
  batch.flush(pedestal, 'reader-pedestal');

  const head = new THREE.Group();
  head.position.set(0, 1.07, 0);
  head.rotation.order = 'YXZ';
  head.rotation.set(-0.5, 0.65, 0);
  const slate = createRimMaterial({ color: '#2a2e33', roughness: 0.4 }, 0.8);
  const body = new THREE.Mesh(new RoundedBoxGeometry(0.115, 0.185, 0.04, 3, 0.012), slate);
  body.castShadow = true;
  const map = canvasTexture(128, 200, () => {});
  paintCardReader(map, code);
  const screen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.1, 0.156),
    new THREE.MeshStandardMaterial({ map, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: 0.9, roughness: 0.3 }),
  );
  screen.position.z = 0.0205;
  const ready = new THREE.Mesh(
    new THREE.SphereGeometry(0.006, 10, 8),
    new THREE.MeshStandardMaterial({ color: '#0b2012', emissive: '#4dff8f', emissiveIntensity: 2.2 }),
  );
  ready.position.set(0.04, 0.083, 0.021);
  head.add(body, screen, ready);
  pedestal.name = 'card-reader';
  pedestal.add(head);
  parent.add(pedestal);
  return map;
}

/** Fare box beside the driver's bulkhead: steel base, clear acrylic collection window. */
export function buildFareBox(parent: THREE.Object3D, kit: Kit): void {
  const acrylic = new THREE.MeshStandardMaterial({
    color: '#cfe6ea',
    roughness: 0.06,
    metalness: 0.1,
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
  });
  const group = new THREE.Group();
  group.position.set(0.34, 0, CABIN.front - 0.12);
  const batch = new PartBatch();
  batch.to(kit.steel).tube([0, 0.012, 0], [0, 0.86, 0], 0.022).add(new THREE.CylinderGeometry(0.07, 0.075, 0.012, 20), [0, 0.006, 0]);
  batch.to(kit.steel).add(new RoundedBoxGeometry(0.22, 0.12, 0.2, 3, 0.02), [0, 0.92, 0]);
  // Coin and bill drop slots on the lid.
  batch.to(kit.steel).add(new RoundedBoxGeometry(0.22, 0.03, 0.2, 3, 0.012), [0, 1.095, 0]);
  batch.to(kit.dark, false).box([0.12, 0.004, 0.012], [0, 1.112, -0.03]).box([0.03, 0.004, 0.06], [-0.07, 1.112, 0.04]);
  // Coin tray visible through the window.
  batch.to(kit.dark, false).box([0.17, 0.02, 0.15], [0, 0.994, 0]);
  batch.flush(group, 'fare-box');
  const window = new THREE.Mesh(new RoundedBoxGeometry(0.2, 0.09, 0.18, 2, 0.01), acrylic);
  window.position.y = 1.035;
  window.renderOrder = 6;
  group.add(window);
  parent.add(group);
}

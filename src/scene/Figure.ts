import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { clamp, pick, randRange } from '../engine/Spring';
import { canvasTexture, cloth, disposeCloth } from './materials';

export type HairStyle = 'short' | 'bob' | 'bun' | 'ponytail' | 'long' | 'cap';

export interface Outfit {
  skin: string;
  shirt: string;
  pants: string;
  shoes: string;
  hair: string;
  hairStyle: HairStyle;
  longSleeves: boolean;
  shorts: boolean;
  sunglasses: 'white' | 'dark' | null;
  bag: 'sling' | 'tote' | 'backpack' | null;
  scale: number;
}

const SKIN = ['#b9805a', '#a56c48', '#c9936b', '#8f5a3c', '#d3a47c'];
const SHIRTS = ['#e9e4da', '#f1efe9', '#7f9bb8', '#8ea58c', '#c2745a', '#d3a24a', '#3b3d45', '#d9a0a0', '#2f4468', '#cdc3ad', '#5f8f8b'];
const PANTS = ['#2c3446', '#41506b', '#6b6258', '#2a2a2e', '#a89a80', '#53664f'];
const SHOES = ['#ece8e0', '#2b2724', '#7a5238', '#8d8f94'];
const HAIR = ['#141010', '#1d1512', '#2c1d15', '#3a2a1e'];
const BAG_COLORS = ['#2e2c2b', '#7b5b3c', '#c9bda3', '#46586b', '#8c4a3c'];
const HAIR_STYLES = ['short', 'bob', 'bun', 'ponytail', 'long', 'cap'] as const;
const TOTE_PATTERNS = ['stripes', 'dots', 'sun'] as const;

export function randomOutfit(): Outfit {
  const bagRoll = Math.random();
  return {
    skin: pick(SKIN),
    shirt: pick(SHIRTS),
    pants: pick(PANTS),
    shoes: pick(SHOES),
    hair: pick(HAIR),
    hairStyle: pick(['short', 'short', 'bob', 'bun', 'ponytail', 'long', 'cap'] as const),
    longSleeves: Math.random() < 0.25,
    shorts: Math.random() < 0.18,
    sunglasses: Math.random() < 0.28 ? (Math.random() < 0.45 ? 'white' : 'dark') : null,
    bag: bagRoll < 0.25 ? 'sling' : bagRoll < 0.45 ? 'tote' : bagRoll < 0.65 ? 'backpack' : null,
    scale: randRange(0.93, 1.04),
  };
}

const UPPER_ARM = 0.265;
const FOREARM = 0.25;
const THIGH = 0.4;
const SHIN = 0.4;
const DOWN = new THREE.Vector3(0, -1, 0);

const geometryCache = new Map<string, THREE.BufferGeometry>();

function cached<T extends THREE.BufferGeometry>(key: string, make: () => T): T {
  let geometry = geometryCache.get(key);
  if (!geometry) {
    geometry = make();
    geometryCache.set(key, geometry);
  }
  return geometry as T;
}

/** Tapered capsule hanging from its pivot down -Y. */
function limbGeometry(top: number, bottom: number, length: number): THREE.LatheGeometry {
  return cached(`limb:${top}:${bottom}:${length}`, () => {
    const points: THREE.Vector2[] = [];
    const arc = 8;
    for (let i = 0; i <= arc; i++) {
      const a = -Math.PI / 2 + (i / arc) * (Math.PI / 2);
      points.push(new THREE.Vector2(Math.cos(a) * bottom, -length + Math.sin(a) * bottom));
    }
    for (let i = 0; i <= arc; i++) {
      const a = (i / arc) * (Math.PI / 2);
      points.push(new THREE.Vector2(Math.cos(a) * top, Math.sin(a) * top));
    }
    return new THREE.LatheGeometry(points, 20);
  });
}

function latheProfile(key: string, profile: [number, number][]): THREE.LatheGeometry {
  return cached(key, () => {
    const curve = new THREE.SplineCurve(profile.map(([r, y]) => new THREE.Vector2(r, y)));
    const points = curve.getPoints(28).map((p) => new THREE.Vector2(Math.max(0, p.x), p.y));
    return new THREE.LatheGeometry(points, 32);
  });
}

const sphere = (radius: number) => cached(`sphere:${radius}`, () => new THREE.SphereGeometry(radius, 32, 24));
const rounded = (w: number, h: number, d: number, r: number) =>
  cached(`rbox:${w}:${h}:${d}:${r}`, () => new RoundedBoxGeometry(w, h, d, 3, r));

function mesh(parent: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(geometry, material);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

interface Limb {
  upper: THREE.Group;
  lower: THREE.Group;
}

/** Targets for one frame, in the figure's own floor space (+Z is its front). */
export interface Pose {
  pelvis: THREE.Vector3;
  /** [left, right] */
  hands: [THREE.Vector3, THREE.Vector3];
  feet: [THREE.Vector3, THREE.Vector3];
  spinePitch: number;
  spineRoll: number;
  spineTwist: number;
  headPitch: number;
  headYaw: number;
  headRoll: number;
  breath: number;
}

export function createPose(): Pose {
  return {
    pelvis: new THREE.Vector3(0, 0.55, 0),
    hands: [new THREE.Vector3(), new THREE.Vector3()],
    feet: [new THREE.Vector3(), new THREE.Vector3()],
    spinePitch: 0,
    spineRoll: 0,
    spineTwist: 0,
    headPitch: 0,
    headYaw: 0,
    headRoll: 0,
    breath: 0,
  };
}

const tmpTarget = new THREE.Vector3();
const tmpPole = new THREE.Vector3();
const tmpDir = new THREE.Vector3();
const tmpMid = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();

/** Analytic two-bone IK; `target` and `pole` are in the upper bone's parent space. */
function solveLimb(limb: Limb, a: number, b: number, target: THREE.Vector3, pole: THREE.Vector3): void {
  tmpDir.copy(target).sub(limb.upper.position);
  const distance = clamp(tmpDir.length(), Math.abs(a - b) + 0.01, a + b - 0.002);
  tmpDir.normalize();
  const along = (a * a - b * b + distance * distance) / (2 * distance);
  const out = Math.sqrt(Math.max(0, a * a - along * along));
  tmpPole.copy(pole).addScaledVector(tmpDir, -pole.dot(tmpDir)).normalize();
  tmpMid.copy(tmpDir).multiplyScalar(along).addScaledVector(tmpPole, out);

  limb.upper.quaternion.setFromUnitVectors(DOWN, tmpTarget.copy(tmpMid).normalize());
  tmpDir.multiplyScalar(distance).sub(tmpMid).normalize();
  tmpDir.applyQuaternion(tmpQuat.copy(limb.upper.quaternion).invert());
  limb.lower.quaternion.setFromUnitVectors(DOWN, tmpDir);
}

/**
 * A smooth, faceless commuter: pelvis → spine → chest → neck → head, with
 * IK-driven arms and legs.
 */
export class Figure {
  readonly root = new THREE.Group();
  readonly pelvis = new THREE.Group();
  readonly spine = new THREE.Group();
  readonly chest = new THREE.Group();
  readonly neck = new THREE.Group();
  readonly head = new THREE.Group();
  private readonly arms: [Limb, Limb];
  private readonly legs: [Limb, Limb];
  private readonly phone = new THREE.Group();
  private backpack: THREE.Group | null = null;
  private readonly ik = new THREE.Vector3();
  private readonly pole = new THREE.Vector3();

  constructor(readonly outfit: Outfit) {
    const skin = cloth(outfit.skin, 0.62);
    const shirt = cloth(outfit.shirt);
    const pants = cloth(outfit.pants);
    const shoes = cloth(outfit.shoes, 0.55);

    this.root.scale.setScalar(outfit.scale);
    this.root.add(this.pelvis);
    this.pelvis.add(this.spine);
    this.spine.position.y = 0.04;
    this.spine.add(this.chest);
    this.chest.position.y = 0.2;
    this.chest.add(this.neck);
    this.neck.position.y = 0.22;
    this.neck.add(this.head);
    this.head.position.y = 0.125;

    mesh(this.pelvis, sphere(0.13), pants, 0, 0.01, -0.005).scale.set(1.14, 0.78, 0.9);

    mesh(
      this.spine,
      latheProfile('waist', [[0, -0.07], [0.115, -0.045], [0.138, 0.02], [0.126, 0.11], [0.138, 0.2], [0.11, 0.25], [0, 0.27]]),
      shirt,
    ).scale.z = 0.72;
    mesh(
      this.chest,
      latheProfile('chest', [[0, -0.1], [0.12, -0.075], [0.145, 0.02], [0.17, 0.11], [0.172, 0.15], [0.13, 0.205], [0.058, 0.235], [0, 0.245]]),
      shirt,
    ).scale.z = 0.68;

    mesh(this.neck, limbGeometry(0.043, 0.047, 0.07), skin, 0, 0.07, 0);
    mesh(this.head, sphere(0.108), skin).scale.set(0.92, 1.1, 0.98);
    this.buildHair();
    this.buildSunglasses();

    const makeArm = (side: 1 | -1): Limb => {
      const upper = new THREE.Group();
      upper.position.set(side * 0.156, 0.14, 0);
      const lower = new THREE.Group();
      lower.position.y = -UPPER_ARM;
      this.chest.add(upper);
      upper.add(lower);
      mesh(upper, limbGeometry(0.055, 0.036, UPPER_ARM), outfit.longSleeves ? shirt : skin);
      if (!outfit.longSleeves) mesh(upper, limbGeometry(0.059, 0.046, 0.13), shirt);
      mesh(lower, limbGeometry(0.037, 0.026, FOREARM - 0.03), outfit.longSleeves ? shirt : skin);
      mesh(lower, sphere(0.034), skin, 0, -FOREARM, 0).scale.set(0.85, 1.25, 0.65);
      return { upper, lower };
    };
    this.arms = [makeArm(1), makeArm(-1)];

    const makeLeg = (side: 1 | -1): Limb => {
      const upper = new THREE.Group();
      upper.position.set(side * 0.082, -0.01, 0);
      const lower = new THREE.Group();
      lower.position.y = -THIGH;
      this.pelvis.add(upper);
      upper.add(lower);
      mesh(upper, limbGeometry(0.08, 0.052, THIGH), pants);
      mesh(lower, limbGeometry(0.054, 0.035, SHIN - 0.02), outfit.shorts ? skin : pants);
      mesh(lower, rounded(0.082, 0.062, 0.19, 0.03), shoes, 0, -SHIN, 0.045);
      return { upper, lower };
    };
    this.legs = [makeLeg(1), makeLeg(-1)];

    this.buildBag();
    this.buildPhone();
  }

  setPhoneVisible(visible: boolean): void {
    this.phone.visible = visible;
  }

  /** 1 = seated (backpack rides on the lap), 0 = standing (worn). */
  setSitBlend(sit: number): void {
    if (!this.backpack) return;
    // Parented to the spine so it follows the torso in both places.
    this.backpack.position.set(0, THREE.MathUtils.lerp(0.14, 0.09, sit), THREE.MathUtils.lerp(-0.165, 0.25, sit));
    this.backpack.rotation.x = sit * -0.12;
  }

  apply(pose: Pose): void {
    this.pelvis.position.copy(pose.pelvis);
    this.spine.rotation.set(pose.spinePitch * 0.55, pose.spineTwist * 0.4, pose.spineRoll * 0.55);
    this.chest.rotation.set(pose.spinePitch * 0.45, pose.spineTwist * 0.6, pose.spineRoll * 0.45);
    this.chest.scale.set(1 + pose.breath * 0.012, 1 + pose.breath * 0.008, 1 + pose.breath * 0.03);
    this.neck.rotation.set(pose.headPitch * 0.4, pose.headYaw * 0.4, pose.headRoll * 0.4);
    this.head.rotation.set(pose.headPitch * 0.6, pose.headYaw * 0.6, pose.headRoll * 0.6);

    // Arms solve in chest space, legs in pelvis space.
    this.pelvis.updateMatrix();
    this.spine.updateMatrix();
    this.chest.updateMatrix();
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? 1 : -1;
      this.ik.copy(pose.hands[i]!);
      this.toLocal(this.pelvis);
      this.toLocal(this.spine);
      this.toLocal(this.chest);
      solveLimb(this.arms[i]!, UPPER_ARM, FOREARM, this.ik, this.pole.set(side * 0.35, -0.45, -0.85));

      this.ik.copy(pose.feet[i]!);
      this.toLocal(this.pelvis);
      solveLimb(this.legs[i]!, THIGH, SHIN, this.ik, this.pole.set(side * 0.06, 0.25, 1));
    }
  }

  private toLocal(node: THREE.Object3D): void {
    this.ik.sub(node.position).applyQuaternion(tmpQuat.copy(node.quaternion).invert());
  }

  private buildHair(): void {
    const { hairStyle, hair } = this.outfit;
    const material = cloth(hair, 0.55);
    const cap = (radius: number, coverage: number, tilt: number) => {
      const geometry = cached(`hair:${radius}:${coverage}`, () =>
        new THREE.SphereGeometry(radius, 32, 20, 0, Math.PI * 2, 0, Math.PI * coverage),
      );
      const m = mesh(this.head, geometry, material, 0, 0.008, -0.006);
      m.rotation.x = tilt;
      m.scale.set(0.95, 1.1, 1.01);
      return m;
    };
    switch (hairStyle) {
      case 'short':
        cap(0.115, 0.5, -0.5);
        break;
      case 'bob':
        cap(0.122, 0.62, -0.72);
        mesh(this.head, sphere(0.095), material, 0, -0.025, -0.045).scale.set(1.22, 1.05, 0.85);
        break;
      case 'bun':
        cap(0.115, 0.55, -0.6);
        mesh(this.head, sphere(0.052), material, 0, 0.085, -0.095);
        break;
      case 'ponytail': {
        cap(0.116, 0.56, -0.62);
        const tail = mesh(this.head, limbGeometry(0.046, 0.018, 0.2), material, 0, 0.03, -0.11);
        tail.rotation.x = 0.35;
        break;
      }
      case 'long':
        cap(0.121, 0.58, -0.68);
        mesh(this.head, limbGeometry(0.098, 0.07, 0.2), material, 0, 0, -0.04).scale.z = 0.55;
        break;
      case 'cap': {
        cap(0.112, 0.55, -0.7);
        const hat = cloth(pick(BAG_COLORS), 0.7);
        const crown = cached('crown', () => new THREE.SphereGeometry(0.118, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.42));
        mesh(this.head, crown, hat, 0, 0.025, -0.004).rotation.x = -0.18;
        const brim = cached('brim', () => new THREE.CylinderGeometry(0.075, 0.075, 0.01, 32, 1, false, -Math.PI / 2, Math.PI));
        mesh(this.head, brim, hat, 0, 0.062, 0.078).rotation.x = 0.08;
        break;
      }
    }
  }

  private buildSunglasses(): void {
    const { sunglasses } = this.outfit;
    if (!sunglasses) return;
    const frame = cloth(sunglasses === 'white' ? '#f2efe8' : '#17161a', 0.25);
    const lens = cloth('#1a1d22', 0.08);
    for (const side of [-1, 1]) {
      mesh(this.head, rounded(0.056, 0.031, 0.016, 0.008), frame, side * 0.034, 0.012, 0.1).rotation.y = side * 0.3;
      mesh(this.head, rounded(0.044, 0.021, 0.008, 0.004), lens, side * 0.036, 0.012, 0.108).rotation.y = side * 0.3;
      mesh(this.head, rounded(0.005, 0.007, 0.08, 0.002), frame, side * 0.093, 0.014, 0.055);
    }
    mesh(this.head, rounded(0.02, 0.006, 0.006, 0.002), frame, 0, 0.022, 0.108);
  }

  private buildBag(): void {
    const { bag } = this.outfit;
    if (!bag) return;
    const color = pick(BAG_COLORS);
    const material = cloth(color, 0.7);
    if (bag === 'sling') {
      const strap = cached('slingStrap', () => {
        const curve = new THREE.CatmullRomCurve3(
          [[-0.11, 0.215, -0.02], [-0.09, 0.17, 0.105], [0, 0.05, 0.125], [0.1, -0.1, 0.12], [0.15, -0.18, 0.08]].map(
            (p) => new THREE.Vector3(...(p as [number, number, number])),
          ),
        );
        return new THREE.TubeGeometry(curve, 24, 0.012, 8);
      });
      mesh(this.chest, strap, material);
      mesh(this.spine, rounded(0.17, 0.11, 0.07, 0.03), material, 0.11, 0.05, 0.12).rotation.set(0, 0.35, -0.35);
    } else if (bag === 'tote') {
      const body = new THREE.Group();
      body.position.set(0.215, -0.14, 0.02);
      mesh(body, rounded(0.07, 0.24, 0.22, 0.025), toteMaterial(color));
      const handle = cached('toteHandle', () => new THREE.TorusGeometry(0.1, 0.007, 8, 24, Math.PI));
      const loop = mesh(body, handle, material, 0, 0.11, 0);
      loop.rotation.y = Math.PI / 2;
      loop.scale.y = 2;
      this.chest.add(body);
    } else {
      this.backpack = new THREE.Group();
      mesh(this.backpack, rounded(0.25, 0.3, 0.12, 0.055), material);
      mesh(this.backpack, rounded(0.18, 0.12, 0.035, 0.016), material, 0, -0.055, -0.07);
      this.spine.add(this.backpack);
      this.setSitBlend(1);
    }
  }

  private buildPhone(): void {
    const hand = this.arms[1].lower;
    mesh(this.phone, rounded(0.07, 0.14, 0.012, 0.006), cloth('#222328', 0.3));
    const screen = mesh(this.phone, rounded(0.062, 0.128, 0.002, 0.001), screenMaterial, 0, 0, 0.0075);
    screen.castShadow = false;
    this.phone.position.set(0.03, -FOREARM - 0.045, 0.02);
    this.phone.rotation.set(Math.PI * 0.9, 0, 0);
    this.phone.visible = false;
    hand.add(this.phone);
  }
}

const screenMaterial = new THREE.MeshStandardMaterial({
  color: '#101820',
  emissive: '#a9cfff',
  emissiveIntensity: 1.1,
  roughness: 0.2,
});

const toteCache = new Map<string, THREE.MeshStandardMaterial>();

function toteMaterial(color: string, pattern: (typeof TOTE_PATTERNS)[number] = pick(TOTE_PATTERNS)): THREE.MeshStandardMaterial {
  const key = `${color}:${pattern}`;
  let material = toteCache.get(key);
  if (!material) {
    const map = canvasTexture(128, 128, (ctx) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 128, 128);
      ctx.fillStyle = 'rgba(244,234,214,0.7)';
      if (pattern === 'stripes') {
        for (let y = 38; y < 100; y += 18) ctx.fillRect(0, y, 128, 6);
      } else if (pattern === 'dots') {
        for (let x = 16; x < 128; x += 24) {
          for (let y = 16; y < 128; y += 24) {
            ctx.beginPath();
            ctx.arc(x, y, 3.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else {
        ctx.beginPath();
        ctx.arc(64, 66, 26, 0, Math.PI * 2);
        ctx.fill();
      }
    });
    material = new THREE.MeshStandardMaterial({ map, roughness: 0.85 });
    toteCache.set(key, material);
  }
  return material;
}

/**
 * Builds one of every geometry, material and texture a rider can wear, so that
 * boarding later allocates nothing. Returns meshes to render once and discard.
 */
export function figureWarmup(): THREE.Group {
  const group = new THREE.Group();
  for (const color of SKIN) cloth(color, 0.62);
  for (const color of [...SHIRTS, ...PANTS, '#e6e2d8']) cloth(color);
  for (const color of SHOES) cloth(color, 0.55);
  for (const color of HAIR) cloth(color, 0.55);
  for (const color of BAG_COLORS) cloth(color, 0.7);
  for (const color of ['#f2efe8', '#17161a']) cloth(color, 0.25);

  const bags = ['sling', 'tote', 'backpack'] as const;
  HAIR_STYLES.forEach((hairStyle, i) => {
    const outfit: Outfit = { ...randomOutfit(), hairStyle, bag: bags[i % bags.length]!, sunglasses: 'white', shorts: i % 2 === 0, longSleeves: i % 2 === 0 };
    const figure = new Figure(outfit);
    figure.setPhoneVisible(true);
    group.add(figure.root);
  });
  const swatch = rounded(0.07, 0.24, 0.22, 0.025);
  for (const color of BAG_COLORS) {
    for (const pattern of TOTE_PATTERNS) group.add(new THREE.Mesh(swatch, toteMaterial(color, pattern)));
  }
  return group;
}

/** Frees everything riders share. */
export function disposeFigureAssets(): void {
  for (const geometry of geometryCache.values()) geometry.dispose();
  geometryCache.clear();
  for (const material of toteCache.values()) {
    material.map?.dispose();
    material.dispose();
  }
  toteCache.clear();
  screenMaterial.dispose();
  disposeCloth();
}

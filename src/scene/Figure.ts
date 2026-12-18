import * as THREE from 'three';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { clamp } from '../engine/Spring';
import {
  BONES,
  BUSINESSMAN, DRESS, KID, LOLA, LOLO,
  BUILDS,
  FOOTWEAR,
  PROPS,
  STUDENT,
  type AssetLibrary,
  type BoneName,
  type CommuterTemplate,
  type Palette,
  type Prop,
} from './AssetLibrary';

/** Who a rider is: build, posture, colours and what they carry. */
export interface Outfit {
  /** Index into `BUILDS`. */
  build: number;
  scale: number;
  /** Extra forward spine pitch, radians. */
  slouch: number;
  /** Outward angle of each knee when seated, radians. */
  kneeSpread: number;
  skin: string;
  top: string;
  bottom: string;
  hair: string;
  /** Index into `FOOTWEAR`. */
  footwear: number;
  bag: 'sling' | 'tote' | null;
  lanyard: boolean;
  phone: boolean;
  umbrella: boolean;
  sunglasses: boolean;
}

const SKIN = ['#d39568', '#bc704b', '#af6442', '#975333', '#e0a878', '#c5855a'];
const TOPS = ['#e76a37', '#318980', '#e2a337', '#9e4043', '#ffedbf', '#4f6f9f', '#7d8f4e', '#c2556a', '#e6dfd0', '#2f4468'];
const BOTTOMS = ['#30455b', '#293551', '#425960', '#283352', '#6b5a48', '#2b2a30', '#8a7a5c'];
const HAIR = ['#241c2a', '#38222a', '#1c1618', '#4a2e22'];
/** School uniform: white blouse; navy, slate, maroon or forest below. */
const UNIFORM_TOP = '#f3f1eb';
const UNIFORM_BOTTOMS = ['#263252', '#475368', '#6b2735', '#2c4a3a'];
const DARK_HAIR = ['#1c1618', '#241c2a', '#2a1c1c'];
const SNEAKERS = FOOTWEAR.indexOf('sneakers');
const BLACK_SHOES = FOOTWEAR.indexOf('black_shoes');
const DRESSES = [
  ['#f4ae59', '#c24d3e'], ['#f8d7c0', '#7eaaa1'], ['#df8056', '#343856'],
  ['#a4cec4', '#25605e'], ['#e4a3af', '#733753'], ['#ecc980', '#814039'],
] as const;
TOPS.push('#e8b9a0', '#587c78', '#a94731', '#84bac2', '#dcc469', '#773859', '#557c49', '#f38b65');

/** A repeatable draw from `rng`, a source of numbers in [0, 1). */
export function randomOutfit(rng: () => number, build = Math.floor(rng() * BUILDS.length)): Outfit {
  const from = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
  const between = (min: number, max: number) => min + rng() * (max - min);
  const bagRoll = rng();
  const bag = bagRoll < 0.25 ? 'sling' : bagRoll < 0.45 ? 'tote' : null;
  // Both hands are never asked to hold two things: an umbrella rules out a phone or tote.
  const umbrella = bag !== 'tote' && rng() < 0.18;
  const student = build === STUDENT;
  const elder = build === LOLA || build === LOLO;
  const office = build === BUSINESSMAN;
  const signature = elder || office || build === KID;
  const dress = build === DRESS || build === LOLA ? from(DRESSES) : null;
  return {
    build,
    scale: signature ? between(0.985, 1.015) : between(0.95, 1.035),
    slouch: elder ? between(0.08, 0.14) : between(-0.02, 0.1),
    kneeSpread: between(0.01, dress ? 0.055 : 0.2),
    skin: from(SKIN),
    top: dress?.[0] ?? (student ? UNIFORM_TOP : office ? from(['#c2d6dd', '#f3ebd8', '#b5c6c0']) : from(TOPS)),
    bottom: dress?.[1] ?? from(student || office ? UNIFORM_BOTTOMS : BOTTOMS),
    hair: elder ? from(['#c8bdae', '#9f9e9b', '#dfd9cd']) : from(student ? DARK_HAIR : HAIR),
    // School shoes, or sneakers.
    footwear: office ? BLACK_SHOES : build === KID ? SNEAKERS : student ? (rng() < 0.65 ? BLACK_SHOES : SNEAKERS) : Math.floor(rng() * FOOTWEAR.length),
    bag: signature ? null : bag,
    lanyard: !signature && !dress && bag === null && rng() < 0.45,
    phone: !signature && !umbrella && bag !== 'tote' && rng() < 0.7,
    umbrella: !signature && umbrella,
    sunglasses: !signature && rng() < 0.25,
  };
}

/** Targets for one frame, in the rider's unscaled model space (+Z is their front, +X their left). */
export interface Pose {
  pelvis: THREE.Vector3;
  /** Wrists, [left, right]. */
  hands: [THREE.Vector3, THREE.Vector3];
  /** Ankles, [left, right]. */
  feet: [THREE.Vector3, THREE.Vector3];
  spinePitch: number;
  spineRoll: number;
  spineTwist: number;
  headPitch: number;
  headYaw: number;
  headRoll: number;
  /** Head inertia, on top of the eased gaze. */
  lagPitch: number;
  lagRoll: number;
  breath: number;
  /** 1 seated, 0 upright. */
  sit: number;
  /** Outward yaw of each foot. */
  footYaw: number;
  /** Hanging accessories: pitch and roll of the swing, radians. */
  swingX: number;
  swingZ: number;
  phoneOut: boolean;
  /** Subtle phone tilt from thumb scrolling / texting, radians. */
  phoneScroll: number;
  /** 0..1: pulls carried bag closer to body while yielding in a tight aisle. */
  bagTuck: number;
  /** True when the conductor is presenting/holding a peso bill in hand_R. */
  holdingBill: boolean;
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
    lagPitch: 0,
    lagRoll: 0,
    breath: 0,
    sit: 1,
    footYaw: 0,
    swingX: 0,
    swingZ: 0,
    phoneOut: false,
    phoneScroll: 0,
    bagTuck: 0,
    holdingBill: false,
  };
}

/** One build's skinned mesh, cloned for this figure. */
interface Rig {
  root: THREE.Object3D;
  template: CommuterTemplate;
  bones: Record<BoneName, THREE.Bone>;
  mesh: THREE.SkinnedMesh;
}

/** A prop mounted on a bone: `socket` cancels the bone's bind roll, `hang` swings. */
interface Mount {
  socket: THREE.Group;
  hang: THREE.Group;
  mesh: THREE.Mesh;
}

/** Generous cull sphere in model space, so posing never needs skinned bounds. */
const BOUNDS = new THREE.Sphere(new THREE.Vector3(0, 0.9, 0.1), 1.3);

const DEG = THREE.MathUtils.degToRad;
const euler = (x: number, y: number, z: number) => new THREE.Quaternion().setFromEuler(new THREE.Euler(DEG(x), DEG(y), DEG(z)));

const axes = (fingers: THREE.Vector3, palm: THREE.Vector3) => {
  const f = fingers.clone().normalize();
  const p = palm.clone().addScaledVector(f, -palm.dot(f)).normalize();
  return new THREE.Matrix4().makeBasis(f, p, new THREE.Vector3().crossVectors(f, p));
};
/** The right hand at bind: fingers down, palm facing the thigh (+X). */
const BIND_HAND = axes(new THREE.Vector3(0, -1, 0), new THREE.Vector3(1, 0, 0)).transpose();
/** Model-space delta that turns the right hand so its fingers and palm point the given ways. */
const handTo = (fingers: THREE.Vector3, palm: THREE.Vector3) =>
  new THREE.Quaternion().setFromRotationMatrix(axes(fingers, palm).multiply(BIND_HAND));

/** Model-space orientations of bags, and of the phone's screen while being read. */
const PHONE_READING = euler(35, 0, 0);
const TOTE_AT_SIDE = euler(0, 90, 0);
const TOTE_ON_LAP = euler(-32, 0, 0);
const SLING_ON_LAP = euler(-7, 0, 0);
const SLING_WORN = euler(0, 12, -12);

/** Hand poses that wrap the fingers round what is held. */
const PHONE_HAND = handTo(new THREE.Vector3(1, 0.35, 0.5), new THREE.Vector3(0, 0, -1).applyQuaternion(PHONE_READING));
const BILL_HAND = handTo(new THREE.Vector3(0.15, 0.12, 1), new THREE.Vector3(0, 1, 0));
const UMBRELLA_LAP_HAND = handTo(new THREE.Vector3(0, -0.15, 1), new THREE.Vector3(0, -1, 0));
const UMBRELLA_DOWN_HAND = handTo(new THREE.Vector3(0, -0.3, 0.95), new THREE.Vector3(1, 0, 0));
/** Prop transforms in the hand's bind axes: centred in the palm, barely sunk into it. */
const PHONE_GRIP = new THREE.Vector3(0.027, -0.058, 0.004);
const PHONE_IN_HAND = PHONE_HAND.clone().invert().multiply(PHONE_READING);
const UMBRELLA_GRIP = new THREE.Vector3(0.027, -0.055, 0.004);
/** The umbrella lies across the palm: tip toward the lap's far side, or hanging down. */
const UMBRELLA_LAP_IN_HAND = euler(-90, 0, 0);
const UMBRELLA_DOWN_IN_HAND = euler(90, 0, 0);

/** Per build: how far the lanyard sits off the chest. */
const LANYARD_DEPTH = [0.9, 1, 1.12, 1.3, 1, 0.94, 1.08, 1, 1, 0.93];
/** Per build: extra clearance for lap and belly items. */
export const BUILD_BELLY = [0, 0, 0.02, 0.035, 0, 0, 0.012, 0, 0, 0];
/** Per build: half the extra shoulder spread. */
export const BUILD_SPREAD = [-0.01, 0, 0.024, 0.034, 0, -0.006, 0.014, 0, 0, -0.008];
/** Builds wide enough that two of them should not share neighbouring seats. */
export const BUILD_BROAD = [false, false, true, true, false, false, false, false, false, false];
/** Unscaled half-width across shoulders/upper arms per build (metres). */
export const BUILD_SHOULDER_HALF = [0.215, 0.235, 0.265, 0.28, 0.23, 0.17, 0.226, 0.224, 0.235, 0.227] as const;

/** Effective seated shoulder half-width in metres for personal-space solving. */
export function shoulderHalfWidth(outfit: Outfit): number {
  return (BUILD_SHOULDER_HALF[outfit.build] ?? 0.235) * outfit.scale;
}

/** Effective seated knee half-width in metres (accounts for knee spread). */
export function kneeHalfWidth(outfit: Outfit, spreadOverride?: number): number {
  const spread = spreadOverride ?? outfit.kneeSpread;
  return (0.145 + Math.sin(spread) * 0.32 + (BUILD_SPREAD[outfit.build] ?? 0) * 0.45) * outfit.scale;
}

const scratchEuler = new THREE.Euler();
const spineE = new THREE.Quaternion();
const chestE = new THREE.Quaternion();
const spineD = new THREE.Quaternion();
const chestD = new THREE.Quaternion();
const upperE = new THREE.Quaternion();
const lowerE = new THREE.Quaternion();
const limbD = new THREE.Quaternion();
const endE = new THREE.Quaternion();
const inverse = new THREE.Quaternion();
const spinePos = new THREE.Vector3();
const chestPos = new THREE.Vector3();
const joint = new THREE.Vector3();
const reach = new THREE.Vector3();
const bend = new THREE.Vector3();
const upperDir = new THREE.Vector3();
const lowerDir = new THREE.Vector3();
const bindDir = new THREE.Vector3();
const pole = new THREE.Vector3();

/** Applies a model-space delta rotation (relative to the parent) on top of the bind pose. */
function rotate(rig: Rig, name: BoneName, delta: THREE.Quaternion): void {
  const bind = rig.template.bind[name];
  rig.bones[name].quaternion.copy(bind.parentInverse).multiply(delta).multiply(bind.quaternion);
}

/**
 * Analytic two-bone IK. `target` is relative to the limb's root joint, expressed in the
 * parent's delta frame. Writes both bones and leaves their combined delta in `limbD`.
 */
function solveLimb(rig: Rig, upper: BoneName, lower: BoneName, end: BoneName, target: THREE.Vector3): void {
  const { bind } = rig.template;
  const a = bind[upper].position.distanceTo(bind[lower].position);
  const b = bind[lower].position.distanceTo(bind[end].position);
  const distance = clamp(target.length(), Math.abs(a - b) + 0.01, a + b - 0.002);
  reach.copy(target).normalize();
  const along = (a * a - b * b + distance * distance) / (2 * distance);
  const out = Math.sqrt(Math.max(0, a * a - along * along));
  bend.copy(pole).addScaledVector(reach, -pole.dot(reach)).normalize();
  upperDir.copy(reach).multiplyScalar(along).addScaledVector(bend, out);
  lowerDir.copy(reach).multiplyScalar(distance).sub(upperDir).normalize();
  upperDir.normalize();

  bindDir.subVectors(bind[lower].position, bind[upper].position).normalize();
  upperE.setFromUnitVectors(bindDir, upperDir);
  lowerDir.applyQuaternion(inverse.copy(upperE).invert());
  bindDir.subVectors(bind[end].position, bind[lower].position).normalize();
  lowerE.setFromUnitVectors(bindDir, lowerDir);
  rotate(rig, upper, upperE);
  rotate(rig, lower, lowerE);
  limbD.copy(upperE).multiply(lowerE);
}

/**
 * A rider slot. It owns one clone of every build (sharing geometry), its own colour palette and
 * a set of prop mounts, so changing who sits in it allocates no GPU resources.
 */
export class Figure {
  readonly root = new THREE.Group();
  outfit!: Outfit;
  private readonly rigs: Rig[];
  private rig!: Rig;
  private readonly shoes: [Mount, Mount];
  private readonly props: Record<Prop, Mount>;
  private readonly mounts: Mount[];
  private readonly palette: Palette;
  private uniformGeometry?: THREE.BufferGeometry;

  get size(): number {
    return this.rig.template.size;
  }

  /** The conductor has a dedicated slot. Never recolour shared commuter meshes. */
  dressConductor(topHex = '#ece8de'): void {
    this.uniformGeometry?.dispose();
    const geometry = this.rig.mesh.geometry.clone();
    this.uniformGeometry = this.rig.mesh.geometry = geometry;
    const uv = geometry.getAttribute('uv');
    const pos = geometry.getAttribute('position');
    const color = geometry.getAttribute('color');
    const top = new THREE.Color(topHex);
    const yellow = new THREE.Color('#f3c641');
    const trim = new THREE.Color('#222127');
    for (let i = 0; i < pos.count; i++) {
      if (Math.floor(uv.getX(i) * 5) !== 1) continue;
      const y = pos.getY(i);
      const x = Math.abs(pos.getX(i));
      const band = x > 0.2 ? (y < 1.16 ? trim : top) : y < 1.055 ? yellow : y > 1.38 ? trim : top;
      // Move every shirt vertex to accent slot (0.9 = white texel) so no triangle interpolates
      // across trouser (0.5) or hair (0.7) palette slots. Preserve baked seam shading on top.
      uv.setX(i, 0.9);
      if (band === top) {
        color.setXYZ(i, color.getX(i) * top.r, color.getY(i) * top.g, color.getZ(i) * top.b);
      } else {
        color.setXYZ(i, band.r, band.g, band.b);
      }
    }
    uv.needsUpdate = true;
    color.needsUpdate = true;
  }

  /** Mounts a model-space accessory onto a bone (cancels bind roll; subtracts bind position). */
  mountAccessory(object: THREE.Object3D, bone: BoneName): THREE.Group {
    const socket = new THREE.Group();
    socket.quaternion.copy(this.rig.template.bind[bone].quaternion).invert();
    socket.position.set(0, 0, 0);
    this.rig.bones[bone].add(socket);
    socket.add(object);
    object.position.sub(this.rig.template.bind[bone].position);
    return socket;
  }

  /** Mounts an accessory in bind-aligned local bone coordinates (e.g. palm props on hand_R). */
  mountLocalAccessory(object: THREE.Object3D, bone: BoneName): THREE.Group {
    const socket = new THREE.Group();
    socket.quaternion.copy(this.rig.template.bind[bone].quaternion).invert();
    socket.position.set(0, 0, 0);
    this.rig.bones[bone].add(socket);
    socket.add(object);
    return socket;
  }

  /** Attaches a shared emissive phone screen overlay + soft warm night-glow halo to the phone prop. */
  attachPhoneScreen(
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    glowGeometry?: THREE.BufferGeometry,
    glowMaterial?: THREE.Material,
  ): void {
    const screen = new THREE.Mesh(geometry, material);
    screen.position.set(0, 0, -0.0056);
    screen.rotation.y = Math.PI;
    screen.userData.semanticClass = 'prop';
    screen.castShadow = false;
    screen.receiveShadow = false;
    this.props.phone.mesh.add(screen);

    if (glowGeometry && glowMaterial) {
      const glow = new THREE.Mesh(glowGeometry, glowMaterial);
      glow.position.set(0, 0.01, -0.045);
      glow.rotation.y = Math.PI;
      glow.renderOrder = 7;
      glow.userData.semanticClass = 'skip';
      glow.castShadow = false;
      glow.receiveShadow = false;
      this.props.phone.mesh.add(glow);
    }
  }

  constructor(private readonly assets: AssetLibrary, outfit: Outfit) {
    this.palette = assets.createPalette();
    this.rigs = assets.commuters.map((template) => {
      const root = clone(template.scene);
      let mesh!: THREE.SkinnedMesh;
      root.traverse((object) => {
        if ((object as THREE.SkinnedMesh).isSkinnedMesh) mesh = object as THREE.SkinnedMesh;
      });
      mesh.material = this.palette.material;
      mesh.userData.semanticClass = 'commuter';
      mesh.boundingSphere = BOUNDS;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const bones = Object.fromEntries(BONES.map((name) => [name, root.getObjectByName(name)])) as Record<BoneName, THREE.Bone>;
      return { root, template, bones, mesh };
    });

    const mount = (geometry: THREE.BufferGeometry): Mount => {
      const socket = new THREE.Group();
      const hang = new THREE.Group();
      const mesh = new THREE.Mesh(geometry, assets.propMaterial());
      mesh.userData.semanticClass = 'prop';
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      socket.add(hang);
      hang.add(mesh);
      return { socket, hang, mesh };
    };
    this.shoes = [mount(assets.footwear[0]!.left), mount(assets.footwear[0]!.right)];
    this.props = Object.fromEntries(PROPS.map((name) => [name, mount(assets.props[name])])) as Record<Prop, Mount>;
    this.mounts = [...this.shoes, ...Object.values(this.props)];
    this.configure(outfit);
  }

  /** Becomes someone else. */
  configure(outfit: Outfit): void {
    this.outfit = outfit;
    const rig = this.rigs[outfit.build]!;
    this.rig = rig;
    this.root.clear();
    this.root.add(rig.root);
    this.root.scale.setScalar(outfit.scale);

    this.palette.paint(outfit.skin, outfit.top, outfit.bottom, outfit.hair);

    const footwear = this.assets.footwear[outfit.footwear]!;
    this.shoes[0].mesh.geometry = footwear.left;
    this.shoes[1].mesh.geometry = footwear.right;
    this.attach(this.shoes[0], 'foot_L');
    this.attach(this.shoes[1], 'foot_R');
    for (const shoe of this.shoes) shoe.mesh.scale.setScalar(this.size);

    const carried: Record<Prop, boolean> = {
      sling_bag: outfit.bag === 'sling',
      tote_bag: outfit.bag === 'tote',
      bpo_lanyard: outfit.lanyard,
      phone: outfit.phone,
      umbrella: outfit.umbrella,
      sunglasses: outfit.sunglasses,
      backpack: outfit.build === KID,
      bayong: outfit.build === LOLA,
      cane: outfit.build === LOLO,
      briefcase: outfit.build === BUSINESSMAN,
    };
    for (const name of PROPS) this.props[name].socket.visible = carried[name];
    for (const name of ['backpack', 'bayong', 'briefcase', 'cane'] as const) this.attach(this.props[name], 'pelvis');
    this.attach(this.props.phone, 'hand_R');
    this.attach(this.props.umbrella, 'hand_R');
    this.props.phone.mesh.position.copy(PHONE_GRIP);
    this.props.phone.mesh.quaternion.copy(PHONE_IN_HAND);
    this.props.umbrella.mesh.position.copy(UMBRELLA_GRIP);
    this.attach(this.props.sunglasses, 'head');
    this.props.sunglasses.mesh.position.set(0, 0.08, 0.106);
    this.attach(this.props.bpo_lanyard, 'chest');
    const depth = LANYARD_DEPTH[outfit.build]!;
    const lanyard = this.props.bpo_lanyard;
    // Swings about the back of the neck loop, not the badge.
    lanyard.hang.position.set(0, (outfit.build === 0 ? 0 : -0.022) + 0.27, (0.149 - 0.17) * depth);
    lanyard.mesh.position.set(0, -0.27, 0.17 * depth);
    lanyard.mesh.scale.z = depth;
    this.setSeated(true);
  }

  /** Shows every build and prop at once, for the GPU prewarm render. */
  stage(on: boolean): void {
    if (!on) {
      this.configure(this.outfit);
      return;
    }
    for (const rig of this.rigs) this.root.add(rig.root);
    for (const m of this.mounts) m.socket.visible = true;
  }

  apply(pose: Pose): void {
    const { rig, outfit } = this;
    const { bind } = rig.template;
    this.setSeated(pose.sit > 0.5);

    // A straight leg has only millimetres of spare reach. Lower the hips
    // before solving rather than letting the IK clamp lift a planted sole.
    if (pose.sit === 0) {
      const reach = bind.thigh_L.position.distanceTo(bind.shin_L.position) +
        bind.shin_L.position.distanceTo(bind.foot_L.position) - 0.003;
      for (let i = 0; i < 2; i++) {
        const hip = i === 0 ? bind.thigh_L.position : bind.thigh_R.position;
        const ankle = pose.feet[i]!;
        const dx = ankle.x - pose.pelvis.x - hip.x + bind.pelvis.position.x;
        const dz = ankle.z - pose.pelvis.z - hip.z + bind.pelvis.position.z;
        // Emergency reach limit for abrupt PBD corrections and stepwell transitions.
        const span = Math.hypot(dx, dz);
        if (span > 0.275) {
          ankle.x -= dx * (1 - 0.275 / span);
          ankle.z -= dz * (1 - 0.275 / span);
        }
        const maxY = ankle.y + Math.sqrt(reach * reach - Math.min(span, 0.275) ** 2);
        pose.pelvis.y = Math.min(pose.pelvis.y, maxY - hip.y + bind.pelvis.position.y);
      }
    }

    // Torso: pelvis stays level, pitch and twist split between spine and chest.
    rig.bones.pelvis.position.copy(pose.pelvis);
    spineE.setFromEuler(scratchEuler.set(pose.spinePitch * 0.55, pose.spineTwist * 0.4, pose.spineRoll * 0.55));
    chestE.setFromEuler(
      scratchEuler.set(pose.spinePitch * 0.45 - pose.breath * 0.008, pose.spineTwist * 0.6, pose.spineRoll * 0.45),
    );
    rotate(rig, 'spine', spineE);
    rotate(rig, 'chest', chestE);
    spineD.copy(spineE);
    chestD.copy(spineE).multiply(chestE);
    spinePos.subVectors(bind.spine.position, bind.pelvis.position).add(pose.pelvis);
    chestPos.subVectors(bind.chest.position, bind.spine.position).applyQuaternion(spineD).add(spinePos);

    endE.setFromEuler(scratchEuler.set(pose.headPitch * 0.4, pose.headYaw * 0.4, pose.headRoll * 0.4));
    rotate(rig, 'neck', endE);
    endE.setFromEuler(
      scratchEuler.set(
        pose.headPitch * 0.6 + pose.lagPitch,
        pose.headYaw * 0.6,
        pose.headRoll * 0.6 + pose.lagRoll,
      ),
    );
    rotate(rig, 'head', endE);

    this.solveArm(pose, 'upperArm_L', 'forearm_L', 'hand_L', 0, 1);
    if (outfit.bag === 'tote' && pose.sit <= 0.5) this.hangTote();
    if (pose.sit <= 0.5 && (outfit.build === LOLA || outfit.build === BUSINESSMAN || outfit.build === LOLO)) {
      const prop = outfit.build === LOLA ? this.props.bayong : outfit.build === LOLO ? this.props.cane : this.props.briefcase;
      prop.socket.quaternion.copy(bind.hand_L.quaternion).invert().multiply(inverse.copy(limbD).invert());
    }
    this.solveArm(pose, 'upperArm_R', 'forearm_R', 'hand_R', 1, -1);
    if (outfit.phone) {
      this.props.phone.socket.visible = pose.phoneOut;
      this.props.phone.hang.rotation.set(pose.phoneScroll, 0, pose.phoneScroll * 0.5);
    }
    let grip: THREE.Quaternion | null = null;
    if (outfit.umbrella) {
      const seated = pose.sit > 0.5;
      grip = seated ? UMBRELLA_LAP_HAND : UMBRELLA_DOWN_HAND;
      this.props.umbrella.mesh.quaternion.copy(seated ? UMBRELLA_LAP_IN_HAND : UMBRELLA_DOWN_IN_HAND);
    } else if (outfit.phone && pose.phoneOut) {
      grip = PHONE_HAND;
    } else if (pose.holdingBill) {
      grip = BILL_HAND;
    }
    // `limbD` is now the right forearm's delta; otherwise the hand simply follows it.
    if (grip) endE.copy(limbD).invert().multiply(grip);
    else endE.identity();
    rotate(rig, 'hand_R', endE);

    this.solveLeg(pose, 'thigh_L', 'shin_L', 'foot_L', 0, 1);
    this.solveLeg(pose, 'thigh_R', 'shin_R', 'foot_R', 1, -1);

    // Hanging things: the badge can only swing away from the chest.
    const tuck = clamp(pose.bagTuck, 0, 1);
    this.props.bpo_lanyard.hang.rotation.set(clamp(pose.swingX, -0.14, 0), 0, clamp(pose.swingZ, -0.12, 0.12));
    this.props.sling_bag.hang.position.set(-tuck * 0.035, 0, -tuck * 0.03);
    this.props.sling_bag.hang.rotation.set(clamp(pose.swingX * 0.3, -0.04, 0.04), 0, clamp(pose.swingZ * 0.4, -0.06, 0.06));
    const tote = pose.sit > 0.5 ? 0.15 : 1;
    if (outfit.bag === 'tote' && pose.sit <= 0.5) {
      this.props.tote_bag.hang.position.set(0.05 - tuck * 0.045, -0.08 + tuck * 0.03, 0.02 + tuck * 0.03);
    }
    this.props.tote_bag.hang.rotation.set(clamp(pose.swingX, -0.2, 0.2) * tote, 0, clamp(pose.swingZ, -0.2, 0.2) * tote);
  }

  /** Frees this slot's bone textures. Geometry is shared; the library owns the palettes. */
  dispose(): void {
    this.uniformGeometry?.dispose();
    for (const rig of this.rigs) rig.mesh.skeleton.dispose();
    this.root.clear();
    this.root.removeFromParent();
  }

  private attach(mount: Mount, name: BoneName): void {
    this.rig.bones[name].add(mount.socket);
    mount.socket.quaternion.copy(this.rig.template.bind[name].quaternion).invert();
  }

  /** Bags ride on the lap when seated and are worn or carried when upright. */
  private setSeated(seated: boolean): void {
    const { outfit } = this;
    const belly = BUILD_BELLY[outfit.build]!;
    const { sling_bag: sling, tote_bag: tote, backpack, bayong, briefcase, cane } = this.props;
    if (outfit.build === KID) {
      const bone = seated ? 'pelvis' : 'chest';
      if (backpack.socket.parent !== this.rig.bones[bone]) this.attach(backpack, bone);
      backpack.mesh.scale.setScalar(0.83);
      backpack.mesh.position.set(0, seated ? 0.188 : 0.015, seated ? 0.18 : -0.128);
      backpack.mesh.rotation.y = seated ? 0 : Math.PI;
    } else if (outfit.build === LOLA || outfit.build === BUSINESSMAN || outfit.build === LOLO) {
      const prop = outfit.build === LOLA ? bayong : outfit.build === LOLO ? cane : briefcase;
      const bone = seated ? 'pelvis' : 'hand_L';
      if (prop.socket.parent !== this.rig.bones[bone]) this.attach(prop, bone);
      if (prop === cane) {
        if (seated) prop.mesh.position.set(0.209, 0.31 / outfit.scale - 0.1 * this.size, 0.34);
        else prop.mesh.position.set(0.003, -0.045, 0.018);
      } else {
        if (seated) prop.mesh.position.set(0, prop === bayong ? 0.198 : 0.21, 0.257);
        else prop.mesh.position.set(0.018, prop === bayong ? -0.26 : -0.248, 0.018);
        prop.mesh.rotation.set(seated ? -0.13 : 0, seated ? 0 : Math.PI / 2, 0);
      }
    }
    if (outfit.bag === 'sling') {
      const bone = seated ? 'pelvis' : 'spine';
      if (sling.socket.parent !== this.rig.bones[bone]) this.attach(sling, bone);
      if (seated) sling.mesh.position.set(0, 0.11, 0.265 + belly * 0.5);
      else sling.mesh.position.set(0.06, 0.07, 0.17 + belly);
      sling.mesh.quaternion.copy(seated ? SLING_ON_LAP : SLING_WORN);
    } else if (outfit.bag === 'tote') {
      const bone = seated ? 'pelvis' : 'hand_L';
      if (tote.socket.parent !== this.rig.bones[bone]) this.attach(tote, bone);
      if (seated) {
        // Lying back on the thighs, handles toward the hands.
        tote.hang.position.set(0, 0.14, 0.29 + belly);
        tote.mesh.position.set(0, 0, 0);
        tote.mesh.quaternion.copy(TOTE_ON_LAP);
      } else {
        // Swings from the handles, 0.28 above the canvas centre.
        tote.hang.position.set(0.05, -0.08, 0.02);
        tote.mesh.position.set(0, -0.28, 0);
      }
    }
  }

  /** A carried tote hangs straight down from the left hand, whatever the arm does. */
  private hangTote(): void {
    const { socket, mesh } = this.props.tote_bag;
    socket.quaternion.copy(this.rig.template.bind.hand_L.quaternion).invert().multiply(inverse.copy(limbD).invert());
    mesh.quaternion.copy(TOTE_AT_SIDE);
  }

  private solveArm(pose: Pose, upper: BoneName, lower: BoneName, hand: BoneName, index: 0 | 1, side: number): void {
    const { bind } = this.rig.template;
    joint.subVectors(bind[upper].position, bind.chest.position).applyQuaternion(chestD).add(chestPos);
    joint.subVectors(pose.hands[index], joint).applyQuaternion(inverse.copy(chestD).invert());
    pole.set(side * 0.4, -0.45, -0.8);
    solveLimb(this.rig, upper, lower, hand, joint);
    limbD.premultiply(chestD);
  }

  private solveLeg(pose: Pose, thigh: BoneName, shin: BoneName, foot: BoneName, index: 0 | 1, side: number): void {
    const { bind } = this.rig.template;
    joint.subVectors(bind[thigh].position, bind.pelvis.position).add(pose.pelvis);
    joint.subVectors(pose.feet[index], joint);
    pole.set(side * pose.footYaw, 0.25, 1);
    solveLimb(this.rig, thigh, shin, foot, joint);
    // Feet stay flat on the floor, toes turned out with the knees.
    endE.setFromEuler(scratchEuler.set(0, side * pose.footYaw, 0));
    endE.premultiply(inverse.copy(limbD).invert());
    rotate(this.rig, foot, endE);
  }
}

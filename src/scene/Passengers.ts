import * as THREE from 'three';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { Spring2, clamp, damp, smoothstep } from '../engine/Spring';
import { BUSINESSMAN, DRESS, KID, LOLA, LOLO, STUDENT, type AssetLibrary } from './AssetLibrary';
import {
  CabinCrowdSolver,
  FootPlantRig,
  applyFixtureGrabToHand,
  createCrowdAgent,
  createFixtureGrab,
  resetCrowdAgent,
  roleWeights,
  updateFixtureGrab,
  type CrowdAgent,
  type CrowdRole,
  type FixtureGrab,
  type StaticKneeCollider,
} from './CabinCrowd';
import { Conductor, type ConductorTarget } from './Conductor';
import {
  BUILD_BELLY,
  BUILD_BROAD,
  BUILD_SPREAD,
  Figure,
  createPose,
  kneeHalfWidth,
  randomOutfit,
  shoulderHalfWidth,
  type Outfit,
  type Pose,
} from './Figure';
import type { Strap } from './JeepInterior';
import { CABIN, KERB_SEATS_Z, OWN_SEATS_Z, VIEWER } from './layout';
import { canvasTexture } from './materials';

type Behavior = 'clasp' | 'rest' | 'phone' | 'drowsy' | 'window';
const BEHAVIORS: readonly Behavior[] = ['clasp', 'rest', 'phone', 'phone', 'drowsy', 'window'];

export type RiderMode = 'seated' | 'standing' | 'pre_alight' | 'rising' | 'walking' | 'sitting';

/** Live environmental cues from the ride so commuter micro-behaviours react to the world. */
export interface CabinContext {
  /** 0 in bright golden hour, ~0.82 in rainy dusk, 1 at night (drives phone screen glow). */
  darkness: number;
  /** True when approaching or stopped at a route stop. */
  nearStop: boolean;
  /** True on scenic coastal stretches or elevated bridges. */
  coastal: boolean;
  /** Side of the jeep with active exterior interest (+1 kerb, -1 own, 0 both). */
  interestSide: 1 | -1 | 0;
}

const DEFAULT_CONTEXT: CabinContext = {
  darkness: 0.5,
  nearStop: false,
  coastal: false,
  interestSide: 1,
};

interface Seat {
  side: 1 | -1;
  z: number;
  taken: boolean;
}

interface Rider {
  id: number;
  figure: Figure;
  pose: Pose;
  mode: RiderMode;
  behavior: Behavior;
  behaviorTime: number;
  seat: Seat | null;
  strap: Strap | null;
  /** Dynamically solved Z position along bench ("sikit-sikit" / iswag gamay). */
  seatZ: number;
  /** 0..1: how tightly packed neighbours are on this bench. */
  tightness: number;
  /** 0..1: pulls seated knees slightly in when a stander/walker is directly adjacent. */
  kneeTuck: number;
  /** 1 fully seated, 0 fully upright. */
  sit: number;
  transition: number;
  yaw: number;
  baseYaw: number;
  path: THREE.Vector3[];
  leaving: boolean;
  exited: boolean;
  paid: boolean;
  /** Driven by Conductor (target) and smoothed here (current). */
  fareReachTarget: number;
  fareReach: number;
  chatting: number;
  relay: number;
  relaySide: number;
  /** Reactive brace on hard braking / cornering / jolts (0..1). */
  brace: number;
  /** Wake-up startle for drowsy riders after road bumps / jolts (0..1). */
  drowsyStartle: number;
  /** Live reaction turning toward windows at stops, landmarks, or coastline (0..1). */
  windowLook: number;
  windowLookDir: 1 | -1;
  /** Subtle glance across aisle or tracking passing konduktor/walkers. */
  glanceYaw: number;
  glanceWeight: number;
  glanceCooldown: number;
  glanceTimer: number;
  /** Pre-alight check kind before standing up. */
  preAlightCheck: 'phone' | 'watch';
  /** Layer-1 oriented-ellipse PBD agent, Layer-2 fixture arm IK, Layer-3 foot-planting rig. */
  agent: CrowdAgent;
  fixtureGrab: FixtureGrab;
  footRig: FootPlantRig;
  lean: Spring2;
  head: Spring2;
  /** Pendulum for hanging accessories. */
  swing: Spring2;
  phase: number;
}

export interface MobileAgentSnapshot {
  id: number;
  role: CrowdRole;
  x: number;
  z: number;
  yaw: number;
  vx: number;
  vz: number;
  yieldSide: -1 | 0 | 1;
  yieldAmount: number;
  squeezeWeight: number;
  jammed: boolean;
  fixtureKind: 'none' | 'pole' | 'strap';
}

export interface CabinInspection {
  riders: number;
  seated: number;
  standing: number;
  walking: number;
  preAlight: number;
  paidCount: number;
  phoneOutCount: number;
  phoneGlowIntensity: number;
  bracingCount: number;
  windowLookingCount: number;
  glancingCount: number;
  drowsyStartledCount: number;
  fareReachingCount: number;
  yieldingStanders: number;
  minShoulderMargin: number;
  minKneeMargin: number;
  minStandingKneeClearance: number;
  /** Minimum signed oriented-capsule clearance across ALL mobile pairs (m; >= 0 means zero overlap). */
  minMobileClearance: number;
  yieldFlipCount: number;
  jammedAgents: number;
  activeFixtureGrips: number;
  doorwayHeadOnOverlap: boolean;
  konduktor: {
    state: string;
    collected: number;
    yielding: boolean;
    jammed: boolean;
    billVisible: boolean;
    fixtureKind: 'none' | 'pole' | 'strap';
    x: number;
    z: number;
    yaw: number;
  };
  mobileAgents: MobileAgentSnapshot[];
}

const WALK_SPEED = 0.96;
const MAX_RIDERS = 15;
const MIN_RIDERS = 8;
const DOOR_Z = (CABIN.doorFront + CABIN.doorBack) / 2;
/** Pooled figure slots: full rush-hour cabin plus overlapping boarders/alighters. */
const SLOTS = MAX_RIDERS + 4;

const PRE_ALIGHT_DURATION = 0.95;
const MIN_SEAT_GAP_BUFFER = 0.036;
const MIN_STANDING_Z_GAP = 0.68;

/** Window pillar Z coordinates per cabin side (from JeepInterior.ts). */
const KERB_PILLARS_Z = [-1.93, -0.7, 0.5, 1.72, 2.84] as const;
const OWN_PILLARS_Z = [-2.85, -1.55, -0.35, 0.95, 2.1, 2.84] as const;

/** Safe bench center Z bounds for 1D personal-space seat-scooting solver. */
const BENCH_SEGMENTS: readonly { side: 1 | -1; minZ: number; maxZ: number; filter: (z: number) => boolean }[] = [
  { side: 1, minZ: -1.64, maxZ: 2.6, filter: () => true },
  { side: -1, minZ: -2.1, maxZ: -0.44, filter: (z) => z < VIEWER.z },
  { side: -1, minZ: 0.66, maxZ: 2.58, filter: (z) => z > VIEWER.z },
];

const handWorld = new THREE.Vector3();

/** Everyone aboard: idle life, micro-behaviours, konduktor, 3-layer PBD/IK crowd & doorway flow. */
export class Passengers {
  readonly group = new THREE.Group();
  readonly konduktor: Conductor;
  readonly crowdSolver = new CabinCrowdSolver();

  private readonly riders: Rider[] = [];
  private readonly seats: Seat[] = [];
  private readonly driver: Figure;
  private readonly driverPose = createPose();
  private readonly driverHead = new Spring2(1.1, 0.4);

  /** Single shared geometry + emissive material + soft warm glow halo for all phone screens. */
  private readonly phoneScreenGeo = new THREE.PlaneGeometry(0.062, 0.136);
  private readonly phoneScreenMat = new THREE.MeshStandardMaterial({
    color: '#d8e6f8',
    emissive: '#ffdfad',
    emissiveIntensity: 0.6,
    roughness: 0.22,
    metalness: 0,
  });
  private readonly phoneGlowGeo = new THREE.PlaneGeometry(0.24, 0.26);
  private readonly phoneGlowTex = phoneGlowTexture();
  private readonly phoneGlowMat = new THREE.MeshBasicMaterial({
    map: this.phoneGlowTex,
    color: '#ffdca8',
    transparent: true,
    opacity: 0.35,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  /** Queued alighting & boarding traffic controller (single-file doorway flow). */
  private alightQueue: { rider: Rider; delay: number }[] = [];
  private boardPending = 0;
  private boardCooldown = 0;

  /** Reused scratch buffers to keep per-frame and 120 Hz step allocations at zero. */
  private readonly conductorTargets: ConductorTarget[] = [];
  private readonly activeAgents: CrowdAgent[] = [];
  private readonly staticKnees: StaticKneeCollider[] = [];
  private readonly kneePool: StaticKneeCollider[] = [];
  private readonly segmentRiders: Rider[] = [];
  private readonly solvedZ: number[] = [];
  private readonly minSep: number[] = [];
  private readonly targetAdapters = new WeakMap<Rider, ConductorTarget>();

  private nextRiderId = 1;
  private time = 0;
  private crowdFlow = 1.0;
  onTap: () => void = () => {};
  private speaker: Rider | null = null;
  private listener: Rider | null = null;
  private chatTime = -1;
  private chatDuration = 0;
  private turn = 0;
  private relayTime = 0;
  private helper: Rider | null = null;

  get chatting(): boolean {
    return !!this.speaker && Math.abs(this.speaker.chatting) > 0.25;
  }

  /** Figures not currently aboard. */
  private readonly free: Figure[] = [];
  private readonly figures: Figure[] = [];
  private readonly rng: () => number;

  constructor(
    private readonly straps: Strap[],
    private readonly assets: AssetLibrary,
    seed: number,
  ) {
    this.group.userData.semanticClass = 'commuter';
    this.rng = mulberry32(seed);
    for (const z of KERB_SEATS_Z) this.seats.push({ side: 1, z, taken: false });
    for (const z of OWN_SEATS_Z) this.seats.push({ side: -1, z, taken: false });
    for (let i = 0; i < SLOTS; i++) this.free.push(this.createFigure(randomOutfit(this.rng)));

    // Dedicated konduktor slot (never shares uniform geometry with commuter pool).
    this.konduktor = new Conductor(assets, this.rng);
    this.group.add(this.konduktor.root);

    // Opening tableau: lively Cebu cabin with mix of builds, props & unpaid riders for the konduktor.
    const seatAt = (side: 1 | -1, z: number) => this.seats.find((s) => s.side === side && s.z === z)!;
    const bare = { bag: null, lanyard: false, phone: false, umbrella: false, sunglasses: false };
    const opening: [Seat, Behavior, Partial<Outfit>, boolean][] = [
      [seatAt(1, -0.96), 'rest', { ...bare, build: LOLA }, true],
      [seatAt(1, -0.4), 'window', { ...bare, build: KID }, true],
      [seatAt(1, 0.17), 'rest', { ...bare, build: BUSINESSMAN }, false],
      [seatAt(1, 0.74), 'clasp', { ...bare, build: DRESS }, false],
      [seatAt(1, 1.88), 'rest', { build: 1, footwear: 4, phone: true }, true],
      [seatAt(1, -1.52), 'rest', { ...bare, build: LOLO }, false],
      [seatAt(-1, -0.72), 'phone', { ...bare, phone: true, build: STUDENT }, true],
      [seatAt(-1, 0.88), 'drowsy', {}, false],
      [seatAt(-1, 2.0), 'window', {}, true],
    ];
    for (const [seat, behavior, overrides, paid] of opening) {
      this.addSeated(seat, behavior, overrides, paid);
    }

    const strap = this.straps.find((s) => s.x > 0 && s.z > 1.15) ?? this.straps[0]!;
    this.addStanding(strap, false);

    this.driver = this.createFigure({
      ...randomOutfit(this.rng),
      ...bare,
      build: 2,
      scale: 1,
      top: '#e6dfd0',
      sunglasses: true,
      footwear: 4,
    });
    this.driver.root.position.set(-0.55, 0, -3.28);
    this.driver.root.rotation.y = Math.PI;
    this.group.add(this.driver.root);

    // Solve initial bench spacing immediately so the first rendered frame has zero overlap.
    this.solveSeatScooting(0, true);
  }

  /** Attaches every slot, build and prop so one render uploads all GPU resources. */
  stage(on: boolean): void {
    this.konduktor.stage(on);
    for (const figure of this.figures) {
      figure.stage(on);
      if (!on) continue;
      if (!figure.root.parent) this.group.add(figure.root);
    }
    if (on) return;
    for (const figure of this.free) figure.root.removeFromParent();
  }

  get count(): number {
    return this.riders.length;
  }

  /** Passenger flow multiplier: 0.00 (quiet sparse ride) to 2.00 (busy rush-hour flow). */
  get crowd(): number {
    return this.crowdFlow;
  }

  setCrowd(value: number): void {
    this.crowdFlow = clamp(Number.isFinite(value) ? value : 1, 0, 2);
    const t = this.crowdFlow / 2;
    const targetMax = Math.round(THREE.MathUtils.lerp(2, MAX_RIDERS, t));
    const targetMin = Math.round(THREE.MathUtils.lerp(1, 14, t));
    const desiredStanders = this.crowdFlow >= 1.65 ? 3 : this.crowdFlow >= 1.2 ? 2 : this.crowdFlow >= 0.5 ? 1 : 0;

    while (this.riders.length > targetMax) {
      const idx = this.riders.findIndex((r) => (r.mode === 'seated' || r.mode === 'standing') && !r.leaving);
      if (idx < 0) break;
      const rider = this.riders[idx]!;
      if (rider.seat) rider.seat.taken = false;
      this.release(rider);
      this.group.remove(rider.figure.root);
      this.free.push(rider.figure);
      this.riders.splice(idx, 1);
    }

    let currentStanders = this.riders.filter((r) => r.strap !== null).length;
    while (currentStanders < desiredStanders && this.riders.length < targetMin && this.free.length > 0) {
      const strap = this.pickSafeStrap();
      if (!strap) break;
      this.addStanding(strap, false);
      currentStanders++;
    }

    while (this.riders.length < targetMin && this.free.length > 0) {
      const freeSeats = this.seats.filter((s) => !s.taken);
      if (freeSeats.length > 0) {
        this.addSeated(this.pick(freeSeats), this.pick(BEHAVIORS), {}, false);
      } else {
        const strap = this.pickSafeStrap();
        if (!strap) break;
        this.addStanding(strap, false);
      }
    }

    this.solveSeatScooting(0, true);
    // Run a single zero-velocity PBD projection pass so newly spawned standers start separated.
    this.populateStaticKnees();
    this.activeAgents.length = 0;
    for (const r of this.riders) {
      if (r.mode === 'standing' || r.mode === 'walking') this.activeAgents.push(r.agent);
    }
    this.activeAgents.push(this.konduktor.agent);
    this.crowdSolver.step(1 / 120, this.activeAgents, this.staticKnees);
    for (const r of this.riders) {
      if (r.mode === 'standing' || r.mode === 'walking') {
        r.figure.root.position.set(r.agent.x, r.figure.root.position.y, r.agent.z);
        r.yaw = r.agent.yaw;
        r.footRig.snap(r.agent.x, r.agent.z, r.yaw, 0.105);
      }
    }
    this.konduktor.syncFromAgent();
    this.konduktor.footRig.snap(this.konduktor.agent.x, this.konduktor.agent.z, this.konduktor.agent.yaw, 0.105);
  }

  /** Frees all figure skeletons, conductor uniform/accessories and shared phone screen resources. */
  dispose(): void {
    this.alightQueue = [];
    this.boardPending = 0;
    this.riders.length = 0;
    this.free.length = 0;
    this.conductorTargets.length = 0;
    this.activeAgents.length = 0;
    this.staticKnees.length = 0;
    this.kneePool.length = 0;
    this.konduktor.dispose();
    for (const figure of this.figures) figure.dispose();
    this.figures.length = 0;
    this.phoneScreenGeo.dispose();
    this.phoneScreenMat.dispose();
    this.phoneGlowGeo.dispose();
    this.phoneGlowTex.dispose();
    this.phoneGlowMat.dispose();
    this.group.clear();
    this.group.removeFromParent();
  }

  /** True while someone is queued, preparing to alight, or moving through the doorway. */
  get doorwayBusy(): boolean {
    if (this.alightQueue.length > 0 || this.boardPending > 0) return true;
    return this.riders.some((r) => {
      if (r.leaving && (r.mode === 'pre_alight' || r.mode === 'rising')) return true;
      const p = r.figure.root.position;
      return r.mode === 'walking' && (r.leaving || p.x > 0.35 || p.z < CABIN.doorBack + 0.25);
    });
  }

  /** After a route jump nobody should be left standing in the doorway; resets PBD locks & foot targets. */
  onWarp(): void {
    this.onDoorClose();
    this.konduktor.reset();
    this.crowdSolver.yieldFlipCount = 0;
    for (let i = this.riders.length - 1; i >= 0; i--) {
      const r = this.riders[i]!;
      if (r.leaving) {
        if (r.seat) r.seat.taken = false;
        this.release(r);
        this.group.remove(r.figure.root);
        this.free.push(r.figure);
        this.riders.splice(i, 1);
      } else if (r.mode === 'walking' || r.mode === 'sitting') {
        if (r.seat) {
          r.mode = 'seated';
          r.sit = 1;
          r.seatZ = r.seat.z;
          r.yaw = r.baseYaw = seatYaw(r.seat);
          r.figure.root.position.set(r.seat.side * CABIN.seatX, 0, r.seat.z);
          resetCrowdAgent(r.agent, r.seat.side * CABIN.seatX, r.seat.z, r.yaw);
        } else if (r.strap) {
          this.holdStrap(r, r.strap);
          const spot = standingSpot(r.strap);
          r.figure.root.position.copy(spot);
          resetCrowdAgent(r.agent, spot.x, spot.z, r.yaw);
          r.footRig.snap(spot.x, spot.z, r.yaw, 0.105);
        }
        r.path.length = 0;
      } else if (r.mode === 'standing' && r.strap) {
        const spot = standingSpot(r.strap);
        r.figure.root.position.copy(spot);
        resetCrowdAgent(r.agent, spot.x, spot.z, r.baseYaw);
        r.yaw = r.baseYaw;
        r.footRig.snap(spot.x, spot.z, r.yaw, 0.105);
      }
      r.fixtureGrab.active = false;
      r.brace = r.pose.spineTwist = 0;
      r.lean.x.reset();
      r.lean.y.reset();
      if (r.mode === 'seated' && r.seat) {
        resetCrowdAgent(r.agent, r.seat.side * CABIN.seatX, r.seat.z, r.yaw);
        r.footRig.snap(r.agent.x, r.agent.z, r.yaw);
      }
      r.fixtureGrab.weight = 0;
      r.fixtureGrab.kind = 'none';
    }
    this.solveSeatScooting(0, true);
  }

  onDoorOpen(rushHub = false): void {
    const flow = this.crowdFlow;
    const rushBoost = rushHub ? 0.35 : 0;
    const effectiveFlow = clamp(flow + rushBoost, 0, 2.2);
    const minTarget = Math.round(THREE.MathUtils.lerp(1, MIN_RIDERS + 4, clamp(effectiveFlow / 2, 0, 1)));
    const maxTarget = Math.round(THREE.MathUtils.lerp(3, MAX_RIDERS, clamp(effectiveFlow / 2, 0, 1)));
    const candidates = this.riders.filter((r) => (r.mode === 'seated' || r.mode === 'standing') && !r.leaving);
    const crowded = this.riders.length >= maxTarget - 1;
    const baseAlight =
      flow < 0.12
        ? this.riders.length > maxTarget
          ? 1
          : 0
        : crowded
          ? Math.ceil(1 + flow * 0.9)
          : this.rng() < 0.45 * effectiveFlow
            ? 2
            : 1;
    const alighting = Math.min(candidates.length, baseAlight);
    for (let i = 0; i < alighting; i++) {
      const rider = candidates.splice(Math.floor(this.rng() * candidates.length), 1)[0]!;
      rider.leaving = true;
      this.alightQueue.push({ rider, delay: 0.35 + i * 1.15 });
    }

    const after = this.riders.length - alighting;
    let boarding = flow < 0.08 ? 0 : Math.round((0.8 + this.rng() * 2.4) * effectiveFlow);
    boarding = clamp(Math.max(boarding, minTarget - after), 0, Math.max(0, maxTarget - after));
    this.boardPending += boarding;
    this.boardCooldown = alighting > 0 ? 0.8 : 0.45;
  }

  onDoorClose(): void {
    this.alightQueue = [];
    this.boardPending = 0;
    for (const r of this.riders) {
      if (r.leaving && (r.mode === 'seated' || r.mode === 'standing' || r.mode === 'pre_alight')) {
        r.leaving = false;
        if (r.mode === 'pre_alight') r.mode = r.seat ? 'seated' : 'standing';
      }
    }
  }

  jolt(strength: number): void {
    for (const r of this.riders) {
      r.footRig.jolt(strength);
      r.head.impulse(this.between(-0.25, 0.25) * strength, this.between(0.3, 0.9) * strength);
      r.lean.impulse(this.between(-0.1, 0.1) * strength, this.between(-0.06, 0.1) * strength);
      r.swing.impulse(this.between(-0.6, 0.2) * strength, this.between(-0.7, 0.7) * strength);
      r.brace = Math.max(r.brace, clamp(strength * 0.85, 0.35, 1));
      if (r.mode === 'seated' && r.behavior === 'drowsy') {
        r.drowsyStartle = Math.max(r.drowsyStartle, clamp(strength * 1.35, 0.55, 1));
      }
    }
    this.konduktor.jolt(strength);
    this.driverHead.impulse(0, strength * 0.4);
  }

  /**
   * 120 Hz Fixed Timestep: body inertia springs, bracing, konduktor path planning,
   * and Layer-1 Hard Oriented-Ellipse PBD Crowd Solver. Skipped completely when paused.
   */
  step(dt: number, physics: JeepPhysics): void {
    const brakeTarget = clamp((-physics.accelLong - 0.45) / 1.0, 0, 1);
    const cornerTarget = clamp((Math.abs(physics.lateral) - 1.25) / 1.1, 0, 0.65);
    const desiredBrace = Math.max(brakeTarget, cornerTarget);

    this.conductorTargets.length = 0;
    this.activeAgents.length = 0;

    for (let i = 0; i < this.riders.length; i++) {
      const r = this.riders[i]!;
      const upright = r.mode !== 'seated' && !(r.mode === 'pre_alight' && r.seat !== null);
      const gain = upright ? 0.07 : 0.045;
      const yaw = r.yaw;
      const wx = physics.inertiaX * gain;
      const wz = physics.inertiaZ * gain;
      const lx = wx * Math.cos(yaw) - wz * Math.sin(yaw) + physics.roll * 0.6;
      const lz = wx * Math.sin(yaw) + wz * Math.cos(yaw) + physics.pitch * 0.4;
      r.lean.step(dt, lx, lz);
      r.head.step(dt, r.lean.x.value * 0.8, r.lean.y.value * 0.8);
      r.swing.step(dt, -(lz / gain) * 0.06, (lx / gain) * 0.06);

      const braceRate = desiredBrace > r.brace ? 9.5 : 2.8;
      r.brace += (desiredBrace - r.brace) * (1 - Math.exp(-braceRate * dt));

      if (brakeTarget > 0.45 && r.mode === 'seated' && r.behavior === 'drowsy') {
        r.drowsyStartle = Math.max(r.drowsyStartle, brakeTarget * 0.8);
      }
      if (r.drowsyStartle > 0) {
        r.drowsyStartle = Math.max(0, r.drowsyStartle - dt * 0.34);
      }

      this.conductorTargets.push(this.getConductorTarget(r));

      // Plan desired velocity for every mobile rider participating in Layer-1 PBD.
      if (r.mode === 'walking' || r.mode === 'standing' || (r.mode === 'pre_alight' && !r.seat)) {
        this.planRiderMotion(r, dt);
        this.activeAgents.push(r.agent);
      }
    }

    // Konduktor fixed-step physics + motion planning into the same Layer-1 PBD pool.
    this.konduktor.stepPhysics(dt, physics);
    this.konduktor.planMotion(dt, physics, this.conductorTargets, this.doorwayBusy);
    this.stepSocial(dt);
    this.activeAgents.push(this.konduktor.agent);

    // Build static seated knee colliders & execute 6-iteration hard PBD non-overlap solve.
    this.populateStaticKnees();
    this.crowdSolver.step(dt, this.activeAgents, this.staticKnees);

    // Sync solved PBD transforms back to riders & advance walking waypoint transitions.
    for (let i = 0; i < this.riders.length; i++) {
      const r = this.riders[i]!;
      if (r.mode === 'walking' || r.mode === 'standing' || (r.mode === 'pre_alight' && !r.seat)) {
        const p = r.figure.root.position;
        p.x = r.agent.x;
        p.z = r.agent.z;
        r.yaw = r.agent.yaw;
        r.footRig.step(dt, r.agent, physics, r.figure.outfit.scale * r.figure.size, this.staticKnees);
        if (r.mode === 'walking') {
          this.checkWalkingWaypoint(r, dt);
        }
      }
    }
    this.konduktor.syncFromAgent();
    this.konduktor.footRig.step(dt, this.konduktor.agent, physics, 1, this.staticKnees);
    this.driverHead.step(dt, physics.lateral * 0.02, -physics.accelLong * 0.025);
  }

  update(dt: number, physics: JeepPhysics, context: CabinContext = DEFAULT_CONTEXT): void {
    this.time += dt;
    const { uTime, uSway, uFlutter } = this.assets.clothUniforms;
    uTime.value = this.time;
    uSway.value.set(
      clamp(physics.inertiaX * 0.006, -0.012, 0.012),
      0,
      clamp(physics.inertiaZ * 0.006, -0.012, 0.012),
    );
    uFlutter.value = 0.0012 + Math.min(1, physics.speed / 10) * 0.0022;

    // Warm phone screen glow scales up naturally at Rainy Dusk and Night.
    const darkness = clamp(context.darkness, 0, 1);
    const flicker = Math.sin(this.time * 3.7) * 0.05 + Math.sin(this.time * 8.1) * 0.03;
    this.phoneScreenMat.emissiveIntensity = THREE.MathUtils.lerp(0.35, 2.2, darkness) + flicker;
    this.phoneGlowMat.opacity = clamp(THREE.MathUtils.lerp(0.03, 0.58, darkness) + flicker * 0.18, 0, 0.8);

    // 1. Remove any exited riders back into pool.
    for (let i = this.riders.length - 1; i >= 0; i--) {
      const r = this.riders[i]!;
      if (!r.exited) continue;
      this.group.remove(r.figure.root);
      this.free.push(r.figure);
      this.riders.splice(i, 1);
    }

    // 2. Queued single-file doorway traffic (alighting clears before boarders step in).
    this.updateDoorwayFlow(dt);

    // 3. Seat-scooting ("sikit-sikit" / iswag gamay) build-aware personal-space solver.
    this.solveSeatScooting(dt, false);

    // 4. Seated knee tucking when any standing/walking/konduktor body is adjacent.
    this.updateSeatedKneeTuck(dt);

    // 5. Konduktor Layer-2 & Layer-3 procedural pose update.
    this.konduktor.updateVisual(dt, this.straps);

    // 6. Advance rider transitions, micro-behaviours, and Layer-2/3 procedural poses.
    for (let i = 0; i < this.riders.length; i++) {
      const rider = this.riders[i]!;
      this.advanceNonPbdStates(rider, dt, physics, context);
      this.composePose(rider, dt, context);
    }

    this.poseDriver(physics);
  }

  /** Diagnostic snapshot of spatial separation, PBD clearance, IK grips, and konduktor state. */
  inspectCabin(): CabinInspection {
    let seated = 0;
    let standing = 0;
    let walking = 0;
    let preAlight = 0;
    let paidCount = 0;
    let phoneOutCount = 0;
    let bracingCount = 0;
    let windowLookingCount = 0;
    let glancingCount = 0;
    let drowsyStartledCount = 0;
    let fareReachingCount = 0;
    let yieldingStanders = 0;
    let jammedAgents = this.konduktor.jammed ? 1 : 0;
    let activeFixtureGrips = this.konduktor.fixtureGrab.weight > 0.2 ? 1 : 0;
    const mobileAgents: MobileAgentSnapshot[] = [];

    for (const r of this.riders) {
      if (r.mode === 'seated' || r.mode === 'sitting') seated++;
      else if (r.mode === 'standing') standing++;
      else if (r.mode === 'walking') walking++;
      else if (r.mode === 'pre_alight') preAlight++;

      if (r.paid) paidCount++;
      if (r.pose.phoneOut) phoneOutCount++;
      if (r.brace > 0.2) bracingCount++;
      if (r.windowLook > 0.25 || r.behavior === 'window') windowLookingCount++;
      if (r.glanceWeight > 0.2 || r.agent.socialWeight > 0.2) glancingCount++;
      if (r.drowsyStartle > 0.1) drowsyStartledCount++;
      if (r.fareReach > 0.2) fareReachingCount++;
      if (r.mode === 'standing' && r.agent.yieldAmount > 0.2) yieldingStanders++;
      if (r.mode === 'walking' || r.mode === 'standing') {
        if (r.agent.jammed) jammedAgents++;
        if (r.fixtureGrab.weight > 0.2) activeFixtureGrips++;
        mobileAgents.push({
          id: r.agent.id,
          role: r.agent.role,
          x: r.agent.x,
          z: r.agent.z,
          yaw: r.agent.yaw,
          vx: r.agent.vx,
          vz: r.agent.vz,
          yieldSide: r.agent.yieldSide,
          yieldAmount: r.agent.yieldAmount,
          squeezeWeight: r.agent.squeezeWeight,
          jammed: r.agent.jammed,
          fixtureKind: r.fixtureGrab.weight > 0.2 ? r.fixtureGrab.kind : 'none',
        });
      }
    }

    const ka = this.konduktor.agent;
    mobileAgents.push({
      id: ka.id,
      role: ka.role,
      x: ka.x,
      z: ka.z,
      yaw: ka.yaw,
      vx: ka.vx,
      vz: ka.vz,
      yieldSide: ka.yieldSide,
      yieldAmount: ka.yieldAmount,
      squeezeWeight: ka.squeezeWeight,
      jammed: ka.jammed,
      fixtureKind: this.konduktor.fixtureGrab.weight > 0.2 ? this.konduktor.fixtureGrab.kind : 'none',
    });

    // Minimum pairwise seated shoulder & knee margins along every bench segment.
    let minShoulderMargin = Infinity;
    let minKneeMargin = Infinity;
    for (const seg of BENCH_SEGMENTS) {
      const list = this.riders
        .filter(
          (r) =>
            (r.mode === 'seated' || r.mode === 'pre_alight') &&
            r.seat !== null &&
            r.seat.side === seg.side &&
            seg.filter(r.seat.z),
        )
        .sort((a, b) => a.figure.root.position.z - b.figure.root.position.z);
      for (let i = 1; i < list.length; i++) {
        const a = list[i - 1]!;
        const b = list[i]!;
        const dz = b.figure.root.position.z - a.figure.root.position.z;
        const shMargin = dz - (shoulderHalfWidth(a.figure.outfit) + shoulderHalfWidth(b.figure.outfit));
        const knMargin =
          dz - (kneeHalfWidth(a.figure.outfit, a.pose.footYaw) + kneeHalfWidth(b.figure.outfit, b.pose.footYaw));
        if (shMargin < minShoulderMargin) minShoulderMargin = shMargin;
        if (knMargin < minKneeMargin) minKneeMargin = knMargin;
      }
    }

    // Minimum seated-knee vs standing-body X clearance for nearby Z pairs.
    let minStandingKneeClearance = Infinity;
    for (const st of this.riders) {
      if (st.mode !== 'standing') continue;
      const sx = st.figure.root.position.x;
      const sz = st.figure.root.position.z;
      const stRadiusX = st.agent.rz;
      for (const se of this.riders) {
        if (se.mode !== 'seated' || !se.seat) continue;
        if (Math.abs(se.figure.root.position.z - sz) > 0.42) continue;
        const kneeReach = (0.38 - se.kneeTuck * 0.05) * se.figure.outfit.scale;
        const kneeX = se.seat.side * (CABIN.seatX - kneeReach);
        const gap = Math.abs(kneeX - sx) - stRadiusX;
        if (gap < minStandingKneeClearance) minStandingKneeClearance = gap;
      }
    }

    // Check doorway head-on overlap between any alighting walker and boarding walker.
    let doorwayHeadOnOverlap = false;
    for (const a of this.riders) {
      if (a.mode !== 'walking' || !a.leaving) continue;
      const ap = a.figure.root.position;
      if (ap.x > 1.15) continue;
      for (const b of this.riders) {
        if (b.mode !== 'walking' || b.leaving) continue;
        const bp = b.figure.root.position;
        if (bp.x > 0.3 || bp.z < CABIN.doorBack + 0.4) {
          if (Math.hypot(ap.x - bp.x, ap.z - bp.z) < 0.75) {
            doorwayHeadOnOverlap = true;
          }
        }
      }
    }

    return {
      riders: this.riders.length,
      seated,
      standing,
      walking,
      preAlight,
      paidCount,
      phoneOutCount,
      phoneGlowIntensity: this.phoneScreenMat.emissiveIntensity,
      bracingCount,
      windowLookingCount,
      glancingCount,
      drowsyStartledCount,
      fareReachingCount,
      yieldingStanders,
      minShoulderMargin: Number.isFinite(minShoulderMargin) ? minShoulderMargin : 1,
      minKneeMargin: Number.isFinite(minKneeMargin) ? minKneeMargin : 1,
      minStandingKneeClearance: Number.isFinite(minStandingKneeClearance) ? minStandingKneeClearance : 1,
      minMobileClearance: Number.isFinite(this.crowdSolver.lastMinClearance)
        ? this.crowdSolver.lastMinClearance
        : 1,
      yieldFlipCount: this.crowdSolver.yieldFlipCount,
      jammedAgents,
      activeFixtureGrips,
      doorwayHeadOnOverlap,
      konduktor: {
        state: this.konduktor.state,
        collected: this.konduktor.collected,
        yielding: this.konduktor.yielding,
        jammed: this.konduktor.jammed,
        billVisible: this.konduktor.billVisible,
        fixtureKind: this.konduktor.fixtureGrab.weight > 0.2 ? this.konduktor.fixtureGrab.kind : 'none',
        x: this.konduktor.position.x,
        z: this.konduktor.position.z,
        yaw: this.konduktor.agent.yaw,
      },
      mobileAgents,
    };
  }

  // --- Layer-1 PBD motion planning & static knee colliders -------------------

  private planRiderMotion(r: Rider, _dt: number): void {
    const a = r.agent;
    const role: CrowdRole =
      r.mode === 'walking' ? (r.leaving ? 'alighting' : 'boarding') : 'standing';
    if (a.role !== role) {
      a.role = role;
      const w = roleWeights(role);
      a.priority = w.priority;
      a.invMass = w.invMass;
    }

    if (r.mode === 'walking') {
      const target = r.path[0];
      if (!target) {
        a.desiredVx = 0;
        a.desiredVz = 0;
        a.inDoorway = false;
        return;
      }
      a.preferredSide = 0;
      a.inDoorway = r.leaving || target.x > 0.45 || a.x > 0.42 || a.z < CABIN.doorBack + 0.15;
      const dx = target.x - a.x;
      const dz = target.z - a.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.02) {
        const build = r.figure.outfit.build;
        const s = Math.min(build === LOLA || build === LOLO ? 0.67 : WALK_SPEED, dist * 5.5);
        a.desiredVx = (dx / dist) * s;
        a.desiredVz = (dz / dist) * s;
        if (s >= 0.15) a.baseYaw = Math.atan2(dx, dz);
      } else {
        a.desiredVx = 0;
        a.desiredVz = 0;
      }
    } else if (r.strap) {
      // Standing rider: gently hold their strap spot when not actively yielding to a passer.
      a.inDoorway = false;
      a.preferredSide = r.strap.x >= 0 ? 1 : -1;
      a.baseYaw = r.baseYaw;
      if (a.yieldPartnerId === 0) {
        const homeX = r.strap.x * 0.22;
        const homeZ = r.strap.z + 0.04;
        const dx = homeX - a.x;
        const dz = homeZ - a.z;
        const dist = Math.hypot(dx, dz);
        if (dist > 0.03) {
          const s = Math.min(0.42, dist * 2.4);
          a.desiredVx = (dx / dist) * s;
          a.desiredVz = (dz / dist) * s;
        } else {
          a.desiredVx = 0;
          a.desiredVz = 0;
        }
      } else {
        a.desiredVx = 0;
        a.desiredVz = 0;
      }
    }
  }

  private checkWalkingWaypoint(r: Rider, dt: number): void {
    const target = r.path[0];
    if (!target) return;
    const p = r.figure.root.position;
    const dist = Math.hypot(target.x - p.x, target.z - p.z);
    // Smooth vertical stepwell transition when boarding/alighting across the kerb step.
    const yRate = 1 - Math.exp(-8 * dt);
    p.y += (target.y - p.y) * yRate;

    const arrivalThreshold = r.path.length === 1 ? 0.16 : 0.14;
    const intermediatePass =
      r.path.length > 1 && Math.abs(target.z - p.z) <= 0.14 && Math.abs(target.x - p.x) <= 0.28;
    if (dist <= arrivalThreshold || intermediatePass) {
      if (Math.abs(target.y - p.y) < 0.08 || r.path.length > 1) {
        p.y = target.y;
      }
      if (!r.leaving && target.x === 0.75) this.onTap();
      r.path.shift();
      if (r.path.length === 0) {
        if (r.leaving) {
          r.exited = true;
        } else if (r.strap) {
          this.holdStrap(r, r.strap);
          r.yaw = r.agent.yaw;
        } else {
          r.mode = 'sitting';
          r.transition = 0;
          r.agent.yieldPartnerId = 0;
          r.agent.yieldSide = 0;
          r.agent.yieldAmount = 0;
        }
      }
    }
  }

  private populateStaticKnees(): void {
    this.staticKnees.length = 0;
    for (let i = 0; i < this.riders.length; i++) {
      const r = this.riders[i]!;
      if (!r.seat) continue;
      if (r.mode !== 'seated' && r.mode !== 'pre_alight' && r.mode !== 'rising' && r.mode !== 'sitting') continue;
      const idx = this.staticKnees.length;
      let slot = this.kneePool[idx];
      if (!slot) {
        slot = { x: 0, z: 0, radius: 0.1, side: 1 };
        this.kneePool[idx] = slot;
      }
      const scale = r.figure.outfit.scale;
      if (r.mode === 'rising' || r.mode === 'sitting') {
        slot.x = r.figure.root.position.x;
        slot.z = r.figure.root.position.z;
        slot.radius = 0.18 * scale;
      } else {
        const kneeReach = (0.36 - r.kneeTuck * 0.05) * scale;
        slot.x = r.seat.side * (CABIN.seatX - kneeReach);
        slot.z = r.seatZ;
        slot.radius = 0.095 * scale;
      }
      slot.side = r.seat.side;
      this.staticKnees.push(slot);
    }
  }

  private getConductorTarget(r: Rider): ConductorTarget {
    let adapter = this.targetAdapters.get(r);
    if (!adapter) {
      adapter = {
        get id() {
          return r.id;
        },
        get position() {
          return r.figure.root.position;
        },
        get side(): 1 | -1 | 0 {
          return r.seat ? r.seat.side : 0;
        },
        get mode() {
          return r.mode;
        },
        get leaving() {
          return r.leaving;
        },
        get paid() {
          return r.paid;
        },
        set paid(v: boolean) {
          r.paid = v;
        },
        get fareReachTarget() {
          return r.fareReachTarget;
        },
        set fareReachTarget(v: number) {
          r.fareReachTarget = v;
        },
      };
      this.targetAdapters.set(r, adapter);
    }
    return adapter;
  }

  // --- doorway traffic controller (single-file queueing) ---------------------

  private updateDoorwayFlow(dt: number): void {
    if (this.alightQueue.length > 0) {
      for (const task of this.alightQueue) task.delay -= dt;
      for (let i = 0; i < this.alightQueue.length; ) {
        const task = this.alightQueue[i]!;
        if (task.delay > 0) {
          i++;
          continue;
        }
        this.alightQueue.splice(i, 1);
        if (this.riders.includes(task.rider) && task.rider.leaving) {
          this.beginAlighting(task.rider);
        }
      }
    }

    if (this.boardPending <= 0) return;
    if (this.boardCooldown > 0) this.boardCooldown -= dt;

    const alightersClearing =
      this.alightQueue.length > 0 ||
      this.riders.some((r) => r.leaving && !r.exited);
    if (alightersClearing) return;

    const entranceOccupied = this.riders.some((r) => {
      if (r.leaving || r.mode !== 'walking') return false;
      const p = r.figure.root.position;
      return p.x > 0.32 || p.z < CABIN.doorBack + 0.52;
    });
    if (entranceOccupied || this.boardCooldown > 0) return;

    if (this.board()) {
      this.boardPending--;
      this.boardCooldown = 0.72;
    } else {
      this.boardPending = 0;
    }
  }

  // --- build-aware seat-scooting solver ("sikit-sikit" / iswag gamay) --------

  private solveSeatScooting(dt: number, snap: boolean): void {
    const smooth = snap ? 1 : 1 - Math.exp(-4.8 * dt);

    for (const seg of BENCH_SEGMENTS) {
      this.segmentRiders.length = 0;
      for (let i = 0; i < this.riders.length; i++) {
        const r = this.riders[i]!;
        if (
          r.seat &&
          r.seat.side === seg.side &&
          seg.filter(r.seat.z) &&
          (r.mode === 'seated' || r.mode === 'sitting' || r.mode === 'pre_alight')
        ) {
          this.segmentRiders.push(r);
        }
      }
      const n = this.segmentRiders.length;
      if (n === 0) continue;

      this.segmentRiders.sort((a, b) => a.seat!.z - b.seat!.z);
      this.solvedZ.length = n;
      this.minSep.length = Math.max(0, n - 1);

      for (let i = 0; i < n; i++) {
        this.solvedZ[i] = clamp(this.segmentRiders[i]!.seat!.z, seg.minZ, seg.maxZ);
      }
      for (let i = 0; i < n - 1; i++) {
        const a = this.segmentRiders[i]!.figure.outfit;
        const b = this.segmentRiders[i + 1]!.figure.outfit;
        this.minSep[i] = shoulderHalfWidth(a) + shoulderHalfWidth(b) + MIN_SEAT_GAP_BUFFER;
      }

      for (let iter = 0; iter < 8; iter++) {
        for (let i = 0; i < n - 1; i++) {
          const gap = this.solvedZ[i + 1]! - this.solvedZ[i]!;
          const need = this.minSep[i]!;
          if (gap < need) {
            const push = (need - gap) * 0.5;
            this.solvedZ[i] = this.solvedZ[i]! - push;
            this.solvedZ[i + 1] = this.solvedZ[i + 1]! + push;
          }
        }
        if (this.solvedZ[0]! < seg.minZ) this.solvedZ[0] = seg.minZ;
        for (let i = 1; i < n; i++) {
          const minAllowed = this.solvedZ[i - 1]! + this.minSep[i - 1]!;
          if (this.solvedZ[i]! < minAllowed) this.solvedZ[i] = minAllowed;
        }
        if (this.solvedZ[n - 1]! > seg.maxZ) this.solvedZ[n - 1] = seg.maxZ;
        for (let i = n - 2; i >= 0; i--) {
          const maxAllowed = this.solvedZ[i + 1]! - this.minSep[i]!;
          if (this.solvedZ[i]! > maxAllowed) this.solvedZ[i] = maxAllowed;
        }
      }

      for (let i = 0; i < n; i++) {
        const r = this.segmentRiders[i]!;
        const targetZ = clamp(this.solvedZ[i]!, seg.minZ, seg.maxZ);
        r.seatZ += (targetZ - r.seatZ) * smooth;
        if (r.mode === 'seated' || r.mode === 'pre_alight') {
          r.figure.root.position.z = r.seatZ;
        }

        let nearest = Infinity;
        if (i > 0) nearest = Math.min(nearest, targetZ - this.solvedZ[i - 1]!);
        if (i < n - 1) nearest = Math.min(nearest, this.solvedZ[i + 1]! - targetZ);
        const tightTarget = smoothstep(0.68, 0.5, nearest);
        r.tightness += (tightTarget - r.tightness) * smooth;
      }
    }
  }

  private updateSeatedKneeTuck(dt: number): void {
    const ease = 1 - Math.exp(-6.5 * dt);
    const kp = this.konduktor.position;
    for (let i = 0; i < this.riders.length; i++) {
      const r = this.riders[i]!;
      if (r.mode !== 'seated' || !r.seat) continue;
      const pz = r.figure.root.position.z;
      let nearAisle = Math.abs(kp.z - pz) < 0.58;
      if (!nearAisle) {
        for (let j = 0; j < this.riders.length; j++) {
          const other = this.riders[j]!;
          if (other.mode !== 'standing' && other.mode !== 'walking') continue;
          if (Math.abs(other.figure.root.position.z - pz) < 0.52) {
            nearAisle = true;
            break;
          }
        }
      }
      r.kneeTuck += ((nearAisle ? 1 : 0) - r.kneeTuck) * ease;
    }
  }

  // --- spawning and movement -------------------------------------------------

  private createFigure(outfit: Outfit): Figure {
    const figure = new Figure(this.assets, outfit);
    figure.attachPhoneScreen(this.phoneScreenGeo, this.phoneScreenMat, this.phoneGlowGeo, this.phoneGlowMat);
    this.figures.push(figure);
    return figure;
  }

  private between(min: number, max: number): number {
    return min + this.rng() * (max - min);
  }

  private pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.rng() * items.length)]!;
  }

  private pickSafeStrap(): Strap | null {
    const candidates = this.straps.filter((s) => {
      if (s.held) return false;
      if (s.z <= CABIN.doorBack + 0.55 || s.z > 2.25) return false;
      if (Math.abs(s.z - VIEWER.z) < 0.65) return false;
      for (const r of this.riders) {
        if (r.strap && Math.abs(r.strap.z - s.z) < MIN_STANDING_Z_GAP) return false;
      }
      return true;
    });
    if (candidates.length === 0) return null;
    return this.pick(candidates);
  }

  private createRider(figure: Figure, seat: Seat | null, overrides: Partial<Outfit> = {}, paid = false): Rider {
    const worn = new Set(this.riders.map((r) => r.figure.outfit.top));
    const adjacentBuilds = new Set(
      this.riders
        .filter((r) => seat && r.seat && r.seat.side === seat.side && Math.abs(r.seat.z - seat.z) < 0.72)
        .map((r) => r.figure.outfit.build),
    );
    let outfit = randomOutfit(this.rng, overrides.build);
    for (
      let i = 0;
      i < 8 &&
      ((outfit.build !== STUDENT && worn.has(outfit.top)) ||
        (overrides.build === undefined && adjacentBuilds.has(outfit.build)));
      i++
    ) {
      outfit = randomOutfit(this.rng, overrides.build);
    }
    const crowded = this.riders.some(
      (r) =>
        seat &&
        r.seat &&
        r.seat.side === seat.side &&
        Math.abs(r.seat.z - seat.z) < 0.7 &&
        BUILD_BROAD[r.figure.outfit.build],
    );
    if (crowded && BUILD_BROAD[outfit.build]) outfit.build -= 2;
    const finalOutfit = { ...outfit, ...overrides };
    figure.configure(finalOutfit);

    const id = this.nextRiderId++;
    const rx = clamp(shoulderHalfWidth(finalOutfit), 0.21, 0.25);
    const rz = clamp((0.122 + (BUILD_BELLY[finalOutfit.build] ?? 0) * 0.65) * finalOutfit.scale, 0.12, 0.145);

    const rider: Rider = {
      id,
      figure,
      pose: createPose(),
      mode: 'walking',
      behavior: this.pick(BEHAVIORS),
      behaviorTime: this.between(14, 36),
      seat: null,
      strap: null,
      seatZ: seat ? seat.z : 0,
      tightness: 0,
      kneeTuck: 0,
      sit: 0,
      transition: 0,
      yaw: 0,
      baseYaw: 0,
      path: [],
      leaving: false,
      exited: false,
      paid,
      fareReachTarget: 0,
      fareReach: 0,
      chatting: 0,
      relay: 0,
      relaySide: 0,
      brace: 0,
      drowsyStartle: 0,
      windowLook: 0,
      windowLookDir: this.rng() < 0.5 ? 1 : -1,
      glanceYaw: 0,
      glanceWeight: 0,
      glanceCooldown: this.between(4, 14),
      glanceTimer: 0,
      preAlightCheck: finalOutfit.phone ? 'phone' : 'watch',
      agent: createCrowdAgent(id, 'boarding', rx, rz),
      fixtureGrab: createFixtureGrab(),
      footRig: new FootPlantRig(),
      lean: new Spring2(this.between(0.85, 1.15), 0.32),
      head: new Spring2(this.between(1.3, 1.7), 0.22),
      swing: new Spring2(this.between(1.2, 1.5), 0.12),
      phase: this.rng() * 20,
    };
    this.riders.push(rider);
    this.group.add(figure.root);
    return rider;
  }

  private addSeated(seat: Seat, behavior: Behavior, overrides: Partial<Outfit>, paid = false): void {
    const rider = this.createRider(this.free.pop()!, seat, overrides, paid);
    seat.taken = true;
    rider.seat = seat;
    rider.seatZ = seat.z;
    rider.behavior = behavior;
    rider.mode = 'seated';
    rider.sit = 1;
    rider.yaw = rider.baseYaw = seatYaw(seat);
    rider.figure.root.position.set(seat.side * CABIN.seatX, 0, seat.z);
    resetCrowdAgent(rider.agent, seat.side * CABIN.seatX, seat.z, rider.yaw);
  }

  private addStanding(strap: Strap, paid = false): void {
    const build = this.rng() < 0.5 ? 0 : 1;
    const rider = this.createRider(
      this.free.pop()!,
      null,
      {
        build,
        bag: this.rng() < 0.55 ? 'sling' : null,
        lanyard: false,
        umbrella: false,
        footwear: 3,
      },
      paid,
    );
    this.holdStrap(rider, strap);
    const spot = standingSpot(strap);
    rider.figure.root.position.copy(spot);
    resetCrowdAgent(rider.agent, spot.x, spot.z, rider.yaw);
    rider.footRig.snap(spot.x, spot.z, rider.yaw, 0.105);
  }

  private holdStrap(rider: Rider, strap: Strap): void {
    strap.held = true;
    rider.strap = strap;
    rider.mode = 'standing';
    const base =
      strap.x > 0
        ? this.pick([Math.PI * 0.78, Math.PI * 0.22, Math.PI * 0.5])
        : this.pick([-Math.PI * 0.78, -Math.PI * 0.22, -Math.PI * 0.5]);
    rider.yaw = rider.baseYaw = base;
    rider.agent.role = 'standing';
    const w = roleWeights('standing');
    rider.agent.priority = w.priority;
    rider.agent.invMass = w.invMass;
    rider.agent.baseYaw = base;
  }

  private release(rider: Rider): void {
    if (rider.strap) rider.strap.held = false;
    rider.strap = null;
  }

  private beginAlighting(rider: Rider): void {
    if (rider.mode === 'seated' || rider.mode === 'standing') {
      rider.mode = 'pre_alight';
      rider.transition = 0;
      rider.preAlightCheck = rider.figure.outfit.phone ? 'phone' : 'watch';
    }
  }

  private walkOut(rider: Rider): void {
    const from = rider.figure.root.position;
    rider.mode = 'walking';
    const startX = clamp(from.x, -0.34, 0.34);
    from.x = startX;
    resetCrowdAgent(rider.agent, startX, from.z, rider.yaw);
    rider.agent.role = 'alighting';
    const w = roleWeights('alighting');
    rider.agent.priority = w.priority;
    rider.agent.invMass = w.invMass;
    rider.footRig.snap(startX, from.z, rider.yaw, 0.1);
    rider.path = [
      new THREE.Vector3(0.02, 0, from.z),
      new THREE.Vector3(0.08, 0, DOOR_Z + 0.05),
      new THREE.Vector3(0.9, 0, DOOR_Z),
      new THREE.Vector3(1.38, -0.34, DOOR_Z),
      new THREE.Vector3(1.9, CABIN.road, DOOR_Z + 0.2),
    ];
    if (rider.seat) rider.seat.taken = false;
    rider.seat = null;
  }

  private board(): boolean {
    const freeSeats = this.seats.filter((s) => !s.taken);
    const safeStrap = this.pickSafeStrap();
    const standers = this.riders.filter((r) => r.strap !== null).length;
    const maxStanders = this.crowdFlow >= 1.5 ? 4 : 2;
    const wantsStrap = standers < maxStanders && safeStrap !== null && (this.rng() < 0.24 || freeSeats.length === 0);
    if (!wantsStrap && freeSeats.length === 0) return false;
    const figure = this.free.pop();
    if (!figure) return false;

    const build = wantsStrap ? this.pick([0, 1, STUDENT, DRESS]) : undefined;
    let seat = wantsStrap ? null : this.pick(freeSeats);
    const rider = this.createRider(figure, seat, build === undefined ? {} : { build }, false);
    const cast = rider.figure.outfit.build;
    if (seat && (cast === LOLA || cast === LOLO) && this.rng() < 0.65) {
      seat = freeSeats.reduce((a, b) => Math.abs(a.z - DOOR_Z) < Math.abs(b.z - DOOR_Z) ? a : b);
    }
    rider.figure.root.position.set(1.7, CABIN.road + 0.2, DOOR_Z);
    rider.yaw = rider.baseYaw = -Math.PI / 2;
    resetCrowdAgent(rider.agent, 1.7, DOOR_Z, -Math.PI / 2);
    rider.agent.inDoorway = true;
    rider.footRig.snap(1.7, DOOR_Z, -Math.PI / 2, 0.1);

    const entry = [
      new THREE.Vector3(1.3, -0.34, DOOR_Z),
      new THREE.Vector3(0.75, 0, DOOR_Z),
      new THREE.Vector3(0.05, 0, DOOR_Z + 0.15),
    ];

    if (!seat && safeStrap) {
      safeStrap.held = true;
      rider.strap = safeStrap;
      const spot = standingSpot(safeStrap);
      rider.path = [...entry, new THREE.Vector3(0.02, 0, spot.z), spot];
    } else if (seat) {
      seat.taken = true;
      rider.seat = seat;
      rider.seatZ = seat.z;
      rider.path = [...entry, new THREE.Vector3(0.02, 0, seat.z), new THREE.Vector3(seat.side * 0.34, 0, seat.z)];
    } else {
      return false;
    }
    return true;
  }

  /** Advances seated/pre_alight/rising/sitting state timers & micro-behaviour reactions. */
  private advanceNonPbdStates(rider: Rider, dt: number, physics: JeepPhysics, context: CabinContext): void {
    const position = rider.figure.root.position;
    const reachRate = rider.fareReachTarget > rider.fareReach ? 7.5 : 4.5;
    rider.fareReach += (rider.fareReachTarget - rider.fareReach) * (1 - Math.exp(-reachRate * dt));

    switch (rider.mode) {
      case 'seated': {
        rider.behaviorTime -= dt;
        if (rider.behaviorTime <= 0) {
          rider.behaviorTime = this.between(14, 36);
          rider.behavior = this.pick(BEHAVIORS);
        }
        rider.yaw = seatYaw(rider.seat!);
        this.updateRiderReactions(rider, dt, physics, context);
        break;
      }
      case 'standing': {
        this.updateRiderReactions(rider, dt, physics, context);
        break;
      }
      case 'pre_alight': {
        rider.transition = Math.min(1, rider.transition + dt / PRE_ALIGHT_DURATION);
        if (rider.transition >= 1) {
          if (rider.seat) {
            rider.mode = 'rising';
            rider.transition = 0;
          } else {
            this.release(rider);
            this.walkOut(rider);
          }
        }
        break;
      }
      case 'rising': {
        const seat = rider.seat!;
        rider.transition = Math.min(1, rider.transition + dt / 1.05);
        const t = smoothstep(0, 1, rider.transition);
        rider.sit = 1 - t;
        position.x = THREE.MathUtils.lerp(seat.side * CABIN.seatX, seat.side * 0.34, t);
        if (rider.transition >= 1) this.walkOut(rider);
        break;
      }
      case 'sitting': {
        const seat = rider.seat!;
        rider.transition = Math.min(1, rider.transition + dt / 1.2);
        const t = smoothstep(0, 1, rider.transition);
        rider.sit = t;
        rider.yaw = dampAngle(rider.yaw, seatYaw(seat), 7, dt);
        position.x = THREE.MathUtils.lerp(seat.side * 0.34, seat.side * CABIN.seatX, t);
        position.z = damp(position.z, rider.seatZ, 6, dt);
        if (rider.transition >= 1) {
          rider.mode = 'seated';
          rider.baseYaw = seatYaw(seat);
        }
        break;
      }
      case 'walking':
        break;
    }
  }

  /** Ride-state and proximity triggers for window looking and across-aisle / konduktor glances. */
  private updateRiderReactions(rider: Rider, dt: number, physics: JeepPhysics, context: CabinContext): void {
    const pos = rider.figure.root.position;
    const ease = 1 - Math.exp(-3.5 * dt);

    const wantWindow =
      rider.behavior !== 'drowsy' &&
      rider.fareReach < 0.15 &&
      (context.nearStop ||
        physics.state === 'SLOWING_FOR_STOP' ||
        physics.state === 'STOPPED_DOOR_OPEN' ||
        (context.coastal && ((rider.id + Math.floor(this.time / 12)) % 3 === 0)));
    const windowTarget = wantWindow ? (rider.behavior === 'phone' ? 0.45 : 1) : 0;
    rider.windowLook += (windowTarget - rider.windowLook) * ease;
    if (wantWindow && context.interestSide !== 0 && rider.seat) {
      rider.windowLookDir =
        rider.seat.side === context.interestSide ? (rider.seat.side > 0 ? -1 : 1) : rider.seat.side > 0 ? 1 : -1;
    }

    const kp = this.konduktor.position;
    const kDist = Math.hypot(kp.x - pos.x, kp.z - pos.z);
    const konduktorNear = kDist < 1.55 && this.konduktor.state !== 'idle';

    let targetGlanceWeight = 0;
    let targetGlanceYaw = rider.glanceYaw;

    if (rider.fareReach > 0.08 || konduktorNear) {
      targetGlanceYaw = clamp(localLookYaw(pos, rider.yaw, kp.x, kp.z), -1.15, 1.15);
      targetGlanceWeight = rider.fareReach > 0.08 ? 1 : smoothstep(1.55, 0.55, kDist) * 0.85;
    } else if (rider.mode === 'standing' && rider.agent.hasSocialTarget && rider.agent.socialWeight > 0.08) {
      // Layer-2 social gaze when someone squeezes past a standing rider within 0.85 m.
      targetGlanceYaw = clamp(
        localLookYaw(pos, rider.yaw, rider.agent.socialTargetX, rider.agent.socialTargetZ),
        -1.05,
        1.05,
      );
      targetGlanceWeight = rider.agent.socialWeight * 0.85;
    } else {
      let nearestWalkerDist = 1.35;
      let walkerX = 0;
      let walkerZ = 0;
      let foundWalker = false;
      for (let i = 0; i < this.riders.length; i++) {
        const other = this.riders[i]!;
        if (other === rider || other.mode !== 'walking') continue;
        const op = other.figure.root.position;
        const d = Math.hypot(op.x - pos.x, op.z - pos.z);
        if (d < nearestWalkerDist) {
          nearestWalkerDist = d;
          walkerX = op.x;
          walkerZ = op.z;
          foundWalker = true;
        }
      }
      if (foundWalker && rider.behavior !== 'drowsy') {
        targetGlanceYaw = clamp(localLookYaw(pos, rider.yaw, walkerX, walkerZ), -1.1, 1.1);
        targetGlanceWeight = smoothstep(1.35, 0.45, nearestWalkerDist) * 0.75;
      } else if (rider.mode === 'seated' && rider.seat && (rider.behavior === 'rest' || rider.behavior === 'clasp')) {
        if (rider.glanceTimer > 0) {
          rider.glanceTimer -= dt;
          targetGlanceWeight = 0.78;
        } else {
          rider.glanceCooldown -= dt;
          if (rider.glanceCooldown <= 0) {
            rider.glanceCooldown = this.between(6, 15);
            const across = this.pickAcrossAisleRider(rider);
            if (across) {
              targetGlanceYaw = clamp(
                localLookYaw(pos, rider.yaw, across.figure.root.position.x, across.figure.root.position.z),
                -0.85,
                0.85,
              );
              rider.glanceTimer = this.between(2.0, 3.8);
              targetGlanceWeight = 0.78;
            }
          }
        }
      }
    }

    rider.glanceYaw += (targetGlanceYaw - rider.glanceYaw) * (1 - Math.exp(-5 * dt));
    rider.glanceWeight += (targetGlanceWeight - rider.glanceWeight) * (1 - Math.exp(-4.5 * dt));
  }

  private pickAcrossAisleRider(rider: Rider): Rider | null {
    if (!rider.seat) return null;
    const oppositeSide = -rider.seat.side;
    let best: Rider | null = null;
    let bestDist = 2.0;
    for (let i = 0; i < this.riders.length; i++) {
      const other = this.riders[i]!;
      if (!other.seat || other.seat.side !== oppositeSide || other.mode !== 'seated') continue;
      const d = Math.abs(other.figure.root.position.z - rider.figure.root.position.z);
      if (d < bestDist && this.rng() < 0.7) {
        bestDist = d;
        best = other;
      }
    }
    return best;
  }

  // --- Layer 2 & Layer 3 posing ----------------------------------------------

  private stepSocial(dt: number): void {
    const target = this.konduktor.targetRider;
    const collecting = this.konduktor.state === 'collecting';
    if (!collecting) {
      this.helper = null;
      this.relayTime = 0;
    } else if (target && target.side !== 0 && this.relayTime === 0) {
      let nearest = 0.72;
      for (const r of this.riders) {
        if (r.mode !== 'seated' || r.seat?.side !== target.side || r.id === target.id ||
            r.figure.outfit.umbrella || r.figure.outfit.build === KID) continue;
        const dz = target.position.z - r.seatZ;
        if (Math.abs(dz) >= nearest) continue;
        nearest = Math.abs(dz);
        this.helper = r;
        r.relaySide = Math.sign(dz) * target.side;
      }
    }
    if (collecting) this.relayTime += dt;

    this.chatTime += dt;
    if (this.speaker && this.listener && (this.chatTime > this.chatDuration ||
        this.speaker.mode !== 'seated' || this.listener.mode !== 'seated' ||
        !this.riders.includes(this.speaker) || !this.riders.includes(this.listener))) {
      this.speaker = this.listener = null;
      this.chatTime = -this.between(5, 14);
    }
    if (!this.speaker && this.chatTime >= 0) {
      let best = -1;
      for (const a of this.riders) {
        if (a.mode !== 'seated' || !a.seat || a.behavior === 'drowsy') continue;
        for (const b of this.riders) {
          if (b.id <= a.id || b.mode !== 'seated' || b.seat?.side !== a.seat.side ||
              b.behavior === 'drowsy' || Math.abs(a.seatZ - b.seatZ) > 0.7) continue;
          const family = a.figure.outfit.build === KID || b.figure.outfit.build === KID;
          const companions = family && (a.figure.outfit.build === LOLA || b.figure.outfit.build === LOLA);
          const score = this.rng() + (companions && this.chatDuration === 0 ? 2 : family ? 0.18 : 0);
          if (score <= best) continue;
          best = score;
          this.speaker = a;
          this.listener = b;
        }
      }
      this.chatDuration = this.between(6, 11);
      this.chatTime = this.speaker ? 0 : -3;
      this.turn = 0;
    }
    const a = this.speaker, b = this.listener;
    const active = a && b && Math.max(a.brace, b.brace) < 0.32 && target?.id !== a.id && target?.id !== b.id &&
      this.helper !== a && this.helper !== b && Math.max(a.fareReach, b.fareReach) < 0.05;
    if (active && this.chatTime > this.turn) {
      this.speaker = b;
      this.listener = a;
      this.turn = this.chatTime + this.between(1.5, 2.8);
    }
    for (const r of this.riders) {
      const other = r === a ? b : r === b ? a : null;
      const side = active && other && r.seat ? Math.sign(other.seatZ - r.seatZ) * r.seat.side : 0;
      r.chatting = damp(r.chatting, side, 6, dt);
      r.relay = damp(r.relay, r === this.helper && r.brace < 0.35 ? 1 : 0, 10, dt);
    }
  }

  private composePose(rider: Rider, dt: number, context: CabinContext): void {
    const { pose, figure, sit, agent } = rider;
    const { outfit } = figure;
    const t = this.time + rider.phase;
    const walking = rider.mode === 'walking';
    const uprightMobile = walking || rider.mode === 'standing' || (rider.mode === 'pre_alight' && !rider.seat);
    const speed = uprightMobile ? Math.hypot(agent.vx, agent.vz) : 0;
    const belly = BUILD_BELLY[outfit.build]!;
    const hang = 0.262 + BUILD_SPREAD[outfit.build]! - rider.tightness * 0.024;
    figure.root.rotation.y = rider.yaw;

    const leanX = rider.lean.x.value;
    const leanZ = rider.lean.y.value;
    const brace = rider.brace;
    const squeeze = uprightMobile ? agent.squeezeWeight : 0;
    const tuck = uprightMobile ? Math.max(agent.yieldAmount, squeeze) : 0;

    const hinge = Math.sin(clamp(sit, 0, 1) * Math.PI) * 0.45;
    const size = figure.size;
    const kid = outfit.build === KID;
    const seatY = CABIN.seatHeight / outfit.scale + 0.1 * size;
    pose.pelvis.set(0, THREE.MathUtils.lerp(0.886 * size, seatY, sit), 0);
    if (uprightMobile) {
      pose.pelvis.x += leanX * 0.28;
      pose.pelvis.z += leanZ * 0.28;
      pose.pelvis.y -= rider.footRig.dip / outfit.scale;
      // Grounded hip weight-shift sway when stopped/waiting in a jam with both feet planted.
      if (speed < 0.08 && rider.footRig.bothPlanted) {
        pose.pelvis.x += Math.sin(t * 0.92) * 0.011;
      } else if (speed > 0.18) {
        pose.pelvis.y += Math.abs(Math.sin(t * 6.5)) * 0.015;
      }
    }
    pose.sit = sit;

    const spreadScale = (1 - rider.tightness * 0.55) * (1 - rider.kneeTuck * 0.35);
    pose.footYaw = outfit.kneeSpread * spreadScale * sit + (uprightMobile ? 0.05 : 0);

    const preTuck = rider.mode === 'pre_alight' && rider.seat ? smoothstep(0, 0.8, rider.transition) * 0.08 : 0;
    const seatedFootZ = 0.385 - rider.kneeTuck * 0.055 - preTuck;

    // Layer 3: Grounded Foot-Planting & Micro-Sidestep Leg IK for upright mobile agents.
    if (uprightMobile) {
      rider.footRig.pose(agent, outfit.scale, pose.feet);
      for (const foot of pose.feet) foot.y += 0.08 * (size - 1);
    } else {
      for (let i = 0; i < 2; i++) {
        const side = i === 0 ? 1 : -1;
        const kick = kid ? side * Math.sin(t * 3.9) * 0.084 * (1 - brace) * sit : 0;
        pose.feet[i]!.set(
          side * (0.096 + Math.sin(pose.footYaw) * 0.36) * size,
          0.08 * size + (kid ? (seatY - 0.55 * size) * sit + kick * kick * 1.65 : 0),
          seatedFootZ * size * sit + kick,
        );
      }
    }

    // Default hands for upright/transitioning postures.
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? 1 : -1;
      const hand = pose.hands[i]!;
      hand.set(side * (hang - tuck * 0.055) * size, pose.pelvis.y - 0.07 * size + tuck * 0.04, 0.05 + tuck * 0.07);
      if (walking && speed > 0.16) {
        const swing = Math.sin(t * 6.5 + i * Math.PI) * Math.min(1, speed / 0.8) * (1 - tuck * 0.7);
        hand.z += -swing * 0.11;
      }
    }

    let headPitch = 0.04 - outfit.slouch * 0.4;
    let headYaw = Math.sin(t * 0.17) * 0.12;
    let headRoll = Math.sin(t * 0.11) * 0.04;
    let spinePitch = walking && speed > 0.12 ? 0.055 : 0.03 + outfit.slouch * (0.4 + 0.6 * sit);
    let spineRollExtra = 0;
    let twist = 0;
    let phoneOut = false;
    let phoneScroll = 0;

    if (rider.mode === 'seated' || (rider.mode === 'pre_alight' && rider.seat)) {
      const behavior = rider.behavior === 'phone' && !outfit.phone ? 'rest' : rider.behavior;
      const [left, right] = pose.hands;
      switch (behavior) {
        case 'clasp':
          left.set(0.04, 0.66, 0.215 + belly);
          right.set(-0.04, 0.652, 0.222 + belly);
          break;
        case 'rest':
          left.set(0.115 - rider.tightness * 0.02, 0.65, 0.23 + belly);
          right.set(-0.115 + rider.tightness * 0.02, 0.65, 0.23 + belly);
          break;
        case 'phone': {
          const textingBurst = Math.sin(t * 0.45) > 0.25 ? 1 : 0;
          const scrollWave = Math.sin(t * 2.4) * 0.012;
          const typeWave = textingBurst * Math.sin(t * 9.5) * 0.008;
          right.set(-0.07 + typeWave, 0.825 + scrollWave, 0.255 + belly);
          left.set(
            THREE.MathUtils.lerp(0.06, 0.035, textingBurst) - typeWave,
            THREE.MathUtils.lerp(0.79, 0.818, textingBurst) - scrollWave * 0.5,
            0.245 + belly,
          );
          headPitch = 0.43 + Math.sin(t * 0.55) * 0.035;
          headYaw *= 0.2;
          spinePitch += 0.06;
          phoneOut = true;
          phoneScroll = scrollWave * 4.5 + typeWave * 3.0;
          break;
        }
        case 'drowsy': {
          left.set(0.05, 0.65, 0.2 + belly);
          right.set(-0.05, 0.65, 0.2 + belly);
          const pillars = rider.seat!.side > 0 ? KERB_PILLARS_Z : OWN_PILLARS_Z;
          const pillarDz = nearestPillarDelta(rider.seatZ, pillars);
          const pillarSide = pillarDz >= 0 ? (rider.seat!.side > 0 ? -1 : 1) : rider.seat!.side > 0 ? 1 : -1;
          const cycle = (t % 7.5) / 7.5;
          const rawDroop = cycle < 0.82 ? smoothstep(0, 0.82, cycle) : 1 - smoothstep(0.82, 0.9, cycle);
          const droop = rawDroop * (1 - rider.drowsyStartle);
          headPitch = 0.1 + droop * 0.42 - rider.drowsyStartle * 0.18;
          headRoll = pillarSide * (0.14 + droop * 0.2) * (1 - rider.drowsyStartle * 0.85);
          headYaw = pillarSide * 0.14 * (1 - rider.drowsyStartle) + Math.sin(t * 6) * 0.06 * rider.drowsyStartle;
          spinePitch += droop * 0.06 - rider.drowsyStartle * 0.04;
          spineRollExtra = pillarSide * (0.04 + droop * 0.05) * (1 - rider.drowsyStartle);
          break;
        }
        case 'window': {
          left.set(0.06, 0.66, 0.23 + belly);
          right.set(-0.1, 0.65, 0.25 + belly);
          const toFront = rider.seat!.side > 0 ? -1 : 1;
          headYaw = toFront * (1.05 + Math.sin(t * 0.23) * 0.22);
          headPitch = -0.05;
          twist = toFront * 0.24;
          break;
        }
      }

      if (rider.windowLook > 0.02 && behavior !== 'window') {
        const w = rider.windowLook;
        const lookYaw = rider.windowLookDir * (0.95 + Math.sin(t * 0.4) * 0.2);
        headYaw = THREE.MathUtils.lerp(headYaw, lookYaw, w * 0.85);
        headPitch = THREE.MathUtils.lerp(headPitch, context.coastal ? -0.06 : -0.02, w * 0.7);
        twist = THREE.MathUtils.lerp(twist, rider.windowLookDir * 0.22, w * 0.75);
      }

      if (rider.glanceWeight > 0.02) {
        const g = rider.glanceWeight;
        headYaw = THREE.MathUtils.lerp(headYaw, rider.glanceYaw, g);
        headPitch = THREE.MathUtils.lerp(headPitch, 0.02, g * 0.65);
      }

      if (outfit.bag === 'tote') {
        left.set(0.135, 0.77, 0.2 + belly);
        right.set(-0.135, 0.77, 0.2 + belly);
      } else if (outfit.bag === 'sling' && !phoneOut) {
        left.set(0.125, 0.69, 0.23 + belly);
        right.set(-0.125, 0.69, 0.23 + belly);
      }

      if (kid || outfit.build === LOLA || outfit.build === BUSINESSMAN) {
        const reach = kid ? 0.128 : 0.173;
        left.set(reach, 0.764, kid ? 0.18 : 0.245);
        right.set(-reach, 0.764, kid ? 0.18 : 0.245);
        if (kid) {
          headYaw = Math.sin(t * 0.87) * 1.1;
          headPitch = -0.12 + Math.sin(t * 1.8) * 0.07;
          twist = headYaw * 0.21;
        }
      }
      const chat = Math.abs(rider.chatting);
      if (chat > 0.01) {
        const talking = rider === this.speaker;
        headYaw = THREE.MathUtils.lerp(headYaw, Math.sign(rider.chatting) * (talking ? 0.81 : 1.03), chat);
        headPitch = THREE.MathUtils.lerp(headPitch, (kid ? -0.2 : 0.08) + Math.sin(t * 5.2) * (talking ? 0.035 : 0.08), chat);
        twist = THREE.MathUtils.lerp(twist, Math.sign(rider.chatting) * 0.23, chat);
        if (talking && !phoneOut && !outfit.umbrella) {
          right.lerp(fareHand.set(-0.15, 0.862 + Math.sin(t * 5) * 0.039, 0.32 * size), chat);
        }
      }
      if (rider.relay > 0.01) {
        const pass = smoothstep(0.28, 0.93, this.relayTime);
        const side = rider.relaySide;
        const arm = side > 0 && outfit.build !== LOLO ? left : right;
        phoneOut = false;
        arm.lerp(fareHand.set(side * (0.32 - pass * 0.13), 0.92, 0.26 + pass * 0.18), rider.relay);
        headYaw = THREE.MathUtils.lerp(headYaw, side * (0.95 - pass * 0.61), rider.relay);
      }

      if (brace > 0.08) {
        const b = clamp(brace, 0, 1);
        left.lerp(braceHandL.set(0.14, 0.62, 0.29 + belly), b * 0.85);
        if (!phoneOut) {
          right.lerp(braceHandR.set(-0.14, 0.62, 0.29 + belly), b * 0.85);
        } else {
          right.y -= b * 0.08;
        }
        spinePitch += b * 0.07;
        headPitch = THREE.MathUtils.lerp(headPitch, 0.02, b * 0.5);
      }

      if (rider.mode === 'pre_alight') {
        const p = smoothstep(0, 1, rider.transition);
        if (rider.preAlightCheck === 'phone' && outfit.phone) {
          phoneOut = p < 0.78;
          right.set(-0.07, 0.83, 0.26 + belly);
          left.set(0.12, 0.65, 0.26 + belly);
          headPitch = p < 0.72 ? 0.42 : -0.02;
          headYaw = p < 0.72 ? 0.05 : rider.seat!.side > 0 ? -0.65 : 0.65;
        } else {
          const lift = smoothstep(0, 0.35, p) * (1 - smoothstep(0.68, 0.95, p));
          left.set(0.1, THREE.MathUtils.lerp(0.65, 0.94, lift), THREE.MathUtils.lerp(0.24, 0.27, lift) + belly);
          right.set(-0.14, 0.63, 0.27 + belly);
          headPitch = THREE.MathUtils.lerp(0.02, 0.38, lift);
          headYaw = lift > 0.25 ? 0.22 : rider.seat!.side > 0 ? -0.65 : 0.65;
        }
        spinePitch += p * 0.15;
      }

      if (rider.fareReach > 0.02) {
        const fr = rider.fareReach;
        const reachArm = phoneOut ? left : right;
        const xSign = phoneOut ? 1 : -1;
        reachArm.lerp(fareHand.set(xSign * 0.06, 0.96, 0.4 + belly), fr);
        twist = THREE.MathUtils.lerp(twist, xSign * -0.18, fr);
        headYaw = THREE.MathUtils.lerp(headYaw, rider.glanceYaw, fr);
        headPitch = THREE.MathUtils.lerp(headPitch, -0.08, fr);
      }

      if (outfit.build === LOLO) left.set(0.209, 0.78, 0.295);
      for (const hand of pose.hands) hand.y += seatY - 0.55;
    }

    // Upright standing / walking Layer-2 behaviors: strap grip, stanchion/rail arm IK, squeeze recoil, social gaze.
    if (uprightMobile) {
      let busyArm: -1 | 0 | 1 = -1;

      if ((rider.mode === 'standing' || (rider.mode === 'pre_alight' && !rider.seat)) && rider.strap) {
        rider.strap.grip(handWorld);
        const dx = handWorld.x - figure.root.position.x;
        const dz = handWorld.z - figure.root.position.z;
        const scale = outfit.scale;
        const lx = (dx * Math.cos(rider.yaw) - dz * Math.sin(rider.yaw)) / scale;
        const lz = (dx * Math.sin(rider.yaw) + dz * Math.cos(rider.yaw)) / scale;
        const arm: 0 | 1 = outfit.umbrella ? 0 : outfit.bag === 'tote' ? 1 : lx >= 0 ? 0 : 1;
        busyArm = arm;
        const freeArm: 0 | 1 = arm === 0 ? 1 : 0;
        const gy = handWorld.y / scale;
        const sx = lx - (arm === 0 ? hang - 0.05 : 0.05 - hang);
        const sy = gy - 1.317;
        const short = Math.max(0.2, 1 - 0.065 / Math.max(0.12, Math.hypot(sx, sy, lz)));
        pose.hands[arm]!.set(lx - sx * (1 - short), gy - sy * (1 - short), lz * short);
        headRoll += (arm === 0 ? -1 : 1) * 0.06;

        const freeHand = pose.hands[freeArm]!;
        const freeSide = freeArm === 0 ? 1 : -1;
        if (tuck > 0.06) {
          freeHand.lerp(yieldHand.set(freeSide * 0.13, 0.94, 0.16), tuck);
        }
        if (brace > 0.12) {
          freeHand.lerp(braceHandL.set(freeSide * 0.16, 1.02, 0.22), brace * 0.75);
          spinePitch += brace * 0.06;
        }
        if (rider.mode === 'pre_alight') {
          const p = smoothstep(0, 1, rider.transition);
          const lift = smoothstep(0, 0.4, p) * (1 - smoothstep(0.75, 1, p));
          freeHand.set(freeSide * 0.1, THREE.MathUtils.lerp(0.86, 1.14, lift), 0.24);
          headPitch = THREE.MathUtils.lerp(headPitch, 0.34, lift);
        }
        if (rider.fareReach > 0.02) {
          freeHand.lerp(fareHand.set(freeSide * 0.06, 1.12, 0.38), rider.fareReach);
          headYaw = THREE.MathUtils.lerp(headYaw, rider.glanceYaw, rider.fareReach);
        }
      }

      // Layer 2: 2-Bone Analytic Arm IK onto nearest stanchion pole or overhead grab strap
      // (for yielding/bracing standers' free hand, or walkers waiting politely in a jam).
      const canUseFixture =
        !kid && outfit.build !== LOLO && outfit.build !== LOLA && outfit.build !== BUSINESSMAN &&
        rider.fareReach < 0.1 &&
        rider.mode !== 'pre_alight' &&
        !outfit.umbrella &&
        outfit.bag !== 'tote' &&
        (agent.jammed || agent.yieldAmount > 0.22 || brace > 0.24 || (rider.mode === 'standing' && squeeze > 0.18));
      updateFixtureGrab(
        rider.fixtureGrab,
        dt,
        agent.x,
        agent.z,
        rider.yaw,
        outfit.scale,
        this.straps,
        canUseFixture,
        busyArm,
        busyArm === -1,
      );
      if (rider.fixtureGrab.weight > 0.01) {
        applyFixtureGrabToHand(
          rider.fixtureGrab,
          agent.x,
          agent.z,
          rider.yaw,
          outfit.scale,
          hang,
          pose.hands[rider.fixtureGrab.arm]!,
        );
      }

      // Layer 2: Contact-aware proximity squeeze & recoil (twist + shoulder dip away from passer).
      if (squeeze > 0.02 && rider.fareReach < 0.1) {
        const awayX = -Math.sign(agent.squeezeLocalX || 1);
        twist += awayX * squeeze * 0.28;
        spineRollExtra += -agent.squeezeLocalX * squeeze * 0.08;
        spinePitch -= Math.max(0, agent.squeezeLocalZ) * squeeze * 0.055;
      }

      // Layer 2: Social gaze / konduktor tracking while standing or passing.
      if (rider.fareReach < 0.05 && rider.glanceWeight > 0.02) {
        headYaw = THREE.MathUtils.lerp(headYaw, rider.glanceYaw, rider.glanceWeight);
      } else if (walking && agent.hasSocialTarget && agent.socialWeight > 0.08) {
        const look = clamp(
          localLookYaw(figure.root.position, rider.yaw, agent.socialTargetX, agent.socialTargetZ),
          -0.95,
          0.95,
        );
        headYaw = THREE.MathUtils.lerp(headYaw, look, agent.socialWeight * 0.7);
      }
    }

    if (sit <= 0.5 && outfit.build === LOLO) pose.hands[0].set(0.248, 0.81, 0.19 + Math.sin(t * 4) * 0.042);
    pose.phoneOut = phoneOut;
    pose.phoneScroll = phoneScroll;
    pose.bagTuck = tuck;
    pose.holdingBill = false;

    const ease = 1 - Math.exp(-5 * dt);
    pose.headPitch += (headPitch - pose.headPitch) * ease;
    pose.headYaw += (headYaw - pose.headYaw) * ease;
    pose.headRoll += (headRoll - pose.headRoll) * ease;
    pose.spineTwist += (twist - pose.spineTwist) * (1 - Math.exp(-5 * dt));

    pose.spinePitch = spinePitch + hinge + leanZ;
    pose.spineRoll = -leanX + spineRollExtra;
    pose.breath = Math.sin(t * 1.55);
    pose.swingX = rider.swing.x.value;
    pose.swingZ = rider.swing.y.value;

    pose.lagPitch = (rider.head.y.value - leanZ) * 1.4;
    pose.lagRoll = -(rider.head.x.value - leanX) * 1.4;
    figure.apply(pose);
  }

  private poseDriver(physics: JeepPhysics): void {
    const pose = this.driverPose;
    const steer = physics.curve * Math.min(1, physics.speed / 3) * 0.05;
    pose.pelvis.set(0, 0.62, 0);
    pose.hands[0].set(0.16, 1.02 - steer, 0.36);
    pose.hands[1].set(-0.16, 1.02 + steer, 0.36);
    pose.feet[0].set(0.13, 0.12, 0.43);
    pose.feet[1].set(-0.13, 0.12, 0.45);
    pose.spinePitch = 0.07 - this.driverHead.y.value * 0.4;
    pose.spineRoll = this.driverHead.x.value * 0.5;
    pose.headPitch = -0.02 + this.driverHead.y.value;
    pose.headYaw = damp(pose.headYaw, physics.state === 'STOPPED_DOOR_OPEN' ? -0.85 : physics.curve * 0.1, 0.06, 1);
    pose.breath = Math.sin(this.time * 1.4);
    this.driver.apply(pose);
  }
}

const braceHandL = new THREE.Vector3();
const braceHandR = new THREE.Vector3();
const fareHand = new THREE.Vector3();
const yieldHand = new THREE.Vector3();

/** Small seeded generator, so a `?seed=` replays the same crowd. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seatYaw(seat: Seat): number {
  return (-seat.side * Math.PI) / 2;
}

/** Keeps standing riders centered safely in the aisle clear of seated knees on both benches. */
function standingSpot(strap: Strap): THREE.Vector3 {
  return new THREE.Vector3(strap.x * 0.22, 0, strap.z + 0.04);
}

function nearestPillarDelta(z: number, pillars: readonly number[]): number {
  let best = pillars[0]! - z;
  for (let i = 1; i < pillars.length; i++) {
    const d = pillars[i]! - z;
    if (Math.abs(d) < Math.abs(best)) best = d;
  }
  return best;
}

function localLookYaw(from: THREE.Vector3, facingYaw: number, targetX: number, targetZ: number): number {
  const worldYaw = Math.atan2(targetX - from.x, targetZ - from.z);
  return Math.atan2(Math.sin(worldYaw - facingYaw), Math.cos(worldYaw - facingYaw));
}

function dampAngle(current: number, target: number, rate: number, dt: number): number {
  const delta = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return current + delta * (1 - Math.exp(-rate * dt));
}

function phoneGlowTexture(): THREE.CanvasTexture {
  return canvasTexture(64, 64, (ctx) => {
    const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 31);
    grad.addColorStop(0, 'rgba(255, 240, 210, 0.95)');
    grad.addColorStop(0.35, 'rgba(255, 224, 178, 0.45)');
    grad.addColorStop(0.75, 'rgba(255, 206, 148, 0.12)');
    grad.addColorStop(1, 'rgba(255, 200, 140, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
  });
}

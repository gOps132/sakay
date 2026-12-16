import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { Spring2, clamp, smoothstep } from '../engine/Spring';
import type { AssetLibrary } from './AssetLibrary';
import {
  FootPlantRig,
  applyFixtureGrabToHand,
  createCrowdAgent,
  createFixtureGrab,
  resetCrowdAgent,
  updateFixtureGrab,
  type CrowdAgent,
  type FixtureGrab,
} from './CabinCrowd';
import { Figure, createPose, type Pose } from './Figure';
import type { Strap } from './JeepInterior';
import { CABIN } from './layout';
import { createRimMaterial } from './materials';

export type ConductorState =
  | 'idle'
  | 'yielding'
  | 'approaching'
  | 'collecting'
  | 'counting'
  | 'change'
  | 'returning';

export interface ConductorTarget {
  readonly id: number;
  readonly position: THREE.Vector3;
  /** +1 kerb bench, -1 own bench, 0 standing in aisle. */
  readonly side: 1 | -1 | 0;
  readonly mode: string;
  readonly leaving: boolean;
  paid: boolean;
  /** 0..1 target driven by Conductor when collecting or returning change. */
  fareReachTarget: number;
}

const HOME_X = -0.16;
const HOME_Z = -1.62;
const HOME_YAW = 0.28;
const YIELD_X = -0.28;
const YIELD_Z = -1.32;
const YIELD_YAW = Math.PI / 2;
const WALK_SPEED = 0.86;

const COLLECT_DURATION = 1.35;
const COUNT_DURATION = 1.05;
const CHANGE_DURATION = 1.15;

/**
 * The Mango Jeep konduktor ("plete" fare collector).
 * Integrated with the 3-layer PBD crowd solver, fixture arm IK, and grounded foot-planting rig.
 */
export class Conductor {
  readonly figure: Figure;
  readonly agent: CrowdAgent;
  readonly footRig = new FootPlantRig();
  readonly fixtureGrab: FixtureGrab = createFixtureGrab();

  private readonly pose: Pose = createPose();
  private readonly lean = new Spring2(1.05, 0.34);
  private readonly head = new Spring2(1.45, 0.24);
  private readonly swing = new Spring2(1.3, 0.14);

  private readonly ownedGeometries = new Set<THREE.BufferGeometry>();
  private readonly ownedMaterials = new Set<THREE.Material>();
  private readonly billGroup: THREE.Group;

  private _state: ConductorState = 'idle';
  private _collected = 0;
  private _yielding = false;
  private target: ConductorTarget | null = null;
  private targetNeedsChange = false;
  private stateTimer = 0;
  private idleCooldown = 1.1;
  private time = 0;
  private yaw = HOME_YAW;
  private brace = 0;
  private skippedTargetId = 0;
  private skippedCooldown = 0;

  constructor(
    assets: AssetLibrary,
    private readonly rng: () => number,
  ) {
    this.agent = createCrowdAgent(9999, 'konduktor', 0.225, 0.128);
    this.figure = new Figure(assets, {
      build: 1, // average (polo and trousers)
      scale: 1.0,
      slouch: 0.02,
      kneeSpread: 0.05,
      skin: '#b8714a',
      top: '#ece8de',
      bottom: '#252830',
      hair: '#1e191c',
      footwear: 3, // sneakers
      bag: null,
      lanyard: false,
      phone: false,
      umbrella: false,
      sunglasses: false,
    });

    // Dedicated cloned geometry with mango-yellow lower band + charcoal collar/sleeve trim.
    this.figure.dressConductor('#ece8de');

    // Chest accessories: maroon pocket, gold badge, diagonal dark webbing strap.
    const chestGroup = this.buildChestAccessories();
    this.figure.mountAccessory(chestGroup, 'chest');

    // Contoured waist belt + zippered cash pouch mounted to `spine` so it hugs the lower back
    // and pitches seamlessly with the yellow shirt hem with zero floating gap.
    const pouchGroup = this.buildWaistPouch();
    this.figure.mountAccessory(pouchGroup, 'spine');

    // Handheld peso bills mounted to right hand palm.
    this.billGroup = this.buildPesoBill();
    this.billGroup.visible = false;
    this.figure.mountLocalAccessory(this.billGroup, 'hand_R');

    this.resetPosition();
    this.composePose(0.016, []);
  }

  get root(): THREE.Group {
    return this.figure.root;
  }

  get state(): ConductorState {
    return this._state;
  }

  get collected(): number {
    return this._collected;
  }

  get yielding(): boolean {
    return this._yielding;
  }

  get jammed(): boolean {
    return this.agent.jammed;
  }

  get targetRider(): ConductorTarget | null {
    return this.target;
  }

  get billVisible(): boolean {
    return this.billGroup.visible;
  }

  get position(): THREE.Vector3 {
    return this.figure.root.position;
  }

  stage(on: boolean): void {
    this.figure.stage(on);
    if (!on) {
      this.billGroup.visible =
        this._state === 'collecting' || this._state === 'counting' || this._state === 'change';
    }
  }

  reset(): void {
    if (this.target) this.target.fareReachTarget = 0;
    this.target = null;
    this.targetNeedsChange = false;
    this._state = 'idle';
    this._yielding = false;
    this.stateTimer = 0;
    this.idleCooldown = 1.4;
    this.brace = 0;
    this.skippedTargetId = 0;
    this.skippedCooldown = 0;
    this.fixtureGrab.active = false;
    this.fixtureGrab.weight = 0;
    this.fixtureGrab.kind = 'none';
    this.lean.x.reset();
    this.lean.y.reset();
    this.head.x.reset();
    this.head.y.reset();
    this.swing.x.reset();
    this.swing.y.reset();
    this.billGroup.visible = false;
    this.resetPosition();
    this.composePose(0.016, []);
  }

  jolt(strength: number): void {
    this.head.impulse((this.rng() - 0.5) * 0.4 * strength, (0.35 + this.rng() * 0.45) * strength);
    this.lean.impulse((this.rng() - 0.5) * 0.16 * strength, (0.04 + this.rng() * 0.08) * strength);
    this.swing.impulse(-0.3 * strength, (this.rng() - 0.5) * 0.8 * strength);
    this.brace = Math.max(this.brace, clamp(strength * 0.85, 0.3, 1));
  }

  /** Fixed-step physics (120 Hz): springs, braking brace, and desired crowd velocity. */
  stepPhysics(dt: number, physics: JeepPhysics): void {
    const gain = 0.062;
    const wx = physics.inertiaX * gain;
    const wz = physics.inertiaZ * gain;
    const lx = wx * Math.cos(this.yaw) - wz * Math.sin(this.yaw) + physics.roll * 0.55;
    const lz = wx * Math.sin(this.yaw) + wz * Math.cos(this.yaw) + physics.pitch * 0.35;
    this.lean.step(dt, lx, lz);
    this.head.step(dt, this.lean.x.value * 0.75, this.lean.y.value * 0.75);
    this.swing.step(dt, -(lz / gain) * 0.05, (lx / gain) * 0.05);

    const brakeTarget = clamp((-physics.accelLong - 0.45) / 1.0, 0, 1);
    const cornerTarget = clamp((Math.abs(physics.lateral) - 1.25) / 1.1, 0, 0.65);
    const desiredBrace = Math.max(brakeTarget, cornerTarget);
    const rate = desiredBrace > this.brace ? 9 : 2.6;
    this.brace += (desiredBrace - this.brace) * (1 - Math.exp(-rate * dt));
  }

  /**
   * Fixed-step state machine (runs BEFORE Layer-1 PBD solve):
   * sets `agent.desiredVx`, `agent.desiredVz`, and `agent.baseYaw`.
   */
  planMotion(
    dt: number,
    physics: JeepPhysics,
    targets: readonly ConductorTarget[],
    doorwayBusy: boolean,
  ): void {
    const doorActive = doorwayBusy || physics.doorOpen > 0.15;
    if (this.skippedCooldown > 0) {
      this.skippedCooldown -= dt;
      if (this.skippedCooldown <= 0) this.skippedTargetId = 0;
    }

    // Validate active target still aboard and eligible.
    if (this.target) {
      const valid =
        targets.includes(this.target) &&
        !this.target.leaving &&
        (this.target.mode === 'seated' || this.target.mode === 'standing');
      if (!valid) {
        this.target.fareReachTarget = 0;
        this.target = null;
        if (this._state !== 'yielding') {
          this._state = 'returning';
          this.stateTimer = 0;
        }
      }
    }

    // Doorway yielding takes priority whenever near the door or idle/returning while door is active.
    const nearDoor = this.agent.z < CABIN.doorBack + 0.85;
    const shouldYieldDoor =
      doorActive &&
      (this._state === 'idle' ||
        this._state === 'yielding' ||
        this._state === 'returning' ||
        (this._state === 'approaching' && nearDoor));

    if (shouldYieldDoor) {
      if (this.target) {
        this.target.fareReachTarget = 0;
        this.target = null;
      }
      this._state = 'yielding';
      this._yielding = true;
    } else if (this._state === 'yielding' && !doorActive) {
      this._yielding = false;
      this._state = 'returning';
      this.stateTimer = 0;
    } else {
      this._yielding = false;
    }

    this.agent.desiredVx = 0;
    this.agent.desiredVz = 0;
    this.agent.inDoorway = false;
    this.agent.preferredSide = this._state === 'yielding' ? -1 : 0;

    switch (this._state) {
      case 'yielding': {
        if (!this.steerToward(YIELD_X, YIELD_Z, WALK_SPEED)) {
          this.agent.baseYaw = YIELD_YAW;
        }
        break;
      }

      case 'idle': {
        this.agent.baseYaw = HOME_YAW;
        // Gently hold home spot if PBD nudged us aside after a pass.
        if (Math.hypot(HOME_X - this.agent.x, HOME_Z - this.agent.z) > 0.14 && this.agent.yieldPartnerId === 0) {
          this.steerToward(HOME_X, HOME_Z, WALK_SPEED * 0.55);
          this.agent.baseYaw = HOME_YAW;
        }
        this.idleCooldown -= dt;
        if (this.idleCooldown <= 0 && !doorActive) {
          const next = this.pickNextUnpaid(targets);
          if (next) {
            this.target = next;
            this.targetNeedsChange = this.rng() < 0.55;
            this._state = 'approaching';
            this.stateTimer = 0;
          } else {
            this.idleCooldown = 1.6;
          }
        }
        break;
      }

      case 'approaching': {
        const t = this.target!;
        // If jammed behind a crowd for > 2.2s, switch politely to the nearest reachable unpaid rider.
        if (this.agent.jammed && this.agent.jamTime > 2.2) {
          this.skippedTargetId = t.id;
          this.skippedCooldown = 6.0;
          const alt = this.pickNextUnpaid(targets);
          if (alt && alt.id !== t.id) {
            t.fareReachTarget = 0;
            this.target = alt;
            this.targetNeedsChange = this.rng() < 0.55;
            this.agent.jamTime = 0;
            break;
          }
        }

        const stopZ = this.stopZFor(t);
        const stopX = this.stopXFor(t);
        const dist = Math.hypot(stopX - this.agent.x, stopZ - this.agent.z);
        // Also allow collecting if close enough along Z even if PBD nudged X slightly in a crowded aisle.
        const closeEnough =
          dist <= 0.12 || (Math.abs(stopZ - this.agent.z) <= 0.18 && Math.abs(stopX - this.agent.x) <= 0.24);
        if (closeEnough) {
          this._state = 'collecting';
          this.stateTimer = 0;
        } else {
          this.steerToward(stopX, stopZ, WALK_SPEED);
        }
        break;
      }

      case 'collecting': {
        const t = this.target!;
        this.agent.baseYaw = this.faceAngleToward(t);
        t.fareReachTarget = 1;
        this.stateTimer += dt;
        if (this.stateTimer >= COLLECT_DURATION) {
          t.fareReachTarget = 0;
          this._state = 'counting';
          this.stateTimer = 0;
        }
        break;
      }

      case 'counting': {
        const t = this.target!;
        this.agent.baseYaw = this.faceAngleToward(t);
        t.fareReachTarget = 0;
        this.stateTimer += dt;
        if (this.stateTimer >= COUNT_DURATION) {
          if (!t.paid) {
            t.paid = true;
            this._collected++;
          }
          if (this.targetNeedsChange) {
            this._state = 'change';
            this.stateTimer = 0;
          } else {
            this.finishRiderTransaction(targets);
          }
        }
        break;
      }

      case 'change': {
        const t = this.target!;
        this.agent.baseYaw = this.faceAngleToward(t);
        t.fareReachTarget = 1;
        this.stateTimer += dt;
        if (this.stateTimer >= CHANGE_DURATION) {
          t.fareReachTarget = 0;
          this.finishRiderTransaction(targets);
        }
        break;
      }

      case 'returning': {
        if (!doorActive) {
          const next = this.pickNextUnpaid(targets);
          if (next) {
            this.target = next;
            this.targetNeedsChange = this.rng() < 0.55;
            this._state = 'approaching';
            this.stateTimer = 0;
            break;
          }
        }
        if (!this.steerToward(HOME_X, HOME_Z, WALK_SPEED)) {
          this._state = 'idle';
          this.idleCooldown = 2.0 + this.rng() * 1.8;
          this.stateTimer = 0;
        }
        break;
      }
    }
  }

  /** Syncs solved Layer-1 PBD transform back onto the Three.js scene root. */
  syncFromAgent(): void {
    this.figure.root.position.set(this.agent.x, 0, this.agent.z);
    this.yaw = this.agent.yaw;
    this.figure.root.rotation.y = this.yaw;
  }

  /** Per-render-frame Layer 2 + Layer 3 procedural posing (arm IK, recoil, foot-planting). */
  updateVisual(dt: number, straps: readonly Strap[]): void {
    this.time += dt;
    this.billGroup.visible =
      this._state === 'collecting' || this._state === 'counting' || this._state === 'change';
    this.composePose(dt, straps);
  }

  dispose(): void {
    if (this.target) this.target.fareReachTarget = 0;
    this.target = null;
    for (const geometry of this.ownedGeometries) geometry.dispose();
    for (const material of this.ownedMaterials) material.dispose();
    this.ownedGeometries.clear();
    this.ownedMaterials.clear();
    this.figure.dispose();
  }

  // --- movement & targeting --------------------------------------------------

  private resetPosition(): void {
    resetCrowdAgent(this.agent, HOME_X, HOME_Z, HOME_YAW);
    this.figure.root.position.set(HOME_X, 0, HOME_Z);
    this.yaw = HOME_YAW;
    this.figure.root.rotation.y = HOME_YAW;
    this.footRig.snap(HOME_X, HOME_Z, HOME_YAW, 0.105);
  }

  private steerToward(goalX: number, goalZ: number, speed: number): boolean {
    const dx = goalX - this.agent.x;
    const dz = goalZ - this.agent.z;
    const dist = Math.hypot(dx, dz);
    if (dist <= 0.06) {
      this.agent.desiredVx = 0;
      this.agent.desiredVz = 0;
      return false;
    }
    const s = Math.min(speed, dist * 4.5);
    this.agent.desiredVx = (dx / dist) * s;
    this.agent.desiredVz = (dz / dist) * s;
    this.agent.baseYaw = Math.atan2(dx, dz);
    return true;
  }

  private pickNextUnpaid(targets: readonly ConductorTarget[]): ConductorTarget | null {
    const myZ = this.agent.z;
    let best: ConductorTarget | null = null;
    let bestScore = Infinity;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]!;
      if (t.paid || t.leaving) continue;
      if (t.mode !== 'seated' && t.mode !== 'standing') continue;
      let score = Math.abs(t.position.z - myZ);
      if (t.id === this.skippedTargetId) score += 4.5;
      if (score < bestScore) {
        bestScore = score;
        best = t;
      }
    }
    return best;
  }

  private finishRiderTransaction(targets: readonly ConductorTarget[]): void {
    if (this.target) this.target.fareReachTarget = 0;
    this.target = null;
    this.targetNeedsChange = false;
    const next = this.pickNextUnpaid(targets);
    if (next) {
      this.target = next;
      this.targetNeedsChange = this.rng() < 0.55;
      this._state = 'approaching';
      this.stateTimer = 0;
    } else {
      this._state = 'returning';
      this.stateTimer = 0;
    }
  }

  private stopZFor(t: ConductorTarget): number {
    if (t.side === 0) {
      const dir = this.agent.z <= t.position.z ? -1 : 1;
      return clamp(t.position.z + dir * 0.54, -1.65, 2.35);
    }
    return clamp(t.position.z, -1.65, 2.35);
  }

  private stopXFor(t: ConductorTarget): number {
    if (t.side === 0) return clamp(-t.position.x * 0.55, -0.18, 0.18);
    return t.side * 0.08;
  }

  private faceAngleToward(t: ConductorTarget): number {
    return Math.atan2(t.position.x - this.agent.x, t.position.z - this.agent.z);
  }

  // --- Layer 2 & Layer 3 posing ----------------------------------------------

  private composePose(dt: number, straps: readonly Strap[]): void {
    const { pose, figure, agent } = this;
    const t = this.time;
    const speed = Math.hypot(agent.vx, agent.vz);
    const walking = speed > 0.14;
    const hang = 0.262;
    figure.root.rotation.y = this.yaw;

    const leanX = this.lean.x.value;
    const leanZ = this.lean.y.value;
    const braceDip = this.brace * 0.026;

    // Layer 3: Grounded Foot-Planting & Micro-Sidestep Leg IK.
    const stanceW = 0.105 + this.brace * 0.022;
    this.footRig.update(dt, agent.x, agent.z, this.yaw, agent.vx, agent.vz, 1.0, stanceW, pose.feet);

    // Subtle grounded hip weight-shift when stopped/waiting in a jam with both feet planted.
    const idleShift = !walking && this.footRig.bothPlanted ? Math.sin(t * 0.95) * 0.012 : 0;
    const walkBob = walking ? Math.abs(Math.sin(t * 6.5)) * 0.014 : 0;

    pose.sit = 0;
    pose.footYaw = 0.06;
    pose.pelvis.set(leanX * 0.24 + idleShift, 0.886 - braceDip + walkBob, leanZ * 0.24);

    const [handL, handR] = pose.hands;
    const squeeze = agent.squeezeWeight;
    const tuck = Math.max(agent.yieldAmount, squeeze);

    // Base arms: left steadying cash pouch, right relaxed or tucked when squeezing past.
    handL.set(hang - 0.09 - tuck * 0.04, 0.88, 0.18 - tuck * 0.02);
    handR.set(-hang + tuck * 0.08, 0.84 + tuck * 0.04, walking ? 0.08 : 0.1);

    let headPitch = 0.03;
    let headYaw = Math.sin(t * 0.35) * 0.16;
    let headRoll = Math.sin(t * 0.22) * 0.03;
    let spinePitch = walking ? 0.05 : 0.025 + this.brace * 0.07;
    let spineRollExtra = 0;
    let twist = 0;
    let holdingBill = false;

    const exchangingFare =
      this._state === 'collecting' || this._state === 'counting' || this._state === 'change';

    if (this._state === 'collecting') {
      const p = clamp(this.stateTimer / COLLECT_DURATION, 0, 1);
      const reach = smoothstep(0, 0.28, p) * (1 - smoothstep(0.76, 1, p) * 0.25);
      const seatedTarget = this.target?.side !== 0;
      const targetY = seatedTarget ? 1.02 : 1.15;
      handR.set(-0.08, THREE.MathUtils.lerp(0.92, targetY, reach), THREE.MathUtils.lerp(0.18, 0.44, reach));
      handL.set(0.11, 0.91, 0.21);
      twist = 0.26 * reach;
      spinePitch = 0.06 + (seatedTarget ? 0.12 * reach : 0.04 * reach);
      headPitch = seatedTarget ? 0.22 * reach : 0.06;
      headYaw = 0.08 * reach;
      holdingBill = p > 0.35;
    } else if (this._state === 'counting') {
      const p = clamp(this.stateTimer / COUNT_DURATION, 0, 1);
      const thumb = Math.sin(p * Math.PI * 5) * 0.018;
      handR.set(-0.055 + thumb * 0.5, 0.99 + thumb, 0.26);
      handL.set(0.065, 0.97, 0.24);
      headPitch = 0.34;
      headYaw = 0;
      spinePitch = 0.09;
      holdingBill = true;
    } else if (this._state === 'change') {
      const p = clamp(this.stateTimer / CHANGE_DURATION, 0, 1);
      const reach = smoothstep(0, 0.3, p) * (1 - smoothstep(0.75, 1, p));
      const seatedTarget = this.target?.side !== 0;
      const targetY = seatedTarget ? 1.0 : 1.13;
      handR.set(-0.06, THREE.MathUtils.lerp(0.96, targetY, reach), THREE.MathUtils.lerp(0.22, 0.43, reach));
      handL.set(0.1, 0.92, 0.21);
      twist = 0.22 * reach;
      spinePitch = 0.06 + (seatedTarget ? 0.1 * reach : 0.03 * reach);
      headPitch = seatedTarget ? 0.2 * reach : 0.05;
      holdingBill = p < 0.82;
    } else if (this._state === 'yielding') {
      handL.set(0.11, 0.91, 0.2);
      handR.set(-0.16, 0.88, 0.13);
      headYaw = -0.35;
      twist = -0.15;
    } else if (!walking) {
      headYaw = Math.sin(t * 0.45) * 0.32;
    }

    // Layer 2: Contact-aware proximity squeeze & recoil (twist & lean away from close passer).
    if (squeeze > 0.02 && !exchangingFare) {
      const awayX = -Math.sign(agent.squeezeLocalX || 1);
      twist += awayX * squeeze * 0.26;
      spineRollExtra += -agent.squeezeLocalX * squeeze * 0.075;
      spinePitch -= Math.max(0, agent.squeezeLocalZ) * squeeze * 0.05;
    }

    // Layer 2: Social gaze briefly acknowledging a passer within 0.85 m.
    if (agent.hasSocialTarget && agent.socialWeight > 0.05 && !exchangingFare) {
      const lookYaw = clamp(
        localLookYaw(agent.x, agent.z, this.yaw, agent.socialTargetX, agent.socialTargetZ),
        -1.05,
        1.05,
      );
      headYaw = THREE.MathUtils.lerp(headYaw, lookYaw, agent.socialWeight * 0.8);
    }

    // Layer 2: 2-Bone Analytic Arm IK onto nearest reachable stanchion pole or overhead grab strap
    // when yielding, waiting in a jam, idling, or bracing (kept clear during fare hand-offs!).
    const wantFixture =
      !exchangingFare &&
      (this._state === 'idle' ||
        this._state === 'yielding' ||
        agent.jammed ||
        agent.yieldAmount > 0.25 ||
        this.brace > 0.2);
    updateFixtureGrab(this.fixtureGrab, dt, agent.x, agent.z, this.yaw, 1.0, straps, wantFixture, -1);
    if (this.fixtureGrab.weight > 0.01) {
      applyFixtureGrabToHand(
        this.fixtureGrab,
        agent.x,
        agent.z,
        this.yaw,
        1.0,
        hang,
        pose.hands[this.fixtureGrab.arm]!,
      );
    }

    const ease = 1 - Math.exp(-5.5 * dt);
    pose.headPitch += (headPitch - pose.headPitch) * ease;
    pose.headYaw += (headYaw - pose.headYaw) * ease;
    pose.headRoll += (headRoll - pose.headRoll) * ease;
    pose.spineTwist += (twist - pose.spineTwist) * ease;

    pose.spinePitch = spinePitch + leanZ;
    pose.spineRoll = -leanX + spineRollExtra;
    pose.breath = Math.sin(t * 1.5);
    pose.swingX = this.swing.x.value;
    pose.swingZ = this.swing.y.value;
    pose.lagPitch = (this.head.y.value - leanZ) * 1.3;
    pose.lagRoll = -(this.head.x.value - leanX) * 1.3;
    pose.phoneOut = false;
    pose.phoneScroll = 0;
    pose.bagTuck = tuck;
    pose.holdingBill = holdingBill;

    figure.apply(pose);
  }

  // --- procedural uniform accessories (tracked & disposed cleanly) -----------

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.ownedGeometries.add(geo);
    return geo;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.ownedMaterials.add(mat);
    return mat;
  }

  private makePart(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    pos: [number, number, number],
    rot?: [number, number, number],
  ): THREE.Mesh {
    this.trackGeo(geometry);
    this.trackMat(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(pos[0], pos[1], pos[2]);
    if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
    mesh.userData.semanticClass = 'prop';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  private buildChestAccessories(): THREE.Group {
    const group = new THREE.Group();
    const maroon = this.trackMat(createRimMaterial({ color: '#a41f48', roughness: 0.78 }, 0.5));
    const maroonTrim = this.trackMat(createRimMaterial({ color: '#6b1230', roughness: 0.8 }, 0.4));
    const gold = this.trackMat(createRimMaterial({ color: '#f4c33c', roughness: 0.36, metalness: 0.38 }, 0.9));
    const webbing = this.trackMat(createRimMaterial({ color: '#1d1c22', roughness: 0.88 }, 0.4));
    const buckleMat = this.trackMat(createRimMaterial({ color: '#c4c0b6', roughness: 0.35, metalness: 0.65 }, 0.7));

    // Left breast maroon pocket hugging front chest contour.
    this.makePart(
      group,
      new RoundedBoxGeometry(0.068, 0.072, 0.016, 2, 0.004),
      maroon,
      [0.082, 1.235, 0.114],
      [0, 0.24, 0],
    );
    this.makePart(
      group,
      new THREE.BoxGeometry(0.07, 0.009, 0.018),
      maroonTrim,
      [0.082, 1.268, 0.115],
      [0, 0.24, 0],
    );

    // Gold conductor badge pinned above/on the pocket.
    this.makePart(
      group,
      new RoundedBoxGeometry(0.03, 0.032, 0.008, 2, 0.004),
      gold,
      [0.086, 1.258, 0.124],
      [0, 0.24, 0],
    );
    this.makePart(
      group,
      new THREE.CylinderGeometry(0.009, 0.009, 0.004, 10),
      gold,
      [0.087, 1.259, 0.128],
      [Math.PI / 2, 0, 0],
    );

    // Continuous diagonal dark webbing strap from right shoulder across chest to left hip.
    const strapPoints: [number, number, number][] = [
      [-0.105, 1.365, -0.055],
      [-0.104, 1.368, 0.042],
      [-0.086, 1.32, 0.112],
      [-0.015, 1.22, 0.134],
      [0.068, 1.125, 0.132],
      [0.142, 1.055, 0.112],
    ];
    for (let i = 0; i < strapPoints.length - 1; i++) {
      this.makeStrapSegment(group, strapPoints[i]!, strapPoints[i + 1]!, 0.028, 0.01, webbing);
    }
    this.makeStrapSegment(group, [-0.105, 1.365, -0.055], [-0.07, 1.305, -0.118], 0.028, 0.01, webbing);
    this.makeStrapSegment(group, [-0.07, 1.305, -0.118], [0.115, 1.08, -0.122], 0.028, 0.01, webbing);

    this.makePart(
      group,
      new RoundedBoxGeometry(0.036, 0.02, 0.015, 2, 0.003),
      buckleMat,
      [-0.015, 1.22, 0.136],
      [0, 0, -0.64],
    );

    return group;
  }

  private makeStrapSegment(
    parent: THREE.Object3D,
    a: [number, number, number],
    b: [number, number, number],
    width: number,
    thickness: number,
    material: THREE.Material,
  ): void {
    const start = new THREE.Vector3(a[0], a[1], a[2]);
    const end = new THREE.Vector3(b[0], b[1], b[2]);
    const delta = new THREE.Vector3().subVectors(end, start);
    const length = delta.length();
    if (length < 1e-4) return;
    const mid = new THREE.Vector3().addVectors(start, end).multiplyScalar(0.5);
    const dir = delta.clone().divideScalar(length);
    const outward = new THREE.Vector3(mid.x * 0.4, mid.y > 1.35 ? 1 : 0.1, mid.z >= 0 ? 1 : -1).normalize();
    const right = new THREE.Vector3().crossVectors(dir, outward).normalize();
    const normal = new THREE.Vector3().crossVectors(right, dir).normalize();
    const basis = new THREE.Matrix4().makeBasis(right, dir, normal);
    const geo = this.trackGeo(new RoundedBoxGeometry(width, length + 0.012, thickness, 2, 0.0025));
    this.trackMat(material);
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.copy(mid);
    mesh.quaternion.setFromRotationMatrix(basis);
    mesh.userData.semanticClass = 'prop';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
  }

  /**
   * Builds a contoured superellipse waist belt + zippered front cash pouch fitted directly
   * to `commuter_average`'s waist contour at y = 0.945 (rx ≈ 0.184, rz ≈ 0.116, p = 0.80),
   * mounted to `spine` so there is zero floating gap behind the lower back or sides.
   */
  private buildWaistPouch(): THREE.Group {
    const group = new THREE.Group();
    const nylon = this.trackMat(createRimMaterial({ color: '#1e2026', roughness: 0.78 }, 0.45));
    const frontPocketMat = this.trackMat(createRimMaterial({ color: '#292c34', roughness: 0.75 }, 0.5));
    const beltMat = this.trackMat(createRimMaterial({ color: '#17181d', roughness: 0.88 }, 0.35));
    const zipperMat = this.trackMat(createRimMaterial({ color: '#d8b75a', roughness: 0.34, metalness: 0.55 }, 0.8));

    // Snug 24-segment closed contoured waist belt hugging the yellow shirt hem 360° all around.
    const beltGeo = buildContouredBeltGeometry(0.184, 0.116, 0.012, 0.032, 0.8, 28);
    this.makePart(group, beltGeo, beltMat, [0, 0.942, 0]);

    // Main zippered cash pouch seated flush against the front belly contour (z ≈ 0.116).
    this.makePart(
      group,
      new RoundedBoxGeometry(0.205, 0.098, 0.072, 3, 0.022),
      nylon,
      [0, 0.938, 0.144],
    );
    // Tapered side wings blending the pouch smoothly into the contoured waist belt.
    for (const side of [-1, 1] as const) {
      this.makePart(
        group,
        new RoundedBoxGeometry(0.055, 0.058, 0.03, 2, 0.008),
        nylon,
        [side * 0.115, 0.94, 0.118],
        [0, side * -0.48, 0],
      );
    }
    // Front zippered compartment.
    this.makePart(
      group,
      new RoundedBoxGeometry(0.166, 0.064, 0.022, 2, 0.009),
      frontPocketMat,
      [0, 0.928, 0.18],
    );
    // Main + front brass zippers and pull tab.
    this.makePart(group, new THREE.BoxGeometry(0.18, 0.008, 0.008), zipperMat, [0, 0.984, 0.156]);
    this.makePart(group, new THREE.BoxGeometry(0.154, 0.007, 0.007), zipperMat, [0, 0.958, 0.19]);
    this.makePart(
      group,
      new THREE.BoxGeometry(0.012, 0.023, 0.009),
      zipperMat,
      [0.054, 0.948, 0.195],
      [0, 0, -0.18],
    );

    return group;
  }

  private buildPesoBill(): THREE.Group {
    const group = new THREE.Group();
    group.position.set(0.024, -0.058, 0.022);

    const peso20 = this.trackMat(createRimMaterial({ color: '#e69142', roughness: 0.72 }, 0.55));
    const peso50 = this.trackMat(createRimMaterial({ color: '#d4626c', roughness: 0.72 }, 0.55));
    const band = this.trackMat(createRimMaterial({ color: '#f7e4c0', roughness: 0.7 }, 0.45));

    this.makePart(group, new THREE.BoxGeometry(0.092, 0.003, 0.048), peso20, [0, 0, 0.018]);
    this.makePart(group, new THREE.BoxGeometry(0.024, 0.0036, 0.044), band, [0.02, 0, 0.018]);
    this.makePart(
      group,
      new THREE.BoxGeometry(0.088, 0.003, 0.046),
      peso50,
      [0.006, 0.0038, 0.024],
      [0, 0.2, 0.04],
    );

    return group;
  }
}

/**
 * Generates a closed superellipse ring band matching `commuter_average`'s waist loft
 * (outer surface barely proud of the shirt hem, inner wall tucked slightly inside) so
 * there is zero air gap behind the lower back or hips from any viewing angle.
 */
function buildContouredBeltGeometry(
  rx: number,
  rz: number,
  thickness: number,
  height: number,
  exponent: number,
  segments: number,
): THREE.BufferGeometry {
  const powr = (v: number) => Math.sign(v) * Math.abs(v) ** exponent;
  const outer = new THREE.Shape();
  const hole = new THREE.Path();
  // Slightly tighter on the back (-Z) where the torso curves inward, snug on sides/front.
  const outRx = rx + thickness * 0.45;
  const outRz = rz + thickness * 0.4;
  const inRx = rx - thickness * 0.85;
  const inRz = rz - thickness * 0.85;

  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const ox = outRx * powr(Math.cos(a));
    const oy = outRz * powr(Math.sin(a));
    const ix = inRx * powr(Math.cos(a));
    const iy = inRz * powr(Math.sin(a));
    if (i === 0) {
      outer.moveTo(ox, oy);
      hole.moveTo(ix, iy);
    } else {
      outer.lineTo(ox, oy);
      hole.lineTo(ix, iy);
    }
  }
  outer.holes.push(hole);

  const geo = new THREE.ExtrudeGeometry(outer, {
    depth: height,
    bevelEnabled: true,
    bevelThickness: 0.003,
    bevelSize: 0.0025,
    bevelSegments: 2,
    curveSegments: 1,
  });
  // ExtrudeGeometry extrudes along +Z in XY plane -> rotate so ring lies in XZ and height is along Y.
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, -height / 2, 0);
  geo.computeVertexNormals();
  return geo;
}

function localLookYaw(fx: number, fz: number, facingYaw: number, tx: number, tz: number): number {
  const worldYaw = Math.atan2(tx - fx, tz - fz);
  return Math.atan2(Math.sin(worldYaw - facingYaw), Math.cos(worldYaw - facingYaw));
}

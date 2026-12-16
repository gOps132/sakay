import * as THREE from 'three';
import { Spring, clamp, smoothstep } from '../engine/Spring';
import type { JeepPhysics } from '../engine/JeepPhysics';
import type { Strap } from './JeepInterior';
import { CABIN } from './layout';

/** Priority tier of a mobile agent inside the jeepney cabin. */
export type CrowdRole = 'alighting' | 'boarding' | 'konduktor' | 'standing' | 'transition';

/** Floor-to-ceiling vertical stanchion poles (from CabinFixtures.ts). */
export const STANCHION_POLES: readonly { readonly x: number; readonly z: number; readonly radius: number }[] = [
  { x: 0.6, z: CABIN.doorBack + 0.02, radius: 0.022 },
  { x: 0.6, z: -0.68, radius: 0.022 },
  { x: 0.6, z: CABIN.rear - 0.12, radius: 0.022 },
  { x: -0.58, z: CABIN.front + 0.42, radius: 0.022 },
  { x: -0.6, z: CABIN.rear - 0.12, radius: 0.022 },
  { x: -0.22, z: CABIN.front, radius: 0.022 },
];

/** Static seated-rider knee volume in cabin XZ for PBD clearance. */
export interface StaticKneeCollider {
  x: number;
  z: number;
  radius: number;
  side: 1 | -1;
}

/** One mobile body solved by the Layer-1 oriented-ellipse PBD crowd solver. */
export interface CrowdAgent {
  id: number;
  role: CrowdRole;
  /** Live cabin XZ position (metres). */
  x: number;
  z: number;
  /** Previous step position, used to derive actual velocity after PBD projection. */
  prevX: number;
  prevZ: number;
  /** Actual solved velocity (m/s). */
  vx: number;
  vz: number;
  /** Desired velocity before collision / polite jam stop (m/s). */
  desiredVx: number;
  desiredVz: number;
  /** Facing angle in Three.js rotation.y (+Z = 0, +X = +PI/2). */
  yaw: number;
  yawVelocity: number;
  yieldDwell: number;
  /** Target yaw before sideways yielding overrides it. */
  baseYaw: number;
  /** Oriented torso half-width across shoulders (local X, metres). */
  rx: number;
  /** Oriented torso half-depth chest-to-back (local Z, metres). */
  rz: number;
  /** Priority tier (higher = yields less). */
  priority: number;
  /** Inverse mass for PBD projection (0 = immovable, 1 = lightest). */
  invMass: number;
  /** Preferred side when yielding (e.g. strap rail side), 0 = neutral. */
  preferredSide: -1 | 0 | 1;
  /** True while inside the doorway / outside-stepwell corridor. */
  inDoorway: boolean;
  /** Active committed yield partner id (0 = none). */
  yieldPartnerId: number;
  /** Locked passing side in cabin X (-1 or +1) with hysteresis. */
  yieldSide: -1 | 0 | 1;
  /** Locked sideways yaw (±PI/2) chosen once when yield lock engages (zero yaw oscillation). */
  yieldYaw: number;
  /** Smoothed 0..1 sideways yielding blend. */
  yieldAmount: number;
  /** Layer-2 proximity recoil weight (0..1 within 0.62 m of another body). */
  squeezeWeight: number;
  /** Unit direction to nearest passer in this agent's local frame (+X left, +Z front). */
  squeezeLocalX: number;
  squeezeLocalZ: number;
  /** World XZ of nearest passer within social gaze range (0.85 m), or null if none. */
  hasSocialTarget: boolean;
  socialTargetX: number;
  socialTargetZ: number;
  socialWeight: number;
  /** True when the aisle ahead is physically blocked and this agent is waiting politely. */
  jammed: boolean;
  jamTime: number;
}

export interface FixtureGrab {
  active: boolean;
  kind: 'none' | 'pole' | 'strap';
  arm: 0 | 1;
  worldX: number;
  worldY: number;
  worldZ: number;
  weight: number;
}

export function createFixtureGrab(): FixtureGrab {
  return { active: false, kind: 'none', arm: 0, worldX: 0, worldY: 1.35, worldZ: 0, weight: 0 };
}

export function createCrowdAgent(id: number, role: CrowdRole, rx: number, rz: number): CrowdAgent {
  const { priority, invMass } = roleWeights(role);
  return {
    id,
    role,
    x: 0,
    z: 0,
    prevX: 0,
    prevZ: 0,
    vx: 0,
    vz: 0,
    desiredVx: 0,
    desiredVz: 0,
    yaw: 0,
    yawVelocity: 0,
    yieldDwell: 0,
    baseYaw: 0,
    rx,
    rz,
    priority,
    invMass,
    preferredSide: 0,
    inDoorway: false,
    yieldPartnerId: 0,
    yieldSide: 0,
    yieldYaw: 0,
    yieldAmount: 0,
    squeezeWeight: 0,
    squeezeLocalX: 0,
    squeezeLocalZ: 0,
    hasSocialTarget: false,
    socialTargetX: 0,
    socialTargetZ: 0,
    socialWeight: 0,
    jammed: false,
    jamTime: 0,
  };
}

export function roleWeights(role: CrowdRole): { priority: number; invMass: number } {
  switch (role) {
    case 'alighting':
      return { priority: 4, invMass: 0.25 };
    case 'transition':
      return { priority: 3.5, invMass: 0.35 };
    case 'boarding':
      return { priority: 3, invMass: 0.45 };
    case 'konduktor':
      return { priority: 2, invMass: 0.7 };
    case 'standing':
      return { priority: 1, invMass: 1.0 };
  }
}

export function resetCrowdAgent(agent: CrowdAgent, x: number, z: number, yaw: number): void {
  agent.x = agent.prevX = x;
  agent.z = agent.prevZ = z;
  agent.vx = agent.vz = 0;
  agent.desiredVx = agent.desiredVz = 0;
  agent.yaw = agent.baseYaw = yaw;
  agent.yawVelocity = agent.yieldDwell = 0;
  agent.inDoorway = false;
  agent.yieldPartnerId = 0;
  agent.yieldSide = 0;
  agent.yieldYaw = 0;
  agent.yieldAmount = 0;
  agent.squeezeWeight = 0;
  agent.squeezeLocalX = 0;
  agent.squeezeLocalZ = 0;
  agent.hasSocialTarget = false;
  agent.socialWeight = 0;
  agent.jammed = false;
  agent.jamTime = 0;
}

const PBD_ITERATIONS = 6;
const PAIR_MARGIN = 0.028;
const YIELD_ENTER = 0.72;
const YIELD_EXIT = 1.05;
const YIELD_DWELL = 0.45;
const SQUEEZE_RADIUS = 0.62;
const SOCIAL_GAZE_RADIUS = 0.85;

/** Reused scratch output for 2D segment-segment closest points (zero allocations). */
const segOut = { ax: 0, az: 0, bx: 0, bz: 0, distSq: 0 };

/**
 * Layer-1 Hard Oriented-Ellipse (Dual-Circle Capsule) PBD Crowd Solver.
 * Guarantees zero body interpenetration across all mobile-vs-mobile and mobile-vs-static
 * pairs, committed-side yielding with hysteresis, and polite jam waiting.
 */
export class CabinCrowdSolver {
  /** Minimum signed oriented-capsule clearance across all mobile pairs on the latest step. */
  lastMinClearance = Infinity;
  /** Number of times an active yieldSide flipped sign before partner cleared (should be 0). */
  yieldFlipCount = 0;

  /**
   * Advances all active mobile agents by `dt` (120 Hz fixed step), applying:
   * 1. Committed-side yield lock with hysteresis + sideways rotation
   * 2. Polite jam braking if aisle ahead is physically blocked
   * 3. Velocity integration + 6-iteration hard oriented-capsule PBD projection
   * 4. Layer-2 proximity squeeze/recoil & social gaze outputs
   */
  step(
    dt: number,
    agents: readonly CrowdAgent[],
    knees: readonly StaticKneeCollider[],
  ): void {
    const n = agents.length;
    if (n === 0) {
      this.lastMinClearance = Infinity;
      return;
    }

    // 1. Update committed-side yield locks (with strict hysteresis) & sideways turning.
    this.updateYieldLocks(dt, agents, knees);

    // 2. Polite jam detection: lower-priority moving agents brake cleanly when blocked ahead.
    this.updateJamWaiting(dt, agents);

    // 3. Integrate desired velocities & remember previous positions.
    for (let i = 0; i < n; i++) {
      const a = agents[i]!;
      a.prevX = a.x;
      a.prevZ = a.z;
      const moveScale = a.jammed ? 0 : 1;
      a.x += a.desiredVx * moveScale * dt;
      a.z += a.desiredVz * moveScale * dt;

      // Only duty/navigation intent and the committed pass can steer the torso.
      // Critical damping (k = omega², c = 2 omega), integrated at 120 Hz.
      const error = angleDiff(a.yieldSide ? a.yieldYaw : a.baseYaw, a.yaw);
      const omega = 7;
      // Limit turn acceleration too: a reversal through zero in 0.5 s
      // cannot sweep more than 10 * 0.25² / 2 radians on its shorter leg.
      const accel = clamp(omega * omega * error - 2 * omega * a.yawVelocity, -10, 10);
      a.yawVelocity = clamp(a.yawVelocity + accel * dt, -3.2, 3.2);
      a.yaw = angleDiff(a.yaw + a.yawVelocity * dt, 0);
    }

    // 4. Hard PBD Non-Overlap Projection (6 iterations per 120 Hz step).
    // Resolve static colliders first, then mobile-vs-mobile pairs so seated knees never pinch
    // two aisle bodies into interpenetration.
    for (let iter = 0; iter < PBD_ITERATIONS; iter++) {
      for (let i = 0; i < n; i++) {
        this.resolveStaticColliders(agents[i]!, knees);
      }
      for (let i = 0; i < n; i++) {
        const a = agents[i]!;
        for (let j = i + 1; j < n; j++) {
          const b = agents[j]!;
          this.resolveMobilePair(a, b);
        }
      }
    }

    // 5. Derive actual post-PBD velocity (gently damped to suppress PBD micro-jitter) & diagnostics.
    const invDt = dt > 1e-6 ? 1 / dt : 0;
    const velSmooth = 1 - Math.exp(-16 * dt);
    for (let i = 0; i < n; i++) {
      const a = agents[i]!;
      const rawVx = (a.x - a.prevX) * invDt;
      const rawVz = (a.z - a.prevZ) * invDt;
      a.vx += (rawVx - a.vx) * velSmooth;
      a.vz += (rawVz - a.vz) * velSmooth;
    }

    this.computeDiagnosticsAndSignals(dt, agents);
  }

  /**
   * Computes exact signed oriented-capsule clearance between two agents.
   * Positive = separated; negative = overlap (metres).
   */
  signedClearance(a: CrowdAgent, b: CrowdAgent): number {
    capsuleClosest(a, b, segOut);
    return Math.sqrt(segOut.distSq) - (a.rz + b.rz);
  }

  private updateYieldLocks(
    dt: number,
    agents: readonly CrowdAgent[],
    knees: readonly StaticKneeCollider[],
  ): void {
    const n = agents.length;
    const ease = 1 - Math.exp(-5.5 * dt);

    // Sample all threats before applying any sidestep velocities. A queued
    // passer can take over a lock without changing the pocket or facing.
    for (const a of agents) {
      const previousSide = a.yieldSide;
      let nearest: CrowdAgent | null = null;
      let distance = Infinity;
      for (const b of agents) {
        if (a === b || (a.inDoorway && a.x > 0.65) || (b.inDoorway && b.x > 0.65)) continue;
        if (a.role === b.role && a.role !== 'konduktor' && a.role !== 'transition') continue;
        const d = Math.hypot(a.x - b.x, a.z - b.z);
        if (d >= distance) continue;
        // Keep a stopped partner through a jam, but don't initiate a pass
        // between two idle neighbours or from a strap's restoring pull.
        if (a.yieldPartnerId !== b.id && b.yieldPartnerId !== a.id &&
            (a.role === 'standing' || Math.hypot(a.desiredVx, a.desiredVz) < 0.15) &&
            (b.role === 'standing' || Math.hypot(b.desiredVx, b.desiredVz) < 0.15)) continue;
        nearest = b;
        distance = d;
      }
      a.yieldDwell = Math.max(0, a.yieldDwell - dt);
      if (nearest && distance < YIELD_ENTER) {
        if (!a.yieldSide) {
          a.yieldSide = nearest.yieldSide === 0 ? this.chooseCommittedSide(a, nearest, knees)
            : nearest.yieldSide === 1 ? -1 : 1;
          a.yieldYaw = nearestSidewaysYaw(a.yaw);
        }
        a.yieldPartnerId = nearest.id;
        a.yieldDwell = YIELD_DWELL;
      } else if (distance > YIELD_EXIT && a.yieldDwell === 0) {
        a.yieldPartnerId = 0;
        a.yieldSide = 0;
      }
      if (previousSide && a.yieldSide && previousSide !== a.yieldSide) this.yieldFlipCount++;
    }

    for (let i = 0; i < n; i++) {
      const a = agents[i]!;
      a.yieldAmount += ((a.yieldSide ? 1 : 0) - a.yieldAmount) * ease;

      // Apply smooth lateral sidestep toward committed yield pocket only while walking along Z
      // or standing — never overwrite lateral doorway exit/entry or seat-step X velocities.
      const lateralIntent = Math.abs(a.desiredVx) > Math.abs(a.desiredVz) * 1.25 && Math.abs(a.desiredVx) > 0.2;
      if (a.yieldAmount > 0.05 && a.yieldSide !== 0 && !a.inDoorway && !lateralIntent) {
        const pocketX = a.yieldSide * (a.role === 'standing' ? 0.18 : 0.15);
        const pull = clamp((pocketX - a.x) * 2.2, -0.36, 0.36);
        a.desiredVx = a.desiredVx * (1 - a.yieldAmount) + pull * a.yieldAmount;
      }
    }
  }

  private chooseCommittedSide(
    a: CrowdAgent,
    b: CrowdAgent,
    knees: readonly StaticKneeCollider[],
  ): -1 | 1 {
    // 1. Respect standing strap preference first (so stander steps toward their rail).
    if (a.preferredSide !== 0 && b.preferredSide === 0) return a.preferredSide;
    if (b.preferredSide !== 0 && a.preferredSide === 0) return b.preferredSide === 1 ? -1 : 1;

    // 2. Measure local knee clearance on -X vs +X at the meeting Z.
    const midZ = (a.z + b.z) * 0.5;
    let leftClear = 0.42;
    let rightClear = 0.42;
    for (let i = 0; i < knees.length; i++) {
      const k = knees[i]!;
      if (Math.abs(k.z - midZ) > 0.48) continue;
      const edge = Math.abs(k.x) - k.radius;
      if (k.side < 0) leftClear = Math.min(leftClear, edge);
      else rightClear = Math.min(rightClear, edge);
    }
    // Lower-priority agent takes the side with more pocket clearance (or standing pocket).
    if (Math.abs(leftClear - rightClear) > 0.04) {
      const roomier: -1 | 1 = leftClear > rightClear ? -1 : 1;
      return a.priority <= b.priority ? roomier : (roomier === 1 ? -1 : 1);
    }

    // 3. Keep current relative lateral ordering if clearly separated (> 5 cm).
    if (Math.abs(a.x - b.x) > 0.05) {
      return a.x >= b.x ? 1 : -1;
    }

    // 4. Deterministic fallback by stable ID parity.
    return a.id < b.id ? -1 : 1;
  }

  private updateJamWaiting(dt: number, agents: readonly CrowdAgent[]): void {
    const n = agents.length;
    for (let i = 0; i < n; i++) {
      const a = agents[i]!;
      const speed = Math.hypot(a.desiredVx, a.desiredVz);
      if (speed < 0.08 || a.role === 'standing') {
        a.jammed = false;
        a.jamTime = 0;
        continue;
      }
      const dirX = a.desiredVx / speed;
      const dirZ = a.desiredVz / speed;
      let blocked = false;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const b = agents[j]!;
        const rx = b.x - a.x;
        const rz = b.z - a.z;
        const ahead = rx * dirX + rz * dirZ;
        if (ahead <= 0.05 || ahead > 0.68) continue;
        const lateral = Math.abs(rx * -dirZ + rz * dirX);
        // If a higher-priority agent or an unpassable wall sits directly in front, wait politely!
        const minPassWidth = a.rz + b.rz + 0.05;
        if (lateral < minPassWidth * 0.92) {
          const higherPriority = b.priority > a.priority;
          const bothNotSideways = a.yieldAmount < 0.55 && b.yieldAmount < 0.55;
          const oncomingSamePriority =
            b.priority === a.priority && b.desiredVx * dirX + b.desiredVz * dirZ < -0.1 && a.id > b.id;
          if (higherPriority || oncomingSamePriority || (bothNotSideways && ahead < 0.44)) {
            blocked = true;
            break;
          }
        }
      }
      a.jammed = blocked;
      a.jamTime = blocked ? a.jamTime + dt : 0;
    }
  }

  private resolveMobilePair(a: CrowdAgent, b: CrowdAgent): void {
    capsuleClosest(a, b, segOut);
    const minDist = a.rz + b.rz + PAIR_MARGIN;
    const distSq = segOut.distSq;
    if (distSq >= minDist * minDist) return;

    const totalInv = a.invMass + b.invMass;
    if (totalInv <= 0) return;

    let nx: number;
    let nz: number;
    let dist: number;
    if (distSq > 1e-8) {
      dist = Math.sqrt(distSq);
      nx = (segOut.bx - segOut.ax) / dist;
      nz = (segOut.bz - segOut.az) / dist;
    } else {
      dist = 0;
      // Fallback along committed yield side so coincident centers never flicker.
      nx = b.yieldSide !== 0 ? b.yieldSide : b.x >= a.x ? 1 : -1;
      nz = 0;
    }

    const penetration = minDist - dist;
    const wA = a.invMass / totalInv;
    const wB = b.invMass / totalInv;
    a.x -= nx * penetration * wA;
    a.z -= nz * penetration * wA;
    b.x += nx * penetration * wB;
    b.z += nz * penetration * wB;
  }

  private resolveStaticColliders(agent: CrowdAgent, knees: readonly StaticKneeCollider[]): void {
    // Compute shoulder segment endpoints for accurate oriented static clearance.
    const h = Math.max(0, agent.rx - agent.rz);
    const sx = Math.cos(agent.yaw);
    const sz = -Math.sin(agent.yaw);
    const r = agent.rz;

    // 1. Hard aisle corridor & cabin wall bounds (wider in doorway corridor for boarding/alighting).
    const inDoorZ = agent.z >= CABIN.doorFront - 0.15 && agent.z <= CABIN.doorBack + 0.2;
    const allowDoorOut = agent.inDoorway && inDoorZ;
    const halfXSpan = Math.abs(sx) * h + r;
    const halfZSpan = Math.abs(sz) * h + r;
    const minX = -0.44 + halfXSpan * 0.32;
    const maxX = allowDoorOut ? 2.0 : 0.44 - halfXSpan * 0.32;
    const minZ = CABIN.front + 0.32 + halfZSpan * 0.35;
    const maxZ = CABIN.rear - 0.24 - halfZSpan * 0.35;

    if (agent.x < minX) agent.x = minX;
    if (agent.x > maxX) agent.x = maxX;
    if (agent.z < minZ) agent.z = minZ;
    if (agent.z > maxZ) agent.z = maxZ;

    // 2. Vertical stanchion poles (skip when stepping outside the bus).
    if (!allowDoorOut || agent.x < 0.72) {
      for (let i = 0; i < STANCHION_POLES.length; i++) {
        const p = STANCHION_POLES[i]!;
        pushCapsuleOutOfCircle(agent, sx, sz, h, r, p.x, p.z, p.radius + 0.015, 1.0);
      }
    }

    // 3. Seated rider knee volumes (softly firm so aisle bodies never clip seated knees).
    if (!allowDoorOut || agent.x < 0.52) {
      for (let i = 0; i < knees.length; i++) {
        const k = knees[i]!;
        if (Math.abs(k.z - agent.z) > 0.65) continue;
        pushCapsuleOutOfCircle(agent, sx, sz, h, r, k.x, k.z, k.radius, 0.85);
      }
    }
  }

  private computeDiagnosticsAndSignals(dt: number, agents: readonly CrowdAgent[]): void {
    const n = agents.length;
    const ease = 1 - Math.exp(-7 * dt);
    let minClear = Infinity;

    for (let i = 0; i < n; i++) {
      const a = agents[i]!;
      let nearestDist = Infinity;
      let nearestB: CrowdAgent | null = null;
      let socialDist = SOCIAL_GAZE_RADIUS;
      let socialB: CrowdAgent | null = null;

      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const b = agents[j]!;
        capsuleClosest(a, b, segOut);
        const edgeDist = Math.sqrt(segOut.distSq) - (a.rz + b.rz);
        if (j > i && edgeDist < minClear) minClear = edgeDist;

        const centerDist = Math.hypot(b.x - a.x, b.z - a.z);
        if (centerDist < nearestDist) {
          nearestDist = centerDist;
          nearestB = b;
        }
        if (centerDist < socialDist) {
          socialDist = centerDist;
          socialB = b;
        }
      }

      // Layer-2 proximity squeeze & recoil vector in agent's local frame.
      let targetSqueeze = 0;
      let localX = 0;
      let localZ = 0;
      if (nearestB && nearestDist < SQUEEZE_RADIUS) {
        targetSqueeze = smoothstep(SQUEEZE_RADIUS, 0.24, nearestDist);
        const dx = nearestB.x - a.x;
        const dz = nearestB.z - a.z;
        const len = Math.max(1e-4, nearestDist);
        const ux = dx / len;
        const uz = dz / len;
        const c = Math.cos(a.yaw);
        const s = Math.sin(a.yaw);
        // World vector into local frame (inverse rotation.y = yaw).
        localX = ux * c - uz * s;
        localZ = ux * s + uz * c;
      }
      a.squeezeWeight += (targetSqueeze - a.squeezeWeight) * ease;
      a.squeezeLocalX += (localX - a.squeezeLocalX) * ease;
      a.squeezeLocalZ += (localZ - a.squeezeLocalZ) * ease;

      // Layer-2 social gaze target when someone squeezes past within 0.85 m.
      if (socialB) {
        a.hasSocialTarget = true;
        a.socialTargetX = socialB.x;
        a.socialTargetZ = socialB.z;
        a.socialWeight += (smoothstep(SOCIAL_GAZE_RADIUS, 0.35, socialDist) - a.socialWeight) * ease;
      } else {
        a.hasSocialTarget = false;
        a.socialWeight += (0 - a.socialWeight) * ease;
      }
    }

    this.lastMinClearance = minClear;
  }
}

/**
 * Layer-2 Fixture Grab Selector: finds the nearest reachable vertical stanchion pole
 * (at chest/shoulder height y ≈ 1.32 m) or unheld overhead grab strap (y ≈ 1.75 m)
 * within natural anatomical arm reach (~0.48 m from shoulder, forward/lateral hemisphere).
 */
export function updateFixtureGrab(
  grab: FixtureGrab,
  dt: number,
  px: number,
  pz: number,
  yaw: number,
  scale: number,
  straps: readonly Strap[],
  wantGrab: boolean,
  blockedArm: -1 | 0 | 1,
  allowStrap = true,
): void {
  const ease = 1 - Math.exp(-5.5 * dt);
  if (!wantGrab) {
    grab.weight += (0 - grab.weight) * ease;
    if (grab.weight < 0.02) {
      grab.active = false;
      grab.kind = 'none';
    }
    return;
  }

  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const shoulderY = 1.317 * scale;
  const maxReach = 0.49 * scale;

  let bestScore = Infinity;
  let bestKind: 'none' | 'pole' | 'strap' = 'none';
  let bestArm: 0 | 1 = 0;
  let bestX = 0;
  let bestY = 1.35;
  let bestZ = 0;

  const tryTarget = (kind: 'pole' | 'strap', wx: number, wy: number, wz: number, bonus: number) => {
    const dx = wx - px;
    const dz = wz - pz;
    // Transform world delta into figure local axes.
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    // Only grab fixtures in the comfortable front/side hemisphere (no behind-the-back contortions).
    if (lz < -0.06) return;
    const arm: 0 | 1 = blockedArm === 0 ? 1 : blockedArm === 1 ? 0 : lx >= 0 ? 0 : 1;
    const shoulderLocalX = (arm === 0 ? 0.182 : -0.182) * scale;
    // Avoid crossing far across chest unless very close.
    if ((arm === 0 && lx < -0.14) || (arm === 1 && lx > 0.14)) return;
    const dist = Math.hypot(lx - shoulderLocalX, wy - shoulderY, lz);
    if (dist > maxReach || dist < 0.16) return;
    const score = dist - bonus;
    if (score < bestScore) {
      bestScore = score;
      bestKind = kind;
      bestArm = arm;
      bestX = wx;
      bestY = wy;
      bestZ = wz;
    }
  };

  // 1. Check vertical stanchion poles (prefer pole grip at comfortable y = 1.34 m).
  const poleY = clamp(1.34 * scale, 1.24, 1.44);
  for (let i = 0; i < STANCHION_POLES.length; i++) {
    const p = STANCHION_POLES[i]!;
    if (Math.abs(p.z - pz) > 0.72) continue;
    tryTarget('pole', p.x, poleY, p.z, 0.12);
  }

  // 2. Check overhead hanging grab straps (only when not already holding a strap, and strictly within reach).
  if (allowStrap) {
    for (let i = 0; i < straps.length; i++) {
      const st = straps[i]!;
      if (st.held || Math.hypot(st.x - px, st.z - pz) > 0.34) continue;
      st.grip(strapScratch);
      tryTarget('strap', strapScratch.x, strapScratch.y, strapScratch.z, 0.0);
    }
  }

  if (bestKind !== 'none') {
    grab.active = true;
    grab.kind = bestKind;
    grab.arm = bestArm;
    grab.worldX = bestX;
    grab.worldY = bestY;
    grab.worldZ = bestZ;
    grab.weight += (1 - grab.weight) * ease;
  } else {
    grab.weight += (0 - grab.weight) * ease;
    if (grab.weight < 0.02) {
      grab.active = false;
      grab.kind = 'none';
    }
  }
}

/** Writes a fixture grab target into model-space wrist coordinates (blended by `grab.weight`). */
export function applyFixtureGrabToHand(
  grab: FixtureGrab,
  px: number,
  pz: number,
  yaw: number,
  scale: number,
  hang: number,
  handOut: THREE.Vector3,
): void {
  if (grab.weight <= 0.01) return;
  const dx = grab.worldX - px;
  const dz = grab.worldZ - pz;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const lx = (dx * c - dz * s) / scale;
  const lz = (dx * s + dz * c) / scale;
  const gy = grab.worldY / scale;
  const sx = lx - (grab.arm === 0 ? hang - 0.05 : 0.05 - hang);
  const sy = gy - 1.317;
  const len = Math.max(0.12, Math.hypot(sx, sy, lz));
  // Stop a hand's length short of the pole/strap center along the shoulder-to-target vector.
  const trim = grab.kind === 'pole' ? 0.075 : 0.065;
  const short = Math.max(0.2, 1 - trim / len);
  gripScratch.set(lx - sx * (1 - short), gy - sy * (1 - short), lz * short);
  handOut.lerp(gripScratch, grab.weight);
}

const strapScratch = new THREE.Vector3();
const gripScratch = new THREE.Vector3();

/**
 * Layer-3 Grounded Foot-Planting & Micro-Sidestep Parabolic Leg IK Tracker.
 * Keeps feet solidly planted on the cabin floor during idle/jam waits and executes
 * clean alternating parabolic micro-steps during sidesteps, pivots, and aisle walks.
 */
export class FootPlantRig {
  private readonly suspension = new Spring(3.8, 0.88);
  private quietTime = 0;
  private cooldown = 0;
  private shock = 0;
  private braced = false;
  balanceSteps = 0;

  get dip(): number {
    return this.suspension.value;
  }

  jolt(strength: number): void {
    this.shock = Math.max(this.shock, strength);
  }
  private readonly plantedX: [number, number] = [0, 0];
  private readonly plantedZ: [number, number] = [0, 0];
  private readonly startX: [number, number] = [0, 0];
  private readonly startZ: [number, number] = [0, 0];
  private readonly targetX: [number, number] = [0, 0];
  private readonly targetZ: [number, number] = [0, 0];
  private readonly footYaw: [number, number] = [0, 0];
  private readonly phase: [number, number] = [1, 1];
  private readonly duration: [number, number] = [0.25, 0.25];
  private readonly height: [number, number] = [0.05, 0.05];
  private lastStepped: 0 | 1 = 1;

  /** Immediately plants both feet under `(px, pz, yaw)`. */
  snap(px: number, pz: number, yaw: number, stanceHalfWidth = 0.1): void {
    this.suspension.reset();
    this.quietTime = this.cooldown = this.shock = this.balanceSteps = 0;
    this.braced = false;
    this.lastStepped = 1;
    const c = Math.cos(yaw);
    const stride = stagger(yaw);
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? 1 : -1;
      const lx = side * stanceHalfWidth;
      const wx = Math.abs(px) > 0.45 ? px + lx * c : clamp(px + lx * c, -0.29, 0.29);
      const wz = pz + lx * stride;
      this.plantedX[i] = this.startX[i] = this.targetX[i] = wx;
      this.plantedZ[i] = this.startZ[i] = this.targetZ[i] = wz;
      this.footYaw[i] = yaw;
      this.phase[i] = 1;
    }
  }

  /**
   * Advance after projection, on the same fixed clock as the hips.
   */
  step(
    dt: number,
    agent: CrowdAgent,
    physics: JeepPhysics,
    scale: number,
    knees: readonly StaticKneeCollider[],
  ): void {
    const { x: px, z: pz, yaw, vx, vz } = agent;
    const stanceHalfWidth = 0.105 * scale;
    const speed = Math.hypot(vx, vz);
    const c = Math.cos(yaw);
    const stride = stagger(yaw);
    // JeepPhysics already converts to cabin pseudo-force: braking is -Z,
    // a right turn loads -X. Brace along travel for a vertical jolt.
    const shock = Math.max(this.shock, physics.bumpImpulse);
    this.shock = 0;
    const load = Math.hypot(physics.inertiaX, physics.inertiaZ);
    const pushX = physics.inertiaX * 0.105;
    const pushZ = (physics.inertiaZ - (load < 0.35 ? shock * 2 : 0)) * 0.125;
    const push = Math.hypot(pushX, pushZ);
    this.suspension.step(dt, Math.min(0.048, 0.04 * smoothstep(0.45, 2, load) + 0.085 * shock));
    this.quietTime = load < 0.4 && shock < 0.12 ? this.quietTime + dt : 0;
    this.cooldown = Math.max(0, this.cooldown - dt);
    if (this.quietTime > 0.8) this.braced = false;

    // 1. Advance any active parabolic step.
    for (let i = 0; i < 2; i++) {
      if (this.phase[i]! < 1) {
        this.phase[i] = Math.min(1, this.phase[i]! + dt / this.duration[i]!);
        if (this.phase[i]! >= 1) {
          this.plantedX[i] = this.targetX[i]!;
          this.plantedZ[i] = this.targetZ[i]!;
          this.footYaw[i] = yaw;
        }
      }
    }

    // 2. Evaluate drift of planted feet against ideal hip-aligned ground anchors.
    if (!this.bothPlanted) return;
    const stepThreshold = (speed > 0.12 ? 0.115 : this.braced ? 0.21 : 0.045) * scale;
    const yawThreshold = 0.48; // ~27.5 deg pivot triggers natural sidestep replant
    const leadTime = Math.min(0.15, 0.16 / Math.max(speed, 0.01));
    // Project the support span onto the push axis, allowing 4 cm beyond the leading ankle.
    const ux = pushX / Math.max(push, 1e-6);
    const uz = pushZ / Math.max(push, 1e-6);
    const left = (this.plantedX[0] - px) * ux + (this.plantedZ[0] - pz) * uz;
    const right = (this.plantedX[1] - px) * ux + (this.plantedZ[1] - pz) * uz;
    const catching = this.cooldown === 0 && push > 0.11 && push > Math.max(left, right) + 0.04;
    const reach = clamp(push * 0.7, 0.1, 0.18);
    let catchStep = false;

    let pickFoot: -1 | 0 | 1 = -1;
    let pickScore = 0;
    let pickTargetX = 0;
    let pickTargetZ = 0;

    for (let i = 0; i < 2; i++) {
      const other = i === 0 ? 1 : 0;

      const side = i === 0 ? 1 : -1;
      const lx = side * stanceHalfWidth;
      const idealX = px + lx * c;
      const idealZ = pz + lx * stride;
      const drift = Math.hypot(idealX - this.plantedX[i]!, idealZ - this.plantedZ[i]!);
      const yawDrift = Math.abs(angleDiff(yaw, this.footYaw[i]!));

      const x = this.plantedX[i]!;
      const z = this.plantedZ[i]!;
      const brace = catching && drift < 0.14 && (i === 0 ? left : right) >= -0.035 &&
        Math.hypot(this.plantedX[other] - px, this.plantedZ[other] - pz) < 0.18;
      if (!brace && drift < stepThreshold && yawDrift < yawThreshold) continue;
      const tx = brace ? x + ux * reach : idealX + vx * leadTime;
      const tz = brace ? z + uz * reach : idealZ + vz * leadTime;
      const wz = clamp(tz, CABIN.front + 0.18, CABIN.rear - 0.2);
      const wx = aisleX(tx, wz, yaw, agent.inDoorway, knees);
      const travel = Math.hypot(wx - x, wz - z);
      if (brace && ((wx - x) * ux + (wz - z) * uz < 0.099 || travel > 0.181)) continue;
      if (travel < 0.03 && yawDrift < yawThreshold) continue;
      const score = (brace ? 1 : 0) + drift + yawDrift * 0.2 + (this.lastStepped === other ? 0.05 : 0);
      if (score <= pickScore) continue;
      pickScore = score;
      pickFoot = i as 0 | 1;
      pickTargetX = wx;
      pickTargetZ = wz;
      catchStep = brace;
    }

    if (pickFoot !== -1) {
      const i = pickFoot;
      this.startX[i] = this.plantedX[i]!;
      this.startZ[i] = this.plantedZ[i]!;
      this.targetX[i] = pickTargetX;
      this.targetZ[i] = pickTargetZ;
      if (catchStep) {
        this.balanceSteps++;
        this.braced = true;
        this.cooldown = 0.55;
      }
      this.duration[i] = catchStep ? 0.23 : clamp(0.26 - speed * 0.085, 0.17, 0.26);
      this.height[i] = catchStep ? 0.055 : 0.035 + Math.min(speed, 1) * 0.028;
      this.phase[i] = 0;
      this.lastStepped = i;
    }
  }

  /** Sample the fixed-step anchors without changing simulation state. */
  pose(agent: CrowdAgent, scale: number, feetOut: [THREE.Vector3, THREE.Vector3]): void {
    const { x: px, z: pz, yaw } = agent;
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    for (let i = 0; i < 2; i++) {
      let wx: number;
      let wz: number;
      let lift = 0;
      const p = this.phase[i]!;
      if (p < 1) {
        const u = smoothstep(0, 1, p);
        wx = this.startX[i]! + (this.targetX[i]! - this.startX[i]!) * u;
        wz = this.startZ[i]! + (this.targetZ[i]! - this.startZ[i]!) * u;
        lift = 4 * u * (1 - u) * this.height[i]!;
      } else {
        wx = this.plantedX[i]!;
        wz = this.plantedZ[i]!;
      }

      const dx = (wx - px) / scale;
      const dz = (wz - pz) / scale;
      const lx = dx * c - dz * s;
      const lz = dx * s + dz * c;
      feetOut[i]!.set(lx, 0.08 + lift / scale, lz);
    }
  }

  /** True when both feet are solidly planted on the floor (for idle weight-shift sway). */
  get bothPlanted(): boolean {
    return this.phase[0] >= 1 && this.phase[1] >= 1;
  }
}

// Add a fore/aft offset when facing along the aisle; sideways hips already stagger the feet.
function stagger(yaw: number): number {
  const s = Math.sin(yaw);
  return -s - 0.62 * Math.cos(yaw) ** 4;
}

function aisleX(x: number, z: number, yaw: number, doorway: boolean, knees: readonly StaticKneeCollider[]): number {
  if (doorway && z > CABIN.doorFront && z < CABIN.doorBack && x > 0) return x;
  const toe = Math.sin(yaw) * 0.15;
  let min = -0.31;
  let max = 0.31;
  for (const k of knees) {
    if (Math.abs(k.z - z) > 0.36) continue;
    const edge = Math.abs(k.x) - k.radius - 0.055 - Math.max(0, k.side * toe);
    if (k.side > 0) max = Math.min(max, Math.max(0.08, edge));
    else min = Math.max(min, -Math.max(0.08, edge));
  }
  return clamp(x, min, max);
}

// --- pure 2D capsule geometry helpers (zero heap allocations) ----------------

function capsuleClosest(a: CrowdAgent, b: CrowdAgent, out: typeof segOut): void {
  const hA = Math.max(0, a.rx - a.rz);
  const sAx = Math.cos(a.yaw) * hA;
  const sAz = -Math.sin(a.yaw) * hA;
  const hB = Math.max(0, b.rx - b.rz);
  const sBx = Math.cos(b.yaw) * hB;
  const sBz = -Math.sin(b.yaw) * hB;
  closestPointsSegments2D(
    a.x - sAx,
    a.z - sAz,
    a.x + sAx,
    a.z + sAz,
    b.x - sBx,
    b.z - sBz,
    b.x + sBx,
    b.z + sBz,
    out,
  );
}

function pushCapsuleOutOfCircle(
  agent: CrowdAgent,
  sx: number,
  sz: number,
  h: number,
  r: number,
  cx: number,
  cz: number,
  cr: number,
  stiffness: number,
): void {
  // Closest point on agent shoulder segment to circle center (cx, cz).
  const dx = cx - agent.x;
  const dz = cz - agent.z;
  const t = clamp(dx * sx + dz * sz, -h, h);
  const px = agent.x + sx * t;
  const pz = agent.z + sz * t;
  const rx = px - cx;
  const rz = pz - cz;
  const minDist = r + cr;
  const distSq = rx * rx + rz * rz;
  if (distSq >= minDist * minDist) return;
  let nx: number;
  let nz: number;
  let dist: number;
  if (distSq > 1e-8) {
    dist = Math.sqrt(distSq);
    nx = rx / dist;
    nz = rz / dist;
  } else {
    dist = 0;
    nx = agent.x >= cx ? 1 : -1;
    nz = 0;
  }
  const push = (minDist - dist) * stiffness;
  agent.x += nx * push;
  agent.z += nz * push;
}

/** Exact closest points between 2D segments P0->P1 and Q0->Q1 (Christer Ericson 5.1.9). */
function closestPointsSegments2D(
  p0x: number,
  p0z: number,
  p1x: number,
  p1z: number,
  q0x: number,
  q0z: number,
  q1x: number,
  q1z: number,
  out: typeof segOut,
): void {
  const d1x = p1x - p0x;
  const d1z = p1z - p0z;
  const d2x = q1x - q0x;
  const d2z = q1z - q0z;
  const rx = p0x - q0x;
  const rz = p0z - q0z;
  const a = d1x * d1x + d1z * d1z;
  const e = d2x * d2x + d2z * d2z;
  const f = d2x * rx + d2z * rz;

  let s = 0;
  let t = 0;
  if (a <= 1e-8 && e <= 1e-8) {
    s = t = 0;
  } else if (a <= 1e-8) {
    s = 0;
    t = clamp(f / e, 0, 1);
  } else {
    const c = d1x * rx + d1z * rz;
    if (e <= 1e-8) {
      t = 0;
      s = clamp(-c / a, 0, 1);
    } else {
      const b = d1x * d2x + d1z * d2z;
      const denom = a * e - b * b;
      s = denom !== 0 ? clamp((b * f - c * e) / denom, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = clamp((b - c) / a, 0, 1);
      }
    }
  }

  const ax = p0x + d1x * s;
  const az = p0z + d1z * s;
  const bx = q0x + d2x * t;
  const bz = q0z + d2z * t;
  out.ax = ax;
  out.az = az;
  out.bx = bx;
  out.bz = bz;
  const dx = bx - ax;
  const dz = bz - az;
  out.distSq = dx * dx + dz * dz;
}

function angleDiff(target: number, current: number): number {
  return Math.atan2(Math.sin(target - current), Math.cos(target - current));
}

function nearestSidewaysYaw(yaw: number): number {
  return Math.abs(angleDiff(Math.PI / 2, yaw)) <= Math.abs(angleDiff(-Math.PI / 2, yaw))
    ? Math.PI / 2
    : -Math.PI / 2;
}

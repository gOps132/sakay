import * as THREE from 'three';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { Spring2, clamp, damp, smoothstep } from '../engine/Spring';
import { STUDENT, type AssetLibrary } from './AssetLibrary';
import { BUILD_BELLY, BUILD_BROAD, BUILD_SPREAD, Figure, createPose, randomOutfit, type Outfit, type Pose } from './Figure';
import type { Strap } from './JeepInterior';
import { CABIN, KERB_SEATS_Z, OWN_SEATS_Z, VIEWER } from './layout';

type Behavior = 'clasp' | 'rest' | 'phone' | 'drowsy' | 'window';
const BEHAVIORS: readonly Behavior[] = ['clasp', 'rest', 'phone', 'phone', 'drowsy', 'window'];

type Mode = 'seated' | 'standing' | 'rising' | 'walking' | 'sitting';

interface Seat {
  side: 1 | -1;
  z: number;
  taken: boolean;
}

interface Rider {
  figure: Figure;
  pose: Pose;
  mode: Mode;
  behavior: Behavior;
  behaviorTime: number;
  seat: Seat | null;
  strap: Strap | null;
  /** 1 fully seated, 0 fully upright. */
  sit: number;
  transition: number;
  yaw: number;
  path: THREE.Vector3[];
  stride: number;
  leaving: boolean;
  lean: Spring2;
  head: Spring2;
  /** Pendulum for hanging accessories. */
  swing: Spring2;
  phase: number;
}

const WALK_SPEED = 1.0;
const MAX_RIDERS = 13;
const MIN_RIDERS = 8;
const DOOR_Z = (CABIN.doorFront + CABIN.doorBack) / 2;
/** Figure slots: a full jeep, plus boarders overlapping with riders still getting off. */
const SLOTS = MAX_RIDERS + 3;

const handWorld = new THREE.Vector3();

/** Everyone aboard: idle life, body physics, and the boarding / alighting loop. */
export class Passengers {
  readonly group = new THREE.Group();
  private readonly riders: Rider[] = [];
  private readonly seats: Seat[] = [];
  private readonly driver: Figure;
  private readonly driverPose = createPose();
  private readonly driverHead = new Spring2(1.1, 0.4);
  private queue: { delay: number; run: () => void }[] = [];
  private time = 0;
  private crowdFlow = 1.0;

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

    // Opening tableau: the bench across is mostly full, with neighbours either side. Builds and
    // carried things are fixed so the view shows the range; colours follow the seed.
    const seatAt = (side: 1 | -1, z: number) => this.seats.find((s) => s.side === side && s.z === z)!;
    const bare = { bag: null, lanyard: false, phone: false, umbrella: false, sunglasses: false };
    const opening: [Seat, Behavior, Partial<Outfit>][] = [
      [seatAt(1, -0.96), 'window', { ...bare, build: 2, footwear: 3, umbrella: true }],
      [seatAt(1, -0.4), 'phone', { ...bare, build: STUDENT, footwear: 4, phone: true }],
      [seatAt(1, 0.17), 'drowsy', { ...bare, build: 1, footwear: 2, bag: 'tote' }],
      [seatAt(1, 0.74), 'clasp', { ...bare, build: 3, footwear: 1, bag: 'sling', sunglasses: true }],
      [seatAt(1, 1.88), 'rest', { build: 1, footwear: 4 }],
      [seatAt(1, -1.52), 'clasp', { ...bare, build: 0, footwear: 0, lanyard: true }],
      [seatAt(-1, -0.72), 'phone', { ...bare, phone: true, build: 1 }],
      [seatAt(-1, 0.88), 'drowsy', {}],
      [seatAt(-1, 2.0), 'window', {}],
    ];
    for (const [seat, behavior, overrides] of opening) this.addSeated(seat, behavior, overrides);

    const strap = this.straps.find((s) => s.x > 0 && s.z > 1.15) ?? this.straps[0]!;
    this.addStanding(strap);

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
  }

  /** Attaches every slot, build and prop so one render uploads all GPU resources. */
  stage(on: boolean): void {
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
    // Gently reconcile cabin occupancy immediately when the user tunes the slider.
    const targetMax = Math.round(THREE.MathUtils.lerp(2, MAX_RIDERS, this.crowdFlow / 2));
    const targetMin = Math.round(THREE.MathUtils.lerp(1, 10, this.crowdFlow / 2));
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
    while (this.riders.length < targetMin && this.free.length > 0) {
      const freeSeats = this.seats.filter((s) => !s.taken);
      if (freeSeats.length > 0) {
        this.addSeated(this.pick(freeSeats), this.pick(BEHAVIORS), {});
      } else {
        const freeStraps = this.straps.filter(
          (s) => !s.held && Math.abs(s.z - VIEWER.z) > 0.85 && s.z > CABIN.doorBack + 0.4,
        );
        if (freeStraps.length === 0) break;
        this.addStanding(this.pick(freeStraps));
      }
    }
  }

  /** Frees the figures' bone textures; shared assets belong to the library. */
  dispose(): void {
    this.queue = [];
    this.riders.length = 0;
    this.free.length = 0;
    for (const figure of this.figures) figure.dispose();
    this.figures.length = 0;
    this.group.clear();
    this.group.removeFromParent();
  }

  /** True while someone is in or heading through the doorway. */
  get doorwayBusy(): boolean {
    if (this.queue.length > 0) return true;
    return this.riders.some((r) => {
      const p = r.figure.root.position;
      return r.mode === 'walking' && (r.leaving || p.x > 0.35 || p.z < CABIN.doorBack);
    });
  }

  /** After a route jump nobody should be left standing in the doorway. */
  onWarp(): void {
    this.onDoorClose();
  }

  onDoorOpen(): void {
    const flow = this.crowdFlow;
    const minTarget = Math.round(THREE.MathUtils.lerp(1, MIN_RIDERS + 2, flow / 2));
    const maxTarget = Math.round(THREE.MathUtils.lerp(3, MAX_RIDERS, flow / 2));
    const candidates = this.riders.filter((r) => (r.mode === 'seated' || r.mode === 'standing') && !r.leaving);
    const crowded = this.riders.length >= maxTarget - 1;
    const baseAlight = flow < 0.15 ? (this.riders.length > maxTarget ? 1 : 0) : crowded ? Math.ceil(1 + flow) : this.rng() < 0.45 * flow ? 2 : 1;
    const alighting = Math.min(candidates.length, baseAlight);
    for (let i = 0; i < alighting; i++) {
      const rider = candidates.splice(Math.floor(this.rng() * candidates.length), 1)[0]!;
      rider.leaving = true;
      this.queue.push({ delay: 0.7 + i * 1.4, run: () => this.beginAlighting(rider) });
    }

    const after = this.riders.length - alighting;
    let boarding = flow < 0.08 ? 0 : Math.round((0.5 + this.rng() * 2.2) * flow);
    boarding = clamp(Math.max(boarding, minTarget - after), 0, Math.max(0, maxTarget - after));
    for (let i = 0; i < boarding; i++) {
      this.queue.push({ delay: 2.4 + i * 1.25, run: () => this.board() });
    }
  }

  onDoorClose(): void {
    // Anyone not yet aboard waits for the next jeep.
    this.queue = [];
    for (const r of this.riders) {
      if (r.leaving && (r.mode === 'seated' || r.mode === 'standing')) r.leaving = false;
    }
  }

  jolt(strength: number): void {
    for (const r of this.riders) {
      r.head.impulse(this.between(-0.25, 0.25) * strength, this.between(0.3, 0.9) * strength);
      r.lean.impulse(this.between(-0.1, 0.1) * strength, this.between(-0.06, 0.1) * strength);
      r.swing.impulse(this.between(-0.6, 0.2) * strength, this.between(-0.7, 0.7) * strength);
    }
    this.driverHead.impulse(0, strength * 0.4);
  }

  step(dt: number, physics: JeepPhysics): void {
    for (const r of this.riders) {
      const upright = r.mode !== 'seated';
      const gain = upright ? 0.07 : 0.045;
      const yaw = r.yaw;
      // Cabin-space inertia expressed in the rider's own axes.
      const wx = physics.inertiaX * gain;
      const wz = physics.inertiaZ * gain;
      const lx = wx * Math.cos(yaw) - wz * Math.sin(yaw) + physics.roll * 0.6;
      const lz = wx * Math.sin(yaw) + wz * Math.cos(yaw) + physics.pitch * 0.4;
      r.lean.step(dt, lx, lz);
      r.head.step(dt, r.lean.x.value * 0.8, r.lean.y.value * 0.8);
      // Pitch and roll of a pendulum: braking swings it forward, cornering sideways.
      r.swing.step(dt, -(lz / gain) * 0.06, (lx / gain) * 0.06);
    }
    this.driverHead.step(dt, physics.lateral * 0.02, -physics.accelLong * 0.025);
  }

  update(dt: number, physics: JeepPhysics): void {
    this.time += dt;
    const { uTime, uSway, uFlutter } = this.assets.clothUniforms;
    uTime.value = this.time;
    uSway.value.set(clamp(physics.inertiaX * 0.006, -0.012, 0.012), 0, clamp(physics.inertiaZ * 0.006, -0.012, 0.012));
    uFlutter.value = 0.0012 + Math.min(1, physics.speed / 10) * 0.0022;

    if (this.queue.length > 0) this.runQueue(dt);

    for (let i = this.riders.length - 1; i >= 0; i--) {
      const rider = this.riders[i]!;
      if (this.advance(rider, dt)) {
        this.group.remove(rider.figure.root);
        this.free.push(rider.figure);
        this.riders.splice(i, 1);
        continue;
      }
      this.composePose(rider, dt);
    }

    this.poseDriver(physics);
  }

  // --- spawning and movement ------------------------------------------------

  private runQueue(dt: number): void {
    for (const task of this.queue) task.delay -= dt;
    for (let i = 0; i < this.queue.length; ) {
      const task = this.queue[i]!;
      if (task.delay > 0) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      task.run();
    }
  }

  private createFigure(outfit: Outfit): Figure {
    const figure = new Figure(this.assets, outfit);
    this.figures.push(figure);
    return figure;
  }

  private between(min: number, max: number): number {
    return min + this.rng() * (max - min);
  }

  private pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.rng() * items.length)]!;
  }

  private createRider(figure: Figure, seat: Seat | null, overrides: Partial<Outfit> = {}): Rider {
    const worn = new Set(this.riders.map((r) => r.figure.outfit.top));
    let outfit = randomOutfit(this.rng, overrides.build);
    // Re-roll a few times so neighbours rarely turn up in matching tops (uniforms always match).
    for (let i = 0; i < 6 && outfit.build !== STUDENT && worn.has(outfit.top); i++) {
      outfit = randomOutfit(this.rng, overrides.build);
    }
    // Two broad builds side by side would overlap at the shoulders.
    const crowded = this.riders.some(
      (r) => seat && r.seat && r.seat.side === seat.side && Math.abs(r.seat.z - seat.z) < 0.7 && BUILD_BROAD[r.figure.outfit.build],
    );
    // Broad builds (2, 3) swap for the matching narrow ones (0, 1).
    if (crowded && BUILD_BROAD[outfit.build]) outfit.build -= 2;
    figure.configure({ ...outfit, ...overrides });
    const rider: Rider = {
      figure,
      pose: createPose(),
      mode: 'walking',
      behavior: this.pick(BEHAVIORS),
      behaviorTime: this.between(14, 40),
      seat: null,
      strap: null,
      sit: 0,
      transition: 0,
      yaw: 0,
      path: [],
      stride: 0,
      leaving: false,
      lean: new Spring2(this.between(0.85, 1.15), 0.32),
      head: new Spring2(this.between(1.3, 1.7), 0.22),
      swing: new Spring2(this.between(1.2, 1.5), 0.12),
      phase: this.rng() * 20,
    };
    this.riders.push(rider);
    this.group.add(figure.root);
    return rider;
  }

  private addSeated(seat: Seat, behavior: Behavior, overrides: Partial<Outfit>): void {
    const rider = this.createRider(this.free.pop()!, seat, overrides);
    seat.taken = true;
    rider.seat = seat;
    rider.behavior = behavior;
    rider.mode = 'seated';
    rider.sit = 1;
    rider.yaw = seatYaw(seat);
    rider.figure.root.position.set(seat.side * CABIN.seatX, 0, seat.z);
  }

  private addStanding(strap: Strap): void {
    const rider = this.createRider(this.free.pop()!, null, {
      build: 0,
      bag: 'sling',
      lanyard: false,
      umbrella: false,
      footwear: 3,
    });
    this.holdStrap(rider, strap);
    rider.figure.root.position.copy(standingSpot(strap));
  }

  private holdStrap(rider: Rider, strap: Strap): void {
    strap.held = true;
    rider.strap = strap;
    rider.mode = 'standing';
    rider.yaw = strap.x > 0 ? this.pick([Math.PI / 2, Math.PI / 2, Math.PI * 0.85, 0.25]) : this.pick([-Math.PI / 2, Math.PI]);
  }

  private release(rider: Rider): void {
    if (rider.strap) rider.strap.held = false;
    rider.strap = null;
  }

  private beginAlighting(rider: Rider): void {
    if (rider.mode === 'seated') {
      rider.mode = 'rising';
      rider.transition = 0;
    } else {
      this.release(rider);
      this.walkOut(rider);
    }
  }

  private walkOut(rider: Rider): void {
    const from = rider.figure.root.position;
    rider.mode = 'walking';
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

  private board(): void {
    const freeSeats = this.seats.filter((s) => !s.taken);
    const freeStraps = this.straps.filter(
      (s) => !s.held && Math.abs(s.z - VIEWER.z) > 0.85 && s.z > CABIN.doorBack + 0.4,
    );
    const standers = this.riders.filter((r) => r.strap).length;
    const wantsStrap = standers < 2 && freeStraps.length > 0 && (this.rng() < 0.28 || freeSeats.length === 0);
    if (!wantsStrap && freeSeats.length === 0) return;
    const figure = this.free.pop();
    if (!figure) return;

    const seat = wantsStrap ? null : this.pick(freeSeats);
    const rider = this.createRider(figure, seat);
    rider.figure.root.position.set(1.7, CABIN.road + 0.2, DOOR_Z);
    rider.yaw = -Math.PI / 2;
    const entry = [new THREE.Vector3(1.3, -0.34, DOOR_Z), new THREE.Vector3(0.75, 0, DOOR_Z), new THREE.Vector3(0.05, 0, DOOR_Z + 0.15)];

    if (!seat) {
      const strap = this.pick(freeStraps);
      strap.held = true;
      rider.strap = strap;
      const spot = standingSpot(strap);
      rider.path = [...entry, new THREE.Vector3(0.02, 0, spot.z), spot];
    } else {
      seat.taken = true;
      rider.seat = seat;
      rider.path = [...entry, new THREE.Vector3(0.02, 0, seat.z), new THREE.Vector3(seat.side * 0.4, 0, seat.z)];
    }
  }

  /** Moves a rider through its state; returns true once it has left the jeep. */
  private advance(rider: Rider, dt: number): boolean {
    const position = rider.figure.root.position;
    switch (rider.mode) {
      case 'seated': {
        rider.behaviorTime -= dt;
        if (rider.behaviorTime <= 0) {
          rider.behaviorTime = this.between(14, 40);
          rider.behavior = this.pick(BEHAVIORS);
        }
        rider.yaw = seatYaw(rider.seat!);
        break;
      }
      case 'standing':
        break;
      case 'rising': {
        const seat = rider.seat!;
        rider.transition = Math.min(1, rider.transition + dt / 1.1);
        const t = smoothstep(0, 1, rider.transition);
        rider.sit = 1 - t;
        position.x = THREE.MathUtils.lerp(seat.side * CABIN.seatX, seat.side * 0.4, t);
        if (rider.transition >= 1) this.walkOut(rider);
        break;
      }
      case 'sitting': {
        const seat = rider.seat!;
        rider.transition = Math.min(1, rider.transition + dt / 1.25);
        const t = smoothstep(0, 1, rider.transition);
        rider.sit = t;
        rider.yaw = dampAngle(rider.yaw, seatYaw(seat), 7, dt);
        position.x = THREE.MathUtils.lerp(seat.side * 0.4, seat.side * CABIN.seatX, t);
        if (rider.transition >= 1) rider.mode = 'seated';
        break;
      }
      case 'walking': {
        const target = rider.path[0];
        if (!target) break;
        const dx = target.x - position.x;
        const dz = target.z - position.z;
        const distance = Math.hypot(dx, dz);
        const travel = WALK_SPEED * dt;
        if (distance <= travel) {
          position.copy(target);
          rider.path.shift();
          if (rider.path.length === 0) {
            if (rider.leaving) return true;
            if (rider.strap) {
              this.holdStrap(rider, rider.strap);
            } else {
              rider.mode = 'sitting';
              rider.transition = 0;
            }
          }
        } else {
          const k = travel / distance;
          position.x += dx * k;
          position.z += dz * k;
          position.y += (target.y - position.y) * k;
          rider.yaw = dampAngle(rider.yaw, Math.atan2(dx, dz), 8, dt);
          rider.stride += travel * 8.5;
        }
        break;
      }
    }
    return false;
  }

  // --- posing ----------------------------------------------------------------

  private composePose(rider: Rider, dt: number): void {
    const { pose, figure, sit } = rider;
    const { outfit } = figure;
    const t = this.time + rider.phase;
    const walking = rider.mode === 'walking';
    const belly = BUILD_BELLY[outfit.build]!;
    const hang = 0.262 + BUILD_SPREAD[outfit.build]!;
    figure.root.rotation.y = rider.yaw;

    const leanX = rider.lean.x.value;
    const leanZ = rider.lean.y.value;

    // Rising from a seat tips the torso forward before the hips lift.
    const hinge = Math.sin(clamp(sit, 0, 1) * Math.PI) * 0.45;
    // Hips land on the cushion whatever the rider's height.
    const seatY = 0.55 / outfit.scale;
    pose.pelvis.set(0, THREE.MathUtils.lerp(0.875, seatY, sit), 0);
    if (rider.mode === 'standing') {
      pose.pelvis.x += leanX * 0.28;
      pose.pelvis.z += leanZ * 0.28;
    }
    pose.sit = sit;
    pose.footYaw = outfit.kneeSpread * sit;

    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? 1 : -1;
      const foot = pose.feet[i]!;
      foot.set(side * (0.096 + Math.sin(pose.footYaw) * 0.4), 0.08, THREE.MathUtils.lerp(0.0, 0.39, sit));
      const hand = pose.hands[i]!;
      hand.set(side * hang, pose.pelvis.y - 0.07, 0.048);
      if (walking) {
        const swing = rider.stride + i * Math.PI;
        foot.z = Math.sin(swing) * 0.19;
        foot.y += Math.max(0, Math.cos(swing)) * 0.085;
        hand.z = -Math.sin(swing) * 0.13;
      }
    }
    if (walking) pose.pelvis.y += Math.abs(Math.cos(rider.stride)) * 0.022 - 0.012;

    let headPitch = 0.04 - outfit.slouch * 0.4;
    let headYaw = Math.sin(t * 0.17) * 0.12;
    let headRoll = Math.sin(t * 0.11) * 0.04;
    let spinePitch = walking ? 0.07 : 0.03 + outfit.slouch * (0.4 + 0.6 * sit);
    let twist = 0;
    let phoneOut = false;

    if (rider.mode === 'seated') {
      // Riders without a phone to hand just rest instead.
      const behavior = rider.behavior === 'phone' && !outfit.phone ? 'rest' : rider.behavior;
      const [left, right] = pose.hands;
      switch (behavior) {
        case 'clasp':
          left.set(0.04, 0.66, 0.215 + belly);
          right.set(-0.04, 0.652, 0.222 + belly);
          break;
        case 'rest':
          left.set(0.12, 0.65, 0.23 + belly);
          right.set(-0.12, 0.65, 0.23 + belly);
          break;
        case 'phone':
          left.set(0.06, 0.8, 0.24 + belly);
          right.set(-0.075, 0.82, 0.25 + belly);
          headPitch = 0.42 + Math.sin(t * 0.5) * 0.04;
          headYaw *= 0.25;
          spinePitch += 0.05;
          phoneOut = true;
          break;
        case 'drowsy': {
          left.set(0.05, 0.65, 0.2 + belly);
          right.set(-0.05, 0.65, 0.2 + belly);
          // Slow droop, then a small start back awake.
          const cycle = (t % 7.5) / 7.5;
          const droop = cycle < 0.82 ? smoothstep(0, 0.82, cycle) : 1 - smoothstep(0.82, 0.9, cycle);
          headPitch = 0.12 + droop * 0.42;
          headRoll = 0.1 + droop * 0.13;
          headYaw = 0.1;
          spinePitch += droop * 0.05;
          break;
        }
        case 'window': {
          left.set(0.06, 0.66, 0.23 + belly);
          right.set(-0.1, 0.65, 0.25 + belly);
          // Gaze toward the front of the jeep.
          const toFront = rider.seat!.side > 0 ? -1 : 1;
          headYaw = toFront * (1.05 + Math.sin(t * 0.23) * 0.2);
          headPitch = -0.04;
          twist = toFront * 0.24;
          break;
        }
      }
      // Hands go to whatever is on the lap.
      if (outfit.bag === 'tote') {
        left.set(0.14, 0.77, 0.2 + belly);
        right.set(-0.14, 0.77, 0.2 + belly);
      } else if (outfit.bag === 'sling' && !phoneOut) {
        left.set(0.13, 0.69, 0.23 + belly);
        right.set(-0.13, 0.69, 0.23 + belly);
      }
      for (const hand of pose.hands) hand.y += seatY - 0.55;
    }

    if (rider.mode === 'standing' && rider.strap) {
      rider.strap.grip(handWorld);
      const dx = handWorld.x - figure.root.position.x;
      const dz = handWorld.z - figure.root.position.z;
      const scale = outfit.scale;
      const lx = (dx * Math.cos(rider.yaw) - dz * Math.sin(rider.yaw)) / scale;
      const lz = (dx * Math.sin(rider.yaw) + dz * Math.cos(rider.yaw)) / scale;
      // Whatever is carried keeps its hand; the other one takes the strap.
      const arm = outfit.umbrella ? 0 : outfit.bag === 'tote' ? 1 : lx >= 0 ? 0 : 1;
      // The wrist stops a hand's length short of the grip, along the line from the shoulder.
      const gy = handWorld.y / scale;
      const sx = lx - (arm === 0 ? hang - 0.05 : 0.05 - hang);
      const sy = gy - 1.31;
      const short = 1 - 0.065 / Math.hypot(sx, sy, lz);
      pose.hands[arm]!.set(lx - sx * (1 - short), gy - sy * (1 - short), lz * short);
      headRoll += (arm === 0 ? -1 : 1) * 0.07;
    }

    pose.phoneOut = phoneOut;

    // Ease posture changes; body sway is added on top, already spring-smoothed.
    const ease = 1 - Math.exp(-4 * dt);
    pose.headPitch += (headPitch - pose.headPitch) * ease;
    pose.headYaw += (headYaw - pose.headYaw) * ease;
    pose.headRoll += (headRoll - pose.headRoll) * ease;
    pose.spineTwist += (twist - pose.spineTwist) * ease;

    pose.spinePitch = spinePitch + hinge + leanZ;
    pose.spineRoll = -leanX;
    pose.breath = Math.sin(t * 1.55);
    pose.swingX = rider.swing.x.value;
    pose.swingZ = rider.swing.y.value;

    // Head inertia: it trails the torso, then catches up.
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
    // At stops the driver glances toward the door.
    pose.headYaw = damp(pose.headYaw, physics.state === 'STOPPED_DOOR_OPEN' ? -0.85 : physics.curve * 0.1, 0.06, 1);
    pose.breath = Math.sin(this.time * 1.4);
    this.driver.apply(pose);
  }
}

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

function standingSpot(strap: Strap): THREE.Vector3 {
  return new THREE.Vector3(strap.x * 0.55, 0, strap.z + 0.04);
}

function dampAngle(current: number, target: number, rate: number, dt: number): number {
  const delta = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return current + delta * (1 - Math.exp(-rate * dt));
}

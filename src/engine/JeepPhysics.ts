import { createRoutePose, type ActiveRoute, type RoutePose } from '../route/CebuRouteEngine';
import { Spring, clamp, damp, randRange } from './Spring';

export type RideState = 'CRUISING' | 'SLOWING_FOR_STOP' | 'STOPPED_DOOR_OPEN' | 'ACCELERATING';

export interface JeepTuning {
  /** km/h */
  cruiseSpeed: number;
  /** Multiplier for all suspension / body motion. */
  suspensionSway: number;
}

export interface JeepEvents {
  bump: (strength: number) => void;
  doorOpen: () => void;
  doorClose: () => void;
  lugar: () => void;
  stateChange: (state: RideState) => void;
  /** The jeep was moved to another part of the route. */
  warp: () => void;
}

const MAX_ACCEL = 1.25;
const MAX_BRAKE = 2.1;
const WHEELBASE = 3.4;
const DWELL_SECONDS = 7;
const MAX_DWELL_SECONDS = 16;
/** Cornering the passengers would call comfortable, m/s². */
const CORNER_ACCEL = 1.5;
const MAX_LATERAL = 2.4;
const MIN_CORNER_SPEED = 2.8;

/**
 * The ride itself. Cabin axes: +X is the kerb side (right), -Z is forward.
 * The cabin stays put in world space; the city and the riders react to these values.
 */
export class JeepPhysics {
  state: RideState = 'CRUISING';
  /** m/s */
  speed: number;
  /** m/s², positive while speeding up. */
  accelLong = 0;
  /** m/s², positive while turning right. */
  lateral = 0;
  /** Vertical impulse felt during the latest step (decays quickly). */
  bumpImpulse = 0;
  /** Steering input implied by the road, -1..1. */
  curve = 0;
  /** Metres travelled since boarding (drives road noise). */
  distance = 0;
  /** Position along the 42E loop, metres. */
  s = 0;
  /** World pose on the route at `s`. */
  readonly pose: RoutePose = createRoutePose();
  doorOpen = 0;
  lugarRequested = false;
  /** Set by the passenger system while someone is in the doorway. */
  holdDoor = false;

  private readonly heaveSpring = new Spring(1.7, 0.22);
  private readonly pitchSpring = new Spring(1.15, 0.38);
  private readonly rollSpring = new Spring(0.95, 0.34);
  private readonly doorSpring = new Spring(0.75, 0.82);
  private doorTarget = 0;

  private time = 0;
  private stateTime = 0;
  private nextStopIn = randRange(22, 38);
  private nextTrafficIn = randRange(9, 18);
  private trafficTime = 0;
  private trafficFactor = 1;
  private nextBumpIn = randRange(8, 16);
  private nextJoltIn = randRange(1, 3);
  private rearAxle: { delay: number; strength: number } | null = null;

  private readonly listeners: { [K in keyof JeepEvents]: JeepEvents[K][] } = {
    bump: [],
    doorOpen: [],
    doorClose: [],
    lugar: [],
    stateChange: [],
    warp: [],
  };

  private route: ActiveRoute;

  constructor(
    private readonly tuning: JeepTuning,
    route: ActiveRoute,
    startS = 0,
  ) {
    this.route = route;
    this.s = route.wrap(startS);
    route.pose(this.s, this.pose);
    this.speed = Math.min(tuning.cruiseSpeed / 3.6, this.cornerLimit());
  }

  /** Switches to a new Cebu route cleanly without physical jolts. */
  setRoute(route: ActiveRoute, startS: number): void {
    this.route = route;
    this.jumpTo(startS);
  }

  get speedKmh(): number {
    return this.speed * 3.6;
  }

  get heave(): number {
    return this.heaveSpring.value * this.tuning.suspensionSway;
  }

  get pitch(): number {
    return this.pitchSpring.value * this.tuning.suspensionSway;
  }

  get roll(): number {
    return this.rollSpring.value * this.tuning.suspensionSway;
  }

  /** Pseudo-force acting on anything loose in the cabin (cabin X and Z, m/s²). */
  get inertiaX(): number {
    return -this.lateral * this.tuning.suspensionSway;
  }

  get inertiaZ(): number {
    return this.accelLong * this.tuning.suspensionSway;
  }

  on<K extends keyof JeepEvents>(event: K, listener: JeepEvents[K]): void {
    this.listeners[event].push(listener);
  }

  /** "Lugar!" — ask the driver to pull over. */
  requestStop(): boolean {
    if (this.state === 'STOPPED_DOOR_OPEN' || this.lugarRequested) return false;
    this.lugarRequested = true;
    this.listeners.lugar.forEach((l) => l());
    if (this.state !== 'SLOWING_FOR_STOP') this.setState('SLOWING_FOR_STOP');
    return true;
  }

  /** Moves the jeep elsewhere on the loop without any physical jolt. */
  jumpTo(s: number): void {
    this.s = this.route.wrap(s);
    this.route.pose(this.s, this.pose);
    this.speed = Math.min(this.tuning.cruiseSpeed / 3.6, this.cornerLimit()) * 0.75;
    this.accelLong = 0;
    this.lateral = 0;
    this.bumpImpulse = 0;
    this.heaveSpring.reset();
    this.pitchSpring.reset();
    this.rollSpring.reset();
    this.doorSpring.reset();
    this.doorOpen = 0;
    this.doorTarget = 0;
    this.lugarRequested = false;
    this.rearAxle = null;
    this.nextStopIn = randRange(22, 38);
    this.setState('CRUISING');
    this.listeners.warp.forEach((l) => l());
  }

  step(dt: number, speedLimit = Infinity, canAdvance?: (s: number) => boolean): void {
    this.time += dt;
    this.stateTime += dt;
    this.bumpImpulse = damp(this.bumpImpulse, 0, 9, dt);

    this.updateTraffic(dt);
    this.updateDrive(dt, speedLimit, canAdvance);
    this.updateRoad(dt);

    this.doorOpen = clamp(this.doorSpring.step(dt, this.doorTarget), 0, 1);
  }

  private setState(state: RideState): void {
    this.state = state;
    this.stateTime = 0;
    this.listeners.stateChange.forEach((l) => l(state));
  }

  private updateTraffic(dt: number): void {
    if (this.trafficTime > 0) {
      this.trafficTime -= dt;
      if (this.trafficTime <= 0) this.trafficFactor = 1;
      return;
    }
    this.nextTrafficIn -= dt;
    if (this.nextTrafficIn <= 0) {
      this.trafficTime = randRange(3, 7);
      this.trafficFactor = randRange(0.35, 0.7);
      this.nextTrafficIn = randRange(14, 28);
    }
  }

  /** Fastest comfortable speed for the bend under and just ahead of the jeep. */
  private cornerLimit(): number {
    const ahead = 6 + this.speed * 2.6;
    const kappa = this.route.sharpestAhead(this.s, ahead);
    return kappa < 1e-4 ? Infinity : Math.max(MIN_CORNER_SPEED, Math.sqrt(CORNER_ACCEL / kappa));
  }

  private updateDrive(dt: number, speedLimit: number, canAdvance?: (s: number) => boolean): void {
    const cruise = this.tuning.cruiseSpeed / 3.6;
    const corner = this.cornerLimit();
    let wanted = 0;

    switch (this.state) {
      case 'CRUISING':
        wanted = (Math.min(cruise * this.trafficFactor, corner) - this.speed) * (corner < this.speed ? 1.1 : 0.6);
        this.nextStopIn -= dt;
        if (this.nextStopIn <= 0) this.setState('SLOWING_FOR_STOP');
        break;
      case 'SLOWING_FOR_STOP':
        // A firm, steady brake that eases off just before standstill.
        wanted = -clamp(this.speed * 0.55 + 0.25, 0, MAX_BRAKE);
        if (this.speed < 0.04) {
          this.speed = 0;
          // The nose rebounds when a heavy vehicle finally settles.
          this.pitchSpring.impulse(-0.03);
          this.setState('STOPPED_DOOR_OPEN');
          this.doorTarget = 1;
          this.listeners.doorOpen.forEach((l) => l());
        }
        break;
      case 'STOPPED_DOOR_OPEN': {
        wanted = 0;
        const done = this.stateTime > DWELL_SECONDS && !this.holdDoor;
        if (this.doorTarget === 1 && (done || this.stateTime > MAX_DWELL_SECONDS)) {
          this.doorTarget = 0;
          this.listeners.doorClose.forEach((l) => l());
        }
        if (this.doorTarget === 0 && this.doorOpen < 0.04) {
          this.lugarRequested = false;
          this.nextStopIn = randRange(22, 38);
          this.setState('ACCELERATING');
        }
        break;
      }
      case 'ACCELERATING':
        wanted = clamp((Math.min(cruise, corner) - this.speed) * 0.55 + 0.2, -MAX_BRAKE, MAX_ACCEL);
        // The countdown to the next stop starts as soon as the jeep pulls away.
        this.nextStopIn -= dt;
        if (this.speed > Math.min(cruise, corner) * 0.88) this.setState('CRUISING');
        break;
    }

    wanted = clamp(Math.min(wanted, (speedLimit - this.speed) / dt), -MAX_BRAKE, MAX_ACCEL);
    const previous = this.speed;
    this.speed = Math.max(0, this.speed + wanted * dt);
    if (canAdvance && !canAdvance(this.s + this.speed * dt)) this.speed = 0;
    // A last-resort positional veto must not inject a one-tick impulse into the cabin.
    this.accelLong = damp(this.accelLong, clamp((this.speed - previous) / dt, -MAX_BRAKE, MAX_ACCEL), 5, dt);
    this.distance += this.speed * dt;
    this.s = this.route.wrap(this.s + this.speed * dt);
    this.route.pose(this.s, this.pose);
  }

  private updateRoad(dt: number): void {
    const d = this.distance;
    const moving = clamp(this.speed / 7, 0, 1);

    this.curve = clamp(this.pose.kappa / 0.07, -1, 1);
    // Real cornering force, plus a little of the driver's wander in the lane.
    const wander = Math.sin(d * 0.045) * 0.05 * moving;
    const targetLateral = clamp(this.speed * this.speed * this.pose.kappa + wander, -MAX_LATERAL, MAX_LATERAL);
    this.lateral = damp(this.lateral, targetLateral, 2.8, dt);

    // Fine road texture plus engine tremble at idle.
    const surface =
      (Math.sin(d * 4.1) + Math.sin(d * 7.3 + 2.0) * 0.6 + Math.sin(d * 2.2 + 0.7) * 0.8) * 0.0016 * moving;
    const idle = Math.sin(this.time * 62) * 0.00022;

    this.heaveSpring.step(dt, surface + idle);
    // Gentle road-grade pitch feel while climbing and descending elevated bridge arches.
    const gradePitch = clamp(this.pose.slope * 0.42, -0.055, 0.055);
    this.pitchSpring.step(dt, this.accelLong * 0.0085 + gradePitch);
    this.rollSpring.step(dt, -this.lateral * 0.019 + surface * 0.6);

    if (moving < 0.15) return;

    // Small potholes and joints.
    this.nextJoltIn -= dt * moving;
    if (this.nextJoltIn <= 0) {
      this.nextJoltIn = randRange(1.2, 4.5);
      const strength = randRange(0.12, 0.35) * moving;
      this.heaveSpring.impulse(strength * 0.11);
      this.rollSpring.impulse(randRange(-1, 1) * strength * 0.08);
      this.emitBump(strength);
    }

    // Speed humps: front axle first, rear axle a wheelbase later.
    this.nextBumpIn -= dt * moving;
    if (this.nextBumpIn <= 0) {
      this.nextBumpIn = randRange(14, 30);
      const strength = randRange(0.7, 1) * clamp(moving + 0.3, 0, 1);
      this.heaveSpring.impulse(strength * 0.3);
      this.pitchSpring.impulse(strength * 0.11);
      this.emitBump(strength);
      this.rearAxle = { delay: WHEELBASE / Math.max(this.speed, 2), strength };
    }

    if (this.rearAxle) {
      this.rearAxle.delay -= dt;
      if (this.rearAxle.delay <= 0) {
        const { strength } = this.rearAxle;
        this.heaveSpring.impulse(strength * 0.34);
        this.pitchSpring.impulse(-strength * 0.13);
        this.rollSpring.impulse(randRange(-0.05, 0.05));
        this.emitBump(strength);
        this.rearAxle = null;
      }
    }
  }

  private emitBump(strength: number): void {
    this.bumpImpulse = Math.max(this.bumpImpulse, strength);
    this.listeners.bump.forEach((l) => l(strength));
  }
}

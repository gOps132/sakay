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
}

const MAX_ACCEL = 1.25;
const MAX_BRAKE = 2.1;
const WHEELBASE = 3.4;
const DWELL_SECONDS = 7;
const MAX_DWELL_SECONDS = 16;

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
  /** Gentle signed road curvature, roughly -1..1. */
  curve = 0;
  /** Metres travelled. */
  distance = 0;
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
  };

  constructor(private readonly tuning: JeepTuning) {
    this.speed = tuning.cruiseSpeed / 3.6;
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

  step(dt: number): void {
    this.time += dt;
    this.stateTime += dt;
    this.bumpImpulse = damp(this.bumpImpulse, 0, 9, dt);

    this.updateTraffic(dt);
    this.updateDrive(dt);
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

  private updateDrive(dt: number): void {
    const cruise = this.tuning.cruiseSpeed / 3.6;
    let wanted = 0;

    switch (this.state) {
      case 'CRUISING':
        wanted = (cruise * this.trafficFactor - this.speed) * 0.6;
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
        wanted = clamp((cruise - this.speed) * 0.55 + 0.2, -MAX_BRAKE, MAX_ACCEL);
        // The countdown to the next stop starts as soon as the jeep pulls away.
        this.nextStopIn -= dt;
        if (this.speed > cruise * 0.88) this.setState('CRUISING');
        break;
    }

    wanted = clamp(wanted, -MAX_BRAKE, MAX_ACCEL);
    const previous = this.speed;
    this.speed = Math.max(0, this.speed + wanted * dt);
    this.accelLong = damp(this.accelLong, (this.speed - previous) / dt, 5, dt);
    this.distance += this.speed * dt;
  }

  private updateRoad(dt: number): void {
    const d = this.distance;
    const moving = clamp(this.speed / 7, 0, 1);

    this.curve = Math.sin(d * 0.021) * 0.6 + Math.sin(d * 0.0087 + 1.7) * 0.4;
    const targetLateral = this.curve * this.speed * this.speed * 0.011;
    this.lateral = damp(this.lateral, targetLateral, 1.5, dt);

    // Fine road texture plus engine tremble at idle.
    const surface =
      (Math.sin(d * 4.1) + Math.sin(d * 7.3 + 2.0) * 0.6 + Math.sin(d * 2.2 + 0.7) * 0.8) * 0.0016 * moving;
    const idle = Math.sin(this.time * 62) * 0.00022;

    this.heaveSpring.step(dt, surface + idle);
    this.pitchSpring.step(dt, this.accelLong * 0.0085);
    this.rollSpring.step(dt, -this.lateral * 0.016 + surface * 0.6);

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

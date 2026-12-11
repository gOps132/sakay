/**
 * Damped spring-dampers, integrated with semi-implicit Euler.
 * Parameterised by natural frequency (Hz) and damping ratio, which is easier to
 * art-direct than raw stiffness/damping: ratio 1 is critical, below 1 overshoots.
 */
export class Spring {
  value: number;
  velocity = 0;
  target: number;
  private stiffness = 0;
  private damping = 0;

  constructor(frequency: number, dampingRatio: number, initial = 0) {
    this.value = initial;
    this.target = initial;
    this.tune(frequency, dampingRatio);
  }

  tune(frequency: number, dampingRatio: number): void {
    const omega = Math.PI * 2 * frequency;
    this.stiffness = omega * omega;
    this.damping = 2 * dampingRatio * omega;
  }

  step(dt: number, target: number = this.target): number {
    this.target = target;
    const accel = (target - this.value) * this.stiffness - this.velocity * this.damping;
    this.velocity += accel * dt;
    this.value += this.velocity * dt;
    return this.value;
  }

  /** Instantaneous velocity kick (bumps, door slams). */
  impulse(amount: number): void {
    this.velocity += amount;
  }

  reset(value = 0): void {
    this.value = value;
    this.target = value;
    this.velocity = 0;
  }
}

export class Spring2 {
  readonly x: Spring;
  readonly y: Spring;

  constructor(frequency: number, dampingRatio: number) {
    this.x = new Spring(frequency, dampingRatio);
    this.y = new Spring(frequency, dampingRatio);
  }

  step(dt: number, targetX: number, targetY: number): void {
    this.x.step(dt, targetX);
    this.y.step(dt, targetY);
  }

  impulse(x: number, y: number): void {
    this.x.impulse(x);
    this.y.impulse(y);
  }
}

export class Spring3 {
  readonly x: Spring;
  readonly y: Spring;
  readonly z: Spring;

  constructor(frequency: number, dampingRatio: number) {
    this.x = new Spring(frequency, dampingRatio);
    this.y = new Spring(frequency, dampingRatio);
    this.z = new Spring(frequency, dampingRatio);
  }

  step(dt: number, targetX: number, targetY: number, targetZ: number): void {
    this.x.step(dt, targetX);
    this.y.step(dt, targetY);
    this.z.step(dt, targetZ);
  }

  impulse(x: number, y: number, z: number): void {
    this.x.impulse(x);
    this.y.impulse(y);
    this.z.impulse(z);
  }
}

/** Frame-rate independent exponential approach. */
export function damp(current: number, target: number, rate: number, dt: number): number {
  return target + (current - target) * Math.exp(-rate * dt);
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

export function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]!;
}

import type { RoutePose } from '../route/CebuRouteEngine';
import { CABIN } from './layout';

// Half-width and half-length, including wheels and lamps.
export const SIZE = {
  car: [0.86, 1.98], taxi: [0.86, 1.98], motorbike: [0.3, 0.99],
  truck: [1.1, 3], jeepney: [1.1, 3], oldjeepney: [1.02, 2.8],
} as const;
export type VehicleKind = keyof typeof SIZE;

/** Reusable horizontal oriented box in route world coordinates. */
export class TrafficFootprint {
  x = 0;
  z = 0;
  y = 0;
  c = 1;
  s = 0;
  w = 0;
  l = 0;

  set(p: RoutePose, kind?: VehicleKind, lean = 0): this {
    this.c = Math.cos(p.heading);
    this.s = Math.sin(p.heading);
    const shift = kind ? 0 : (-CABIN.nose - CABIN.rear) / 2;
    this.x = p.x + this.s * shift;
    this.z = p.z - this.c * shift;
    this.y = p.y;
    this.w = (kind ? SIZE[kind][0] : CABIN.halfWidth) + 0.08 + 1.8 * Math.abs(Math.sin(lean));
    this.l = (kind ? SIZE[kind][1] : (CABIN.rear - CABIN.nose) / 2) + 0.2 + 3.1 * Math.abs(Math.sin(p.slope));
    return this;
  }

  intersects(b: TrafficFootprint): boolean {
    const dx = b.x - this.x;
    const dz = b.z - this.z;
    if (Math.abs(dx) > 15 || Math.abs(dz) > 15 || Math.abs(this.y - b.y) > 3.5) return false;
    const cos = Math.abs(this.c * b.c + this.s * b.s);
    const sin = Math.abs(this.s * b.c - this.c * b.s);
    return Math.abs(dx * this.c + dz * this.s) < this.w + b.w * cos + b.l * sin &&
      Math.abs(dx * this.s - dz * this.c) < this.l + b.l * cos + b.w * sin &&
      Math.abs(dx * b.c + dz * b.s) < b.w + this.w * cos + this.l * sin &&
      Math.abs(dx * b.s - dz * b.c) < b.l + this.l * cos + this.w * sin;
  }
}

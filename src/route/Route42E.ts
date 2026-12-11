/**
 * The baked 42E loop. World space is flat-earth metres anchored at Cebu IT Park
 * (x east, z south). Headings are compass bearings in radians: 0 north, π/2 east.
 * Distances along the loop are `s`, measured on the jeep's own lane.
 */

export type District =
  | 'itpark'
  | 'uptown'
  | 'capitol'
  | 'banawa'
  | 'labangon'
  | 'south_highway'
  | 'tabunok'
  | 'talisay';

export type Direction = 'talisay' | 'itpark';

export interface Landmark {
  id: string;
  name: string;
  short: string;
  district: District;
  dir: Direction;
  s: number;
}

export interface Feature {
  type: 'jysquare' | 'upcebu' | 'capitol' | 'tcc';
  x: number;
  z: number;
  rot: number;
  w: number;
  d: number;
}

export interface RouteData {
  meta: {
    attribution: string;
    length: number;
    step: number;
    laneOffset: number;
    turnaround: number;
  };
  path: number[];
  landmarks: Landmark[];
  streets: { s: number; name: string }[];
  features: Feature[];
  flyover: [number, number][];
  /** Flat tuples of [x, z, w, d, rot, h, kind]. */
  buildings: number[];
}

export interface RoutePose {
  x: number;
  z: number;
  heading: number;
  /** 1/m, positive while turning right. */
  kappa: number;
}

export interface BuildingPrism {
  x: number;
  z: number;
  w: number;
  d: number;
  rot: number;
  h: number;
  /** 0 concrete shopfront, 1 warm mid-rise, 2 glass tower */
  kind: number;
}

const GRID = 48;

export const createRoutePose = (): RoutePose => ({ x: 0, z: 0, heading: 0, kappa: 0 });

export class Route42E {
  readonly length: number;
  readonly step: number;
  readonly count: number;
  /** Offset of the road centreline from the jeep lane (negative = left). */
  readonly centre: number;
  readonly turnaround: number;
  readonly buildings: BuildingPrism[] = [];

  private readonly xs: Float64Array;
  private readonly zs: Float64Array;
  private readonly headings: Float64Array;
  private readonly curvature: Float32Array;
  private readonly roadGrid = new Map<string, number[]>();

  constructor(readonly data: RouteData) {
    this.length = data.meta.length;
    this.centre = -data.meta.laneOffset;
    this.turnaround = data.meta.turnaround;
    const n = data.path.length / 2;
    this.count = n;
    this.step = this.length / n;
    this.xs = new Float64Array(n);
    this.zs = new Float64Array(n);
    this.headings = new Float64Array(n);
    this.curvature = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      this.xs[i] = data.path[i * 2]!;
      this.zs[i] = data.path[i * 2 + 1]!;
    }
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      const b = (i + 1) % n;
      this.headings[i] = Math.atan2(this.xs[b]! - this.xs[a]!, -(this.zs[b]! - this.zs[a]!));
    }
    // Curvature from heading change, averaged to hide the 0.1 m quantisation.
    const raw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      raw[i] = wrapAngle(this.headings[(i + 1) % n]! - this.headings[(i - 1 + n) % n]!) / (2 * this.step);
    }
    for (let i = 0; i < n; i++) {
      this.curvature[i] =
        (raw[(i - 2 + n) % n]! + 2 * raw[(i - 1 + n) % n]! + 3 * raw[i]! + 2 * raw[(i + 1) % n]! + raw[(i + 2) % n]!) / 9;
    }

    const scratch = createRoutePose();
    for (let s = 0; s < this.length; s += this.step / 2) {
      this.offset(s, this.centre, scratch);
      const key = cellKey(scratch.x, scratch.z);
      let cell = this.roadGrid.get(key);
      if (!cell) this.roadGrid.set(key, (cell = []));
      cell.push(scratch.x, scratch.z);
    }

    const b = data.buildings;
    for (let i = 0; i < b.length; i += 7) {
      this.buildings.push({ x: b[i]!, z: b[i + 1]!, w: b[i + 2]!, d: b[i + 3]!, rot: b[i + 4]!, h: b[i + 5]!, kind: b[i + 6]! });
    }
  }

  static async load(url: string): Promise<Route42E> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Route data failed to load (${response.status})`);
    return new Route42E((await response.json()) as RouteData);
  }

  get landmarks(): Landmark[] {
    return this.data.landmarks;
  }

  wrap(s: number): number {
    const m = s % this.length;
    return m < 0 ? m + this.length : m;
  }

  /** Signed shortest distance travelled from `from` to `to` around the loop. */
  delta(from: number, to: number): number {
    const d = this.wrap(to - from);
    return d > this.length / 2 ? d - this.length : d;
  }

  pose(s: number, out: RoutePose): RoutePose {
    const u = this.wrap(s) / this.step;
    const i = Math.floor(u) % this.count;
    const j = (i + 1) % this.count;
    const t = u - Math.floor(u);
    out.x = this.xs[i]! + (this.xs[j]! - this.xs[i]!) * t;
    out.z = this.zs[i]! + (this.zs[j]! - this.zs[i]!) * t;
    out.heading = this.headings[i]! + wrapAngle(this.headings[j]! - this.headings[i]!) * t;
    out.kappa = this.curvature[i]! + (this.curvature[j]! - this.curvature[i]!) * t;
    return out;
  }

  /**
   * Pose displaced sideways (positive = right). On the inside of a tight bend the
   * offset is limited so ribbons and walkers never fold back over themselves.
   */
  offset(s: number, lateral: number, out: RoutePose): RoutePose {
    this.pose(s, out);
    let l = lateral;
    if (l * out.kappa > 0) {
      const limit = 0.85 / Math.abs(out.kappa);
      l = Math.sign(l) * Math.min(Math.abs(l), limit);
    }
    out.x += Math.cos(out.heading) * l;
    out.z += Math.sin(out.heading) * l;
    return out;
  }

  kappaAt(s: number): number {
    return this.curvature[Math.round(this.wrap(s) / this.step) % this.count]!;
  }

  /** Sharpest curvature magnitude over the next `ahead` metres. */
  sharpestAhead(s: number, ahead: number): number {
    let max = 0;
    for (let d = 0; d <= ahead; d += this.step) max = Math.max(max, Math.abs(this.kappaAt(s + d)));
    return max;
  }

  /** True when no road centreline (any part of the loop) lies within `radius`. */
  isClearOfRoad(x: number, z: number, radius: number): boolean {
    const r2 = radius * radius;
    for (let cx = Math.floor((x - radius) / GRID); cx <= Math.floor((x + radius) / GRID); cx++) {
      for (let cz = Math.floor((z - radius) / GRID); cz <= Math.floor((z + radius) / GRID); cz++) {
        const cell = this.roadGrid.get(`${cx},${cz}`);
        if (!cell) continue;
        for (let i = 0; i < cell.length; i += 2) {
          const dx = cell[i]! - x;
          const dz = cell[i + 1]! - z;
          if (dx * dx + dz * dz < r2) return false;
        }
      }
    }
    return true;
  }

  /** The landmark last passed and the one coming up. */
  between(s: number): { from: Landmark; to: Landmark } {
    const marks = this.landmarks;
    let index = marks.length - 1;
    for (let i = 0; i < marks.length; i++) {
      if (marks[i]!.s <= this.wrap(s) + 12) index = i;
    }
    return { from: marks[index]!, to: marks[(index + 1) % marks.length]! };
  }

  districtAt(s: number): District {
    return this.between(s).from.district;
  }

  directionAt(s: number): Direction {
    return this.wrap(s) < this.turnaround ? 'talisay' : 'itpark';
  }
}

export function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function cellKey(x: number, z: number): string {
  return `${Math.floor(x / GRID)},${Math.floor(z / GRID)}`;
}

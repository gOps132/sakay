import { CorridorFetcher, unpackBuildings } from './CorridorFetcher';

/**
 * Dynamic 53-route Metro Cebu jeepney engine.
 * World space is flat-earth metres anchored at Metro Cebu (x east, z south).
 * Headings are compass bearings in radians: 0 north, π/2 east.
 */

export interface GeoAnchor {
  lat: number;
  lng: number;
}

export interface HorizonIsland {
  name: string;
  az: number;
  width: number;
  height: number;
  distKm: number;
}

export interface CebuCoastData {
  meta: {
    attribution: string;
    anchor: GeoAnchor;
    bounds: { minLat: number; maxLat: number; minLng: number; maxLng: number };
  };
  /** Closed landmass polygons in [lat, lng]. */
  land: [number, number][][];
  horizonIslands: HorizonIsland[];
}

export interface CebuRouteStopSeed {
  name: string;
  lat: number;
  lng: number;
  dir: 0 | 1;
}

export interface CebuRouteEntry {
  code: string;
  name: string;
  type: 'traditional' | 'modern';
  coastal: boolean;
  seaStart: number;
  stops: CebuRouteStopSeed[];
  outbound: [number, number][];
  inbound: [number, number][];
}

export interface CebuRouteCatalog {
  meta: {
    attribution: string;
    revision: string;
    anchor: GeoAnchor;
    count: number;
  };
  routes: CebuRouteEntry[];
}

export interface RouteStop {
  id: string;
  name: string;
  short: string;
  dir: 0 | 1;
  s: number;
}

export interface StarterCorridor {
  code: string;
  name: string;
  length: number;
  step: number;
  laneOffset: number;
  turnaround: number;
  seaStart: number;
  path: number[];
  stops: RouteStop[];
  /** Flat tuples [x, z, w, d, rot, h, kind]. */
  buildings: number[];
}

export interface StarterCorridorsData {
  meta: {
    attribution: string;
    anchor: GeoAnchor;
    defaultRoute: string;
  };
  corridors: Record<string, StarterCorridor>;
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
  /** 0 house/shopfront, 1 mid-rise, 2 tall glass/urban */
  kind: number;
}

const RAD = Math.PI / 180;
const EARTH = 6371008.8;
const GRID = 48;
const SAMPLE = 4;
const LANE = 2.6;
const TURN_RADIUS = 9;

export const DEFAULT_ROUTE_CODE = '01Kx';

export const createRoutePose = (): RoutePose => ({ x: 0, z: 0, heading: 0, kappa: 0 });

export function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function cellKey(x: number, z: number): string {
  return `${Math.floor(x / GRID)},${Math.floor(z / GRID)}`;
}

// --- Coastline & land/sea spatial index -------------------------------------

interface PolyBox {
  pts: [number, number][];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Metro Cebu & Mactan coastline landmass model for exact land vs open sea queries. */
export class CebuCoast {
  readonly anchor: GeoAnchor;
  readonly landPolygons: [number, number][][] = [];
  readonly horizonIslands: readonly HorizonIsland[];
  private readonly cosAnchor: number;
  private readonly boxes: PolyBox[] = [];

  constructor(readonly data: CebuCoastData) {
    this.anchor = data.meta.anchor;
    this.cosAnchor = Math.cos(this.anchor.lat * RAD);
    this.horizonIslands = data.horizonIslands;

    for (const poly of data.land) {
      const pts: [number, number][] = [];
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [lat, lng] of poly) {
        const p = this.project(lat, lng);
        pts.push(p);
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      this.landPolygons.push(pts);
      this.boxes.push({ pts, minX, maxX, minZ, maxZ });
    }
  }

  project(lat: number, lng: number): [number, number] {
    return [
      (lng - this.anchor.lng) * RAD * this.cosAnchor * EARTH,
      -(lat - this.anchor.lat) * RAD * EARTH,
    ];
  }

  unproject(x: number, z: number): [number, number] {
    return [
      this.anchor.lat - z / EARTH / RAD,
      this.anchor.lng + x / (EARTH * this.cosAnchor) / RAD,
    ];
  }

  /** True when (x, z) lies on Mainland Cebu, Mactan Island, Olango or a coastal islet. */
  isLand(x: number, z: number): boolean {
    for (let k = 0; k < this.boxes.length; k++) {
      const b = this.boxes[k]!;
      if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
      if (pointInPoly(x, z, b.pts)) return true;
    }
    return false;
  }

  isOverWater(x: number, z: number): boolean {
    return !this.isLand(x, z);
  }

  /** Distance in metres along unit direction (dirX, dirZ) until hitting open sea, or Infinity. */
  seaDistanceAlong(x: number, z: number, dirX: number, dirZ: number, maxDist = 260): number {
    if (!this.isLand(x, z)) return 0;
    for (let d = 12; d <= maxDist; d += 14) {
      if (!this.isLand(x + dirX * d, z + dirZ * d)) return d;
    }
    return Infinity;
  }
}

function pointInPoly(x: number, z: number, poly: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i]!;
    const pj = poly[j]!;
    if ((pi[1] > z) !== (pj[1] > z) && x < ((pj[0] - pi[0]) * (z - pi[1])) / (pj[1] - pi[1]) + pi[0]) {
      inside = !inside;
    }
  }
  return inside;
}

// --- Active drivable route loop ---------------------------------------------

export interface ActiveRouteConfig {
  code: string;
  name: string;
  type: 'traditional' | 'modern';
  coastal: boolean;
  attribution: string;
  length: number;
  laneOffset: number;
  turnaround: number;
  seaStart: number;
  path: number[];
  stops: RouteStop[];
  buildings: BuildingPrism[];
  prebaked: boolean;
}

/** A drivable closed Cebu jeepney loop with pose/curvature queries and streaming buildings. */
export class ActiveRoute {
  readonly code: string;
  readonly name: string;
  readonly type: 'traditional' | 'modern';
  readonly coastal: boolean;
  readonly attribution: string;
  readonly length: number;
  readonly step: number;
  readonly count: number;
  /** Offset of the road centreline from the jeep lane (negative = left). */
  readonly centre: number;
  readonly turnaround: number;
  readonly seaStart: number;
  readonly stops: RouteStop[];
  readonly path: number[];
  readonly buildings: BuildingPrism[];
  readonly prebaked: boolean;
  buildingVersion = 0;

  private readonly xs: Float64Array;
  private readonly zs: Float64Array;
  private readonly headings: Float64Array;
  private readonly curvature: Float32Array;
  private readonly roadGrid = new Map<string, number[]>();
  private readonly buildingKeys = new Set<string>();

  constructor(config: ActiveRouteConfig) {
    this.code = config.code;
    this.name = config.name;
    this.type = config.type;
    this.coastal = config.coastal;
    this.attribution = config.attribution;
    this.length = config.length;
    this.centre = -config.laneOffset;
    this.turnaround = config.turnaround;
    this.seaStart = config.seaStart;
    this.stops = config.stops.length > 0
      ? config.stops
      : [{ id: `${config.code}-0`, name: config.name, short: config.code, dir: 0, s: 0 }];
    this.path = config.path;
    this.buildings = [...config.buildings];
    this.prebaked = config.prebaked;

    for (const b of this.buildings) {
      this.buildingKeys.add(`${Math.round(b.x)},${Math.round(b.z)}`);
    }

    const n = config.path.length / 2;
    this.count = n;
    this.step = this.length / n;
    this.xs = new Float64Array(n);
    this.zs = new Float64Array(n);
    this.headings = new Float64Array(n);
    this.curvature = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      this.xs[i] = config.path[i * 2]!;
      this.zs[i] = config.path[i * 2 + 1]!;
    }
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      const b = (i + 1) % n;
      this.headings[i] = Math.atan2(this.xs[b]! - this.xs[a]!, -(this.zs[b]! - this.zs[a]!));
    }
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
  }

  /** Appends streamed OSM buildings (deduped & road-cleared) and bumps `buildingVersion`. */
  addBuildings(incoming: readonly BuildingPrism[]): number {
    let added = 0;
    for (const b of incoming) {
      const key = `${Math.round(b.x)},${Math.round(b.z)}`;
      if (this.buildingKeys.has(key)) continue;
      if (!this.isClearOfRoad(b.x, b.z, 7.4 + Math.min(b.w, b.d) * 0.42)) continue;
      this.buildingKeys.add(key);
      this.buildings.push(b);
      added++;
    }
    if (added > 0) this.buildingVersion++;
    return added;
  }

  wrap(s: number): number {
    const m = s % this.length;
    return m < 0 ? m + this.length : m;
  }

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

  sharpestAhead(s: number, ahead: number): number {
    let max = 0;
    for (let d = 0; d <= ahead; d += this.step) max = Math.max(max, Math.abs(this.kappaAt(s + d)));
    return max;
  }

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

  between(s: number): { from: RouteStop; to: RouteStop } {
    const marks = this.stops;
    let index = marks.length - 1;
    const wrapped = this.wrap(s);
    for (let i = 0; i < marks.length; i++) {
      if (marks[i]!.s <= wrapped + 12) index = i;
    }
    return { from: marks[index]!, to: marks[(index + 1) % marks.length]! };
  }

  /** Nearest arc position `s` along the loop to world `(x, z)` (for clicking the map). */
  nearestS(x: number, z: number): { s: number; distance: number } {
    let bestI = 0;
    let bestD2 = Infinity;
    for (let i = 0; i < this.count; i++) {
      const dx = this.xs[i]! - x;
      const dz = this.zs[i]! - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestI = i;
      }
    }
    return { s: bestI * this.step, distance: Math.sqrt(bestD2) };
  }
}

// --- Dynamic 53-route engine ------------------------------------------------

export class CebuRouteEngine {
  readonly coast: CebuCoast;
  readonly catalog: CebuRouteCatalog;
  readonly routes: readonly CebuRouteEntry[];
  readonly fetcher: CorridorFetcher;
  private readonly starter: StarterCorridorsData;
  private readonly cache = new Map<string, ActiveRoute>();
  private refineAbort: AbortController | null = null;
  private currentRoute: ActiveRoute;
  private onBuildingsUpdate?: () => void;

  private constructor(
    coast: CebuCoast,
    catalog: CebuRouteCatalog,
    starter: StarterCorridorsData,
    initialCode: string,
  ) {
    this.coast = coast;
    this.catalog = catalog;
    this.routes = catalog.routes;
    this.starter = starter;
    this.fetcher = new CorridorFetcher(coast);
    this.currentRoute = this.resolveRoute(initialCode);
  }

  static async load(baseUrl: string, initialCode = DEFAULT_ROUTE_CODE): Promise<CebuRouteEngine> {
    const fetchJson = async <T>(path: string): Promise<T> => {
      const res = await fetch(`${baseUrl}${path}`);
      if (!res.ok) throw new Error(`Failed to load ${path} (${res.status})`);
      return (await res.json()) as T;
    };
    const [catalog, coastData, starter] = await Promise.all([
      fetchJson<CebuRouteCatalog>('data/cebu-routes.json'),
      fetchJson<CebuCoastData>('data/cebu-coast.json'),
      fetchJson<StarterCorridorsData>('data/cebu-starter-01kx.json'),
    ]);
    return new CebuRouteEngine(new CebuCoast(coastData), catalog, starter, initialCode);
  }

  get current(): ActiveRoute {
    return this.currentRoute;
  }

  setBuildingsListener(fn: () => void): void {
    this.onBuildingsUpdate = fn;
  }

  findEntry(code: string): CebuRouteEntry | undefined {
    const clean = code.trim().toLowerCase();
    return this.routes.find((r) => r.code.toLowerCase() === clean);
  }

  /**
   * Switches immediately to any of the 53 Cebu routes (zero wait).
   * Returns the new ActiveRoute and recommended starting arc position `startS`.
   */
  selectRoute(code: string, startFraction?: number): { route: ActiveRoute; startS: number } {
    this.refineAbort?.abort();
    this.refineAbort = null;
    this.fetcher.cancel();

    const route = this.resolveRoute(code);
    this.currentRoute = route;
    const frac = startFraction !== undefined && Number.isFinite(startFraction)
      ? Math.max(0, Math.min(0.9999, startFraction))
      : route.seaStart;
    const startS = route.wrap(frac * route.length);

    if (!route.prebaked) {
      const entry = this.findEntry(route.code);
      if (entry) this.scheduleBackgroundEnrichment(route, entry);
    }
    return { route, startS };
  }

  /** Called as the jeep moves; streams nearby real OSM building tiles for non-prebaked routes. */
  pollCorridorAhead(x: number, z: number): void {
    const route = this.currentRoute;
    if (route.prebaked) return;
    this.fetcher.requestTileAround(x, z, (prisms) => {
      if (this.currentRoute !== route) return;
      if (route.addBuildings(prisms) > 0) this.onBuildingsUpdate?.();
    });
  }

  dispose(): void {
    this.refineAbort?.abort();
    this.fetcher.dispose();
    this.cache.clear();
  }

  private resolveRoute(code: string): ActiveRoute {
    const entry = this.findEntry(code) ?? this.findEntry(DEFAULT_ROUTE_CODE) ?? this.routes[0]!;
    const cached = this.cache.get(entry.code);
    if (cached) return cached;

    const pre = this.starter.corridors[entry.code];
    if (pre) {
      const built = new ActiveRoute({
        code: entry.code,
        name: entry.name,
        type: entry.type,
        coastal: entry.coastal,
        attribution: this.catalog.meta.attribution,
        length: pre.length,
        laneOffset: pre.laneOffset,
        turnaround: pre.turnaround,
        seaStart: pre.seaStart,
        path: pre.path,
        stops: pre.stops,
        buildings: unpackBuildings(pre.buildings),
        prebaked: true,
      });
      this.cache.set(entry.code, built);
      return built;
    }

    const built = buildInstantLoop(entry, this.coast, this.catalog.meta.attribution);
    this.cache.set(entry.code, built);
    return built;
  }

  private scheduleBackgroundEnrichment(route: ActiveRoute, entry: CebuRouteEntry): void {
    const controller = new AbortController();
    this.refineAbort = controller;
    void this.fetcher.refinePath(entry, controller.signal).then((refined) => {
      if (!refined || controller.signal.aborted) return;
      // Cache the OSRM-refined geometry for next selection without jolting the active ride.
      const upgraded = buildInstantLoop(
        { ...entry, outbound: refined.outbound, inbound: refined.inbound },
        this.coast,
        this.catalog.meta.attribution,
      );
      upgraded.addBuildings(route.buildings);
      this.cache.set(entry.code, upgraded);
    });
  }
}

// --- Instant client-side loop smoothing for all 53 routes -------------------

type Pt = [number, number];
const add = (a: Pt, b: Pt, k = 1): Pt => [a[0] + b[0] * k, a[1] + b[1] * k];
const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
const dist = (a: Pt, b: Pt): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
const unit = (v: Pt): Pt => {
  const l = Math.hypot(v[0], v[1]) || 1;
  return [v[0] / l, v[1] / l];
};
const rightOf = (f: Pt): Pt => [-f[1], f[0]];
const lengthOf = (line: Pt[]): number => {
  let sum = 0;
  for (let i = 1; i < line.length; i++) sum += dist(line[i]!, line[i - 1]!);
  return sum;
};

function resample(line: Pt[], spacing: number, closed = false): Pt[] {
  if (line.length < 2) return line;
  const src = closed ? [...line, line[0]!] : line;
  const total = lengthOf(src);
  if (total < 1) return line;
  const count = Math.max(4, Math.round(total / spacing));
  const step = total / count;
  const out: Pt[] = [];
  let i = 0;
  let walked = 0;
  const limit = closed ? count : count + 1;
  for (let k = 0; k < limit; k++) {
    const target = k * step;
    while (i < src.length - 2 && walked + dist(src[i]!, src[i + 1]!) < target) {
      walked += dist(src[i]!, src[i + 1]!);
      i++;
    }
    const seg = dist(src[i]!, src[i + 1]!) || 1;
    out.push(add(src[i]!, sub(src[i + 1]!, src[i]!), Math.min(1, (target - walked) / seg)));
  }
  return out;
}

function gaussian(line: Pt[], sigma: number, closed = false): Pt[] {
  const radius = Math.ceil(sigma * 3);
  const n = line.length;
  return line.map((_, i) => {
    const r = closed ? radius : Math.min(radius, i, n - 1 - i);
    let x = 0;
    let z = 0;
    let wSum = 0;
    for (let k = -r; k <= r; k++) {
      const p = line[(i + k + n) % n]!;
      const w = Math.exp(-(k * k) / (2 * sigma * sigma));
      x += p[0] * w;
      z += p[1] * w;
      wSum += w;
    }
    return [x / wSum, z / wSum];
  });
}

function tangentAt(line: Pt[], i: number, span = 3): Pt {
  return unit(sub(line[Math.min(line.length - 1, i + span)]!, line[Math.max(0, i - span)]!));
}

function offsetRight(line: Pt[], amount: number): Pt[] {
  return line.map((p, i) => add(p, rightOf(tangentAt(line, i, 1)), amount));
}

function turningBulb(from: Pt, forward: Pt, to: Pt): Pt[] {
  const right = rightOf(forward);
  const width = (from[0] - to[0]) * right[0] + (from[1] - to[1]) * right[1];
  const swing = Math.acos(Math.min(1, Math.max(-1, (width / (2 * TURN_RADIUS) + 1) / 2)));
  const arcs: [number, number][] = [
    [swing, 1],
    [Math.PI + 2 * swing, -1],
    [swing, 1],
  ];
  const points: Pt[] = [];
  let heading = Math.atan2(forward[1], forward[0]);
  let p = from;
  for (const [angle, sense] of arcs) {
    const steps = Math.max(2, Math.ceil((angle * TURN_RADIUS) / 2));
    for (let i = 0; i < steps; i++) {
      const turn = (angle / steps) * sense;
      const chord = (angle / steps) * TURN_RADIUS;
      p = add(p, [Math.cos(heading + turn / 2), Math.sin(heading + turn / 2)], chord);
      heading += turn;
      points.push(p);
    }
  }
  const last = points[points.length - 1] ?? from;
  const error = sub(to, last);
  return points.slice(0, -1).map((q, i) => add(q, error, (i + 1) / points.length));
}

function buildInstantLoop(entry: CebuRouteEntry, coast: CebuCoast, attribution: string): ActiveRoute {
  const projOut = entry.outbound.map(([lat, lng]) => coast.project(lat, lng));
  const projIn = entry.inbound.map(([lat, lng]) => coast.project(lat, lng));
  const outSmooth = gaussian(resample(projOut, 3), 4.0);
  const inSmooth = gaussian(resample(projIn, 3), 4.0);

  let out = offsetRight(outSmooth, LANE);
  let back = offsetRight(inSmooth, LANE);
  const trim = Math.min(5, Math.floor(Math.min(out.length, back.length) / 6));
  out = out.slice(0, out.length - trim);
  back = back.slice(trim);

  const turn = turningBulb(out[out.length - 1]!, tangentAt(out, out.length - 1), back[0]!);
  const close = turningBulb(back[back.length - 1]!, tangentAt(back, back.length - 1), out[0]!);
  const joined = [...out, ...turn, ...back, ...close];
  const apex = turn[Math.floor(turn.length / 2)] ?? out[out.length - 1]!;
  const pathPts = resample(gaussian(resample(joined, 3, true), 2, true), SAMPLE, true);

  let turnIndex = 0;
  let bestApex = Infinity;
  for (let i = 0; i < pathPts.length; i++) {
    const d = dist(pathPts[i]!, apex);
    if (d < bestApex) {
      bestApex = d;
      turnIndex = i;
    }
  }

  const length = lengthOf([...pathPts, pathPts[0]!]);
  const step = length / pathPts.length;

  const stops: RouteStop[] = [];
  for (const s of entry.stops) {
    const target = coast.project(s.lat, s.lng);
    const from = s.dir === 0 ? 0 : turnIndex;
    const to = s.dir === 0 ? turnIndex + 1 : pathPts.length;
    let best = from;
    let bestD = Infinity;
    for (let i = from; i < to; i++) {
      const d = dist(pathPts[i]!, target);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    stops.push({
      id: `${entry.code}-${stops.length}`,
      name: s.name,
      short: s.name.replace(/\s*\(.*?\)/g, '').slice(0, 28),
      dir: s.dir,
      s: +(best * step).toFixed(1),
    });
  }
  stops.sort((a, b) => a.s - b.s);

  return new ActiveRoute({
    code: entry.code,
    name: entry.name,
    type: entry.type,
    coastal: entry.coastal,
    attribution,
    length,
    laneOffset: LANE,
    turnaround: turnIndex * step,
    seaStart: entry.seaStart,
    path: pathPts.flatMap((p) => [+p[0].toFixed(1), +p[1].toFixed(1)]),
    stops,
    buildings: [],
    prebaked: false,
  });
}

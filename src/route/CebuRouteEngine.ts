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

export type BridgeKind = 'channel' | 'river' | 'flyover';

export interface BridgeSpan {
  startS: number;
  endS: number;
  kind: BridgeKind;
  peakHeight: number;
}

/** Compact OSM bridge segment in flat-earth metres: [ax, az, bx, bz, isFlyover]. */
export type CoastBridgeSegment = [number, number, number, number, number];

export interface CebuCoastData {
  meta: {
    attribution: string;
    anchor: GeoAnchor;
    bounds: { minLat: number; maxLat: number; minLng: number; maxLng: number };
  };
  /** Closed landmass polygons in [lat, lng]. */
  land: [number, number][][];
  /** Compact Metro Cebu OSM road bridge segments in flat-earth metres. */
  bridges?: CoastBridgeSegment[];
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
  bridges?: BridgeSpan[];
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
  /** Bridge/viaduct elevation above ground level, metres (0 on flat streets). */
  y: number;
  heading: number;
  /** 1/m, positive while turning right. */
  kappa: number;
  /** Road pitch slope in radians (positive climbing uphill, negative descending). */
  slope: number;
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

export const createRoutePose = (): RoutePose => ({ x: 0, z: 0, y: 0, heading: 0, kappa: 0, slope: 0 });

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
  readonly bridgeSegments: readonly CoastBridgeSegment[];
  readonly horizonIslands: readonly HorizonIsland[];
  private readonly cosAnchor: number;
  private readonly boxes: PolyBox[] = [];

  constructor(readonly data: CebuCoastData) {
    this.anchor = data.meta.anchor;
    this.cosAnchor = Math.cos(this.anchor.lat * RAD);
    this.bridgeSegments = data.bridges ?? [];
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
  bridges: BridgeSpan[];
  buildings: BuildingPrism[];
  prebaked: boolean;
}

/** A drivable closed Cebu jeepney loop with pose/curvature/elevation queries and streaming buildings. */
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
  readonly bridges: BridgeSpan[];
  readonly path: number[];
  readonly buildings: BuildingPrism[];
  readonly prebaked: boolean;
  buildingVersion = 0;

  private readonly xs: Float64Array;
  private readonly zs: Float64Array;
  private readonly ys: Float32Array;
  private readonly headings: Float64Array;
  private readonly curvature: Float32Array;
  private readonly slopes: Float32Array;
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
    this.bridges = [...config.bridges];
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
    this.ys = new Float32Array(n);
    this.headings = new Float64Array(n);
    this.curvature = new Float32Array(n);
    this.slopes = new Float32Array(n);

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

    this.bakeElevationProfile();

    const scratch = createRoutePose();
    for (let s = 0; s < this.length; s += this.step / 2) {
      this.offset(s, this.centre, scratch);
      const key = cellKey(scratch.x, scratch.z);
      let cell = this.roadGrid.get(key);
      if (!cell) this.roadGrid.set(key, (cell = []));
      cell.push(scratch.x, scratch.z);
    }
  }

  /** Merges dynamically discovered OSM bridge segments onto this loop and updates elevations. */
  mergeBridgeSegments(segments: readonly CoastBridgeSegment[], coast: CebuCoast): boolean {
    if (segments.length === 0) return false;
    const pts: Pt[] = [];
    for (let i = 0; i < this.count; i++) pts.push([this.xs[i]!, this.zs[i]!]);
    const detected = detectBridgeSpans(pts, this.step, coast, [...coast.bridgeSegments, ...segments]);
    if (detected.length <= this.bridges.length) return false;
    this.bridges.length = 0;
    this.bridges.push(...detected);
    this.bakeElevationProfile();
    this.buildingVersion++;
    return true;
  }

  private bakeElevationProfile(): void {
    const n = this.count;
    this.ys.fill(0);
    for (const span of this.bridges) {
      const spanLen = span.endS - span.startS;
      if (spanLen < 12) continue;
      const i0 = Math.max(0, Math.floor(span.startS / this.step));
      const i1 = Math.min(n - 1, Math.ceil(span.endS / this.step));
      for (let i = i0; i <= i1; i++) {
        const s = i * this.step;
        if (s <= span.startS || s >= span.endS) continue;
        const u = (s - span.startS) / spanLen;
        let profile: number;
        if (spanLen > 240) {
          // Long channel bridge: smooth Hermite climb (22%), majestic arched span across the sea (56%), smooth descent (22%).
          const ramp = 0.22;
          if (u < ramp) {
            const t = u / ramp;
            profile = t * t * (3 - 2 * t) * 0.86;
          } else if (u > 1 - ramp) {
            const t = (1 - u) / ramp;
            profile = t * t * (3 - 2 * t) * 0.86;
          } else {
            const mid = (u - ramp) / (1 - 2 * ramp);
            profile = 0.86 + 0.14 * Math.sin(mid * Math.PI);
          }
        } else {
          // Graceful raised-cosine arch for river bridges & flyovers.
          profile = 0.5 * (1 - Math.cos(Math.PI * 2 * u));
        }
        const h = span.peakHeight * profile;
        if (h > this.ys[i]!) this.ys[i] = h;
      }
    }
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      const b = (i + 1) % n;
      this.slopes[i] = Math.atan2(this.ys[b]! - this.ys[a]!, 2 * this.step);
    }
  }

  /** Returns the active bridge span containing `s`, or null on flat ground. */
  bridgeAt(s: number): BridgeSpan | null {
    const wrapped = this.wrap(s);
    for (let i = 0; i < this.bridges.length; i++) {
      const b = this.bridges[i]!;
      if (wrapped >= b.startS && wrapped <= b.endS) return b;
    }
    return null;
  }

  onBridge(s: number, margin = 0): boolean {
    const wrapped = this.wrap(s);
    for (let i = 0; i < this.bridges.length; i++) {
      const b = this.bridges[i]!;
      if (wrapped >= b.startS - margin && wrapped <= b.endS + margin) return true;
    }
    return false;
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
    out.y = this.ys[i]! + (this.ys[j]! - this.ys[i]!) * t;
    out.heading = this.headings[i]! + wrapAngle(this.headings[j]! - this.headings[i]!) * t;
    out.kappa = this.curvature[i]! + (this.curvature[j]! - this.curvature[i]!) * t;
    out.slope = this.slopes[i]! + (this.slopes[j]! - this.slopes[i]!) * t;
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

  /** Called as the jeep moves; streams nearby real OSM building & bridge tiles for non-prebaked routes. */
  pollCorridorAhead(x: number, z: number): void {
    const route = this.currentRoute;
    if (route.prebaked) return;
    this.fetcher.requestTileAround(x, z, (prisms, bridgeSegments) => {
      if (this.currentRoute !== route) return;
      let changed = route.addBuildings(prisms) > 0;
      if (bridgeSegments.length > 0 && route.mergeBridgeSegments(bridgeSegments, this.coast)) changed = true;
      if (changed) this.onBuildingsUpdate?.();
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
      const prePts: Pt[] = [];
      for (let i = 0; i < pre.path.length; i += 2) prePts.push([pre.path[i]!, pre.path[i + 1]!]);
      const bridges =
        pre.bridges && pre.bridges.length > 0
          ? pre.bridges
          : detectBridgeSpans(prePts, pre.length / (pre.path.length / 2), this.coast, this.coast.bridgeSegments);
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
        bridges,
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

  const bridges = detectBridgeSpans(pathPts, step, coast, coast.bridgeSegments);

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
    bridges,
    buildings: [],
    prebaked: false,
  });
}

/**
 * Automatic bridge span detection for any Cebu route (offline & dynamic):
 * combines coastline water-crossings with direction-aligned OSM bridge segments,
 * merging adjacent spans within ~40 m into smooth elevated arches.
 */
function detectBridgeSpans(
  path: readonly Pt[],
  step: number,
  coast: CebuCoast,
  osmBridges: readonly CoastBridgeSegment[],
): BridgeSpan[] {
  const n = path.length;
  if (n < 4) return [];
  const flags = new Uint8Array(n); // 0=none, 1=river, 2=flyover, 3=water
  const CELL = 48;
  const grid = new Map<string, CoastBridgeSegment[]>();
  for (const seg of osmBridges) {
    const mx = (seg[0] + seg[2]) / 2;
    const mz = (seg[1] + seg[3]) / 2;
    const key = `${Math.floor(mx / CELL)},${Math.floor(mz / CELL)}`;
    let bucket = grid.get(key);
    if (!bucket) grid.set(key, (bucket = []));
    bucket.push(seg);
  }

  for (let i = 0; i < n; i++) {
    const p = path[i]!;
    if (coast.isOverWater(p[0], p[1])) {
      flags[i] = 3;
      continue;
    }
    const nxt = path[(i + 1) % n]!;
    const f = unit(sub(nxt, p));
    let hit = 0;
    const cx0 = Math.floor((p[0] - 26) / CELL);
    const cx1 = Math.floor((p[0] + 26) / CELL);
    const cz0 = Math.floor((p[1] - 26) / CELL);
    const cz1 = Math.floor((p[1] + 26) / CELL);
    for (let cx = cx0; cx <= cx1 && hit < 2; cx++) {
      for (let cz = cz0; cz <= cz1 && hit < 2; cz++) {
        const bucket = grid.get(`${cx},${cz}`);
        if (!bucket) continue;
        for (const seg of bucket) {
          const abx = seg[2] - seg[0];
          const abz = seg[3] - seg[1];
          const len2 = abx * abx + abz * abz || 1;
          const t = Math.max(0, Math.min(1, ((p[0] - seg[0]) * abx + (p[1] - seg[1]) * abz) / len2));
          const d = Math.hypot(p[0] - (seg[0] + abx * t), p[1] - (seg[1] + abz * t));
          if (d > 16) continue;
          const blen = Math.sqrt(len2);
          const align = Math.abs((abx / blen) * f[0] + (abz / blen) * f[1]);
          if (align < 0.62) continue;
          hit = Math.max(hit, seg[4] ? 2 : 1);
        }
      }
    }
    flags[i] = hit;
  }

  const rawRuns: { start: number; end: number; maxFlag: number; waterCount: number }[] = [];
  let i = 0;
  while (i < n) {
    if (!flags[i]) {
      i++;
      continue;
    }
    const start = i;
    let maxFlag = flags[i]!;
    let waterCount = flags[i] === 3 ? 1 : 0;
    while (i < n && flags[i]) {
      if (flags[i]! > maxFlag) maxFlag = flags[i]!;
      if (flags[i] === 3) waterCount++;
      i++;
    }
    rawRuns.push({ start, end: i - 1, maxFlag, waterCount });
  }

  const gapSteps = Math.round(40 / step);
  const merged: typeof rawRuns = [];
  for (const run of rawRuns) {
    const prev = merged[merged.length - 1];
    if (prev && run.start - prev.end <= gapSteps) {
      prev.end = run.end;
      prev.maxFlag = Math.max(prev.maxFlag, run.maxFlag);
      prev.waterCount += run.waterCount;
    } else {
      merged.push({ ...run });
    }
  }

  const totalLen = n * step;
  const spans: BridgeSpan[] = [];
  for (const run of merged) {
    const rawLen = (run.end - run.start + 1) * step;
    if (rawLen < 14) continue;
    const isWater = run.waterCount * step >= 12;
    let kind: BridgeKind;
    let ramp: number;
    let peakHeight: number;
    if (isWater && rawLen >= 180) {
      kind = 'channel';
      ramp = 65;
      peakHeight = Math.min(16, Math.max(12, 11.2 + rawLen / 145));
    } else if (isWater || run.maxFlag === 1) {
      kind = 'river';
      ramp = 28;
      peakHeight = Math.min(6.8, Math.max(4.4, 4.2 + rawLen / 55));
    } else {
      kind = 'flyover';
      ramp = 34;
      peakHeight = Math.min(7.2, Math.max(5.2, 5.0 + rawLen / 85));
    }
    const startS = Math.max(0, run.start * step - ramp);
    const endS = Math.min(totalLen - 1, (run.end + 1) * step + ramp);
    const prev = spans[spans.length - 1];
    if (prev && startS <= prev.endS + 20) {
      prev.endS = Math.max(prev.endS, endS);
      if (kind === 'channel') prev.kind = 'channel';
      prev.peakHeight = Math.max(prev.peakHeight, peakHeight);
    } else {
      spans.push({ startS, endS, kind, peakHeight });
    }
  }
  return spans;
}

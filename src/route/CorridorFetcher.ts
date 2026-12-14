import type { BuildingPrism, CebuCoast, CebuRouteEntry, CoastBridgeSegment } from './CebuRouteEngine';

const DB_NAME = 'sakay-cebu-corridors';
const DB_VERSION = 1;
const STORE_PATHS = 'paths';
const STORE_TILES = 'tiles';

const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/';
const OVERPASS_URLS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const TILE_DEG = 0.008; // ~890 m tiles
const MIN_REQUEST_GAP_MS = 4500;

interface CachedTile {
  key: string;
  /** Flat tuples [x, z, w, d, rot, h, kind]. */
  buildings: number[];
  /** Compact OSM bridge segments [ax, az, bx, bz, isFlyover]. */
  bridges?: CoastBridgeSegment[];
  ts: number;
}

interface CachedPath {
  code: string;
  outbound: [number, number][];
  inbound: [number, number][];
  ts: number;
}

/**
 * Polite, non-blocking background fetcher for non-starter Cebu routes.
 * Caches OSRM road refinements and rolling Overpass building tiles in IndexedDB + memory.
 * Silently falls back to procedural coastal/urban impressions whenever offline or rate-limited.
 */
export class CorridorFetcher {
  private readonly memTiles = new Map<string, { buildings: BuildingPrism[]; bridges: CoastBridgeSegment[] }>();
  private readonly memPaths = new Map<string, { outbound: [number, number][]; inbound: [number, number][] }>();
  private readonly attemptedTiles = new Set<string>();
  private readonly attemptedPaths = new Set<string>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private inflight: AbortController | null = null;
  private busy = false;
  private lastNetMs = 0;
  private mirrorIndex = 0;
  private disposed = false;

  constructor(private readonly coast: CebuCoast) {}

  /** Cancels any in-flight request when switching routes or tearing down. */
  cancel(): void {
    this.inflight?.abort();
    this.inflight = null;
    this.busy = false;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  /**
   * Background OSRM refinement for a non-starter route. Returns cached or freshly fetched
   * lat/lng polylines if available, or null if offline / busy / unchanged.
   */
  async refinePath(
    entry: CebuRouteEntry,
    signal?: AbortSignal,
  ): Promise<{ outbound: [number, number][]; inbound: [number, number][] } | null> {
    if (this.disposed || signal?.aborted) return null;
    const cachedMem = this.memPaths.get(entry.code);
    if (cachedMem) return cachedMem;

    const cachedDb = await this.idbGet<CachedPath>(STORE_PATHS, entry.code);
    if (cachedDb) {
      const value = { outbound: cachedDb.outbound, inbound: cachedDb.inbound };
      this.memPaths.set(entry.code, value);
      return value;
    }
    if (this.attemptedPaths.has(entry.code) || !navigator.onLine) return null;
    this.attemptedPaths.add(entry.code);

    try {
      const [out, back] = await Promise.all([
        this.osrmDensify(entry.outbound, signal),
        this.osrmDensify(entry.inbound, signal),
      ]);
      if (!out || !back || signal?.aborted || this.disposed) return null;
      const value = { outbound: out, inbound: back };
      this.memPaths.set(entry.code, value);
      void this.idbPut<CachedPath>(STORE_PATHS, { code: entry.code, outbound: out, inbound: back, ts: Date.now() });
      return value;
    } catch {
      return null;
    }
  }

  /**
   * Requests real OSM buildings & bridge ways for the tile around `(worldX, worldZ)` if not already loaded.
   * Non-blocking; calls `onTile` whenever cached or fetched footprints arrive.
   */
  requestTileAround(
    worldX: number,
    worldZ: number,
    onTile: (prisms: BuildingPrism[], bridges: CoastBridgeSegment[]) => void,
  ): void {
    if (this.disposed) return;
    const [lat, lng] = this.coast.unproject(worldX, worldZ);
    const ti = Math.floor(lat / TILE_DEG);
    const tj = Math.floor(lng / TILE_DEG);
    const key = `${ti},${tj}`;

    const mem = this.memTiles.get(key);
    if (mem) {
      if (mem.buildings.length > 0 || mem.bridges.length > 0) onTile(mem.buildings, mem.bridges);
      return;
    }
    if (this.attemptedTiles.has(key) || this.busy) return;
    this.attemptedTiles.add(key);

    void this.loadTile(key, ti, tj, onTile);
  }

  private async loadTile(
    key: string,
    ti: number,
    tj: number,
    onTile: (prisms: BuildingPrism[], bridges: CoastBridgeSegment[]) => void,
  ): Promise<void> {
    const cached = await this.idbGet<CachedTile>(STORE_TILES, key);
    if (this.disposed) return;
    if (cached) {
      const entry = { buildings: unpackBuildings(cached.buildings), bridges: cached.bridges ?? [] };
      this.memTiles.set(key, entry);
      if (entry.buildings.length > 0 || entry.bridges.length > 0) onTile(entry.buildings, entry.bridges);
      return;
    }

    if (!navigator.onLine) return;
    const now = performance.now();
    if (now - this.lastNetMs < MIN_REQUEST_GAP_MS) {
      this.attemptedTiles.delete(key);
      return;
    }
    this.lastNetMs = now;
    this.busy = true;
    const controller = new AbortController();
    this.inflight = controller;

    const sLat = (ti * TILE_DEG - 0.0004).toFixed(4);
    const nLat = ((ti + 1) * TILE_DEG + 0.0004).toFixed(4);
    const wLng = (tj * TILE_DEG - 0.0004).toFixed(4);
    const eLng = ((tj + 1) * TILE_DEG + 0.0004).toFixed(4);
    const query = `[out:json][timeout:18];(way["building"](${sLat},${wLng},${nLat},${eLng});way["highway"]["bridge"~"yes|viaduct|cantilever|cable_stayed|suspension"](${sLat},${wLng},${nLat},${eLng});way["highway"]["layer"~"^[1-9]"](${sLat},${wLng},${nLat},${eLng}););out geom qt;`;

    try {
      const url = OVERPASS_URLS[this.mirrorIndex % OVERPASS_URLS.length]!;
      this.mirrorIndex++;
      const timeout = window.setTimeout(() => controller.abort(), 16000);
      const response = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
        signal: controller.signal,
      });
      window.clearTimeout(timeout);
      if (!response.ok) return;
      const text = await response.text();
      if (!text.trim().startsWith('{')) return;
      const data = JSON.parse(text) as {
        elements?: { id: number; tags?: Record<string, string>; geometry?: { lat: number; lon: number }[] }[];
      };
      if (this.disposed || controller.signal.aborted) return;

      const flat: number[] = [];
      const bridges: CoastBridgeSegment[] = [];
      for (const way of data.elements ?? []) {
        if (!way.geometry || way.geometry.length < 2) continue;
        const tags = way.tags ?? {};
        if (tags.highway && (tags.bridge || Number(tags.layer ?? 0) >= 1)) {
          if (['footway', 'steps', 'path', 'pedestrian', 'cycleway'].includes(tags.highway)) continue;
          const flyover = tags.bridge === 'viaduct' || Number(tags.layer ?? 0) >= 2 ? 1 : 0;
          for (let i = 0; i < way.geometry.length - 1; i++) {
            const pa = this.coast.project(way.geometry[i]!.lat, way.geometry[i]!.lon);
            const pb = this.coast.project(way.geometry[i + 1]!.lat, way.geometry[i + 1]!.lon);
            if (Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) < 2) continue;
            bridges.push([Math.round(pa[0]), Math.round(pa[1]), Math.round(pb[0]), Math.round(pb[1]), flyover]);
          }
          continue;
        }
        if (!tags.building || way.geometry.length < 4) continue;
        const pts = way.geometry.map((g) => this.coast.project(g.lat, g.lon));
        const box = orientedBox(pts);
        if (!box || box.w * box.d < 16) continue;
        if (!this.coast.isLand(box.x, box.z)) continue;
        const { h, kind } = estimateHeightKind(tags, box.w * box.d, way.id);
        flat.push(
          +box.x.toFixed(1),
          +box.z.toFixed(1),
          +box.w.toFixed(1),
          +box.d.toFixed(1),
          +box.rot.toFixed(2),
          +h.toFixed(1),
          kind,
        );
      }
      const entry = { buildings: unpackBuildings(flat), bridges };
      this.memTiles.set(key, entry);
      void this.idbPut<CachedTile>(STORE_TILES, { key, buildings: flat, bridges, ts: Date.now() });
      if (entry.buildings.length > 0 || entry.bridges.length > 0) onTile(entry.buildings, entry.bridges);
    } catch {
      // Quietly fall back to procedural impressions on offline/CORS/rate-limit.
    } finally {
      if (this.inflight === controller) {
        this.inflight = null;
        this.busy = false;
      }
    }
  }

  private async osrmDensify(
    points: [number, number][],
    signal?: AbortSignal,
  ): Promise<[number, number][] | null> {
    if (points.length < 2) return null;
    // OSRM public demo server accepts up to ~100 coordinates; thin long routes cleanly.
    const stride = Math.max(1, Math.ceil(points.length / 75));
    const sampled: [number, number][] = [];
    for (let i = 0; i < points.length; i += stride) sampled.push(points[i]!);
    if (sampled[sampled.length - 1] !== points[points.length - 1]) sampled.push(points[points.length - 1]!);

    const coords = sampled.map(([lat, lng]) => `${lng},${lat}`).join(';');
    const localAbort = new AbortController();
    const timer = window.setTimeout(() => localAbort.abort(), 10000);
    const onParentAbort = () => localAbort.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      const response = await fetch(
        `${OSRM_URL}${coords}?overview=full&geometries=geojson&continue_straight=false`,
        { signal: localAbort.signal },
      );
      if (!response.ok) return null;
      const json = (await response.json()) as {
        code?: string;
        routes?: { geometry?: { coordinates?: [number, number][] } }[];
      };
      if (json.code !== 'Ok') return null;
      const coordsOut = json.routes?.[0]?.geometry?.coordinates;
      if (!coordsOut || coordsOut.length < 4) return null;
      return coordsOut.map(([lng, lat]) => [lat, lng]);
    } catch {
      return null;
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  // --- IndexedDB helpers ----------------------------------------------------

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }
    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_PATHS)) db.createObjectStore(STORE_PATHS, { keyPath: 'code' });
          if (!db.objectStoreNames.contains(STORE_TILES)) db.createObjectStore(STORE_TILES, { keyPath: 'key' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  private async idbGet<T>(store: string, key: string): Promise<T | null> {
    const db = await this.openDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  private async idbPut<T>(store: string, value: T): Promise<void> {
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(value);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

export function unpackBuildings(flat: readonly number[]): BuildingPrism[] {
  const out: BuildingPrism[] = [];
  for (let i = 0; i < flat.length; i += 7) {
    out.push({
      x: flat[i]!,
      z: flat[i + 1]!,
      w: flat[i + 2]!,
      d: flat[i + 3]!,
      rot: flat[i + 4]!,
      h: flat[i + 5]!,
      kind: flat[i + 6]!,
    });
  }
  return out;
}

function orientedBox(points: [number, number][]): { x: number; z: number; w: number; d: number; rot: number } | null {
  if (points.length < 3) return null;
  const sorted = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const cross = (o: [number, number], p: [number, number], q: [number, number]) =>
    (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const half = (list: [number, number][]) => {
    const hull: [number, number][] = [];
    for (const p of list) {
      while (hull.length > 1 && cross(hull[hull.length - 2]!, hull[hull.length - 1]!, p) <= 0) hull.pop();
      hull.push(p);
    }
    hull.pop();
    return hull;
  };
  const hull = [...half(sorted), ...half([...sorted].reverse())];
  if (hull.length < 3) return null;
  let best: { area: number; x: number; z: number; w: number; d: number; rot: number } | null = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    const ax = dx / len;
    const az = dz / len;
    const nx = -az;
    const nz = ax;
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (const p of hull) {
      const u = p[0] * ax + p[1] * az;
      const v = p[0] * nx + p[1] * nz;
      if (u < u0) u0 = u;
      if (u > u1) u1 = u;
      if (v < v0) v0 = v;
      if (v > v1) v1 = v;
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) {
      const um = (u0 + u1) / 2;
      const vm = (v0 + v1) / 2;
      best = {
        area,
        x: ax * um + nx * vm,
        z: az * um + nz * vm,
        w: u1 - u0,
        d: v1 - v0,
        rot: Math.atan2(-az, ax),
      };
    }
  }
  return best;
}

function estimateHeightKind(tags: Record<string, string>, area: number, id: number): { h: number; kind: number } {
  const s = Math.sin((id % 100003) * 12.9898 + 4.1414) * 43758.5453;
  const r = s - Math.floor(s);
  const tagged = Number.parseFloat(tags.height ?? '') || Number.parseFloat(tags['building:levels'] ?? '') * 3.2 || 0;
  let h = area > 600 ? 11 + r * 15 : area > 180 ? 6.5 + r * 7 : 3.2 + r * 4;
  if (tagged > 2) h = Math.min(tagged, 120);
  let kind = 0;
  if (h >= 22 || tags.building === 'office') kind = 2;
  else if (h >= 9.5 || ['apartments', 'commercial', 'hotel', 'retail', 'school', 'university'].includes(tags.building ?? '')) {
    kind = 1;
  }
  return { h, kind };
}

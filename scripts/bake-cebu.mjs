#!/usr/bin/env node
/**
 * Bakes the three compact offline Cebu datasets:
 *   1. public/data/cebu-routes.json        — all 53 real Cebu jeepney routes (lugar-lang, MIT)
 *   2. public/data/cebu-coast.json         — Cebu & Mactan coastline landmass polygons + horizon islands
 *   3. public/data/cebu-starter-01kx.json  — pre-baked OSRM + OSM building corridors for 01Kx (default)
 *                                            and MI-04A (Mactan Bridge) so boot is instant offline
 *
 *   npm run bake:cebu              # reuses scripts/.cache
 *   npm run bake:cebu -- --refresh # downloads everything again
 */
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

dns.setDefaultResultOrder('ipv4first');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'scripts/.cache');
const OUT_ROUTES = join(ROOT, 'public/data/cebu-routes.json');
const OUT_COAST = join(ROOT, 'public/data/cebu-coast.json');
const OUT_STARTER = join(ROOT, 'public/data/cebu-starter-01kx.json');
const REFRESH = process.argv.includes('--refresh');

const ROUTES_URL = 'https://raw.githubusercontent.com/CashewDevs/lugar-lang/main/assets/data/routes.json';
const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/';
const OVERPASS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];
const HEADERS = { 'User-Agent': 'sakay-cebu-bake/2.0 (https://github.com/gOps132/sakay)' };

/** Shared Metro Cebu flat-earth projection anchor (x = east, z = south). */
const ANCHOR = { lat: 10.305, lng: 123.905 };
const COAST_BBOX = { minLat: 10.18, maxLat: 10.45, minLng: 123.78, maxLng: 124.06 };
const SAMPLE = 4;
const LANE = 2.6;
const ROAD_CLEAR = 7.4;
const CORRIDOR = 85;
const TURN_RADIUS = 9;

/** Routes always tagged as coastal/scenic sea-view routes (plus any detected near the coast). */
const KNOWN_COASTAL = new Set([
  '01Kx', 'MI-04A', 'MI-04B', '01B', '10H', '12G', '25', 'MING-IT', 'NAGA-IT', '52',
]);

// --- geometry helpers -------------------------------------------------------

const RAD = Math.PI / 180;
const EARTH = 6371008.8;
const COS_ANCHOR = Math.cos(ANCHOR.lat * RAD);
const project = (lat, lng) => [(lng - ANCHOR.lng) * RAD * COS_ANCHOR * EARTH, -(lat - ANCHOR.lat) * RAD * EARTH];
const unproject = ([x, z]) => [
  +(ANCHOR.lat - z / EARTH / RAD).toFixed(6),
  +(ANCHOR.lng + x / (EARTH * COS_ANCHOR) / RAD).toFixed(6),
];
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const unit = (v) => {
  const l = Math.hypot(v[0], v[1]) || 1;
  return [v[0] / l, v[1] / l];
};
const rightOf = (f) => [-f[1], f[0]];
const turnAngle = (a, b, c) => {
  const h1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const h2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
  return Math.atan2(Math.sin(h2 - h1), Math.cos(h2 - h1));
};
const lengthOf = (line) => line.reduce((sum, p, i) => (i ? sum + dist(p, line[i - 1]) : 0), 0);

function despike(line) {
  const out = line.filter((p, i) => !i || dist(p, line[i - 1]) > 0.5);
  for (let i = 1; i < out.length - 1;) {
    const sharp = Math.abs(turnAngle(out[i - 1], out[i], out[i + 1])) > 100 * RAD;
    if (sharp && Math.min(dist(out[i - 1], out[i]), dist(out[i], out[i + 1])) < 4) {
      out.splice(i, 1);
      i = Math.max(1, i - 1);
    } else i++;
  }
  return out;
}

function resample(line, spacing, closed = false) {
  const src = closed ? [...line, line[0]] : line;
  const total = lengthOf(src);
  const count = Math.max(2, Math.round(total / spacing));
  const step = total / count;
  const out = [];
  let i = 0;
  let walked = 0;
  for (let k = 0; k < (closed ? count : count + 1); k++) {
    const target = k * step;
    while (i < src.length - 2 && walked + dist(src[i], src[i + 1]) < target) {
      walked += dist(src[i], src[i + 1]);
      i++;
    }
    const seg = dist(src[i], src[i + 1]) || 1;
    out.push(add(src[i], sub(src[i + 1], src[i]), Math.min(1, (target - walked) / seg)));
  }
  return out;
}

function removeSpurs(line, window = 60, near = 3) {
  const out = [];
  for (let i = 0; i < line.length; i++) {
    out.push(line[i]);
    for (let j = Math.min(line.length - 1, i + window); j > i + 4; j--) {
      if (dist(line[i], line[j]) < near) {
        i = j - 1;
        break;
      }
    }
  }
  return out;
}

function gaussian(line, sigma, closed = false) {
  const radius = Math.ceil(sigma * 3);
  const n = line.length;
  return line.map((_, i) => {
    const r = closed ? radius : Math.min(radius, i, n - 1 - i);
    let x = 0;
    let z = 0;
    let weight = 0;
    for (let k = -r; k <= r; k++) {
      const p = line[(i + k + n) % n];
      const w = Math.exp(-(k * k) / (2 * sigma * sigma));
      x += p[0] * w;
      z += p[1] * w;
      weight += w;
    }
    return [x / weight, z / weight];
  });
}

const tangentAt = (line, i, span = 3) =>
  unit(sub(line[Math.min(line.length - 1, i + span)], line[Math.max(0, i - span)]));
const offsetRight = (line, amount) => line.map((p, i) => add(p, rightOf(tangentAt(line, i, 1)), amount));

function bezier(a, b, c, d, steps = 36) {
  return Array.from({ length: steps - 1 }, (_, i) => {
    const t = (i + 1) / steps;
    const u = 1 - t;
    return [0, 1].map((k) => u ** 3 * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t ** 3 * d[k]);
  });
}

function simplifyDP(pts, eps) {
  if (pts.length <= 3) return pts;
  const a = pts[0];
  const b = pts[pts.length - 1];
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len2 = dx * dx + dz * dz;
  let bestD = -1;
  let bestI = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    let d;
    if (len2 < 1e-9) d = dist(p, a);
    else {
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len2));
      d = dist(p, [a[0] + dx * t, a[1] + dz * t]);
    }
    if (d > bestD) {
      bestD = d;
      bestI = i;
    }
  }
  if (bestD > eps) {
    const left = simplifyDP(pts.slice(0, bestI + 1), eps);
    const right = simplifyDP(pts.slice(bestI), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [a, b];
}

function pointInPoly(x, z, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const zi = poly[i][1];
    const xj = poly[j][0];
    const zj = poly[j][1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

class Grid {
  constructor(cell) {
    this.cell = cell;
    this.map = new Map();
  }
  insert(p, value) {
    const key = `${Math.floor(p[0] / this.cell)},${Math.floor(p[1] / this.cell)}`;
    if (!this.map.has(key)) this.map.set(key, []);
    this.map.get(key).push(value);
  }
  query(p, radius, visit) {
    const c = this.cell;
    for (let x = Math.floor((p[0] - radius) / c); x <= Math.floor((p[0] + radius) / c); x++) {
      for (let z = Math.floor((p[1] - radius) / c); z <= Math.floor((p[1] + radius) / c); z++) {
        for (const value of this.map.get(`${x},${z}`) ?? []) visit(value);
      }
    }
  }
}

// --- cached network helpers -------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function cached(name, download) {
  const file = join(CACHE, name);
  if (!REFRESH) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch {
      /* not cached yet */
    }
  }
  const data = await download();
  await writeFile(file, JSON.stringify(data));
  return data;
}

function getJson(url, options = {}, timeout = 45000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = options.body ? String(options.body) : undefined;
    const headers = { ...HEADERS };
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: options.method ?? 'GET',
        headers,
        family: 4,
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            return reject(new Error(`HTTP ${res.statusCode}`));
          }
          if (!text.trim().startsWith('{') && !text.trim().startsWith('[')) {
            return reject(new Error(`Non-JSON response: ${text.slice(0, 80)}`));
          }
          try {
            const data = JSON.parse(text);
            if (data.remark && /error|timed out/i.test(data.remark)) return reject(new Error(data.remark));
            resolve(data);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function overpass(query, cacheName) {
  const name = cacheName ?? `overpass-${createHash('sha1').update(query).digest('hex').slice(0, 16)}.json`;
  return cached(name, async () => {
    let lastError;
    let wait = 3000;
    for (let attempt = 0; attempt < 12; attempt++) {
      const url = OVERPASS[attempt % OVERPASS.length];
      try {
        const data = await getJson(url, { method: 'POST', body: new URLSearchParams({ data: query }) }, 75000);
        await sleep(1800);
        return data;
      } catch (error) {
        lastError = error;
        console.warn(`    ${new URL(url).host}: ${error.message.slice(0, 70)} (retry in ${wait / 1000}s)`);
        await sleep(wait);
        wait = Math.min(wait * 1.6, 45000);
      }
    }
    throw new Error(`Overpass unavailable: ${lastError?.message}`);
  });
}

// --- coastline stitching ----------------------------------------------------

function buildCoastPolygons(coastData) {
  const ways = coastData.elements
    .filter((e) => e.type === 'way' && e.geometry?.length > 1)
    .map((w) => w.geometry.map((g) => [g.lat, g.lon]));
  const key = ([lat, lng]) => `${lat.toFixed(6)},${lng.toFixed(6)}`;
  const byStart = new Map();
  ways.forEach((w, i) => {
    const k = key(w[0]);
    if (!byStart.has(k)) byStart.set(k, []);
    byStart.get(k).push(i);
  });
  const used = new Set();
  const chains = [];
  for (let i = 0; i < ways.length; i++) {
    if (used.has(i)) continue;
    used.add(i);
    const chain = [...ways[i]];
    while (true) {
      const cands = (byStart.get(key(chain[chain.length - 1])) ?? []).filter((idx) => !used.has(idx));
      if (!cands.length) break;
      used.add(cands[0]);
      chain.push(...ways[cands[0]].slice(1));
    }
    chains.push(chain);
  }
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < chains.length; i++) {
      if (!chains[i]) continue;
      const endK = key(chains[i][chains[i].length - 1]);
      for (let j = 0; j < chains.length; j++) {
        if (i === j || !chains[j]) continue;
        if (key(chains[j][0]) === endK) {
          chains[i] = [...chains[i], ...chains[j].slice(1)];
          chains[j] = null;
          merged = true;
          break;
        }
      }
    }
  }

  const landLatLng = [];
  const landProj = [];
  for (const chain of chains.filter(Boolean).sort((a, b) => b.length - a.length)) {
    const closed = key(chain[0]) === key(chain[chain.length - 1]);
    let rawProj = chain.map(([lat, lng]) => project(lat, lng));
    if (closed && chain.length >= 12) {
      // Closed islands (Mactan, Olango, Cordova islets, SRP islets)
      const eps = chain.length > 500 ? 18 : 12;
      const simp = simplifyDP(rawProj.slice(0, -1), eps);
      if (simp.length < 4) continue;
      simp.push(simp[0]);
      landProj.push(simp);
      landLatLng.push(simp.map((p) => unproject(p).map((v) => +v.toFixed(5))));
    } else if (!closed && chain.length > 400) {
      // Mainland Cebu coastline (south -> north, land on left/west). Close far to the west.
      const simp = simplifyDP(rawProj, 16);
      const westNorth = project(10.47, 123.7);
      const westSouth = project(10.16, 123.7);
      const poly = [...simp, westNorth, westSouth, simp[0]];
      landProj.push(poly);
      landLatLng.push(poly.map((p) => unproject(p).map((v) => +v.toFixed(5))));
    }
  }
  return { landLatLng, landProj };
}

function makeLandTest(landProj) {
  const boxes = landProj.map((poly) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of poly) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return { poly, minX, maxX, minZ, maxZ };
  });
  return (x, z) => {
    for (const b of boxes) {
      if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
      if (pointInPoly(x, z, b.poly)) return true;
    }
    return false;
  };
}

// --- OSRM & loop building ---------------------------------------------------

async function densifyPath(cacheKey, latLngPath) {
  const coords = latLngPath.map(([lat, lng]) => `${lng},${lat}`).join(';');
  const result = await cached(`osrm-${cacheKey}.json`, () =>
    getJson(`${OSRM_URL}${coords}?overview=false&geometries=geojson&steps=true&continue_straight=false`),
  );
  if (result.code !== 'Ok') throw new Error(`OSRM ${cacheKey}: ${result.code}`);

  const line = [project(...latLngPath[0])];
  let kept = 0;
  result.routes[0].legs.forEach((leg, i) => {
    const a = project(...latLngPath[i]);
    const b = project(...latLngPath[i + 1]);
    const chord = dist(a, b);
    if (leg.distance <= Math.max(chord * 1.35, chord + 90)) {
      for (const step of leg.steps) {
        const points = step.geometry.coordinates.map(([lng, lat]) => project(lat, lng));
        line.push(...points);
      }
    } else kept++;
    line.push(b);
  });
  console.log(`  OSRM ${cacheKey}: ${line.length} pts, ${(lengthOf(line) / 1000).toFixed(2)} km (${kept} straight kept)`);
  return gaussian(removeSpurs(resample(despike(line), 2)), 5.0);
}

function turningBulb(from, forward, to) {
  const right = rightOf(forward);
  const width = (from[0] - to[0]) * right[0] + (from[1] - to[1]) * right[1];
  const swing = Math.acos(Math.min(1, Math.max(-1, (width / (2 * TURN_RADIUS) + 1) / 2)));
  const arcs = [
    [swing, 1],
    [Math.PI + 2 * swing, -1],
    [swing, 1],
  ];
  const points = [];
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
  const error = sub(to, points.at(-1));
  return points.slice(0, -1).map((q, i) => add(q, error, (i + 1) / points.length));
}

function buildLoop(outbound, inbound) {
  let out = offsetRight(outbound, LANE);
  let back = offsetRight(inbound, LANE);

  const trimEnd = Math.min(7, Math.floor(out.length / 8));
  const trimStart = Math.min(7, Math.floor(back.length / 8));
  out = out.slice(0, out.length - trimEnd);
  back = back.slice(trimStart);
  const turn = turningBulb(out.at(-1), tangentAt(out, out.length - 1), back[0]);

  const c = back.at(-1);
  const d = out[0];
  const gap = dist(c, d);
  const close =
    gap < 30
      ? bezier(c, add(c, tangentAt(back, back.length - 1), gap * 0.45), add(d, tangentAt(out, 0), -gap * 0.45), d, 24)
      : turningBulb(c, tangentAt(back, back.length - 1), d);

  const joined = [...out, ...turn, ...back, ...close];
  const apex = turn[Math.floor(turn.length / 2)];
  const path = resample(gaussian(resample(joined, 2, true), 2, true), SAMPLE, true);
  let turnIndex = 0;
  for (let i = 1; i < path.length; i++) if (dist(path[i], apex) < dist(path[turnIndex], apex)) turnIndex = i;
  return { path, turnIndex };
}

// --- building footprint extraction -----------------------------------------

function orientedBox(points) {
  const sorted = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const half = (list) => {
    const hull = [];
    for (const p of list) {
      while (hull.length > 1 && cross(hull.at(-2), hull.at(-1), p) <= 0) hull.pop();
      hull.push(p);
    }
    hull.pop();
    return hull;
  };
  const hull = [...half(sorted), ...half([...sorted].reverse())];
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const axis = unit(sub(hull[(i + 1) % hull.length], hull[i]));
    const normal = rightOf(axis);
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (const p of hull) {
      const u = p[0] * axis[0] + p[1] * axis[1];
      const v = p[0] * normal[0] + p[1] * normal[1];
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) {
      const centre = add(add([0, 0], axis, (u0 + u1) / 2), normal, (v0 + v1) / 2);
      best = { area, x: centre[0], z: centre[1], w: u1 - u0, d: v1 - v0, rot: Math.atan2(-axis[1], axis[0]) };
    }
  }
  return best;
}

function blocksRoad(box, roads, margin) {
  const cos = Math.cos(box.rot);
  const sin = Math.sin(box.rot);
  let hit = false;
  roads.query([box.x, box.z], Math.hypot(box.w, box.d) / 2 + margin, (p) => {
    if (hit) return;
    const dx = p[0] - box.x;
    const dz = p[1] - box.z;
    const lx = dx * cos - dz * sin;
    const lz = dx * sin + dz * cos;
    hit = Math.abs(lx) < box.w / 2 + margin && Math.abs(lz) < box.d / 2 + margin;
  });
  return hit;
}

function clearOfRoad(box, roads) {
  for (const k of [1, 0.85, 0.7, 0.55, 0.42]) {
    const candidate = { ...box, w: box.w * k, d: box.d * k };
    if (Math.min(candidate.w, candidate.d) < 2.6) return null;
    if (!blocksRoad(candidate, roads, ROAD_CLEAR)) return candidate;
  }
  return null;
}

const hash01 = (n) => {
  const x = Math.sin(n * 12.9898 + 4.1414) * 43758.5453;
  return x - Math.floor(x);
};

function heightAndKind(tags, area, id) {
  const r = hash01(id % 100003);
  const tagged = parseFloat(tags.height) || parseFloat(tags['building:levels']) * 3.2 || 0;
  const between = (a, b) => a + r * (b - a);
  let h;
  if (area > 600) h = between(11, 26);
  else if (area > 180) h = between(6.5, 13.5);
  else h = between(3.2, 7.2);
  if (tagged > 2) h = Math.min(tagged, 120);

  let kind = 0; // house / shopfront
  if (h >= 22 || tags.building === 'office') kind = 2; // glass tower
  else if (h >= 9.5 || ['apartments', 'commercial', 'hotel', 'retail', 'school', 'university'].includes(tags.building)) kind = 1;
  return { h, kind };
}

/** Find the best sea-facing start fraction (where open sea is visible on +X right side). */
function findSeaStart(path, isLand) {
  let bestIdx = 0;
  let bestScore = -1;
  const n = path.length;
  for (let i = 0; i < n; i += 2) {
    const p = path[i];
    const nxt = path[(i + 2) % n];
    const f = unit(sub(nxt, p));
    const r = rightOf(f);
    const onWater = !isLand(p[0], p[1]);
    let score = onWater ? 10 : 0;
    for (const d of [25, 60, 120, 220, 360]) {
      if (!isLand(p[0] + r[0] * d, p[1] + r[1] * d)) score += d < 80 ? 3 : 1.5;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestScore > 2 ? +(bestIdx / n).toFixed(4) : 0;
}

/** Detects bridge spans from water crossings (coastline) + aligned OSM bridge segments. */
function detectBridgeSpans(path, step, isLand, osmBridges) {
  const n = path.length;
  const flags = new Uint8Array(n); // 0=none, 1=osm_river, 2=osm_flyover, 3=water
  const grid = new Grid(40);
  for (const b of osmBridges) {
    const mid = [(b.ax + b.bx) / 2, (b.az + b.bz) / 2];
    grid.insert(mid, b);
  }

  for (let i = 0; i < n; i++) {
    const p = path[i];
    if (!isLand(p[0], p[1])) {
      flags[i] = 3;
      continue;
    }
    const nxt = path[(i + 1) % n];
    const f = unit(sub(nxt, p));
    let hit = 0;
    grid.query(p, 26, (b) => {
      if (hit === 2) return;
      // Distance from p to bridge segment [a, b]
      const abx = b.bx - b.ax;
      const abz = b.bz - b.az;
      const len2 = abx * abx + abz * abz || 1;
      const t = Math.max(0, Math.min(1, ((p[0] - b.ax) * abx + (p[1] - b.az) * abz) / len2));
      const d = Math.hypot(p[0] - (b.ax + abx * t), p[1] - (b.az + abz * t));
      if (d > 16) return;
      // Require direction alignment so roads passing *under* a flyover are not lifted.
      const blen = Math.sqrt(len2);
      const align = Math.abs((abx / blen) * f[0] + (abz / blen) * f[1]);
      if (align < 0.62) return;
      hit = Math.max(hit, b.flyover ? 2 : 1);
    });
    flags[i] = hit;
  }

  // Extract contiguous runs and merge runs within 40 m.
  const rawRuns = [];
  let i = 0;
  while (i < n) {
    if (!flags[i]) {
      i++;
      continue;
    }
    const start = i;
    let maxFlag = flags[i];
    let waterCount = flags[i] === 3 ? 1 : 0;
    while (i < n && flags[i]) {
      if (flags[i] > maxFlag) maxFlag = flags[i];
      if (flags[i] === 3) waterCount++;
      i++;
    }
    rawRuns.push({ start, end: i - 1, maxFlag, waterCount });
  }

  const gapSteps = Math.round(40 / step);
  const merged = [];
  for (const run of rawRuns) {
    const prev = merged.at(-1);
    if (prev && run.start - prev.end <= gapSteps) {
      prev.end = run.end;
      prev.maxFlag = Math.max(prev.maxFlag, run.maxFlag);
      prev.waterCount += run.waterCount;
    } else {
      merged.push({ ...run });
    }
  }

  const totalLen = n * step;
  const spans = [];
  for (const run of merged) {
    const rawLen = (run.end - run.start + 1) * step;
    if (rawLen < 14) continue;
    const isWater = run.waterCount * step >= 12;
    let kind;
    let ramp;
    let peakHeight;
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
    const prev = spans.at(-1);
    if (prev && startS <= prev.endS + 20) {
      prev.endS = Math.max(prev.endS, endS);
      if (kind === 'channel') prev.kind = 'channel';
      prev.peakHeight = Math.max(prev.peakHeight, peakHeight);
    } else {
      spans.push({ startS: +startS.toFixed(1), endS: +endS.toFixed(1), kind, peakHeight: +peakHeight.toFixed(1) });
    }
  }
  return spans;
}

async function bakeStarterCorridor(code, name, outboundLatLng, inboundLatLng, stopsRaw, isLand, osmBridges, startAtZero = false) {
  console.log(`Starter corridor: ${code} (${name})`);
  const outbound = await densifyPath(`${code}-out`, outboundLatLng);
  const inbound = await densifyPath(`${code}-in`, inboundLatLng);
  const { path, turnIndex } = buildLoop(outbound, inbound);
  const length = lengthOf([...path, path[0]]);
  const step = length / path.length;

  const nearestIndex = (p, from, to) => {
    let best = from;
    let bestD = Infinity;
    for (let i = from; i < to; i++) {
      const d = dist(path[i], p);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  const stops = [];
  for (const s of stopsRaw) {
    const from = s.dir === 0 ? 0 : turnIndex;
    const to = s.dir === 0 ? turnIndex + 1 : path.length;
    const idx = nearestIndex(project(s.lat, s.lng), from, to);
    stops.push({
      id: `${code}-${stops.length}`,
      name: s.name,
      short: s.name.replace(/\s*\(.*?\)/g, '').slice(0, 28),
      dir: s.dir,
      s: +(idx * step).toFixed(1),
    });
  }
  stops.sort((a, b) => a.s - b.s);

  const roads = new Grid(24);
  const centreline = resample(offsetRight([...path, path[0]], -LANE), 2);
  for (const p of centreline) roads.insert(p, p);
  const stations = new Grid(100);
  path.forEach((p, i) => stations.insert(p, i));

  // Query real OSM buildings using fast spatial-index bbox tiles (~1.2 km grid cells touched by route)
  const TILE_DEG = 0.012;
  const tileKeys = new Set();
  for (const p of [...resample(outbound, 80), ...resample(inbound, 80)]) {
    if (!isLand(p[0], p[1])) continue;
    const [lat, lng] = unproject(p);
    tileKeys.add(`${Math.floor(lat / TILE_DEG)},${Math.floor(lng / TILE_DEG)}`);
  }
  const tiles = [...tileKeys].sort();

  const ways = new Map();
  for (let i = 0; i < tiles.length; i++) {
    const [ti, tj] = tiles[i].split(',').map(Number);
    const sLat = (ti * TILE_DEG - 0.0008).toFixed(4);
    const nLat = ((ti + 1) * TILE_DEG + 0.0008).toFixed(4);
    const wLng = (tj * TILE_DEG - 0.0008).toFixed(4);
    const eLng = ((tj + 1) * TILE_DEG + 0.0008).toFixed(4);
    try {
      const data = await overpass(
        `[out:json][timeout:45];way["building"](${sLat},${wLng},${nLat},${eLng});out geom qt;`,
        `overpass-bldg-${ti}-${tj}.json`,
      );
      for (const way of data.elements ?? []) ways.set(way.id, way);
      process.stdout.write(`\r  ${code} tile ${i + 1}/${tiles.length}: ${ways.size} footprints`);
    } catch (err) {
      console.warn(`\n  ${code} tile ${i + 1} skipped (${err.message.slice(0, 60)})`);
    }
  }
  process.stdout.write('\n');

  const buildings = [];
  for (const way of [...ways.values()].sort((a, b) => a.id - b.id)) {
    if (!way.geometry || way.geometry.length < 4) continue;
    const points = way.geometry.map((g) => project(g.lat, g.lon));
    const box = orientedBox(points);
    if (!box || box.w * box.d < 16) continue;
    // Never place buildings out in open sea!
    if (!isLand(box.x, box.z)) continue;
    let nearIdx = -1;
    let nearDist = Infinity;
    stations.query([box.x, box.z], CORRIDOR + 35, (idx) => {
      const d = dist(path[idx], [box.x, box.z]);
      if (d < nearDist) {
        nearDist = d;
        nearIdx = idx;
      }
    });
    if (nearIdx < 0 || nearDist > CORRIDOR + 30) continue;
    const clear = clearOfRoad(box, roads);
    if (!clear) continue;
    const { h, kind } = heightAndKind(way.tags ?? {}, box.w * box.d, way.id);
    buildings.push(
      +clear.x.toFixed(1),
      +clear.z.toFixed(1),
      +clear.w.toFixed(1),
      +clear.d.toFixed(1),
      +clear.rot.toFixed(2),
      +h.toFixed(1),
      kind,
    );
  }

  const bridges = detectBridgeSpans(path, step, isLand, osmBridges);
  const seaStart = startAtZero ? 0 : findSeaStart(path, isLand);
  console.log(
    `  ${code}: ${(length / 1000).toFixed(2)} km, ${buildings.length / 7} buildings, ${bridges.length} bridges, seaStart=${seaStart}`,
  );
  return {
    code,
    name,
    length: +length.toFixed(1),
    step: +step.toFixed(5),
    laneOffset: LANE,
    turnaround: +(turnIndex * step).toFixed(1),
    seaStart,
    path: path.flatMap((p) => [+p[0].toFixed(1), +p[1].toFixed(1)]),
    stops,
    bridges,
    buildings,
  };
}

// --- main -------------------------------------------------------------------

async function main() {
  await mkdir(CACHE, { recursive: true });
  await mkdir(dirname(OUT_ROUTES), { recursive: true });

  console.log('1/3 Coastline & OSM Bridges (Overpass)');
  const coastRaw = await overpass(
    `[out:json][timeout:60];way["natural"="coastline"](${COAST_BBOX.minLat},${COAST_BBOX.minLng},${COAST_BBOX.maxLat},${COAST_BBOX.maxLng});out geom;`,
    'cebu-coast-raw.json',
  );
  const { landLatLng, landProj } = buildCoastPolygons(coastRaw);
  const isLand = makeLandTest(landProj);
  console.log(`  ${landLatLng.length} landmass polygons (${landLatLng.reduce((s, p) => s + p.length, 0)} vertices)`);

  // Fetch Metro Cebu road bridges & viaducts (bridge=yes|viaduct|cantilever|cable_stayed|suspension, layer>0)
  const bridgesRaw = await overpass(
    `[out:json][timeout:45];way["highway"]["bridge"~"yes|viaduct|cantilever|cable_stayed|suspension"](10.20,123.80,10.42,124.03);out geom qt;`,
    'cebu-bridges-raw.json',
  );
  const osmBridges = [];
  const compactBridges = [];
  for (const way of bridgesRaw.elements ?? []) {
    if (!way.geometry || way.geometry.length < 2) continue;
    const hw = way.tags?.highway ?? '';
    if (['footway', 'steps', 'path', 'pedestrian', 'cycleway'].includes(hw)) continue;
    const flyover =
      way.tags?.bridge === 'viaduct' ||
      /flyover|viaduct|skyway/i.test(way.tags?.name ?? '') ||
      Number(way.tags?.layer ?? 0) >= 2;
    for (let i = 0; i < way.geometry.length - 1; i++) {
      const a = way.geometry[i];
      const b = way.geometry[i + 1];
      const pa = project(a.lat, a.lon);
      const pb = project(b.lat, b.lon);
      if (dist(pa, pb) < 2) continue;
      osmBridges.push({ ax: pa[0], az: pa[1], bx: pb[0], bz: pb[1], flyover });
      compactBridges.push([+pa[0].toFixed(0), +pa[1].toFixed(0), +pb[0].toFixed(0), +pb[1].toFixed(0), flyover ? 1 : 0]);
    }
  }
  console.log(`  ${compactBridges.length} OSM road bridge segments`);

  // Distant island & ridge horizon bands (azimuth degrees 0=N 90=E, angular width, peak elevation deg, name)
  const horizonIslands = [
    { name: 'Mactan Island', az: 82, width: 58, height: 1.4, distKm: 5.5 },
    { name: 'Cordova Reefs', az: 118, width: 32, height: 0.9, distKm: 7.2 },
    { name: 'Olango Island', az: 98, width: 22, height: 1.0, distKm: 11.0 },
    { name: 'Bohol Mountains', az: 142, width: 68, height: 2.3, distKm: 26.0 },
    { name: 'South Cebu Coast', az: 198, width: 44, height: 2.8, distKm: 16.0 },
    { name: 'Cebu Highlands (Busay)', az: 318, width: 115, height: 5.2, distKm: 11.0 },
  ];

  const coastJson = {
    meta: {
      attribution: 'Coastline & bridges © OpenStreetMap contributors (ODbL).',
      anchor: ANCHOR,
      bounds: COAST_BBOX,
    },
    land: landLatLng,
    bridges: compactBridges,
    horizonIslands,
  };
  await writeFile(OUT_COAST, JSON.stringify(coastJson));
  console.log(`  Wrote cebu-coast.json: ${((await stat(OUT_COAST)).size / 1024).toFixed(0)} KB`);

  console.log('2/3 All 53 Cebu jeepney routes (lugar-lang)');
  const rawRoutes = await cached('routes.json', () => getJson(ROUTES_URL));

  // For 01Kx, orient departure northbound directly along SRP Cebu South Coastal Road seafront
  // (20 m from open sea on +X kerb windows!) right past SM Seaside before joining CIT / Urgello / Parkmall.
  const SRP_SEAFRONT_OUT = [
    [10.27862, 123.88134],
    [10.28046, 123.88232],
    [10.28200, 123.88370],
    [10.28447, 123.88605],
    [10.28690, 123.88420],
  ];

  const catalogRoutes = [];
  for (const r of rawRoutes.routes) {
    let dir0 = r.directions[0];
    let dir1 = r.directions[1] ?? r.directions[0];

    // Prefer starting 01Kx on SRP seafront heading NE toward Parkmall
    let outPts = dir0.path.map(([lat, lng]) => [+lat.toFixed(5), +lng.toFixed(5)]);
    let inPts = dir1.path.map(([lat, lng]) => [+lat.toFixed(5), +lng.toFixed(5)]);
    if (r.code === '01Kx') {
      // Prepend the real SRP coastal boulevard stretch right next to SM Seaside
      outPts = [...SRP_SEAFRONT_OUT, ...outPts.slice(12)];
      inPts = [...inPts.slice(0, -4), [10.28186, 123.88339], [10.28046, 123.88232], [10.27862, 123.88134]];
    }

    // Check coastal proximity along resampled route
    const allProj = [...outPts, ...inPts].map(([lat, lng]) => project(lat, lng));
    let nearSea = KNOWN_COASTAL.has(r.code);
    if (!nearSea) {
      const dense = resample(allProj, 60);
      for (let i = 0; i < dense.length - 1; i++) {
        const p = dense[i];
        if (!isLand(p[0], p[1])) {
          nearSea = true;
          break;
        }
        const f = unit(sub(dense[i + 1], p));
        const right = rightOf(f);
        if (!isLand(p[0] + right[0] * 180, p[1] + right[1] * 180)) {
          nearSea = true;
          break;
        }
      }
    }

    const stops = [
      ...dir0.waypoints.map((w) => ({ name: w.name, lat: +w.lat.toFixed(5), lng: +w.lng.toFixed(5), dir: 0 })),
      ...dir1.waypoints.map((w) => ({ name: w.name, lat: +w.lat.toFixed(5), lng: +w.lng.toFixed(5), dir: 1 })),
    ];
    if (r.code === '01Kx') {
      stops.unshift({ name: 'SRP Coastal Seafront (SM Seaside)', lat: 10.28046, lng: 123.88232, dir: 0 });
    }

    const combinedResampled = resample([...outPts, ...inPts].map(([lat, lng]) => project(lat, lng)), 35);
    const seaStart = r.code === '01Kx' ? 0 : findSeaStart(combinedResampled, isLand);

    catalogRoutes.push({
      code: r.code,
      name: r.name,
      type: r.type === 'modern' ? 'modern' : 'traditional',
      coastal: nearSea,
      seaStart,
      stops,
      outbound: outPts,
      inbound: inPts,
    });
  }

  const routesJson = {
    meta: {
      attribution: 'Map data © OpenStreetMap contributors (ODbL). Routes: CashewDevs/lugar-lang (MIT), OSRM.',
      revision: rawRoutes.revision,
      anchor: ANCHOR,
      count: catalogRoutes.length,
    },
    routes: catalogRoutes,
  };
  await writeFile(OUT_ROUTES, JSON.stringify(routesJson));
  console.log(
    `  Wrote cebu-routes.json: ${((await stat(OUT_ROUTES)).size / 1024).toFixed(0)} KB ` +
      `(${catalogRoutes.length} routes, ${catalogRoutes.filter((r) => r.coastal).length} coastal)`,
  );

  console.log('3/3 Pre-baked starter corridors (01Kx + MI-04A)');
  const r01kx = catalogRoutes.find((r) => r.code === '01Kx');
  const rMi04a = catalogRoutes.find((r) => r.code === 'MI-04A');
  const starter01kx = await bakeStarterCorridor(
    '01Kx',
    r01kx.name,
    r01kx.outbound,
    r01kx.inbound,
    r01kx.stops,
    isLand,
    osmBridges,
    true,
  );
  const starterMi04a = await bakeStarterCorridor(
    'MI-04A',
    rMi04a.name,
    rMi04a.outbound,
    rMi04a.inbound,
    rMi04a.stops,
    isLand,
    osmBridges,
    false,
  );
  const starterJson = {
    meta: {
      attribution: 'Map data © OpenStreetMap contributors (ODbL). Routes: lugar-lang (MIT), road detail via OSRM.',
      anchor: ANCHOR,
      defaultRoute: '01Kx',
      buildingFields: ['x', 'z', 'w', 'd', 'rot', 'h', 'kind'],
    },
    corridors: {
      '01Kx': starter01kx,
      'MI-04A': starterMi04a,
    },
  };
  await writeFile(OUT_STARTER, JSON.stringify(starterJson));
  console.log(`  Wrote cebu-starter-01kx.json: ${((await stat(OUT_STARTER)).size / 1024).toFixed(0)} KB`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

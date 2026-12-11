#!/usr/bin/env node
/**
 * Bakes public/data/route42e.json: the 42E Mango Jeep loop (Cebu IT Park ↔
 * Talisay City College) with real OpenStreetMap buildings along it.
 *
 *   npm run bake:route              # reuses scripts/.cache
 *   npm run bake:route -- --refresh # downloads everything again
 *
 * Sources
 *   Route path : CashewDevs/lugar-lang assets/data/routes.json (MIT), code "42E"
 *   Road detail: OSRM public router, used only to fill in the simplified path
 *   Buildings  : © OpenStreetMap contributors (ODbL), via the Overpass API
 *
 * Output coordinates are flat-earth metres anchored at Cebu IT Park:
 * x = east, z = south. The app itself never calls any of these services.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'scripts/.cache');
const OUTPUT = join(ROOT, 'public/data/route42e.json');
const REFRESH = process.argv.includes('--refresh');

const ROUTES_URL = 'https://raw.githubusercontent.com/CashewDevs/lugar-lang/main/assets/data/routes.json';
const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/';
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const HEADERS = { 'User-Agent': 'sakay-route-bake/1.0' };

const ANCHOR = { lat: 10.32983, lng: 123.90566 };
const SAMPLE = 4; // metres between stored path points
const LANE = 2.6; // jeep lane, right of the road centreline (right-hand traffic)
const ROAD_CLEAR = 7.4; // road (±5.4 m) plus a walkable sidewalk
const CORRIDOR = 90;
const TURN_RADIUS = 9;

const DISTRICT_OF = {
  'Cebu IT Park': 'itpark',
  'JY Square Mall': 'uptown',
  'University of the Philippines Cebu': 'uptown',
  'Escario – Gorordo': 'uptown',
  'Escario Street': 'capitol',
  'Cebu Provincial Capitol': 'capitol',
  'M. Velez Street': 'capitol',
  Banawa: 'banawa',
  'Salvador Extension': 'banawa',
  'Punta Princesa': 'labangon',
  Basak: 'south_highway',
  Bulacao: 'south_highway',
  'Tabunok, Talisay': 'tabunok',
  'San Isidro, Talisay': 'tabunok',
  'Dumlog, Talisay': 'talisay',
  'Talisay City College': 'talisay',
};
const SHORT = {
  'Cebu IT Park': 'Cebu IT Park',
  'JY Square Mall': 'JY Square',
  'University of the Philippines Cebu': 'UP Cebu',
  'Escario – Gorordo': 'Escario–Gorordo',
  'Escario Street': 'Escario',
  'Cebu Provincial Capitol': 'Capitol',
  'M. Velez Street': 'M. Velez',
  Banawa: 'Banawa',
  'Salvador Extension': 'Salvador Ext.',
  'Punta Princesa': 'Punta Princesa',
  Basak: 'Basak',
  Bulacao: 'Bulacao',
  'Tabunok, Talisay': 'Tabunok',
  'San Isidro, Talisay': 'San Isidro',
  'Dumlog, Talisay': 'Dumlog',
  'Talisay City College': 'Talisay City College',
};

/** Real positions of the built landmarks (OpenStreetMap). */
const LANDMARK_SITES = [
  { type: 'jysquare', lat: 10.33028, lng: 123.8986, w: 56, d: 20 },
  { type: 'upcebu', lat: 10.32263, lng: 123.89878, w: 0, d: 0 },
  { type: 'capitol', lat: 10.31688, lng: 123.89064, w: 64, d: 24 },
  { type: 'tcc', lat: 10.243, lng: 123.84803, w: 44, d: 14 },
];
/*
 * OSM's "Tabunok Flyover" (way 210007042) runs 120–250 m west of the source 42E
 * path, out of sight from the jeep, so the game spans one across the path instead.
 */
const FLYOVER_SPAN = 120;
/** Golden-hour sun relative to the departure heading (`MOODS.golden.sunAzimuth`). */
const OPENING_SUN = 71;

// --- small geometry kit ------------------------------------------------------

const RAD = Math.PI / 180;
const EARTH = 6371008.8;
const project = (lat, lng) => [
  (lng - ANCHOR.lng) * RAD * Math.cos(ANCHOR.lat * RAD) * EARTH,
  -(lat - ANCHOR.lat) * RAD * EARTH,
];
const unproject = ([x, z]) => [
  +(ANCHOR.lat - z / EARTH / RAD).toFixed(6),
  +(ANCHOR.lng + x / (EARTH * Math.cos(ANCHOR.lat * RAD)) / RAD).toFixed(6),
];
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const unit = (v) => {
  const l = Math.hypot(v[0], v[1]) || 1;
  return [v[0] / l, v[1] / l];
};
/** Right-hand normal of a forward vector (x east, z south). */
const rightOf = (f) => [-f[1], f[0]];
const turnAngle = (a, b, c) => {
  const h1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const h2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
  return Math.atan2(Math.sin(h2 - h1), Math.cos(h2 - h1));
};
const lengthOf = (line) => line.reduce((sum, p, i) => (i ? sum + dist(p, line[i - 1]) : 0), 0);

function despike(line) {
  const out = line.filter((p, i) => !i || dist(p, line[i - 1]) > 0.5);
  for (let i = 1; i < out.length - 1; ) {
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

/** Cuts short out-and-back spurs left by snapping a via point onto a side road. */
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
    // Open lines shrink the kernel near their ends so endpoints stay put.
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

function bezier(a, b, c, d, steps = 40) {
  return Array.from({ length: steps - 1 }, (_, i) => {
    const t = (i + 1) / steps;
    const u = 1 - t;
    return [0, 1].map((k) => u ** 3 * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t ** 3 * d[k]);
  });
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

// --- polite, cached downloading ----------------------------------------------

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

async function getJson(url, options = {}, timeout = 60000) {
  const response = await fetch(url, { ...options, headers: HEADERS, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  // Overpass reports timeouts inside a 200 response.
  if (data.remark && /error|timed out/i.test(data.remark)) throw new Error(data.remark);
  return data;
}

/**
 * The public servers are shared and often at capacity; they ask clients to back
 * off exponentially, so we do, and pause between successful requests too.
 */
async function overpass(query) {
  const name = `overpass-${createHash('sha1').update(query).digest('hex').slice(0, 16)}.json`;
  return cached(name, async () => {
    let lastError;
    let wait = 5000;
    for (let attempt = 0; attempt < 12; attempt++) {
      // The main instance first; try a mirror on every third attempt.
      const url = attempt % 3 === 2 ? OVERPASS[1 + (Math.floor(attempt / 3) % 2)] : OVERPASS[0];
      try {
        const data = await getJson(url, { method: 'POST', body: new URLSearchParams({ data: query }) }, 90000);
        await sleep(4000);
        return data;
      } catch (error) {
        lastError = error;
        console.warn(`    ${new URL(url).host}: ${error.message.slice(0, 60)} (retry in ${wait / 1000}s)`);
        await sleep(wait);
        wait = Math.min(wait * 2, 90000);
      }
    }
    throw new Error(`Overpass unavailable: ${lastError?.message}`);
  });
}

// --- route -------------------------------------------------------------------

/**
 * The published path is simplified (segments up to 1.3 km). OSRM fills in the
 * road shape between the same points; where it would detour around a one-way
 * street, the published straight segment is kept instead.
 */
async function densify(direction) {
  const coords = direction.path.map(([lat, lng]) => `${lng},${lat}`).join(';');
  const result = await cached(`osrm-${direction.id}.json`, () =>
    getJson(`${OSRM_URL}${coords}?overview=false&geometries=geojson&steps=true&continue_straight=false`),
  );
  if (result.code !== 'Ok') throw new Error(`OSRM: ${result.code}`);

  const line = [project(...direction.path[0])];
  const streets = [];
  let kept = 0;
  result.routes[0].legs.forEach((leg, i) => {
    const a = project(...direction.path[i]);
    const b = project(...direction.path[i + 1]);
    const chord = dist(a, b);
    if (leg.distance <= Math.max(chord * 1.25, chord + 60)) {
      for (const step of leg.steps) {
        const points = step.geometry.coordinates.map(([lng, lat]) => project(lat, lng));
        if (step.name && points.length > 1) streets.push({ at: points[0], name: step.name });
        line.push(...points);
      }
    } else kept++;
    line.push(b);
  });
  console.log(`  ${direction.id}: ${line.length} points, ${(lengthOf(line) / 1000).toFixed(2)} km, ${kept} straight legs kept`);

  // Rounding σ = 11 m gives street corners a radius a jeepney can actually steer.
  const centre = gaussian(removeSpurs(resample(despike(line), 2)), 5.5);
  return { centre, streets };
}

/**
 * Right–left–right arcs of equal radius that reverse direction and end `width`
 * metres to the left, which a plain semicircle that tight cannot do.
 */
function turningBulb(from, forward, to) {
  const right = rightOf(forward);
  const width = (from[0] - to[0]) * right[0] + (from[1] - to[1]) * right[1];
  const swing = Math.acos(Math.min(1, (width / (2 * TURN_RADIUS) + 1) / 2));
  const arcs = [
    [swing, 1],
    [Math.PI + 2 * swing, -1],
    [swing, 1],
  ];
  const points = [];
  let heading = Math.atan2(forward[1], forward[0]);
  let p = from;
  for (const [angle, sense] of arcs) {
    const steps = Math.ceil((angle * TURN_RADIUS) / 2);
    for (let i = 0; i < steps; i++) {
      const turn = (angle / steps) * sense; // positive turns right in (x, z)
      const chord = (angle / steps) * TURN_RADIUS;
      p = add(p, [Math.cos(heading + turn / 2), Math.sin(heading + turn / 2)], chord);
      heading += turn;
      points.push(p);
    }
  }
  // Spread any leftover mismatch with the return lane along the whole manoeuvre.
  const error = sub(to, points.at(-1));
  return points.slice(0, -1).map((q, i) => add(q, error, (i + 1) / points.length));
}

/** Joins both directions into one closed lane path with real turnarounds. */
function buildLoop(outbound, inbound) {
  let out = offsetRight(outbound, LANE);
  let back = offsetRight(inbound, LANE);

  // Talisay City College: a light-bulb U-turn onto the return lane.
  out = out.slice(0, -7);
  back = back.slice(7);
  const turn = turningBulb(out.at(-1), tangentAt(out, out.length - 1), back[0]);

  // Cebu IT Park: the return passes the start, so cut there and curve into it.
  let nearest = back.length - 1;
  for (let i = back.length - 1; i > back.length - 100; i--) {
    if (dist(back[i], out[0]) < dist(back[nearest], out[0])) nearest = i;
  }
  back = back.slice(0, nearest - 11);
  out = out.slice(9);
  const c = back.at(-1);
  const d = out[0];
  const reach = dist(c, d) * 0.55;
  const close = bezier(c, add(c, tangentAt(back, back.length - 1), reach), add(d, tangentAt(out, 0), -reach), d);

  const joined = [...out, ...turn, ...back, ...close];
  const apex = turn[Math.floor(turn.length / 2)];

  const path = resample(gaussian(resample(joined, 2, true), 2, true), SAMPLE, true);
  let turnIndex = 0;
  for (let i = 1; i < path.length; i++) if (dist(path[i], apex) < dist(path[turnIndex], apex)) turnIndex = i;
  return { path, turnIndex };
}

function curvatureStats(path, step) {
  const n = path.length;
  let max = 0;
  let jump = 0;
  let previous = 0;
  for (let i = 0; i <= n; i++) {
    const k = turnAngle(path[(i - 1 + n) % n], path[i % n], path[(i + 1) % n]) / step;
    if (i) jump = Math.max(jump, Math.abs(k - previous));
    previous = k;
    max = Math.max(max, Math.abs(k));
  }
  return { max, jump };
}

// --- buildings ---------------------------------------------------------------

/** Smallest rectangle around a footprint, tested along each hull edge. */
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
      // three.js: a box rotated by `rot` about Y has its +X along (cos, -sin).
      best = { area, x: centre[0], z: centre[1], w: u1 - u0, d: v1 - v0, rot: Math.atan2(-axis[1], axis[0]) };
    }
  }
  return best;
}

/** Does any centreline point fall inside the rectangle grown by `margin`? */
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

/** Shrinks a prism until it stands clear of every road, or returns null. */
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

/** Tagged height where OSM has it, otherwise a district-typical guess. */
function heightAndKind(tags, district, area, id) {
  const r = hash01(id % 100003);
  const tagged = parseFloat(tags.height) || parseFloat(tags['building:levels']) * 3.2 || 0;
  const between = (a, b) => a + r * (b - a);
  let h;
  if (district === 'itpark') h = area > 550 ? between(30, 62) : area > 180 ? between(12, 24) : between(5, 10);
  else if (district === 'uptown' || district === 'capitol') {
    h = area > 600 ? between(11, 24) : area > 120 ? between(7, 13) : between(3.5, 7);
  } else if (district === 'banawa' || district === 'labangon') h = area > 90 ? between(5.5, 9.6) : between(3.2, 6.4);
  else h = area > 400 ? between(6, 11) : area > 80 ? between(4.5, 8.5) : between(3, 5.5);
  if (tagged > 2) h = Math.min(tagged, 160);

  let kind = 0; // concrete shopfront
  if (h >= 24 || (district === 'itpark' && h >= 12) || tags.building === 'office') kind = 2; // glass
  else if (h >= 10 || ['apartments', 'commercial', 'hotel', 'university', 'school'].includes(tags.building)) kind = 1;
  return { h, kind };
}

// --- main --------------------------------------------------------------------

async function main() {
  await mkdir(CACHE, { recursive: true });
  await mkdir(dirname(OUTPUT), { recursive: true });

  console.log('Route');
  const routes = await cached('routes.json', () => getJson(ROUTES_URL));
  const route = routes.routes.find((r) => r.code === '42E');
  if (!route) throw new Error('Route 42E not found');
  const direction = (id) => route.directions.find((d) => d.id === id);
  const outbound = await densify(direction('42E-talisay'));
  const inbound = await densify(direction('42E-itpark'));
  const { path, turnIndex } = buildLoop(outbound.centre, inbound.centre);
  const length = lengthOf([...path, path[0]]);
  const step = length / path.length;
  const stats = curvatureStats(path, step);
  console.log(
    `  loop ${(length / 1000).toFixed(2)} km, ${path.length} samples, tightest radius ${(1 / stats.max).toFixed(1)} m, ` +
      `largest curvature step ${stats.jump.toFixed(3)} /m`,
  );

  /** Nearest sample inside [from, to). */
  const nearestIndex = (p, from, to) => {
    let best = from;
    for (let i = from; i < to; i++) if (dist(path[i], p) < dist(path[best], p)) best = i;
    return best;
  };
  /** Like nearestIndex, but takes the first pass so repeated roads stay in order. */
  const nextIndex = (p, from, to) => {
    const best = nearestIndex(p, from, to);
    const close = dist(path[best], p) + 25;
    let i = from;
    while (i < to - 1 && dist(path[i], p) > close) i++;
    while (i < to - 1 && dist(path[i + 1], p) < dist(path[i], p)) i++;
    return i;
  };

  const sides = [
    { dir: 'talisay', data: outbound, source: direction('42E-talisay'), from: 0, to: turnIndex + 1 },
    { dir: 'itpark', data: inbound, source: direction('42E-itpark'), from: turnIndex, to: path.length },
  ];
  const landmarks = [];
  const streets = [];
  for (const side of sides) {
    let cursor = side.from;
    side.source.waypoints.forEach((w, i) => {
      const last = i === side.source.waypoints.length - 1;
      // Both terminals belong to the leg they start, never the one they end.
      if (last) return;
      const index = i === 0 ? side.from : nextIndex(project(w.lat, w.lng), cursor, side.to);
      cursor = index;
      landmarks.push({
        id: `${side.dir}-${landmarks.length}`,
        name: w.name,
        short: SHORT[w.name] ?? w.name,
        district: DISTRICT_OF[w.name] ?? 'uptown',
        dir: side.dir,
        s: +(index * step).toFixed(1),
      });
    });
    let at = side.from;
    for (const street of side.data.streets) {
      const index = nextIndex(street.at, at, side.to);
      at = index;
      if (streets.at(-1)?.name !== street.name) streets.push({ s: Math.round(index * step), name: street.name });
    }
  }

  const districtAt = (index) => {
    const s = index * step;
    let district = landmarks[0].district;
    for (const mark of landmarks) if (mark.s <= s) district = mark.district;
    return district;
  };

  // Road centreline = lane path shifted back to the left.
  const roads = new Grid(24);
  const centreline = resample(offsetRight([...path, path[0]], -LANE), 2);
  for (const p of centreline) roads.insert(p, p);
  const stations = new Grid(100);
  path.forEach((p, i) => stations.insert(p, i));
  const nearestStation = (p) => {
    let best = -1;
    let bestDistance = Infinity;
    stations.query(p, 160, (i) => {
      const d = dist(path[i], p);
      if (d < bestDistance) {
        best = i;
        bestDistance = d;
      }
    });
    return { index: best, distance: bestDistance };
  };

  console.log('Landmarks and flyover');
  const features = LANDMARK_SITES.map((site) => {
    let p = project(site.lat, site.lng);
    const { index } = nearestStation(p);
    const road = add(path[index], rightOf(tangentAt(path, index)), -LANE);
    let away = unit(sub(p, road));
    if (dist(p, road) < 1) away = rightOf(tangentAt(path, index));
    // Face the road, and step back far enough to stand clear of it.
    const rot = Math.atan2(-away[0], -away[1]);
    let box = { x: p[0], z: p[1], w: site.w, d: site.d, rot };
    for (let i = 0; site.w && i < 80 && blocksRoad(box, roads, ROAD_CLEAR + 2); i++) {
      p = add(p, away, 1);
      box = { ...box, x: p[0], z: p[1] };
    }
    return { type: site.type, x: +box.x.toFixed(1), z: +box.z.toFixed(1), rot: +rot.toFixed(2), w: site.w, d: site.d };
  });

  // The Capitol is set well back, so its landmark is where the jeep comes abeam of it.
  const capitol = features.find((f) => f.type === 'capitol');
  for (const side of sides) {
    const mark = landmarks.find((m) => m.dir === side.dir && m.short === 'Capitol');
    mark.s = +(nearestIndex([capitol.x, capitol.z], side.from, side.to) * step).toFixed(1);
  }

  const tabunok = Math.round(landmarks.find((m) => m.dir === 'talisay' && m.short === 'Tabunok').s / step);
  const across = rightOf(tangentAt(path, tabunok));
  const crossing = add(path[tabunok], across, -LANE);
  const flyover = [-1, 1].map((end) => add(crossing, across, (end * FLYOVER_SPAN) / 2).map((v) => +v.toFixed(1)));

  // Keep a low skyline between the departing jeep and the setting sun.
  const forward = unit(sub(path[1], path.at(-1)));
  const bearing = Math.atan2(forward[0], -forward[1]) + (OPENING_SUN * Math.PI) / 180;
  const sunward = [Math.sin(bearing), -Math.cos(bearing)];
  const sightline = (box) => {
    const cos = Math.cos(box.rot);
    const sin = Math.sin(box.rot);
    let nearest = Infinity;
    for (let i = 0; i * step <= 130; i++) {
      for (let t = 4; t < Math.min(nearest, 130); t += 2) {
        const [x, z] = add(path[i], sunward, t);
        const dx = x - box.x;
        const dz = z - box.z;
        if (Math.abs(dx * cos - dz * sin) < box.w / 2 + 1 && Math.abs(dx * sin + dz * cos) < box.d / 2 + 1) nearest = t;
      }
    }
    // Tallest roof that still lets the 12.5° sun reach the windows.
    return nearest === Infinity ? Infinity : Math.max(4, 1.4 + Math.tan((12.5 * Math.PI) / 180) * nearest);
  };

  console.log('Buildings');
  // Query only stretches not already covered (the two directions share most roads).
  const covered = new Grid(40);
  const runs = [];
  let run = [];
  const probes = [...resample(outbound.centre, 24), ...resample(inbound.centre, 24)];
  for (let i = 0; i < probes.length; i++) {
    const p = probes[i];
    let seen = false;
    covered.query(p, 30, (q) => {
      if (dist(p, q) < 30) seen = true;
    });
    if (!seen) run.push(p);
    if ((seen && run.length) || run.length >= 64) {
      runs.push(run);
      run = seen ? [] : [p];
    }
    // Mark coverage a little behind the cursor so a run doesn't hide itself.
    if (i >= 3) covered.insert(probes[i - 3], probes[i - 3]);
  }
  if (run.length) runs.push(run);

  const ways = new Map();
  for (let i = 0; i < runs.length; i++) {
    let points = runs[i];
    if (points.length === 1) points = [points[0], add(points[0], [1, 1])];
    const line = points.map((p) => unproject(p).join(',')).join(',');
    const data = await overpass(`[out:json][timeout:60];way["building"](around:${CORRIDOR},${line});out geom qt;`);
    for (const way of data.elements) ways.set(way.id, way);
    process.stdout.write(`\r  tile ${i + 1}/${runs.length}: ${ways.size} footprints`);
  }
  process.stdout.write('\n');

  const buildings = [];
  let dropped = 0;
  let shrunk = 0;
  for (const way of [...ways.values()].sort((a, b) => a.id - b.id)) {
    if (!way.geometry || way.geometry.length < 4) continue;
    const points = way.geometry.map((g) => project(g.lat, g.lon));
    const box = orientedBox(points);
    if (!box || box.w * box.d < 14) continue;
    // The built landmarks replace whatever OSM has on their plots.
    const replaced = features.some((f) => f.w && dist([box.x, box.z], [f.x, f.z]) < f.w * 0.55);
    if (replaced) continue;
    const { index, distance } = nearestStation([box.x, box.z]);
    if (index < 0 || distance > CORRIDOR + 40) continue;
    const clear = clearOfRoad(box, roads);
    if (!clear) {
      dropped++;
      continue;
    }
    if (clear.w < box.w) shrunk++;
    const { h, kind } = heightAndKind(way.tags ?? {}, districtAt(index), box.w * box.d, way.id);
    buildings.push(
      +clear.x.toFixed(1),
      +clear.z.toFixed(1),
      +clear.w.toFixed(1),
      +clear.d.toFixed(1),
      +clear.rot.toFixed(2),
      +Math.min(h, sightline(clear)).toFixed(1),
      kind,
    );
  }
  const count = buildings.length / 7;
  console.log(`  ${count} prisms (${shrunk} narrowed to clear the road, ${dropped} dropped)`);

  const baked = {
    meta: {
      route: '42E',
      name: route.name,
      attribution: 'Map data © OpenStreetMap contributors (ODbL). Route path: lugar-lang (MIT), road detail via OSRM.',
      routeRevision: routes.revision,
      anchor: ANCHOR,
      length: +length.toFixed(1),
      step: +step.toFixed(5),
      laneOffset: LANE,
      turnaround: +(turnIndex * step).toFixed(1),
      buildingFields: ['x', 'z', 'w', 'd', 'rot', 'h', 'kind'],
    },
    path: path.flatMap((p) => [+p[0].toFixed(1), +p[1].toFixed(1)]),
    landmarks,
    streets,
    features,
    flyover,
    buildings,
  };
  await writeFile(OUTPUT, JSON.stringify(baked));
  const { size } = await stat(OUTPUT);
  console.log(`Wrote ${OUTPUT.replace(`${ROOT}/`, '')}: ${(size / 1024).toFixed(0)} KB`);
  console.log(`  ${landmarks.length} landmarks, ${streets.length} street labels, ${count} buildings, ${(length / 1000).toFixed(2)} km`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

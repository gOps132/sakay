import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { clamp, damp, pick, randRange } from '../engine/Spring';
import { createRoutePose, type ActiveRoute, type CebuCoast } from '../route/CebuRouteEngine';
import { InstancePool } from './city/InstancePool';
import { LATERAL } from './city/RoadRibbon';
import type { CityStreamer } from './CityStreamer';
import { CABIN } from './layout';
import { createRimMaterial } from './materials';

const ROAD = CABIN.road;
const BEHIND = 80;
const AHEAD = 220;
/** Only traffic and walkers this close cast shadows. */
const SHADOW_RANGE = 55;
/** Past this, walkers become still silhouettes without swinging limbs. */
const SILHOUETTE_RANGE = 75;
/** Casters this far down-sun of the cabin cannot shade it. */
const SHADOW_BEHIND = 6;

/** What the current frame can actually see. */
export interface StreetView {
  frustum: THREE.Frustum;
  sunDir: THREE.Vector3;
}

interface WalkerPools {
  torsos: InstancePool;
  heads: InstancePool;
  legs: InstancePool;
  arms: InstancePool;
}

export interface StreetStats {
  /** Drawn this frame, either on screen or shading the cabin. */
  vehicles: number;
  walkers: number;
}

type VehicleKind = 'car' | 'taxi' | 'motorbike' | 'truck' | 'jeepney' | 'oldjeepney';
type Lane = 'oncoming' | 'overtaking' | 'leading';

interface Vehicle {
  kind: VehicleKind;
  lane: Lane;
  s: number;
  lateral: number;
  /** Preferred speed, m/s. */
  speed: number;
  /** Speed actually driven last frame, m/s. */
  pace: number;
  color: THREE.Color;
}

interface Walker {
  s: number;
  lateral: number;
  /** +1 walks with the route, -1 against, 0 stands waiting. */
  heading: number;
  speed: number;
  phase: number;
  height: number;
  shirt: THREE.Color;
  pants: THREE.Color;
  skin: THREE.Color;
  /** 0..1 raised hand, hailing the jeep. */
  hail: number;
  hailer: boolean;
}

export interface StreetLook {
  streetlight: number;
  rain: number;
}

const color = (hex: string) => new THREE.Color(hex);
const CAR_PAINT = ['#d9d4c7', '#8a2f2a', '#2f4a6b', '#4a5a50', '#b8bcc0', '#2b2b2f', '#c9a23c'].map(color);
const JEEP_PAINT = ['#e8e4da', '#2f6fae', '#c8402f', '#2f8a63', '#e0a526'].map(color);
const SHIRTS = ['#e9e4da', '#7f9bb8', '#8ea58c', '#c2745a', '#d3a24a', '#3b3d45', '#d9a0a0', '#2f4468', '#5f8f8b'].map(color);
const PANTS = ['#2c3446', '#41506b', '#6b6258', '#2a2a2e', '#a89a80'].map(color);
const SKIN = ['#b9805a', '#a56c48', '#c9936b', '#8f5a3c', '#d3a47c'].map(color);
const WHITE = color('#ffffff');

const WALKERS = 70;
const BASE_TRAFFIC_COUNT = 14;
/** Preallocated 2× fleet so Traffic Density (0.00–2.00) scales smoothly with zero GPU reallocations. */
const FLEET: [VehicleKind, Lane][] = [
  ['car', 'oncoming'],
  ['motorbike', 'oncoming'],
  ['jeepney', 'oncoming'],
  ['taxi', 'oncoming'],
  ['truck', 'oncoming'],
  ['motorbike', 'oncoming'],
  ['oldjeepney', 'oncoming'],
  ['car', 'oncoming'],
  ['taxi', 'oncoming'],
  ['motorbike', 'overtaking'],
  ['motorbike', 'overtaking'],
  ['car', 'overtaking'],
  ['motorbike', 'overtaking'],
  ['jeepney', 'leading'],
  // Second half (activated when Traffic Density > 1.00)
  ['car', 'oncoming'],
  ['taxi', 'oncoming'],
  ['motorbike', 'oncoming'],
  ['jeepney', 'oncoming'],
  ['motorbike', 'overtaking'],
  ['car', 'overtaking'],
  ['oldjeepney', 'oncoming'],
  ['truck', 'oncoming'],
  ['motorbike', 'oncoming'],
  ['taxi', 'oncoming'],
  ['car', 'oncoming'],
  ['motorbike', 'overtaking'],
  ['car', 'oncoming'],
  ['jeepney', 'oncoming'],
];

const LENGTH: Record<VehicleKind, number> = { car: 3.9, taxi: 3.9, motorbike: 1.9, truck: 6, jeepney: 6, oldjeepney: 5.6 };

/** Cars, motorbikes, trucks, other jeepneys and people on the sidewalks of 42E. */
export class StreetLife {
  private readonly group = new THREE.Group();
  private readonly vehicles: Vehicle[] = [];
  private readonly walkers: Walker[] = [];
  /** [casting, not casting] */
  private readonly bodies = [new Map<VehicleKind, InstancePool>(), new Map<VehicleKind, InstancePool>()] as const;
  private readonly lamps = new Map<VehicleKind, InstancePool>();
  private readonly beams: InstancePool;
  /** [casting, not casting] */
  private readonly people: [WalkerPools, WalkerPools];
  private readonly silhouettes: { torsos: InstancePool; heads: InstancePool; stance: InstancePool };
  private readonly pools: InstancePool[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly counts: StreetStats = { vehicles: 0, walkers: 0 };
  private readonly sphere = new THREE.Sphere();
  private readonly lampMaterial = new THREE.MeshBasicMaterial({ vertexColors: true });
  private readonly beamMaterial: THREE.MeshBasicMaterial;
  private readonly sweep = new THREE.PointLight('#ffeccc', 0, 11, 1.4);
  private readonly pose = createRoutePose();
  private readonly scratch = new THREE.Vector3();
  private route: ActiveRoute;
  private trafficDensity = 1.0;
  private time = 0;

  constructor(
    route: ActiveRoute,
    private readonly city: CityStreamer,
    private readonly coast: CebuCoast,
  ) {
    this.route = route;
    city.content.add(this.group);
    city.group.add(this.sweep);

    const geometry = <T extends THREE.BufferGeometry>(g: T): T => (this.geometries.push(g), g);
    const pool = (g: THREE.BufferGeometry, material: THREE.Material, capacity: number, castShadow = false) => {
      const made = new InstancePool(this.group, g, material, capacity, { castShadow });
      this.pools.push(made);
      return made;
    };

    const paint = createRimMaterial({ vertexColors: true, roughness: 0.4, metalness: 0.25 }, 0.5);
    for (const kind of ['car', 'taxi', 'motorbike', 'truck', 'jeepney', 'oldjeepney'] as const) {
      const { body, lights } = vehicleGeometry(kind);
      geometry(body);
      geometry(lights);
      const capacity = FLEET.filter(([k]) => k === kind).length;
      this.bodies[0].set(kind, pool(body, paint, capacity, true));
      this.bodies[1].set(kind, pool(body, paint, capacity));
      this.lamps.set(kind, pool(lights, this.lampMaterial, capacity));
    }
    this.beamMaterial = new THREE.MeshBasicMaterial({
      color: '#ffe9bd',
      map: beamTexture(),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.beams = pool(geometry(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2)), this.beamMaterial, FLEET.length);

    const clay = createRimMaterial({ color: '#ffffff', roughness: 0.75 }, 0.8);
    this.materials.push(paint, this.lampMaterial, this.beamMaterial, clay);
    const torso = geometry(new THREE.CapsuleGeometry(0.17, 0.36, 6, 16).scale(1, 1, 0.7));
    const head = geometry(new THREE.SphereGeometry(0.115, 18, 14).scale(0.94, 1.08, 1));
    // Limbs hang from their pivot so a pitch swings them naturally.
    const leg = geometry(new THREE.CapsuleGeometry(0.068, 0.68, 4, 10).translate(0, -0.4, 0));
    const arm = geometry(new THREE.CapsuleGeometry(0.043, 0.47, 4, 8).translate(0, -0.27, 0));
    const walkerPools = (casts: boolean): WalkerPools => ({
      torsos: pool(torso, clay, WALKERS, casts),
      heads: pool(head, clay, WALKERS, casts),
      legs: pool(leg, clay, WALKERS * 2, casts),
      arms: pool(arm, clay, WALKERS * 2),
    });
    this.people = [walkerPools(true), walkerPools(false)];
    this.silhouettes = {
      torsos: pool(geometry(new THREE.CapsuleGeometry(0.19, 0.34, 2, 6).scale(1, 1, 0.7)), clay, WALKERS),
      heads: pool(geometry(new THREE.SphereGeometry(0.115, 6, 5)), clay, WALKERS),
      stance: pool(geometry(new THREE.CylinderGeometry(0.13, 0.1, 0.82, 6).scale(1, 1, 0.6).translate(0, -0.41, 0)), clay, WALKERS),
    };

    for (const [kind, lane] of FLEET) {
      this.vehicles.push({
        kind,
        lane,
        s: 0,
        lateral: 0,
        speed: 6,
        pace: 6,
        color:
          kind === 'taxi' || kind === 'truck'
            ? WHITE
            : kind === 'jeepney' || kind === 'oldjeepney'
              ? pick(JEEP_PAINT)
              : pick(CAR_PAINT),
      });
    }
    for (let i = 0; i < WALKERS; i++) {
      this.walkers.push({
        s: 0,
        lateral: 0,
        heading: 1,
        speed: 1,
        phase: Math.random() * 10,
        height: randRange(0.9, 1.05),
        shirt: pick(SHIRTS),
        pants: pick(PANTS),
        skin: pick(SKIN),
        hail: 0,
        hailer: false,
      });
    }
  }

  /** Switches to a new Cebu route cleanly with zero GPU allocations. */
  setRoute(route: ActiveRoute, s: number): void {
    this.route = route;
    this.populate(s);
  }

  /** Traffic density multiplier: 0.00 (empty roads) to 2.00 (busy rush hour). */
  get traffic(): number {
    return this.trafficDensity;
  }

  setTraffic(value: number): void {
    this.trafficDensity = clamp(Number.isFinite(value) ? value : 1, 0, 2);
  }

  /** Scatter everyone afresh around `s` (start-up and route jumps). */
  populate(s: number): void {
    this.vehicles.forEach((v, i) => {
      this.spawnVehicle(v, s, true, i);
    });
    this.walkers.forEach((w, i) => this.spawnWalker(w, s, randRange(-BEHIND, AHEAD), i));
  }

  update(dt: number, physics: JeepPhysics, look: StreetLook, view: StreetView): void {
    this.time += dt;
    this.counts.vehicles = this.counts.walkers = 0;
    for (const pool of this.pools) pool.begin();
    this.updateVehicles(dt, physics, look, view);
    this.updateWalkers(dt, physics, view);
    for (const pool of this.pools) pool.commit();
  }

  get stats(): Readonly<StreetStats> {
    return this.counts;
  }

  get instancePools(): readonly InstancePool[] {
    return this.pools;
  }

  dispose(): void {
    for (const pool of this.pools) pool.dispose();
    for (const geometry of this.geometries) geometry.dispose();
    this.beamMaterial.map?.dispose();
    for (const material of this.materials) material.dispose();
    this.group.removeFromParent();
    this.sweep.removeFromParent();
  }

  /** True when a cabin-space sphere touches the camera frustum. */
  private onScreen(x: number, z: number, radius: number, view: StreetView): boolean {
    this.sphere.center.set(x, ROAD + 1.2, z);
    // The street rolls and pitches with the suspension, more so far away.
    this.sphere.radius = radius + Math.hypot(x, z) * 0.03;
    return view.frustum.intersectsSphere(this.sphere);
  }

  private canShade(x: number, z: number, view: StreetView): boolean {
    const { x: sx, z: sz } = view.sunDir;
    return Math.hypot(x, z) < SHADOW_RANGE && (x * sx + z * sz) / (Math.hypot(sx, sz) || 1) > -SHADOW_BEHIND;
  }

  /** Counts by kind of what is currently on the road (for diagnostics). */
  census(s: number): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const v of this.vehicles) counts[v.kind] = (counts[v.kind] ?? 0) + 1;
    counts.walkersNear = this.walkers.filter((w) => Math.abs(this.route.delta(s, w.s)) < 80).length;
    return counts;
  }

  private spawnVehicle(v: Vehicle, jeepS: number, anywhere: boolean, index: number): void {
    const wrap = (ds: number) => this.route.wrap(jeepS + ds);
    if (v.lane === 'oncoming') {
      v.lateral = v.kind === 'motorbike' ? randRange(-5.2, -4.4) : randRange(-6.3, -5.9);
      v.speed = v.kind === 'truck' ? randRange(4, 6) : randRange(5, 9);
      // Spread the opening line-up evenly; later arrivals appear far ahead.
      v.s = wrap(anywhere ? -40 + index * 28 + randRange(0, 14) : AHEAD - randRange(0, 60));
      if (!anywhere) this.makeRoom(v, jeepS, AHEAD - 90, AHEAD);
    } else if (v.lane === 'overtaking') {
      v.lateral = v.kind === 'motorbike' ? randRange(-2.6, -2.1) : -3.3;
      v.speed = randRange(8.5, 12);
      v.s = wrap(anywhere ? randRange(-BEHIND, 90) : -randRange(40, BEHIND - 2));
      this.makeRoom(v, jeepS, anywhere ? -BEHIND : 2 - BEHIND, anywhere ? 90 : -40);
    } else {
      v.lateral = 0;
      v.speed = 7;
      v.s = wrap(randRange(24, 40));
    }
  }

  private updateVehicles(dt: number, physics: JeepPhysics, look: StreetLook, view: StreetView): void {
    const night = clamp(look.streetlight, 0, 1);
    // Overdriven lamps are what bloom and astigmatism pick up.
    this.lampMaterial.color.setScalar(0.7 + night * 7);
    this.beamMaterial.opacity = night * 0.45;

    let closest = Infinity;
    const { x: ox, y: oz } = this.city.origin;
    const activeCount = Math.min(this.vehicles.length, Math.round(BASE_TRAFFIC_COUNT * this.trafficDensity));
    for (let vi = 0; vi < activeCount; vi++) {
      const v = this.vehicles[vi]!;
      const corner = this.route.kappaAt(v.s);
      const limit = Math.abs(corner) > 1e-3 ? Math.sqrt(2 / Math.abs(corner)) : Infinity;
      let speed = Math.min(v.speed, limit);
      let ds = this.route.delta(physics.s, v.s);

      const travel = v.lane === 'oncoming' ? -1 : 1;
      if (v.lane === 'leading') {
        // Rides ahead of us, holding a polite gap.
        speed = clamp(physics.speed + (30 - ds) * 0.25, 0, 11);
      } else if (v.lane === 'overtaking') {
        speed = Math.max(speed, physics.speed + 2.5);
      }
      speed = Math.min(speed, this.following(v, travel, activeCount));
      v.pace = speed;
      v.s = this.route.wrap(v.s + travel * speed * dt);

      ds = this.route.delta(physics.s, v.s);
      if (ds < -BEHIND || ds > AHEAD) {
        this.spawnVehicle(v, physics.s, false, 0);
        ds = this.route.delta(physics.s, v.s);
      }

      const pose = this.route.offset(v.s, v.lateral, this.pose);
      const forward = v.lane !== 'oncoming';
      // Models face +Z; a compass heading ψ is a yaw of π − ψ.
      const yaw = Math.PI - pose.heading + (forward ? 0 : Math.PI);
      // Match bridge elevation & road slope smoothly as vehicles climb/descend arches.
      const slopePitch = -pose.slope * (forward ? 1 : -1);
      const turnRate = (forward ? corner : -corner) * speed * speed;
      const lean = v.kind === 'motorbike' ? clamp(turnRate / 9.8, -0.4, 0.4) : 0;
      const bounce = Math.sin(this.time * 9 + v.speed * 7) * 0.008 * Math.min(1, speed);
      const x = pose.x - ox;
      const y = ROAD + pose.y + bounce;
      const z = pose.z - oz;
      const cabin = this.city.toCabin(pose.x, pose.z, this.scratch);
      const casts = this.canShade(cabin.x, cabin.z, view);
      const seen = this.onScreen(cabin.x, cabin.z, LENGTH[v.kind] / 2 + (night > 0.05 ? 9 : 2), view);
      if (seen || casts) {
        this.counts.vehicles++;
        this.bodies[casts ? 0 : 1].get(v.kind)!.add(x, y, z, 1, 1, 1, yaw, v.color, slopePitch, lean);
        this.lamps.get(v.kind)!.add(x, y, z, 1, 1, 1, yaw, WHITE, slopePitch, lean);
        if (night > 0.05) {
          const reach = LENGTH[v.kind] / 2 + 4;
          this.beams.add(
            x + Math.sin(yaw) * reach,
            ROAD + pose.y + 0.03,
            z + Math.cos(yaw) * reach,
            v.kind === 'motorbike' ? 1.1 : 2.2,
            1,
            8,
            yaw,
            WHITE,
            slopePitch,
          );
        }
      }

      if (v.lane === 'oncoming' && Math.abs(ds) < Math.abs(closest)) {
        closest = ds;
        this.city.toCabin(pose.x, pose.z, this.scratch);
        this.sweep.position.set(-2.1, 1.25, this.scratch.z - 1.2);
      }
    }
    this.sweep.intensity = night * 9 * clamp(1 - Math.abs(closest) / 14, 0, 1);
  }

  /** Re-rolls a new arrival's position until it isn't on top of another vehicle. */
  private makeRoom(v: Vehicle, jeepS: number, from: number, to: number): void {
    for (let tries = 0; tries < 8; tries++) {
      const crowded = this.vehicles.some(
        (o) => o !== v && o.lane === v.lane && Math.abs(this.route.delta(v.s, o.s)) < (LENGTH[v.kind] + LENGTH[o.kind]) / 2 + 3,
      );
      if (!crowded) return;
      v.s = this.route.wrap(jeepS + randRange(from, to));
    }
  }

  /** Speed limit set by whatever is just in front in the same line of travel. */
  private following(v: Vehicle, travel: number, activeCount: number): number {
    let limit = Infinity;
    for (let i = 0; i < activeCount; i++) {
      const other = this.vehicles[i]!;
      if (other === v || other.lane !== v.lane || Math.abs(other.lateral - v.lateral) > 1.3) continue;
      const gap = this.route.delta(v.s, other.s) * travel;
      const bumper = (LENGTH[v.kind] + LENGTH[other.kind]) / 2;
      if (gap <= 0 || gap > bumper + 5) continue;
      limit = Math.min(limit, gap < bumper ? other.pace * 0.5 : other.pace);
    }
    return limit;
  }

  private spawnWalker(w: Walker, jeepS: number, ds: number, index: number): void {
    let at = this.route.wrap(jeepS + ds);
    const waiting = index % 4 === 0;
    if (waiting) {
      let best = Infinity;
      for (const mark of this.route.stops) {
        const d = this.route.delta(at, mark.s + 16);
        if (Math.abs(d) < Math.abs(best)) best = d;
      }
      const stop = this.route.wrap(at + best);
      const gap = this.route.delta(jeepS, stop);
      if (gap > -BEHIND && gap < AHEAD && Math.abs(best) < 90) {
        at = this.route.wrap(stop + randRange(-3, 3));
        w.s = at;
        w.lateral = randRange(3.3, 4.1);
        w.heading = 0;
        w.hailer = Math.random() < 0.5;
        w.speed = 0;
        return;
      }
    }
    w.s = at;
    w.lateral = Math.random() < 0.62 ? LATERAL.walkKerb + randRange(-0.2, 0.75) : LATERAL.walkFar + randRange(-0.6, 0.4);
    w.heading = Math.random() < 0.5 ? 1 : -1;
    w.speed = randRange(0.8, 1.35);
    w.hailer = false;
  }

  private updateWalkers(dt: number, physics: JeepPhysics, view: StreetView): void {
    const { x: ox, y: oz } = this.city.origin;

    this.walkers.forEach((w, i) => {
      w.s = this.route.wrap(w.s + w.heading * w.speed * dt);
      let ds = this.route.delta(physics.s, w.s);
      if (ds < -BEHIND || ds > AHEAD) {
        this.spawnWalker(w, physics.s, ds < -BEHIND ? AHEAD - randRange(0, 50) : -BEHIND + randRange(0, 30), i);
        ds = this.route.delta(physics.s, w.s);
      }
      const hailing = w.hailer && ds > -3 && ds < 28 && physics.speed < 5.5;
      w.hail = damp(w.hail, hailing ? 1 : 0, 4, dt);

      const pose = this.route.offset(w.s, w.lateral, this.pose);
      if (this.coast.isOverWater(pose.x, pose.z) || this.route.onBridge(w.s, 4)) return;
      // Walkers face along the road; those waiting turn toward it.
      const yaw =
        w.heading === 0
          ? Math.PI - pose.heading + (w.lateral > 0 ? -Math.PI / 2 : Math.PI / 2)
          : Math.PI - pose.heading + (w.heading > 0 ? 0 : Math.PI);
      const stride = (this.time * w.speed * 4.6 + w.phase) * (w.heading === 0 ? 0 : 1);
      const swing = w.heading === 0 ? 0 : Math.sin(stride) * 0.55;
      const bob = w.heading === 0 ? Math.sin(this.time * 1.3 + w.phase) * 0.006 : Math.abs(Math.cos(stride)) * 0.035;
      const h = w.height;
      const base = ROAD + 0.12 + bob;
      const x = pose.x - ox;
      const z = pose.z - oz;
      const sideX = Math.cos(yaw);
      const sideZ = -Math.sin(yaw);

      const cabin = this.city.toCabin(pose.x, pose.z, this.scratch);
      const casts = this.canShade(cabin.x, cabin.z, view);
      if (!casts && !this.onScreen(cabin.x, cabin.z, 1.5, view)) return;
      this.counts.walkers++;

      if (Math.hypot(cabin.x, cabin.z) > SILHOUETTE_RANGE) {
        this.silhouettes.torsos.add(x, base + 1.15 * h, z, h, h, h, yaw, w.shirt);
        this.silhouettes.heads.add(x, base + 1.62 * h, z, h, h, h, yaw, w.skin);
        this.silhouettes.stance.add(x, base + 0.86 * h, z, h, h, h, yaw, w.pants);
        return;
      }

      const parts = this.people[casts ? 0 : 1];
      parts.torsos.add(x, base + 1.15 * h, z, h, h, h, yaw, w.shirt);
      parts.heads.add(x, base + 1.62 * h, z, h, h, h, yaw, w.skin);
      for (const side of [1, -1]) {
        parts.legs.add(x + sideX * side * 0.09, base + 0.86 * h, z + sideZ * side * 0.09, h, h, h, yaw, w.pants, swing * side);
        const raised = side < 0 ? w.hail : 0;
        parts.arms.add(
          x + sideX * side * 0.22,
          base + 1.4 * h,
          z + sideZ * side * 0.22,
          h,
          h,
          h,
          yaw,
          w.shirt,
          -swing * side * 0.8 * (1 - raised) - raised * 2.5,
          side * 0.08,
        );
      }
    });
  }
}

// --- vehicle silhouettes -------------------------------------------------------

function tinted(geometry: THREE.BufferGeometry, hex: string, intensity = 1): THREE.BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry;
  flat.deleteAttribute('uv');
  const tint = new THREE.Color(hex).multiplyScalar(intensity);
  const count = flat.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) tint.toArray(colors, i * 3);
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return flat;
}

const rbox = (w: number, h: number, d: number, r: number, x: number, y: number, z: number) =>
  new RoundedBoxGeometry(w, h, d, 2, r).translate(x, y, z);
const block = (w: number, h: number, d: number, x: number, y: number, z: number) =>
  new THREE.BoxGeometry(w, h, d).translate(x, y, z);
const wheel = (radius: number, width: number, x: number, z: number) =>
  new THREE.CylinderGeometry(radius, radius, width, 14).rotateZ(Math.PI / 2).translate(x, radius, z);

const GLASS = '#232a33';
const RUBBER = '#17161a';

/** Models face +Z with their wheels on y = 0. Body vertex colours multiply the instance paint. */
function vehicleGeometry(kind: VehicleKind): { body: THREE.BufferGeometry; lights: THREE.BufferGeometry } {
  const parts: THREE.BufferGeometry[] = [];
  const lights: THREE.BufferGeometry[] = [];
  const paint = (g: THREE.BufferGeometry, hex = '#ffffff') => parts.push(tinted(g, hex));
  const wheels = (radius: number, track: number, ...axles: number[]) => {
    for (const z of axles) for (const x of [-track, track]) paint(wheel(radius, 0.2, x, z), RUBBER);
  };
  const lamps = (track: number, y: number, front: number, back: number, count = 2) => {
    for (const x of count === 2 ? [-track, track] : [0]) {
      lights.push(tinted(block(0.24, 0.13, 0.05, x, y, front), '#fff0cc'));
      lights.push(tinted(block(0.2, 0.12, 0.05, x, y + 0.05, back), '#ff1b12', 0.75));
    }
  };

  switch (kind) {
    case 'car':
    case 'taxi':
      paint(rbox(1.66, 0.62, 3.9, 0.24, 0, 0.66, 0));
      paint(rbox(1.5, 0.58, 2.0, 0.26, 0, 1.18, -0.2));
      paint(block(1.52, 0.3, 1.66, 0, 1.2, -0.2), GLASS);
      if (kind === 'taxi') paint(rbox(0.5, 0.17, 0.24, 0.05, 0, 1.56, -0.2), '#f2c230');
      wheels(0.31, 0.76, 1.25, -1.25);
      lamps(0.55, 0.7, 1.95, -1.95);
      break;
    case 'motorbike':
      paint(rbox(0.24, 0.3, 1.05, 0.1, 0, 0.66, 0.02));
      paint(rbox(0.2, 0.1, 0.55, 0.04, 0, 0.86, -0.25), RUBBER);
      paint(block(0.58, 0.05, 0.05, 0, 1.03, 0.52), RUBBER);
      for (const z of [0.68, -0.66]) paint(wheel(0.3, 0.1, 0, z), RUBBER);
      // Faceless rider: legs, torso, helmet.
      for (const x of [-0.14, 0.14]) paint(rbox(0.12, 0.16, 0.55, 0.06, x, 0.8, 0.02), '#30343f');
      paint(new THREE.CapsuleGeometry(0.17, 0.36, 4, 12).rotateX(0.42).translate(0, 1.2, -0.08), '#9fa6b0');
      for (const x of [-0.2, 0.2]) paint(rbox(0.08, 0.08, 0.5, 0.03, x, 1.2, 0.26), '#9fa6b0');
      paint(new THREE.SphereGeometry(0.15, 16, 12).translate(0, 1.62, 0.07), '#c8c8cc');
      lamps(0, 0.92, 0.66, -0.62, 1);
      break;
    case 'truck':
      paint(rbox(2.0, 1.75, 1.5, 0.22, 0, 1.45, 2.15));
      paint(block(1.9, 0.62, 0.05, 0, 1.82, 2.92), GLASS);
      paint(block(2.2, 2.2, 4.0, 0, 1.95, -0.75), '#d6d2c8');
      paint(block(1.7, 0.2, 5.6, 0, 0.7, 0.2), RUBBER);
      wheels(0.42, 0.95, 2.1, -0.9, -2.0);
      lamps(0.7, 0.9, 2.93, -2.78);
      break;
    case 'jeepney':
      // The same Class 2 body as ours: long, tall and rounded.
      paint(rbox(2.15, 2.0, 5.8, 0.34, 0, 1.55, 0));
      paint(block(2.18, 0.72, 4.5, 0, 1.98, -0.35), GLASS);
      paint(block(1.9, 0.85, 0.05, 0, 1.9, 2.9), GLASS);
      paint(block(2.19, 0.14, 5.4, 0, 1.18, 0), '#2a2a2e');
      paint(rbox(1.5, 0.2, 2.4, 0.08, 0, 2.62, -0.4), '#b9bcc0');
      wheels(0.43, 1.0, 1.9, -1.8);
      lamps(0.72, 0.85, 2.92, -2.92);
      break;
    case 'oldjeepney':
      paint(rbox(1.75, 0.72, 1.5, 0.2, 0, 1.0, 2.0));
      paint(block(1.9, 1.0, 3.8, 0, 1.15, -0.65));
      for (const z of [-2.4, -1.5, -0.6, 0.3, 1.15]) paint(block(1.86, 0.62, 0.07, 0, 1.96, z), '#d8d8dc');
      paint(rbox(2.0, 0.17, 4.4, 0.08, 0, 2.34, -0.35), '#e9e2d0');
      for (const x of [-0.97, 0.97]) paint(block(0.03, 0.16, 3.6, x, 1.34, -0.65), '#e8b93c');
      paint(block(1.0, 0.45, 0.08, 0, 0.92, 2.76), '#c9ccd2');
      wheels(0.4, 0.92, 2.0, -1.75);
      lamps(0.62, 1.0, 2.77, -2.57);
      break;
  }

  return { body: mergeGeometries(parts)!, lights: mergeGeometries(lights)! };
}

function beamTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, 64, 256);
  // Brightest near the lamp (canvas bottom maps to the vehicle end of the plane).
  const gradient = ctx.createRadialGradient(32, 40, 2, 32, 90, 150);
  gradient.addColorStop(0, '#fff');
  gradient.addColorStop(0.35, '#6a6a6a');
  gradient.addColorStop(1, '#000');
  ctx.filter = 'blur(8px)';
  ctx.fillStyle = gradient;
  ctx.fillRect(10, 10, 44, 236);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

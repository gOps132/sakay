import * as THREE from 'three';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { clamp, pick } from '../engine/Spring';
import {
  createRoutePose,
  type ActiveRoute,
  type BuildingPrism,
  type CebuCoast,
} from '../route/CebuRouteEngine';
import { Bridges } from './city/Bridges';
import { BucketedPool, InstancePool, hash, type CorridorFrame } from './city/InstancePool';
import { facadeMaterial, facadeUniforms } from './city/materials';
import { LATERAL, RoadRibbon } from './city/RoadRibbon';
import { CABIN } from './layout';
import { SeaPlane, type SeaLook } from './SeaPlane';

const ROAD = CABIN.road;
const BUILDING_RADIUS = 195;
const REBUILD_EVERY = 20;
/**
 * LOD tiers by distance from the jeep: full detail and shadows up close, plain
 * blocks in the middle, flat skyline silhouettes dissolving into the haze.
 */
const NEAR = 65;
const FAR = 140;
const REACH = 215;
/** Casters this far down-sun of the cabin cannot shade it. */
const SHADOW_BEHIND = 6;
/** Spacing of roadside stations used for infill and street furniture. */
const STATION = 8;
const STATIONS_BEHIND = 12;
const STATIONS_AHEAD = 28;
const HASH_CELL = 64;

/** Broad, arched palm leaves with a raised midrib and a drooping tip.
 * Keep the same silhouette at both levels of detail. */
function palmFrond(segments: number, rings: number): THREE.BufferGeometry {
  const geometry = new THREE.SphereGeometry(1, segments, rings);
  const position = geometry.getAttribute('position');
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const y = position.getY(i);
    const z = position.getZ(i);
    const t = (z + 1) * 0.5;
    const arch = 0.48 * Math.sin(Math.PI * t) - 0.38 * t * t;
    const fold = 0.12 * Math.abs(x);
    position.setXYZ(i, x * (1.12 - 0.35 * t), y * 0.16 + arch - fold, z + 0.92);
  }
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}
/** Infill must keep this far from every road centreline. */
const ROAD_CLEAR = 7.4;

type Tier = 0 | 1 | 2;

/** A box that blocks sunlight, in world space. */
export interface Occluder {
  x: number;
  z: number;
  hx: number;
  hz: number;
  cos: number;
  sin: number;
  y0: number;
  y1: number;
  density: number;
}

export function occluder(
  x: number,
  z: number,
  w: number,
  d: number,
  rot: number,
  y0: number,
  y1: number,
  density = 1,
): Occluder {
  return { x, z, hx: w / 2, hz: d / 2, cos: Math.cos(rot), sin: Math.sin(rot), y0, y1, density };
}

/** Roadside pieces drawn in both the near and the mid tier. */
interface TierPools {
  walls: BucketedPool[];
  parapets: BucketedPool;
  pitchedRoofs: BucketedPool;
  trunks: BucketedPool;
  canopies: BucketedPool;
  fronds: BucketedPool;
  poles: BucketedPool;
  bars: BucketedPool;
  shedRoofs: InstancePool;
}

export interface CityStats {
  /** Buildings laid out in each LOD tier. */
  near: number;
  mid: number;
  far: number;
  occluders: number;
}

export interface CityLook extends SeaLook {
  windowGlow: number;
}

interface Lamp {
  x: number;
  z: number;
  side: 0 | 1;
}

const colors = (list: string[]) => list.map((c) => new THREE.Color(c));

const FACADE_COLORS = [
  colors(['#d8c4a8', '#c9a78e', '#e2d6c3', '#aeb6b0', '#cfa382', '#deb99d', '#d8d0c4', '#bac4be']),
  colors(['#e4d8c3', '#d0b39d', '#b8bfc4', '#dcd2c0', '#c6aa8e', '#a3acb8']),
  colors(['#9db0bf', '#b4c3cc', '#8d9eae', '#c0c7ca', '#a8babe']),
];
const ROOF_COLORS = colors(['#8a5140', '#6d5e54', '#5c6a73', '#966549', '#6e473b', '#7b746a']);
const AWNING_COLORS = colors(['#9e5242', '#396d75', '#bd8f42', '#5b6d4a', '#745368', '#416182']);
const LEAF_COLORS = colors(['#47643a', '#557342', '#3b5a40', '#617a3c']);

/**
 * Dynamic Metro Cebu street & coastline streamer around the stationary cabin.
 * Renders vague, poetic impressions of real map houses, shops, mid-rises, palms,
 * seawalls, and open Fresnel sea — zero bespoke landmark GLBs and zero GPU leaks.
 */
export class CityStreamer {
  readonly group = new THREE.Group();
  /** World-space content, positioned relative to `origin`. Street life lives here too. */
  readonly content = new THREE.Group();
  /** Floating origin: keeps GPU coordinates small across any Cebu route loop. */
  readonly origin = new THREE.Vector2();
  readonly road: RoadRibbon;
  readonly bridges: Bridges;
  readonly sea: SeaPlane;

  private route: ActiveRoute;
  private indexedVersion = -1;
  private readonly sway = new THREE.Group();
  private readonly turn = new THREE.Group();
  private readonly buildingGrid = new Map<string, BuildingPrism[]>();
  private occluders: Occluder[] = [];
  private lamps: Lamp[] = [];
  private builtAt = Number.NaN;
  private readonly jeep = createRoutePose();
  private readonly pose = createRoutePose();
  private readonly pose2 = createRoutePose();

  /** [near, mid] */
  private readonly tiers: [TierPools, TierPools];
  private readonly farWalls: BucketedPool[];
  /** Near-tier only: muted ground-floor impressions too small to read past `NEAR`. */
  private readonly storefronts: BucketedPool;
  private readonly awnings: BucketedPool;
  private readonly wires: BucketedPool;
  private readonly lampGlows: InstancePool;
  private readonly plazaGlows: InstancePool;

  private readonly frame: CorridorFrame = { heading: 0 };
  private readonly pools: InstancePool[] = [];
  /** Near-tier meshes that cast shadows, gated each frame by the sun's side. */
  private readonly casters: THREE.InstancedMesh[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly counts: CityStats = { near: 0, mid: 0, far: 0, occluders: 0 };
  private lodX = 0;
  private lodZ = 0;

  private readonly lampGlass = new THREE.MeshStandardMaterial({ color: '#4a3d2c', emissive: '#ffb347' });
  private readonly plazaGlass = new THREE.MeshStandardMaterial({ color: '#53482f', emissive: '#ffd58a' });

  private readonly lampLights = [new THREE.PointLight('#ffa23c', 0, 14, 1.2), new THREE.PointLight('#ffa23c', 0, 14, 1.2)];
  private readonly rainStreaks: THREE.LineSegments;
  private readonly rainUniforms = { uTime: { value: 0 }, uAmount: { value: 0 }, uDrift: { value: 0 } };

  constructor(
    route: ActiveRoute,
    private readonly coast: CebuCoast,
  ) {
    this.route = route;
    this.group.userData.semanticClass = 'city';
    this.group.add(this.sway);
    this.sway.add(this.turn);
    this.turn.add(this.content);

    this.sea = new SeaPlane(coast, this.turn, this.content);
    this.road = new RoadRibbon(this.content, route, coast);
    this.bridges = new Bridges(this.content, route);
    this.indexBuildings();

    const geometry = <T extends THREE.BufferGeometry>(g: T): T => (this.geometries.push(g), g);
    const material = <T extends THREE.Material>(m: T): T => (this.materials.push(m), m);
    const box = geometry(new THREE.BoxGeometry(1, 1, 1));
    // Pitched hip roof (4-sided pyramid rotated 45°, scaled so base fits a 1×1 house footprint cleanly).
    const hipRoof = geometry(
      new THREE.ConeGeometry(Math.SQRT1_2 * 1.06, 1, 4).rotateY(Math.PI / 4).translate(0, 0.5, 0),
    );
    const cylinder = geometry(new THREE.CylinderGeometry(1, 1, 1, 9));
    const blob = geometry(new THREE.IcosahedronGeometry(1, 2));
    const frond = geometry(palmFrond(12, 8));
    const midCylinder = geometry(new THREE.CylinderGeometry(1, 1, 1, 5, 1, true));
    const midBlob = geometry(new THREE.IcosahedronGeometry(1, 1));
    const midFrond = geometry(palmFrond(8, 6));
    const sag = geometry(
      new THREE.TubeGeometry(
        new THREE.QuadraticBezierCurve3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, -0.75, 0.5), new THREE.Vector3(0, 0, 1)),
        10,
        0.014,
        3,
      ),
    );
    const matte = (color: string, roughness = 0.9, metalness = 0) =>
      material(new THREE.MeshStandardMaterial({ color, roughness, metalness }));
    const white = matte('#ffffff', 0.85);
    const concrete = matte('#9b958c', 0.95);
    const metal = matte('#4a4744', 0.7, 0.3);
    const bark = matte('#5a4534', 1);
    const shedPaint = matte('#2f6f78', 0.6);
    const facades = [facadeMaterial('shopfront'), facadeMaterial('midrise'), facadeMaterial('glass')].map(material);
    const skyline = material(new THREE.MeshLambertMaterial());
    for (const m of [this.lampGlass, this.plazaGlass]) material(m);

    const track = (pool: BucketedPool, castShadow: boolean): BucketedPool => {
      this.pools.push(...pool.pools);
      if (castShadow) this.casters.push(...pool.pools.map((p) => p.mesh));
      return pool;
    };
    const bucketed = (g: THREE.BufferGeometry, m: THREE.Material, capacity: number, castShadow = false) =>
      track(new BucketedPool(this.frame, this.content, g, m, capacity, { castShadow }), castShadow);
    const single = (g: THREE.BufferGeometry, m: THREE.Material, capacity: number, castShadow = false) => {
      const pool = new InstancePool(this.content, g, m, capacity, { castShadow });
      this.pools.push(pool);
      if (castShadow) this.casters.push(pool.mesh);
      return pool;
    };

    const tier = (near: boolean): TierPools => ({
      walls: facades.map((m, kind) => bucketed(box, m, [700, 300, 200][kind]!, near)),
      parapets: bucketed(box, concrete, 900, near),
      pitchedRoofs: bucketed(hipRoof, white, 700, near),
      trunks: bucketed(near ? cylinder : midCylinder, bark, 200, near),
      canopies: bucketed(near ? blob : midBlob, white, 900, near),
      fronds: bucketed(near ? frond : midFrond, white, 500, near),
      poles: bucketed(cylinder, concrete, 80, near),
      bars: bucketed(box, metal, 200, near),
      shedRoofs: single(box, shedPaint, 20, near),
    });
    this.tiers = [tier(true), tier(false)];
    this.farWalls = [700, 300, 300].map((capacity) => bucketed(box, skyline, capacity));
    this.storefronts = bucketed(box, matte('#2f2a27', 0.55, 0.15), 300);
    this.awnings = bucketed(box, white, 300, true);
    this.wires = bucketed(sag, metal, 200, true);
    this.lampGlows = single(box, this.lampGlass, 120);
    this.plazaGlows = single(blob, this.plazaGlass, 300);
    this.pools.push(...this.bridges.instancePools);

    this.group.add(...this.lampLights);
    this.rainStreaks = this.buildRain();
    this.group.add(this.rainStreaks);
  }

  /** Switches to a new Cebu route with zero GPU memory allocations or leaks. */
  setRoute(route: ActiveRoute): void {
    this.route = route;
    this.road.setRoute(route);
    this.bridges.setRoute(route);
    this.indexBuildings();
    this.invalidate();
  }

  update(simTime: number, physics: JeepPhysics, look: CityLook, sunDir: THREE.Vector3): void {
    const jeep = physics.pose;
    Object.assign(this.jeep, jeep);
    if (this.route.buildingVersion !== this.indexedVersion) {
      this.indexBuildings();
      this.builtAt = Number.NaN;
    }
    if (Number.isNaN(this.builtAt) || Math.abs(this.route.delta(this.builtAt, physics.s)) > REBUILD_EVERY) {
      this.rebuild(physics.s);
    }

    // The cabin is static, so the world turns, slides, elevates (on bridges) and bounces around it.
    this.sway.position.y = -physics.heave;
    this.sway.rotation.set(-physics.pitch * 0.5, 0, -physics.roll * 0.7);
    this.turn.rotation.y = jeep.heading;
    this.content.position.set(this.origin.x - jeep.x, -jeep.y, this.origin.y - jeep.z);
    this.sea.update(simTime, this.origin, jeep, look, sunDir);
    this.gateShadows(sunDir);

    facadeUniforms.uWindowGlow.value = look.windowGlow;
    this.lampGlass.emissiveIntensity = look.streetlight * 6;
    this.plazaGlass.emissiveIntensity = 0.1 + look.streetlight * 3;
    this.road.setWetness(look.rain);
    this.updateLamps(look);

    this.rainUniforms.uTime.value = simTime;
    this.rainUniforms.uAmount.value = look.rain;
    this.rainUniforms.uDrift.value = physics.speed / 12;
    this.rainStreaks.visible = look.rain > 0.01;
  }

  /** Forces a full rebuild on the next frame (after a route jump or switch). */
  invalidate(): void {
    this.builtAt = Number.NaN;
  }

  get stats(): Readonly<CityStats> {
    this.counts.occluders = this.occluders.length;
    return this.counts;
  }

  /** Every streamed instance pool, for culling statistics. */
  get instancePools(): readonly InstancePool[] {
    return this.pools;
  }

  dispose(): void {
    // Bridges owns its own pools; remove them from this.pools before disposing so nothing double-disposes.
    const bridgeSet = new Set(this.bridges.instancePools);
    for (const pool of this.pools) {
      if (!bridgeSet.has(pool)) pool.dispose();
    }
    this.bridges.dispose();
    this.road.dispose();
    this.sea.dispose();
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
    this.rainStreaks.geometry.dispose();
    (this.rainStreaks.material as THREE.Material).dispose();
    this.group.removeFromParent();
  }

  private indexBuildings(): void {
    this.buildingGrid.clear();
    for (const building of this.route.buildings) {
      const key = `${Math.floor(building.x / HASH_CELL)},${Math.floor(building.z / HASH_CELL)}`;
      let cell = this.buildingGrid.get(key);
      if (!cell) this.buildingGrid.set(key, (cell = []));
      cell.push(building);
    }
    this.indexedVersion = this.route.buildingVersion;
  }

  private gateShadows(sunDir: THREE.Vector3): void {
    const flat = Math.hypot(sunDir.x, sunDir.z) || 1;
    for (const mesh of this.casters) {
      const sphere = mesh.boundingSphere!;
      if (!mesh.visible) continue;
      this.toCabin(sphere.center.x + this.origin.x, sphere.center.z + this.origin.y, scratch);
      mesh.castShadow = (scratch.x * sunDir.x + scratch.z * sunDir.z) / flat + sphere.radius > -SHADOW_BEHIND;
    }
  }

  /** Cabin-space point of a world position. */
  toCabin(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const dx = x - this.jeep.x;
    const dz = z - this.jeep.z;
    const cos = Math.cos(this.jeep.heading);
    const sin = Math.sin(this.jeep.heading);
    return out.set(dx * cos + dz * sin, 0, -dx * sin + dz * cos);
  }

  /** Fraction of the cabin currently shaded from the sun by the street, 0..1. */
  sunOcclusion(sunDir: THREE.Vector3): number {
    const { x, z, heading } = this.jeep;
    const cos = Math.cos(heading);
    const sin = Math.sin(heading);
    const dirX = sunDir.x * cos - sunDir.z * sin;
    const dirZ = sunDir.x * sin + sunDir.z * cos;
    const side = sunDir.x >= 0 ? 1 : -1;
    let total = 0;
    const samples = [-1.3, 0, 1.3];
    for (const along of samples) {
      const px = side * 1;
      const ox = x + px * cos - along * sin;
      const oz = z + px * sin + along * cos;
      let shade = 0;
      for (const o of this.occluders) {
        if (o.density > shade && rayHits(o, ox, 1.45, oz, dirX, sunDir.y, dirZ)) shade = o.density;
        if (shade >= 1) break;
      }
      total += shade;
    }
    return total / samples.length;
  }

  // --- streaming ------------------------------------------------------------

  private rebuild(s: number): void {
    this.builtAt = s;
    const jeep = this.route.pose(s, this.pose);
    this.origin.set(jeep.x, jeep.z);
    const jx = jeep.x;
    const jz = jeep.z;
    this.route.pose(s + 45, this.pose);
    const cx = this.pose.x;
    const cz = this.pose.z;

    this.frame.heading = jeep.heading;
    this.route.pose(s + REBUILD_EVERY / 2, this.pose);
    this.lodX = this.pose.x;
    this.lodZ = this.pose.z;

    this.occluders = [];
    this.lamps = [];
    this.counts.near = this.counts.mid = this.counts.far = 0;
    const bridgeSet = new Set(this.bridges.instancePools);
    for (const p of this.pools) if (!bridgeSet.has(p)) p.begin();

    this.road.rebuild(s, jx, jz);
    this.bridges.rebuild(s, jx, jz);
    this.streamBuildings(cx, cz, jx, jz);
    this.streamRoadside(s, jx, jz);

    for (const p of this.pools) if (!bridgeSet.has(p)) p.commit();
  }

  private tierAt(x: number, z: number): Tier {
    const distance = Math.hypot(x - this.lodX, z - this.lodZ);
    return distance < NEAR ? 0 : distance < FAR ? 1 : 2;
  }

  private nearbyBuildings(x: number, z: number, radius: number, visit: (b: BuildingPrism) => void): void {
    for (let i = Math.floor((x - radius) / HASH_CELL); i <= Math.floor((x + radius) / HASH_CELL); i++) {
      for (let j = Math.floor((z - radius) / HASH_CELL); j <= Math.floor((z + radius) / HASH_CELL); j++) {
        for (const b of this.buildingGrid.get(`${i},${j}`) ?? []) {
          if ((b.x - x) ** 2 + (b.z - z) ** 2 < radius * radius) visit(b);
        }
      }
    }
  }

  private streamBuildings(cx: number, cz: number, jx: number, jz: number): void {
    const found: BuildingPrism[] = [];
    this.nearbyBuildings(cx, cz, BUILDING_RADIUS, (b) => {
      if (Math.hypot(b.x - jx, b.z - jz) < REACH) found.push(b);
    });
    found.sort((a, b) => (a.x - jx) ** 2 + (a.z - jz) ** 2 - ((b.x - jx) ** 2 + (b.z - jz) ** 2));
    for (const b of found) {
      if (
        this.route.bridges.length > 0 &&
        !this.route.isClearOfRoad(b.x, b.z, 11.5) &&
        this.route.onBridge(this.route.nearestS(b.x, b.z).s, 8)
      ) {
        continue;
      }
      this.building(b, Math.hypot(b.x - jx, b.z - jz));
    }
  }

  private building(b: BuildingPrism, distance: number): void {
    const ox = this.origin.x;
    const oz = this.origin.y;
    const seed = Math.round(b.x * 3 + b.z * 7);
    const kind = clamp(b.kind, 0, 2);
    const palette = FACADE_COLORS[kind]!;
    const color = palette[Math.floor(hash(seed, 1) * palette.length)]!;
    const tier = this.tierAt(b.x, b.z);
    const x = b.x - ox;
    const z = b.z - oz;
    if (distance < 110) this.occluders.push(occluder(b.x, b.z, b.w, b.d, b.rot, ROAD, ROAD + b.h));

    if (tier === 2) {
      this.counts.far++;
      this.farWalls[kind]!.add(x, ROAD + b.h / 2, z, b.w, b.h, b.d, b.rot, color);
      return;
    }
    const pools = this.tiers[tier];
    pools.walls[kind]!.add(x, ROAD + b.h / 2, z, b.w, b.h, b.d, b.rot, color);

    // Residential houses get warm pitched hip roofs; larger mid-rises/towers get soft parapet caps.
    const isHouse = kind === 0 && b.h < 7.8 && Math.max(b.w, b.d) < 18 && hash(seed, 7) < 0.72;
    if (isHouse) {
      const roofH = Math.min(2.6, Math.min(b.w, b.d) * 0.24 + 0.55);
      const roofColor = ROOF_COLORS[Math.floor(hash(seed, 8) * ROOF_COLORS.length)]!;
      pools.pitchedRoofs.add(x, ROAD + b.h, z, b.w, roofH, b.d, b.rot, roofColor);
    } else if (tier === 0 || hash(seed, 6) < 0.35) {
      pools.parapets.add(x, ROAD + b.h + 0.12, z, b.w + 0.15, 0.24, b.d + 0.15, b.rot);
    }
    if (kind === 2 && b.h > 25) {
      pools.parapets.add(x, ROAD + b.h + 1.4, z, b.w * 0.45, 2.4, b.d * 0.45, b.rot);
    }
    if (tier === 1) {
      this.counts.mid++;
      return;
    }
    this.counts.near++;
    if (kind !== 2 && b.h > 3.4) this.shopfront(b, seed);
  }

  /** Soft recessed doorway & muted awning impression (no readable text billboards). */
  private shopfront(b: BuildingPrism, seed: number): void {
    const cos = Math.cos(b.rot);
    const sin = Math.sin(b.rot);
    const faces: [number, number, number, number][] = [
      [cos, -sin, b.w / 2, b.d],
      [-cos, sin, b.w / 2, b.d],
      [sin, cos, b.d / 2, b.w],
      [-sin, -cos, b.d / 2, b.w],
    ];
    for (const [nx, nz, depth, width] of faces) {
      const fx = b.x + nx * depth;
      const fz = b.z + nz * depth;
      if (width < 3 || this.route.isClearOfRoad(fx + nx * 5.5, fz + nz * 5.5, 6)) continue;
      const yaw = Math.atan2(nx, nz);
      const x = fx - this.origin.x;
      const z = fz - this.origin.y;
      this.storefronts.add(x + nx * 0.03, ROAD + 1.15, z + nz * 0.03, width * 0.7, 2.05, 0.06, yaw);
      if (hash(seed, 2) < 0.68) {
        const color = AWNING_COLORS[Math.floor(hash(seed, 3) * AWNING_COLORS.length)]!;
        this.awnings.add(x + nx * 0.45, ROAD + 2.45, z + nz * 0.45, width * 0.84, 0.08, 0.95, yaw, color, 0.22);
      }
      return;
    }
  }

  private occupied(x: number, z: number, radius: number): boolean {
    let hit = false;
    this.nearbyBuildings(x, z, radius + 30, (b) => {
      if (!hit && Math.hypot(b.x - x, b.z - z) < radius + Math.min(b.w, b.d) / 2) hit = true;
    });
    return hit;
  }

  private streamRoadside(s: number, jx: number, jz: number): void {
    const first = Math.floor(s / STATION) - STATIONS_BEHIND;
    const total = Math.max(1, Math.floor(this.route.length / STATION));

    for (let n = first; n <= first + STATIONS_BEHIND + STATIONS_AHEAD; n++) {
      const k = ((n % total) + total) % total;
      const at = k * STATION;
      const junction = this.road.nearJunction(at, 8);
      this.route.pose(at, this.pose);
      const onBridge = this.route.onBridge(at, 6);
      const overWater = this.coast.isOverWater(this.pose.x, this.pose.z);
      const near = Math.hypot(this.pose.x - jx, this.pose.z - jz) < 110;

      if (!overWater && !onBridge) {
        const rightX = Math.cos(this.pose.heading);
        const rightZ = Math.sin(this.pose.heading);
        const seaRight = this.coast.seaDistanceAlong(this.pose.x, this.pose.z, rightX, rightZ, 120);
        const seaLeft = this.coast.seaDistanceAlong(this.pose.x, this.pose.z, -rightX, -rightZ, 120);
        const coastalBoulevard = seaRight < 110 || seaLeft < 110;

        for (const side of [1, -1] as const) {
          const kerb = side > 0 ? LATERAL.sidewalkRight : LATERAL.sidewalkLeft;
          const seaSideDist = side > 0 ? seaRight : seaLeft;
          if (!junction) this.infill(k, side, kerb, seaSideDist, near);
        }

        if (coastalBoulevard) {
          // Coastal boulevard: tall breezy palms spaced gently so sea views stay wide open.
          if (!junction && k % 3 === 0) {
            const side = seaRight < seaLeft ? 1 : -1;
            const lateral = side > 0 ? LATERAL.sidewalkRight + 0.5 : LATERAL.sidewalkLeft - 0.5;
            this.route.offset(at + 2, lateral, this.pose2);
            if (this.coast.isLand(this.pose2.x, this.pose2.z)) {
              this.palm(this.pose2.x, this.pose2.z, 1.0 + hash(k, side, 7) * 0.25, k + side, false);
              this.plazaGlows.add(this.pose2.x - this.origin.x, ROAD + 0.35, this.pose2.z - this.origin.y, 0.12, 0.12, 0.12);
            }
          }
        } else if (k % 3 === 0) {
          this.utilityPole(at, near);
        }
      }

      if (k % 4 === 1) this.streetLamp(at, 1);
      if (k % 4 === 3) this.streetLamp(at, -1);
    }

    for (const stop of this.route.stops) {
      const d = this.route.delta(s, stop.s);
      if (d > -90 && d < 200 && !this.route.onBridge(stop.s + 16, 10)) {
        this.route.offset(stop.s + 16, LATERAL.sidewalkRight, this.pose2);
        if (this.coast.isLand(this.pose2.x, this.pose2.z)) this.stopShed(stop.s + 16);
      }
    }
  }

  /**
   * Procedural coastal/urban impression infill where OSM has not mapped frontage (or while
   * background Overpass chunks load). Respects the real Cebu coastline so seafront views
   * remain completely open!
   */
  private infill(k: number, side: 1 | -1, kerb: number, seaSideDist: number, near: boolean): void {
    // Keep the immediate seaward side of coastal boulevards open to the ocean & horizon!
    if (seaSideDist < 85) return;

    const at = k * STATION + 3;
    const roll = hash(k, side, 1);
    const jitter = hash(k, side, 2);
    const depth = 4.2 + hash(k, side, 3) * 2.8;
    const setback = 0.8 + jitter * 1.8;
    this.route.offset(at, kerb + side * (setback + depth / 2), this.pose2);
    const { x, z, heading } = this.pose2;

    if (!this.coast.isLand(x, z)) return;
    if (this.occupied(x, z, 4.4)) return;

    if (roll < 0.56) {
      const width = 5.8 + jitter * 2.2;
      let h = 3.2 + hash(k, side, 4) * 4.4;
      let kind = 0;
      const urbanRoll = hash(k, side, 5);
      if (urbanRoll < 0.08 && k % 3 === 0) {
        h = 18 + hash(k, side, 4) * 22;
        kind = 2;
      } else if (urbanRoll < 0.28) {
        h += 5.5;
        kind = 1;
      }
      const w = kind === 2 ? 12 : depth;
      const length = kind === 2 ? 12 : width;
      if (!this.route.isClearOfRoad(x, z, ROAD_CLEAR + Math.max(w, length) * 0.5)) return;
      this.building({ x, z, w, d: length, rot: -heading, h, kind }, Math.hypot(x - this.origin.x, z - this.origin.y));
    } else if (roll < 0.86 && this.route.isClearOfRoad(x, z, ROAD_CLEAR + 1)) {
      if (jitter < 0.38) this.palm(x, z, 0.9 + jitter * 0.35, k * 2 + side, near);
      else this.acacia(x, z, 0.75 + jitter * 0.45, k * 2 + side, near);
    }
  }

  private trunk(pools: TierPools, x: number, z: number, radius: number, height: number): void {
    pools.trunks.add(x - this.origin.x, ROAD + height / 2, z - this.origin.y, radius, height, radius);
  }

  private acacia(x: number, z: number, scale: number, seed: number, near: boolean): void {
    const height = 3.1 * scale;
    if (near) this.occluders.push(occluder(x, z, 2.8 * scale, 2.8 * scale, 0, ROAD + height - 0.3, ROAD + height + 1.3 * scale, 0.7));
    const tier = this.tierAt(x, z);
    if (tier === 2) return;
    const pools = this.tiers[tier];
    this.trunk(pools, x, z, 0.19 * scale, height);
    const color = LEAF_COLORS[Math.floor(hash(seed, 9) * LEAF_COLORS.length)]!;
    const clumps = tier === 0 ? 6 : 4;
    const fill = tier === 0 ? 1 : 1.18;
    for (let i = 0; i < clumps; i++) {
      pools.canopies.add(
        x - this.origin.x + (hash(seed, i, 1) - 0.5) * 2.6 * scale,
        ROAD + height + (hash(seed, i, 2) - 0.15) * 1.1 * scale,
        z - this.origin.y + (hash(seed, i, 3) - 0.5) * 2.6 * scale,
        (0.7 + hash(seed, i, 4) * 0.6) * scale * fill,
        (0.45 + hash(seed, i, 5) * 0.3) * scale * fill,
        (0.7 + hash(seed, i, 6) * 0.6) * scale * fill,
        0,
        color,
      );
    }
  }

  private palm(x: number, z: number, scale: number, seed: number, near: boolean): void {
    const height = (5.05 + hash(seed, 13) * 0.95) * scale;
    if (near) this.occluders.push(occluder(x, z, 2.4 * scale, 2.4 * scale, 0, ROAD + height - 0.7, ROAD + height + 0.4, 0.5));
    const tier = this.tierAt(x, z);
    if (tier === 2) return;
    const pools = this.tiers[tier];
    // Slender enough to read as a tropical palm up close, substantial enough for vertical accents.
    this.trunk(pools, x, z, 0.15 * scale, height);
    const baseIdx = Math.floor(hash(seed, 11) * LEAF_COLORS.length);
    const crownColor = LEAF_COLORS[baseIdx]!;
    // A fuller crown heart anchors nearby fronds and consolidates distant palms into olive-green clusters.
    const crownFill = tier === 0 ? 1.0 : 1.28;
    pools.canopies.add(
      x - this.origin.x, ROAD + height + 0.08 * scale, z - this.origin.y,
      0.72 * scale * crownFill, 0.44 * scale * crownFill, 0.72 * scale * crownFill, seed * 0.37, crownColor,
    );
    const count = tier === 0 ? 9 : 7;
    const widthBoost = tier === 0 ? 1.0 : 1.18;
    const rotation = hash(seed, 19) * Math.PI * 2;
    for (let i = 0; i < count; i++) {
      const yaw = rotation + (i / count) * Math.PI * 2 + (hash(seed, i) - 0.5) * 0.32;
      const raised = i % 3 === 0;
      const length = (raised ? 1.05 : 1.22) + hash(seed, i, 3) * 0.16;
      // Subtle sun/shadow olive-green variation across fronds feeds richer brushwork & pigment grouping.
      const leafColor = LEAF_COLORS[(baseIdx + (raised ? 1 : i % 2 === 0 ? 0 : 2)) % LEAF_COLORS.length]!;
      pools.fronds.add(
        x - this.origin.x,
        ROAD + height,
        z - this.origin.y,
        (0.38 + hash(seed, i, 4) * 0.09) * scale * widthBoost,
        scale,
        length * scale,
        yaw,
        leafColor,
        (raised ? -0.24 : 0.08) + hash(seed, i, 2) * 0.23,
        (hash(seed, i, 5) - 0.5) * 0.42,
      );
    }
  }

  private utilityPole(at: number, near: boolean): void {
    const lateral = LATERAL.sidewalkRight - 0.2;
    const here = this.route.offset(at, lateral, this.pose2);
    const x = here.x - this.origin.x;
    const z = here.z - this.origin.y;
    const yaw = Math.PI - here.heading;
    if (near) this.occluders.push(occluder(here.x, here.z, 0.26, 0.26, 0, ROAD, ROAD + 7.4, 0.5));
    const tier = this.tierAt(here.x, here.z);
    if (tier === 2) return;
    const pools = this.tiers[tier];
    pools.poles.add(x, ROAD + 3.7, z, 0.11, 7.4, 0.11);
    pools.bars.add(x, ROAD + 6.9, z, 1.5, 0.09, 0.09, yaw);
    pools.bars.add(x, ROAD + 6.3, z, 1.0, 0.08, 0.08, yaw);
    if (tier !== 0) return;

    const next = this.route.offset(at + STATION * 3, lateral, this.pose);
    const dx = next.x - here.x;
    const dz = next.z - here.z;
    const span = Math.hypot(dx, dz);
    if (span > 40) return;
    const across = Math.cos(yaw);
    const along = -Math.sin(yaw);
    for (const [offset, height] of [[-0.68, 6.95], [0.68, 6.95], [-0.45, 6.35], [0.12, 5.45]] as const) {
      this.wires.add(x + across * offset, ROAD + height, z + along * offset, 1, 1, span, Math.atan2(dx, dz));
    }
  }

  private streetLamp(at: number, side: 1 | -1): void {
    const lateral = side > 0 ? LATERAL.roadRight + 0.45 : LATERAL.roadLeft - 0.45;
    const base = this.route.offset(at + 4, lateral, this.pose2);
    const x = base.x - this.origin.x;
    const y = ROAD + base.y;
    const z = base.z - this.origin.y;
    const ix = -side * Math.cos(base.heading);
    const iz = -side * Math.sin(base.heading);
    const yaw = -base.heading;
    const tier = this.tierAt(base.x, base.z);
    if (tier !== 2) {
      this.tiers[tier].poles.add(x, y + 3, z, 0.07, 6, 0.07);
      this.tiers[tier].bars.add(x + ix * 0.6, y + 5.95, z + iz * 0.6, 1.25, 0.08, 0.08, yaw);
    }
    this.lampGlows.add(x + ix * 1.2, y + 5.86, z + iz * 1.2, 0.42, 0.14, 0.24, yaw);
    this.lamps.push({ x: base.x + ix * 1.2, z: base.z + iz * 1.2, side: side > 0 ? 0 : 1 });
  }

  private stopShed(at: number): void {
    const base = this.route.offset(at, LATERAL.sidewalkRight - 0.45, this.pose2);
    const x = base.x - this.origin.x;
    const z = base.z - this.origin.y;
    const yaw = Math.PI - base.heading;
    const fx = Math.sin(base.heading);
    const fz = -Math.cos(base.heading);
    const pools = this.tiers[this.tierAt(base.x, base.z) === 0 ? 0 : 1];
    for (const along of [-1.6, 1.6]) pools.bars.add(x + fx * along, ROAD + 1.3, z + fz * along, 0.09, 2.5, 0.09, yaw);
    pools.shedRoofs.add(x - Math.cos(base.heading) * 0.35, ROAD + 2.6, z - Math.sin(base.heading) * 0.35, 1.5, 0.12, 3.8, yaw);
    pools.bars.add(x, ROAD + 0.55, z, 0.4, 0.08, 2.6, yaw);
  }

  private updateLamps(look: CityLook): void {
    const best: [number, number] = [Infinity, Infinity];
    for (const lamp of this.lamps) {
      this.toCabin(lamp.x, lamp.z, scratch);
      const distance = Math.hypot(scratch.x * 0.4, scratch.z);
      if (distance >= best[lamp.side]) continue;
      best[lamp.side] = distance;
      this.lampLights[lamp.side]!.position.set(clamp(scratch.x, -2.6, 2.5), 2.9, scratch.z);
    }
    this.lampLights.forEach((light, side) => {
      const fade = clamp(1 - best[side]! / 14, 0, 1);
      light.intensity = look.streetlight * 15 * fade * fade;
    });
  }

  private buildRain(): THREE.LineSegments {
    const count = 1400;
    const positions = new Float32Array(count * 6);
    const tail = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const x = pick([1, 1, -1]) * (1.35 + Math.random() * 6.6);
      const y = Math.random() * 6;
      const z = -12 + Math.random() * 22;
      positions.set([x, y, z, x, y, z], i * 6);
      tail[i * 2 + 1] = 1;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aTail', new THREE.BufferAttribute(tail, 1));
    const material = new THREE.ShaderMaterial({
      uniforms: this.rainUniforms,
      vertexShader: /* glsl */ `
        attribute float aTail;
        uniform float uTime;
        uniform float uDrift;
        varying float vFade;
        void main() {
          vec3 p = position;
          p.y = mod(p.y - uTime * 7.5, 6.0) - 0.7;
          p.y += aTail * 0.28;
          p.z += aTail * -0.16 * uDrift;
          vFade = 1.0 - aTail * 0.8;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uAmount;
        varying float vFade;
        void main() {
          gl_FragColor = vec4(0.72, 0.8, 1.0, 0.3 * uAmount * vFade);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
    });
    const lines = new THREE.LineSegments(geometry, material);
    lines.frustumCulled = false;
    return lines;
  }
}

const scratch = new THREE.Vector3();

function rayHits(o: Occluder, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): boolean {
  const px = ox - o.x;
  const pz = oz - o.z;
  const lx = px * o.cos - pz * o.sin;
  const lz = px * o.sin + pz * o.cos;
  const rx = dx * o.cos - dz * o.sin;
  const rz = dx * o.sin + dz * o.cos;

  let near = 0;
  let far = Infinity;
  const slab = (origin: number, direction: number, min: number, max: number): boolean => {
    const d = direction || 1e-6;
    let t0 = (min - origin) / d;
    let t1 = (max - origin) / d;
    if (t0 > t1) [t0, t1] = [t1, t0];
    near = Math.max(near, t0);
    far = Math.min(far, t1);
    return near <= far;
  };
  return slab(lx, rx, -o.hx, o.hx) && slab(oy, dy, o.y0, o.y1) && slab(lz, rz, -o.hz, o.hz);
}

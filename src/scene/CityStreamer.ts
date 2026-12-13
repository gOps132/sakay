import * as THREE from 'three';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { clamp, pick } from '../engine/Spring';
import { createRoutePose, type BuildingPrism, type District, type Route42E } from '../route/Route42E';
import { applySurfacePaint } from '../shaders/surfacePaint';
import { BucketedPool, InstancePool, hash, type CorridorFrame } from './city/InstancePool';
import { Landmarks, occluder, type Occluder } from './city/Landmarks';
import { facadeMaterial, facadeUniforms, shopSigns } from './city/materials';
import { LATERAL, RoadRibbon } from './city/RoadRibbon';
import { CABIN } from './layout';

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
/** Infill must keep this far from every road centreline. */
const ROAD_CLEAR = 7.4;
/** Open frontage kept in front of the set-back landmarks, by feature type. */
const FORECOURT: Partial<Record<string, number>> = { capitol: 88, jysquare: 80, tcc: 40 };
/** Departing IT Park, nothing tall is added on the sunward (kerb) side. */
const SUNLIT_START = 150;

type Tier = 0 | 1 | 2;

/** Roadside pieces drawn in both the near and the mid tier. */
interface TierPools {
  walls: BucketedPool[];
  parapets: BucketedPool;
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

export interface CityLook {
  windowGlow: number;
  streetlight: number;
  rain: number;
}

interface Lamp {
  x: number;
  z: number;
  side: 0 | 1;
}

const colors = (list: string[]) => list.map((c) => new THREE.Color(c));

const FACADE_COLORS = [
  colors(['#d8c3a5', '#c9a48a', '#e3d6c1', '#a9b3ad', '#cf9f7c', '#e0b89a', '#d9d1c4', '#b7c4bd']),
  colors(['#e6d9c2', '#d2b29a', '#b9bfc4', '#ded3c0', '#c7a98b', '#9fa8b8']),
  colors(['#9fb2c1', '#b7c6cf', '#8c9dae', '#c3c9cc', '#a9bcc0']),
];
const AWNING_COLORS = colors(['#b4503c', '#2f6f78', '#d09a35', '#5d7048', '#7b4f6a', '#39618c']);
const LEAF_COLORS = colors(['#47643a', '#557342', '#3b5a40', '#617a3c']);

/** The streets of 42E, streamed around the stationary cabin. */
export class CityStreamer {
  readonly group = new THREE.Group();
  /** World-space content, positioned relative to `origin`. Street life lives here too. */
  readonly content = new THREE.Group();
  /** Floating origin: keeps GPU coordinates small across a 33 km loop. */
  readonly origin = new THREE.Vector2();
  readonly road: RoadRibbon;

  private readonly sway = new THREE.Group();
  private readonly turn = new THREE.Group();
  private readonly landmarks: Landmarks;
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
  /** Near-tier only: too small to read past `NEAR`. */
  private readonly storefronts: BucketedPool;
  private readonly awnings: BucketedPool;
  private readonly wires: BucketedPool;
  private readonly signs: InstancePool[];
  private readonly lampGlows: InstancePool;
  private readonly plazaGlows: InstancePool;

  private readonly frame: CorridorFrame = { heading: 0 };
  private readonly pools: InstancePool[] = [];
  /** Near-tier meshes that cast shadows, gated each frame by the sun's side. */
  private readonly casters: THREE.InstancedMesh[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly counts: CityStats = { near: 0, mid: 0, far: 0, occluders: 0 };
  /** LOD distances are measured from just ahead, halfway to the next rebuild. */
  private lodX = 0;
  private lodZ = 0;

  private readonly signMaterials = shopSigns();
  private readonly lampGlass = new THREE.MeshStandardMaterial({ color: '#4a3d2c', emissive: '#ffb347' });
  private readonly plazaGlass = new THREE.MeshStandardMaterial({ color: '#53482f', emissive: '#ffd58a' });
  private readonly pavement: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;

  private readonly lampLights = [new THREE.PointLight('#ffa23c', 0, 14, 1.2), new THREE.PointLight('#ffa23c', 0, 14, 1.2)];
  private readonly rainStreaks: THREE.LineSegments;
  private readonly rainUniforms = { uTime: { value: 0 }, uAmount: { value: 0 }, uDrift: { value: 0 } };

  constructor(private readonly route: Route42E) {
    this.group.userData.semanticClass = 'city';
    this.group.add(this.sway);
    this.sway.add(this.turn);
    this.turn.add(this.content);

    this.pavement = new THREE.Mesh(
      new THREE.PlaneGeometry(700, 700).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: '#837a6e', roughness: 0.96 }),
    );
    this.pavement.position.y = ROAD - 0.05;
    this.sway.add(this.pavement);

    for (const building of route.buildings) {
      const key = `${Math.floor(building.x / HASH_CELL)},${Math.floor(building.z / HASH_CELL)}`;
      let cell = this.buildingGrid.get(key);
      if (!cell) this.buildingGrid.set(key, (cell = []));
      cell.push(building);
    }

    this.road = new RoadRibbon(this.content, route);
    this.landmarks = new Landmarks(this.content, route);

    const geometry = <T extends THREE.BufferGeometry>(g: T): T => (this.geometries.push(g), g);
    const material = <T extends THREE.Material>(m: T): T => (this.materials.push(m), m);
    const box = geometry(new THREE.BoxGeometry(1, 1, 1));
    const cylinder = geometry(new THREE.CylinderGeometry(1, 1, 1, 9));
    const blob = geometry(new THREE.IcosahedronGeometry(1, 2));
    const frond = geometry(new THREE.SphereGeometry(1, 8, 6).translate(0, 0, 0.92));
    const midCylinder = geometry(new THREE.CylinderGeometry(1, 1, 1, 5, 1, true));
    const midBlob = geometry(new THREE.IcosahedronGeometry(1, 1));
    const midFrond = geometry(new THREE.SphereGeometry(1, 5, 4).translate(0, 0, 0.92));
    const sag = geometry(
      new THREE.TubeGeometry(
        new THREE.QuadraticBezierCurve3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, -0.75, 0.5), new THREE.Vector3(0, 0, 1)),
        10,
        0.014,
        3,
      ),
    );
    const matte = (color: string, roughness = 0.9, metalness = 0) =>
      material(applySurfacePaint(new THREE.MeshStandardMaterial({ color, roughness, metalness }), 'city'));
    const white = matte('#ffffff', 0.85);
    const concrete = matte('#9b958c', 0.95);
    const metal = matte('#4a4744', 0.7, 0.3);
    const bark = matte('#5a4534', 1);
    const shedPaint = matte('#2f6f78', 0.6);
    const facades = [facadeMaterial('shopfront'), facadeMaterial('midrise'), facadeMaterial('glass')].map(material);
    const skyline = material(applySurfacePaint(new THREE.MeshLambertMaterial(), 'city'));
    for (const m of [...this.signMaterials, this.lampGlass, this.plazaGlass]) material(m);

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
    // Capacities are per wedge.
    const tier = (near: boolean): TierPools => ({
      walls: facades.map((m, kind) => bucketed(box, m, [700, 300, 200][kind]!, near)),
      parapets: bucketed(box, concrete, 900, near),
      trunks: bucketed(near ? cylinder : midCylinder, bark, 200, near),
      canopies: bucketed(near ? blob : midBlob, white, 900, near),
      fronds: bucketed(near ? frond : midFrond, white, 500, near),
      poles: bucketed(cylinder, concrete, 80, near),
      bars: bucketed(box, metal, 200, near),
      shedRoofs: single(box, shedPaint, 20, near),
    });
    this.tiers = [tier(true), tier(false)];
    this.farWalls = [700, 300, 300].map((capacity) => bucketed(box, skyline, capacity));
    this.storefronts = bucketed(box, matte('#2f2a27', 0.5, 0.2), 300);
    this.awnings = bucketed(box, white, 300, true);
    this.wires = bucketed(sag, metal, 200, true);
    this.signs = this.signMaterials.map((m) => single(box, m, 140));
    this.lampGlows = single(box, this.lampGlass, 100);
    this.plazaGlows = single(blob, this.plazaGlass, 300);

    this.group.add(...this.lampLights);
    this.rainStreaks = this.buildRain();
    this.group.add(this.rainStreaks);
  }

  update(elapsed: number, physics: JeepPhysics, look: CityLook, sunDir: THREE.Vector3): void {
    const jeep = physics.pose;
    Object.assign(this.jeep, jeep);
    if (Number.isNaN(this.builtAt) || Math.abs(this.route.delta(this.builtAt, physics.s)) > REBUILD_EVERY) {
      this.rebuild(physics.s);
    }

    // The cabin is static, so the world turns, slides and bounces around it.
    this.sway.position.y = -physics.heave;
    this.sway.rotation.set(-physics.pitch * 0.5, 0, -physics.roll * 0.7);
    this.turn.rotation.y = jeep.heading;
    this.content.position.set(this.origin.x - jeep.x, 0, this.origin.y - jeep.z);
    this.gateShadows(sunDir);

    facadeUniforms.uWindowGlow.value = look.windowGlow;
    for (const material of this.signMaterials) material.emissiveIntensity = look.windowGlow * 0.55;
    for (const material of this.landmarks.signs) material.emissiveIntensity = 0.05 + look.windowGlow * 0.5;
    this.lampGlass.emissiveIntensity = look.streetlight * 6;
    this.plazaGlass.emissiveIntensity = 0.1 + look.streetlight * 3;
    this.road.setWetness(look.rain);
    this.updateLamps(look);

    this.rainUniforms.uTime.value = elapsed;
    this.rainUniforms.uAmount.value = look.rain;
    this.rainUniforms.uDrift.value = physics.speed / 12;
    this.rainStreaks.visible = look.rain > 0.01;
  }

  /** Forces a full rebuild on the next frame (after a route jump). */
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
    for (const pool of this.pools) pool.dispose();
    this.road.dispose();
    this.landmarks.dispose();
    for (const geometry of this.geometries) geometry.dispose();
    for (const sign of this.signMaterials) sign.map?.dispose();
    for (const material of this.materials) material.dispose();
    this.pavement.geometry.dispose();
    this.pavement.material.dispose();
    this.rainStreaks.geometry.dispose();
    (this.rainStreaks.material as THREE.Material).dispose();
    this.group.removeFromParent();
  }

  /** Puts every landmark in the scene (or back out), so its buffers can be uploaded up front. */
  stageLandmarks(all: boolean): void {
    this.landmarks.stage(all);
    if (!all) this.invalidate();
  }

  /**
   * Shadows only matter if they can reach the cabin, so wedges lying wholly
   * down-sun (including the blind side behind the bench) skip the shadow pass.
   */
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
    // Sample along the windows, on whichever side faces the sun.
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

  // --- streaming ---------------------------------------------------------------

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
    for (const p of this.pools) p.begin();

    this.road.rebuild(s, jx, jz);
    this.streamBuildings(cx, cz, jx, jz);
    this.streamRoadside(s, jx, jz);
    this.landmarks.rebuild(jx, jz, jx, jz, this.occluders);

    for (const p of this.pools) p.commit();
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
    // Nearest first, so a full pool drops only the far ones.
    const found: BuildingPrism[] = [];
    this.nearbyBuildings(cx, cz, BUILDING_RADIUS, (b) => {
      if (Math.hypot(b.x - jx, b.z - jz) < REACH) found.push(b);
    });
    found.sort((a, b) => (a.x - jx) ** 2 + (a.z - jz) ** 2 - ((b.x - jx) ** 2 + (b.z - jz) ** 2));
    for (const b of found) this.building(b, Math.hypot(b.x - jx, b.z - jz));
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
    if (tier === 0 || hash(seed, 6) < 0.35) {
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

  /** Awning, sign and dark ground floor on whichever face looks onto a road. */
  private shopfront(b: BuildingPrism, seed: number): void {
    const cos = Math.cos(b.rot);
    const sin = Math.sin(b.rot);
    // Outward normals and lengths of the four faces.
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
      this.storefronts.add(x + nx * 0.03, ROAD + 1.15, z + nz * 0.03, width * 0.72, 2.1, 0.06, yaw);
      if (hash(seed, 2) < 0.78) {
        const color = AWNING_COLORS[Math.floor(hash(seed, 3) * AWNING_COLORS.length)]!;
        this.awnings.add(x + nx * 0.45, ROAD + 2.45, z + nz * 0.45, width * 0.86, 0.08, 1.0, yaw, color, 0.22);
      }
      if (hash(seed, 4) < 0.65) {
        const sign = this.signs[Math.floor(hash(seed, 5) * this.signs.length)]!;
        sign.add(x + nx * 0.08, ROAD + 2.95, z + nz * 0.08, Math.min(width * 0.8, 3.4), 0.55, 0.08, yaw);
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
    const total = Math.floor(this.route.length / STATION);
    const campus = this.route.data.features.find((f) => f.type === 'upcebu');

    for (let n = first; n <= first + STATIONS_BEHIND + STATIONS_AHEAD; n++) {
      const k = ((n % total) + total) % total;
      const at = k * STATION;
      const district = this.route.districtAt(at);
      const junction = this.road.nearJunction(at, 8);
      this.route.pose(at, this.pose);
      const onCampus = campus !== undefined && Math.hypot(this.pose.x - campus.x, this.pose.z - campus.z) < 150;
      const near = Math.hypot(this.pose.x - jx, this.pose.z - jz) < 110;

      for (const side of [1, -1] as const) {
        const kerb = side > 0 ? LATERAL.sidewalkRight : LATERAL.sidewalkLeft;
        if (!junction) this.infill(k, side, district, kerb, onCampus, near);
      }

      if (district === 'itpark') {
        // Salinas Drive: palms in step along both kerbs, lit from below at night.
        if (!junction) {
          for (const lateral of [LATERAL.sidewalkRight - 0.35, LATERAL.sidewalkLeft + 0.35]) {
            this.route.offset(at + 2, lateral, this.pose2);
            // Fronds on the opening stretch are too sparse to count against the sun.
            const shades = near && !(lateral > 0 && at < SUNLIT_START);
            this.palm(this.pose2.x, this.pose2.z, 1.05, k + Math.round(lateral), shades);
            this.plazaGlows.add(this.pose2.x - this.origin.x, ROAD + 0.35, this.pose2.z - this.origin.y, 0.12, 0.12, 0.12);
          }
        }
      } else if (k % 3 === 0) {
        this.utilityPole(at, near);
      }

      if (k % 4 === 1) this.streetLamp(at, 1);
      if (k % 4 === 3) this.streetLamp(at, -1);
    }

    for (const mark of this.route.landmarks) {
      const d = this.route.delta(s, mark.s);
      if (d > -90 && d < 200) this.stopShed(mark.s + 16);
    }
  }

  /** Fills frontage that OpenStreetMap has not mapped, the same way every visit. */
  private infill(k: number, side: 1 | -1, district: District, kerb: number, onCampus: boolean, near: boolean): void {
    const at = k * STATION + 3;
    const roll = hash(k, side, 1);
    const jitter = hash(k, side, 2);
    const depth = 4 + hash(k, side, 3) * 2.5;
    const setback = district === 'itpark' ? 10 : 0.6 + jitter * 1.6;
    this.route.offset(at, kerb + side * (setback + depth / 2), this.pose2);
    const { x, z, heading } = this.pose2;

    if (onCampus) {
      if (roll < 0.8 && !this.occupied(x, z, 3)) this.acacia(x, z, 1.1 + jitter * 0.5, k * 2 + side, near);
      return;
    }
    if (this.occupied(x, z, 4.2)) return;
    if (this.route.data.features.some((f) => Math.hypot(x - f.x, z - f.z) < (FORECOURT[f.type] ?? 0))) return;

    const shopChance: Record<District, number> = {
      itpark: 0.3,
      uptown: 0.5,
      capitol: 0.5,
      banawa: 0.72,
      labangon: 0.72,
      south_highway: 0.62,
      tabunok: 0.66,
      talisay: 0.46,
    };

    if (roll < shopChance[district]) {
      const width = 6 + jitter * 1.6;
      let h = 3.2 + hash(k, side, 4) * 4;
      let kind = 0;
      if (district === 'itpark') {
        if (k % 3 !== 0 || (side > 0 && at < SUNLIT_START)) return;
        h = 24 + hash(k, side, 4) * 30;
        kind = 2;
      } else if ((district === 'uptown' || district === 'capitol') && hash(k, side, 5) < 0.3) {
        h += 6;
        kind = 1;
      }
      const w = kind === 2 ? 13 : depth;
      const length = kind === 2 ? 13 : width;
      if (!this.route.isClearOfRoad(x, z, ROAD_CLEAR + Math.max(w, length) * 0.5)) return;
      this.building({ x, z, w, d: length, rot: -heading, h, kind }, Math.hypot(x - this.origin.x, z - this.origin.y));
    } else if (roll < 0.9 && this.route.isClearOfRoad(x, z, ROAD_CLEAR + 1)) {
      const shades = near && !(district === 'itpark' && side > 0 && at < SUNLIT_START);
      if (district === 'itpark' || (district === 'talisay' && jitter < 0.4)) this.palm(x, z, 0.9 + jitter * 0.3, k, shades);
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
    this.trunk(pools, x, z, 0.14 * scale, height);
    const color = LEAF_COLORS[Math.floor(hash(seed, 9) * LEAF_COLORS.length)]!;
    // Mid-tier crowns use fewer, slightly fuller clumps.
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
    const height = 5.4 * scale;
    if (near) this.occluders.push(occluder(x, z, 2.4 * scale, 2.4 * scale, 0, ROAD + height - 0.7, ROAD + height + 0.4, 0.5));
    const tier = this.tierAt(x, z);
    if (tier === 2) return;
    const pools = this.tiers[tier];
    this.trunk(pools, x, z, 0.11 * scale, height);
    const color = LEAF_COLORS[Math.floor(hash(seed, 11) * LEAF_COLORS.length)]!;
    const count = tier === 0 ? 8 : 6;
    for (let i = 0; i < count; i++) {
      const yaw = (i / count) * Math.PI * 2 + hash(seed, i);
      pools.fronds.add(x - this.origin.x, ROAD + height, z - this.origin.y, 0.28 * scale, 0.05, 1.15 * scale, yaw, color, 0.12 + hash(seed, i, 2) * 0.4);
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
    const z = base.z - this.origin.y;
    // Unit vector from the post back over the road.
    const ix = -side * Math.cos(base.heading);
    const iz = -side * Math.sin(base.heading);
    const yaw = -base.heading;
    const tier = this.tierAt(base.x, base.z);
    if (tier !== 2) {
      this.tiers[tier].poles.add(x, ROAD + 3, z, 0.07, 6, 0.07);
      this.tiers[tier].bars.add(x + ix * 0.6, ROAD + 5.95, z + iz * 0.6, 1.25, 0.08, 0.08, yaw);
    }
    this.lampGlows.add(x + ix * 1.2, ROAD + 5.86, z + iz * 1.2, 0.42, 0.14, 0.24, yaw);
    this.lamps.push({ x: base.x + ix * 1.2, z: base.z + iz * 1.2, side: side > 0 ? 0 : 1 });
  }

  /** A waiting shed with a bench, open toward the road. */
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
    // One light per side rides the nearest lamp; its range is under the spacing.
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

/** Slab test of a ray against a yawed box. */
function rayHits(o: Occluder, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): boolean {
  const px = ox - o.x;
  const pz = oz - o.z;
  // Into the box's frame: its +X is (cos, -sin) and +Z is (sin, cos) in (x, z).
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

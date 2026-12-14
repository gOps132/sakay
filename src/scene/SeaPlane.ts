import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { CebuCoast, RoutePose } from '../route/CebuRouteEngine';
import { createSeaMaterial } from '../shaders/sea';
import { CABIN } from './layout';

const ROAD = CABIN.road;
const SEA_LEVEL = ROAD - 1.4;
const LAND_LEVEL = ROAD - 0.08;
const SEAWALL_TOP = ROAD - 0.04;
const SEAWALL_BOTTOM = ROAD - 2.45;

export interface SeaLook {
  sunColor: THREE.Color;
  sunDisk: number;
  skyTop: THREE.Color;
  skyHorizon: THREE.Color;
  fogColor: THREE.Color;
  streetlight: number;
  rain: number;
  haze: number;
}

const DEEP_GOLDEN = new THREE.Color('#094d8c');
const SHALLOW_GOLDEN = new THREE.Color('#188eb5');
const DEEP_RAINY = new THREE.Color('#0f4470');
const SHALLOW_RAINY = new THREE.Color('#227096');
const DEEP_NIGHT = new THREE.Color('#062148');
const SHALLOW_NIGHT = new THREE.Color('#104173');
const scratchDeep = new THREE.Color();
const scratchShallow = new THREE.Color();

/**
 * Cebu Strait & Mactan Channel ocean plane + real OSM coastline landmass & seawall embankment.
 * Land sits 1.32 m above sea level so water never z-fights inland streets, while coastal roads
 * and bridges open cleanly onto Fresnel sky-reflecting ocean out to the horizon.
 */
export class SeaPlane {
  private readonly waterMesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly landMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly seawallMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;

  constructor(coast: CebuCoast, turnParent: THREE.Object3D, contentParent: THREE.Object3D) {
    // 1. Expansive ocean plane centered on the jeep, compass-aligned in city.turn.
    const waterGeo = new THREE.PlaneGeometry(2800, 2800, 1, 1).rotateX(-Math.PI / 2);
    const waterMat = createSeaMaterial();
    this.waterMesh = new THREE.Mesh(waterGeo, waterMat);
    this.waterMesh.position.y = SEA_LEVEL;
    this.waterMesh.frustumCulled = false;
    this.waterMesh.userData.semanticClass = 'water';
    turnParent.add(this.waterMesh);

    // 2. Real Metro Cebu + Mactan + Olango landmass polygons at ground level.
    const landGeo = buildLandGeometry(coast.landPolygons);
    const landMat = new THREE.MeshStandardMaterial({
      color: '#80776b',
      roughness: 0.96,
      side: THREE.DoubleSide,
    });
    this.landMesh = new THREE.Mesh(landGeo, landMat);
    this.landMesh.position.y = LAND_LEVEL;
    this.landMesh.receiveShadow = true;
    this.landMesh.frustumCulled = false;
    this.landMesh.userData.semanticClass = 'city';
    contentParent.add(this.landMesh);

    // 3. Coastal seawall / embankment skirt dropping below sea level along every shoreline edge.
    const seawallGeo = buildSeawallGeometry(coast.landPolygons);
    const seawallMat = new THREE.MeshStandardMaterial({
      color: '#6b645a',
      roughness: 0.92,
      side: THREE.DoubleSide,
    });
    this.seawallMesh = new THREE.Mesh(seawallGeo, seawallMat);
    this.seawallMesh.frustumCulled = false;
    this.seawallMesh.userData.semanticClass = 'city';
    contentParent.add(this.seawallMesh);
  }

  update(
    simTime: number,
    origin: THREE.Vector2,
    jeep: RoutePose,
    look: SeaLook,
    sunDir: THREE.Vector3,
  ): void {
    // Keep landmass, seawall & ocean height aligned below the jeep (drops cleanly as jeep climbs a bridge!).
    this.landMesh.position.set(-origin.x, LAND_LEVEL, -origin.y);
    this.seawallMesh.position.set(-origin.x, 0, -origin.y);
    this.waterMesh.position.y = SEA_LEVEL - jeep.y;

    const u = this.waterMesh.material.uniforms;
    u.uTime!.value = simTime;
    (u.uWorldOffset!.value as THREE.Vector2).set(jeep.x, jeep.z);
    (u.uSunDir!.value as THREE.Vector3).copy(sunDir);
    (u.uSunColor!.value as THREE.Color).copy(look.sunColor);
    u.uSunDisk!.value = look.sunDisk;
    (u.uSkyTop!.value as THREE.Color).copy(look.skyTop);
    (u.uSkyHorizon!.value as THREE.Color).copy(look.skyHorizon);
    (u.uFogColor!.value as THREE.Color).copy(look.fogColor);
    u.uNightGlow!.value = look.streetlight;
    u.uRain!.value = look.rain;
    u.uHaze!.value = look.haze;

    // Blend deep & coastal Cebu Strait blues smoothly with mood (golden / rainy / night).
    scratchDeep.copy(DEEP_GOLDEN).lerp(DEEP_RAINY, look.rain).lerp(DEEP_NIGHT, look.streetlight);
    scratchShallow.copy(SHALLOW_GOLDEN).lerp(SHALLOW_RAINY, look.rain).lerp(SHALLOW_NIGHT, look.streetlight);
    (u.uDeepColor!.value as THREE.Color).copy(scratchDeep);
    (u.uShallowColor!.value as THREE.Color).copy(scratchShallow);
  }

  dispose(): void {
    this.waterMesh.removeFromParent();
    this.waterMesh.geometry.dispose();
    this.waterMesh.material.dispose();
    this.landMesh.removeFromParent();
    this.landMesh.geometry.dispose();
    this.landMesh.material.dispose();
    this.seawallMesh.removeFromParent();
    this.seawallMesh.geometry.dispose();
    this.seawallMesh.material.dispose();
  }
}

function buildLandGeometry(polygons: readonly [number, number][][]): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const poly of polygons) {
    if (poly.length < 4) continue;
    const shape = new THREE.Shape();
    shape.moveTo(poly[0]![0], -poly[0]![1]);
    for (let i = 1; i < poly.length; i++) {
      shape.lineTo(poly[i]![0], -poly[i]![1]);
    }
    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    geo.deleteAttribute('uv');
    parts.push(geo.index ? geo.toNonIndexed() : geo);
    if (geo.index) geo.dispose();
  }
  if (parts.length === 0) return new THREE.PlaneGeometry(700, 700).rotateX(-Math.PI / 2);
  const merged = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

function buildSeawallGeometry(polygons: readonly [number, number][][]): THREE.BufferGeometry {
  let segs = 0;
  for (const poly of polygons) {
    for (let i = 0; i < poly.length - 1; i++) {
      const a = poly[i]!;
      const b = poly[i + 1]!;
      // Skip the artificial far-west closing edge of mainland Cebu.
      if (a[0] < -14000 && b[0] < -14000) continue;
      segs++;
    }
  }
  const positions = new Float32Array(segs * 6 * 3);
  const normals = new Float32Array(segs * 6 * 3);
  let ptr = 0;

  for (const poly of polygons) {
    for (let i = 0; i < poly.length - 1; i++) {
      const a = poly[i]!;
      const b = poly[i + 1]!;
      if (a[0] < -14000 && b[0] < -14000) continue;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz) || 1;
      // Right-hand outward seaward normal of south->north coastline.
      const nx = -dz / len;
      const nz = dx / len;

      // Two triangles per vertical seawall quad (slightly sloped outward at the base like riprap).
      const ax0 = a[0];
      const az0 = a[1];
      const bx0 = b[0];
      const bz0 = b[1];
      const ax1 = ax0 + nx * 1.6;
      const az1 = az0 + nz * 1.6;
      const bx1 = bx0 + nx * 1.6;
      const bz1 = bz0 + nz * 1.6;

      positions.set(
        [
          ax0, SEAWALL_TOP, az0,
          bx0, SEAWALL_TOP, bz0,
          ax1, SEAWALL_BOTTOM, az1,
          bx0, SEAWALL_TOP, bz0,
          bx1, SEAWALL_BOTTOM, bz1,
          ax1, SEAWALL_BOTTOM, az1,
        ],
        ptr,
      );
      for (let v = 0; v < 6; v++) {
        normals[ptr + v * 3] = nx;
        normals[ptr + v * 3 + 1] = 0.25;
        normals[ptr + v * 3 + 2] = nz;
      }
      ptr += 18;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return geo;
}

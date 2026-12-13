import * as THREE from 'three';
import { createRoutePose, type Feature, type Route42E } from '../../route/Route42E';
import type { AssetLibrary, HeroLandmark } from '../AssetLibrary';
import { CABIN } from '../layout';
import { signMaterial } from './materials';
import { LATERAL } from './RoadRibbon';

const ROAD = CABIN.road;

/** A box that blocks sunlight, in world space. */
export interface Occluder {
  x: number;
  z: number;
  /** half extents along the box's own X and Z */
  hx: number;
  hz: number;
  cos: number;
  sin: number;
  y0: number;
  y1: number;
  density: number;
}

export function occluder(x: number, z: number, w: number, d: number, rot: number, y0: number, y1: number, density = 1): Occluder {
  return { x, z, hx: w / 2, hz: d / 2, cos: Math.cos(rot), sin: Math.sin(rot), y0, y1, density };
}

interface Site {
  group: THREE.Group;
  x: number;
  z: number;
  /** How far away it is still worth drawing. */
  range: number;
  occluders: Occluder[];
}

const unitBox = new THREE.BoxGeometry(1, 1, 1);
const CLEAR = 'rgba(0,0,0,0)';

function box(
  parent: THREE.Object3D,
  material: THREE.Material,
  size: [number, number, number],
  position: [number, number, number],
  castShadow = true,
): THREE.Mesh {
  const mesh = new THREE.Mesh(unitBox, material);
  mesh.scale.set(...size);
  mesh.position.set(...position);
  mesh.castShadow = castShadow;
  parent.add(mesh);
  return mesh;
}

/** The unmistakable places along 42E, each built once and shown when near. */
export class Landmarks {
  readonly signs: THREE.MeshStandardMaterial[] = [];
  private readonly sites: Site[] = [];

  private readonly stone = new THREE.MeshStandardMaterial({ color: '#efe6d2', roughness: 0.8 });
  private readonly stoneShade = new THREE.MeshStandardMaterial({ color: '#b9ae98', roughness: 0.9 });
  private readonly dark = new THREE.MeshStandardMaterial({ color: '#3b3732', roughness: 0.85 });
  private readonly concrete = new THREE.MeshStandardMaterial({ color: '#9d978d', roughness: 0.95 });

  constructor(
    private readonly parent: THREE.Object3D,
    private readonly route: Route42E,
    private readonly exteriors: AssetLibrary['landmarks'],
  ) {
    for (const feature of route.data.features) {
      if (feature.type === 'capitol') this.capitol(feature);
      else if (feature.type === 'jysquare') this.mall(feature);
      else if (feature.type === 'tcc') this.college(feature);
      else this.campusFrontage(feature);
    }
    this.itParkMonument();
    this.flyover();
  }

  /** Re-seats every site against the new floating origin; returns nearby blockers. */
  rebuild(jeepX: number, jeepZ: number, originX: number, originZ: number, out: Occluder[]): void {
    for (const site of this.sites) {
      const distance = Math.hypot(site.x - jeepX, site.z - jeepZ);
      // Out-of-range sites leave the scene graph altogether.
      this.attach(site, distance < site.range);
      site.group.position.set(site.x - originX, 0, site.z - originZ);
      if (distance < 140) out.push(...site.occluders);
    }
  }

  /** Attaches every site at once, so a warm-up frame can upload them all. */
  stage(all: boolean): void {
    for (const site of this.sites) this.attach(site, all);
  }

  /**
   * Detaches every site and frees its geometry, materials and sign textures. The exterior
   * models belong to `AssetLibrary`, which frees them.
   */
  dispose(): void {
    const materials = new Set<THREE.Material>([this.stone, this.stoneShade, this.dark, this.concrete]);
    const geometries = new Set<THREE.BufferGeometry>([unitBox]);
    for (const site of this.sites) {
      site.group.traverse((object) => {
        const mesh = object as Partial<THREE.Mesh>;
        if (mesh.geometry) geometries.add(mesh.geometry);
        if (mesh.material) materials.add(mesh.material as THREE.Material);
      });
      this.attach(site, false);
    }
    for (const { geometry, material } of Object.values(this.exteriors)) {
      geometries.delete(geometry);
      materials.delete(material);
    }
    for (const geometry of geometries) geometry.dispose();
    for (const sign of this.signs) sign.map?.dispose();
    for (const material of materials) material.dispose();
    this.sites.length = 0;
  }

  private attach(site: Site, wanted: boolean): void {
    if (wanted === (site.group.parent !== null)) return;
    if (wanted) this.parent.add(site.group);
    else site.group.removeFromParent();
  }

  private site(x: number, z: number, rot: number, range = 320): { group: THREE.Group; site: Site } {
    const group = new THREE.Group();
    const inner = new THREE.Group();
    inner.rotation.y = rot;
    group.add(inner);
    const site: Site = { group, x, z, range, occluders: [] };
    this.sites.push(site);
    return { group: inner, site };
  }

  private sign(
    parent: THREE.Object3D,
    text: string,
    background: string,
    ink: string,
    size: [number, number],
    position: [number, number, number],
  ): void {
    const material = signMaterial(text, background, ink, Math.round((64 * size[0]) / size[1]));
    // A clear background leaves a model's own signage panel showing behind the letters.
    material.transparent = background === CLEAR;
    this.signs.push(material);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(...size), material);
    mesh.position.set(...position);
    parent.add(mesh);
  }

  /**
   * A hero landmark model (`assets/exteriors/queue.json`): its origin is the footprint
   * centre at ground level and its front is +Z, as route features are.
   */
  private hero(type: HeroLandmark, f: Feature, range?: number): { group: THREE.Group; site: Site } {
    const built = this.site(f.x, f.z, f.rot, range);
    const mesh = new THREE.Mesh(this.exteriors[type].geometry, this.exteriors[type].material);
    mesh.position.y = ROAD;
    mesh.castShadow = true;
    built.group.add(mesh);
    return built;
  }

  /** Cebu Provincial Capitol: pale neoclassical wings, portico and domed rotunda. */
  private capitol(f: Feature): void {
    const { site } = this.hero('capitol', f, 380);
    site.occluders.push(
      occluder(f.x, f.z, f.w, f.d * 0.8, f.rot, ROAD, ROAD + 12),
      occluder(f.x, f.z, 13, 13, f.rot, ROAD + 12, ROAD + 23),
    );
  }

  /** JY Square: a broad, banded commercial front; the name goes on its raised panel. */
  private mall(f: Feature): void {
    const { group, site } = this.hero('jysquare', f);
    this.sign(group, 'JY SQUARE MALL', CLEAR, '#8e2a20', [16.8, 3], [0, ROAD + 12.1, 8.36]);
    site.occluders.push(occluder(f.x, f.z, f.w, f.d, f.rot, ROAD, ROAD + 13.2));
  }

  private college(f: Feature): void {
    const { group, site } = this.hero('tcc', f);
    this.sign(group, 'TALISAY CITY COLLEGE', CLEAR, '#f7e7a8', [13.8, 1.1], [0, ROAD + 9.33, 6.82]);
    // Gate posts out front.
    const front = f.d / 2;
    for (const x of [-5, 5]) box(group, this.stone, [0.9, 3.6, 0.9], [x, ROAD + 1.8, front + 2.6]);
    box(group, this.stoneShade, [11, 0.6, 0.6], [0, ROAD + 3.9, front + 2.6]);
    site.occluders.push(occluder(f.x, f.z, f.w, f.d, f.rot, ROAD, ROAD + 10.9));
  }

  /** UP Cebu keeps its frontage open: a low wall and a sign under the acacias. */
  private campusFrontage(f: Feature): void {
    let bestS = 0;
    let best = Infinity;
    const pose = createRoutePose();
    for (let s = 0; s < this.route.turnaround; s += 4) {
      this.route.pose(s, pose);
      const d = Math.hypot(pose.x - f.x, pose.z - f.z);
      if (d < best) {
        best = d;
        bestS = s;
      }
    }
    this.route.pose(bestS, pose);
    const right = (f.x - pose.x) * Math.cos(pose.heading) + (f.z - pose.z) * Math.sin(pose.heading) > 0;
    const lateral = right ? LATERAL.sidewalkRight + 0.6 : LATERAL.sidewalkLeft - 0.6;
    for (let along = -48; along <= 48; along += 12) {
      this.route.offset(bestS + along, lateral, pose);
      // Face the road: the wall's +Z points back across the lane.
      const yaw = (right ? Math.PI / 2 : -Math.PI / 2) - pose.heading + Math.PI;
      const { group } = this.site(pose.x, pose.z, yaw, 220);
      box(group, this.stone, [11.4, 1.0, 0.35], [0, ROAD + 0.5, 0], false);
      for (let x = -5.4; x <= 5.4; x += 0.9) box(group, this.dark, [0.07, 0.9, 0.07], [x, ROAD + 1.45, 0], false);
      if (along === 0) {
        box(group, this.stoneShade, [10.6, 1.7, 0.45], [0, ROAD + 1.75, 0]);
        this.sign(group, 'UNIVERSITY OF THE PHILIPPINES CEBU', '#6d1526', '#f4d66b', [10.2, 1.3], [0, ROAD + 1.75, 0.24]);
      }
    }
  }

  private itParkMonument(): void {
    const pose = createRoutePose();
    this.route.offset(46, LATERAL.sidewalkRight + 1.6, pose);
    const { group } = this.site(pose.x, pose.z, -Math.PI / 2 - pose.heading, 200);
    box(group, this.dark, [9, 1.9, 0.7], [0, ROAD + 0.95, 0]);
    this.sign(group, 'CEBU IT PARK', '#12202e', '#d9f2ff', [8.4, 1.3], [0, ROAD + 1.05, 0.37]);
  }

  /** Tabunok Flyover, following the real viaduct. */
  private flyover(): void {
    const line = this.route.data.flyover;
    if (line.length < 2) return;
    const deckY = ROAD + 6.4;
    for (let i = 0; i < line.length - 1; i++) {
      const [ax, az] = line[i]!;
      const [bx, bz] = line[i + 1]!;
      const length = Math.hypot(bx - ax, bz - az);
      const pieces = Math.max(1, Math.round(length / 18));
      const yaw = Math.atan2(bx - ax, bz - az);
      for (let k = 0; k < pieces; k++) {
        const t = (k + 0.5) / pieces;
        const x = ax + (bx - ax) * t;
        const z = az + (bz - az) * t;
        const { group, site } = this.site(x, z, yaw, 380);
        const span = length / pieces + 0.2;
        box(group, this.concrete, [9, 0.85, span], [0, deckY, 0]);
        for (const side of [-4.4, 4.4]) box(group, this.stoneShade, [0.25, 0.9, span], [side, deckY + 0.85, 0]);
        site.occluders.push(occluder(x, z, 9, span, yaw, deckY - 0.45, deckY + 1.3));
        // Piers stand only where they miss the road below.
        for (const offset of [0, -4, 4, -7, 7]) {
          const px = x + Math.cos(yaw) * offset;
          const pz = z - Math.sin(yaw) * offset;
          if (!this.route.isClearOfRoad(px, pz, 5.8)) continue;
          box(group, this.concrete, [1.1, deckY - ROAD - 0.4, 1.1], [offset, ROAD + (deckY - ROAD - 0.4) / 2, 0]);
          box(group, this.concrete, [Math.abs(offset) + 3, 0.7, 1.3], [offset / 2, deckY - 0.7, 0]);
          break;
        }
      }
    }
  }
}

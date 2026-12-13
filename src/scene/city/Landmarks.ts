import * as THREE from 'three';
import { createRoutePose, type Feature, type Route42E } from '../../route/Route42E';
import { paintSurfaces } from '../../shaders/surfacePaint';
import { CABIN } from '../layout';
import { facadeMaterial, signMaterial } from './materials';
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
  private readonly pale = facadeMaterial('midrise');

  constructor(
    private readonly parent: THREE.Object3D,
    private readonly route: Route42E,
  ) {
    this.pale.color.set('#e6d3b4');
    for (const feature of route.data.features) {
      if (feature.type === 'capitol') this.capitol(feature);
      else if (feature.type === 'jysquare') this.mall(feature);
      else if (feature.type === 'tcc') this.college(feature);
      else this.campusFrontage(feature);
    }
    this.itParkMonument();
    this.flyover();
    for (const site of this.sites) paintSurfaces(site.group, 'city');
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

  /** Detaches every site and frees its geometry, materials and sign textures. */
  dispose(): void {
    const materials = new Set<THREE.Material>([this.stone, this.stoneShade, this.dark, this.concrete, this.pale]);
    const geometries = new Set<THREE.BufferGeometry>([unitBox]);
    for (const site of this.sites) {
      site.group.traverse((object) => {
        const mesh = object as Partial<THREE.Mesh>;
        if (mesh.geometry) geometries.add(mesh.geometry);
        if (mesh.material) materials.add(mesh.material as THREE.Material);
      });
      this.attach(site, false);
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
    this.signs.push(material);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(...size), material);
    mesh.position.set(...position);
    parent.add(mesh);
  }

  /** Cebu Provincial Capitol: pale neoclassical wings, portico and domed rotunda. */
  private capitol(f: Feature): void {
    const { group, site } = this.site(f.x, f.z, f.rot, 380);
    const front = f.d / 2;
    // Wings and the taller central pavilion.
    box(group, this.stone, [f.w, 8.4, f.d * 0.7], [0, ROAD + 4.2, -f.d * 0.15]);
    box(group, this.stone, [18, 11, f.d], [0, ROAD + 5.5, 0]);
    for (const x of [-f.w / 2 + 5, f.w / 2 - 5]) box(group, this.stone, [10, 9.4, f.d * 0.85], [x, ROAD + 4.7, -f.d * 0.07]);
    // Plinth, cornices.
    box(group, this.stoneShade, [f.w + 0.6, 1.2, f.d * 0.74], [0, ROAD + 0.6, -f.d * 0.14], false);
    box(group, this.stoneShade, [f.w + 0.8, 0.45, f.d * 0.74], [0, ROAD + 8.5, -f.d * 0.14]);
    box(group, this.stoneShade, [19, 0.6, f.d + 1], [0, ROAD + 11.2, 0]);
    // Colonnades on the wings, recessed windows behind.
    const column = new THREE.CylinderGeometry(0.32, 0.38, 1, 12);
    const wingFace = -f.d * 0.15 + (f.d * 0.7) / 2;
    for (let x = -f.w / 2 + 12; x <= f.w / 2 - 12; x += 2.6) {
      if (Math.abs(x) < 9.5) continue;
      const pillar = new THREE.Mesh(column, this.stone);
      pillar.scale.y = 5.6;
      pillar.position.set(x, ROAD + 4.2, wingFace + 0.7);
      pillar.castShadow = true;
      group.add(pillar);
      box(group, this.dark, [1.1, 3.4, 0.1], [x + 1.3, ROAD + 3.9, wingFace + 0.04], false);
    }
    box(group, this.stoneShade, [f.w - 18, 0.7, 1.4], [0, ROAD + 7.4, wingFace + 0.5]);
    // Portico with pediment.
    for (let x = -6.5; x <= 6.5; x += 2.6) {
      const pillar = new THREE.Mesh(column, this.stone);
      pillar.scale.set(1.35, 7.6, 1.35);
      pillar.position.set(x, ROAD + 5, front + 1.4);
      pillar.castShadow = true;
      group.add(pillar);
    }
    box(group, this.dark, [12, 6.4, 0.1], [0, ROAD + 4.4, front + 0.05], false);
    box(group, this.stone, [16, 1.1, 3], [0, ROAD + 9.35, front + 1]);
    const pediment = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 3), this.stone);
    pediment.rotation.x = Math.PI / 2;
    pediment.scale.set(9.2, 2.6, 2.6);
    pediment.position.set(0, ROAD + 11.2, front + 1);
    pediment.castShadow = true;
    group.add(pediment);
    // Rotunda: drum, dome, lantern.
    const drum = new THREE.Mesh(new THREE.CylinderGeometry(6.2, 6.4, 4.6, 32), this.stone);
    drum.position.set(0, ROAD + 13.6, 0);
    const dome = new THREE.Mesh(new THREE.SphereGeometry(6, 32, 18, 0, Math.PI * 2, 0, Math.PI / 2), this.stone);
    dome.position.set(0, ROAD + 15.9, 0);
    const lantern = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.3, 2.4, 16), this.stoneShade);
    lantern.position.set(0, ROAD + 22.6, 0);
    const finial = new THREE.Mesh(new THREE.ConeGeometry(0.9, 1.8, 16), this.stone);
    finial.position.set(0, ROAD + 24.6, 0);
    drum.castShadow = dome.castShadow = lantern.castShadow = true;
    group.add(drum, dome, lantern, finial);
    for (let a = 0; a < Math.PI * 2; a += Math.PI / 8) {
      box(group, this.dark, [0.7, 2.6, 0.2], [Math.sin(a) * 6.32, ROAD + 13.5, Math.cos(a) * 6.32], false).rotation.y = a;
    }

    site.occluders.push(
      occluder(f.x, f.z, f.w, f.d * 0.8, f.rot, ROAD, ROAD + 9),
      occluder(f.x, f.z, 13, 13, f.rot, ROAD + 9, ROAD + 22),
    );
  }

  /** JY Square: a broad, banded commercial front over an open plaza. */
  private mall(f: Feature): void {
    const { group, site } = this.site(f.x, f.z, f.rot);
    const front = f.d / 2;
    box(group, this.pale, [f.w, 13, f.d], [0, ROAD + 6.5, 0]);
    for (const y of [4.1, 7.6, 11.1]) box(group, this.stoneShade, [f.w + 0.8, 0.5, 1.1], [0, ROAD + y, front + 0.2]);
    box(group, this.dark, [f.w - 4, 3, 0.2], [0, ROAD + 1.8, front + 0.05], false);
    const canopy = new THREE.MeshStandardMaterial({ color: '#b2412f', roughness: 0.7 });
    box(group, canopy, [f.w - 6, 0.25, 2.4], [0, ROAD + 3.5, front + 1.1]);
    box(group, this.stone, [20, 4, 1.4], [0, ROAD + 14.4, front - 0.4]);
    this.sign(group, 'JY SQUARE MALL', '#b8322a', '#fff6e8', [18, 3], [0, ROAD + 14.5, front + 0.32]);
    site.occluders.push(occluder(f.x, f.z, f.w, f.d, f.rot, ROAD, ROAD + 14));
  }

  private college(f: Feature): void {
    const { group, site } = this.site(f.x, f.z, f.rot);
    const front = f.d / 2;
    box(group, this.pale, [f.w, 10.2, f.d], [0, ROAD + 5.1, 0]);
    const roof = new THREE.MeshStandardMaterial({ color: '#8f4b34', roughness: 0.8 });
    box(group, roof, [f.w + 1.4, 0.7, f.d + 1.4], [0, ROAD + 10.5, 0]);
    for (const y of [3.4, 6.7]) box(group, this.stone, [f.w + 0.4, 0.28, 1.3], [0, ROAD + y, front + 0.4]);
    for (let x = -f.w / 2 + 1; x <= f.w / 2; x += 4) box(group, this.stone, [0.35, 10, 0.35], [x, ROAD + 5, front + 0.95]);
    this.sign(group, 'TALISAY CITY COLLEGE', '#17436b', '#f7e7a8', [19, 2], [0, ROAD + 9.2, front + 1.16]);
    // Gate posts out front.
    for (const x of [-5, 5]) box(group, this.stone, [0.9, 3.6, 0.9], [x, ROAD + 1.8, front + 2.6]);
    box(group, this.stoneShade, [11, 0.6, 0.6], [0, ROAD + 3.9, front + 2.6]);
    site.occluders.push(occluder(f.x, f.z, f.w, f.d, f.rot, ROAD, ROAD + 11));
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

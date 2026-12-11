import * as THREE from 'three';
import { createRoutePose, type Route42E } from '../../route/Route42E';
import { CABIN } from '../layout';
import { canvasTexture } from '../materials';
import { InstancePool } from './InstancePool';

const ROAD = CABIN.road;
const BEHIND = 100;
const AHEAD = 240;
const ROW = 4;
const ROWS = (BEHIND + AHEAD) / ROW + 1;

/** Lateral offsets from the jeep lane, metres (positive = kerb side). */
export const LATERAL = {
  roadLeft: -8.0,
  roadRight: 2.8,
  centre: -2.6,
  walkKerb: 3.55,
  walkFar: -9.1,
  sidewalkRight: 4.9,
  sidewalkLeft: -10.1,
} as const;

interface Strip {
  left: number;
  right: number;
  y: number;
  /** Skip rows crossing a junction. */
  breaks: boolean;
  /** Only draw every other row (lane dashes). */
  dashed?: boolean;
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
}

/**
 * Road, kerbs, sidewalks and markings following the real spline. Rebuilt only
 * when the jeep has moved a fair way, into preallocated buffers.
 */
export class RoadRibbon {
  readonly material: THREE.MeshStandardMaterial;
  /** Arc positions of cross streets, sorted. */
  readonly junctions: number[] = [];

  private readonly strips: Strip[] = [];
  private readonly crossStreets: InstancePool;
  private readonly zebra: InstancePool;
  private readonly quad: THREE.PlaneGeometry;
  private readonly materials: THREE.Material[];
  private readonly pose = createRoutePose();

  constructor(
    parent: THREE.Object3D,
    private readonly route: Route42E,
  ) {
    const asphalt = asphaltTexture();
    this.material = new THREE.MeshStandardMaterial({ map: asphalt, color: '#b9b3ac', roughness: 0.9 });
    const flat = (color: string, roughness = 0.9) => new THREE.MeshStandardMaterial({ color, roughness });
    const paint = flat('#d8cfae', 0.6);
    const yellow = flat('#d3a834', 0.6);
    const pavement = flat('#948a7e', 0.95);
    const kerb = flat('#a9a49b');

    const strip = (
      material: THREE.Material,
      left: number,
      right: number,
      y: number,
      breaks = false,
      dashed = false,
    ) => {
      const geometry = new THREE.BufferGeometry();
      const positions = new Float32Array(ROWS * 2 * 3);
      const normals = new Float32Array(ROWS * 2 * 3);
      for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(ROWS * 2 * 2), 2));
      geometry.setIndex(new THREE.BufferAttribute(new Uint16Array((ROWS - 1) * 6), 1));
      geometry.boundingSphere = new THREE.Sphere();
      const mesh = new THREE.Mesh(geometry, material);
      mesh.receiveShadow = true;
      parent.add(mesh);
      this.strips.push({ left, right, y, breaks, dashed, mesh, geometry });
    };

    strip(this.material, LATERAL.roadLeft, LATERAL.roadRight, ROAD);
    strip(yellow, LATERAL.roadRight, LATERAL.roadRight + 0.22, ROAD + 0.13, true);
    strip(kerb, LATERAL.roadLeft - 0.22, LATERAL.roadLeft, ROAD + 0.13, true);
    strip(pavement, LATERAL.roadRight + 0.22, LATERAL.sidewalkRight, ROAD + 0.12, true);
    strip(pavement, LATERAL.sidewalkLeft, LATERAL.roadLeft - 0.22, ROAD + 0.12, true);
    strip(yellow, 2.3, 2.44, ROAD + 0.008, true);
    strip(paint, LATERAL.centre - 0.08, LATERAL.centre + 0.08, ROAD + 0.01, true, true);

    this.materials = [this.material, paint, yellow, pavement, kerb];
    this.quad = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.crossStreets = new InstancePool(parent, this.quad, this.material, 24, { receiveShadow: true });
    this.zebra = new InstancePool(parent, this.quad, paint, 400);

    this.findJunctions();
  }

  private findJunctions(): void {
    const candidates: number[] = [];
    for (let s = 0; s < this.route.length; s += ROW) {
      const k = Math.abs(this.route.kappaAt(s));
      if (k > 0.045 && k >= Math.abs(this.route.kappaAt(s - ROW)) && k >= Math.abs(this.route.kappaAt(s + ROW))) {
        candidates.push(s);
      }
    }
    candidates.push(...this.route.landmarks.map((m) => m.s).filter((s) => s > 20));
    candidates.sort((a, b) => a - b);
    for (const s of candidates) {
      if (this.junctions.length === 0 || s - this.junctions[this.junctions.length - 1]! > 28) this.junctions.push(s);
    }
  }

  nearJunction(s: number, radius = 6): boolean {
    return this.junctions.some((j) => Math.abs(this.route.delta(j, s)) < radius);
  }

  rebuild(s: number, originX: number, originZ: number): void {
    // Anchor rows to absolute stations so dashes don't crawl between rebuilds.
    const first = Math.floor((s - BEHIND) / ROW);
    const broken: boolean[] = [];
    for (let row = 0; row < ROWS; row++) broken.push(this.nearJunction(this.route.wrap((first + row) * ROW)));

    for (const strip of this.strips) {
      const position = strip.geometry.getAttribute('position') as THREE.BufferAttribute;
      const uv = strip.geometry.getAttribute('uv') as THREE.BufferAttribute;
      const index = strip.geometry.getIndex()!;
      let used = 0;
      for (let row = 0; row < ROWS; row++) {
        const station = (first + row) * ROW;
        for (let side = 0; side < 2; side++) {
          const lateral = side === 0 ? strip.left : strip.right;
          this.route.offset(station, lateral, this.pose);
          position.setXYZ(row * 2 + side, this.pose.x - originX, strip.y, this.pose.z - originZ);
          uv.setXY(row * 2 + side, lateral / 6, ((first + row) % 600) * (ROW / 8));
        }
        if (row === ROWS - 1) continue;
        if (strip.breaks && broken[row]) continue;
        if (strip.dashed && (first + row) % 2 !== 0) continue;
        const a = row * 2;
        index.array.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], used);
        used += 6;
      }
      strip.geometry.setDrawRange(0, used);
      position.needsUpdate = true;
      uv.needsUpdate = true;
      index.needsUpdate = true;
      strip.geometry.computeBoundingSphere();
    }

    this.crossStreets.begin();
    this.zebra.begin();
    for (const j of this.junctions) {
      const d = this.route.delta(s, j);
      if (d < -BEHIND || d > AHEAD) continue;
      this.route.offset(j, LATERAL.centre, this.pose);
      const yaw = Math.PI - this.pose.heading;
      this.crossStreets.add(this.pose.x - originX, ROAD - 0.006, this.pose.z - originZ, 34, 1, 11, yaw);
      for (const along of [-8, 8]) {
        for (let lateral = LATERAL.roadLeft + 0.8; lateral < LATERAL.roadRight - 0.4; lateral += 1.1) {
          this.route.offset(j + along, lateral, this.pose);
          this.zebra.add(this.pose.x - originX, ROAD + 0.012, this.pose.z - originZ, 0.5, 1, 2.6, Math.PI - this.pose.heading);
        }
      }
    }
    this.crossStreets.commit();
    this.zebra.commit();
  }

  dispose(): void {
    for (const strip of this.strips) {
      strip.mesh.removeFromParent();
      strip.geometry.dispose();
    }
    this.crossStreets.dispose();
    this.zebra.dispose();
    this.quad.dispose();
    this.material.map?.dispose();
    for (const material of this.materials) material.dispose();
  }

  setWetness(rain: number): void {
    this.material.roughness = 0.9 - rain * 0.7;
    this.material.metalness = rain * 0.35;
  }
}

function asphaltTexture(): THREE.CanvasTexture {
  const texture = canvasTexture(256, 256, (ctx) => {
    ctx.fillStyle = '#6a6560';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 2600; i++) {
      ctx.fillStyle = Math.random() > 0.5 ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.16)';
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 3, 3);
    }
  });
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

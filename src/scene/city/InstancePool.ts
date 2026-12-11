import * as THREE from 'three';

const matrix = new THREE.Matrix4();
const position = new THREE.Vector3();
const quaternion = new THREE.Quaternion();
const scale = new THREE.Vector3();
const euler = new THREE.Euler(0, 0, 0, 'YXZ');
const centre = new THREE.Vector3();
const white = new THREE.Color('#ffffff');

/**
 * A fixed-capacity InstancedMesh refilled in place: `begin`, `add`…, `commit`.
 * `commit` fits a bounding sphere to what was added, so Three.js can frustum
 * cull the pool. The pool owns neither its geometry nor its material.
 */
export class InstancePool {
  /** Instances refused because a pool was full, across all pools. */
  static dropped = 0;

  readonly mesh: THREE.InstancedMesh;
  private count = 0;
  private readonly base: THREE.Sphere;
  private readonly bounds = new THREE.Sphere();
  private readonly min = new THREE.Vector3();
  private readonly max = new THREE.Vector3();
  private reach = 0;
  private readonly matrixRange = { start: 0, count: 0 };
  private readonly colorRange = { start: 0, count: 0 };

  constructor(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    capacity: number,
    { castShadow = false, receiveShadow = false } = {},
  ) {
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    this.base = geometry.boundingSphere!;
    this.mesh = new THREE.InstancedMesh(geometry, material, capacity);
    this.mesh.castShadow = castShadow;
    this.mesh.receiveShadow = receiveShadow;
    this.mesh.boundingSphere = this.bounds;
    this.mesh.setColorAt(0, white);
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);
  }

  begin(): void {
    this.count = 0;
    this.reach = 0;
    this.min.setScalar(Infinity);
    this.max.setScalar(-Infinity);
  }

  /** Rotation order is yaw, then pitch, then roll. Returns false when full. */
  add(
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    yaw = 0,
    color: THREE.Color = white,
    pitch = 0,
    roll = 0,
  ): boolean {
    if (this.count >= this.mesh.instanceMatrix.count) {
      InstancePool.dropped++;
      return false;
    }
    quaternion.setFromEuler(euler.set(pitch, yaw, roll));
    matrix.compose(position.set(x, y, z), quaternion, scale.set(sx, sy, sz));
    this.mesh.setMatrixAt(this.count, matrix);
    this.mesh.setColorAt(this.count, color);
    this.count++;

    centre.copy(this.base.center).applyMatrix4(matrix);
    this.min.min(centre);
    this.max.max(centre);
    this.reach = Math.max(this.reach, this.base.radius * Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz)));
    return true;
  }

  commit(): void {
    const count = this.count;
    this.mesh.count = count;
    this.mesh.visible = count > 0;
    if (count === 0) {
      this.bounds.makeEmpty();
      return;
    }
    this.bounds.center.addVectors(this.min, this.max).multiplyScalar(0.5);
    this.bounds.radius = this.min.distanceTo(this.max) / 2 + this.reach;
    // Upload only what is in use; the range objects are reused so nothing is allocated.
    upload(this.mesh.instanceMatrix, this.matrixRange, count * 16);
    upload(this.mesh.instanceColor!, this.colorRange, count * 3);
  }

  /** Frees the instance buffers. */
  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}

function upload(attribute: THREE.InstancedBufferAttribute, range: { start: number; count: number }, length: number): void {
  range.count = length;
  attribute.updateRanges.length = 0;
  attribute.updateRanges.push(range);
  attribute.needsUpdate = true;
}

/** Angular wedges around the jeep; one is centred on the kerb side, one opposite. */
export const SECTORS = 6;

/** Heading of the jeep when the streets were last laid out, radians. */
export interface CorridorFrame {
  heading: number;
}

/**
 * One InstancePool per wedge. Positions are relative to the jeep (the floating
 * origin), so each wedge gets its own tight sphere and culls on its own.
 */
export class BucketedPool {
  readonly pools: InstancePool[];

  constructor(
    private readonly frame: CorridorFrame,
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    capacity: number,
    options: { castShadow?: boolean } = {},
  ) {
    this.pools = Array.from({ length: SECTORS }, () => new InstancePool(parent, geometry, material, capacity, options));
  }

  add(...args: Parameters<InstancePool['add']>): boolean {
    const turn = Math.PI * 2;
    // Compass bearing of the instance, measured from the nose.
    const bearing = THREE.MathUtils.euclideanModulo(Math.atan2(args[0], -args[2]) - this.frame.heading, turn);
    return this.pools[Math.floor((bearing / turn) * SECTORS) % SECTORS]!.add(...args);
  }
}

/** Deterministic 0..1 from a couple of integers, so streets rebuild identically. */
export function hash(a: number, b = 0, c = 0): number {
  const x = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return x - Math.floor(x);
}

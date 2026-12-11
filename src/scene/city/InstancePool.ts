import * as THREE from 'three';

const matrix = new THREE.Matrix4();
const position = new THREE.Vector3();
const quaternion = new THREE.Quaternion();
const scale = new THREE.Vector3();
const euler = new THREE.Euler(0, 0, 0, 'YXZ');
const white = new THREE.Color('#ffffff');

/** A fixed-capacity InstancedMesh refilled in place: `begin`, `add`…, `commit`. */
export class InstancePool {
  readonly mesh: THREE.InstancedMesh;
  private count = 0;

  constructor(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    capacity: number,
    { castShadow = false, receiveShadow = false } = {},
  ) {
    this.mesh = new THREE.InstancedMesh(geometry, material, capacity);
    this.mesh.castShadow = castShadow;
    this.mesh.receiveShadow = receiveShadow;
    // Instances are spread around the jeep; a stale bounding sphere would cull them.
    this.mesh.frustumCulled = false;
    this.mesh.setColorAt(0, white);
    this.mesh.count = 0;
    parent.add(this.mesh);
  }

  begin(): void {
    this.count = 0;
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
    if (this.count >= this.mesh.instanceMatrix.count) return false;
    quaternion.setFromEuler(euler.set(pitch, yaw, roll));
    matrix.compose(position.set(x, y, z), quaternion, scale.set(sx, sy, sz));
    this.mesh.setMatrixAt(this.count, matrix);
    this.mesh.setColorAt(this.count, color);
    this.count++;
    return true;
  }

  commit(): void {
    this.mesh.count = this.count;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}

/** Deterministic 0..1 from a couple of integers, so streets rebuild identically. */
export function hash(a: number, b = 0, c = 0): number {
  const x = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return x - Math.floor(x);
}

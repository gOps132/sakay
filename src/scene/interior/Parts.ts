import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export type V3 = readonly [number, number, number];

const ZERO: V3 = [0, 0, 0];
const KEEP = new Set(['position', 'normal', 'uv']);

const position = new THREE.Vector3();
const scale = new THREE.Vector3();
const quaternion = new THREE.Quaternion();
const euler = new THREE.Euler();
const local = new THREE.Matrix4();
const composed = new THREE.Matrix4();
const unitCylinder = new THREE.CylinderGeometry(1, 1, 1, 14);
const yAxis = new THREE.Vector3(0, 1, 0);
const direction = new THREE.Vector3();
const from = new THREE.Vector3();

/** Collects transformed copies of source geometries and welds them into one buffer. */
export class GeometryBuilder {
  private readonly parts: THREE.BufferGeometry[] = [];

  /** Adds a copy of `source` under a full matrix. */
  addMatrix(source: THREE.BufferGeometry, matrix: THREE.Matrix4): this {
    const copy = source.index ? source.toNonIndexed() : source.clone();
    for (const name of Object.keys(copy.attributes)) if (!KEEP.has(name)) copy.deleteAttribute(name);
    copy.clearGroups();
    copy.applyMatrix4(matrix);
    this.parts.push(copy);
    return this;
  }

  add(source: THREE.BufferGeometry, at: V3 = ZERO, rotation: V3 = ZERO, size: number | V3 = 1): this {
    return this.addIn(null, source, at, rotation, size);
  }

  /** Like `add`, with the placement given in the space of `base`. */
  addIn(base: THREE.Matrix4 | null, source: THREE.BufferGeometry, at: V3 = ZERO, rotation: V3 = ZERO, size: number | V3 = 1): this {
    position.set(...at);
    euler.set(...rotation);
    quaternion.setFromEuler(euler);
    if (typeof size === 'number') scale.setScalar(size);
    else scale.set(...size);
    local.compose(position, quaternion, scale);
    if (base) composed.multiplyMatrices(base, local);
    else composed.copy(local);
    return this.addMatrix(source, composed);
  }

  box(size: V3, at: V3, rotation: V3 = ZERO): this {
    return this.add(new THREE.BoxGeometry(...size), at, rotation);
  }

  /** A round tube between two points. */
  tube(a: V3, b: V3, radius: number): this {
    from.set(...a);
    direction.set(...b).sub(from);
    const length = direction.length();
    position.copy(from).addScaledVector(direction, 0.5);
    quaternion.setFromUnitVectors(yAxis, direction.normalize());
    scale.set(radius, length, radius);
    local.compose(position, quaternion, scale);
    return this.addMatrix(unitCylinder, local);
  }

  /** A tube following a smooth curve through `points`. */
  curve(points: V3[], radius: number, segments = 24): this {
    const path = new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p)));
    return this.add(new THREE.TubeGeometry(path, segments, radius, 12, false));
  }

  build(): THREE.BufferGeometry {
    const merged = mergeGeometries(this.parts, false);
    for (const part of this.parts) part.dispose();
    this.parts.length = 0;
    if (!merged) throw new Error('nothing to merge');
    return merged;
  }
}

/** Static cabin parts, merged into one mesh per material so the cabin stays a handful of draw calls. */
export class PartBatch {
  private readonly groups = new Map<string, { material: THREE.Material; shadows: boolean; builder: GeometryBuilder }>();

  to(material: THREE.Material, shadows = true): GeometryBuilder {
    const key = `${material.uuid}:${shadows}`;
    let group = this.groups.get(key);
    if (!group) {
      group = { material, shadows, builder: new GeometryBuilder() };
      this.groups.set(key, group);
    }
    return group.builder;
  }

  /** `label` names the merged meshes so fixtures can be found in the scene graph. */
  flush(parent: THREE.Object3D, label = 'part'): void {
    let index = 0;
    for (const { material, shadows, builder } of this.groups.values()) {
      const mesh = new THREE.Mesh(builder.build(), material);
      mesh.name = `${label}:${index++}`;
      mesh.castShadow = mesh.receiveShadow = shadows;
      parent.add(mesh);
    }
    this.groups.clear();
  }
}

/** Revolves a radius profile (r by y) around the Y axis. */
export function lathe(profile: [number, number][], segments = 18): THREE.LatheGeometry {
  return new THREE.LatheGeometry(
    profile.map(([r, y]) => new THREE.Vector2(r, y)),
    segments,
  );
}

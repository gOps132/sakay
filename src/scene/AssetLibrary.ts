import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createRimMaterial } from './materials';

/**
 * The offline-baked commuter library (`npm run build:assets`, see `assets/ASSET_CONTRACT.md`):
 * loaded once from `public/assets/`, then shared by every rider.
 */

export const BUILDS = ['slim', 'average', 'stocky', 'heavy'] as const;
export const FOOTWEAR = ['tsinelas', 'slides', 'clogs', 'sneakers', 'black_shoes'] as const;
export const PROPS = ['sling_bag', 'bpo_lanyard', 'phone', 'tote_bag', 'umbrella', 'sunglasses'] as const;
export type Prop = (typeof PROPS)[number];

/** Material slots of a commuter, matching the glTF material names. */
export const REGIONS = ['mat_skin', 'mat_top', 'mat_bottom', 'mat_hair', 'mat_accent'] as const;
export type Region = (typeof REGIONS)[number] | 'mat_prop';

export const BONES = [
  'pelvis', 'spine', 'chest', 'neck', 'head',
  'upperArm_L', 'forearm_L', 'hand_L', 'upperArm_R', 'forearm_R', 'hand_R',
  'thigh_L', 'shin_L', 'foot_L', 'thigh_R', 'shin_R', 'foot_R',
] as const;
export type BoneName = (typeof BONES)[number];

/** A bone at bind pose. `position` and `quaternion` are in model space. */
export interface BoneBind {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  parentInverse: THREE.Quaternion;
}

export interface CommuterTemplate {
  scene: THREE.Object3D;
  bind: Record<BoneName, BoneBind>;
}

export class AssetLibrary {
  /** Drives the cloth flutter on tops and bottoms; written once per frame. */
  readonly clothUniforms = {
    uTime: { value: 0 },
    /** Cabin-space hem displacement from braking and cornering, metres. */
    uSway: { value: new THREE.Vector3() },
    /** Flutter amplitude, metres. */
    uFlutter: { value: 0 },
  };

  private readonly materials = new Map<string, THREE.MeshStandardMaterial>();

  private constructor(
    readonly commuters: CommuterTemplate[],
    /** Right shoes and their mirrored left copies, in `FOOTWEAR` order. */
    readonly footwear: { right: THREE.BufferGeometry; left: THREE.BufferGeometry }[],
    readonly props: Record<Prop, THREE.BufferGeometry>,
  ) {}

  static async load(baseUrl: string): Promise<AssetLibrary> {
    const loader = new GLTFLoader();
    const load = async (path: string) => (await loader.loadAsync(`${baseUrl}assets/${path}.glb`)).scene;
    const geometry = async (name: string) => {
      const scene = await load(`props/${name}`);
      const mesh = scene.getObjectByProperty('isMesh', true) as THREE.Mesh;
      for (const material of [mesh.material].flat()) material.dispose();
      return mesh.geometry;
    };
    const [commuters, shoes, props] = await Promise.all([
      Promise.all(BUILDS.map(async (build) => template(await load(`npc/commuter_${build}`)))),
      Promise.all(FOOTWEAR.map((name) => geometry(`footwear_${name}`))),
      Promise.all(PROPS.map((name) => geometry(`prop_${name}`))),
    ]);
    return new AssetLibrary(
      commuters,
      shoes.map((right) => ({ right, left: mirrored(right) })),
      Object.fromEntries(PROPS.map((name, i) => [name, props[i]!])) as Record<Prop, THREE.BufferGeometry>,
    );
  }

  /** One shared matte material per slot and colour. Accents and props stay white. */
  material(region: Region, hex = '#ffffff'): THREE.MeshStandardMaterial {
    const key = `${region}:${hex}`;
    let material = this.materials.get(key);
    if (!material) {
      material = createRimMaterial({ color: hex, roughness: 0.85, vertexColors: true }, 0.55);
      material.name = region;
      if (region === 'mat_top' || region === 'mat_bottom') this.addSway(material, region);
      this.materials.set(key, material);
    }
    return material;
  }

  /** Meshes that upload every shared prop geometry when drawn once. */
  warmup(): THREE.Group {
    const group = new THREE.Group();
    const material = this.material('mat_prop');
    for (const { right, left } of this.footwear) group.add(new THREE.Mesh(right, material), new THREE.Mesh(left, material));
    for (const name of PROPS) group.add(new THREE.Mesh(this.props[name], material));
    return group;
  }

  /** Frees GPU memory. The CPU data stays, so a later frame simply uploads it again. */
  releaseGPU(): void {
    for (const geometry of this.geometries()) geometry.dispose();
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
  }

  /** Full teardown. The library cannot be used afterwards. */
  dispose(): void {
    this.releaseGPU();
    this.commuters.length = 0;
    this.footwear.length = 0;
  }

  private *geometries(): Iterable<THREE.BufferGeometry> {
    for (const { scene } of this.commuters) {
      const found: THREE.BufferGeometry[] = [];
      scene.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (mesh.isMesh) found.push(mesh.geometry);
      });
      yield* found;
    }
    for (const { right, left } of this.footwear) {
      yield right;
      yield left;
    }
    yield* Object.values(this.props);
  }

  /**
   * Hem and sleeve flutter. Weights come from bind-pose height, so tops move at the hem and
   * sleeve ends, bottoms at shorts hems and trouser cuffs.
   */
  private addSway(material: THREE.MeshStandardMaterial, region: 'mat_top' | 'mat_bottom'): void {
    const rim = material.onBeforeCompile.bind(material);
    const weight =
      region === 'mat_top'
        ? `max(1.0 - smoothstep(0.87, 1.04, position.y),
             smoothstep(0.2, 0.25, abs(position.x)) * (1.0 - smoothstep(1.09, 1.2, position.y)))`
        : `max(smoothstep(0.48, 0.53, position.y) * (1.0 - smoothstep(0.54, 0.66, position.y)),
             0.6 * (1.0 - smoothstep(0.12, 0.3, position.y)))`;
    material.onBeforeCompile = (shader, renderer) => {
      rim(shader, renderer);
      Object.assign(shader.uniforms, this.clothUniforms);
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform float uTime;
          uniform vec3 uSway;
          uniform float uFlutter;`,
        )
        .replace(
          '#include <skinning_vertex>',
          `#include <skinning_vertex>
          {
            float hem = ${weight};
            float ripple = sin(uTime * 11.0 + position.x * 31.0 + position.y * 23.0);
            // Row-vector product: cabin-space sway into the rider's own axes.
            transformed += hem * (uSway * mat3(modelMatrix) + normal * ripple * uFlutter);
          }`,
        );
    };
    material.customProgramCacheKey = () => `sakay-cloth-${region}`;
  }
}

/** Records each bone's bind transform; the glTF scene root is the model space. */
function template(scene: THREE.Object3D): CommuterTemplate {
  scene.updateMatrixWorld(true);
  const bind = {} as Record<BoneName, BoneBind>;
  for (const name of BONES) {
    const bone = scene.getObjectByName(name);
    if (!bone?.parent) throw new Error(`Commuter rig is missing bone ${name}`);
    bind[name] = {
      position: bone.getWorldPosition(new THREE.Vector3()),
      quaternion: bone.getWorldQuaternion(new THREE.Quaternion()),
      parentInverse: bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert(),
    };
  }
  return { scene, bind };
}

/** Left-foot copy: mirrored in X with the winding flipped, so normals still face out. */
function mirrored(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.clone().scale(-1, 1, 1);
  const index = geometry.index!;
  for (let i = 0; i < index.count; i += 3) {
    const b = index.getX(i + 1);
    index.setX(i + 1, index.getX(i + 2));
    index.setX(i + 2, b);
  }
  geometry.computeBoundingSphere();
  return geometry;
}

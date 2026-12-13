import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { litWindows } from './city/materials';
import { createRimMaterial } from './materials';

/**
 * The offline-baked commuter and exterior libraries (`npm run build:assets`, see
 * `assets/ASSET_CONTRACT.md`): loaded once from `public/assets/`, then shared.
 */

export const BUILDS = ['slim', 'average', 'stocky', 'heavy', 'student'] as const;
/** The school-uniform build. */
export const STUDENT = BUILDS.indexOf('student');
export const FOOTWEAR = ['tsinelas', 'slides', 'clogs', 'sneakers', 'black_shoes'] as const;
export const PROPS = ['sling_bag', 'bpo_lanyard', 'phone', 'tote_bag', 'umbrella', 'sunglasses'] as const;
export type Prop = (typeof PROPS)[number];

/** The hero landmark models, keyed by the route feature each one stands on. */
export const HERO_LANDMARKS = {
  capitol: 'landmark_capitol',
  jysquare: 'landmark_jy_square',
  tcc: 'landmark_talisay_city_college',
} as const;
export type HeroLandmark = keyof typeof HERO_LANDMARKS;

/** One exterior model: a single mesh with its palette material. */
export interface Exterior {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
}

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

/** One rider slot's colours: a material over a 5×1 texture of skin, top, bottom, hair, accent. */
export interface Palette {
  material: THREE.MeshStandardMaterial;
  paint(skin: string, top: string, bottom: string, hair: string): void;
}

/**
 * Commuter sway, shared with the semantic pass so both draw the same silhouette.
 * The offset depends only on bind position and weight, never on the normal: flat shading
 * repeats a corner once per face, and the copies must move together or the faces part.
 */
export const SWAY_PARS = /* glsl */ `
  attribute float sway;
  uniform float uTime;
  uniform vec3 uSway;
  uniform float uFlutter;
`;
/** Goes straight after `#include <skinning_vertex>`. */
export const SWAY_VERTEX = /* glsl */ `
  {
    float ripple = sin(uTime * 11.0 + position.x * 31.0 + position.y * 23.0);
    vec3 flutter = vec3(sin(position.z * 19.0), 0.0, cos(position.x * 19.0));
    // Row-vector product: cabin-space sway into the rider's own axes.
    transformed += sway * (uSway * mat3(modelMatrix) + flutter * (ripple * uFlutter));
  }
`;

export class AssetLibrary {
  /** Drives the flutter of hems, sleeves and hair; written once per frame. */
  readonly clothUniforms = {
    uTime: { value: 0 },
    /** Cabin-space hem displacement from braking and cornering, metres. */
    uSway: { value: new THREE.Vector3() },
    /** Flutter amplitude, metres. */
    uFlutter: { value: 0 },
  };

  private readonly palettes: THREE.MeshStandardMaterial[] = [];
  private prop: THREE.MeshStandardMaterial | null = null;

  private constructor(
    readonly commuters: CommuterTemplate[],
    /** Right shoes and their mirrored left copies, in `FOOTWEAR` order. */
    readonly footwear: { right: THREE.BufferGeometry; left: THREE.BufferGeometry }[],
    readonly props: Record<Prop, THREE.BufferGeometry>,
    readonly landmarks: Record<HeroLandmark, Exterior>,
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
    const exterior = async (id: string): Promise<Exterior> => {
      const scene = await load(`exteriors/landmarks/${id}`);
      const mesh = scene.getObjectByProperty('isMesh', true) as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
      litWindows(mesh.material);
      return { geometry: mesh.geometry, material: mesh.material };
    };
    const [commuters, shoes, props, landmarks] = await Promise.all([
      Promise.all(BUILDS.map(async (build) => template(await load(`npc/commuter_${build}`)))),
      Promise.all(FOOTWEAR.map((name) => geometry(`footwear_${name}`))),
      Promise.all(PROPS.map((name) => geometry(`prop_${name}`))),
      Promise.all(Object.entries(HERO_LANDMARKS).map(async ([type, id]) => [type, await exterior(id)] as const)),
    ]);
    return new AssetLibrary(
      commuters,
      shoes.map((right) => ({ right, left: mirrored(right) })),
      Object.fromEntries(PROPS.map((name, i) => [name, props[i]!])) as Record<Prop, THREE.BufferGeometry>,
      Object.fromEntries(landmarks) as Record<HeroLandmark, Exterior>,
    );
  }

  /**
   * A palette for one rider slot. Recolouring rewrites its 20 bytes in place, so boarding
   * never creates a texture.
   */
  createPalette(): Palette {
    const data = new Uint8Array(20).fill(255);
    const map = new THREE.DataTexture(data, 5, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    map.colorSpace = THREE.SRGBColorSpace;
    map.minFilter = map.magFilter = THREE.NearestFilter;
    map.generateMipmaps = false;
    map.needsUpdate = true;
    const material = createRimMaterial({ map, roughness: 0.85, vertexColors: true }, 0.55);
    material.name = 'mat_commuter';
    this.addSway(material);
    this.palettes.push(material);
    const write = (slot: number, hex: string) => {
      const rgb = Number.parseInt(hex.slice(1), 16);
      data[slot * 4] = rgb >> 16;
      data[slot * 4 + 1] = (rgb >> 8) & 255;
      data[slot * 4 + 2] = rgb & 255;
    };
    return {
      material,
      paint(skin, top, bottom, hair) {
        write(0, skin);
        write(1, top);
        write(2, bottom);
        write(3, hair);
        map.needsUpdate = true;
      },
    };
  }

  /** The one matte material of every prop and shoe; colour comes from the vertices. */
  propMaterial(): THREE.MeshStandardMaterial {
    this.prop ??= createRimMaterial({ roughness: 0.85, vertexColors: true }, 0.55);
    return this.prop;
  }

  /** Meshes that upload every shared prop geometry when drawn once. */
  warmup(): THREE.Group {
    const group = new THREE.Group();
    const material = this.propMaterial();
    for (const { right, left } of this.footwear) group.add(new THREE.Mesh(right, material), new THREE.Mesh(left, material));
    for (const name of PROPS) group.add(new THREE.Mesh(this.props[name], material));
    return group;
  }

  /** Frees GPU memory. The CPU data stays, so a later frame simply uploads it again. */
  releaseGPU(): void {
    for (const geometry of this.geometries()) geometry.dispose();
    for (const material of this.palettes) {
      // Disposing a material leaves its map on the GPU.
      material.map!.dispose();
      material.dispose();
    }
    this.palettes.length = 0;
    this.prop?.dispose();
    this.prop = null;
    for (const { geometry, material } of Object.values(this.landmarks)) {
      geometry.dispose();
      material.map!.dispose();
      material.dispose();
    }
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

  /** Flutter and ride sway for hems, sleeve ends and hair tips, scaled by `weighSway`'s weights. */
  private addSway(material: THREE.MeshStandardMaterial): void {
    const rim = material.onBeforeCompile.bind(material);
    material.onBeforeCompile = (shader, renderer) => {
      rim(shader, renderer);
      Object.assign(shader.uniforms, this.clothUniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${SWAY_PARS}`)
        .replace('#include <skinning_vertex>', `#include <skinning_vertex>\n${SWAY_VERTEX}`);
    };
    material.customProgramCacheKey = () => 'sakay-commuter';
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
  // The baked palette is only a preview: every rider slot brings its own.
  scene.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    weighSway(mesh.geometry);
    for (const material of [mesh.material].flat()) {
      (material as THREE.MeshStandardMaterial).map?.dispose();
      material.dispose();
    }
  });
  return { scene, bind };
}

/**
 * Gives each vertex its `sway` weight. A shell (faces joined at shared corners) takes one
 * cloth type from its palette U (.3 top, .5 bottom, .7 hair), trim and cuffs included, and
 * the weight then depends on bind position alone, so no edge inside a shell can split.
 */
function weighSway(geometry: THREE.BufferGeometry): void {
  const position = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv');
  const index = geometry.index!;
  // Weld the per-face copies of each corner, then join corners that share a triangle.
  const corners = new Map<string, number>();
  const corner = new Int32Array(position.count);
  for (let i = 0; i < position.count; i++) {
    const key = `${position.getX(i).toFixed(5)},${position.getY(i).toFixed(5)},${position.getZ(i).toFixed(5)}`;
    let id = corners.get(key);
    if (id === undefined) corners.set(key, (id = corners.size));
    corner[i] = id;
  }
  const parent = Int32Array.from({ length: corners.size }, (_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const shell = (vertex: number) => root(corner[vertex]!);
  for (let i = 0; i < index.count; i += 3) {
    for (const k of [1, 2]) parent[shell(index.getX(i + k))] = shell(index.getX(i));
  }
  const cloth = new Uint8Array(corners.size);
  for (let i = 0; i < position.count; i++) {
    const region = Math.floor(uv.getX(i) * 5);
    if (region >= 1 && region <= 3) cloth[shell(i)] = region;
  }

  const { smoothstep } = THREE.MathUtils;
  const weights = new Float32Array(position.count);
  for (let i = 0; i < position.count; i++) {
    const x = Math.abs(position.getX(i));
    const y = position.getY(i);
    const region = cloth[shell(i)];
    if (region === 1) {
      // Shirt hem, and the sleeve ends out past the torso.
      weights[i] = Math.max(1 - smoothstep(y, 0.87, 1.04), smoothstep(x, 0.2, 0.25) * (1 - smoothstep(y, 1.09, 1.2)));
    } else if (region === 2) {
      // Shorts hem at the knee, trouser hem at the ankle.
      weights[i] = Math.max(
        smoothstep(y, 0.48, 0.53) * (1 - smoothstep(y, 0.54, 0.66)),
        0.6 * (1 - smoothstep(y, 0.12, 0.3)),
      );
    } else if (region === 3) {
      weights[i] = 1.5 * (1 - smoothstep(y, 1.4, 1.66));
    }
  }
  geometry.setAttribute('sway', new THREE.BufferAttribute(weights, 1));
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

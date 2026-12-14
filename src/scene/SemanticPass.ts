import * as THREE from 'three';
import { SWAY_PARS, SWAY_VERTEX, type AssetLibrary } from './AssetLibrary';

/**
 * What an object is, read from `userData.semanticClass` and inherited by its children.
 * Untagged objects count as city.
 */
export type SemanticClass = 'water' | 'city' | 'cabin' | 'prop' | 'commuter' | 'skip';

/** Linear depth is stored as metres over this range; sky is 1. */
const DEPTH_RANGE = 90;
/** Alpha channel values; sky is 0, water is 0.1, city is 0.2, cabin 0.4, cloth/prop 0.6, skin 0.8, hair 1. */
const CLASS_ID = { water: 0.1, city: 0.2, cabin: 0.4, prop: 0.6, commuter: 0.6 } as const;
const CLASS_INDEX = { water: 0, city: 1, cabin: 2, prop: 3, commuter: 4 } as const;

/** One material per program shape, so no object ever forces three.js to switch programs. */
const enum Shape {
  Static,
  Instanced,
  InstancedColor,
  Skinned,
}

const VERTEX = /* glsl */ `
  #include <common>
  #include <skinning_pars_vertex>
  #ifdef SEMANTIC_COMMUTER
    ${SWAY_PARS}
    varying float vRegion;
  #endif
  varying vec3 vSemanticNormal;
  varying float vSemanticDepth;
  void main() {
    #include <beginnormal_vertex>
    #include <skinbase_vertex>
    #include <skinnormal_vertex>
    #include <defaultnormal_vertex>
    vSemanticNormal = transformedNormal;
    #include <begin_vertex>
    #include <skinning_vertex>
    #ifdef SEMANTIC_COMMUTER
      ${SWAY_VERTEX}
      vRegion = uv.x;
    #endif
    #include <project_vertex>
    vSemanticDepth = -mvPosition.z;
  }
`;

const FRAGMENT = /* glsl */ `
  uniform float uClass;
  varying vec3 vSemanticNormal;
  varying float vSemanticDepth;
  #ifdef SEMANTIC_COMMUTER
    varying float vRegion;
  #endif
  void main() {
    vec3 n = normalize(vSemanticNormal);
    #ifdef DOUBLE_SIDED
      if (!gl_FrontFacing) n = -n;
    #endif
    float id = uClass;
    #ifdef SEMANTIC_COMMUTER
      // Palette slots of the asset contract: U .1 skin, .7 hair; the rest is clothing.
      if (vRegion < 0.2) id = 0.8;
      else if (vRegion >= 0.6 && vRegion < 0.8) id = 1.0;
    #endif
    gl_FragColor = vec4(n.xy * 0.5 + 0.5, clamp(vSemanticDepth / ${DEPTH_RANGE.toFixed(1)}, 0.0, 1.0), id);
  }
`;

/**
 * View normal (RG), linear depth (B) and class (A) of the opaque scene, at CSS resolution.
 * Glass, rain, dust and the sky dome are left out, so what shows through a window keeps its
 * own depth and class. Nothing runs and no target exists unless `render` is called.
 */
export class SemanticPass {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
    depthBuffer: true,
  });
  private readonly materials: (THREE.ShaderMaterial | undefined)[] = [];
  private readonly hidden = new THREE.MeshBasicMaterial({ visible: false });
  // Reused every frame; `count` says how much of them is live.
  private readonly swapped: THREE.Mesh[] = [];
  private readonly originals: THREE.Mesh['material'][] = [];
  private count = 0;
  private readonly clearColor = new THREE.Color();

  constructor(private readonly cloth: AssetLibrary['clothUniforms']) {}

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  get width(): number {
    return this.target.width;
  }

  get height(): number {
    return this.target.height;
  }

  /** CSS pixels, so Retina screens do not pay four times over. */
  setSize(width: number, height: number): void {
    this.target.setSize(width, height);
  }

  /** Call after the colour pass: it relies on that pass's matrices and shadow maps. */
  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    const { shadowMap, autoClear } = renderer;
    const shadows = shadowMap.autoUpdate;
    const matrices = scene.matrixWorldAutoUpdate;
    const clearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clearColor);

    shadowMap.autoUpdate = false;
    scene.matrixWorldAutoUpdate = false;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.target);
    // Sky: flat normal, far depth, class 0. Set unpremultiplied, or alpha 0 would zero the rest.
    renderer.state.buffers.color.setClear(0.5, 0.5, 1, 0, false);
    renderer.clear(true, true, false);

    this.count = 0;
    this.swap(scene, 'city');
    renderer.render(scene, camera);
    for (let i = 0; i < this.count; i++) this.swapped[i]!.material = this.originals[i]!;

    renderer.setClearColor(this.clearColor, clearAlpha);
    renderer.autoClear = autoClear;
    scene.matrixWorldAutoUpdate = matrices;
    shadowMap.autoUpdate = shadows;
  }

  /** Frees the target; the next `render` allocates it again. */
  releaseGPU(): void {
    this.target.dispose();
  }

  dispose(): void {
    this.releaseGPU();
    for (const material of this.materials) material?.dispose();
    this.materials.length = 0;
    this.hidden.dispose();
    this.swapped.length = this.originals.length = this.count = 0;
  }

  private swap(object: THREE.Object3D, inherited: SemanticClass): void {
    if (!object.visible) return;
    const semantic = (object.userData.semanticClass as SemanticClass | undefined) ?? inherited;
    const mesh = object as THREE.Mesh;
    const material = mesh.material;
    if (material !== undefined) {
      this.swapped[this.count] = mesh;
      this.originals[this.count] = material;
      this.count++;
      mesh.material = this.pick(mesh, semantic, Array.isArray(material) ? material[0]! : material);
    }
    const { children } = object;
    for (let i = 0; i < children.length; i++) this.swap(children[i]!, semantic);
  }

  private pick(mesh: THREE.Mesh, semantic: SemanticClass, original: THREE.Material): THREE.Material {
    // Lines, points, glass, the sky dome and anything else that writes no depth is see-through.
    if (semantic === 'skip' || !mesh.isMesh || !original.visible || original.transparent || !original.depthWrite) {
      return this.hidden;
    }
    const instanced = mesh as THREE.Mesh as THREE.InstancedMesh;
    const shape = (mesh as THREE.Mesh as THREE.SkinnedMesh).isSkinnedMesh
      ? Shape.Skinned
      : instanced.isInstancedMesh
        ? instanced.instanceColor
          ? Shape.InstancedColor
          : Shape.Instanced
        : Shape.Static;
    const slot = (CLASS_INDEX[semantic] * 4 + shape) * 3 + original.side;
    return (this.materials[slot] ??= this.create(semantic, shape, original.side));
  }

  private create(semantic: Exclude<SemanticClass, 'skip'>, shape: Shape, side: THREE.Side): THREE.ShaderMaterial {
    const commuter = semantic === 'commuter' && shape === Shape.Skinned;
    return new THREE.ShaderMaterial({
      name: `semantic:${semantic}:${shape}`,
      defines: commuter ? { SEMANTIC_COMMUTER: '' } : {},
      uniforms: { uClass: { value: CLASS_ID[semantic] }, ...(commuter ? this.cloth : {}) },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      side,
      blending: THREE.NoBlending,
    });
  }
}

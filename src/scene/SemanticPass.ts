import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { SWAY_PARS, SWAY_VERTEX, type AssetLibrary } from './AssetLibrary';

/** Scene-graph partition used by the split-FPS 2-layer render path. */
export interface SplitLayers {
  exterior: readonly THREE.Object3D[];
  cabin: readonly THREE.Object3D[];
  shadowLights: readonly THREE.DirectionalLight[];
}

const COPY_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const COPY_FRAGMENT = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSource;
  void main() {
    gl_FragColor = texture2D(tSource, vUv);
  }
`;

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
  private exteriorTarget: THREE.WebGLRenderTarget | null = null;
  private exteriorReady = false;
  private readonly copyMaterial = new THREE.ShaderMaterial({
    name: 'semantic:copy',
    uniforms: { tSource: { value: null as THREE.Texture | null } },
    vertexShader: COPY_VERTEX,
    fragmentShader: COPY_FRAGMENT,
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  private readonly copyQuad = new FullScreenQuad(this.copyMaterial);
  private readonly materials: (THREE.ShaderMaterial | undefined)[] = [];
  private readonly hidden = new THREE.MeshBasicMaterial({ visible: false });
  // Reused every frame; `count` says how much of them is live.
  private readonly swapped: THREE.Mesh[] = [];
  private readonly originals: THREE.Mesh['material'][] = [];
  private count = 0;
  private readonly clearColor = new THREE.Color();
  private readonly savedVisible: boolean[] = [];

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
    if (this.exteriorTarget) {
      this.exteriorTarget.setSize(width, height);
      this.exteriorReady = false;
    }
  }

  /** Frees the cached exterior semantic target when equal-FPS fast path resumes. */
  releaseSplitGPU(): void {
    if (!this.exteriorTarget) return;
    this.exteriorTarget.dispose();
    this.exteriorTarget = null;
    this.exteriorReady = false;
    this.copyMaterial.uniforms.tSource!.value = null;
  }

  /** Call after the colour pass: it relies on that pass's matrices and shadow maps. */
  render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    split?: { layers: SplitLayers; exteriorTick: boolean },
  ): void {
    const { shadowMap, autoClear } = renderer;
    const shadows = shadowMap.autoUpdate;
    const matrices = scene.matrixWorldAutoUpdate;
    const clearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clearColor);

    shadowMap.autoUpdate = false;
    scene.matrixWorldAutoUpdate = false;
    renderer.autoClear = false;

    if (!split) {
      this.releaseSplitGPU();
      renderer.setRenderTarget(this.target);
      // Sky: flat normal, far depth, class 0. Set unpremultiplied, or alpha 0 would zero the rest.
      renderer.state.buffers.color.setClear(0.5, 0.5, 1, 0, false);
      renderer.clear(true, true, false);

      this.renderSwapped(renderer, scene, camera);
    } else {
      if (!this.exteriorTarget) {
        this.exteriorTarget = new THREE.WebGLRenderTarget(this.target.width, this.target.height, {
          type: THREE.HalfFloatType,
          minFilter: THREE.NearestFilter,
          magFilter: THREE.NearestFilter,
          generateMipmaps: false,
          depthBuffer: true,
        });
        this.exteriorReady = false;
      }

      const { layers } = split;
      if (split.exteriorTick || !this.exteriorReady) {
        renderer.setRenderTarget(this.exteriorTarget);
        renderer.state.buffers.color.setClear(0.5, 0.5, 1, 0, false);
        renderer.clear(true, true, false);
        this.hideGroup(layers.cabin);
        this.renderSwapped(renderer, scene, camera);
        this.restoreGroup(layers.cabin);
        this.exteriorReady = true;
      }

      // Blit cached full-viewport exterior G-buffer into target, clear depth, then composite live cabin.
      renderer.setRenderTarget(this.target);
      renderer.state.buffers.color.setClear(0.5, 0.5, 1, 0, false);
      renderer.clear(true, true, false);
      this.copyMaterial.uniforms.tSource!.value = this.exteriorTarget.texture;
      this.copyQuad.render(renderer);

      this.hideGroup(layers.exterior);
      this.renderSwapped(renderer, scene, camera);
      this.restoreGroup(layers.exterior);
    }

    renderer.setClearColor(this.clearColor, clearAlpha);
    renderer.autoClear = autoClear;
    scene.matrixWorldAutoUpdate = matrices;
    shadowMap.autoUpdate = shadows;
  }

  /** Frees the targets; the next `render` allocates them again. */
  releaseGPU(): void {
    this.target.dispose();
    this.releaseSplitGPU();
  }

  dispose(): void {
    this.releaseGPU();
    for (const material of this.materials) material?.dispose();
    this.materials.length = 0;
    this.hidden.dispose();
    this.copyMaterial.dispose();
    this.copyQuad.dispose();
    this.swapped.length = this.originals.length = this.savedVisible.length = this.count = 0;
  }

  private renderSwapped(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    this.count = 0;
    this.swap(scene, 'city');
    renderer.render(scene, camera);
    for (let i = 0; i < this.count; i++) this.swapped[i]!.material = this.originals[i]!;
  }

  private hideGroup(objects: readonly THREE.Object3D[]): void {
    for (let i = 0; i < objects.length; i++) {
      this.savedVisible[i] = objects[i]!.visible;
      objects[i]!.visible = false;
    }
  }

  private restoreGroup(objects: readonly THREE.Object3D[]): void {
    for (let i = 0; i < objects.length; i++) {
      objects[i]!.visible = this.savedVisible[i]!;
    }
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

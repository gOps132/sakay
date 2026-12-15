import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { clamp, smoothstep } from '../engine/Spring';
import { FinishShader } from '../shaders/finish';
import { HalationShader } from '../shaders/halation';
import { PAINT_DEFAULTS, type PainterlySettings } from '../shaders/painterly';
import { ScatterShader } from '../shaders/scatter';
import { StreakShader } from '../shaders/streaks';
import type { AssetLibrary } from './AssetLibrary';
import type { Atmosphere } from './Atmosphere';
import { HalfResPass } from './HalfResPass';
import { PaintPass } from './PaintPass';
import type { SplitLayers } from './SemanticPass';

const HDR_COPY_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const HDR_COPY_FRAGMENT = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSource;
  void main() {
    gl_FragColor = texture2D(tSource, vUv);
  }
`;

/**
 * Everything in linear HDR. The scene is drawn into the only multisampled
 * target, so the full-screen passes after it never pay to resolve MSAA.
 * Bloom, streaks and scatter are sized from CSS pixels, not device pixels.
 */
class SceneStage extends Pass {
  pixelRatio = 1;
  split?: { layers: SplitLayers; exteriorTick: boolean };
  cabinRenderCount = 0;
  exteriorRenderCount = 0;
  readonly bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.6, 0.75, 0.85);
  readonly streaks: HalfResPass;
  readonly scatter = new HalfResPass(shaderMaterial(ScatterShader));
  readonly halation = new ShaderPass(HalationShader);
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  private exteriorTarget: THREE.WebGLRenderTarget | null = null;
  private exteriorReady = false;
  private layersTagged = false;
  private readonly copyMaterial = new THREE.ShaderMaterial({
    name: 'sceneStage:copy',
    uniforms: { tSource: { value: null as THREE.Texture | null } },
    vertexShader: HDR_COPY_VERTEX,
    fragmentShader: HDR_COPY_FRAGMENT,
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  private readonly copyQuad = new FullScreenQuad(this.copyMaterial);

  get hasExteriorCache(): boolean {
    return this.exteriorTarget !== null && this.exteriorReady;
  }

  releaseSplitGPU(): void {
    if (!this.exteriorTarget) return;
    this.exteriorTarget.dispose();
    this.exteriorTarget = null;
    this.exteriorReady = false;
    this.copyMaterial.uniforms.tSource!.value = null;
  }

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
  ) {
    super();
    this.streaks = new HalfResPass(shaderMaterial(StreakShader));
    // The bloom pass has already isolated and softened the highlights at half
    // resolution; streaking those keeps small lamps continuous instead of dotted.
    this.streaks.material.uniforms.tHighlights!.value = this.bloom.renderTargetsVertical[0]!.texture;
    this.scatter.material.uniforms.tDiffuse!.value = this.target.texture;

    const composite = this.halation.uniforms;
    composite.tStreaks!.value = this.streaks.texture;
    composite.tScatter!.value = this.scatter.texture;
    // One set of sun uniforms drives both the scatter pass and the composite.
    for (const name of ['uSunScreen', 'uSunVisibility', 'uScatter', 'uTint']) {
      this.scatter.material.uniforms[name] = composite[name]!;
    }
  }

  override setSize(width: number, height: number): void {
    const ratio = this.pixelRatio;
    // Dense screens need less multisampling for the same edge quality.
    const samples = ratio >= 1.5 ? 2 : 4;
    if (this.target.samples !== samples) {
      this.target.samples = samples;
      this.target.dispose();
    }
    this.target.setSize(width, height);
    if (this.exteriorTarget) {
      if (this.exteriorTarget.samples !== samples) {
        this.exteriorTarget.samples = samples;
        this.exteriorTarget.dispose();
      }
      this.exteriorTarget.setSize(width, height);
      this.exteriorReady = false;
    }
    const cssWidth = Math.round(width / ratio);
    const cssHeight = Math.round(height / ratio);
    this.bloom.setSize(cssWidth, cssHeight);
    this.streaks.setSize(cssWidth, cssHeight);
    this.scatter.setSize(cssWidth, cssHeight);
    this.halation.uniforms.uAspect!.value = width / height;
  }

  override render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, _read: THREE.WebGLRenderTarget, deltaTime: number): void {
    this.cabinRenderCount++;
    if (!this.split) {
      this.releaseSplitGPU();
      this.exteriorRenderCount++;
      renderer.setRenderTarget(this.target);
      renderer.render(this.scene, this.camera);
    } else {
      if (!this.exteriorTarget) {
        this.exteriorTarget = new THREE.WebGLRenderTarget(this.target.width, this.target.height, {
          type: THREE.HalfFloatType,
          samples: this.target.samples,
        });
        this.exteriorReady = false;
      }

      const { layers } = this.split;
      const drawExterior = this.split.exteriorTick || !this.exteriorReady;

      // Tag exterior meshes onto layer 2, cabin meshes onto layer 1, lights onto layers 1 & 2,
      // and keep every mesh on layer 0. Enabling layer 1 on each shadow camera ensures Three.js
      // renders BOTH exterior and cabin shadow casters regardless of camera.layers!
      if (drawExterior || !this.layersTagged) {
        this.tagLayer(layers.exterior, 2);
        this.tagLayer(layers.cabin, 1);
        for (let i = 0; i < layers.shadowLights.length; i++) {
          const light = layers.shadowLights[i]!;
          light.layers.enable(1);
          light.layers.enable(2);
          light.shadow.camera.layers.enable(1);
        }
        this.scene.traverse((obj) => {
          if ((obj as THREE.Light).isLight) {
            obj.layers.enable(1);
            obj.layers.enable(2);
          }
        });
        this.layersTagged = true;
      }

      const prevShadows = renderer.shadowMap.autoUpdate;
      const prevAutoClear = renderer.autoClear;
      const prevCamMask = this.camera.layers.mask;

      if (drawExterior) {
        this.exteriorRenderCount++;
        this.camera.layers.set(2);
        renderer.shadowMap.autoUpdate = prevShadows;
        renderer.autoClear = true;
        renderer.setRenderTarget(this.exteriorTarget);
        renderer.render(this.scene, this.camera);
        this.exteriorReady = true;
      }

      // Blit cached full-viewport exterior HDR color into target, clear depth, then draw live cabin over it.
      renderer.setRenderTarget(this.target);
      renderer.autoClear = false;
      renderer.clear(true, true, false);
      this.copyMaterial.uniforms.tSource!.value = this.exteriorTarget.texture;
      this.copyQuad.render(renderer);

      this.camera.layers.set(1);
      // Avoid updating the shadow map twice when exterior already updated it on this same frame.
      renderer.shadowMap.autoUpdate = drawExterior ? false : prevShadows;
      renderer.render(this.scene, this.camera);

      this.camera.layers.mask = prevCamMask;
      renderer.autoClear = prevAutoClear;
      renderer.shadowMap.autoUpdate = prevShadows;
    }
    // Bloom adds itself back into the scene target.
    this.bloom.render(renderer, writeBuffer, this.target, deltaTime, false);
    if (this.streaks.material.uniforms.uAstigmatism!.value > 0.001) this.streaks.render(renderer);
    this.scatter.render(renderer);
    this.halation.renderToScreen = this.renderToScreen;
    this.halation.render(renderer, writeBuffer, this.target, deltaTime, false);
  }

  override dispose(): void {
    this.target.dispose();
    this.releaseSplitGPU();
    this.copyMaterial.dispose();
    this.copyQuad.dispose();
    this.bloom.dispose();
    this.streaks.dispose();
    this.scatter.dispose();
    this.halation.dispose();
  }

  private tagLayer(roots: readonly THREE.Object3D[], layer: number): void {
    const other = layer === 1 ? 2 : 1;
    for (let i = 0; i < roots.length; i++) {
      roots[i]!.traverse((obj) => {
        if ((obj as THREE.Light).isLight) return;
        obj.layers.enable(layer);
        obj.layers.disable(other);
      });
    }
  }
}

function shaderMaterial(shader: { name: string; uniforms: Record<string, THREE.IUniform>; vertexShader: string; fragmentShader: string }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: shader.name,
    uniforms: THREE.UniformsUtils.clone(shader.uniforms),
    vertexShader: shader.vertexShader,
    fragmentShader: shader.fragmentShader,
  });
}

const PAINT_BOUNDS: Record<keyof PainterlySettings, readonly [number, number]> = {
  strength: [0, 1],
  brush: [0, 1],
  impasto: [0, 1],
  exteriorBrush: [0, 1],
  distanceAbstraction: [0, 1],
  pigmentGrouping: [0, 1],
  abstractionStart: [4, 45],
  abstractionFar: [15, 90],
  perspective: [0, 1],
  silhouette: [0, 1],
  edgeSoftness: [0, 1],
};

/** Scene → bloom → astigmatism/halation/flare (linear HDR) → tone map → paint (CSS res) → analog finish. */
export class PostFX {
  analogFinish = true;

  private readonly composer: EffectComposer;
  private readonly stage: SceneStage;
  private readonly output = new OutputPass();
  private readonly paint: PaintPass;
  private readonly settings = { ...PAINT_DEFAULTS };
  private readonly finish = new ShaderPass(FinishShader);
  private readonly sunPoint = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private readonly sunView = new THREE.Vector3();
  private readonly motionView = new THREE.Vector3();
  private readonly layers: SplitLayers;
  private exteriorUniformsReady = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    cloth: AssetLibrary['clothUniforms'],
    layers: SplitLayers,
  ) {
    this.layers = layers;
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    this.composer = new EffectComposer(renderer, target);
    this.stage = new SceneStage(scene, camera);
    this.composer.addPass(this.stage);
    this.composer.addPass(this.output);
    this.paint = new PaintPass(scene, camera, cloth);
    this.paint.enabled = false;
    this.composer.addPass(this.paint);
    this.composer.addPass(this.finish);
  }

  get cabinRenderCount(): number {
    return this.stage.cabinRenderCount;
  }

  get exteriorRenderCount(): number {
    return this.stage.exteriorRenderCount;
  }

  get painterly(): Readonly<PainterlySettings> {
    return this.settings;
  }

  setPainterly(values: Partial<PainterlySettings>): void {
    for (const key of Object.keys(PAINT_BOUNDS) as (keyof PainterlySettings)[]) {
      const value = values[key];
      if (value !== undefined && Number.isFinite(value)) {
        const [min, max] = PAINT_BOUNDS[key];
        this.settings[key] = clamp(value, min, max);
      }
    }
    const { strength, brush, impasto } = this.settings;
    this.paint.enabled = strength > 0.001;
    this.paint.strokeUniforms.uStrength!.value = strength;
    this.paint.strokeUniforms.uBrush!.value = brush;
    this.paint.strokeUniforms.uExteriorBrush!.value = this.settings.exteriorBrush;
    this.paint.strokeUniforms.uDistanceAbstraction!.value = this.settings.distanceAbstraction;
    this.paint.strokeUniforms.uPigmentGrouping!.value = this.settings.pigmentGrouping;
    this.paint.strokeUniforms.uAbstractionStart!.value = this.settings.abstractionStart;
    this.paint.strokeUniforms.uAbstractionFar!.value = this.settings.abstractionFar;
    this.paint.strokeUniforms.uPerspective!.value = this.settings.perspective;
    this.paint.strokeUniforms.uSilhouette!.value = this.settings.silhouette;
    this.paint.strokeUniforms.uEdgeSoftness!.value = this.settings.edgeSoftness;
    this.paint.strokeUniforms.uImpasto!.value = impasto;
    this.paint.impastoUniforms.uStrength!.value = strength;
    this.paint.impastoUniforms.uImpasto!.value = impasto;

    // While painting, the finish reads the CSS-resolution result instead of the composer's buffer.
    this.finish.textureID = this.paint.enabled ? 'unused' : 'tDiffuse';
    if (this.paint.enabled) this.finish.uniforms.tDiffuse!.value = this.paint.texture;
    else {
      this.paint.releaseGPU();
      this.exteriorUniformsReady = false;
    }
  }

  /** Dev inspection of the G-buffer (needs paint on): 0 off, 1 normals, 2 depth, 3 classes. */
  set gbufferDebug(mode: number) {
    this.paint.debugMode = mode;
  }

  setSize(width: number, height: number, pixelRatio: number): void {
    this.stage.pixelRatio = pixelRatio;
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(width, height);
    this.paint.setCssSize(width, height);
    (this.finish.uniforms.uResolution!.value as THREE.Vector2).set(width, height);
  }

  update(
    elapsed: number,
    atmosphere: Atmosphere,
    speed = 0,
    split?: { active: boolean; exteriorTick: boolean },
  ): void {
    const k = atmosphere.config;
    this.renderer.toneMappingExposure = k.exposure;

    const splitActive = split?.active ?? false;
    const exteriorTick = !splitActive || (split?.exteriorTick ?? true) || !this.stage.hasExteriorCache;
    const splitSpec = splitActive ? { layers: this.layers, exteriorTick } : undefined;
    this.stage.split = splitSpec;
    this.paint.split = splitSpec;

    const { bloom, halation, streaks } = this.stage;
    bloom.strength = 0.5 * k.bloom;
    bloom.radius = 0.55 + 0.2 * clamp(k.bloom, 0, 1.5);
    bloom.threshold = k.bloomThreshold;

    this.camera.getWorldDirection(this.forward);
    const facing = this.forward.dot(atmosphere.sunDir);
    this.sunPoint.copy(atmosphere.sunDir).multiplyScalar(100).add(this.camera.position).project(this.camera);
    const uniforms = halation.uniforms;
    if (facing > 0.05) {
      (uniforms.uSunScreen!.value as THREE.Vector2).set(
        clamp(this.sunPoint.x * 0.5 + 0.5, -0.6, 1.6),
        clamp(this.sunPoint.y * 0.5 + 0.5, -0.6, 1.6),
      );
    }
    // Even with the sun just off-frame, a little wash spills across the lens.
    // The sun swings round the cabin with the route; fade the glare once it's behind.
    uniforms.uSunVisibility!.value =
      (0.18 * smoothstep(-0.5, 0.1, facing) + 0.82 * smoothstep(0.05, 0.7, facing)) *
      (0.22 + 0.78 * atmosphere.sunVisibility) *
      Math.max(k.sunDisk, 0.08);
    uniforms.uScatter!.value = k.scatter;
    uniforms.uAstigmatism!.value = k.astigmatism;
    streaks.material.uniforms.uAstigmatism!.value = k.astigmatism;
    (uniforms.uTint!.value as THREE.Color).copy(k.sunColor);

    if (this.paint.enabled) {
      const { x, y } = this.camera.rotation;
      const strokes = this.paint.strokeUniforms;
      (strokes.uLook!.value as THREE.Vector2).set(y, -x);
      (strokes.uSunScreen!.value as THREE.Vector2).copy(uniforms.uSunScreen!.value as THREE.Vector2);
      strokes.uSunVisibility!.value = uniforms.uSunVisibility!.value;
      this.sunView.copy(atmosphere.sunDir).transformDirection(this.camera.matrixWorldInverse);
      (strokes.uSunDirView!.value as THREE.Vector3).copy(this.sunView);

      // Step exterior painterly uniforms strictly on the exterior clock so held exterior frames
      // stay rock-steady with zero brush boil between exterior ticks.
      if (exteriorTick || !this.exteriorUniformsReady) {
        (strokes.uExteriorLook!.value as THREE.Vector2).set(y, -x);
        (strokes.uExteriorSunScreen!.value as THREE.Vector2).copy(uniforms.uSunScreen!.value as THREE.Vector2);
        strokes.uExteriorSunVisibility!.value = uniforms.uSunVisibility!.value;
        (strokes.uExteriorSunDirView!.value as THREE.Vector3).copy(this.sunView);
        (strokes.uHorizonTint!.value as THREE.Color).copy(k.fogColor).lerp(k.skyHorizon, 0.25).convertLinearToSRGB();
        // Passing street moves +Z in cabin space; project into camera XY for travel-parallax flow.
        this.motionView.set(0, 0, 1).transformDirection(this.camera.matrixWorldInverse);
        const speedFactor = clamp(speed / 12.8, 0, 1.5);
        (strokes.uMotion!.value as THREE.Vector2).set(this.motionView.x * speedFactor, this.motionView.y * speedFactor);
        this.exteriorUniformsReady = true;
      }

      const impasto = this.paint.impastoUniforms;
      (impasto.uSunScreen!.value as THREE.Vector2).copy(uniforms.uSunScreen!.value as THREE.Vector2);
      impasto.uSunVisibility!.value = uniforms.uSunVisibility!.value;
      (impasto.uSunColor!.value as THREE.Color).copyLinearToSRGB(k.sunColor);
    }
    const finish = this.finish.uniforms;
    finish.uTime!.value = elapsed % 100;
    finish.uGrain!.value = this.analogFinish ? k.grain : 0;
    finish.uVignette!.value = this.analogFinish ? 0.62 : 0;
    (finish.uVignetteColor!.value as THREE.Color).copyLinearToSRGB(k.vignetteColor);
  }

  render(): void {
    this.composer.render();
  }

  /** Warm the streaks even when disabled; experimental paint stays opt-in. */
  prewarm(): void {
    const amount = this.stage.streaks.material.uniforms.uAstigmatism!;
    const previous = amount.value as number;
    amount.value = 1;
    this.composer.render();
    amount.value = previous;
  }

  dispose(): void {
    this.stage.dispose();
    this.output.dispose();
    this.paint.dispose();
    this.finish.dispose();
    this.composer.dispose();
  }
}

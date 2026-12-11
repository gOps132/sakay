import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { clamp, smoothstep } from '../engine/Spring';
import { FinishShader } from '../shaders/finish';
import { HalationShader } from '../shaders/halation';
import type { Atmosphere } from './Atmosphere';
import { StreakPass } from './StreakPass';

/** Scene → bloom → astigmatism/halation/flare (linear HDR) → tone map → analog finish. */
export class PostFX {
  analogFinish = true;

  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  private readonly streaks: StreakPass;
  private readonly halation = new ShaderPass(HalationShader);
  private readonly output = new OutputPass();
  private readonly finish = new ShaderPass(FinishShader);
  private readonly sunPoint = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
  ) {
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(renderer, target);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.6, 0.75, 0.85);
    this.composer.addPass(new RenderPass(scene, camera));
    this.composer.addPass(this.bloom);
    // The bloom pass has already isolated and softened the highlights at half
    // resolution; streaking those keeps small lamps continuous instead of dotted.
    this.streaks = new StreakPass(this.bloom.renderTargetsVertical[0]!.texture);
    this.composer.addPass(this.streaks);
    this.composer.addPass(this.halation);
    this.composer.addPass(this.output);
    this.composer.addPass(this.finish);
    this.halation.uniforms.tStreaks!.value = this.streaks.texture;
  }

  setSize(width: number, height: number, pixelRatio: number): void {
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(width, height);
    this.halation.uniforms.uAspect!.value = width / height;
    (this.finish.uniforms.uResolution!.value as THREE.Vector2).set(width, height);
  }

  update(elapsed: number, atmosphere: Atmosphere): void {
    const k = atmosphere.config;
    this.renderer.toneMappingExposure = k.exposure;

    this.bloom.strength = 0.5 * k.bloom;
    this.bloom.radius = 0.55 + 0.2 * clamp(k.bloom, 0, 1.5);
    this.bloom.threshold = k.bloomThreshold;

    this.camera.getWorldDirection(this.forward);
    const facing = this.forward.dot(atmosphere.sunDir);
    this.sunPoint.copy(atmosphere.sunDir).multiplyScalar(100).add(this.camera.position).project(this.camera);
    const uniforms = this.halation.uniforms;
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
    this.streaks.amount = k.astigmatism;
    (uniforms.uTint!.value as THREE.Color).copy(k.sunColor);

    const finish = this.finish.uniforms;
    finish.uTime!.value = elapsed % 100;
    finish.uGrain!.value = this.analogFinish ? k.grain : 0;
    finish.uVignette!.value = this.analogFinish ? 0.62 : 0;
    (finish.uVignetteColor!.value as THREE.Color).copyLinearToSRGB(k.vignetteColor);
  }

  render(): void {
    this.composer.render();
  }

  dispose(): void {
    this.bloom.dispose();
    this.streaks.dispose();
    this.halation.dispose();
    this.output.dispose();
    this.finish.dispose();
    this.composer.dispose();
  }
}

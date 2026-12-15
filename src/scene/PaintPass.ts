import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import { MonetImpastoShader, MonetStrokesShader } from '../shaders/painterly';
import type { AssetLibrary } from './AssetLibrary';
import { SemanticPass, type SplitLayers } from './SemanticPass';

/**
 * 2-pass Monet painterly pipeline at CSS resolution:
 *   SemanticPass (normals/depth/class) → MonetStrokesShader (RGBA: paint + height) → MonetImpastoShader (3D ridge lighting).
 * Leaves the composer's buffers alone: the next pass samples `texture` and upscales as it goes.
 */
export class PaintPass extends Pass {
  private readonly strokeTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly strokesMaterial = new THREE.ShaderMaterial({
    name: MonetStrokesShader.name,
    uniforms: THREE.UniformsUtils.clone(MonetStrokesShader.uniforms),
    vertexShader: MonetStrokesShader.vertexShader,
    fragmentShader: MonetStrokesShader.fragmentShader,
  });
  private readonly impastoMaterial = new THREE.ShaderMaterial({
    name: MonetImpastoShader.name,
    uniforms: THREE.UniformsUtils.clone(MonetImpastoShader.uniforms),
    vertexShader: MonetImpastoShader.vertexShader,
    fragmentShader: MonetImpastoShader.fragmentShader,
  });
  private readonly quad = new FullScreenQuad(this.strokesMaterial);
  private readonly semantic: SemanticPass;
  split?: { layers: SplitLayers; exteriorTick: boolean };

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    cloth: AssetLibrary['clothUniforms'],
  ) {
    super();
    this.needsSwap = false;
    this.semantic = new SemanticPass(cloth);
    this.strokesMaterial.uniforms.tSemantic!.value = this.semantic.texture;
    this.impastoMaterial.uniforms.tStrokes!.value = this.strokeTarget.texture;
  }

  get strokeUniforms(): Record<string, THREE.IUniform> {
    return this.strokesMaterial.uniforms;
  }

  get impastoUniforms(): Record<string, THREE.IUniform> {
    return this.impastoMaterial.uniforms;
  }

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  set debugMode(mode: number) {
    this.strokesMaterial.uniforms.uDebug!.value = mode;
    this.impastoMaterial.uniforms.uDebug!.value = mode;
  }

  /** The composer passes device pixels; `setCssSize` sizes this pass instead. */
  override setSize(): void {}

  setCssSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    this.strokeTarget.setSize(w, h);
    this.target.setSize(w, h);
    this.semantic.setSize(w, h);
    (this.strokesMaterial.uniforms.uResolution!.value as THREE.Vector2).set(w, h);
    (this.strokesMaterial.uniforms.uTexelSize!.value as THREE.Vector2).set(1 / w, 1 / h);
    (this.impastoMaterial.uniforms.uTexelSize!.value as THREE.Vector2).set(1 / w, 1 / h);
  }

  override render(renderer: THREE.WebGLRenderer, _write: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget): void {
    this.semantic.render(renderer, this.scene, this.camera, this.split);

    this.strokesMaterial.uniforms.tDiffuse!.value = read.texture;
    this.quad.material = this.strokesMaterial;

    // Fast 1-pass path when impasto is off (default) or in G-buffer debug mode: skip strokeTarget & Pass 2.
    const impasto = this.impastoMaterial.uniforms.uImpasto!.value as number;
    const debug = this.strokesMaterial.uniforms.uDebug!.value as number;
    if (impasto <= 0.001 || debug > 0) {
      renderer.setRenderTarget(this.target);
      this.quad.render(renderer);
      return;
    }

    // Pass 1: Voronoi SDF brushstroke reconstruction -> RGBA (painted RGB + paintHeight A).
    renderer.setRenderTarget(this.strokeTarget);
    this.quad.render(renderer);

    // Pass 2: Central-difference bump lighting on paintHeight -> final lit painted canvas.
    this.impastoMaterial.uniforms.tDiffuse!.value = read.texture;
    this.quad.material = this.impastoMaterial;
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
  }

  /** Frees all render targets while paint is off; rendering allocates them again. */
  releaseGPU(): void {
    this.strokeTarget.dispose();
    this.target.dispose();
    this.semantic.releaseGPU();
  }

  override dispose(): void {
    this.strokeTarget.dispose();
    this.target.dispose();
    this.semantic.dispose();
    this.strokesMaterial.dispose();
    this.impastoMaterial.dispose();
    this.quad.dispose();
  }
}

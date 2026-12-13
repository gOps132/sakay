import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import { PainterlyShader } from '../shaders/painterly';
import type { AssetLibrary } from './AssetLibrary';
import { SemanticPass } from './SemanticPass';

/**
 * The painterly filter and the G-buffer it reads, both at CSS resolution. It leaves the
 * composer's buffers alone: the next pass samples `texture` and upscales as it goes.
 */
export class PaintPass extends Pass {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly material = new THREE.ShaderMaterial({
    name: PainterlyShader.name,
    uniforms: THREE.UniformsUtils.clone(PainterlyShader.uniforms),
    vertexShader: PainterlyShader.vertexShader,
    fragmentShader: PainterlyShader.fragmentShader,
  });
  private readonly quad = new FullScreenQuad(this.material);
  private readonly semantic: SemanticPass;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    cloth: AssetLibrary['clothUniforms'],
  ) {
    super();
    this.needsSwap = false;
    this.semantic = new SemanticPass(cloth);
    this.uniforms.tSemantic!.value = this.semantic.texture;
  }

  get uniforms(): Record<string, THREE.IUniform> {
    return this.material.uniforms;
  }

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  /** The composer passes device pixels; `setCssSize` sizes this pass instead. */
  override setSize(): void {}

  setCssSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    this.target.setSize(w, h);
    this.semantic.setSize(w, h);
    (this.uniforms.uResolution!.value as THREE.Vector2).set(w, h);
    (this.uniforms.uSemanticTexelSize!.value as THREE.Vector2).set(1 / w, 1 / h);
  }

  override render(renderer: THREE.WebGLRenderer, _write: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget): void {
    this.semantic.render(renderer, this.scene, this.camera);
    this.uniforms.tDiffuse!.value = read.texture;
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
  }

  /** Frees both targets while the paint is off; rendering allocates them again. */
  releaseGPU(): void {
    this.target.dispose();
    this.semantic.releaseGPU();
  }

  override dispose(): void {
    this.target.dispose();
    this.semantic.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

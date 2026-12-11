import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import { StreakShader } from '../shaders/streaks';

/** Renders the astigmatism streaks into its own half-resolution HDR target. */
export class StreakPass extends Pass {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly material = new THREE.ShaderMaterial({
    name: StreakShader.name,
    uniforms: THREE.UniformsUtils.clone(StreakShader.uniforms),
    vertexShader: StreakShader.vertexShader,
    fragmentShader: StreakShader.fragmentShader,
  });
  private readonly quad = new FullScreenQuad(this.material);

  constructor(highlights: THREE.Texture) {
    super();
    this.needsSwap = false;
    this.material.uniforms.tHighlights!.value = highlights;
  }

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  set amount(value: number) {
    this.material.uniforms.uAstigmatism!.value = value;
    this.enabled = value > 0.001;
  }

  override setSize(width: number, height: number): void {
    this.target.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)));
    this.material.uniforms.uAspect!.value = width / height;
  }

  override render(renderer: THREE.WebGLRenderer): void {
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
  }

  override dispose(): void {
    this.target.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

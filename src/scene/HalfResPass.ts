import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

/**
 * A soft effect (astigmatism streaks, light scatter) drawn into its own small
 * HDR target, to be added over the full-resolution frame. Owns its material.
 */
export class HalfResPass {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly quad: FullScreenQuad;

  constructor(readonly material: THREE.ShaderMaterial) {
    this.quad = new FullScreenQuad(material);
  }

  get texture(): THREE.Texture {
    return this.target.texture;
  }

  /** Takes the size in CSS pixels, so the cost does not grow on Retina screens. */
  setSize(width: number, height: number): void {
    this.target.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)));
    this.material.uniforms.uAspect!.value = width / height;
  }

  render(renderer: THREE.WebGLRenderer): void {
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
    this.quad.dispose();
  }
}

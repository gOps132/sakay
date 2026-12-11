import * as THREE from 'three';

export interface EngineClient {
  /** Deterministic simulation step. */
  fixedUpdate(dt: number): void;
  /** Once per rendered frame, before drawing. */
  update(dt: number, elapsed: number): void;
  render(): void;
  resize(width: number, height: number, pixelRatio: number): void;
}

export const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.1;
const MAX_PIXEL_RATIO = 2;

/** Owns the renderer, the fixed-timestep accumulator, resizing and teardown. */
export class Engine {
  readonly renderer: THREE.WebGLRenderer;
  private client: EngineClient | null = null;
  private frameHandle = 0;
  private lastTime = 0;
  private accumulator = 0;
  private elapsed = 0;
  private readonly abort = new AbortController();

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: false, // MSAA happens on the composer's render target
      powerPreference: 'high-performance',
    });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.domElement.classList.add('viewport');
    container.appendChild(this.renderer.domElement);
  }

  get width(): number {
    return Math.max(1, this.container.clientWidth);
  }

  get height(): number {
    return Math.max(1, this.container.clientHeight);
  }

  get pixelRatio(): number {
    return Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
  }

  start(client: EngineClient): void {
    this.client = client;
    window.addEventListener('resize', this.onResize, { signal: this.abort.signal });
    this.onResize();
    this.lastTime = performance.now();
    this.frameHandle = requestAnimationFrame(this.tick);
  }

  dispose(scene?: THREE.Scene): void {
    cancelAnimationFrame(this.frameHandle);
    this.abort.abort();
    this.client = null;
    if (scene) disposeObject(scene);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private readonly onResize = (): void => {
    const { width, height, pixelRatio } = this;
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height);
    this.client?.resize(width, height, pixelRatio);
  };

  private readonly tick = (now: number): void => {
    this.frameHandle = requestAnimationFrame(this.tick);
    if (!this.client) return;

    const dt = Math.min(MAX_FRAME_DT, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;
    this.elapsed += dt;
    this.accumulator += dt;

    while (this.accumulator >= FIXED_DT) {
      this.client.fixedUpdate(FIXED_DT);
      this.accumulator -= FIXED_DT;
    }

    this.client.update(dt, this.elapsed);
    this.client.render();
  };
}

/** Releases geometries, materials and textures below `root`. */
export function disposeObject(root: THREE.Object3D): void {
  root.traverse((object) => {
    const mesh = object as Partial<THREE.Mesh>;
    mesh.geometry?.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) value.dispose();
      }
      material.dispose();
    }
  });
}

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
/** Frames drawn per second unless asked otherwise: the cinema cadence. */
export const DEFAULT_FPS = 24;
/** How early an animation frame may arrive and still count as due (vsync jitter). */
const PACING_SLACK_MS = 2;

/** Owns the renderer, the fixed-timestep accumulator, resizing and teardown. */
export class Engine {
  readonly renderer: THREE.WebGLRenderer;
  private client: EngineClient | null = null;
  private frameHandle = 0;
  private lastTime = 0;
  private accumulator = 0;
  private elapsed = 0;
  private cap = DEFAULT_FPS;
  /** When the next capped frame is due, on the animation-frame clock (ms). */
  private due = 0;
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

  /** Render cap in frames per second; 0 draws on every animation frame. */
  get targetFps(): number {
    return this.cap;
  }

  /** Anything that is not a frame rate or 0 falls back to `DEFAULT_FPS`. */
  set targetFps(fps: number) {
    this.cap = Number.isFinite(fps) && fps >= 0 ? fps : DEFAULT_FPS;
    this.due = 0;
  }

  start(client: EngineClient): void {
    this.client = client;
    window.addEventListener('resize', this.onResize, { signal: this.abort.signal });
    this.onResize();
    this.resume();
  }

  /** Stops the animation loop; `advance` still steps and draws on demand. */
  pause(): void {
    cancelAnimationFrame(this.frameHandle);
    this.frameHandle = 0;
  }

  resume(): void {
    if (this.frameHandle) return;
    this.lastTime = performance.now();
    this.due = 0;
    this.frameHandle = requestAnimationFrame(this.tick);
  }

  /** One frame of `dt` seconds: fixed simulation steps, then update and draw. */
  advance(dt: number): void {
    if (!this.client) return;
    this.elapsed += dt;
    this.accumulator += dt;

    while (this.accumulator >= FIXED_DT) {
      this.client.fixedUpdate(FIXED_DT);
      this.accumulator -= FIXED_DT;
    }

    this.client.update(dt, this.elapsed);
    this.client.render();
  }

  /** The client must free its own GPU resources before calling this. */
  dispose(): void {
    this.pause();
    this.abort.abort();
    this.client = null;
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }

  private readonly onResize = (): void => {
    const { width, height, pixelRatio } = this;
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height);
    this.client?.resize(width, height, pixelRatio);
    // Resizing clears the canvas, so draw on this frame instead of waiting out the cap.
    this.due = 0;
  };

  private readonly tick = (now: number): void => {
    this.frameHandle = requestAnimationFrame(this.tick);
    if (this.cap > 0) {
      // Skipped frames do no work at all; the next drawn one steps through the whole gap.
      if (now < this.due - PACING_SLACK_MS) return;
      const interval = 1000 / this.cap;
      // Advance the schedule rather than restarting it from `now`, so the rate does not drift.
      this.due += interval;
      // Fallen behind (first frame, stall, hidden tab): start over instead of bursting.
      if (this.due <= now) this.due = now + interval;
    }
    const dt = Math.min(MAX_FRAME_DT, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;
    this.advance(dt);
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

import * as THREE from 'three';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { Spring, Spring3, clamp } from '../engine/Spring';
import { VIEWER } from '../scene/layout';

const YAW_LIMIT = THREE.MathUtils.degToRad(78);
// Limits are absolute view angles; REST_PITCH is taken out when clamping the drag.
const PITCH_MIN = THREE.MathUtils.degToRad(-20) + 0.035;
const PITCH_MAX = THREE.MathUtils.degToRad(30) + 0.035;
/** Resting gaze tips slightly down, toward laps and hands. */
const REST_PITCH = -0.035;
/** Yaw that faces straight across the aisle (+X). */
const ACROSS = -Math.PI / 2;

/** The rider's eyes: drag to look, idle parallax, and a body that sways with the jeep. */
export class SeatedCamera {
  readonly camera = new THREE.PerspectiveCamera(60, 1, 0.04, 2200);

  private yawTarget = 0;
  private pitchTarget = 0;
  private readonly yaw = new Spring(1.6, 1);
  private readonly pitch = new Spring(1.6, 1);
  private readonly head = new Spring3(1.25, 0.42);
  private readonly pointer = new THREE.Vector2();
  private readonly parallax = new THREE.Vector2();
  private drag: { id: number; x: number; y: number } | null = null;
  private time = 0;
  private readonly abort = new AbortController();

  constructor(element: HTMLElement) {
    const { signal } = this.abort;
    this.camera.position.set(VIEWER.x, VIEWER.y, VIEWER.z);
    this.camera.rotation.order = 'YXZ';

    element.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button !== 0) return;
        this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
        element.setPointerCapture(e.pointerId);
        element.classList.add('dragging');
      },
      { signal },
    );
    element.addEventListener(
      'pointermove',
      (e) => {
        if (!this.drag || this.drag.id !== e.pointerId) return;
        // Grab-the-world dragging, scaled so a full swipe covers the range.
        const scale = 2.4 / Math.max(480, element.clientWidth);
        this.yawTarget = clamp(this.yawTarget + (e.clientX - this.drag.x) * scale, -YAW_LIMIT, YAW_LIMIT);
        this.pitchTarget = clamp(this.pitchTarget + (e.clientY - this.drag.y) * scale, PITCH_MIN, PITCH_MAX);
        this.drag.x = e.clientX;
        this.drag.y = e.clientY;
      },
      { signal },
    );
    const release = () => {
      this.drag = null;
      element.classList.remove('dragging');
    };
    element.addEventListener('pointerup', release, { signal });
    element.addEventListener('pointercancel', release, { signal });
    element.addEventListener('dblclick', () => this.recenter(), { signal });
    window.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerType !== 'mouse') return;
        this.pointer.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
      },
      { signal },
    );
  }

  /** Current look direction offsets, radians. */
  get look(): { yaw: number; pitch: number } {
    return { yaw: this.yawTarget, pitch: this.pitchTarget };
  }

  recenter(): void {
    this.yawTarget = 0;
    this.pitchTarget = 0;
  }

  resize(width: number, height: number): void {
    const aspect = width / height;
    this.camera.aspect = aspect;
    // Keep the bench across in frame on narrow screens.
    const base = 58;
    const minHorizontal = Math.tan(THREE.MathUtils.degToRad(68 / 2));
    const needed = THREE.MathUtils.radToDeg(2 * Math.atan(minHorizontal / aspect));
    this.camera.fov = clamp(Math.max(base, needed), base, 88);
    this.camera.updateProjectionMatrix();
  }

  jolt(strength: number): void {
    this.head.impulse(0, -strength * 0.07, 0);
  }

  stepLook(dt: number): void {
    // Springs live on the fixed step: a long frame would blow them up.
    this.yaw.step(dt, this.yawTarget);
    this.pitch.step(dt, this.pitchTarget);
  }

  stepBody(dt: number, physics: JeepPhysics): void {
    this.head.step(dt, physics.inertiaX * 0.012, -Math.abs(physics.inertiaZ) * 0.002, physics.inertiaZ * 0.016);
  }

  update(dt: number, physics: JeepPhysics, rideDt = dt): void {
    this.time += rideDt;
    const yaw = this.yaw.value;
    const pitch = this.pitch.value;
    const ease = 1 - Math.exp(-3 * dt);
    this.parallax.lerp(this.pointer, ease);

    const t = this.time;
    const breath = Math.sin(t * 1.4) * 0.0035;
    const { x, y, z } = this.head;

    // Parallax slides the eye sideways relative to where it is looking.
    const heading = ACROSS + yaw;
    const side = this.parallax.x * 0.035;
    this.camera.position.set(
      VIEWER.x + x.value + Math.cos(heading) * side,
      VIEWER.y + y.value + breath + physics.heave * 0.65 - this.parallax.y * 0.018,
      VIEWER.z + z.value - Math.sin(heading) * side,
    );
    this.camera.rotation.set(
      REST_PITCH + pitch + physics.pitch * 0.35 - this.parallax.y * 0.012 + y.velocity * 0.05,
      heading - this.parallax.x * 0.022 + Math.sin(t * 0.21) * 0.004,
      physics.roll * 0.55 + x.value * 0.18,
    );
  }

  dispose(): void {
    this.abort.abort();
  }
}

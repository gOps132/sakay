import * as THREE from 'three';
import { SoundEngine } from './audio/SoundEngine';
import { SeatedCamera } from './camera/SeatedCamera';
import { DEFAULT_FPS, Engine, type EngineClient } from './engine/Engine';
import { JeepPhysics } from './engine/JeepPhysics';
import { createRoutePose, type Route42E } from './route/Route42E';
import { Atmosphere } from './scene/Atmosphere';
import { CityStreamer } from './scene/CityStreamer';
import { JeepInterior } from './scene/JeepInterior';
import { Passengers } from './scene/Passengers';
import type { AssetLibrary } from './scene/AssetLibrary';
import { InstancePool } from './scene/city/InstancePool';
import { PostFX } from './scene/PostFX';
import { StreetLife, type StreetView } from './scene/StreetLife';
import { Hud } from './ui/Hud';
import { PAINT_DEFAULTS, type PainterlySettings } from './shaders/painterly';
import type { PerfSnapshot } from './ui/PerfHud';

/** What is streamed in and what the last frame culled. */
export interface StreamingStats {
  buildings: { near: number; mid: number; far: number };
  /** Non-empty instanced buckets, split by whether the camera can see them. */
  buckets: { active: number; culled: number; shadowCasters: number };
  vehicles: number;
  walkers: number;
  occluders: number;
  /** Instances refused by a full pool; should stay 0. */
  dropped: number;
}

/** Wires the simulation, scene, sound and HUD together. */
export class App implements EngineClient {
  readonly scene = new THREE.Scene();
  readonly engine: Engine;
  readonly atmosphere: Atmosphere;
  readonly physics: JeepPhysics;
  readonly interior: JeepInterior;
  readonly passengers: Passengers;
  readonly city: CityStreamer;
  readonly street: StreetLife;
  readonly view: SeatedCamera;
  readonly sound = new SoundEngine();
  private readonly post: PostFX;
  private readonly hud: Hud;
  private readonly inertia = new THREE.Vector2();
  private readonly abort = new AbortController();
  private readonly streetView: StreetView;
  private readonly frameCost = { calls: 0, triangles: 0 };
  private readonly viewProjection = new THREE.Matrix4();
  /** Picks the crowd aboard; `?seed=123` replays one. */
  readonly seed = seedFromUrl();

  constructor(
    container: HTMLElement,
    hudRoot: HTMLElement,
    readonly route: Route42E,
    readonly assets: AssetLibrary,
  ) {
    this.engine = new Engine(container);
    this.engine.targetFps = fpsFromUrl();
    // Mood sun bearings are set relative to the way the jeep faces leaving IT Park.
    this.atmosphere = new Atmosphere(this.scene, this.engine.renderer, route.pose(0, createRoutePose()).heading);
    // Physics reads cruise speed and sway straight from the live config.
    this.physics = new JeepPhysics(this.atmosphere.config, route);
    this.interior = new JeepInterior(this.atmosphere.film, this.atmosphere.rainGlass);
    this.passengers = new Passengers(this.interior.straps, assets, this.seed);
    this.city = new CityStreamer(route, assets.landmarks);
    this.street = new StreetLife(route, this.city);
    this.street.populate(this.physics.s);
    this.streetView = { frustum: new THREE.Frustum(), sunDir: this.atmosphere.sunDir };
    this.view = new SeatedCamera(this.engine.renderer.domElement);
    this.scene.add(this.interior.group, this.passengers.group, this.city.group);
    this.post = new PostFX(this.engine.renderer, this.scene, this.view.camera, assets.clothUniforms);
    this.post.setPainterly({ ...PAINT_DEFAULTS, strength: painterlyFromUrl() });
    // Totals across every pass of a frame, not just the last one.
    this.engine.renderer.info.autoReset = false;

    this.hud = new Hud(hudRoot, this.atmosphere, this.sound, {
      setMood: (mood) => this.atmosphere.setMood(mood),
      lugar: () => {
        this.sound.unlock();
        this.physics.requestStop();
      },
      recenter: () => this.view.recenter(),
      setAnalog: (enabled) => {
        this.post.analogFinish = enabled;
      },
      jumpTo: (s) => this.physics.jumpTo(s),
      readPerf: () => this.perf,
      targetFps: () => this.targetFps,
      setTargetFps: (fps) => this.setTargetFps(fps),
      painterly: this.painterly,
      setPainterly: (values) => this.setPainterly(values),
    }, route);

    this.physics.on('warp', () => {
      this.passengers.onWarp();
      this.city.invalidate();
      this.street.populate(this.physics.s);
    });

    this.physics.on('lugar', () => this.sound.bell());
    this.physics.on('bump', (strength) => {
      this.interior.jolt(strength);
      this.passengers.jolt(strength);
      this.view.jolt(strength);
      this.sound.bump(strength);
    });
    this.physics.on('doorOpen', () => {
      this.passengers.onDoorOpen();
      this.sound.doorHiss(true);
    });
    this.physics.on('doorClose', () => {
      this.passengers.onDoorClose();
      this.sound.doorHiss(false);
    });

    const unlock = () => this.sound.unlock();
    window.addEventListener('pointerdown', unlock, { signal: this.abort.signal });
    window.addEventListener('keydown', unlock, { signal: this.abort.signal });

    this.prewarm();
    this.engine.start(this);
  }

  /** Render cap in frames per second (0 = uncapped). The simulation does not depend on it. */
  get targetFps(): number {
    return this.engine.targetFps;
  }

  setTargetFps(fps: number): void {
    this.engine.targetFps = fps;
    this.hud.syncFps();
  }

  get painterly(): Readonly<PainterlySettings> {
    return this.post.painterly;
  }

  setPainterly(values: Partial<PainterlySettings>): void {
    this.post.setPainterly(values);
    this.hud.syncPainterly();
  }

  get stats(): StreamingStats {
    const { frustum } = this.streetView;
    let active = 0;
    let culled = 0;
    let shadowCasters = 0;
    for (const pools of [this.city.instancePools, this.street.instancePools]) {
      for (const { mesh } of pools) {
        if (!mesh.visible) continue;
        if (frustum.intersectsObject(mesh)) active++;
        else culled++;
        if (mesh.castShadow) shadowCasters++;
      }
    }
    const { near, mid, far, occluders } = this.city.stats;
    const { vehicles, walkers } = this.street.stats;
    return {
      buildings: { near, mid, far },
      buckets: { active, culled, shadowCasters },
      vehicles,
      walkers,
      occluders,
      dropped: InstancePool.dropped,
    };
  }

  /** Cost of the last frame plus what is streamed in. */
  get perf(): PerfSnapshot {
    const { geometries, textures } = this.engine.renderer.info.memory;
    return { ...this.frameCost, geometries, textures, cap: this.targetFps, ...this.stats };
  }

  fixedUpdate(dt: number): void {
    this.physics.holdDoor = this.passengers.doorwayBusy;
    this.physics.step(dt);
    this.interior.step(dt, this.physics);
    this.passengers.step(dt, this.physics);
    this.view.step(dt, this.physics);
  }

  update(dt: number, elapsed: number): void {
    const { physics, atmosphere } = this;
    const look = atmosphere.config;
    atmosphere.orientSun(physics.pose.heading);
    this.city.update(elapsed, physics, look, atmosphere.sunDir);
    // The camera moves first, so street life can be culled against this frame's view.
    this.view.update(dt, physics);
    const camera = this.view.camera;
    camera.updateMatrixWorld();
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.streetView.frustum.setFromProjectionMatrix(this.viewProjection);
    this.street.update(dt, physics, look, this.streetView);
    this.inertia.set(physics.inertiaX, physics.inertiaZ);
    atmosphere.update(dt, elapsed, this.city.sunOcclusion(atmosphere.sunDir), physics.speed, this.inertia);
    this.interior.update(physics, {
      ledColor: look.ledColor,
      ledIntensity: look.ledIntensity,
      rain: look.rain,
      windshieldGlow: windshield.copy(look.skyHorizon).multiplyScalar(0.32),
    });
    this.passengers.update(dt, physics);
    this.post.update(elapsed, atmosphere, physics.speed);
    this.sound.update(dt, physics.speed, physics.accelLong, look.rain);
    this.hud.setRoutePosition(physics.s, physics.pose);
    this.hud.setRideStatus(physics.lugarRequested, physics.speedKmh, physics.state === 'STOPPED_DOOR_OPEN');
  }

  render(): void {
    const { info } = this.engine.renderer;
    info.reset();
    this.post.render();
    this.frameCost.calls = info.render.calls;
    this.frameCost.triangles = info.render.triangles;
    this.hud.frame();
  }

  resize(width: number, height: number, pixelRatio: number): void {
    this.view.resize(width, height);
    this.post.setSize(width, height, pixelRatio);
    this.atmosphere.setPixelRatio(pixelRatio);
  }

  dispose(): void {
    this.engine.pause();
    this.abort.abort();
    this.hud.dispose();
    this.view.dispose();
    this.sound.dispose();
    this.street.dispose();
    this.city.dispose();
    this.passengers.dispose();
    this.assets.releaseGPU();
    this.interior.dispose();
    this.post.dispose();
    this.atmosphere.dispose();
    this.engine.dispose();
  }

  /**
   * Draws one frame with everything that can ever appear (hidden meshes, distant
   * landmarks, every rider outfit), so GPU memory is flat from then on.
   */
  private prewarm(): void {
    const wardrobe = this.assets.warmup();
    this.scene.add(wardrobe);
    this.passengers.stage(true);
    this.city.stageLandmarks(true);
    const restore: [THREE.Object3D, boolean, boolean][] = [];
    this.scene.traverse((object) => {
      restore.push([object, object.visible, object.frustumCulled]);
      object.visible = true;
      object.frustumCulled = false;
    });
    this.post.prewarm();
    for (const [object, visible, culled] of restore) {
      object.visible = visible;
      object.frustumCulled = culled;
    }
    this.city.stageLandmarks(false);
    this.scene.remove(wardrobe);
    this.passengers.stage(false);
  }
}

function seedFromUrl(): number {
  const param = Number.parseInt(new URLSearchParams(location.search).get('seed') ?? '', 10);
  return Number.isNaN(param) ? Math.floor(Math.random() * 1e9) : param;
}

/** `?fps=24|30|60|uncapped`; anything else is the default. */
function fpsFromUrl(): number {
  const param = new URLSearchParams(location.search).get('fps');
  if (param === 'uncapped') return 0;
  return param === '30' || param === '60' ? Number(param) : DEFAULT_FPS;
}

/** `?painterly=0|off|0..1`; omitted falls back to `PAINT_DEFAULTS.strength`. */
function painterlyFromUrl(): number {
  const param = new URLSearchParams(location.search).get('painterly');
  if (param === null || param === '') return PAINT_DEFAULTS.strength;
  if (param === 'off' || param === 'false') return 0;
  const value = Number(param);
  return Number.isFinite(value) ? value : PAINT_DEFAULTS.strength;
}

const windshield = new THREE.Color();

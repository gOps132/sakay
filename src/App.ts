import * as THREE from 'three';
import { SoundEngine } from './audio/SoundEngine';
import { SeatedCamera } from './camera/SeatedCamera';
import { DEFAULT_FPS, Engine, type EngineClient } from './engine/Engine';
import { JeepPhysics } from './engine/JeepPhysics';
import { clamp } from './engine/Spring';
import {
  createRoutePose,
  type ActiveRoute,
  type CebuRouteEngine,
  type CebuRouteEntry,
} from './route/CebuRouteEngine';
import { Atmosphere, type LabSettings, type MoodId } from './scene/Atmosphere';
import type { AssetLibrary } from './scene/AssetLibrary';
import { CityStreamer } from './scene/CityStreamer';
import { InstancePool } from './scene/city/InstancePool';
import type { Conductor } from './scene/Conductor';
import { JeepInterior } from './scene/JeepInterior';
import { Passengers, type CabinContext } from './scene/Passengers';
import { PostFX } from './scene/PostFX';
import { StreetLife, type StreetView } from './scene/StreetLife';
import { PAINT_DEFAULTS, type PainterlySettings } from './shaders/painterly';
import { Hud } from './ui/Hud';
import {
  buildLabShareUrl,
  clearLabSettings,
  loadLabSettings,
  parseLabSettingsFromUrl,
  saveLabSettings,
  type StoredLabSettings,
} from './ui/LabStorage';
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
  private readonly pollPose = createRoutePose();
  private readonly cabinContext: CabinContext = {
    darkness: 0.5,
    nearStop: false,
    coastal: false,
    interestSide: 1,
  };
  private simTime = 0;
  private lastPollDistance = -999;
  private _exteriorFps = DEFAULT_FPS;
  private exteriorAccum = 0;
  private exteriorDirty = true;
  /** Picks the crowd aboard; `?seed=123` replays one. */
  readonly seed = seedFromUrl();

  constructor(
    container: HTMLElement,
    hudRoot: HTMLElement,
    readonly routeEngine: CebuRouteEngine,
    readonly assets: AssetLibrary,
  ) {
    const initialRoute = routeEngine.current;
    const startS = initialRoute.wrap(initialRoute.seaStart * initialRoute.length);
    const startPose = initialRoute.pose(startS, createRoutePose());

    const saved = loadLabSettings();
    const fromUrl = parseLabSettingsFromUrl();

    this.engine = new Engine(container);
    let cabinFps = DEFAULT_FPS;
    let exteriorFps = DEFAULT_FPS;
    if (saved?.cadence) {
      cabinFps = saved.cadence.cabinFps ?? DEFAULT_FPS;
      exteriorFps = saved.cadence.exteriorFps ?? cabinFps;
    }
    if (fromUrl?.fps !== undefined) {
      cabinFps = fromUrl.fps;
      exteriorFps = fromUrl.fps > 0 ? clamp(Math.round(fromUrl.fps), 4, 60) : 60;
    }
    if (fromUrl?.cadence) {
      if (fromUrl.cadence.cabinFps !== undefined) cabinFps = fromUrl.cadence.cabinFps;
      if (fromUrl.cadence.exteriorFps !== undefined) exteriorFps = fromUrl.cadence.exteriorFps;
    }
    this.engine.targetFps = cabinFps;
    this._exteriorFps = exteriorFps;

    this.atmosphere = new Atmosphere(this.scene, this.engine.renderer, startPose.heading);
    if (saved?.mood) this.atmosphere.setMood(saved.mood, true);
    if (saved?.atmosphere) {
      for (const [key, value] of Object.entries(saved.atmosphere) as [keyof LabSettings, number | undefined][]) {
        if (value !== undefined) this.atmosphere.set(key, value);
      }
    }
    if (fromUrl?.mood) this.atmosphere.setMood(fromUrl.mood, true);
    if (fromUrl?.atmosphere) {
      for (const [key, value] of Object.entries(fromUrl.atmosphere) as [keyof LabSettings, number | undefined][]) {
        if (value !== undefined) this.atmosphere.set(key, value);
      }
    }

    const mergedMix =
      saved?.mix || fromUrl?.mix ? { ...saved?.mix, ...fromUrl?.mix } : undefined;
    if (mergedMix) {
      if (mergedMix.master !== undefined) this.sound.settings.master = mergedMix.master;
      if (mergedMix.ambience !== undefined) this.sound.settings.ambience = mergedMix.ambience;
      if (mergedMix.musicOn !== undefined) this.sound.settings.musicOn = mergedMix.musicOn;
      if (mergedMix.ambienceOn !== undefined) this.sound.settings.ambienceOn = mergedMix.ambienceOn;
      this.sound.applySettings();
    }

    this.physics = new JeepPhysics(this.atmosphere.config, initialRoute, startS);
    this.interior = new JeepInterior(this.atmosphere.film, this.atmosphere.rainGlass);
    this.interior.setRouteSign(initialRoute.code, initialRoute.name);
    this.passengers = new Passengers(this.interior.straps, assets, this.seed);
    this.passengers.onTap = () => this.sound.tapCard();
    const initialCrowd = fromUrl?.street?.crowd ?? saved?.street?.crowd;
    if (initialCrowd !== undefined) this.passengers.setCrowd(initialCrowd);
    this.city = new CityStreamer(initialRoute, routeEngine.coast);
    this.street = new StreetLife(initialRoute, this.city, routeEngine.coast);
    const initialTraffic = fromUrl?.street?.traffic ?? saved?.street?.traffic;
    if (initialTraffic !== undefined) this.street.setTraffic(initialTraffic);
    this.street.populate(this.physics.s);
    this.streetView = { frustum: new THREE.Frustum(), sunDir: this.atmosphere.sunDir };
    this.view = new SeatedCamera(this.engine.renderer.domElement);
    this.scene.add(this.interior.group, this.passengers.group, this.city.group);
    this.post = new PostFX(this.engine.renderer, this.scene, this.view.camera, assets.clothUniforms, {
      exterior: [this.atmosphere.skyMesh, this.city.group],
      cabin: [this.interior.group, this.passengers.group, this.atmosphere.dustPoints],
      shadowLights: [this.atmosphere.sunLight],
    });
    const initialAnalog = fromUrl?.analog ?? saved?.analog;
    if (initialAnalog !== undefined) this.post.analogFinish = initialAnalog;
    const restoredPaint: Partial<PainterlySettings> = {
      ...PAINT_DEFAULTS,
      ...saved?.painterly,
      ...fromUrl?.painterly,
    };
    this.post.setPainterly(restoredPaint);
    this.engine.renderer.info.autoReset = false;

    this.hud = new Hud(
      hudRoot,
      this.atmosphere,
      this.sound,
      {
        setMood: (mood) => {
          this.atmosphere.setMood(mood);
          this.exteriorDirty = true;
        },
        togglePause: () => this.togglePause(),
        recenter: () => {
          this.view.recenter();
          this.exteriorDirty = true;
        },
        analog: () => this.post.analogFinish,
        setAnalog: (enabled) => {
          this.post.analogFinish = enabled;
        },
        saveLab: () => this.persistLab(),
        clearLab: () => clearLabSettings(),
        shareUrl: () => this.shareUrl(),
        captureScreenshot: () => this.captureScreenshotBlob(),
        selectRoute: (code, fraction) => this.setRoute(code, fraction),
        jumpTo: (s) => this.physics.jumpTo(s),
        readPerf: () => this.perf,
        targetFps: () => this.targetFps,
        setTargetFps: (fps) => this.setTargetFps(fps),
        setCabinFps: (fps) => this.setCabinFps(fps),
        exteriorFps: () => this.exteriorFps,
        setExteriorFps: (fps) => this.setExteriorFps(fps),
        resetCadence: () => {
          this.engine.targetFps = DEFAULT_FPS;
          this._exteriorFps = DEFAULT_FPS;
          this.exteriorAccum = 0;
          this.exteriorDirty = true;
          this.hud.syncFps();
        },
        invalidateExterior: () => {
          this.exteriorDirty = true;
        },
        painterly: this.painterly,
        setPainterly: (values) => this.setPainterly(values),
        traffic: () => this.traffic,
        setTraffic: (v) => this.setTraffic(v),
        crowd: () => this.crowd,
        setCrowd: (v) => this.setCrowd(v),
      },
      routeEngine.coast,
      routeEngine.routes,
      initialRoute,
    );

    routeEngine.setBuildingsListener(() => {
      this.city.invalidate();
    });

    this.physics.on('warp', () => {
      this.passengers.onWarp();
      this.city.invalidate();
      this.street.populate(this.physics.s);
      this.lastPollDistance = -999;
      this.exteriorDirty = true;
    });

    this.physics.on('bump', (strength) => {
      this.interior.jolt(strength);
      this.passengers.jolt(strength);
      this.view.jolt(strength);
      this.sound.bump(strength);
    });
    this.physics.on('doorOpen', () => {
      this.passengers.onDoorOpen(this.isNearRushHub());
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

  private paused = false;
  private rideElapsed = 0;

  togglePause(): void {
    this.paused = !this.paused;
    this.sound.setPaused(this.paused);
    this.hud.setPaused(this.paused);
    this.exteriorAccum = 0;
    this.exteriorDirty = true;
    if (!this.paused) this.hud.setRideStatus(this.physics.speedKmh, this.physics.state === 'STOPPED_DOOR_OPEN');
  }

  /** Active Cebu jeepney loop. */
  get route(): ActiveRoute {
    return this.routeEngine.current;
  }

  /** All 53 available Cebu jeepney routes. */
  get routes(): readonly CebuRouteEntry[] {
    return this.routeEngine.routes;
  }

  /** Switches immediately to any of the 53 Cebu routes with zero GPU memory leaks. */
  setRoute(code: string, startFraction?: number): void {
    const { route, startS } = this.routeEngine.selectRoute(code, startFraction);
    this.city.setRoute(route);
    this.street.setRoute(route, startS);
    this.physics.setRoute(route, startS);
    this.interior.setRouteSign(route.code, route.name);
    this.hud.setRoute(route);
    this.hud.toast(`${route.code} · ${route.name}`);
    this.lastPollDistance = -999;
    this.exteriorDirty = true;
  }

  /** Switches the lighting/weather mood and syncs the HUD mood bar. */
  setMood(mood: MoodId): void {
    this.atmosphere.setMood(mood);
    this.exteriorDirty = true;
    this.hud.syncMood();
  }

  /** Opens or closes the interactive 53-route Cebu map overlay. */
  toggleMap(force?: boolean): boolean {
    return this.hud.toggleMap(force);
  }

  get traffic(): number {
    return this.street.traffic;
  }

  setTraffic(value: number): void {
    this.street.setTraffic(value);
    this.hud.syncTrafficCrowd();
  }

  get crowd(): number {
    return this.passengers.crowd;
  }

  /** The Mango Jeep konduktor ("plete" fare collector). */
  get konduktor(): Conductor {
    return this.passengers.konduktor;
  }

  setCrowd(value: number): void {
    this.passengers.setCrowd(value);
    this.hud.syncTrafficCrowd();
  }

  /** Render cap in frames per second (0 = uncapped). The simulation does not depend on it. */
  get targetFps(): number {
    return this.engine.targetFps;
  }

  setTargetFps(fps: number): void {
    const wasSplit = this.splitFpsActive;
    this.engine.targetFps = fps;
    // Keep exterior synced when switching unified presets (24/30/60) unless user already split cadences.
    if (!wasSplit) {
      this._exteriorFps = fps > 0 ? clamp(Math.round(fps), 4, 60) : 60;
    }
    this.exteriorAccum = 0;
    this.exteriorDirty = true;
    this.hud.syncFps();
  }

  /** Independent Cabin FPS control (6–60 fps); leaves Exterior FPS untouched. */
  setCabinFps(fps: number): void {
    this.engine.targetFps = clamp(Math.round(fps), 6, 60);
    this.exteriorAccum = 0;
    this.exteriorDirty = true;
    this.hud.syncFps();
  }

  /** Exterior world render cadence (4–60 fps). Lower than Cabin FPS enables 2-layer split rendering. */
  get exteriorFps(): number {
    return this._exteriorFps;
  }

  setExteriorFps(fps: number): void {
    this._exteriorFps = clamp(Math.round(fps), 4, 60);
    this.exteriorAccum = 0;
    this.exteriorDirty = true;
    this.hud.syncFps();
  }

  /** True when the exterior layer renders on a lower stepped clock than the cabin. */
  get splitFpsActive(): boolean {
    const cabin = this.engine.targetFps > 0 ? this.engine.targetFps : 60;
    return this._exteriorFps < cabin;
  }

  /** Monotonic counters for cabin vs exterior rendered frames (useful for cadence verification). */
  get cabinRenderCount(): number {
    return this.post.cabinRenderCount;
  }

  get exteriorRenderCount(): number {
    return this.post.exteriorRenderCount;
  }

  /** Snapshots the current Atmosphere Lab settings for localStorage or URL sharing. */
  captureLabSettings(): StoredLabSettings {
    const t = this.atmosphere.target;
    return {
      painterly: { ...this.painterly },
      cadence: {
        cabinFps: this.engine.targetFps > 0 ? this.engine.targetFps : 60,
        exteriorFps: this._exteriorFps,
      },
      mood: this.atmosphere.mood,
      atmosphere: {
        sunElevation: t.sunElevation,
        sunAzimuth: t.sunAzimuth,
        scatter: t.scatter,
        bloom: t.bloom,
        astigmatism: t.astigmatism,
        haze: t.haze,
        grain: t.grain,
        cruiseSpeed: t.cruiseSpeed,
        suspensionSway: t.suspensionSway,
      },
      street: {
        traffic: this.traffic,
        crowd: this.crowd,
      },
      mix: { ...this.sound.settings },
      analog: this.post.analogFinish,
    };
  }

  /** Persists current Atmosphere Lab settings to localStorage. */
  persistLab(): void {
    saveLabSettings(this.captureLabSettings());
  }

  /** Builds a shareable URL capturing all active Atmosphere Lab settings. */
  shareUrl(): string {
    const existingSeed = new URLSearchParams(window.location.search).get('seed');
    return buildLabShareUrl(this.captureLabSettings(), {
      route: this.route.code,
      seed: existingSeed && existingSeed.trim() ? existingSeed.trim() : null,
    });
  }

  /** Captures a clean, full-resolution PNG of the WebGL canvas with no HUD overlay. */
  captureScreenshotBlob(): Promise<Blob> {
    // Force a synchronous composite pass right before snapshotting (preserveDrawingBuffer is false).
    this.post.render();
    const canvas = this.engine.renderer.domElement;
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode screenshot PNG'));
      }, 'image/png');
    });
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
    // Looking around stays responsive even when the ride clock is stopped.
    this.view.stepLook(dt);
    if (this.paused) return;
    this.simTime += dt;
    this.physics.holdDoor = this.passengers.doorwayBusy;
    this.physics.step(dt, this.street.speedLimit(this.physics), this.street.canAdvance);
    this.street.step(dt, this.physics);
    this.interior.step(dt, this.physics);
    this.passengers.step(dt, this.physics);
    this.view.stepBody(dt, this.physics);
  }

  update(dt: number): void {
    const rideDt = this.paused ? 0 : dt;
    this.rideElapsed += rideDt;
    const { physics, atmosphere } = this;
    const look = atmosphere.config;
    atmosphere.orientSun(physics.pose.heading);
    this.city.update(this.simTime, physics, look, atmosphere.sunDir);

    // Poll background OSM corridor buildings ahead on non-prebaked routes.
    if (physics.distance - this.lastPollDistance > 160) {
      this.lastPollDistance = physics.distance;
      this.route.pose(physics.s + 140, this.pollPose);
      this.routeEngine.pollCorridorAhead(this.pollPose.x, this.pollPose.z);
    }

    this.view.update(dt, physics, rideDt);
    const camera = this.view.camera;
    camera.updateMatrixWorld();
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.streetView.frustum.setFromProjectionMatrix(this.viewProjection);
    this.street.update(rideDt, physics, look, this.streetView);
    this.inertia.set(physics.inertiaX, physics.inertiaZ);
    atmosphere.update(rideDt, this.rideElapsed, this.city.sunOcclusion(atmosphere.sunDir), physics.speed, this.inertia, dt);
    this.interior.update(physics, {
      ledColor: look.ledColor,
      ledIntensity: look.ledIntensity,
      rain: look.rain,
      windshieldGlow: windshield.copy(look.skyHorizon).multiplyScalar(0.32),
    });
    if (!this.paused) {
      this.refreshCabinContext(look.ledIntensity);
      this.passengers.update(rideDt, physics, this.cabinContext);
    }
    let splitSpec: { active: boolean; exteriorTick: boolean } | undefined;
    if (this.splitFpsActive) {
      this.exteriorAccum += dt;
      const interval = 1 / this._exteriorFps;
      const due = this.exteriorDirty || this.exteriorAccum >= interval - 0.002;
      if (due) {
        this.exteriorDirty = false;
        if (this.exteriorAccum >= interval - 0.002) {
          this.exteriorAccum -= interval;
          if (this.exteriorAccum >= interval) this.exteriorAccum = 0;
        }
      }
      splitSpec = { active: true, exteriorTick: due };
    } else {
      this.exteriorAccum = 0;
      this.exteriorDirty = false;
    }
    this.post.update(this.rideElapsed, atmosphere, physics.speed, splitSpec);
    if (!this.paused) this.sound.update(rideDt, physics.speed, physics.accelLong, look.rain,
      this.passengers.count, this.passengers.chatting, this.cabinContext.nearStop);
    this.hud.setRoutePosition(physics.s, physics.pose);
    this.hud.setRideStatus(physics.speedKmh, physics.state === 'STOPPED_DOOR_OPEN');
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
    this.exteriorDirty = true;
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
   * Draws one frame with everything that can ever appear (hidden meshes, every rider outfit),
   * so GPU memory is flat from then on.
   */
  private prewarm(): void {
    const wardrobe = this.assets.warmup();
    this.scene.add(wardrobe);
    this.passengers.stage(true);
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
    this.scene.remove(wardrobe);
    this.passengers.stage(false);
  }

  private refreshCabinContext(ledIntensity: number): void {
    const route = this.route;
    const len = route.length;
    const s = this.physics.s;
    let nearStop =
      this.physics.state === 'SLOWING_FOR_STOP' || this.physics.state === 'STOPPED_DOOR_OPEN';
    if (!nearStop && len > 0) {
      for (let i = 0; i < route.stops.length; i++) {
        const stopS = route.stops[i]!.s;
        let ds = Math.abs(stopS - s);
        if (ds > len * 0.5) ds = len - ds;
        if (ds < 55) {
          nearStop = true;
          break;
        }
      }
    }
    const frac = len > 0 ? s / len : 0;
    const coastal = route.coastal && (frac < 0.35 || this.physics.pose.y > 0.6);
    this.cabinContext.darkness = clamp((ledIntensity - 0.14) / 0.68, 0, 1);
    this.cabinContext.nearStop = nearStop;
    this.cabinContext.coastal = coastal;
    this.cabinContext.interestSide = nearStop || coastal ? 1 : this.physics.curve < -0.25 ? -1 : 1;
  }

  private isNearRushHub(): boolean {
    const route = this.route;
    const len = route.length;
    const s = this.physics.s;
    if (len <= 0 || route.stops.length === 0) return false;
    let nearest = route.stops[0]!;
    let best = Infinity;
    for (let i = 0; i < route.stops.length; i++) {
      const stop = route.stops[i]!;
      let ds = Math.abs(stop.s - s);
      if (ds > len * 0.5) ds = len - ds;
      if (ds < best) {
        best = ds;
        nearest = stop;
      }
    }
    return best < 220 && RUSH_HUB_PATTERN.test(nearest.name);
  }
}

const RUSH_HUB_PATTERN = /IT\s*Park|JY\s*Square|Capitol|Tabunok|SM\s*Seaside|Parkmall|Ayala|Colon|Urgello|Carbon|Fuente|Mandaue/i;

function seedFromUrl(): number {
  const param = Number.parseInt(new URLSearchParams(location.search).get('seed') ?? '', 10);
  return Number.isNaN(param) ? Math.floor(Math.random() * 1e9) : param;
}

const windshield = new THREE.Color();

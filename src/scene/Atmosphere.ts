import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { clamp, damp, randRange } from '../engine/Spring';
import { createDustMaterial } from '../shaders/dust';
import { createSkyMaterial } from '../shaders/sky';
import type { FilmUniforms, RainUniforms } from '../shaders/windows';
import { rimUniforms } from './materials';

export type MoodId = 'golden' | 'rainy' | 'night';

/** Everything the Atmosphere Lab drawer can move. */
export interface LabSettings {
  /** degrees above the horizon */
  sunElevation: number;
  /** true compass bearing of the sun, degrees (0 north, 90 east) */
  sunAzimuth: number;
  scatter: number;
  bloom: number;
  /** Streaking of bright lights: the viewer's eyes, not the weather. */
  astigmatism: number;
  haze: number;
  grain: number;
  /** km/h */
  cruiseSpeed: number;
  suspensionSway: number;
}

/** Colour and intensity script of a mood. */
export interface MoodLook {
  sunColor: THREE.Color;
  sunIntensity: number;
  sunDisk: number;
  skyTop: THREE.Color;
  skyHorizon: THREE.Color;
  fogColor: THREE.Color;
  hemiSky: THREE.Color;
  hemiGround: THREE.Color;
  hemiIntensity: number;
  fillColor: THREE.Color;
  fillIntensity: number;
  rimColor: THREE.Color;
  rimStrength: number;
  ledColor: THREE.Color;
  ledIntensity: number;
  windowGlow: number;
  streetlight: number;
  rain: number;
  dust: number;
  envIntensity: number;
  exposure: number;
  bloomThreshold: number;
  vignetteColor: THREE.Color;
}

export type AtmosphereConfig = LabSettings & MoodLook;

type MoodPreset = MoodLook & Pick<LabSettings, 'sunElevation' | 'sunAzimuth' | 'scatter' | 'bloom' | 'haze'>;

const c = (hex: string) => new THREE.Color(hex);

/*
 * Preset `sunAzimuth` values are bearings relative to the jeep's heading as it
 * leaves IT Park (90 = straight through the kerb windows). `Atmosphere` turns
 * them into compass bearings once, so the sun then stays put while the jeep turns.
 */

export const MOODS: Record<MoodId, MoodPreset> = {
  golden: {
    sunElevation: 15, sunAzimuth: 38, scatter: 0.52, bloom: 0.76, haze: 0.92,
    sunColor: c('#ffa246'), sunIntensity: 5.0, sunDisk: 1,
    skyTop: c('#446ca8'), skyHorizon: c('#ffab5e'), fogColor: c('#e29963'),
    hemiSky: c('#ffd2a2'), hemiGround: c('#6e4230'), hemiIntensity: 0.78,
    fillColor: c('#ffbe90'), fillIntensity: 0.26,
    rimColor: c('#ffb058'), rimStrength: 2.2,
    ledColor: c('#ffd7a3'), ledIntensity: 0.14,
    windowGlow: 0.04, streetlight: 0, rain: 0, dust: 0.85, envIntensity: 0.16,
    exposure: 0.95, bloomThreshold: 0.9, vignetteColor: c('#2c1204'),
  },
  rainy: {
    sunElevation: 9, sunAzimuth: 62, scatter: 0.55, bloom: 1.05, haze: 1.45,
    sunColor: c('#c9a8b4'), sunIntensity: 1.1, sunDisk: 0.1,
    skyTop: c('#27375a'), skyHorizon: c('#a8878c'), fogColor: c('#62647e'),
    hemiSky: c('#93a7d4'), hemiGround: c('#4c3a3a'), hemiIntensity: 1.05,
    fillColor: c('#a9b6e0'), fillIntensity: 0.45,
    rimColor: c('#a8baf0'), rimStrength: 0.8,
    ledColor: c('#ffd2a0'), ledIntensity: 0.7,
    windowGlow: 0.9, streetlight: 0.45, rain: 1, dust: 0.15, envIntensity: 0.3,
    exposure: 1.05, bloomThreshold: 0.72, vignetteColor: c('#0a0e22'),
  },
  night: {
    sunElevation: 30, sunAzimuth: 105, scatter: 0.18, bloom: 0.75, haze: 0.9,
    sunColor: c('#6d83b8'), sunIntensity: 0.28, sunDisk: 0,
    skyTop: c('#050914'), skyHorizon: c('#2b1f30'), fogColor: c('#15121f'),
    hemiSky: c('#48558a'), hemiGround: c('#2a1a12'), hemiIntensity: 0.3,
    fillColor: c('#ffb877'), fillIntensity: 0.07,
    rimColor: c('#ff9d52'), rimStrength: 0.5,
    ledColor: c('#ffbd78'), ledIntensity: 0.82,
    windowGlow: 0.75, streetlight: 1, rain: 0, dust: 0.12, envIntensity: 0.1,
    exposure: 1.04, bloomThreshold: 0.76, vignetteColor: c('#05040a'),
  },
};

export const DEFAULT_PREFERENCES = { astigmatism: 1.85, grain: 0.43, cruiseSpeed: 46, suspensionSway: 1.9 };

function clonePreset<T extends object>(preset: T): T {
  const copy = { ...preset } as Record<string, unknown>;
  for (const [key, value] of Object.entries(copy)) {
    if (value instanceof THREE.Color) copy[key] = value.clone();
  }
  return copy as T;
}

/**
 * Sun, sky, haze and ambient life. `config` is the live state the whole scene
 * reads; it eases toward `target`, which mood pills and lab sliders write.
 */
export class Atmosphere {
  mood: MoodId = 'night';
  readonly config: AtmosphereConfig = { ...clonePreset(MOODS.night), ...DEFAULT_PREFERENCES };
  readonly target: AtmosphereConfig = { ...clonePreset(MOODS.night), ...DEFAULT_PREFERENCES };

  /** Sun direction in cabin space, refreshed from the jeep's heading each frame. */
  readonly sunDir = new THREE.Vector3();
  private heading: number;
  /** Smoothed 0..1: how much of the sun the passing city currently lets through. */
  sunVisibility = 1;

  readonly film: FilmUniforms = {
    uSunDir: { value: this.sunDir },
    uSunColor: { value: new THREE.Color() },
    uSunStrength: { value: 1 },
    uSkyColor: { value: new THREE.Color() },
  };

  readonly rainGlass: RainUniforms = {
    uTime: { value: 0 },
    uRain: { value: 0 },
    uLight: { value: new THREE.Color() },
    uSpeed: { value: 0 },
  };

  private readonly sun = new THREE.DirectionalLight();
  private readonly hemi = new THREE.HemisphereLight();
  private readonly fill = new THREE.DirectionalLight();
  private readonly fog = new THREE.Fog(0x000000, 8, 90);
  private readonly sky: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  private readonly dust: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly environment: THREE.WebGLRenderTarget;

  constructor(
    private readonly scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    /** Compass heading (radians) the jeep sets out on. */
    private readonly openingHeading: number,
  ) {
    this.heading = openingHeading;
    this.config.sunAzimuth = this.target.sunAzimuth = this.bearing(MOODS.night.sunAzimuth);
    const pmrem = new THREE.PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    this.environment = pmrem.fromScene(room, 0.04);
    pmrem.dispose();
    room.dispose();
    scene.environment = this.environment.texture;
    scene.fog = this.fog;

    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const shadowCamera = this.sun.shadow.camera;
    shadowCamera.left = -5;
    shadowCamera.right = 5;
    shadowCamera.top = 4;
    shadowCamera.bottom = -4;
    shadowCamera.near = 1;
    shadowCamera.far = 80;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.018;
    this.sun.shadow.radius = 3;
    this.sun.target.position.set(0, 1, 0);

    // Soft bounce off the near wall, so faces opposite read as shapes, not holes.
    this.fill.position.set(-3, 1.6, 0.8);

    this.sky = new THREE.Mesh(new THREE.SphereGeometry(1600, 32, 20), createSkyMaterial());
    this.sky.renderOrder = -1;
    this.sky.frustumCulled = false;

    this.dust = createDust();
    // Neither belongs in the semantic G-buffer: behind them is class 0 at full depth.
    this.sky.userData.semanticClass = this.dust.userData.semanticClass = 'skip';

    scene.add(this.sun, this.sun.target, this.hemi, this.fill, this.sky, this.dust);
    this.apply(0, 0);
  }

  get sunLight(): THREE.DirectionalLight {
    return this.sun;
  }

  get skyMesh(): THREE.Mesh {
    return this.sky;
  }

  get dustPoints(): THREE.Points {
    return this.dust;
  }

  setMood(mood: MoodId, immediate = false): void {
    this.mood = mood;
    const preset = clonePreset(MOODS[mood]);
    preset.sunAzimuth = this.bearing(preset.sunAzimuth);
    Object.assign(this.target, preset);
    if (immediate) {
      Object.assign(this.config, clonePreset(preset));
      this.apply(0, 0);
    }
  }

  private bearing(relative: number): number {
    return Math.round(THREE.MathUtils.euclideanModulo(THREE.MathUtils.radToDeg(this.openingHeading) + relative, 360));
  }

  /** Lab sliders take effect immediately. */
  set(key: keyof LabSettings, value: number): void {
    this.target[key] = value;
    this.config[key] = value;
  }

  reset(): void {
    this.setMood(this.mood);
    for (const [key, value] of Object.entries(DEFAULT_PREFERENCES)) {
      this.set(key as keyof LabSettings, value);
    }
  }

  setPixelRatio(pixelRatio: number): void {
    this.dust.material.uniforms.uPixelRatio!.value = pixelRatio;
  }

  /** World-space (compass) sun turned into the cabin of a jeep heading `heading`. */
  orientSun(heading: number): void {
    this.heading = heading;
    const elevation = THREE.MathUtils.degToRad(this.config.sunElevation);
    const relative = THREE.MathUtils.degToRad(this.config.sunAzimuth) - heading;
    // Cabin: +X is a bearing of +90° from the nose, -Z is dead ahead.
    this.sunDir.set(Math.cos(elevation) * Math.sin(relative), Math.sin(elevation), -Math.cos(elevation) * Math.cos(relative));
  }

  update(dt: number, elapsed: number, occlusion: number, speed: number, inertia: THREE.Vector2, settingsDt = dt): void {
    // Mood and Lab changes remain live while the weather animation clock is frozen.
    const blend = 1 - Math.exp(-settingsDt * 1.9);
    const live = this.config as unknown as Record<string, number | THREE.Color>;
    const goal = this.target as unknown as Record<string, number | THREE.Color>;
    for (const key in goal) {
      const to = goal[key]!;
      const from = live[key]!;
      if (key === 'sunAzimuth') {
        // Take the short way round the compass.
        const turn = THREE.MathUtils.euclideanModulo((to as number) - (from as number) + 180, 360) - 180;
        live[key] = THREE.MathUtils.euclideanModulo((from as number) + turn * blend, 360);
      } else if (to instanceof THREE.Color) (from as THREE.Color).lerp(to, blend);
      else live[key] = (from as number) + (to - (from as number)) * blend;
    }

    this.sunVisibility = damp(this.sunVisibility, 1 - occlusion, 9, settingsDt);
    this.apply(elapsed, speed);

    const drift = this.dust.material.uniforms.uDrift!.value as THREE.Vector2;
    drift.x += inertia.x * dt * 0.012;
    drift.y += inertia.y * dt * 0.025;
  }

  private apply(elapsed: number, speed: number): void {
    const k = this.config;
    const vis = this.sunVisibility;
    this.orientSun(this.heading);
    rimUniforms.uRimDir.value.set(this.sunDir.x, 0, this.sunDir.z).normalize();

    this.sun.position.copy(this.sunDir).multiplyScalar(40).add(this.sun.target.position);
    this.sun.color.copy(k.sunColor);
    this.sun.intensity = k.sunIntensity;

    // Passing shade dims the bounce light too, which is what sells the sweep.
    this.hemi.color.copy(k.hemiSky);
    this.hemi.groundColor.copy(k.hemiGround);
    this.hemi.intensity = k.hemiIntensity * (0.72 + 0.28 * vis);
    this.fill.color.copy(k.fillColor);
    this.fill.intensity = k.fillIntensity * (0.55 + 0.45 * vis);
    this.scene.environmentIntensity = k.envIntensity;

    rimUniforms.uRimColor.value.copy(k.rimColor);
    rimUniforms.uRimStrength.value = k.rimStrength * (0.3 + 0.7 * vis);

    this.fog.color.copy(k.fogColor);
    const haze = clamp(k.haze, 0.05, 3);
    this.fog.near = 8 / (0.4 + haze * 0.6);
    this.fog.far = 135 / (0.25 + haze * 0.75);

    const sky = this.sky.material.uniforms;
    (sky.uTop!.value as THREE.Color).copy(k.skyTop);
    (sky.uHorizon!.value as THREE.Color).copy(k.skyHorizon);
    (sky.uSunColor!.value as THREE.Color).copy(k.sunColor);
    (sky.uSunDir!.value as THREE.Vector3).copy(this.sunDir);
    sky.uSunDisk!.value = k.sunDisk * (0.25 + 0.75 * vis);
    sky.uHeading!.value = this.heading;
    sky.uNightGlow!.value = k.streetlight;

    this.film.uSunColor.value.copy(k.sunColor);
    this.film.uSunStrength.value = Math.min(1.6, k.sunIntensity * 0.2) * (0.25 + 0.75 * vis);
    this.film.uSkyColor.value.copy(k.skyHorizon);

    this.rainGlass.uTime.value = elapsed;
    this.rainGlass.uRain.value = k.rain;
    this.rainGlass.uSpeed.value = speed;
    this.rainGlass.uLight.value.copy(k.skyHorizon).lerp(k.hemiSky, 0.5);

    const dust = this.dust.material.uniforms;
    dust.uTime!.value = elapsed;
    (dust.uSunSide!.value as THREE.Vector2).copy(rimSide.set(this.sunDir.x, this.sunDir.z)).normalize();
    (dust.uColor!.value as THREE.Color).copy(k.sunColor).lerp(WHITE, 0.45);
    dust.uIntensity!.value = k.dust * (0.2 + 0.8 * vis) * (0.5 + 0.5 * k.scatter);
  }

  dispose(): void {
    this.environment.dispose();
    this.sun.shadow.dispose();
    this.sky.geometry.dispose();
    this.sky.material.dispose();
    this.dust.geometry.dispose();
    this.dust.material.dispose();
    this.scene.environment = null;
    this.scene.remove(this.sun, this.sun.target, this.hemi, this.fill, this.sky, this.dust);
  }
}

const WHITE = new THREE.Color('#ffffff');
const rimSide = new THREE.Vector2();

function createDust(): THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial> {
  const count = 750;
  const min = new THREE.Vector3(-0.7, 0.3, -2.3);
  const size = new THREE.Vector3(1.7, 1.7, 4.8);
  const positions = new Float32Array(count * 3);
  const seeds = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    positions.set(
      [min.x + Math.random() * size.x, min.y + Math.random() * size.y, min.z + Math.random() * size.z],
      i * 3,
    );
    seeds[i] = randRange(0, 1);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  const material = createDustMaterial();
  (material.uniforms.uBoxMin!.value as THREE.Vector3).copy(min);
  (material.uniforms.uBoxSize!.value as THREE.Vector3).copy(size);
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  points.renderOrder = 5;
  return points;
}

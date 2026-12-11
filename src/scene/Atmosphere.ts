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
  /** degrees from abeam, positive toward the front */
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

export const MOODS: Record<MoodId, MoodPreset> = {
  golden: {
    sunElevation: 12.5, sunAzimuth: 19, scatter: 1, bloom: 1.05, haze: 1,
    sunColor: c('#ffa544'), sunIntensity: 6.5, sunDisk: 1,
    skyTop: c('#8aa3c8'), skyHorizon: c('#ffbd7a'), fogColor: c('#eead72'),
    hemiSky: c('#ffd4a6'), hemiGround: c('#6e4230'), hemiIntensity: 0.74,
    fillColor: c('#ffbe90'), fillIntensity: 0.24,
    rimColor: c('#ffb058'), rimStrength: 2.6,
    ledColor: c('#ffd7a3'), ledIntensity: 0.14,
    windowGlow: 0.04, streetlight: 0, rain: 0, dust: 1, envIntensity: 0.15,
    exposure: 1, bloomThreshold: 0.8, vignetteColor: c('#2c1204'),
  },
  rainy: {
    sunElevation: 9, sunAzimuth: 28, scatter: 0.55, bloom: 1.05, haze: 1.45,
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
    sunElevation: 30, sunAzimuth: -15, scatter: 0.18, bloom: 0.75, haze: 0.9,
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

export const DEFAULT_PREFERENCES = { astigmatism: 0.3, grain: 0.45, cruiseSpeed: 28, suspensionSway: 1 };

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
  mood: MoodId = 'golden';
  readonly config: AtmosphereConfig = { ...clonePreset(MOODS.golden), ...DEFAULT_PREFERENCES };
  readonly target: AtmosphereConfig = { ...clonePreset(MOODS.golden), ...DEFAULT_PREFERENCES };

  readonly sunDir = new THREE.Vector3();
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
  ) {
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

    this.sky = new THREE.Mesh(new THREE.SphereGeometry(250, 32, 20), createSkyMaterial());
    this.sky.renderOrder = -1;
    this.sky.frustumCulled = false;

    this.dust = createDust();

    scene.add(this.sun, this.sun.target, this.hemi, this.fill, this.sky, this.dust);
    this.apply(0, 0);
  }

  setMood(mood: MoodId): void {
    this.mood = mood;
    Object.assign(this.target, clonePreset(MOODS[mood]));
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

  update(dt: number, elapsed: number, occlusion: number, speed: number, inertia: THREE.Vector2): void {
    const blend = 1 - Math.exp(-dt * 1.9);
    const live = this.config as unknown as Record<string, number | THREE.Color>;
    const goal = this.target as unknown as Record<string, number | THREE.Color>;
    for (const key in goal) {
      const to = goal[key]!;
      const from = live[key]!;
      if (to instanceof THREE.Color) (from as THREE.Color).lerp(to, blend);
      else live[key] = (from as number) + (to - (from as number)) * blend;
    }

    this.sunVisibility = damp(this.sunVisibility, 1 - occlusion, 9, dt);
    this.apply(elapsed, speed);

    const drift = this.dust.material.uniforms.uDrift!.value as THREE.Vector2;
    drift.x += inertia.x * dt * 0.012;
    drift.y += inertia.y * dt * 0.025;
  }

  private apply(elapsed: number, speed: number): void {
    const k = this.config;
    const vis = this.sunVisibility;
    const elevation = THREE.MathUtils.degToRad(k.sunElevation);
    const azimuth = THREE.MathUtils.degToRad(k.sunAzimuth);
    this.sunDir.set(
      Math.cos(elevation) * Math.cos(azimuth),
      Math.sin(elevation),
      -Math.cos(elevation) * Math.sin(azimuth),
    );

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
    this.fog.near = 6 / (0.4 + haze * 0.6);
    this.fog.far = 68 / (0.25 + haze * 0.75);

    const sky = this.sky.material.uniforms;
    (sky.uTop!.value as THREE.Color).copy(k.skyTop);
    (sky.uHorizon!.value as THREE.Color).copy(k.skyHorizon);
    (sky.uSunColor!.value as THREE.Color).copy(k.sunColor);
    (sky.uSunDir!.value as THREE.Vector3).copy(this.sunDir);
    sky.uSunDisk!.value = k.sunDisk * (0.25 + 0.75 * vis);

    this.film.uSunColor.value.copy(k.sunColor);
    this.film.uSunStrength.value = Math.min(1.6, k.sunIntensity * 0.2) * (0.25 + 0.75 * vis);
    this.film.uSkyColor.value.copy(k.skyHorizon);

    this.rainGlass.uTime.value = elapsed;
    this.rainGlass.uRain.value = k.rain;
    this.rainGlass.uSpeed.value = speed;
    this.rainGlass.uLight.value.copy(k.skyHorizon).lerp(k.hemiSky, 0.5);

    const dust = this.dust.material.uniforms;
    dust.uTime!.value = elapsed;
    (dust.uColor!.value as THREE.Color).copy(k.sunColor).lerp(WHITE, 0.45);
    dust.uIntensity!.value = k.dust * (0.2 + 0.8 * vis) * (0.5 + 0.5 * k.scatter);
  }

  dispose(): void {
    this.environment.dispose();
    this.sun.shadow.dispose();
  }
}

const WHITE = new THREE.Color('#ffffff');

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

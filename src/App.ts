import * as THREE from 'three';
import { SoundEngine } from './audio/SoundEngine';
import { SeatedCamera } from './camera/SeatedCamera';
import { Engine, type EngineClient } from './engine/Engine';
import { JeepPhysics } from './engine/JeepPhysics';
import { createRoutePose, type Route42E } from './route/Route42E';
import { Atmosphere } from './scene/Atmosphere';
import { CityStreamer } from './scene/CityStreamer';
import { JeepInterior } from './scene/JeepInterior';
import { Passengers } from './scene/Passengers';
import { PostFX } from './scene/PostFX';
import { StreetLife } from './scene/StreetLife';
import { Hud } from './ui/Hud';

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

  constructor(container: HTMLElement, hudRoot: HTMLElement, readonly route: Route42E) {
    this.engine = new Engine(container);
    // Mood sun bearings are set relative to the way the jeep faces leaving IT Park.
    this.atmosphere = new Atmosphere(this.scene, this.engine.renderer, route.pose(0, createRoutePose()).heading);
    // Physics reads cruise speed and sway straight from the live config.
    this.physics = new JeepPhysics(this.atmosphere.config, route);
    this.interior = new JeepInterior(this.atmosphere.film, this.atmosphere.rainGlass);
    this.passengers = new Passengers(this.interior.straps);
    this.city = new CityStreamer(route);
    this.street = new StreetLife(route, this.city);
    this.street.populate(this.physics.s);
    this.view = new SeatedCamera(this.engine.renderer.domElement);
    this.scene.add(this.interior.group, this.passengers.group, this.city.group);
    this.post = new PostFX(this.engine.renderer, this.scene, this.view.camera);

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

    this.engine.start(this);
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
    this.city.update(elapsed, physics, look);
    this.street.update(dt, physics, look);
    atmosphere.orientSun(physics.pose.heading);
    this.inertia.set(physics.inertiaX, physics.inertiaZ);
    atmosphere.update(dt, elapsed, this.city.sunOcclusion(atmosphere.sunDir), physics.speed, this.inertia);
    this.interior.update(physics, {
      ledColor: look.ledColor,
      ledIntensity: look.ledIntensity,
      rain: look.rain,
      windshieldGlow: windshield.copy(look.skyHorizon).multiplyScalar(0.32),
    });
    this.passengers.update(dt, physics);
    this.view.update(dt, physics);
    this.post.update(elapsed, atmosphere);
    this.sound.update(dt, physics.speed, physics.accelLong, look.rain);
    this.hud.setRoutePosition(physics.s, physics.pose);
    this.hud.setRideStatus(physics.lugarRequested, physics.speedKmh, physics.state === 'STOPPED_DOOR_OPEN');
  }

  render(): void {
    this.post.render();
  }

  resize(width: number, height: number, pixelRatio: number): void {
    this.view.resize(width, height);
    this.post.setSize(width, height, pixelRatio);
    this.atmosphere.setPixelRatio(pixelRatio);
  }

  dispose(): void {
    this.abort.abort();
    this.hud.dispose();
    this.view.dispose();
    this.sound.dispose();
    this.post.dispose();
    this.atmosphere.dispose();
    this.engine.dispose(this.scene);
  }
}

const windshield = new THREE.Color();

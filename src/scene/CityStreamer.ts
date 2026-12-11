import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { JeepPhysics } from '../engine/JeepPhysics';
import { clamp, pick, randRange } from '../engine/Spring';
import { CABIN } from './layout';
import { canvasTexture } from './materials';

const CHUNK = 24;
const CHUNKS = 10;
const BEHIND = 84;
const ROAD = CABIN.road;

interface Occluder {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  density: number;
}

interface Chunk {
  group: THREE.Group;
  occluders: Occluder[];
  /** Local z of the street lamps on the kerb (+X) and far (-X) sides. */
  lamps: [number, number];
}

interface Vehicle {
  group: THREE.Group;
  speed: number;
  wait: number;
}

export interface CityLook {
  windowGlow: number;
  streetlight: number;
  rain: number;
}

const facadeUniforms = { uWindowGlow: { value: 0 } };

/** Concrete facade with a window grid computed from the box's world size. */
function facadeMaterial(color: string): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({ color, roughness: 0.92 });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWindowGlow = facadeUniforms.uWindowGlow;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFacade; varying vec3 vFaceN; varying vec3 vSize;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vSize = vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));
        vFacade = (position + 0.5) * vSize;
        vFaceN = normal;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWindowGlow;
        varying vec3 vFacade; varying vec3 vFaceN; varying vec3 vSize;
        float facadeHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
        float windowMask; float windowLit; float windowSeed;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          float across = abs(vFaceN.x) > 0.5 ? vFacade.z : vFacade.x;
          vec2 g = vec2(across / 1.15, vFacade.y / 1.45);
          vec2 cell = floor(g);
          vec2 f = fract(g);
          float side = 1.0 - step(0.5, abs(vFaceN.y));
          windowMask = step(0.18, f.x) * step(f.x, 0.82) * step(0.3, f.y) * step(f.y, 0.78) * side;
          windowMask *= step(g.y + 0.25, vSize.y / 1.45);
          windowSeed = facadeHash(cell + vSize.xy * 13.7);
          windowLit = step(0.58, windowSeed);
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.38, windowMask);
          // Floor slab lines.
          diffuseColor.rgb *= 1.0 - 0.12 * step(0.93, f.y) * side;
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          vec3 warm = mix(vec3(1.0, 0.62, 0.28), vec3(0.75, 0.85, 1.0), step(0.9, windowSeed));
          totalEmissiveRadiance += warm * windowMask * windowLit * uWindowGlow * (0.5 + windowSeed);
        }`,
      );
  };
  material.customProgramCacheKey = () => 'sakay-facade';
  return material;
}

/** Endless Cebu street, recycled chunk by chunk along the direction of travel. */
export class CityStreamer {
  readonly group = new THREE.Group();

  private readonly world = new THREE.Group();
  private readonly chunks: Chunk[] = [];
  private readonly vehicles: Vehicle[] = [];

  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly canopy = new THREE.IcosahedronGeometry(1, 2);
  private readonly cylinder = new THREE.CylinderGeometry(1, 1, 1, 10);
  private readonly wire: THREE.TubeGeometry;

  private readonly facades = ['#d8c3a5', '#c9a48a', '#e3d6c1', '#a9b3ad', '#cf9f7c', '#9fa8b8', '#e0b89a'].map(facadeMaterial);
  private readonly concrete = new THREE.MeshStandardMaterial({ color: '#9b958c', roughness: 0.95 });
  private readonly metal = new THREE.MeshStandardMaterial({ color: '#4a4744', roughness: 0.7, metalness: 0.3 });
  private readonly leaves = ['#3f5a35', '#4d6a3a', '#35503a'].map(
    (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.95 }),
  );
  private readonly trunk = new THREE.MeshStandardMaterial({ color: '#5a4534', roughness: 1 });
  private readonly awnings = ['#b4503c', '#2f6f78', '#d09a35', '#5d7048', '#7b4f6a'].map(
    (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.8 }),
  );
  private readonly signs: THREE.MeshStandardMaterial[];
  private readonly lampGlass = new THREE.MeshStandardMaterial({ color: '#4a3d2c', emissive: '#ffb347' });
  private readonly headlight = new THREE.MeshStandardMaterial({ color: '#cfd4d8', emissive: '#fff1d0' });
  private readonly beamMaterial: THREE.MeshBasicMaterial;
  private readonly roadTexture: THREE.CanvasTexture;
  private readonly roadMaterial: THREE.MeshStandardMaterial;

  private readonly lampLights: [THREE.PointLight, THREE.PointLight];
  private readonly sweepLight = new THREE.PointLight('#ffeccc', 0, 11, 1.4);
  private readonly rainStreaks: THREE.LineSegments;
  private readonly rainUniforms = { uTime: { value: 0 }, uAmount: { value: 0 }, uDrift: { value: 0 } };

  constructor() {
    this.group.add(this.world);

    const sag = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, -0.75, 6),
      new THREE.Vector3(0, 0, 12),
    );
    this.wire = new THREE.TubeGeometry(sag, 14, 0.014, 4);

    this.signs = [
      ['SARI-SARI', '#f2e3c2', '#9c3524'],
      ['PHARMACY', '#e8f1ea', '#23704a'],
      ['LECHON', '#f4c95d', '#5a2415'],
      ['LOAD HERE', '#d8e6f5', '#244a7c'],
      ['CARENDERIA', '#f6ded2', '#7a2f2a'],
      ['PAWNSHOP', '#ffd75e', '#1d2f55'],
    ].map(([text, background, ink]) => {
      const map = canvasTexture(256, 64, (ctx) => {
        ctx.fillStyle = background!;
        ctx.fillRect(0, 0, 256, 64);
        ctx.fillStyle = ink!;
        ctx.font = '800 32px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text!, 128, 34, 236);
      });
      return new THREE.MeshStandardMaterial({ map, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: 0 });
    });

    this.roadTexture = canvasTexture(256, 512, (ctx) => {
      ctx.fillStyle = '#55504c';
      ctx.fillRect(0, 0, 256, 512);
      for (let i = 0; i < 3000; i++) {
        ctx.fillStyle = Math.random() > 0.5 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.14)';
        ctx.fillRect(Math.random() * 256, Math.random() * 512, 3, 3);
      }
      ctx.fillStyle = '#d8cfae';
      ctx.fillRect(124, 40, 5, 220);
      ctx.fillStyle = '#c9a23c';
      ctx.fillRect(18, 0, 5, 512);
    });
    this.roadTexture.wrapS = this.roadTexture.wrapT = THREE.RepeatWrapping;
    this.roadTexture.repeat.set(1, 30);
    this.roadMaterial = new THREE.MeshStandardMaterial({ map: this.roadTexture, roughness: 0.9 });
    this.beamMaterial = new THREE.MeshBasicMaterial({
      map: beamTexture(),
      color: '#ffe9bd',
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      opacity: 0,
    });

    this.buildGround();

    for (let i = 0; i < CHUNKS; i++) {
      const chunk: Chunk = { group: new THREE.Group(), occluders: [], lamps: [6, 18] };
      chunk.group.position.z = BEHIND - (i + 1) * CHUNK;
      this.populate(chunk);
      this.world.add(chunk.group);
      this.chunks.push(chunk);
    }

    for (let i = 0; i < 4; i++) this.vehicles.push(this.buildVehicle(i));

    this.lampLights = [new THREE.PointLight('#ffa23c', 0, 14, 1.2), new THREE.PointLight('#ffa23c', 0, 14, 1.2)];
    this.group.add(...this.lampLights, this.sweepLight);

    this.rainStreaks = this.buildRain();
    this.group.add(this.rainStreaks);
  }

  update(dt: number, elapsed: number, physics: JeepPhysics, look: CityLook): void {
    const travel = physics.speed * dt;
    for (const chunk of this.chunks) {
      chunk.group.position.z += travel;
      if (chunk.group.position.z > BEHIND) {
        chunk.group.position.z -= CHUNK * CHUNKS;
        this.populate(chunk);
      }
    }
    this.roadTexture.offset.y = (physics.distance / (240 / this.roadTexture.repeat.y)) % 1;

    // The cabin is static, so the street carries the suspension motion and bends.
    this.world.position.y = -physics.heave;
    this.world.rotation.set(-physics.pitch * 0.5, physics.curve * 0.03, -physics.roll * 0.7);

    facadeUniforms.uWindowGlow.value = look.windowGlow;
    for (const sign of this.signs) sign.emissiveIntensity = look.windowGlow * 0.28;
    this.lampGlass.emissiveIntensity = look.streetlight * 5;
    this.headlight.emissiveIntensity = 0.3 + look.streetlight * 6;
    this.beamMaterial.opacity = look.streetlight * 0.4;
    this.roadMaterial.roughness = 0.9 - look.rain * 0.68;
    this.roadMaterial.metalness = look.rain * 0.35;

    this.updateVehicles(dt, physics.speed);
    this.updateLights(look);

    this.rainUniforms.uTime.value = elapsed;
    this.rainUniforms.uAmount.value = look.rain;
    this.rainUniforms.uDrift.value = physics.speed / 12;
    this.rainStreaks.visible = look.rain > 0.01;
  }

  /** Fraction of the kerb-side windows currently shaded from the sun, 0..1. */
  sunOcclusion(sunDir: THREE.Vector3): number {
    let total = 0;
    const samples = [-1.3, 0, 1.3];
    for (const sampleZ of samples) {
      let shade = 0;
      for (const chunk of this.chunks) {
        const offset = chunk.group.position.z;
        if (offset > 40 || offset < -70) continue;
        for (const o of chunk.occluders) {
          if (o.density > shade && rayHitsBox(1, 1.45, sampleZ, sunDir, o, offset)) shade = o.density;
        }
      }
      total += shade;
    }
    return total / samples.length;
  }

  // --- construction ------------------------------------------------------------

  private block(
    parent: THREE.Object3D,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    castShadow = true,
  ): THREE.Mesh {
    const mesh = new THREE.Mesh(this.unitBox, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(sx, sy, sz);
    mesh.castShadow = castShadow;
    parent.add(mesh);
    return mesh;
  }

  private post(parent: THREE.Object3D, material: THREE.Material, x: number, z: number, radius: number, height: number): void {
    const mesh = new THREE.Mesh(this.cylinder, material);
    mesh.position.set(x, ROAD + height / 2, z);
    mesh.scale.set(radius, height, radius);
    mesh.castShadow = true;
    parent.add(mesh);
  }

  private populate(chunk: Chunk): void {
    const { group, occluders } = chunk;
    group.clear();
    occluders.length = 0;

    const overpass = Math.random() < 0.14;

    for (const side of [1, -1] as const) {
      // The sun side (+X) is set back and mostly low-rise, so shade arrives as sweeps.
      const sunSide = side > 0;
      const frontage = sunSide ? 11 : -11.5;
      let z = 0;
      while (z < CHUNK - 1) {
        const width = Math.min(CHUNK - z, randRange(3.5, 7.5));
        const roll = Math.random();
        if (roll < (sunSide ? 0.3 : 0.17)) {
          // A gap in the frontage: open sky, sometimes with a tree.
          if (Math.random() < 0.5) this.tree(chunk, side * randRange(8.5, 11), z + width / 2, randRange(0.8, 1.15));
        } else {
          const midrise = roll > (sunSide ? 0.9 : 0.8);
          const height = midrise ? randRange(6.5, 12.5) : sunSide ? randRange(2.5, 3.8) : randRange(2.8, 4.4);
          const depth = randRange(3.5, 5.5);
          const x = frontage + side * (depth / 2 + randRange(0, 0.8));
          this.building(chunk, side, x, z + width / 2, width - randRange(0.15, 0.8), height, depth, midrise);
        }
        z += width;
      }

      // Taller blocks dissolving into the haze.
      for (let i = 0; i < 2; i++) {
        const height = sunSide ? randRange(5, 10) : randRange(8, 24);
        this.block(
          group,
          pick(this.facades),
          side * randRange(30, 48),
          ROAD + height / 2,
          randRange(0, CHUNK),
          randRange(5, 9),
          height,
          randRange(5, 10),
          false,
        );
      }
    }

    // Street trees on the kerb.
    const trees = Math.floor(randRange(0.4, 2.5));
    for (let i = 0; i < trees; i++) this.tree(chunk, randRange(5.2, 7), randRange(1, CHUNK - 1), randRange(0.65, 1));
    if (Math.random() < 0.7) this.tree(chunk, randRange(-9.5, -8), randRange(1, CHUNK - 1), randRange(0.9, 1.3));

    // Utility poles and their sagging lines.
    for (const z of [0, 12]) {
      this.post(group, this.concrete, 3.7, z, 0.11, 7.4);
      occluders.push({ x: 3.7, y: ROAD + 3.7, z, hx: 0.14, hy: 3.7, hz: 0.14, density: 0.5 });
      this.block(group, this.metal, 3.7, ROAD + 6.9, z, 1.5, 0.09, 0.09);
      this.block(group, this.metal, 3.7, ROAD + 6.3, z, 1.0, 0.08, 0.08);
      for (const [dx, y] of [[-0.68, 6.95], [0.68, 6.95], [-0.45, 6.35], [0.1, 5.5], [0.14, 5.25]] as const) {
        const wire = new THREE.Mesh(this.wire, this.metal);
        wire.position.set(3.7 + dx, ROAD + y, z);
        wire.scale.y = randRange(0.7, 1.35);
        wire.castShadow = true;
        group.add(wire);
      }
    }

    // Street lamps, one per side per chunk.
    for (const [x, z] of [[4.3, chunk.lamps[0]], [-7.4, chunk.lamps[1]]] as const) {
      const inward = x > 0 ? -1 : 1;
      this.post(group, this.metal, x, z, 0.07, 6);
      this.block(group, this.metal, x + inward * 0.6, ROAD + 5.95, z, 1.25, 0.08, 0.08);
      this.block(group, this.lampGlass, x + inward * 1.2, ROAD + 5.86, z, 0.42, 0.12, 0.22, false);
    }

    if (overpass) {
      const z = randRange(6, 18);
      this.block(group, this.concrete, -2, ROAD + 6.1, z, 17, 0.7, 2.6);
      this.block(group, this.concrete, -2, ROAD + 6.8, z - 1.25, 17, 0.75, 0.1);
      this.block(group, this.concrete, -2, ROAD + 6.8, z + 1.25, 17, 0.75, 0.1);
      this.post(group, this.concrete, 5.2, z, 0.55, 5.8);
      this.post(group, this.concrete, -8.6, z, 0.55, 5.8);
      occluders.push({ x: -2, y: ROAD + 6.4, z, hx: 8.5, hy: 0.7, hz: 1.3, density: 1 });
      occluders.push({ x: 5.2, y: ROAD + 2.9, z, hx: 0.55, hy: 2.9, hz: 0.55, density: 1 });
    }
  }

  private building(
    chunk: Chunk,
    side: 1 | -1,
    x: number,
    z: number,
    width: number,
    height: number,
    depth: number,
    midrise: boolean,
  ): void {
    const { group, occluders } = chunk;
    this.block(group, pick(this.facades), x, ROAD + height / 2, z, depth, height, width);
    occluders.push({ x, y: ROAD + height / 2, z, hx: depth / 2, hy: height / 2, hz: width / 2, density: 1 });

    const face = x - (side * depth) / 2;
    // Parapet, rooftop tank, and a ground-floor shopfront.
    this.block(group, this.concrete, x, ROAD + height + 0.12, z, depth + 0.1, 0.24, width + 0.1);
    if (Math.random() < 0.45) {
      const tank = new THREE.Mesh(this.cylinder, this.metal);
      tank.position.set(x, ROAD + height + 0.75, z + randRange(-width / 4, width / 4));
      tank.scale.set(0.45, 0.9, 0.45);
      tank.castShadow = true;
      group.add(tank);
    }
    if (!midrise || Math.random() < 0.5) {
      const awning = this.block(group, pick(this.awnings), face - side * 0.45, ROAD + 2.45, z, 1.0, 0.08, width * 0.86);
      awning.rotation.z = side * 0.22;
      const sign = this.block(group, pick(this.signs), face - side * 0.07, ROAD + 2.95, z, 0.08, 0.55, Math.min(width * 0.8, 3.2), false);
      sign.rotation.y = 0;
      this.block(group, this.metal, face - side * 0.02, ROAD + 1.15, z, 0.05, 2.1, width * 0.7, false);
    }
  }

  private tree(chunk: Chunk, x: number, z: number, scale: number): void {
    const height = 3.1 * scale;
    this.post(chunk.group, this.trunk, x, z, 0.12 * scale, height);
    const material = pick(this.leaves);
    for (let i = 0; i < 9; i++) {
      const mesh = new THREE.Mesh(this.canopy, material);
      mesh.position.set(
        x + randRange(-1, 1) * scale,
        ROAD + height + randRange(-0.2, 1.1) * scale,
        z + randRange(-1.2, 1.2) * scale,
      );
      mesh.scale.set(randRange(0.45, 0.95) * scale, randRange(0.35, 0.65) * scale, randRange(0.45, 0.95) * scale);
      mesh.castShadow = true;
      chunk.group.add(mesh);
    }
    chunk.occluders.push({ x, y: ROAD + height + 0.5 * scale, z, hx: 1.3 * scale, hy: 0.9 * scale, hz: 1.5 * scale, density: 0.68 });
  }

  private buildGround(): void {
    const road = new THREE.Mesh(new THREE.PlaneGeometry(11, 240), this.roadMaterial);
    road.rotation.x = -Math.PI / 2;
    road.position.set(-2.6, ROAD, -40);
    road.receiveShadow = true;

    const pavement = new THREE.MeshStandardMaterial({ color: '#8e857a', roughness: 0.95 });
    const kerb = new THREE.Mesh(new THREE.PlaneGeometry(40, 240), pavement);
    kerb.rotation.x = -Math.PI / 2;
    kerb.position.set(22.9, ROAD + 0.02, -40);
    const farKerb = kerb.clone();
    farKerb.position.x = -28.1;
    this.world.add(road, kerb, farKerb);
  }

  private buildVehicle(index: number): Vehicle {
    const group = new THREE.Group();
    const paint = new THREE.MeshStandardMaterial({
      color: pick(['#d9d4c7', '#8a2f2a', '#2f4a6b', '#c49134', '#4a5a50']),
      roughness: 0.35,
      metalness: 0.3,
    });
    const body = new THREE.Mesh(new RoundedBoxGeometry(1.7, 0.75, 3.6, 3, 0.25), paint);
    body.position.y = 0.65;
    const cab = new THREE.Mesh(new RoundedBoxGeometry(1.55, 0.7, 2.0, 3, 0.28), paint);
    cab.position.set(0, 1.28, -0.35);
    body.castShadow = cab.castShadow = true;
    group.add(body, cab);
    this.block(group, this.metal, 0, 1.36, -0.35, 1.58, 0.36, 1.7, false);
    for (const x of [-0.8, 0.8]) {
      for (const z of [-1.2, 1.2]) {
        const wheel = new THREE.Mesh(this.cylinder, this.metal);
        wheel.position.set(x, 0.32, z);
        wheel.rotation.z = Math.PI / 2;
        wheel.scale.set(0.32, 0.2, 0.32);
        group.add(wheel);
      }
    }
    for (const x of [-0.55, 0.55]) this.block(group, this.headlight, x, 0.68, 1.8, 0.3, 0.16, 0.06, false);
    const beam = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 9), this.beamMaterial);
    beam.rotation.x = -Math.PI / 2;
    beam.position.set(0, 0.04, 6.2);
    group.add(beam);

    group.position.set(-3.7, ROAD, -40 - index * 45);
    this.world.add(group);
    return { group, speed: randRange(5, 9), wait: 0 };
  }

  private updateVehicles(dt: number, jeepSpeed: number): void {
    for (const vehicle of this.vehicles) {
      if (vehicle.wait > 0) {
        vehicle.wait -= dt;
        vehicle.group.visible = false;
        continue;
      }
      vehicle.group.visible = true;
      vehicle.group.position.z += (jeepSpeed + vehicle.speed) * dt;
      if (vehicle.group.position.z > 50) {
        vehicle.group.position.z = -140;
        vehicle.group.position.x = randRange(-4.4, -3.4);
        vehicle.speed = randRange(4, 10);
        vehicle.wait = randRange(1, 11);
      }
    }
  }

  private updateLights(look: CityLook): void {
    // Each light rides the lamp nearest the cabin; its range is shorter than the lamp spacing.
    for (let side = 0; side < 2; side++) {
      let nearest = Infinity;
      for (const chunk of this.chunks) {
        const z = chunk.group.position.z + chunk.lamps[side]!;
        if (Math.abs(z) < Math.abs(nearest)) nearest = z;
      }
      const light = this.lampLights[side]!;
      light.position.set(side === 0 ? 2.5 : -2.6, 2.9, nearest);
      const fade = clamp(1 - Math.abs(nearest) / 12, 0, 1);
      light.intensity = look.streetlight * 15 * fade * fade;
    }

    let closest: Vehicle | null = null;
    for (const v of this.vehicles) {
      if (v.wait > 0) continue;
      if (!closest || Math.abs(v.group.position.z) < Math.abs(closest.group.position.z)) closest = v;
    }
    if (closest) {
      const z = closest.group.position.z;
      this.sweepLight.position.set(-2.1, 1.25, z + 1.5);
      this.sweepLight.intensity = look.streetlight * 9 * clamp(1 - Math.abs(z) / 14, 0, 1);
    } else {
      this.sweepLight.intensity = 0;
    }
  }

  private buildRain(): THREE.LineSegments {
    const count = 1400;
    const positions = new Float32Array(count * 6);
    const tail = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const side = Math.random() < 0.65 ? 1 : -1;
      const x = side * randRange(1.35, 8);
      const y = randRange(0, 6);
      const z = randRange(-12, 10);
      positions.set([x, y, z, x, y, z], i * 6);
      tail[i * 2 + 1] = 1;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aTail', new THREE.BufferAttribute(tail, 1));
    const material = new THREE.ShaderMaterial({
      uniforms: this.rainUniforms,
      vertexShader: /* glsl */ `
        attribute float aTail;
        uniform float uTime;
        uniform float uDrift;
        varying float vFade;
        void main() {
          vec3 p = position;
          p.y = mod(p.y - uTime * 7.5, 6.0) - 0.7;
          p.y += aTail * 0.28;
          p.z += aTail * -0.16 * uDrift;
          vFade = 1.0 - aTail * 0.8;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uAmount;
        varying float vFade;
        void main() {
          gl_FragColor = vec4(0.72, 0.8, 1.0, 0.3 * uAmount * vFade);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
    });
    const lines = new THREE.LineSegments(geometry, material);
    lines.frustumCulled = false;
    return lines;
  }
}

function rayHitsBox(ox: number, oy: number, oz: number, dir: THREE.Vector3, box: Occluder, offsetZ: number): boolean {
  let near = 0;
  let far = Infinity;
  const origin = [ox, oy, oz];
  const direction = [dir.x, dir.y, dir.z];
  const center = [box.x, box.y, box.z + offsetZ];
  const half = [box.hx, box.hy, box.hz];
  for (let axis = 0; axis < 3; axis++) {
    const d = direction[axis]! || 1e-6;
    let t0 = (center[axis]! - half[axis]! - origin[axis]!) / d;
    let t1 = (center[axis]! + half[axis]! - origin[axis]!) / d;
    if (t0 > t1) [t0, t1] = [t1, t0];
    near = Math.max(near, t0);
    far = Math.min(far, t1);
    if (near > far) return false;
  }
  return true;
}

function beamTexture(): THREE.CanvasTexture {
  return canvasTexture(64, 256, (ctx) => {
    const gradient = ctx.createRadialGradient(32, 40, 2, 32, 90, 150);
    gradient.addColorStop(0, '#ffffff');
    gradient.addColorStop(0.35, '#6a6a6a');
    gradient.addColorStop(1, '#000000');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 64, 256);
    ctx.filter = 'blur(8px)';
    ctx.fillStyle = gradient;
    ctx.fillRect(10, 10, 44, 236);
  });
}

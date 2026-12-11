import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { Spring2, clamp, randRange } from '../../engine/Spring';
import { CABIN } from '../layout';
import { canvasTexture, createRimMaterial } from '../materials';
import { GeometryBuilder, lathe } from './Parts';

/** Pivot (rail clamp) to the stage-2 hinge, at the bottom of the webbing. */
const HINGE_DROP = 0.09;
/** Hinge to the centre of the rounded bottom grip bar. */
const GRIP_DROP = 0.139;
/** Reach from the rail to the swinging tip of the handle housing. */
const TIP_REACH = 0.2;
const HOUSING_HALF_WIDTH = 0.065;
const BUMPER_GAP = 0.1;
const MAX_SWING = 0.9;

/**
 * One hanging Mango Jeep handle: a rail clamp and woven webbing (stage 1, swinging about the
 * overhead rail), then a hinge at the bottom of the webbing carrying the rigid acrylic ad
 * housing and its rounded grip bar (stage 2, a spring-damper that lags and whips).
 */
export class Strap {
  /** Stage 1: the clamp collar on the rail. */
  readonly pivot = new THREE.Group();
  /** Stage 2: the handle hinge, below the webbing. */
  readonly hinge = new THREE.Group();
  /** Someone is holding on: the handle follows the body instead of swinging free. */
  held = false;
  /** Adjacent handles on the same rail. */
  prev: Strap | null = null;
  next: Strap | null = null;
  readonly swing: Spring2;
  readonly whip = new Spring2(1.9, 0.12);
  private lastVelocityX = 0;
  private lastVelocityY = 0;

  constructor(readonly x: number, readonly z: number) {
    this.pivot.position.set(x, CABIN.strapRailY, z);
    this.hinge.position.set(0, -HINGE_DROP, 0);
    this.pivot.add(this.hinge);
    this.swing = new Spring2(randRange(0.86, 1.02), 0.07);
  }

  /** Stage 1 follows the cabin's inertia; stage 2 is excited by stage 1's angular acceleration. */
  step(dt: number, inertiaX: number, inertiaZ: number): void {
    const damping = this.held ? 0.7 : 0.07;
    const frequency = this.held ? 1.4 : 0.94;
    this.swing.x.tune(frequency, damping);
    this.swing.y.tune(frequency, damping);
    const gain = this.held ? 0.5 : 1;
    this.swing.step(dt, (inertiaX / 9.8) * gain, (inertiaZ / 9.8) * gain);

    // The housing's inertia resists stage 1's acceleration, so it trails and whips.
    const lag = 0.55;
    this.whip.x.impulse(-(this.swing.x.velocity - this.lastVelocityX) * lag);
    this.whip.y.impulse(-(this.swing.y.velocity - this.lastVelocityY) * lag);
    this.lastVelocityX = this.swing.x.velocity;
    this.lastVelocityY = this.swing.y.velocity;
    const hingeDamping = this.held ? 0.75 : 0.12;
    const hingeFrequency = this.held ? 3.4 : 1.9;
    this.whip.x.tune(hingeFrequency, hingeDamping);
    this.whip.y.tune(hingeFrequency, hingeDamping);
    this.whip.step(dt, 0, 0);
  }

  /** Writes both stages to the scene graph. Call after stepping and neighbour coupling. */
  pose(): void {
    this.swing.y.value = clamp(this.swing.y.value, -MAX_SWING, MAX_SWING);
    this.pivot.rotation.set(-this.swing.y.value, 0, this.swing.x.value);
    this.hinge.rotation.set(-this.whip.y.value, 0, this.whip.x.value);
  }

  jolt(strength: number): void {
    if (this.held) return;
    this.swing.impulse(randRange(-0.5, 0.5) * strength, randRange(-0.7, 0.7) * strength);
    this.whip.impulse(randRange(-0.9, 0.9) * strength, randRange(-1.2, 1.2) * strength);
  }

  /** Longitudinal (Z) position of the housing tip, in cabin space. */
  tipZ(): number {
    return this.z + TIP_REACH * Math.sin(this.swing.y.value + this.whip.y.value * 0.5);
  }

  /** World position of the rounded bottom grip bar, through both stages. */
  grip(out: THREE.Vector3): THREE.Vector3 {
    out.set(0, -GRIP_DROP, 0).applyEuler(this.hinge.rotation).add(this.hinge.position);
    return out.applyEuler(this.pivot.rotation).add(this.pivot.position);
  }

  /** World position of the centre of the acrylic housing, used for checks. */
  housing(out: THREE.Vector3): THREE.Vector3 {
    out.set(0, -0.05, 0).applyEuler(this.hinge.rotation).add(this.hinge.position);
    return out.applyEuler(this.pivot.rotation).add(this.pivot.position);
  }
}

/**
 * Neighbours on a rail couple gently: relative swing velocity is damped between them, a soft
 * bumper pushes housings apart before they meet, and a hard stop trades momentum if they do.
 */
export function coupleStraps(straps: readonly Strap[], dt: number): void {
  for (const a of straps) {
    const b = a.next;
    if (!b) continue;
    const viscous = (a.held || b.held ? 2.2 : 1.1) * dt;
    const dvy = a.swing.y.velocity - b.swing.y.velocity;
    a.swing.y.velocity -= dvy * viscous;
    b.swing.y.velocity += dvy * viscous;
    const dvx = a.swing.x.velocity - b.swing.x.velocity;
    a.swing.x.velocity -= dvx * viscous * 0.5;
    b.swing.x.velocity += dvx * viscous * 0.5;

    // a is behind b (smaller z): they approach when a swings aft and b swings forward.
    const gap = b.tipZ() - a.tipZ() - HOUSING_HALF_WIDTH * 2;
    if (gap >= BUMPER_GAP) continue;
    const push = BUMPER_GAP - gap;
    a.swing.y.velocity -= push * 140 * dt;
    b.swing.y.velocity += push * 140 * dt;
    if (gap < 0.02) {
      const closing = a.swing.y.velocity - b.swing.y.velocity;
      if (closing > 0) {
        // Exchange momentum: the faster handle hands most of its speed to the other.
        const exchange = closing * 0.7;
        a.swing.y.velocity -= exchange;
        b.swing.y.velocity += exchange;
      }
      if (gap < 0) {
        const separate = (-gap / TIP_REACH) * 0.5;
        a.swing.y.value -= separate;
        b.swing.y.value += separate;
      }
    }
  }
}

export interface HandleBuild {
  straps: Strap[];
  /** Overhead rail hanger z positions per side, clear of the handles. */
  hangerZ: Record<'-1' | '1', number[]>;
}

/** Builds every handle, sharing one geometry and material set across the lot. */
export function buildGrabHandles(parent: THREE.Group): HandleBuild {
  const clampMaterial = createRimMaterial({ color: '#34322f', roughness: 0.4, metalness: 0.45 }, 0.9);
  const webbing = createRimMaterial({ color: '#ffffff', map: webbingTexture(), roughness: 0.88 }, 0.8);
  const gripMaterial = createRimMaterial({ color: '#efe7d4', roughness: 0.34 }, 1.8);
  const acrylic = createRimMaterial(
    {
      color: '#f4ecda',
      roughness: 0.08,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      emissive: '#ffb866',
      emissiveIntensity: 0.1,
    },
    3.4,
  );
  const ads = [
    adTexture('#f6c9b8', '#d9644a', 'AMPING', 'ride safe'),
    adTexture('#bfe0d2', '#3f9a7a', 'KAPE TA', 'bag-ong timpla'),
    adTexture('#c9d6f2', '#5a78c8', 'SALAMAT', 'balik-balik'),
    adTexture('#f4e2a8', '#d9a21f', 'SAKAY NA', 'maayong biyahe'),
    adTexture('#f5d3e0', '#c7557d', 'MANGO 42E', 'IT Park – Talisay'),
  ].map(
    (map) =>
      new THREE.MeshStandardMaterial({
        map,
        roughness: 0.5,
        emissive: '#ffffff',
        emissiveMap: map,
        emissiveIntensity: 0.14,
      }),
  );

  // Stage 1: tubular collar wrapped round the rail, mounting bracket and bolts.
  const collarGeometry = new GeometryBuilder()
    .add(new THREE.CylinderGeometry(0.0245, 0.0245, 0.034, 20), [0, 0, 0], [Math.PI / 2, 0, 0])
    .add(new THREE.TorusGeometry(0.0245, 0.003, 6, 20), [0, 0, 0.017])
    .add(new THREE.TorusGeometry(0.0245, 0.003, 6, 20), [0, 0, -0.017])
    .add(new RoundedBoxGeometry(0.028, 0.02, 0.028, 2, 0.004), [0, -0.028, 0])
    .add(new THREE.SphereGeometry(0.0055, 8, 6), [0.0145, -0.03, 0.009])
    .add(new THREE.SphereGeometry(0.0055, 8, 6), [-0.0145, -0.03, -0.009])
    .build();

  // Short woven strap, flat with a bevelled edge.
  const webbingGeometry = new RoundedBoxGeometry(0.006, 0.066, 0.03, 2, 0.0022);
  webbingGeometry.translate(0, -0.061, 0);

  // Stage 2: top pin collar, ad housing frame and the open D grip below it.
  const housingGeometry = new GeometryBuilder()
    .add(new THREE.CylinderGeometry(0.0105, 0.0125, 0.016, 12), [0, -0.008, 0])
    .add(new RoundedBoxGeometry(0.016, 0.075, 0.13, 3, 0.006), [0, -0.0515, 0])
    .build();

  const gripBar = lathe(
    [
      [0, -0.0675],
      [0.006, -0.0665],
      [0.0095, -0.0625],
      ...Array.from({ length: 21 }, (_, i): [number, number] => {
        const y = -0.05 + i * 0.005;
        // Four shallow finger contours moulded into the bar.
        return [0.0105 + 0.0013 * Math.cos(((y + 0.001) / 0.028) * Math.PI * 2), y];
      }),
      [0.0095, 0.0625],
      [0.006, 0.0665],
      [0, 0.0675],
    ],
    16,
  );
  const gripGeometry = new GeometryBuilder()
    .add(gripBar, [0, -GRIP_DROP, 0], [Math.PI / 2, 0, 0])
    .tube([0, -0.089, -0.058], [0, -GRIP_DROP, -0.058], 0.0075)
    .tube([0, -0.089, 0.058], [0, -GRIP_DROP, 0.058], 0.0075)
    .build();

  const adGeometries = ads.map(() => {
    const front = new THREE.PlaneGeometry(0.116, 0.06);
    front.rotateY(Math.PI / 2);
    front.translate(0.0045, -0.0515, 0);
    const back = new THREE.PlaneGeometry(0.116, 0.06);
    back.rotateY(-Math.PI / 2);
    back.translate(-0.0045, -0.0515, 0);
    return new GeometryBuilder().add(front).add(back).build();
  });

  const { strapRailX } = CABIN;
  const straps: Strap[] = [];
  const hangerZ: HandleBuild['hangerZ'] = { '-1': [CABIN.front + 0.2], '1': [CABIN.front + 0.2] };
  let index = 0;
  for (const side of [-1, 1] as const) {
    let previous: Strap | null = null;
    let count = 0;
    for (let z = -2.25 + (side > 0 ? 0.55 : 0.28); z <= 2.55; z += 0.54) {
      const strap = new Strap(side * strapRailX, z);
      const clampMesh = new THREE.Mesh(collarGeometry, clampMaterial);
      const web = new THREE.Mesh(webbingGeometry, webbing);
      const housing = new THREE.Mesh(housingGeometry, acrylic);
      const ad = new THREE.Mesh(adGeometries[index % ads.length]!, ads[index % ads.length]!);
      const grip = new THREE.Mesh(gripGeometry, gripMaterial);
      clampMesh.castShadow = web.castShadow = grip.castShadow = true;
      housing.renderOrder = 6;
      ad.renderOrder = 5;
      strap.pivot.add(clampMesh, web);
      strap.hinge.add(housing, ad, grip);
      if (previous) {
        previous.next = strap;
        strap.prev = previous;
        // A hanger between every other pair keeps the rail clear of the collars.
        if (count % 2 === 1) hangerZ[String(side) as '-1' | '1'].push((previous.z + z) / 2);
      }
      previous = strap;
      count++;
      index++;
      straps.push(strap);
      parent.add(strap.pivot);
    }
    hangerZ[String(side) as '-1' | '1'].push(CABIN.rear - 0.1);
  }
  return { straps, hangerZ };
}

/** Woven tan webbing with stitched seams along both edges. */
function webbingTexture(): THREE.CanvasTexture {
  return canvasTexture(64, 128, (ctx) => {
    ctx.fillStyle = '#c9b48a';
    ctx.fillRect(0, 0, 64, 128);
    for (let y = 0; y < 128; y += 3) {
      ctx.fillStyle = y % 6 === 0 ? 'rgba(90,64,30,0.22)' : 'rgba(255,240,205,0.18)';
      ctx.fillRect(0, y, 64, 1.5);
    }
    for (let x = 0; x < 64; x += 4) {
      ctx.fillStyle = 'rgba(80,56,26,0.12)';
      ctx.fillRect(x, 0, 1, 128);
    }
    ctx.strokeStyle = '#6a4a26';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    for (const x of [7, 57]) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, 128);
      ctx.stroke();
    }
  });
}

/** Printed commuter ad card sealed inside the clear housing. Landscape, warm pastels. */
function adTexture(background: string, accent: string, title: string, subtitle: string): THREE.CanvasTexture {
  return canvasTexture(256, 132, (ctx) => {
    const gradient = ctx.createLinearGradient(0, 0, 256, 132);
    gradient.addColorStop(0, background);
    gradient.addColorStop(1, '#fff6e6');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 256, 132);
    ctx.fillStyle = accent;
    ctx.fillRect(0, 0, 14, 132);
    ctx.fillRect(0, 118, 256, 14);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.beginPath();
    ctx.arc(206, 52, 34, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(206, 52, 18, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#3d2f29';
    ctx.textAlign = 'left';
    ctx.font = '800 36px system-ui, sans-serif';
    ctx.fillText(title, 28, 60, 150);
    ctx.font = '500 17px system-ui, sans-serif';
    ctx.fillStyle = '#5b4a40';
    ctx.fillText(subtitle, 28, 90, 170);
  });
}

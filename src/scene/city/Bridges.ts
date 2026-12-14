import * as THREE from 'three';
import { createRoutePose, type ActiveRoute, type BridgeSpan } from '../../route/CebuRouteEngine';
import { CABIN } from '../layout';
import { createRimMaterial } from '../materials';
import { InstancePool } from './InstancePool';
import { LATERAL } from './RoadRibbon';

const ROAD = CABIN.road;
const BEHIND = 110;
const AHEAD = 260;
const DECK_STEP = 8;
const RAIL_STEP = 4;
const PIER_STEP = 32;
const DECK_WIDTH = LATERAL.roadRight - LATERAL.roadLeft + 1.6;
const DECK_CENTER = LATERAL.centre;
const EDGE_RIGHT = LATERAL.roadRight + 0.42;
const EDGE_LEFT = LATERAL.roadLeft - 0.42;

/**
 * Lightweight, strictly instanced 3D bridge architecture for Cebu channel bridges,
 * river crossings & flyovers:
 * - Concrete box-girder deck slab + low Jersey barriers + open twin-rail steel railings
 * - Tapered concrete piers & caps dropping into the sea/ground below
 * - Iconic cable-stay pylons & radiating stay cables on major channel spans (e.g. Mactan Bridge)
 * Zero per-frame allocations and zero GPU leaks across route switches.
 */
export class Bridges {
  private route: ActiveRoute;
  private readonly pools: InstancePool[] = [];
  private readonly decks: InstancePool;
  private readonly barriers: InstancePool;
  private readonly piers: InstancePool;
  private readonly steelPosts: InstancePool;
  private readonly steelRails: InstancePool;
  private readonly pylons: InstancePool;
  private readonly cables: InstancePool;

  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly poseA = createRoutePose();
  private readonly poseB = createRoutePose();

  constructor(parent: THREE.Object3D, route: ActiveRoute) {
    this.route = route;

    const geo = <T extends THREE.BufferGeometry>(g: T): T => (this.geometries.push(g), g);
    const mat = <T extends THREE.Material>(m: T): T => (this.materials.push(m), m);
    const pool = (g: THREE.BufferGeometry, m: THREE.Material, capacity: number, castShadow = false) => {
      const p = new InstancePool(parent, g, m, capacity, { castShadow, receiveShadow: true });
      this.pools.push(p);
      return p;
    };

    const box = geo(new THREE.BoxGeometry(1, 1, 1));
    const cyl = geo(new THREE.CylinderGeometry(0.5, 0.5, 1, 6));

    const concrete = mat(createRimMaterial({ color: '#aba498', roughness: 0.9, metalness: 0.04 }, 0.35));
    const pierConcrete = mat(createRimMaterial({ color: '#8f897f', roughness: 0.94, metalness: 0.02 }, 0.25));
    const pylonConcrete = mat(createRimMaterial({ color: '#d8d2c6', roughness: 0.78, metalness: 0.06 }, 0.55));
    const steel = mat(createRimMaterial({ color: '#586776', roughness: 0.48, metalness: 0.55 }, 0.6));
    const cableSteel = mat(createRimMaterial({ color: '#4c5b6b', roughness: 0.42, metalness: 0.65 }, 0.75));

    // Fixed capacities sized generously for a full 370 m visible corridor of major bridge + twin pylons.
    this.decks = pool(box, concrete, 60);
    this.barriers = pool(box, concrete, 200, true);
    this.piers = pool(box, pierConcrete, 60);
    this.steelPosts = pool(box, steel, 240, true);
    this.steelRails = pool(box, steel, 440);
    this.pylons = pool(box, pylonConcrete, 36, true);
    this.cables = pool(cyl, cableSteel, 180);
  }

  get instancePools(): readonly InstancePool[] {
    return this.pools;
  }

  setRoute(route: ActiveRoute): void {
    this.route = route;
  }

  rebuild(s: number, originX: number, originZ: number): void {
    for (const p of this.pools) p.begin();

    for (const span of this.route.bridges) {
      const spanLen = span.endS - span.startS;
      if (spanLen < 12) continue;
      // Check if any part of this bridge span overlaps the visible corridor [s - BEHIND, s + AHEAD].
      const dStart = this.route.delta(s, span.startS);
      const dEnd = this.route.delta(s, span.endS);
      const inside = s >= span.startS - AHEAD && s <= span.endS + BEHIND;
      const nearWrap = (dStart <= AHEAD && dStart >= -BEHIND) || (dEnd <= AHEAD && dEnd >= -BEHIND);
      if (!inside && !nearWrap) continue;

      this.buildSpan(span, s, originX, originZ);
    }

    for (const p of this.pools) p.commit();
  }

  dispose(): void {
    for (const p of this.pools) p.dispose();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
  }

  private buildSpan(span: BridgeSpan, jeepS: number, ox: number, oz: number): void {
    const spanLen = span.endS - span.startS;

    // 1. Concrete box-girder deck segments every 8 m along the visible part of the span.
    for (let at = span.startS; at < span.endS; at += DECK_STEP) {
      const d = this.route.delta(jeepS, at);
      if (d < -BEHIND || d > AHEAD) continue;
      const endAt = Math.min(span.endS, at + DECK_STEP);
      this.route.offset(at, DECK_CENTER, this.poseA);
      this.route.offset(endAt, DECK_CENTER, this.poseB);
      const mx = (this.poseA.x + this.poseB.x) * 0.5 - ox;
      const mz = (this.poseA.z + this.poseB.z) * 0.5 - oz;
      const my = (this.poseA.y + this.poseB.y) * 0.5;
      const dx = this.poseB.x - this.poseA.x;
      const dz = this.poseB.z - this.poseA.z;
      const dy = this.poseB.y - this.poseA.y;
      const segLen = Math.hypot(dx, dz, dy) + 0.15;
      const yaw = Math.atan2(dx, dz);
      const pitch = -Math.atan2(dy, Math.hypot(dx, dz) || 1);
      // Taper underside girder thinner near the ground abutments so entry ramps blend cleanly.
      const thick = Math.min(1.15, 0.25 + my * 0.35);
      this.decks.add(mx, ROAD + my - thick * 0.5 - 0.05, mz, DECK_WIDTH, thick, segLen, yaw, undefined, pitch);
    }

    // 2. Low concrete Jersey barriers + open steel railings along BOTH bridge edges (every 4 m).
    for (let at = span.startS; at < span.endS; at += RAIL_STEP) {
      const d = this.route.delta(jeepS, at);
      if (d < -BEHIND || d > AHEAD) continue;
      const endAt = Math.min(span.endS, at + RAIL_STEP);

      for (const lateral of [EDGE_RIGHT, EDGE_LEFT]) {
        this.route.offset(at, lateral, this.poseA);
        this.route.offset(endAt, lateral, this.poseB);
        const mx = (this.poseA.x + this.poseB.x) * 0.5 - ox;
        const mz = (this.poseA.z + this.poseB.z) * 0.5 - oz;
        const my = (this.poseA.y + this.poseB.y) * 0.5;
        const dx = this.poseB.x - this.poseA.x;
        const dz = this.poseB.z - this.poseA.z;
        const dy = this.poseB.y - this.poseA.y;
        const horiz = Math.hypot(dx, dz) || 1;
        const segLen = Math.hypot(horiz, dy) + 0.06;
        const yaw = Math.atan2(dx, dz);
        const pitch = -Math.atan2(dy, horiz);

        // Low concrete curb/barrier (0.52 m tall — keeps wide open sea views above it!)
        this.barriers.add(mx, ROAD + my + 0.26, mz, 0.34, 0.52, segLen, yaw, undefined, pitch);
        // Vertical steel railing post at start of segment
        this.steelPosts.add(
          this.poseA.x - ox,
          ROAD + this.poseA.y + 0.88,
          this.poseA.z - oz,
          0.07,
          0.76,
          0.07,
          yaw,
        );
        // Twin open steel horizontal rails at +0.92 m and +1.24 m above deck
        this.steelRails.add(mx, ROAD + my + 0.92, mz, 0.06, 0.06, segLen, yaw, undefined, pitch);
        this.steelRails.add(mx, ROAD + my + 1.24, mz, 0.06, 0.06, segLen, yaw, undefined, pitch);
      }
    }

    // 3. Concrete bridge piers & pier caps dropping into the sea/ground below (every 32 m).
    const pierBottom = ROAD - 3.6;
    for (let at = span.startS + 28; at < span.endS - 24; at += PIER_STEP) {
      const d = this.route.delta(jeepS, at);
      if (d < -BEHIND || d > AHEAD) continue;
      this.route.offset(at, DECK_CENTER, this.poseA);
      if (this.poseA.y < 1.6) continue;
      const yaw = Math.PI - this.poseA.heading;
      const deckBot = ROAD + this.poseA.y - 1.1;
      const pierH = Math.max(1.2, deckBot - pierBottom);
      const px = this.poseA.x - ox;
      const pz = this.poseA.z - oz;
      // Pier hammerhead cap under deck
      this.piers.add(px, deckBot - 0.35, pz, DECK_WIDTH - 0.8, 0.78, 1.8, yaw);
      // Twin pier columns supporting the cap
      const rx = Math.cos(this.poseA.heading);
      const rz = Math.sin(this.poseA.heading);
      for (const side of [-3.4, 3.4]) {
        this.piers.add(px + rx * side, pierBottom + pierH * 0.5, pz + rz * side, 1.25, pierH, 1.5, yaw);
      }
    }

    // 4. Iconic Cable-Stay Pylon Towers & Radiating Stay Cables on major channel spans (>= 220 m).
    if (span.kind === 'channel' && spanLen >= 220) {
      const towerFracs = spanLen >= 420 ? [0.32, 0.68] : [0.5];
      for (const frac of towerFracs) {
        const towerS = span.startS + spanLen * frac;
        const dTower = this.route.delta(jeepS, towerS);
        // Cables reach ~92 m along either side of a pylon, so keep pylon visible while any cable is in range.
        if (dTower < -BEHIND - 100 || dTower > AHEAD + 100) continue;
        this.buildCableStayPylon(span, towerS, ox, oz);
      }
    } else if (span.kind === 'river' && spanLen >= 90) {
      // Medium river/SRP spans: crisp low overhead steel portal arches at midspan.
      const midS = span.startS + spanLen * 0.5;
      const dMid = this.route.delta(jeepS, midS);
      if (dMid >= -BEHIND && dMid <= AHEAD) {
        this.buildPortalArch(midS, ox, oz);
      }
    }
  }

  /** Iconic twin-tower H-frame cable-stay pylon (Marcelo Fernan Bridge feel) + radiating stay cables. */
  private buildCableStayPylon(span: BridgeSpan, towerS: number, ox: number, oz: number): void {
    const towerHeightAboveDeck = 28;
    const baseY = ROAD - 3.6;

    this.route.offset(towerS, DECK_CENTER, this.poseA);
    const deckY = ROAD + this.poseA.y;
    const totalH = deckY + towerHeightAboveDeck - baseY;
    const yaw = Math.PI - this.poseA.heading;
    const rx = Math.cos(this.poseA.heading);
    const rz = Math.sin(this.poseA.heading);
    const cx = this.poseA.x - ox;
    const cz = this.poseA.z - oz;
    const halfSpan = DECK_WIDTH * 0.5 + 0.35;

    // Twin vertical concrete legs rising from the sea to 28 m above deck.
    for (const side of [-1, 1]) {
      this.pylons.add(
        cx + rx * (side * halfSpan),
        baseY + totalH * 0.5,
        cz + rz * (side * halfSpan),
        1.35,
        totalH,
        1.9,
        yaw,
      );
    }
    // Two crisp upper horizontal concrete cross-beams linking the twin towers well above traffic.
    this.pylons.add(cx, deckY + 12.5, cz, halfSpan * 2 + 1.2, 1.35, 1.35, yaw);
    this.pylons.add(cx, deckY + 25.5, cz, halfSpan * 2 + 1.2, 1.55, 1.55, yaw);

    // Radiating steel stay cables fanning down from upper tower to bridge deck edges on both sides.
    const cableSlots = 7;
    for (const dir of [-1, 1]) {
      for (let k = 1; k <= cableSlots; k++) {
        const anchorS = towerS + dir * (12 + k * 12.5);
        if (anchorS <= span.startS + 16 || anchorS >= span.endS - 16) continue;
        const anchorYTop = deckY + 13.5 + (k / cableSlots) * 13.0;

        for (const side of [-1, 1]) {
          const lateral = side > 0 ? EDGE_RIGHT + 0.15 : EDGE_LEFT - 0.15;
          this.route.offset(anchorS, lateral, this.poseB);
          const ax = this.poseB.x - ox;
          const az = this.poseB.z - oz;
          const ay = ROAD + this.poseB.y + 0.65;

          const tx = cx + rx * (side * halfSpan);
          const tz = cz + rz * (side * halfSpan);
          const ty = anchorYTop;

          this.addRod(this.cables, ax, ay, az, tx, ty, tz, 0.19);
        }
      }
    }
  }

  /** Clean coastal steel portal arch on medium river / SRP spans. */
  private buildPortalArch(midS: number, ox: number, oz: number): void {
    this.route.offset(midS, DECK_CENTER, this.poseA);
    const deckY = ROAD + this.poseA.y;
    const yaw = Math.PI - this.poseA.heading;
    const rx = Math.cos(this.poseA.heading);
    const rz = Math.sin(this.poseA.heading);
    const cx = this.poseA.x - ox;
    const cz = this.poseA.z - oz;
    const halfSpan = DECK_WIDTH * 0.5 + 0.2;
    const archH = 7.4;

    for (const side of [-1, 1]) {
      this.pylons.add(cx + rx * (side * halfSpan), deckY + archH * 0.5, cz + rz * (side * halfSpan), 0.55, archH, 0.7, yaw);
    }
    this.pylons.add(cx, deckY + archH, cz, halfSpan * 2 + 0.6, 0.58, 0.68, yaw);
  }

  /** Places a cylinder instance spanning directly from point A to point B (zero allocations). */
  private addRod(
    pool: InstancePool,
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    diameter: number,
  ): void {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 0.2) return;
    // Default CylinderGeometry runs along +Y. Compute YXZ Euler (yaw, pitch, 0) mapping +Y onto (dx, dy, dz).
    const horiz = Math.hypot(dx, dz);
    const yaw = Math.atan2(dx, dz);
    const pitch = Math.atan2(horiz, dy);
    pool.add((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5, diameter, len, diameter, yaw, undefined, pitch);
  }
}

/** Cabin dimensions in metres. +X is the kerb (door) side, -Z is the front. */
export const CABIN = {
  halfWidth: 1.06,
  front: -2.85,
  rear: 2.88,
  nose: -4.3,
  ceiling: 2.1,
  sill: 0.98,
  filmBottom: 1.42,
  windowTop: 1.82,
  seatHeight: 0.45,
  /** Pelvis |x| of a seated rider. */
  seatX: 0.79,
  strapRailX: 0.4,
  strapRailY: 1.98,
  doorFront: -2.75,
  doorBack: -1.93,
  /** Road surface below the cabin floor. */
  road: -0.75,
} as const;

export const KERB_SEATS_Z = [-1.52, -0.96, -0.4, 0.17, 0.74, 1.31, 1.88, 2.45] as const;
export const OWN_SEATS_Z = [-1.9, -1.3, -0.72, 0.88, 1.45, 2.0, 2.52] as const;

/** Where the player sits. */
export const VIEWER = { x: -0.68, y: 1.23, z: 0.1 } as const;

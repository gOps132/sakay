import { clamp } from '../engine/Spring';
import { MOODS, type LabSettings, type MoodId } from '../scene/Atmosphere';
import type { PainterlySettings } from '../shaders/painterly';

export const LAB_STORAGE_KEY = 'sakay:lab-settings:v1';

export interface StoredLabSettings {
  painterly?: Partial<PainterlySettings>;
  cadence?: {
    cabinFps?: number;
    exteriorFps?: number;
  };
  atmosphere?: Partial<LabSettings>;
  mood?: MoodId;
  street?: {
    traffic?: number;
    crowd?: number;
  };
  mix?: {
    master?: number;
    ambience?: number;
    musicOn?: boolean;
    ambienceOn?: boolean;
  };
  analog?: boolean;
}

const PAINTERLY_RANGES: Record<keyof PainterlySettings, readonly [number, number, boolean?]> = {
  strength: [0, 1],
  brush: [0, 1],
  impasto: [0, 1],
  exteriorBrush: [0, 1],
  distanceAbstraction: [0, 1],
  pigmentGrouping: [0, 1],
  abstractionStart: [4, 45, true],
  abstractionFar: [15, 90, true],
  perspective: [0, 1],
  silhouette: [0, 1],
  edgeSoftness: [0, 1],
};

const ATMOSPHERE_RANGES: Record<keyof LabSettings, readonly [number, number]> = {
  sunElevation: [2, 45],
  sunAzimuth: [0, 360],
  scatter: [0, 2],
  bloom: [0, 2],
  astigmatism: [0, 2],
  haze: [0, 2.5],
  grain: [0, 1],
  cruiseSpeed: [8, 55],
  suspensionSway: [0, 2.5],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNumber(raw: unknown, min: number, max: number, round = false): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const clamped = clamp(raw, min, max);
  return round ? Math.round(clamped) : clamped;
}

function readBoolean(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined;
}

/** Reads, validates, and clamps persisted Atmosphere Lab settings. Safe in private/restricted storage modes. */
export function loadLabSettings(): StoredLabSettings | null {
  try {
    const raw = window.localStorage.getItem(LAB_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;

    const result: StoredLabSettings = {};

    if (isRecord(parsed.painterly)) {
      const p: Partial<PainterlySettings> = {};
      let hasAny = false;
      for (const key of Object.keys(PAINTERLY_RANGES) as (keyof PainterlySettings)[]) {
        const [min, max, round] = PAINTERLY_RANGES[key];
        const v = readNumber(parsed.painterly[key], min, max, round);
        if (v !== undefined) {
          p[key] = v;
          hasAny = true;
        }
      }
      if (hasAny) result.painterly = p;
    }

    if (isRecord(parsed.cadence)) {
      const cabinFps = readNumber(parsed.cadence.cabinFps, 6, 60, true);
      const exteriorFps = readNumber(parsed.cadence.exteriorFps, 4, 60, true);
      if (cabinFps !== undefined || exteriorFps !== undefined) {
        result.cadence = {
          ...(cabinFps !== undefined ? { cabinFps } : {}),
          ...(exteriorFps !== undefined ? { exteriorFps } : {}),
        };
      }
    }

    if (typeof parsed.mood === 'string' && parsed.mood in MOODS) {
      result.mood = parsed.mood as MoodId;
    }

    if (isRecord(parsed.atmosphere)) {
      const a: Partial<LabSettings> = {};
      let hasAny = false;
      for (const key of Object.keys(ATMOSPHERE_RANGES) as (keyof LabSettings)[]) {
        const [min, max] = ATMOSPHERE_RANGES[key];
        const v = readNumber(parsed.atmosphere[key], min, max);
        if (v !== undefined) {
          a[key] = v;
          hasAny = true;
        }
      }
      if (hasAny) result.atmosphere = a;
    }

    if (isRecord(parsed.street)) {
      const traffic = readNumber(parsed.street.traffic, 0, 2);
      const crowd = readNumber(parsed.street.crowd, 0, 2);
      if (traffic !== undefined || crowd !== undefined) {
        result.street = {
          ...(traffic !== undefined ? { traffic } : {}),
          ...(crowd !== undefined ? { crowd } : {}),
        };
      }
    }

    if (isRecord(parsed.mix)) {
      const master = readNumber(parsed.mix.master, 0, 1);
      const ambience = readNumber(parsed.mix.ambience, 0, 1);
      const musicOn = readBoolean(parsed.mix.musicOn);
      const ambienceOn = readBoolean(parsed.mix.ambienceOn);
      if (master !== undefined || ambience !== undefined || musicOn !== undefined || ambienceOn !== undefined) {
        result.mix = {
          ...(master !== undefined ? { master } : {}),
          ...(ambience !== undefined ? { ambience } : {}),
          ...(musicOn !== undefined ? { musicOn } : {}),
          ...(ambienceOn !== undefined ? { ambienceOn } : {}),
        };
      }
    }

    const analog = readBoolean(parsed.analog);
    if (analog !== undefined) result.analog = analog;

    return Object.keys(result).length > 0 ? result : null;
  } catch {
    return null;
  }
}

export function saveLabSettings(settings: StoredLabSettings): void {
  try {
    window.localStorage.setItem(LAB_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore quota / private-browsing storage errors.
  }
}

export function clearLabSettings(): void {
  try {
    window.localStorage.removeItem(LAB_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

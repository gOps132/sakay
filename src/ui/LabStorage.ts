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

export interface ParsedUrlLabSettings extends StoredLabSettings {
  /** Legacy/shorthand `?fps=` override (`0` = uncapped, or `6..60`). Explicit `cabinFps`/`exteriorFps` take precedence. */
  fps?: number;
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

function parseQueryNumber(raw: string, min: number, max: number, round = false): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  const clamped = clamp(parsed, min, max);
  return round ? Math.round(clamped) : clamped;
}

function parseQueryBoolean(raw: string): boolean | undefined {
  const s = raw.trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return true;
  if (s === '0' || s === 'false' || s === 'off' || s === 'no') return false;
  return undefined;
}

function parsePainterlyStrength(raw: string): number | undefined {
  const s = raw.trim().toLowerCase();
  if (s === '') return undefined;
  if (s === 'off' || s === 'false') return 0;
  if (s === 'on' || s === 'true') return 1;
  return parseQueryNumber(s, 0, 1);
}

function parseFpsParam(raw: string): number | undefined {
  const s = raw.trim().toLowerCase();
  if (s === '') return undefined;
  if (s === 'uncapped' || s === '0') return 0;
  return parseQueryNumber(s, 6, 60, true);
}

function lastValid<T>(params: URLSearchParams, key: string, parse: (raw: string) => T | undefined): T | undefined {
  const values = params.getAll(key);
  for (let i = values.length - 1; i >= 0; i--) {
    const parsed = parse(values[i]!);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

/**
 * Forgiving URL query-parameter parser for Atmosphere Lab settings.
 * Accepts parameters in any order, clamps valid numeric ranges, and silently
 * discards unknown, empty, or malformed values without throwing.
 */
export function parseLabSettingsFromUrl(search: string = window.location.search): ParsedUrlLabSettings | null {
  try {
    if (!search || search === '?') return null;
    const params = new URLSearchParams(search);
    const result: ParsedUrlLabSettings = {};

    const painterly: Partial<PainterlySettings> = {};
    let hasPainterly = false;
    for (const key of Object.keys(PAINTERLY_RANGES) as (keyof PainterlySettings)[]) {
      const [min, max, round] = PAINTERLY_RANGES[key];
      const value =
        key === 'strength'
          ? (lastValid(params, 'painterly', parsePainterlyStrength) ??
              lastValid(params, 'strength', (raw) => parseQueryNumber(raw, min, max, round)))
          : lastValid(params, key, (raw) => parseQueryNumber(raw, min, max, round));
      if (value !== undefined) {
        painterly[key] = value;
        hasPainterly = true;
      }
    }
    if (hasPainterly) result.painterly = painterly;

    const fps = lastValid(params, 'fps', parseFpsParam);
    if (fps !== undefined) result.fps = fps;

    const cabinFps = lastValid(params, 'cabinFps', (raw) => parseQueryNumber(raw, 6, 60, true));
    const exteriorFps = lastValid(params, 'exteriorFps', (raw) => parseQueryNumber(raw, 4, 60, true));
    if (cabinFps !== undefined || exteriorFps !== undefined) {
      result.cadence = {
        ...(cabinFps !== undefined ? { cabinFps } : {}),
        ...(exteriorFps !== undefined ? { exteriorFps } : {}),
      };
    }

    const mood = lastValid(params, 'mood', (raw) => {
      const candidate = raw.trim().toLowerCase();
      return candidate in MOODS ? (candidate as MoodId) : undefined;
    });
    if (mood !== undefined) result.mood = mood;

    const atmosphere: Partial<LabSettings> = {};
    let hasAtmosphere = false;
    for (const key of Object.keys(ATMOSPHERE_RANGES) as (keyof LabSettings)[]) {
      const [min, max] = ATMOSPHERE_RANGES[key];
      const value = lastValid(params, key, (raw) => parseQueryNumber(raw, min, max));
      if (value !== undefined) {
        atmosphere[key] = value;
        hasAtmosphere = true;
      }
    }
    if (hasAtmosphere) result.atmosphere = atmosphere;

    const traffic = lastValid(params, 'traffic', (raw) => parseQueryNumber(raw, 0, 2));
    const crowd = lastValid(params, 'crowd', (raw) => parseQueryNumber(raw, 0, 2));
    if (traffic !== undefined || crowd !== undefined) {
      result.street = {
        ...(traffic !== undefined ? { traffic } : {}),
        ...(crowd !== undefined ? { crowd } : {}),
      };
    }

    const master = lastValid(params, 'master', (raw) => parseQueryNumber(raw, 0, 1));
    const ambience = lastValid(params, 'ambience', (raw) => parseQueryNumber(raw, 0, 1));
    const musicOn = lastValid(params, 'musicOn', parseQueryBoolean);
    const ambienceOn = lastValid(params, 'ambienceOn', parseQueryBoolean);
    if (master !== undefined || ambience !== undefined || musicOn !== undefined || ambienceOn !== undefined) {
      result.mix = {
        ...(master !== undefined ? { master } : {}),
        ...(ambience !== undefined ? { ambience } : {}),
        ...(musicOn !== undefined ? { musicOn } : {}),
        ...(ambienceOn !== undefined ? { ambienceOn } : {}),
      };
    }

    const analog = lastValid(params, 'analog', parseQueryBoolean);
    if (analog !== undefined) result.analog = analog;

    return Object.keys(result).length > 0 ? result : null;
  } catch {
    return null;
  }
}

function formatNumber(value: number, decimals = 2): string {
  return String(Number(value.toFixed(decimals)));
}

/** Builds a clean shareable URL containing the active Atmosphere Lab settings. */
export function buildLabShareUrl(
  settings: StoredLabSettings,
  extras?: { route?: string; seed?: string | null },
  base?: { origin: string; pathname: string },
): string {
  const origin = base?.origin ?? window.location.origin;
  const pathname = base?.pathname ?? window.location.pathname;
  const params = new URLSearchParams();

  if (extras?.route) params.set('route', extras.route);
  if (extras?.seed) params.set('seed', extras.seed);
  if (settings.mood) params.set('mood', settings.mood);
  if (settings.analog !== undefined) params.set('analog', settings.analog ? '1' : '0');

  if (settings.cadence) {
    if (settings.cadence.cabinFps !== undefined && Number.isFinite(settings.cadence.cabinFps)) {
      params.set('cabinFps', String(clamp(Math.round(settings.cadence.cabinFps), 6, 60)));
    }
    if (settings.cadence.exteriorFps !== undefined && Number.isFinite(settings.cadence.exteriorFps)) {
      params.set('exteriorFps', String(clamp(Math.round(settings.cadence.exteriorFps), 4, 60)));
    }
  }

  if (settings.painterly) {
    for (const key of Object.keys(PAINTERLY_RANGES) as (keyof PainterlySettings)[]) {
      const raw = settings.painterly[key];
      if (raw === undefined || !Number.isFinite(raw)) continue;
      const [min, max, round] = PAINTERLY_RANGES[key];
      const clamped = clamp(raw, min, max);
      const paramKey = key === 'strength' ? 'painterly' : key;
      params.set(paramKey, round ? String(Math.round(clamped)) : formatNumber(clamped, 2));
    }
  }

  if (settings.atmosphere) {
    for (const key of Object.keys(ATMOSPHERE_RANGES) as (keyof LabSettings)[]) {
      const raw = settings.atmosphere[key];
      if (raw === undefined || !Number.isFinite(raw)) continue;
      const [min, max] = ATMOSPHERE_RANGES[key];
      params.set(key, formatNumber(clamp(raw, min, max), 2));
    }
  }

  if (settings.street) {
    if (settings.street.traffic !== undefined && Number.isFinite(settings.street.traffic)) {
      params.set('traffic', formatNumber(clamp(settings.street.traffic, 0, 2), 2));
    }
    if (settings.street.crowd !== undefined && Number.isFinite(settings.street.crowd)) {
      params.set('crowd', formatNumber(clamp(settings.street.crowd, 0, 2), 2));
    }
  }

  if (settings.mix) {
    if (settings.mix.master !== undefined && Number.isFinite(settings.mix.master)) {
      params.set('master', formatNumber(clamp(settings.mix.master, 0, 1), 2));
    }
    if (settings.mix.ambience !== undefined && Number.isFinite(settings.mix.ambience)) {
      params.set('ambience', formatNumber(clamp(settings.mix.ambience, 0, 1), 2));
    }
    if (settings.mix.musicOn !== undefined) {
      params.set('musicOn', settings.mix.musicOn ? '1' : '0');
    }
    if (settings.mix.ambienceOn !== undefined) {
      params.set('ambienceOn', settings.mix.ambienceOn ? '1' : '0');
    }
  }

  const query = params.toString();
  return query ? `${origin}${pathname}?${query}` : `${origin}${pathname}`;
}

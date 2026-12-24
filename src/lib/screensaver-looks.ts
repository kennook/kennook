/**
 * Screensaver "looks" — named CSS-filter grades applied over the footage, like
 * the camera filters on a phone. Purely a visual layer: each look is a CSS
 * `filter` string composited on the GPU, so it costs nothing at runtime (no
 * canvas, no re-encoding, the media is never touched).
 *
 * `soften` is the historical default — the understated dim+blur that makes the
 * footage recede into the background. `off` plays it raw. The rest are color
 * grades; they keep a moderate dim (so it still reads as an ambient screensaver
 * rather than "a video playing") while letting the color come through.
 *
 * This is the single source of truth, shared by the client (which applies the
 * filter) and the server (which only validates the chosen key). Tune the
 * strings to taste — brightness ≈ overall darkness, saturate/hue-rotate shift
 * color, blur softens detail.
 */

import { colorizeFilter, parseColorLook } from './colorize';

/** A custom color from the wheel: `color:<hue 0–359>:<saturation 0–100>[:soft]`. */
export { colorLookKey, parseColorLook, type ColorizeStyle } from './colorize';

export interface ScreensaverLook {
  key: string;
  label: string;
  /** The CSS `filter` value, or null for no filter (raw footage). */
  filter: string | null;
  /** Optional UI grouping label (renders as an <optgroup> in the picker). */
  group?: string;
}

const CLASSIC = 'Classic';

/*
 * Colorize looks (any hue, soft or vivid) are not listed here: they're
 * picked on the admin color wheel and stored as `color:<hue>:<sat>[:soft]`,
 * with the filter solved per color by src/lib/colorize.ts. The fixed
 * Colorize presets that used to live here (`tint-*`, `vivid-*`) are mapped
 * onto wheel colors by LEGACY_ALIASES, so a saved preset keeps working.
 */
export const SCREENSAVER_LOOKS: readonly ScreensaverLook[] = [
  { key: 'soften', label: 'Soften (default)', filter: 'brightness(0.2) contrast(1) saturate(0.8) blur(4px)', group: CLASSIC },
  { key: 'off', label: 'Off — full brightness', filter: null, group: CLASSIC },
  { key: 'noir', label: 'Noir — black & white', filter: 'brightness(0.55) grayscale(1) contrast(1.05)', group: CLASSIC },
  { key: 'sepia', label: 'Sepia — vintage', filter: 'brightness(0.6) sepia(0.75) saturate(1.2)', group: CLASSIC },
  { key: 'vivid', label: 'Vivid — punchy color', filter: 'brightness(0.6) saturate(1.7) contrast(1.05)', group: CLASSIC },
  { key: 'cool', label: 'Cool — icy blue', filter: 'brightness(0.55) saturate(1.3) hue-rotate(-25deg)', group: CLASSIC },
  { key: 'warm', label: 'Warm — golden', filter: 'brightness(0.6) sepia(0.35) saturate(1.4) hue-rotate(-8deg)', group: CLASSIC },
  { key: 'dream', label: 'Dream — soft glow', filter: 'brightness(0.65) blur(2px) saturate(1.3)', group: CLASSIC },
  { key: 'night', label: 'Night — inverted', filter: 'brightness(0.5) invert(1) hue-rotate(180deg) saturate(0.9)', group: CLASSIC },
] as const;

/** The default look when nothing is stored (matches the old soften-on default). */
export const DEFAULT_SCREENSAVER_LOOK = 'soften';

export const SCREENSAVER_LOOK_KEYS: readonly string[] = SCREENSAVER_LOOKS.map((l) => l.key);

const LOOK_BY_KEY = new Map(SCREENSAVER_LOOKS.map((l) => [l.key, l]));

/** Retired Colorize presets → the equivalent wheel color (their measured
 *  midtone hue/saturation). */
const LEGACY_ALIASES: Record<string, string> = {
  'tint-sepia': 'color:39:58:soft',
  'tint-gold': 'color:40:93:soft',
  'tint-rose': 'color:14:91:soft',
  'tint-magenta': 'color:337:67:soft',
  'tint-violet': 'color:279:56:soft',
  'tint-cool': 'color:215:80:soft',
  'tint-teal': 'color:194:87:soft',
  'tint-emerald': 'color:154:78:soft',
  'vivid-gold': 'color:40:95',
  'vivid-rose': 'color:14:95',
  'vivid-magenta': 'color:337:95',
  'vivid-violet': 'color:279:95',
  'vivid-cool': 'color:215:95',
  'vivid-teal': 'color:194:95',
  'vivid-emerald': 'color:154:95',
};

/** Resolve a retired preset key to its wheel color; other keys pass through. */
export function canonicalLook(key: string): string {
  return LEGACY_ALIASES[key] ?? key;
}

export function isScreensaverLook(key: string): boolean {
  const k = canonicalLook(key);
  return LOOK_BY_KEY.has(k) || parseColorLook(k) !== null;
}

/** The CSS `filter` for a look key, or null (no filter) for `off` / unknown. */
export function lookFilter(key: string | null | undefined): string | null {
  if (!key) return null;
  const k = canonicalLook(key);
  const custom = parseColorLook(k);
  if (custom) return colorizeFilter(custom.hue, custom.saturation, custom.style);
  return LOOK_BY_KEY.get(k)?.filter ?? null;
}

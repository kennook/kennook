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

/** A custom color from the wheel: `color:<hue 0–359>:<saturation 0–100>`. */
export { colorLookKey, parseColorLook } from './colorize';

export interface ScreensaverLook {
  key: string;
  label: string;
  /** The CSS `filter` value, or null for no filter (raw footage). */
  filter: string | null;
  /** Optional UI grouping label (renders as an <optgroup> in the picker). */
  group?: string;
}

const CLASSIC = 'Classic';
const TINT = 'Colorize (grayscale → tint)';
const VIVID = 'Colorize — vivid';

/*
 * The "Colorize" set uses the proper colorize pipeline instead of layering a
 * tint over the footage's own colors: `grayscale(1) sepia(1)` first flattens
 * every clip to the SAME neutral monochrome base (sepia gives a single known
 * hue, ~40°), and only then does `hue-rotate(θ)` swing that one hue to the
 * target and `saturate(x)` set its intensity. Because the input to hue-rotate
 * is already single-hue, the result is predictable and identical across clips —
 * unlike the Classic color grades, where hue-rotate/sepia multiply whatever
 * colors the source already had (so each clip came out differently).
 *
 * To retint: θ ≈ targetHue − 40. To brighten/dim: the brightness() term.
 *
 * The "vivid" set is the same pipeline pushed to ~90% saturation, with two
 * changes. brightness() moves BEFORE sepia, so highlights no longer clip and
 * wash out to beige. And saturate()/brightness() are tuned per hue, because
 * CSS hue-rotate is a linear approximation that gives some hues far less chroma
 * than others: gold/teal/green saturate at ~3.5–4×, while blue/pink/purple need
 * 6–8×. The values were fitted numerically against the spec's filter matrices
 * so each preset reads about equally saturated and about as dim as its
 * standard counterpart. Purple and pink highlights drift toward magenta,
 * because the hue-rotate matrix pulls them that way.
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

  // Colorize set — grayscale base, then a single tint hue painted on top.
  { key: 'tint-sepia', label: 'Sepia — true vintage', filter: 'grayscale(1) sepia(0.85) saturate(1.5) brightness(0.6) contrast(1.05)', group: TINT },
  { key: 'tint-gold', label: 'Gold — warm amber', filter: 'grayscale(1) sepia(1) hue-rotate(2deg) saturate(2) brightness(0.62) contrast(1.05)', group: TINT },
  { key: 'tint-rose', label: 'Rose — warm red', filter: 'grayscale(1) sepia(1) hue-rotate(-32deg) saturate(2.4) brightness(0.6) contrast(1.05)', group: TINT },
  { key: 'tint-magenta', label: 'Magenta — hot pink', filter: 'grayscale(1) sepia(1) hue-rotate(285deg) saturate(2) brightness(0.6) contrast(1.05)', group: TINT },
  { key: 'tint-violet', label: 'Violet — purple', filter: 'grayscale(1) sepia(1) hue-rotate(235deg) saturate(1.9) brightness(0.56) contrast(1.05)', group: TINT },
  { key: 'tint-cool', label: 'Cool — icy blue', filter: 'grayscale(1) sepia(1) hue-rotate(175deg) saturate(2.1) brightness(0.56) contrast(1.05)', group: TINT },
  { key: 'tint-teal', label: 'Teal — cyan', filter: 'grayscale(1) sepia(1) hue-rotate(148deg) saturate(1.9) brightness(0.58) contrast(1.05)', group: TINT },
  { key: 'tint-emerald', label: 'Emerald — green', filter: 'grayscale(1) sepia(1) hue-rotate(102deg) saturate(1.7) brightness(0.58) contrast(1.05)', group: TINT },

  // Vivid colorize — same hues, ~90% saturation (see note above).
  { key: 'vivid-gold', label: 'Gold — vivid', filter: 'grayscale(1) brightness(0.62) sepia(1) hue-rotate(2deg) saturate(3.7) contrast(1.05)', group: VIVID },
  { key: 'vivid-rose', label: 'Rose — vivid', filter: 'grayscale(1) brightness(0.6) sepia(1) hue-rotate(-32deg) saturate(6) contrast(1.05)', group: VIVID },
  { key: 'vivid-magenta', label: 'Magenta — vivid', filter: 'grayscale(1) brightness(0.6) sepia(1) hue-rotate(285deg) saturate(6.3) contrast(1.05)', group: VIVID },
  { key: 'vivid-violet', label: 'Violet — vivid', filter: 'grayscale(1) brightness(0.56) sepia(1) hue-rotate(235deg) saturate(7.8) contrast(1.05)', group: VIVID },
  { key: 'vivid-cool', label: 'Blue — vivid', filter: 'grayscale(1) brightness(0.56) sepia(1) hue-rotate(175deg) saturate(6.2) contrast(1.05)', group: VIVID },
  { key: 'vivid-teal', label: 'Teal — vivid', filter: 'grayscale(1) brightness(0.58) sepia(1) hue-rotate(148deg) saturate(4) contrast(1.05)', group: VIVID },
  { key: 'vivid-emerald', label: 'Emerald — vivid', filter: 'grayscale(1) brightness(0.58) sepia(1) hue-rotate(102deg) saturate(3.5) contrast(1.05)', group: VIVID },
] as const;

/** The default look when nothing is stored (matches the old soften-on default). */
export const DEFAULT_SCREENSAVER_LOOK = 'soften';

export const SCREENSAVER_LOOK_KEYS: readonly string[] = SCREENSAVER_LOOKS.map((l) => l.key);

const LOOK_BY_KEY = new Map(SCREENSAVER_LOOKS.map((l) => [l.key, l]));

export function isScreensaverLook(key: string): boolean {
  return LOOK_BY_KEY.has(key) || parseColorLook(key) !== null;
}

/** The CSS `filter` for a look key, or null (no filter) for `off` / unknown. */
export function lookFilter(key: string | null | undefined): string | null {
  if (!key) return null;
  const custom = parseColorLook(key);
  if (custom) return colorizeFilter(custom.hue, custom.saturation);
  return LOOK_BY_KEY.get(key)?.filter ?? null;
}

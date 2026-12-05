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

export interface ScreensaverLook {
  key: string;
  label: string;
  /** The CSS `filter` value, or null for no filter (raw footage). */
  filter: string | null;
}

export const SCREENSAVER_LOOKS: readonly ScreensaverLook[] = [
  { key: 'soften', label: 'Soften (default)', filter: 'brightness(0.2) contrast(1) saturate(0.8) blur(4px)' },
  { key: 'off', label: 'Off — full brightness', filter: null },
  { key: 'noir', label: 'Noir — black & white', filter: 'brightness(0.55) grayscale(1) contrast(1.05)' },
  { key: 'sepia', label: 'Sepia — vintage', filter: 'brightness(0.6) sepia(0.75) saturate(1.2)' },
  { key: 'vivid', label: 'Vivid — punchy color', filter: 'brightness(0.6) saturate(1.7) contrast(1.05)' },
  { key: 'cool', label: 'Cool — icy blue', filter: 'brightness(0.55) saturate(1.3) hue-rotate(-25deg)' },
  { key: 'warm', label: 'Warm — golden', filter: 'brightness(0.6) sepia(0.35) saturate(1.4) hue-rotate(-8deg)' },
  { key: 'dream', label: 'Dream — soft glow', filter: 'brightness(0.65) blur(2px) saturate(1.3)' },
  { key: 'night', label: 'Night — inverted', filter: 'brightness(0.5) invert(1) hue-rotate(180deg) saturate(0.9)' },
] as const;

/** The default look when nothing is stored (matches the old soften-on default). */
export const DEFAULT_SCREENSAVER_LOOK = 'soften';

export const SCREENSAVER_LOOK_KEYS: readonly string[] = SCREENSAVER_LOOKS.map((l) => l.key);

const LOOK_BY_KEY = new Map(SCREENSAVER_LOOKS.map((l) => [l.key, l]));

export function isScreensaverLook(key: string): boolean {
  return LOOK_BY_KEY.has(key);
}

/** The CSS `filter` for a look key, or null (no filter) for `off` / unknown. */
export function lookFilter(key: string | null | undefined): string | null {
  if (!key) return null;
  return LOOK_BY_KEY.get(key)?.filter ?? null;
}

/**
 * Colorize any hue: turns (hue, saturation) into a CSS `filter` chain that
 * tints the screensaver footage that color, at a constant ambient dimness.
 *
 * The chain is the same one the named Colorize looks use:
 *
 *   grayscale(1) brightness(b) sepia(1) hue-rotate(r) saturate(s) contrast(1.05)
 *
 * The browser's hue-rotate is a linear approximation, so a single fixed recipe
 * doesn't work for every hue. Some hues come out far less saturated than others
 * (gold saturates at ~3.5×, violet needs ~8×), the resulting hue drifts from
 * the rotation angle, and the brightness shifts. Instead of a hand-tuned table,
 * `colorizeFilter` solves for r, s and b numerically against the spec's filter
 * matrices (Filter Effects Level 1). It's pure arithmetic on a mid-gray pixel,
 * memoised per (hue, sat), and runs in well under a millisecond, so one
 * algorithm covers all 360 hues × 101 saturations with no tables.
 */

type Vec = [number, number, number];
type Mat = [Vec, Vec, Vec];

const apply = (m: Mat, v: Vec): Vec => [
  m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
  m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
  m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
];
const clamp = (v: Vec): Vec => [
  Math.min(1, Math.max(0, v[0])),
  Math.min(1, Math.max(0, v[1])),
  Math.min(1, Math.max(0, v[2])),
];

const SEPIA: Mat = [
  [0.393, 0.769, 0.189],
  [0.349, 0.686, 0.168],
  [0.272, 0.534, 0.131],
];
const saturateM = (s: number): Mat => [
  [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
  [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
  [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s],
];
const hueM = (deg: number): Mat => {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [
    [0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928],
    [0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283],
    [0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072],
  ];
};

/**
 * Two styles, differing only in where the dimming happens:
 *   - vivid: brightness() BEFORE sepia — nothing clips, so colour holds all
 *     the way into the highlights (~95% midtone saturation at full strength).
 *   - soft:  brightness() AFTER the tint (the original Colorize looks) —
 *     sepia clips the highlights to near-white first, so they fade toward
 *     neutral; full strength ≈ 45% midtone saturation. Gentler, more muted.
 */
export type ColorizeStyle = 'vivid' | 'soft';

/** Midtone saturation that "100%" maps to, per style (see solveColorize). */
const MAX_MID_SAT: Record<ColorizeStyle, number> = { vivid: 0.95, soft: 0.45 };

const contrast = (v: Vec): Vec =>
  clamp([(v[0] - 0.5) * 1.05 + 0.5, (v[1] - 0.5) * 1.05 + 0.5, (v[2] - 0.5) * 1.05 + 0.5]);
const scale = (v: Vec, b: number): Vec => clamp([v[0] * b, v[1] * b, v[2] * b]);

/** Run the chain on a neutral gray input (grayscale(1) of gray is itself). */
function simulate(style: ColorizeStyle, gray: number, b: number, rot: number, s: number): Vec {
  let v: Vec = [gray, gray, gray];
  if (style === 'vivid') v = scale(v, b);
  v = clamp(apply(SEPIA, v));
  v = clamp(apply(hueM(rot), v));
  v = clamp(apply(saturateM(s), v));
  if (style === 'soft') v = scale(v, b);
  return contrast(v);
}

const luminance = (v: Vec) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];

/** HSL hue (degrees) and saturation (0–1) of an RGB triple. */
function hueSat(v: Vec): { h: number; s: number } {
  const max = Math.max(...v);
  const min = Math.min(...v);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0 };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === v[0]) h = ((v[1] - v[2]) / d) % 6;
  else if (max === v[1]) h = (v[2] - v[0]) / d + 2;
  else h = (v[0] - v[1]) / d + 4;
  return { h: (h * 60 + 360) % 360, s };
}

const angleDiff = (a: number, b: number) => ((a - b + 540) % 360) - 180;

/** Mid-gray luminance the original tints land on, so every color is as dim. */
const TARGET_Y = 0.35;
const PROBE = 0.5;
/** sepia's own hue (~40°): hue-rotate(θ) lands near 40+θ before correction. */
const SEPIA_HUE = 40;

export interface ColorizeParams { rot: number; sat: number; bright: number }

/** Brightness that puts the mid-gray probe at TARGET_Y (monotonic → bisection). */
function solveBrightness(style: ColorizeStyle, rot: number, s: number): number {
  let lo = 0.1;
  let hi = 1.5;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    if (luminance(simulate(style, PROBE, mid, rot, s)) < TARGET_Y) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** saturate() that hits the target HSL saturation at mid-gray (bisection). */
function solveSaturate(style: ColorizeStyle, rot: number, target: number): { s: number; b: number } {
  let lo = 0;
  let hi = 12;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    const b = solveBrightness(style, rot, mid);
    if (hueSat(simulate(style, PROBE, b, rot, mid)).s < target) lo = mid;
    else hi = mid;
  }
  const s = (lo + hi) / 2;
  return { s, b: solveBrightness(style, rot, s) };
}

const cache = new Map<string, ColorizeParams>();

/**
 * Solve the chain for a target hue (0–359°) and strength (0–100: the share of
 * the style's maximum midtone saturation).
 */
export function solveColorize(
  hue: number, saturation: number, style: ColorizeStyle = 'vivid',
): ColorizeParams {
  const key = `${style}:${hue}:${saturation}`;
  const hit = cache.get(key);
  if (hit) return hit;
  // Vivid tops out at 95%: past ~97% the per-step clamping snaps hues to the
  // nearest primary/secondary, while ≤97% every hue lands within 0.5°.
  let target = (Math.min(Math.max(saturation, 0), 100) / 100) * MAX_MID_SAT[style];
  let rot = hue - SEPIA_HUE;
  let sol = solveSaturate(style, rot, target);
  // Correct the hue: hue-rotate isn't exact, so nudge the angle until the
  // probe's resulting hue matches the target (converges in a few passes).
  // Some hue/strength pairs are out of reach (soft blue-violet at full
  // strength: clipping leaves no headroom). Then back the strength off a
  // little and retry, so the hue stays true at a bit less intensity.
  for (let attempt = 0; attempt < 12 && target > 0.02; attempt++) {
    let err = 0;
    for (let i = 0; i < 4; i++) {
      err = angleDiff(hue, hueSat(simulate(style, PROBE, sol.b, rot, sol.s)).h);
      if (Math.abs(err) < 0.5) break;
      rot += err;
      sol = solveSaturate(style, rot, target);
    }
    if (Math.abs(err) < 1.5) break;
    target *= 0.93;
    rot = hue - SEPIA_HUE;
    sol = solveSaturate(style, rot, target);
  }
  const out = { rot, sat: sol.s, bright: sol.b };
  cache.set(key, out);
  return out;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** CSS filter for a custom colorize look. */
export function colorizeFilter(hue: number, saturation: number, style: ColorizeStyle = 'vivid'): string {
  if (saturation <= 0) {
    // Pure monochrome at the same dimness (no sepia cast).
    return `grayscale(1) brightness(${r2(TARGET_Y / PROBE)}) contrast(1.05)`;
  }
  const p = solveColorize(hue, saturation, style);
  const tint = `sepia(1) hue-rotate(${Math.round(p.rot)}deg) saturate(${r2(p.sat)})`;
  const dim = `brightness(${r2(p.bright)})`;
  return style === 'vivid'
    ? `grayscale(1) ${dim} ${tint} contrast(1.05)`
    : `grayscale(1) ${tint} ${dim} contrast(1.05)`;
}

// ─── Look key encoding ───────────────────────────────────────────────────────
// A custom color is stored as the look key `color:<hue>:<saturation>` (vivid)
// or `color:<hue>:<saturation>:soft`, so it rides the existing
// screensaver.look setting, validation and sync unchanged.

export interface ColorLook { hue: number; saturation: number; style: ColorizeStyle }

const COLOR_KEY = /^color:(\d{1,3}):(\d{1,3})(?::(soft))?$/;

export function parseColorLook(key: string): ColorLook | null {
  const m = COLOR_KEY.exec(key);
  if (!m) return null;
  const hue = Number(m[1]);
  const saturation = Number(m[2]);
  if (hue > 359 || saturation > 100) return null;
  return { hue, saturation, style: m[3] === 'soft' ? 'soft' : 'vivid' };
}

export function colorLookKey(hue: number, saturation: number, style: ColorizeStyle = 'vivid'): string {
  const h = ((Math.round(hue) % 360) + 360) % 360;
  const s = Math.min(Math.max(Math.round(saturation), 0), 100);
  return `color:${h}:${s}${style === 'soft' ? ':soft' : ''}`;
}

/** Sanity accessor for tests/tools: the simulated midtone of a look. */
export function simulateMidtone(
  hue: number, saturation: number, style: ColorizeStyle = 'vivid',
): { h: number; s: number; y: number } {
  const p = solveColorize(hue, saturation, style);
  const v = simulate(style, PROBE, p.bright, p.rot, p.sat);
  return { ...hueSat(v), y: luminance(v) };
}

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

/** Run the chain on a neutral gray input (grayscale(1) of gray is itself). */
function simulate(gray: number, b: number, rot: number, s: number): Vec {
  let v: Vec = clamp([gray * b, gray * b, gray * b]);
  v = clamp(apply(SEPIA, v));
  v = clamp(apply(hueM(rot), v));
  v = clamp(apply(saturateM(s), v));
  return clamp([(v[0] - 0.5) * 1.05 + 0.5, (v[1] - 0.5) * 1.05 + 0.5, (v[2] - 0.5) * 1.05 + 0.5]);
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

/** Mid-gray luminance the named tints land on, so a custom color is as dim. */
const TARGET_Y = 0.35;
const PROBE = 0.5;
/** sepia's own hue (~40°): hue-rotate(θ) lands near 40+θ before correction. */
const SEPIA_HUE = 40;
/** Midtone saturation that "100%" maps to (see solveColorize). */
const MAX_MID_SAT = 0.95;

export interface ColorizeParams { rot: number; sat: number; bright: number }

/** Brightness that puts the mid-gray probe at TARGET_Y (monotonic → bisection). */
function solveBrightness(rot: number, s: number): number {
  let lo = 0.1;
  let hi = 1.5;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    if (luminance(simulate(PROBE, mid, rot, s)) < TARGET_Y) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** saturate() that hits the target HSL saturation at mid-gray (bisection). */
function solveSaturate(rot: number, target: number): { s: number; b: number } {
  let lo = 0;
  let hi = 12;
  let b = solveBrightness(rot, hi);
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    b = solveBrightness(rot, mid);
    if (hueSat(simulate(PROBE, b, rot, mid)).s < target) lo = mid;
    else hi = mid;
  }
  const s = (lo + hi) / 2;
  return { s, b: solveBrightness(rot, s) };
}

const cache = new Map<string, ColorizeParams>();

/**
 * Solve the chain for a target hue (0–359°) and saturation (0–100, the HSL
 * saturation the footage's midtones end up at).
 */
export function solveColorize(hue: number, saturation: number): ColorizeParams {
  const key = `${hue}:${saturation}`;
  const hit = cache.get(key);
  if (hit) return hit;
  // 100% maps to 95% HSL saturation: past ~97% the per-step clamping snaps
  // hues to the nearest primary/secondary, while ≤97% every hue lands within
  // 0.5° of the target.
  const target = (Math.min(Math.max(saturation, 0), 100) / 100) * MAX_MID_SAT;
  let rot = hue - SEPIA_HUE;
  let sol = solveSaturate(rot, target);
  // Correct the hue: hue-rotate isn't exact, so nudge the angle until the
  // probe's resulting hue matches the target (converges in a few passes).
  if (target > 0.02) {
    for (let i = 0; i < 4; i++) {
      const got = hueSat(simulate(PROBE, sol.b, rot, sol.s)).h;
      const err = angleDiff(hue, got);
      if (Math.abs(err) < 0.5) break;
      rot += err;
      sol = solveSaturate(rot, target);
    }
  }
  const out = { rot, sat: sol.s, bright: sol.b };
  cache.set(key, out);
  return out;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** CSS filter for a custom colorize look. */
export function colorizeFilter(hue: number, saturation: number): string {
  if (saturation <= 0) {
    // Pure monochrome at the same dimness (no sepia cast).
    return `grayscale(1) brightness(${r2(TARGET_Y / PROBE)}) contrast(1.05)`;
  }
  const p = solveColorize(hue, saturation);
  return `grayscale(1) brightness(${r2(p.bright)}) sepia(1) hue-rotate(${Math.round(p.rot)}deg) ` +
    `saturate(${r2(p.sat)}) contrast(1.05)`;
}

// ─── Look key encoding ───────────────────────────────────────────────────────
// A custom color is stored as the look key `color:<hue>:<saturation>`, so it
// rides the existing screensaver.look setting, validation and sync unchanged.

const COLOR_KEY = /^color:(\d{1,3}):(\d{1,3})$/;

export function parseColorLook(key: string): { hue: number; saturation: number } | null {
  const m = COLOR_KEY.exec(key);
  if (!m) return null;
  const hue = Number(m[1]);
  const saturation = Number(m[2]);
  if (hue > 359 || saturation > 100) return null;
  return { hue, saturation };
}

export function colorLookKey(hue: number, saturation: number): string {
  const h = ((Math.round(hue) % 360) + 360) % 360;
  const s = Math.min(Math.max(Math.round(saturation), 0), 100);
  return `color:${h}:${s}`;
}

/** Sanity accessor for tests/tools: the simulated midtone of a look. */
export function simulateMidtone(hue: number, saturation: number): { h: number; s: number; y: number } {
  const p = solveColorize(hue, saturation);
  const v = simulate(PROBE, p.bright, p.rot, p.sat);
  return { ...hueSat(v), y: luminance(v) };
}

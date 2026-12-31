'use client';

import { useEffect, useRef, useSyncExternalStore } from 'react';

// ─── Registry ──────────────────────────────────────────────────────────────

export type ShortcutCategory = 'navigation' | 'viewer' | 'video' | 'global';

export interface ShortcutDef {
  id: string;
  label: string;
  category: ShortcutCategory;
  defaultKeys: string[]; // matched against KeyboardEvent.key
  description?: string;
  /**
   * True if this shortcut supports tap-vs-hold semantics (e.g. ←/→ where tap
   * navigates and hold scrubs). Documented here for the help UI; behavior is
   * driven by useTapOrHold() at the call site.
   */
  holdable?: boolean;
}

export const SHORTCUTS: readonly ShortcutDef[] = [
  // Navigation
  {
    id: 'nav.prevItem',
    label: 'Previous item',
    category: 'navigation',
    defaultKeys: ['Shift+ArrowLeft', 'ArrowUp', 'j', 'J'],
    description: 'Plain ←/→ stay video seek',
  },
  {
    id: 'nav.nextItem',
    label: 'Next item',
    category: 'navigation',
    defaultKeys: ['Shift+ArrowRight', 'ArrowDown', 'k', 'K'],
  },

  // Viewer
  { id: 'viewer.close',      label: 'Close',                   category: 'viewer', defaultKeys: ['Escape'] },
  { id: 'viewer.fitToggle',  label: 'Toggle fit / fill',       category: 'viewer', defaultKeys: ['c', 'C'], description: 'Only in maximize mode' },
  { id: 'viewer.zoomIn',     label: 'Zoom in',                 category: 'viewer', defaultKeys: ['+', '='], description: 'Maximize mode only · ranges 100%–400%' },
  { id: 'viewer.zoomOut',    label: 'Zoom out',                category: 'viewer', defaultKeys: ['-', '_'], description: 'Maximize mode only · clamped at 100% (use C for Fit)' },
  { id: 'viewer.like',       label: 'Like (rating +1)',        category: 'viewer', defaultKeys: ['l', 'L'], description: 'Cycles 0 → 5 → 0' },
  { id: 'viewer.dislike',    label: 'Dislike (thumbs-down)',   category: 'viewer', defaultKeys: ['d', 'D'], description: 'Single mutually-exclusive dislike · press again to clear (liking clears it too)' },
  // Set the rating directly. ⌘/Ctrl + digit (plain digits are video seek), so
  // they override the browser's tab-switch ONLY while an item is open. Both
  // Meta (macOS ⌘) and Ctrl (Windows/Linux) are bound for cross-platform parity.
  { id: 'viewer.rate0', label: 'Set rating: none', category: 'viewer', defaultKeys: ['Meta+0', 'Ctrl+0'], description: 'Clear likes to 0 — ⌘/Ctrl+0 (only while viewing an item)' },
  { id: 'viewer.rate1', label: 'Set rating: 1',    category: 'viewer', defaultKeys: ['Meta+1', 'Ctrl+1'], description: 'Set likes directly — ⌘/Ctrl+1…5 (only while viewing an item)' },
  { id: 'viewer.rate2', label: 'Set rating: 2',    category: 'viewer', defaultKeys: ['Meta+2', 'Ctrl+2'] },
  { id: 'viewer.rate3', label: 'Set rating: 3',    category: 'viewer', defaultKeys: ['Meta+3', 'Ctrl+3'] },
  { id: 'viewer.rate4', label: 'Set rating: 4',    category: 'viewer', defaultKeys: ['Meta+4', 'Ctrl+4'] },
  { id: 'viewer.rate5', label: 'Set rating: 5',    category: 'viewer', defaultKeys: ['Meta+5', 'Ctrl+5'] },
  { id: 'viewer.voiceTag',   label: 'Voice-tag (hold)',        category: 'viewer', defaultKeys: ['v', 'V'], description: 'Hold to record; release to auto-tag from speech', holdable: true },
  { id: 'viewer.slideshowSlower', label: 'Slideshow: slow down', category: 'viewer', defaultKeys: [','], description: 'Slideshow mode only · +1s per photo' },
  { id: 'viewer.slideshowFaster', label: 'Slideshow: speed up',  category: 'viewer', defaultKeys: ['.'], description: 'Slideshow mode only · −1s per photo' },
  { id: 'viewer.loopVideo', label: 'Slideshow: loop video', category: 'viewer', defaultKeys: ['r', 'R'], description: 'Slideshow mode only · repeat the current video instead of advancing' },
  { id: 'viewer.reshuffle', label: 'Reshuffle order', category: 'viewer', defaultKeys: ['n'], description: 'Shuffle only · mint a fresh random order, keeping the current item on top' },
  { id: 'viewer.toggleInfo', label: 'Toggle info panel', category: 'viewer', defaultKeys: ['i', 'I'], description: 'Details / tags / bookmarks sidebar' },
  { id: 'viewer.addToPlaylist', label: 'Add to playlist', category: 'viewer', defaultKeys: ['p', 'P'], description: 'Opens the playlist picker — ↑/↓ to choose, Enter to add' },
  { id: 'viewer.addTag', label: 'Add tag', category: 'viewer', defaultKeys: ['t', 'T'], description: 'Opens the tag input; stays open as you add tags — Escape to finish' },
  { id: 'viewer.tagWheel', label: 'Quick tag wheel', category: 'viewer', defaultKeys: ['Meta+Shift+ArrowUp', 'Meta+Shift+ArrowDown'], description: 'Photo/video · spin through your most-used tags and apply one without typing (sibling of the bookmark wheel); ⌘⇧↑/⌘⇧↓ move, Enter applies, Esc cancels' },
  { id: 'viewer.addBookmark', label: 'Add bookmark (tags)', category: 'viewer', defaultKeys: ['b', 'B'], description: 'Video · opens the tag input at the current moment' },
  { id: 'viewer.bookmarkWheel', label: 'Quick bookmark wheel', category: 'viewer', defaultKeys: ['Shift+ArrowUp', 'Shift+ArrowDown'], description: 'Video · open the most-used-tag wheel at the current moment (same as scrolling over the video); ⇧↑/⇧↓ move, Enter saves, Esc cancels' },
  { id: 'viewer.prevBookmark', label: 'Previous bookmark', category: 'viewer', defaultKeys: ['<'], description: 'Video · jump to the bookmark before the current spot (Shift+,)' },
  { id: 'viewer.nextBookmark', label: 'Next bookmark',     category: 'viewer', defaultKeys: ['>'], description: 'Video · jump to the bookmark after the current spot (Shift+.)' },
  { id: 'viewer.trimStart', label: 'Set trim start (in)', category: 'viewer', defaultKeys: ['['], description: 'Video · autoplay starts here' },
  { id: 'viewer.trimEnd', label: 'Set trim stop (out)', category: 'viewer', defaultKeys: [']'], description: 'Video · autoplay stops here' },

  // Video playback
  { id: 'video.playPause',     label: 'Play / pause',          category: 'video', defaultKeys: [' '] },
  { id: 'video.seekBack10',    label: 'Back 10 seconds',       category: 'video', defaultKeys: ['ArrowLeft'] },
  { id: 'video.seekForward10', label: 'Forward 10 seconds',    category: 'video', defaultKeys: ['ArrowRight'] },
  { id: 'video.mute',          label: 'Mute / unmute',         category: 'video', defaultKeys: ['m', 'M'] },
  { id: 'video.volumeUp',      label: 'Volume up',             category: 'video', defaultKeys: ['Alt+ArrowUp'], description: 'Video · +10%; the level is shared by all your devices' },
  { id: 'video.volumeDown',    label: 'Volume down',           category: 'video', defaultKeys: ['Alt+ArrowDown'], description: 'Video · −10%; reaching 0% mutes' },
  { id: 'video.jumpToPercent', label: 'Jump to 0–90%',         category: 'video', defaultKeys: ['0','1','2','3','4','5','6','7','8','9'] },
  { id: 'video.nextTenth',     label: 'Next 10% mark',         category: 'video', defaultKeys: ['Alt+ArrowRight'], description: 'Video · steps forward through 10%, 20%, … 90%' },
  { id: 'video.prevTenth',     label: 'Previous 10% mark',     category: 'video', defaultKeys: ['Alt+ArrowLeft'], description: 'Video · steps back through the 10% marks (press again right after to keep going)' },
  { id: 'video.undoSeek',      label: 'Undo last seek',        category: 'video', defaultKeys: ['u', 'U'], description: 'Jumps back to the position before your last seek (up to 5 steps)' },
  { id: 'video.setClimax',       label: 'Set climax here',       category: 'video', defaultKeys: ['x', 'X'], description: 'Video · marks the current moment as your climax (also the ★ button)' },
  { id: 'video.jumpClimax',      label: 'Jump to climax',        category: 'video', defaultKeys: ['g'], description: 'Video · seeks THIS screen to your climax mark and plays' },
  { id: 'video.broadcastClimax', label: 'Broadcast: all jump to climax', category: 'video', defaultKeys: ['Shift+G'], description: 'Video · every open viewer on your devices jumps to its own climax' },
  { id: 'video.retry',           label: 'Retry playback',        category: 'video', defaultKeys: ['Enter'], description: 'When a video fails to play — reload and try the same source again' },

  // Global
  { id: 'global.help', label: 'Show keyboard shortcuts', category: 'global', defaultKeys: ['?'] },
  { id: 'global.screensaver', label: 'Show screensaver', category: 'global', defaultKeys: ['s', 'S'], description: 'Walk-away mode — any input exits' },
];

const SHORTCUT_BY_ID: Record<string, ShortcutDef> = Object.fromEntries(
  SHORTCUTS.map((s) => [s.id, s]),
);

// ─── Layered overrides: tenant → user → device → default ────────────────────
//
// Bindings resolve through three override tiers, most-specific-wins, with
// lock-down: the narrowest tier that isn't locked from above wins, and any tier
// can LOCK a shortcut to block every tier below it (a locked/any entry may be a
// rebind or "disabled" = empty keys).
//   - tenant / user: maps pushed in from the server (see shortcut-overrides-
//     client.ts), each `{ keys?, locked? }`.
//   - device: this browser's localStorage (`kennook.shortcuts.v1`), keys only —
//     the lowest tier, so it can't lock anything below it.

export interface ShortcutOverride { keys?: string[]; locked?: boolean }
export type ShortcutOverrideMap = Record<string, ShortcutOverride>;
export type OverrideTier = 'tenant' | 'user';

const STORAGE_KEY = 'kennook.shortcuts.v1';
type DeviceBindingMap = Record<string, string[]>;

// Server-fed tiers (populated by the sync provider) + a version + listeners so
// consumers re-resolve live. Device tier is read straight from localStorage.
let tenantOverrides: ShortcutOverrideMap = {};
let userOverrides: ShortcutOverrideMap = {};
let bindingsVersion = 0;
const bindingListeners = new Set<() => void>();

function bumpBindings() {
  bindingsVersion += 1;
  for (const cb of bindingListeners) cb();
}

/** Push the tenant / user override maps in from the server queries. */
export function setTenantOverrides(map: ShortcutOverrideMap) { tenantOverrides = map ?? {}; bumpBindings(); }
export function setUserOverrides(map: ShortcutOverrideMap) { userOverrides = map ?? {}; bumpBindings(); }
export function getTenantOverridesMap(): ShortcutOverrideMap { return tenantOverrides; }
export function getUserOverridesMap(): ShortcutOverrideMap { return userOverrides; }

export function subscribeBindings(cb: () => void): () => void {
  bindingListeners.add(cb);
  return () => { bindingListeners.delete(cb); };
}
export function getBindingsVersion(): number { return bindingsVersion; }

function loadDeviceBindings(): DeviceBindingMap {
  if (typeof window === 'undefined') return {};
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as DeviceBindingMap;
  } catch {
    return {};
  }
}
/** This browser's device-tier overrides (id → keys). For the device editor. */
export function getDeviceBindings(): DeviceBindingMap { return loadDeviceBindings(); }

/** Resolve a shortcut through all tiers. `lockedBy` is the highest tier that
 *  locked it (so editors can grey out rows a higher tier controls). */
export function resolveBinding(id: string): { keys: string[]; lockedBy: OverrideTier | null } {
  let keys = SHORTCUT_BY_ID[id]?.defaultKeys ?? [];
  let lockedBy: OverrideTier | null = null;

  const t = tenantOverrides[id];
  if (t) {
    if (t.keys !== undefined) keys = t.keys;
    if (t.locked) lockedBy = 'tenant';
  }
  if (!lockedBy) {
    const u = userOverrides[id];
    if (u) {
      if (u.keys !== undefined) keys = u.keys;
      if (u.locked) lockedBy = 'user';
    }
  }
  if (!lockedBy) {
    const d = loadDeviceBindings()[id];
    if (d !== undefined) keys = d;
  }
  return { keys, lockedBy };
}

export function getBindings(id: string): string[] {
  return resolveBinding(id).keys;
}

/** Set (or, with `null`, clear) this browser's device-tier override. */
export function setBinding(id: string, keys: string[] | null) {
  if (typeof window === 'undefined') return;
  const device = loadDeviceBindings();
  if (keys === null) delete device[id];
  else device[id] = keys;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(device));
  bumpBindings();
}

export function resetAllBindings() {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(STORAGE_KEY);
  bumpBindings();
}

/** Turn a keydown into a binding string ("Shift+ArrowLeft", "<", "g"). Returns
 *  null for a modifier-only press. Mirrors the registry's convention: a printable
 *  single char already encodes Shift, so Shift is only added for named keys. */
export function eventToBinding(e: KeyboardEvent): string | null {
  const k = e.key;
  if (k === 'Control' || k === 'Shift' || k === 'Alt' || k === 'Meta') return null;
  const parts: string[] = [];
  if (e.metaKey) parts.push('Meta');
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.shiftKey && k.length > 1) parts.push('Shift');
  if (e.altKey) parts.push('Alt');
  parts.push(k);
  return parts.join('+');
}

// Cross-tab device edits (localStorage written in another tab) re-resolve here.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => { if (e.key === STORAGE_KEY) bumpBindings(); });
}

/** Re-render on any override change (tenant/user push, device edit, cross-tab). */
export function useBindingsVersion(): number {
  return useSyncExternalStore(subscribeBindings, getBindingsVersion, () => 0);
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function isTypingTarget(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const isField = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable;
  if (!isField) return false;
  // When the full-screen viewer is open, ONE field behind it must not swallow
  // the viewer's shortcuts: the header search bar, which keeps focus after you
  // click a result (clicking a <button> doesn't move focus on macOS Safari/
  // Firefox). We bypass ONLY for that field (marked [data-kn-searchbar]) — every
  // OTHER field, including ones in overlays stacked ABOVE the viewer (the
  // screensaver's unlock prompt, dialogs), is a real typing target and keeps
  // blocking shortcuts, so it can still be typed into.
  if (document.querySelector('[data-kn-viewer-maxed]') && t.closest('[data-kn-searchbar]')) {
    return false;
  }
  return true;
}

// ─── Binding matching (with modifiers) ──────────────────────────────────────
//
// A binding is either a bare key ("ArrowUp", "f", "+") or a modifier combo
// ("Meta+ArrowLeft"). Modifiers: Meta (⌘), Ctrl, Shift, Alt. We peel known
// "Mod+" prefixes off the FRONT so the literal "+" key (zoom in) still parses
// as a bare key rather than being split apart.

const MODIFIERS = ['Meta', 'Ctrl', 'Shift', 'Alt'] as const;
type Modifier = typeof MODIFIERS[number];

function parseBinding(binding: string): { key: string; mods: Set<Modifier> } {
  const mods = new Set<Modifier>();
  let rest = binding;
  let peeled = true;
  while (peeled) {
    peeled = false;
    for (const m of MODIFIERS) {
      const prefix = `${m}+`;
      // The length guard keeps "+" (and "Meta+" with no key) from collapsing
      // to an empty key.
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        mods.add(m);
        rest = rest.slice(prefix.length);
        peeled = true;
      }
    }
  }
  return { key: rest, mods };
}

function bindingHasModifier(binding: string): boolean {
  return parseBinding(binding).mods.size > 0;
}

/**
 * Match a KeyboardEvent against a binding. A bare binding requires Meta AND
 * Ctrl to be absent — so plain ← (video seek) does NOT also fire on ⌘← (prev
 * item). Shift/Alt are left unconstrained for bare PRINTABLE bindings because
 * they're part of producing the character (e.g. "?" is Shift+/); named keys
 * (arrows, Escape…) reject them. Combos check all four.
 */
export function matchesBinding(e: KeyboardEvent, binding: string): boolean {
  const { key, mods } = parseBinding(binding);
  if (e.key !== key) return false;
  if (e.metaKey !== mods.has('Meta')) return false;
  if (e.ctrlKey !== mods.has('Ctrl')) return false;
  if (mods.size > 0) {
    if (e.shiftKey !== mods.has('Shift')) return false;
    if (e.altKey !== mods.has('Alt')) return false;
  } else if (key.length > 1 && (e.shiftKey || e.altKey)) {
    // Bare binding on a NAMED key (ArrowLeft, Escape, …): Shift and Alt are
    // real modifiers there (they don't change e.key), so holding one must NOT
    // match — otherwise Shift+ArrowLeft (prev item) would also fire ArrowLeft
    // (seek), and ⌥↑ (volume) would also fire ↑ (prev item).
    // Printable single-char keys are exempt: Shift/Alt are part of producing
    // them (e.g. "?" is Shift+/), so we don't constrain them.
    return false;
  }
  return true;
}

const MOD_GLYPH: Record<Modifier, string> = {
  Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘',
};

/** Format a key (or combo) for display in the help overlay, e.g. ⌘←. */
export function formatKey(k: string): string {
  const { key, mods } = parseBinding(k);
  const prefix = MODIFIERS.filter((m) => mods.has(m)).map((m) => MOD_GLYPH[m]).join('');
  return prefix + formatBaseKey(key);
}

function formatBaseKey(k: string): string {
  if (k === ' ') return 'Space';
  if (k === 'ArrowLeft') return '←';
  if (k === 'ArrowRight') return '→';
  if (k === 'ArrowUp') return '↑';
  if (k === 'ArrowDown') return '↓';
  if (k === 'Escape') return 'Esc';
  if (k.length === 1) return k.toUpperCase();
  return k;
}

// ─── Hook: simple keydown handler ──────────────────────────────────────────

export function useShortcut(
  id: string,
  handler: (e: KeyboardEvent) => void,
  options: { enabled?: boolean } = {},
) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabled = options.enabled !== false;
  const version = useBindingsVersion(); // re-bind when any override tier changes

  useEffect(() => {
    if (!enabled) return;
    const keys = getBindings(id);

    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e)) return;
      const matched = keys.find((k) => matchesBinding(e, k));
      if (!matched) return;
      // Modifier combos (e.g. ⌘←) collide with the browser's own bindings
      // (Back/Forward on macOS) — suppress the default so navigation wins. Also
      // suppress when the full-screen viewer is open: the key is consumed by the
      // viewer, so it must not ALSO leak into a field behind it (the search bar
      // that kept focus) as a stray keystroke.
      if (bindingHasModifier(matched) || document.querySelector('[data-kn-viewer-maxed]')) {
        e.preventDefault();
      }
      handlerRef.current(e);
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [id, enabled, version]);
}

// ─── Hook: tap-vs-hold ─────────────────────────────────────────────────────

export interface TapOrHoldOptions {
  /** Fired on keyup if the key was released within the hold threshold. */
  onTap?: () => void;
  /** Fired once when the hold threshold is crossed. */
  onHoldStart?: () => void;
  /**
   * Fired on every animation frame while the key is held.
   * @param elapsedMs ms since hold started (i.e., since the threshold crossed)
   * @param frameDeltaMs ms since the previous onHoldFrame call (refresh-rate independent)
   */
  onHoldFrame?: (elapsedMs: number, frameDeltaMs: number) => void;
  /** Fired when the key is released after a hold. */
  onHoldEnd?: () => void;
  /** How long the key must be held before "hold" semantics kick in. */
  holdThresholdMs?: number;
  enabled?: boolean;
}

export function useTapOrHold(id: string, opts: TapOrHoldOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const enabled = opts.enabled !== false;
  const holdMs = opts.holdThresholdMs ?? 250;
  const version = useBindingsVersion(); // re-bind when any override tier changes

  useEffect(() => {
    if (!enabled) return;
    const keys = getBindings(id);

    let pressed = false;
    let downAt = 0;
    let holding = false;
    let rafId = 0;

    const startHoldLoop = () => {
      holding = true;
      const holdStartedAt = performance.now();
      let lastFrameAt = holdStartedAt;
      optsRef.current.onHoldStart?.();
      const tick = () => {
        if (!holding) return;
        const now = performance.now();
        const elapsedMs = now - holdStartedAt;
        const frameDeltaMs = now - lastFrameAt;
        lastFrameAt = now;
        optsRef.current.onHoldFrame?.(elapsedMs, frameDeltaMs);
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };

    const stopHoldLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (holding) {
        holding = false;
        optsRef.current.onHoldEnd?.();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e)) return;
      if (!keys.some((k) => matchesBinding(e, k))) return;
      e.preventDefault(); // suppress browser default (scroll, etc.)
      if (pressed) return; // ignore keyboard autorepeat
      pressed = true;
      downAt = performance.now();

      window.setTimeout(() => {
        if (pressed && !holding) startHoldLoop();
      }, holdMs);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!keys.some((k) => matchesBinding(e, k))) return;
      const elapsed = performance.now() - downAt;
      const wasHolding = holding;
      pressed = false;
      stopHoldLoop();
      if (!wasHolding && elapsed < holdMs) optsRef.current.onTap?.();
    };

    // If the window loses focus while a key is held (e.g. cmd-tab), stop
    // holding so the loop doesn't run forever in the background.
    const onBlur = () => {
      pressed = false;
      stopHoldLoop();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      stopHoldLoop();
    };
  }, [id, enabled, holdMs, version]);
}

'use client';

/**
 * Quick tag picker — a vertical wheel of your most-used tags that you spin with
 * the keyboard to apply one to the current photo or video without typing. The
 * sibling of BookmarkWheel: same ambient overlay and dwell-to-commit feel, but
 * it tags the item (no timestamp) and works on images too.
 *
 * Open + spin it with the `viewer.tagWheel` shortcut (⌘⇧↑/⌘⇧↓ by default) —
 * the same chord steps through the tags, direction from the key (↑/← back,
 * ↓/→ forward). Enter applies the centered tag, Esc cancels; dwell ~2s on a tag
 * and it applies on its own. The first and last entries are "Cancel".
 * Self-contained — it listens on `window` (capture phase) and never covers the
 * real controls.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { getBindings, matchesBinding, useBindingsVersion } from '@/lib/shortcuts';

const DWELL_MS = 2000;        // settle this long on an item to apply it
const COMMIT_ANIM_MS = 550;   // "applied" flourish before it closes
const SLOTS = [-2, -1, 0, 1, 2] as const;

interface WheelItem { dismiss: boolean; label: string }
interface Props {
  labels: string[];
  onCommit: (label: string) => void;
  /** Called when the wheel opens (used to pin the controls visible). */
  onOpen?: () => void;
  /** Identifies the current item; when it changes (slideshow advance, prev/next)
   *  an open wheel is cancelled so it can't apply onto the wrong item. */
  itemKey?: string;
  /** Off (e.g. not in maximize mode) → no listener, nothing rendered. */
  enabled?: boolean;
}

export function TagWheel({ labels, onCommit, onOpen, itemKey, enabled = true }: Props) {
  const [wheel, setWheel] = useState<{ index: number; committing: string | null } | null>(null);

  const items = useMemo<WheelItem[]>(() => [
    { dismiss: true, label: 'Cancel' },
    ...labels.map((l) => ({ dismiss: false, label: l })),
    { dismiss: true, label: 'Cancel' },
  ], [labels]);

  // Refs so the once-mounted window listener always sees fresh values.
  const wheelRef = useRef(wheel); wheelRef.current = wheel;
  const itemsRef = useRef(items); itemsRef.current = items;
  const onCommitRef = useRef(onCommit); onCommitRef.current = onCommit;
  const onOpenRef = useRef(onOpen); onOpenRef.current = onOpen;
  const dwellRef = useRef<number | null>(null);
  const commitTimerRef = useRef<number | null>(null);

  // Re-resolve the shortcut binding when any override tier changes.
  const bindingsVersion = useBindingsVersion();

  // Item changed under an open wheel → cancel it, so a dwell (or an in-flight
  // commit flourish) can't tag the wrong item.
  useEffect(() => {
    wheelRef.current = null;
    setWheel(null);
    if (dwellRef.current) { window.clearTimeout(dwellRef.current); dwellRef.current = null; }
    if (commitTimerRef.current) { window.clearTimeout(commitTimerRef.current); commitTimerRef.current = null; }
  }, [itemKey]);

  useEffect(() => {
    if (!enabled) return;
    const wheelKeys = getBindings('viewer.tagWheel');
    const set = (v: { index: number; committing: string | null } | null) => { wheelRef.current = v; setWheel(v); };
    const clearDwell = () => { if (dwellRef.current) { window.clearTimeout(dwellRef.current); dwellRef.current = null; } };
    const dismiss = () => { clearDwell(); set(null); };
    // Open the wheel, starting on the first (most-used) tag.
    const openWheel = () => {
      onOpenRef.current?.();
      set({ index: 1, committing: null });
      arm(1);
    };
    const fire = (index: number) => {
      const item = itemsRef.current[index];
      if (!item || item.dismiss) { dismiss(); return; }
      set({ index, committing: item.label }); // play the "applied" flourish, then commit
      clearDwell();
      commitTimerRef.current = window.setTimeout(() => {
        commitTimerRef.current = null;
        onCommitRef.current(item.label);
        set(null);
      }, COMMIT_ANIM_MS);
    };
    const arm = (index: number) => { clearDwell(); dwellRef.current = window.setTimeout(() => fire(index), DWELL_MS); };

    const onKey = (e: KeyboardEvent) => {
      // The bound combo (⌘⇧↑/⌘⇧↓) both opens the wheel and steps through it;
      // direction comes from the key (↑/← = back, ↓/→ = forward). Mirrors the
      // bookmark wheel so the two feel identical.
      if (wheelKeys.some((k) => matchesBinding(e, k))) {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
        const items = itemsRef.current;
        const active = wheelRef.current;
        if (!active) {
          if (items.length <= 2) return; // no tags yet → let the key do its default
          e.preventDefault();
          e.stopPropagation();
          openWheel();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (active.committing) return; // frozen during the apply flourish
        const dir = e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1;
        const next = Math.min(items.length - 1, Math.max(0, active.index + dir));
        if (next !== active.index) set({ index: next, committing: null });
        arm(next);
        return;
      }

      // Esc/Enter only matter while the wheel is open; otherwise they fall
      // through untouched so normal nav/retry still works.
      const active = wheelRef.current;
      if (!active) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        dismiss();
      } else if (e.key === 'Enter') {
        // Apply the centered tag now instead of waiting out the dwell.
        e.stopPropagation();
        e.preventDefault();
        if (!active.committing) fire(active.index);
      }
    };

    window.addEventListener('keydown', onKey, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKey, { capture: true });
      clearDwell();
      if (commitTimerRef.current) { window.clearTimeout(commitTimerRef.current); commitTimerRef.current = null; }
    };
  }, [bindingsVersion, enabled]);

  if (!wheel) return null;

  return (
    // Centered over the media, large + translucent so it reads as an ambient
    // "hidden" overlay you can still see the media through.
    <div className="pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 xl:gap-4">
      {SLOTS.map((off) => {
        const item = items[wheel.index + off];
        if (!item) return <div key={off} className="h-12 xl:h-24" />; // empty slot past the ends
        const dist = Math.abs(off);
        const scale = dist === 0 ? 1 : dist === 1 ? 0.66 : 0.44;
        const opacity = dist === 0 ? 0.92 : dist === 1 ? 0.45 : 0.2;
        const center = off === 0;
        const committing = center && wheel.committing;
        const base = 'px-8 py-3 xl:px-16 xl:py-6 rounded-2xl text-4xl xl:text-7xl font-semibold whitespace-nowrap transition-all duration-150 drop-shadow-lg backdrop-blur-sm';
        // Options are dark black (40% transparent); the one being applied turns
        // sky-blue — distinct from the bookmark wheel's green so you can tell the
        // two apart at a glance.
        const tone = committing
          ? 'bg-sky-500/50 text-white ring-1 ring-sky-300/50'
          : 'bg-black/60 text-white ring-1 ring-white/10';
        return (
          <div key={off} style={{ transform: `scale(${scale})`, opacity }}
               className={`${base} ${tone} ${committing ? 'kn-bm-pop' : ''}`}>
            {item.dismiss ? '✕ Cancel' : `#${item.label}`}
          </div>
        );
      })}
    </div>
  );
}

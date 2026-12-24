'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Touch take on the desktop bookmark wheel (+ climax and bookmark jumps), as a
 * bottom sheet over the playing video.
 *
 *   - The time is captured when the sheet OPENS, so the moment you meant is the
 *     one saved, however long you take to pick.
 *   - The wheel is a native scroll-snap list: flick it like an iOS picker, the
 *     centered tag is highlighted, and "Save" (or tapping any tag) commits it.
 *     Every row is a real <button> with a spoken label, so VoiceOver/Switch
 *     Control users swipe through the options instead of scrolling a drum.
 *   - "New tag…" covers anything not in your most-used list.
 *   - Below: set/clear your climax at the captured moment, and the video's
 *     bookmarks as large rows you can jump to (✕ removes your own).
 */

export interface SheetBookmark {
  id: number;
  timestampMs: number;
  label: string;
  mine?: boolean;
}

const ROW_H = 48;
const VISIBLE_ROWS = 5;

export function MobileMarksSheet({
  atMs,
  labels,
  bookmarks,
  climaxMs,
  onAdd,
  onSetClimax,
  onClearClimax,
  onJump,
  onRemove,
  onClose,
}: {
  /** Moment captured when the sheet opened. */
  atMs: number;
  /** Your most-used bookmark labels, most-used first. */
  labels: string[];
  bookmarks: SheetBookmark[];
  climaxMs: number | null;
  onAdd: (label: string) => void;
  onSetClimax: () => void;
  onClearClimax: () => void;
  onJump: (ms: number) => void;
  onRemove: (id: number) => void;
  onClose: () => void;
}) {
  const wheelRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [typing, setTyping] = useState(labels.length === 0);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (typing) inputRef.current?.focus(); }, [typing]);
  useLayoutEffect(() => { wheelRef.current?.scrollTo({ top: 0 }); }, [labels]);

  const onScroll = () => {
    const el = wheelRef.current;
    if (!el) return;
    const i = Math.round(el.scrollTop / ROW_H);
    setIndex(Math.max(0, Math.min(labels.length - 1, i)));
  };
  const centre = (i: number) =>
    wheelRef.current?.scrollTo({ top: i * ROW_H, behavior: 'smooth' });

  const at = formatTime(atMs / 1000);
  const pad = ((VISIBLE_ROWS - 1) / 2) * ROW_H;
  const swallow = {
    onTouchStart: (e: React.TouchEvent) => e.stopPropagation(),
    onTouchEnd: (e: React.TouchEvent) => e.stopPropagation(),
  };

  return (
    <div className="absolute inset-0 z-30 flex flex-col justify-end" {...swallow}>
      {/* Backdrop: tap to close; the video stays visible above the sheet. */}
      <button aria-label="Close bookmarks" className="flex-1 w-full cursor-default" onClick={onClose} />
      <div
        role="dialog"
        aria-label={`Bookmarks — at ${at}`}
        className="max-h-[80%] overflow-y-auto rounded-t-3xl bg-zinc-900/95 backdrop-blur ring-1 ring-white/10
                   px-4 pt-3 pb-[max(env(safe-area-inset-bottom),1rem)] text-zinc-100"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" aria-hidden />
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-base font-semibold">
            Bookmark at <span className="tabular-nums text-amber-300">{at}</span>
          </h2>
          <button onClick={onClose} className="h-10 px-3 rounded-full text-sm text-zinc-300 active:bg-white/10">
            Done
          </button>
        </div>

        {typing ? (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const l = draft.trim();
              if (l) onAdd(l);
            }}
          >
            <input
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={200}
              enterKeyHint="done"
              placeholder="Tag for this moment"
              aria-label="New bookmark tag"
              className="flex-1 h-12 rounded-xl bg-white/10 px-4 text-base outline-none
                         focus:ring-2 focus:ring-amber-400/70 placeholder:text-zinc-500"
            />
            <button
              type="submit"
              disabled={!draft.trim()}
              className="h-12 px-5 rounded-xl bg-amber-400 text-zinc-900 font-semibold disabled:opacity-40"
            >
              Save
            </button>
            {labels.length > 0 && (
              <button
                type="button"
                onClick={() => setTyping(false)}
                className="h-12 px-3 rounded-xl text-sm text-zinc-300 active:bg-white/10"
              >
                Back
              </button>
            )}
          </form>
        ) : (
          <>
            {/* The wheel. Centre band marks the selection. */}
            <div className="relative" style={{ height: VISIBLE_ROWS * ROW_H }}>
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 rounded-xl bg-white/10 ring-1 ring-amber-400/50"
                style={{ top: pad, height: ROW_H }}
              />
              <div
                ref={wheelRef}
                onScroll={onScroll}
                role="listbox"
                aria-label="Your most-used tags"
                className="absolute inset-0 overflow-y-auto snap-y snap-mandatory overscroll-contain
                           [scrollbar-width:none] [&::-webkit-scrollbar]:hidden
                           [mask-image:linear-gradient(to_bottom,transparent,black_30%,black_70%,transparent)]"
                style={{ paddingTop: pad, paddingBottom: pad }}
              >
                {labels.map((l, i) => {
                  const d = Math.abs(i - index);
                  return (
                    <button
                      key={l}
                      role="option"
                      aria-selected={i === index}
                      aria-label={`Add bookmark “${l}” at ${at}`}
                      onClick={() => (i === index ? onAdd(l) : centre(i))}
                      className={`snap-center block w-full truncate px-4 text-center transition-all
                                  ${i === index ? 'text-2xl font-semibold text-white' : d === 1 ? 'text-lg text-zinc-300' : 'text-base text-zinc-500'}`}
                      style={{ height: ROW_H }}
                    >
                      {l}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="mt-3 flex gap-2">
              <button
                onClick={() => setTyping(true)}
                className="h-12 px-4 rounded-xl bg-white/10 text-sm font-medium active:bg-white/20"
              >
                New tag…
              </button>
              <button
                onClick={() => labels[index] && onAdd(labels[index])}
                className="flex-1 h-12 rounded-xl bg-amber-400 text-zinc-900 font-semibold truncate px-3 active:scale-[0.98]"
              >
                Save “{labels[index]}”
              </button>
            </div>
          </>
        )}

        {/* Climax */}
        <div className="mt-4 flex gap-2">
          <button
            onClick={onSetClimax}
            className="flex-1 h-12 rounded-xl bg-white/10 text-sm font-medium flex items-center justify-center gap-2 active:bg-white/20"
          >
            <span className="text-amber-300" aria-hidden>★</span>
            {climaxMs != null ? `Move climax to ${at}` : `Set climax at ${at}`}
          </button>
          {climaxMs != null && (
            <button
              onClick={onClearClimax}
              aria-label={`Clear climax (at ${formatTime(climaxMs / 1000)})`}
              className="h-12 px-4 rounded-xl bg-white/10 text-sm text-zinc-300 active:bg-white/20"
            >
              Clear
            </button>
          )}
        </div>

        {/* Existing bookmarks → jump */}
        {bookmarks.length > 0 && (
          <div className="mt-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              In this video
            </h3>
            <ul className="divide-y divide-white/5">
              {bookmarks.map((b) => (
                <li key={b.id} className="flex items-center">
                  <button
                    onClick={() => onJump(b.timestampMs)}
                    aria-label={`Jump to ${b.label || 'bookmark'} at ${formatTime(b.timestampMs / 1000)}`}
                    className="flex-1 min-h-12 py-2 flex items-center gap-3 text-left active:bg-white/5 rounded-lg px-1"
                  >
                    <span className="w-14 shrink-0 tabular-nums text-sm text-amber-300">
                      {formatTime(b.timestampMs / 1000)}
                    </span>
                    <span className="truncate text-sm">{b.label || <em className="text-zinc-500">untitled</em>}</span>
                  </button>
                  {b.mine && (
                    <button
                      onClick={() => onRemove(b.id)}
                      aria-label={`Remove bookmark ${b.label} at ${formatTime(b.timestampMs / 1000)}`}
                      className="w-12 h-12 shrink-0 flex items-center justify-center text-zinc-500 active:text-rose-400"
                    >
                      ✕
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function formatTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

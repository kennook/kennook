'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Shared touch pieces for the mobile bookmark + tag sheets.
 *
 * `MobileSheet` — bottom sheet over the viewer (tap above it or Done to close);
 * swallows touches so the viewer's swipe/tap gestures never fire through it.
 *
 * `MobileLabelWheel` — iOS-picker-style scroll-snap wheel of your most-used
 * labels, plus "New…" free text. Every row is a real <button> with a spoken
 * label, so VoiceOver / Switch Control step through options instead of having
 * to flick a drum. While the list is still loading it shows a placeholder (and
 * never strands you in the text field once the labels arrive).
 */

const ROW_H = 48;
const VISIBLE_ROWS = 5;

export function MobileSheet({ label, title, onClose, children }: {
  label: string;
  title: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const swallow = {
    onTouchStart: (e: React.TouchEvent) => e.stopPropagation(),
    onTouchEnd: (e: React.TouchEvent) => e.stopPropagation(),
  };
  return (
    <div className="absolute inset-0 z-30 flex flex-col justify-end" {...swallow}>
      <button aria-label={`Close ${label}`} className="flex-1 w-full cursor-default" onClick={onClose} />
      <div
        role="dialog"
        aria-label={label}
        className="max-h-[80%] overflow-y-auto overscroll-contain rounded-t-3xl bg-zinc-900/95 backdrop-blur
                   ring-1 ring-white/10 px-4 pt-3 pb-[max(env(safe-area-inset-bottom),1rem)] text-zinc-100"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" aria-hidden />
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-base font-semibold">{title}</h2>
          <button onClick={onClose} className="h-10 px-3 rounded-full text-sm text-zinc-300 active:bg-white/10">
            Done
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function MobileLabelWheel({
  labels,
  loading,
  onPick,
  optionLabel,
  newLabel = 'New…',
  placeholder,
  maxLength = 200,
}: {
  labels: string[];
  /** Labels haven't arrived yet → placeholder instead of the text field. */
  loading: boolean;
  onPick: (label: string) => void;
  /** Spoken label for an option, e.g. l => `Add tag ${l}`. */
  optionLabel: (label: string) => string;
  newLabel?: string;
  placeholder: string;
  maxLength?: number;
}) {
  const wheelRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  // The user asked to type. Otherwise we type only when there's truly nothing
  // to pick from (loaded and empty) — derived, so late-arriving labels win.
  const [wantsTyping, setWantsTyping] = useState(false);
  const typing = wantsTyping || (!loading && labels.length === 0);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (wantsTyping) inputRef.current?.focus(); }, [wantsTyping]);
  const labelsKey = labels.join('\u0000');
  useLayoutEffect(() => {
    wheelRef.current?.scrollTo({ top: 0 });
    setIndex(0);
  }, [labelsKey]);

  const onScroll = () => {
    const el = wheelRef.current;
    if (!el) return;
    const i = Math.round(el.scrollTop / ROW_H);
    setIndex(Math.max(0, Math.min(labels.length - 1, i)));
  };
  const centre = (i: number) =>
    wheelRef.current?.scrollTo({ top: i * ROW_H, behavior: 'smooth' });
  const pad = ((VISIBLE_ROWS - 1) / 2) * ROW_H;

  if (typing) {
    return (
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const l = draft.trim();
          if (l) onPick(l);
        }}
      >
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={maxLength}
          enterKeyHint="done"
          autoCapitalize="none"
          placeholder={placeholder}
          aria-label={placeholder}
          className="flex-1 min-w-0 h-12 rounded-xl bg-white/10 px-4 text-base outline-none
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
            onClick={() => setWantsTyping(false)}
            className="h-12 px-3 rounded-xl text-sm text-zinc-300 active:bg-white/10"
          >
            Back
          </button>
        )}
      </form>
    );
  }

  if (loading && labels.length === 0) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <div className="flex items-center justify-center rounded-xl bg-white/5 text-sm text-zinc-400"
             style={{ height: VISIBLE_ROWS * ROW_H }}>
          Loading your most-used…
        </div>
        <button
          onClick={() => setWantsTyping(true)}
          className="h-12 rounded-xl bg-white/10 text-sm font-medium active:bg-white/20"
        >
          {newLabel}
        </button>
      </div>
    );
  }

  return (
    <>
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
          aria-label="Most-used"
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
                aria-label={optionLabel(l)}
                // Tapping an off-centre row centres it first, so a stray tap
                // mid-flick can't save the wrong one.
                onClick={() => (i === index ? onPick(l) : centre(i))}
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
          onClick={() => setWantsTyping(true)}
          className="h-12 px-4 rounded-xl bg-white/10 text-sm font-medium active:bg-white/20"
        >
          {newLabel}
        </button>
        <button
          onClick={() => labels[index] && onPick(labels[index])}
          className="flex-1 min-w-0 h-12 rounded-xl bg-amber-400 text-zinc-900 font-semibold truncate px-3 active:scale-[0.98]"
        >
          Save “{labels[index]}”
        </button>
      </div>
    </>
  );
}

export function formatTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

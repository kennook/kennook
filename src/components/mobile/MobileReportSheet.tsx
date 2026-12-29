'use client';

import { useEffect, useRef, useState } from 'react';
import { trpc } from '@/lib/trpc-client';

/**
 * "Report to dev" — jot a bug or idea while testing on the phone. The note is
 * saved with where you were (page, open item, video time, device, build) to
 * `data/dev-reports.md` on the server, so nothing gets lost before you're back
 * at the desk. The draft survives a reload (server restarts happen mid-test).
 */
const DRAFT_KEY = 'kn.devReport.draft';

type Kind = 'bug' | 'idea';

export function MobileReportSheet({ onClose, item, viewer }: {
  onClose: () => void;
  /** The item open in the viewer, when reporting from there. */
  item?: { uuid: string; filename: string } | null;
  /** Short viewer state, e.g. "slideshow · play all". */
  viewer?: string | null;
}) {
  const [note, setNote] = useState(() => {
    try { return localStorage.getItem(DRAFT_KEY) ?? ''; } catch { return ''; }
  });
  const [kind, setKind] = useState<Kind>('bug');
  const [sent, setSent] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Snapshot the video time at open, before typing moves anything on.
  const [videoAt] = useState<number | null>(() => {
    const v = document.querySelector('video');
    return v && Number.isFinite(v.currentTime) && v.currentTime > 0 ? v.currentTime : null;
  });

  useEffect(() => {
    try {
      if (note) localStorage.setItem(DRAFT_KEY, note);
      else localStorage.removeItem(DRAFT_KEY);
    } catch { /* private mode */ }
  }, [note]);

  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(onClose, 1200);
    return () => clearTimeout(t);
  }, [sent, onClose]);

  const submit = trpc.devReport.submit.useMutation({
    onSuccess: () => {
      try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
      setNote('');
      setSent(true);
    },
  });

  const send = () => {
    const text = note.trim();
    if (!text || submit.isPending) return;
    submit.mutate({
      kind,
      note: text,
      context: {
        path: location.pathname + location.search,
        host: location.host,
        itemUuid: item?.uuid ?? null,
        itemName: item?.filename ?? null,
        videoAtSec: item ? videoAt : null,
        viewer: viewer ?? null,
        viewport: `${window.innerWidth}×${window.innerHeight}@${window.devicePixelRatio}x`,
        userAgent: navigator.userAgent.slice(0, 500),
      },
    });
  };

  const swallow = {
    onTouchStart: (e: React.TouchEvent) => e.stopPropagation(),
    onTouchMove: (e: React.TouchEvent) => e.stopPropagation(),
    onTouchEnd: (e: React.TouchEvent) => e.stopPropagation(),
  };

  return (
    <div className="fixed inset-0 z-[70] flex flex-col justify-end bg-black/60" {...swallow}>
      <button aria-label="Close report" className="flex-1 w-full cursor-default" onClick={onClose} />
      <div
        role="dialog"
        aria-label="Report to dev"
        className="rounded-t-3xl bg-zinc-900 ring-1 ring-white/10 px-4 pt-3
                   pb-[max(env(safe-area-inset-bottom),1rem)] text-zinc-100"
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" aria-hidden />
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-base font-semibold">Report to dev</h2>
          <button onClick={onClose} className="h-10 px-3 rounded-full text-sm text-zinc-300 active:bg-white/10">
            {sent ? 'Done' : 'Cancel'}
          </button>
        </div>

        {sent ? (
          <p className="py-8 text-center text-emerald-300 text-[15px]" role="status">Saved. Thanks!</p>
        ) : (
          <>
            <div role="radiogroup" aria-label="Type" className="flex gap-2 mb-3">
              {(['bug', 'idea'] as const).map((k) => (
                <button
                  key={k}
                  role="radio"
                  aria-checked={kind === k}
                  onClick={() => setKind(k)}
                  className={`h-10 px-4 rounded-full text-sm font-medium
                              ${kind === k ? 'bg-zinc-100 text-zinc-900' : 'bg-zinc-800 text-zinc-300'}`}
                >
                  {k === 'bug' ? 'Bug' : 'Idea'}
                </button>
              ))}
            </div>
            <textarea
              ref={inputRef}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={4000}
              rows={4}
              autoFocus
              placeholder={kind === 'bug' ? 'What went wrong?' : "What's the idea?"}
              className="w-full rounded-xl bg-zinc-800 px-3 py-2.5 text-[16px] text-zinc-100
                         placeholder:text-zinc-500 outline-none focus:ring-2 focus:ring-sky-500/60"
            />
            <p className="mt-2 text-xs text-zinc-500">
              {item
                ? `Includes this ${videoAt != null ? `video at ${Math.floor(videoAt / 60)}:${String(Math.floor(videoAt % 60)).padStart(2, '0')}` : 'item'}, the page and your device.`
                : 'Includes the page and your device.'}
            </p>
            {submit.isError && (
              <p className="mt-2 text-sm text-rose-300" role="alert">Couldn&apos;t save. Your note is kept; try again.</p>
            )}
            <button
              onClick={send}
              disabled={!note.trim() || submit.isPending}
              className="mt-3 w-full h-12 rounded-xl bg-sky-600 text-white font-medium
                         disabled:opacity-40 active:bg-sky-700"
            >
              {submit.isPending ? 'Saving…' : 'Send'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

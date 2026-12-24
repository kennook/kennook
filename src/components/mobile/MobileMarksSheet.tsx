'use client';

import { MobileLabelWheel, MobileSheet, formatTime } from './MobileLabelWheel';

/**
 * Touch take on the desktop bookmark wheel (+ climax and bookmark jumps), as a
 * bottom sheet over the playing video.
 *
 *   - The time is captured when the sheet OPENS, so the moment you meant is the
 *     one saved, however long you take to pick.
 *   - The wheel (MobileLabelWheel) lists your most-used bookmark tags; "New
 *     tag…" covers anything else.
 *   - Below: set/clear your climax at the captured moment, and the video's
 *     bookmarks as large rows you can jump to (✕ removes your own).
 */

export interface SheetBookmark {
  id: number;
  timestampMs: number;
  label: string;
  mine?: boolean;
}

export function MobileMarksSheet({
  atMs,
  labels,
  labelsLoading,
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
  labelsLoading: boolean;
  bookmarks: SheetBookmark[];
  climaxMs: number | null;
  onAdd: (label: string) => void;
  onSetClimax: () => void;
  onClearClimax: () => void;
  onJump: (ms: number) => void;
  onRemove: (id: number) => void;
  onClose: () => void;
}) {
  const at = formatTime(atMs / 1000);

  return (
    <MobileSheet
      label={`Bookmarks — at ${at}`}
      title={<>Bookmark at <span className="tabular-nums text-amber-300">{at}</span></>}
      onClose={onClose}
    >
      <MobileLabelWheel
        labels={labels}
        loading={labelsLoading}
        onPick={onAdd}
        optionLabel={(l) => `Add bookmark “${l}” at ${at}`}
        newLabel="New tag…"
        placeholder="Tag for this moment"
      />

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
    </MobileSheet>
  );
}

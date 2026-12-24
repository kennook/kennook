'use client';

import { MobileLabelWheel, MobileSheet } from './MobileLabelWheel';

/**
 * Mobile counterpart of the desktop # tag wheel: apply one of your most-used
 * tags to the open photo/video without typing (or type a new one), and see /
 * remove the tags already on it. Works for photos and videos alike.
 */

export interface SheetTag {
  name: string;
  source: 'user' | 'auto';
  mine: number | boolean;
}

export function MobileTagsSheet({
  kind,
  labels,
  labelsLoading,
  tags,
  onAdd,
  onRemove,
  onClose,
}: {
  kind: 'photo' | 'video';
  /** Your most-used tags (already-applied ones are filtered out by the caller). */
  labels: string[];
  labelsLoading: boolean;
  tags: SheetTag[];
  onAdd: (name: string) => void;
  onRemove: (name: string) => void;
  onClose: () => void;
}) {
  // Dedupe by name, preferring my own link (it's the removable one).
  const byName = new Map<string, SheetTag>();
  for (const t of tags) {
    const prev = byName.get(t.name);
    if (!prev || (!prev.mine && t.mine)) byName.set(t.name, t);
  }
  const userTags = [...byName.values()].filter((t) => t.source === 'user');
  const autoTags = [...byName.values()].filter((t) => t.source === 'auto');

  return (
    <MobileSheet label={`Tags for this ${kind}`} title={<>Tag this {kind}</>} onClose={onClose}>
      <MobileLabelWheel
        labels={labels}
        loading={labelsLoading}
        onPick={onAdd}
        optionLabel={(l) => `Add tag “${l}”`}
        newLabel="New tag…"
        placeholder="New tag"
        maxLength={60}
      />

      {userTags.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">
            On this {kind}
          </h3>
          <ul className="flex flex-wrap gap-2">
            {userTags.map((t) => (
              <li key={t.name}>
                {t.mine ? (
                  <button
                    onClick={() => onRemove(t.name)}
                    aria-label={`Remove tag ${t.name}`}
                    className="h-10 pl-3.5 pr-2.5 rounded-full bg-white/10 text-sm flex items-center gap-1.5 active:bg-rose-500/30"
                  >
                    {t.name}
                    <span aria-hidden className="text-zinc-400">✕</span>
                  </button>
                ) : (
                  <span className="h-10 px-3.5 rounded-full bg-white/5 text-sm text-zinc-300 flex items-center">
                    {t.name}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {autoTags.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
            Auto tags
          </h3>
          <p className="text-xs leading-relaxed text-zinc-500">
            {autoTags.map((t) => t.name).join(' · ')}
          </p>
        </div>
      )}
    </MobileSheet>
  );
}

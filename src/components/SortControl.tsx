'use client';

import { useEffect, useRef, useState } from 'react';
import type { SortKey } from '@/lib/url-state';

/**
 * Sort dropdown for the left sidebar (lives with the facets). Shuffle used to
 * ride alongside it, but it now sits next to Play — a sort and a shuffle are
 * mutually exclusive orderings, and shuffle belongs with the "start playing"
 * action. In search / similar (`relevanceMode`), the default — `sort = null` —
 * is relevance, so a "Relevance" option leads the menu; in browse the default
 * is Newest.
 */

const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'taken-desc', label: 'Newest' },
  { key: 'taken-asc', label: 'Oldest' },
  { key: 'added-desc', label: 'Recently added' },
  { key: 'added-asc', label: 'Oldest added' },
  { key: 'likes', label: 'Most liked (you)' },
  { key: 'likes-all', label: 'Most liked (everyone)' },
  { key: 'views', label: 'Most viewed' },
  { key: 'viewed', label: 'Recently viewed' },
  { key: 'rated', label: 'Recently rated' },
];
const LABEL = Object.fromEntries(SORT_OPTIONS.map((o) => [o.key, o.label])) as Record<SortKey, string>;

interface Props {
  sort: SortKey | null;
  relevanceMode: boolean;
  /** null = the view's default (relevance in search, newest in browse). */
  onSelectSort: (key: SortKey | null) => void;
  /** Shuffle is active, so sorting is overridden. */
  disabled?: boolean;
  /** Turn shuffle off from right here — so the user doesn't have to travel back
   *  to the Play/Shuffle button just to re-enable sorting. */
  onDisableShuffle?: () => void;
}

export function SortControl({ sort, relevanceMode, onSelectSort, disabled, onDisableShuffle }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);

  const buttonLabel = sort != null ? LABEL[sort] : relevanceMode ? 'Relevance' : 'Newest';
  const selectedKey: SortKey | 'relevance' =
    sort != null ? sort : relevanceMode ? 'relevance' : 'taken-desc';

  // While shuffling, the sort dropdown is meaningless — swap it for a one-click
  // "Shuffled · turn off" button so sorting is reachable without crossing to the
  // Play/Shuffle toggle on the far side of the page.
  if (disabled) {
    return (
      <div className="px-3">
        <button
          onClick={onDisableShuffle}
          title="Turn off shuffle to sort again"
          className="w-full flex items-center justify-between gap-1.5 px-2.5 py-1.5 text-sm rounded-md
                     bg-emerald-600/15 text-emerald-300 ring-1 ring-emerald-500/40 hover:bg-emerald-600/25 transition"
        >
          <span className="flex items-center gap-1.5 min-w-0">
            <ShuffleIcon />
            <span className="truncate">Shuffled</span>
          </span>
          <span className="text-xs text-emerald-400/90 shrink-0">Turn off</span>
        </button>
      </div>
    );
  }

  return (
    <div className="relative px-3" ref={ref}>
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-1.5 px-2.5 py-1.5 text-sm ring-1 rounded-md transition
                   text-zinc-200 ring-zinc-700 hover:bg-zinc-900"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <SortIcon />
          <span className="truncate">{buttonLabel}</span>
        </span>
        <ChevronIcon />
      </button>
      {open && (
        <div className="absolute left-3 right-3 top-full mt-1.5 z-30 bg-zinc-900 ring-1 ring-zinc-800 rounded-lg shadow-xl py-1">
          {relevanceMode && (
            <SortMenuItem
              label="Relevance"
              selected={selectedKey === 'relevance'}
              onClick={() => { onSelectSort(null); setOpen(false); }}
            />
          )}
          {SORT_OPTIONS.map((o) => (
            <SortMenuItem
              key={o.key}
              label={o.label}
              selected={selectedKey === o.key}
              onClick={() => { onSelectSort(o.key); setOpen(false); }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SortMenuItem({ label, selected, onClick }: { label: string; selected: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center justify-between px-3 py-1.5 text-sm text-left transition
        ${selected ? 'text-emerald-300' : 'text-zinc-300 hover:bg-zinc-800'}`}
    >
      <span>{label}</span>
      {selected && <CheckIcon />}
    </button>
  );
}

function SortIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className="shrink-0">
      <path d="M3 4h10M3 8h7M3 12h4" />
    </svg>
  );
}
function ShuffleIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d="M2 4h2.5l7 8H14M2 12h2.5l3-3.4M11 9l3 3-3 3M11 1l3 3-3 3" />
    </svg>
  );
}
function ChevronIcon() {
  return (
    <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-zinc-500 shrink-0">
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}
function CheckIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 8l3.5 3.5L13 4" />
    </svg>
  );
}

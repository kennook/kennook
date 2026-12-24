'use client';

/**
 * Mobile "Saved" tab: the user's saved searches for the active library, the
 * same list the desktop sidebar shows.
 *
 *   - Tap a row → apply it and jump back to the Library tab.
 *   - ▶ → apply it and start the slideshow (photos; mobile's slideshow skips
 *     videos).
 *   - "Save current search" appears when the library has filters/a query, and
 *     takes just a name (the server derives the vanity slug).
 *   - Edit → each row gets a delete button (no confirm dialog; the edit mode
 *     is the deliberate step).
 *
 * Capture/compare/apply rules are shared with desktop (saved-search-client).
 */
import { useMemo, useState } from 'react';
import { trpc } from '@/lib/trpc-client';
import { usePageState } from '@/lib/url-state';
import { canonicalSearch, searchPayloadOf } from '@/lib/saved-search-client';

export function MobileSavedSearches({
  onApply,
}: {
  onApply: (search: Record<string, unknown>, play: boolean) => void;
}) {
  const url = usePageState();
  const utils = trpc.useUtils();
  const list = trpc.savedSearch.list.useQuery({ librarySlug: url.library ?? undefined });
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(false);

  const create = trpc.savedSearch.create.useMutation({
    onSuccess: () => { void utils.savedSearch.list.invalidate(); setSaving(false); setName(''); },
  });
  const remove = trpc.savedSearch.delete.useMutation({
    onSuccess: () => utils.savedSearch.list.invalidate(),
  });

  const payload = searchPayloadOf(url);
  const hasSaveableState = Object.keys(payload).length > 0;
  const activeKey = hasSaveableState ? canonicalSearch(payload as Record<string, unknown>) : null;
  const rows = useMemo(() => list.data ?? [], [list.data]);

  const submit = () => {
    if (!name.trim() || !hasSaveableState) return;
    create.mutate({ name: name.trim(), librarySlug: url.library ?? undefined, search: payload });
  };

  return (
    <div>
      <div className="flex items-center justify-between px-4 pt-3 pb-2">
        <span className="text-[11px] uppercase tracking-wider text-zinc-500">Saved searches</span>
        {rows.length > 0 && (
          <button
            onClick={() => setEditing((e) => !e)}
            className="text-sm text-zinc-400 active:text-zinc-100 px-2 py-1 -mr-2"
          >
            {editing ? 'Done' : 'Edit'}
          </button>
        )}
      </div>

      {hasSaveableState && !editing && (
        saving ? (
          <form
            onSubmit={(e) => { e.preventDefault(); submit(); }}
            className="mx-3 mb-3 flex gap-2"
          >
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name this search"
              enterKeyHint="done"
              className="flex-1 min-w-0 bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2.5
                         text-base text-zinc-100 outline-none focus:border-zinc-600"
            />
            <button
              type="submit"
              disabled={!name.trim() || create.isPending}
              className="px-4 rounded-lg bg-emerald-600 text-white text-sm font-medium disabled:opacity-40"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => { setSaving(false); setName(''); }}
              className="px-2 text-zinc-500 text-sm"
            >
              Cancel
            </button>
          </form>
        ) : (
          <button
            onClick={() => setSaving(true)}
            className="mx-3 mb-3 w-[calc(100%-1.5rem)] flex items-center gap-2 rounded-lg
                       border border-dashed border-zinc-700 px-3 py-3 text-sm text-zinc-300 active:bg-zinc-900"
          >
            <PlusIcon /> Save current search
          </button>
        )
      )}

      {list.isLoading ? (
        <div className="px-4 py-8 text-zinc-500 text-sm">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="px-4 py-8 text-zinc-500 text-sm leading-relaxed">
          No saved searches yet. Search or filter in the Library tab, then come back here
          to save it.
        </div>
      ) : (
        <ul className="divide-y divide-zinc-900">
          {rows.map((s) => {
            const active = activeKey != null && canonicalSearch(s.search) === activeKey;
            return (
              <li key={s.uuid} className="flex items-center">
                <button
                  onClick={() => !editing && onApply(s.search, false)}
                  className="flex-1 min-w-0 flex items-center gap-3 px-4 py-3.5 text-left active:bg-zinc-900"
                >
                  <span className={`w-2 h-2 rounded-full shrink-0 ${active ? 'bg-emerald-400' : 'bg-zinc-700'}`} />
                  <span className={`truncate text-sm ${active ? 'text-zinc-100 font-medium' : 'text-zinc-200'}`}>
                    {s.name}
                  </span>
                </button>
                {editing ? (
                  <button
                    onClick={() => remove.mutate({ uuid: s.uuid })}
                    disabled={remove.isPending}
                    aria-label={`Delete ${s.name}`}
                    className="shrink-0 h-12 px-4 text-sm text-red-400 active:text-red-300 disabled:opacity-40"
                  >
                    Delete
                  </button>
                ) : (
                  <button
                    onClick={() => onApply(s.search, true)}
                    aria-label={`Play ${s.name} as a slideshow`}
                    className="shrink-0 w-12 h-12 mr-1 flex items-center justify-center rounded-full
                               text-zinc-400 active:text-emerald-300 active:bg-zinc-900"
                  >
                    <PlayIcon />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function PlayIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M4.5 2.8v10.4a.5.5 0 0 0 .77.42l8-5.2a.5.5 0 0 0 0-.84l-8-5.2a.5.5 0 0 0-.77.42z" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8"
         strokeLinecap="round" aria-hidden>
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

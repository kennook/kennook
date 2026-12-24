'use client';

/**
 * Sidebar section for per-user saved searches (query + filters + sort). Saving
 * captures the current saveable state; clicking one re-applies it (and clears
 * any playlist/person/similar view-mode context so the search actually shows).
 * Scoped to the active library.
 */

import { useMemo, useState } from 'react';
import { trpc } from '@/lib/trpc-client';
import { usePageState, type PageState } from '@/lib/url-state';
import { slugify } from '@/lib/slugify';

// The saveable subset — mirrors the server's `savedSearchPayload` schema.
interface SearchPayload {
  query?: string;
  kind?: string | null;
  orientation?: string | null;
  quality?: string | null;
  cameraMake?: string | null;
  storage?: number | null;
  year?: number | null;
  tags?: string[];
  mentioned?: string[];
  minLikes?: number | null;
  likesBy?: string | null;
  watched?: string | null;
  sensitive?: string | null;
  sort?: string | null;
  /** Shuffled (on/off — applying deals a fresh seed, see `apply`). */
  shuffle?: boolean;
}

// Order used both to compare and to serialize, so two equal searches produce an
// identical string regardless of key order. Array values (tags/mentioned) keep
// their order — `apply` restores them verbatim, so a match is exact.
const PAYLOAD_FIELDS = [
  'query', 'kind', 'orientation', 'quality', 'cameraMake', 'storage', 'year',
  'tags', 'mentioned', 'minLikes', 'likesBy', 'watched', 'sensitive', 'sort', 'shuffle',
] as const;

/** Canonical string for a search payload — only meaningful (non-empty) keys, in
 *  a fixed order — so the current filter state and a stored search can be
 *  compared for "is this the one that's applied right now?". */
function canonicalSearch(src: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const k of PAYLOAD_FIELDS) {
    const v = src[k];
    if (v == null || v === '') continue;
    if (Array.isArray(v)) { if (v.length) out[k] = v; continue; }
    out[k] = v;
  }
  return JSON.stringify(out, PAYLOAD_FIELDS as unknown as string[]);
}

export function SavedSearchesSection() {
  const url = usePageState();
  const utils = trpc.useUtils();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  // Vanity slug for the new search. Mirrors the name (slugified) until the user
  // edits it directly, after which it's left alone.
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);

  // Inline rename/slug editor for an existing row.
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editSlug, setEditSlug] = useState('');
  // Which row's link was just copied (for the transient ✓ affordance).
  const [copied, setCopied] = useState<string | null>(null);
  // The saved search most recently applied from this list. When the live
  // filters drift away from it, that row is flagged as "modified" so it's
  // obvious an update would actually change something.
  const [lastApplied, setLastApplied] = useState<string | null>(null);

  const list = trpc.savedSearch.list.useQuery({ librarySlug: url.library ?? undefined });

  const create = trpc.savedSearch.create.useMutation({
    onSuccess: () => {
      utils.savedSearch.list.invalidate();
      setSaving(false); setName(''); setSlug(''); setSlugTouched(false);
    },
  });
  const update = trpc.savedSearch.update.useMutation({
    onSuccess: () => utils.savedSearch.list.invalidate(),
  });
  const rename = trpc.savedSearch.rename.useMutation({
    onSuccess: () => { utils.savedSearch.list.invalidate(); setEditing(null); },
  });
  const remove = trpc.savedSearch.delete.useMutation({
    onSuccess: () => utils.savedSearch.list.invalidate(),
  });

  const onNameChange = (v: string) => {
    setName(v);
    if (!slugTouched) setSlug(slugify(v));
  };

  const copyLink = async (s: { uuid: string; slug: string | null }) => {
    if (!s.slug) return;
    const urlStr = `${window.location.origin}/s/${s.slug}`;
    try { await navigator.clipboard.writeText(urlStr); } catch { /* clipboard blocked */ }
    setCopied(s.uuid);
    window.setTimeout(() => setCopied((c) => (c === s.uuid ? null : c)), 1500);
  };

  const startEdit = (s: { uuid: string; name: string; slug: string | null }) => {
    setEditing(s.uuid); setEditName(s.name); setEditSlug(s.slug ?? '');
  };
  const submitEdit = () => {
    if (!editing || !editName.trim()) return;
    rename.mutate({ uuid: editing, name: editName.trim(), slug: editSlug.trim() });
  };

  // Current search → the saveable payload (only non-empty keys).
  const payload = useMemo<SearchPayload>(() => {
    const p: SearchPayload = {};
    if (url.query) p.query = url.query;
    if (url.kind != null) p.kind = url.kind;
    if (url.orientation != null) p.orientation = url.orientation;
    if (url.quality != null) p.quality = url.quality;
    if (url.cameraMake != null) p.cameraMake = url.cameraMake;
    if (url.storage != null) p.storage = url.storage;
    if (url.year != null) p.year = url.year;
    if (url.tags.length) p.tags = url.tags;
    if (url.mentioned.length) p.mentioned = url.mentioned;
    if (url.minLikes != null) p.minLikes = url.minLikes;
    if (url.minLikes != null && url.likesBy != null) p.likesBy = url.likesBy;
    if (url.watched != null) p.watched = url.watched;
    if (url.sensitive != null) p.sensitive = url.sensitive;
    if (url.sort != null) p.sort = url.sort;
    if (url.shuffle != null) p.shuffle = true;
    return p;
  }, [
    url.query, url.kind, url.orientation, url.quality, url.cameraMake, url.storage,
    url.year, url.tags, url.mentioned, url.minLikes, url.likesBy, url.watched, url.sensitive, url.sort,
    url.shuffle,
  ]);

  const hasSaveableState = Object.keys(payload).length > 0;

  // Which saved search (if any) is "selected" is DERIVED from the live filter
  // state, never tracked separately — so clearing filters (or editing away from
  // a saved set) drops the highlight automatically. A row is active when the
  // current saveable state canonicalizes to exactly the same thing it stored.
  const activeKey = useMemo(
    () => (hasSaveableState ? canonicalSearch(payload as Record<string, unknown>) : null),
    [payload, hasSaveableState],
  );

  // Restore: reset ALL saveable keys (so filters not in the saved search are
  // cleared), then overlay the saved ones, and drop view-mode context.
  // A saved `shuffle: true` becomes a fresh seed, so each apply reshuffles.
  // `play` also starts the slideshow: `item: 'first'` names no real item, so the
  // home page's slideshow re-anchor jumps to the first result once it loads
  // (same path the /play/<slug> link takes).
  const apply = (uuid: string, search: Record<string, unknown>, play = false) => {
    setLastApplied(uuid);
    const { shuffle, ...rest } = search;
    url.set({
      query: '', kind: null, orientation: null, quality: null, cameraMake: null,
      storage: null, year: null, tags: [], mentioned: [], minLikes: null, likesBy: null,
      watched: null, sensitive: null, sort: null, shuffle: null, shuffleAnchor: null,
      similar: null, playlist: null, person: null,
      ...(rest as Partial<PageState>),
      ...(shuffle ? { shuffle: Math.floor(Math.random() * 2_000_000_000) } : {}),
      ...(play ? { item: 'first', view: 'slideshow' as const } : {}),
    });
  };

  const submitSave = () => {
    if (!name.trim() || !hasSaveableState) return;
    create.mutate({
      name: name.trim(),
      slug: slug.trim() || undefined,
      librarySlug: url.library ?? undefined,
      search: payload,
    });
  };

  // Hidden unless there's something to show (saved searches) or something to do
  // (a current search/filter set worth saving). Saving is discoverable via the
  // "save current" affordance rather than a permanent hint.
  const isEmpty = !list.data || list.data.length === 0;
  if (isEmpty && !hasSaveableState && !saving) return null;

  return (
    <section className="mb-5">
      <h3 className="text-[10px] uppercase tracking-wider text-zinc-500 px-3 mb-1.5
                     flex items-center justify-between">
        <span>Saved searches</span>
        {hasSaveableState && !saving && (
          <button
            onClick={() => setSaving(true)}
            className="text-zinc-500 hover:text-zinc-300 normal-case tracking-normal text-xs lowercase"
          >
            save current
          </button>
        )}
      </h3>

      {saving && (
        <form
          onSubmit={(e) => { e.preventDefault(); submitSave(); }}
          className="px-3 pb-2 flex flex-col gap-1.5"
        >
          <div className="flex gap-1.5">
            <input
              autoFocus
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder="Name this search"
              className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-xs
                         focus:border-zinc-600 outline-none"
            />
            <button
              type="submit"
              disabled={!name.trim() || create.isPending}
              className="text-xs px-2 rounded bg-zinc-700 hover:bg-zinc-600 disabled:opacity-40"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => { setSaving(false); setName(''); setSlug(''); setSlugTouched(false); }}
              className="text-xs px-1 text-zinc-500 hover:text-zinc-300"
              aria-label="Cancel"
            >
              ×
            </button>
          </div>
          {/* Vanity URL — the search is reachable at /s/<slug>. */}
          <div className="flex items-center gap-1 text-xs text-zinc-600 bg-zinc-950 border border-zinc-800
                          rounded px-2 py-1 focus-within:border-zinc-600">
            <span className="shrink-0 select-none">/s/</span>
            <input
              value={slug}
              onChange={(e) => { setSlug(slugify(e.target.value)); setSlugTouched(true); }}
              placeholder="vanity-url"
              aria-label="Vanity URL slug"
              className="flex-1 min-w-0 bg-transparent text-zinc-300 outline-none"
            />
          </div>
        </form>
      )}

      <div className="flex flex-col">
        {list.data?.map((s) => {
          const active = activeKey != null && canonicalSearch(s.search) === activeKey;
          // Applied from here, then the filters were changed.
          const modified = !active && lastApplied === s.uuid && hasSaveableState;

          // Inline editor — rename + change the vanity slug.
          if (editing === s.uuid) {
            return (
              <form
                key={s.uuid}
                onSubmit={(e) => { e.preventDefault(); submitEdit(); }}
                className="px-3 py-1.5 flex flex-col gap-1.5"
              >
                <div className="flex gap-1.5">
                  <input
                    autoFocus
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    placeholder="Name"
                    className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded px-2 py-1 text-xs
                               focus:border-zinc-600 outline-none"
                  />
                  <button type="submit" disabled={!editName.trim() || rename.isPending}
                    className="text-xs px-2 rounded bg-zinc-700 hover:bg-zinc-600 disabled:opacity-40">
                    Save
                  </button>
                  <button type="button" onClick={() => setEditing(null)}
                    className="text-xs px-1 text-zinc-500 hover:text-zinc-300" aria-label="Cancel">×</button>
                </div>
                <div className="flex items-center gap-1 text-xs text-zinc-600 bg-zinc-950 border border-zinc-800
                                rounded px-2 py-1 focus-within:border-zinc-600">
                  <span className="shrink-0 select-none">/s/</span>
                  <input
                    value={editSlug}
                    onChange={(e) => setEditSlug(slugify(e.target.value))}
                    placeholder="vanity-url"
                    aria-label="Vanity URL slug"
                    className="flex-1 min-w-0 bg-transparent text-zinc-300 outline-none"
                  />
                </div>
              </form>
            );
          }

          return (
            <div
              key={s.uuid}
              className={`group w-full flex items-center gap-2 px-3 py-1.5 rounded text-sm transition
                          ${active
                            ? 'bg-zinc-800/80 text-zinc-100'
                            : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900/60'}`}
            >
              <button
                onClick={() => apply(s.uuid, s.search)}
                className="flex-1 min-w-0 text-left flex items-center gap-2.5"
                title={s.slug ? `/s/${s.slug}` : undefined}
              >
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  active ? 'bg-emerald-400' : modified ? 'bg-amber-400' : 'bg-zinc-700'}`} />
                <span className="truncate">{s.name}</span>
                {modified && <span className="shrink-0 text-[10px] text-amber-400/80">modified</span>}
              </button>
              <button
                onClick={() => apply(s.uuid, s.search, true)}
                title={s.slug ? `Play slideshow · /play/${s.slug}` : 'Play slideshow'}
                aria-label="Play this saved search as a slideshow"
                className="opacity-0 group-hover:opacity-100 text-zinc-600 hover:text-emerald-300
                           shrink-0 transition"
              >
                <PlayIcon />
              </button>
              {s.slug && (
                <button
                  onClick={() => copyLink(s)}
                  title={`Copy link · /s/${s.slug}`}
                  aria-label="Copy vanity link"
                  className={`shrink-0 transition ${copied === s.uuid
                    ? 'text-emerald-300 opacity-100'
                    : 'opacity-0 group-hover:opacity-100 text-zinc-600 hover:text-zinc-200'}`}
                >
                  {copied === s.uuid ? <CheckIcon /> : <LinkIcon />}
                </button>
              )}
              {hasSaveableState && (
                <button
                  onClick={() => update.mutate({ uuid: s.uuid, search: payload })}
                  // Nothing to update when the saved search already matches.
                  disabled={active || update.isPending}
                  title={active ? 'Already matches the current search' : 'Update with the current search'}
                  aria-label={active ? 'Already matches the current search' : 'Update with the current search'}
                  className={`shrink-0 transition disabled:cursor-default ${
                    modified
                      ? 'opacity-100 text-amber-400 hover:text-emerald-300'
                      : active
                        ? 'opacity-0 group-hover:opacity-30 text-zinc-600'
                        : 'opacity-0 group-hover:opacity-100 text-zinc-600 hover:text-emerald-300'}`}
                >
                  <UpdateIcon />
                </button>
              )}
              <button
                onClick={() => startEdit(s)}
                title="Rename / edit vanity URL"
                aria-label="Rename or edit vanity URL"
                className="opacity-0 group-hover:opacity-100 text-zinc-600 hover:text-zinc-200
                           shrink-0 transition"
              >
                <PencilIcon />
              </button>
              <button
                onClick={() => remove.mutate({ uuid: s.uuid })}
                title="Delete saved search"
                aria-label="Delete saved search"
                className="opacity-0 group-hover:opacity-100 text-zinc-600 hover:text-red-300
                           shrink-0 transition"
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function UpdateIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5V5H10.5" />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M4.5 2.8v10.4a.5.5 0 0 0 .77.42l8-5.2a.5.5 0 0 0 0-.84l-8-5.2a.5.5 0 0 0-.77.42z" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6.5 9.5a2.5 2.5 0 0 0 3.6 0l2-2a2.5 2.5 0 1 0-3.6-3.6l-.8.8" />
      <path d="M9.5 6.5a2.5 2.5 0 0 0-3.6 0l-2 2a2.5 2.5 0 1 0 3.6 3.6l.8-.8" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 8.5l3.5 3.5L13 4.5" />
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11.5 2.5l2 2L6 12l-2.5.5L4 10z" />
    </svg>
  );
}

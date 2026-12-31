'use client';

/**
 * Sidebar section for per-user saved searches (query + filters + sort). Saving
 * captures the current saveable state; clicking one re-applies it (and clears
 * any playlist/person/similar view-mode context so the search actually shows).
 * Scoped to the active library.
 */

import { useMemo, useState } from 'react';
import { trpc } from '@/lib/trpc-client';
import { usePageState } from '@/lib/url-state';
import {
  applySearchPatch, canonicalSearch, searchPayloadOf, type SearchPayload,
} from '@/lib/saved-search-client';
import { slugify } from '@/lib/slugify';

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
  // Keyed on the saveable fields only (url's identity changes every render).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const payload = useMemo<SearchPayload>(() => searchPayloadOf(url), [
    url.query, url.kind, url.orientation, url.quality, url.cameraMake, url.storage,
    url.year, url.tags, url.mentioned, url.minLikes, url.likesBy, url.watched, url.sensitive, url.sort,
    url.shuffle, url.excludeDisliked, url.hasClimax,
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

  // Apply a saved search (shared rule: src/lib/saved-search-client.ts).
  // `play` also starts the slideshow: `item: 'first'` names no real item, so the
  // home page's slideshow re-anchor jumps to the first result once it loads
  // (same path the /play/<slug> link takes).
  const apply = (uuid: string, search: Record<string, unknown>, play = false) => {
    setLastApplied(uuid);
    url.set({
      ...applySearchPatch(search),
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

  // Always shown, so saving is discoverable even before the first search
  // exists (it used to hide itself when empty with no filters set, which left
  // no hint that saving was possible at all). "save current" stays visible but
  // disabled until there's a search/filter/sort worth saving.
  const isEmpty = !!list.data && list.data.length === 0;

  return (
    <section className="mb-5">
      <h3 className="text-[10px] uppercase tracking-wider text-zinc-500 px-3 mb-1.5
                     flex items-center justify-between">
        <span>Saved searches</span>
        {!saving && (
          <button
            onClick={() => setSaving(true)}
            disabled={!hasSaveableState}
            title={hasSaveableState ? 'Save the current search and filters' : 'Search or set a filter first, then save it'}
            className="text-zinc-500 hover:text-zinc-300 normal-case tracking-normal text-xs lowercase
                       disabled:opacity-40 disabled:hover:text-zinc-500 disabled:cursor-default"
          >
            save current
          </button>
        )}
      </h3>
      {isEmpty && !saving && (
        <p className="px-3 text-xs text-zinc-600 leading-relaxed">
          {hasSaveableState
            ? 'Save this search to come back to it (and get a /s/ and /play/ link).'
            : 'Search, filter or sort, then “save current” to keep it here.'}
        </p>
      )}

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

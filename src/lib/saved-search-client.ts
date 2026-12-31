/**
 * Saved-search helpers shared by the desktop sidebar (SavedSearchesSection)
 * and the mobile Saved tab, so both capture, compare and apply a search the
 * same way.
 */
import type { PageState } from '@/lib/url-state';

/** The saveable subset of PageState; mirrors the server's `savedSearchPayload`. */
export interface SearchPayload {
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
  /** "Exclude dislikes" toggle (stored only when on). */
  excludeDisliked?: boolean;
  /** "Has climax" toggle (stored only when on). */
  hasClimax?: boolean;
  watched?: string | null;
  sensitive?: string | null;
  sort?: string | null;
  /** Shuffled (on/off; applying deals a fresh seed, see `applySearchPatch`). */
  shuffle?: boolean;
}

// Order used both to compare and to serialize, so two equal searches produce an
// identical string regardless of key order. Array values (tags/mentioned) keep
// their order — apply restores them verbatim, so a match is exact.
const PAYLOAD_FIELDS = [
  'query', 'kind', 'orientation', 'quality', 'cameraMake', 'storage', 'year',
  'tags', 'mentioned', 'minLikes', 'likesBy', 'excludeDisliked', 'hasClimax', 'watched', 'sensitive', 'sort', 'shuffle',
] as const;

/** Canonical string for a search payload — only meaningful (non-empty) keys, in
 *  a fixed order — so the current filter state and a stored search can be
 *  compared for "is this the one that's applied right now?". */
export function canonicalSearch(src: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const k of PAYLOAD_FIELDS) {
    const v = src[k];
    if (v == null || v === '') continue;
    if (Array.isArray(v)) { if (v.length) out[k] = v; continue; }
    out[k] = v;
  }
  return JSON.stringify(out, PAYLOAD_FIELDS as unknown as string[]);
}

/** Current URL state → the saveable payload (only non-empty keys). */
export function searchPayloadOf(url: PageState): SearchPayload {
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
  if (url.excludeDisliked) p.excludeDisliked = true;
  if (url.hasClimax) p.hasClimax = true;
  if (url.watched != null) p.watched = url.watched;
  if (url.sensitive != null) p.sensitive = url.sensitive;
  if (url.sort != null) p.sort = url.sort;
  if (url.shuffle != null) p.shuffle = true;
  return p;
}

/**
 * URL patch that applies a saved search: reset ALL saveable keys (so filters
 * not in the saved search are cleared), overlay the saved ones, and drop
 * view-mode context. A saved `shuffle: true` becomes a fresh seed, so each
 * apply reshuffles.
 */
export function applySearchPatch(search: Record<string, unknown>): Partial<PageState> {
  const { shuffle, ...rest } = search;
  return {
    query: '', kind: null, orientation: null, quality: null, cameraMake: null,
    storage: null, year: null, tags: [], mentioned: [], minLikes: null, likesBy: null,
    excludeDisliked: false, hasClimax: false, watched: null, sensitive: null, sort: null, shuffle: null, shuffleAnchor: null,
    similar: null, playlist: null, person: null,
    ...(rest as Partial<PageState>),
    ...(shuffle ? { shuffle: Math.floor(Math.random() * 2_000_000_000) } : {}),
  };
}

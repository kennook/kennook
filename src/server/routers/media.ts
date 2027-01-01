import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { router, publicProcedure } from '@/server/trpc';
import { getRawSqlite, ensureLibraryUser } from '@/db/client';
import { getUserSqlite } from '@/db/user-client';
import { floatArrayToBuffer } from '@/ai/embeddings';
import { embedTextOffThread } from '@/ai/embed-client';
import type { Context } from '@/server/trpc';
import { publishToUser, publishToAll } from '@/server/sync-broker';
import { triagePlaybackFailure } from '@/server/video-health/triage';
import { getConfigValue } from '@/server/app-config';
import { NSFW_THRESHOLD, VIOLENCE_THRESHOLD } from '@/lib/sensitive-thresholds';
import { getLibraryBySlug } from '@/server/libraries';
import { getStorageRootPath, resolveMediaPath } from '@/server/storage';
import { enqueue, ensureRunnerStarted } from '@/server/admin/job-runner';
import { purgeMediaItem } from '@/server/media-purge';
import { uniquePath, moveFile } from '@/server/fs-move';

interface MediaRow {
  id: number;
  uuid: string;
  filename: string;
  kind: 'photo' | 'video';
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  captured_at: number | null;
  captured_place: string | null;
  camera_make: string | null;
  camera_model: string | null;
  size_bytes: number | null;
  path: string;
  like_count: number;
  like_avg: number | null;
  like_raters: number;
  rotation: number;
  nsfw_score: number;
  violence_score: number;
  sensitive_override: number | null;
  face_focus_x: number | null;
  face_focus_y: number | null;
}

export const MAX_LIKES = 5;

// SQL fragment for the like columns on a row selecting from media_items `m`:
//   like_count  — the CURRENT user's rating (0-5). The single `?` is user_id.
//   like_avg    — the COMMUNITY average rating across everyone who rated it
//                 (float 0-5, NULL when nobody has), i.e. "what others think".
//   like_raters — how many users have rated it (for context on the average).
// The two aggregates have no placeholder, so bind order is unchanged. Exported
// so the playlist router can include the same columns.
export const LIKE_COUNT_EXPR =
  // like_count is THIS user's rating and can be -1 (a dislike — see setLike).
  // The community aggregates below count positive ratings only, so a dislike is
  // a personal signal that never drags the shown community average negative or
  // counts its owner as a "rater".
  'COALESCE((SELECT count FROM media_likes WHERE media_item_id = m.id AND user_id = ?), 0) AS like_count, ' +
  '(SELECT AVG(count) FROM media_likes WHERE media_item_id = m.id AND count > 0) AS like_avg, ' +
  '(SELECT COUNT(*) FROM media_likes WHERE media_item_id = m.id AND count > 0) AS like_raters';

interface SearchRow extends MediaRow {
  vec_similarity: number;
  fts_score: number | null;
  final_score: number;
}

type SqlParam = string | number | null;

// Asset-ID search: a search query that is a bare UUID resolves directly to
// that single item instead of running semantic/FTS search. This is what makes
// a deep link (`?q=<uuid>`) load exactly one asset into the results so the
// viewer can open it — e.g. the admin "open in KenNook" link off a scanned tile.
const ASSET_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isAssetId(query: string): boolean {
  return ASSET_ID_RE.test(query.trim());
}

const orientationSchema = z.enum(['portrait', 'landscape', 'square']).optional();
const watchedSchema = z.enum(['watched', 'unwatched']).optional();
const qualitySchema = z.enum(['sd', 'hd', '4k']).optional();
const sortSchema = z.enum([
  'taken-desc', 'taken-asc', // capture date (EXIF, falls back to added date)
  'added-desc', 'added-asc', // date added to the library (created_at)
  'likes',                   // this user's 1–5 rating
  'likes-all',               // summed likes across all users
  'views',                   // total views across all users
  'viewed',                  // this user's most-recently-VIEWED first
  'rated',                   // this user's most-recently-RATED first
]).optional();

// Resolution-tier expression, keyed off the SHORTER side so portrait phone
// clips (1080×1920) tier the same as landscape 1080p. Three simple buckets:
//   sd  = <720  ·  hd = 720–2159  ·  4k = ≥2160.
// Scalar min() returns NULL if either dimension is NULL, so items missing
// dimensions fall through to NULL and drop out of the facet (HAVING) and any
// quality filter — same null-safety the orientation facet relies on. Applies
// to photos and videos alike (both store width/height).
const QUALITY_TIER_SQL = `
  CASE
    WHEN min(m.width, m.height) >= 2160 THEN '4k'
    WHEN min(m.width, m.height) >= 720  THEN 'hd'
    WHEN min(m.width, m.height) >= 1    THEN 'sd'
    ELSE NULL
  END`;

// Filters applicable to every view (list, search, similar). Kept as a single
// schema so the API is consistent and easy to extend.
const filterShape = z.object({
  kind: z.enum(['photo', 'video']).optional(),
  orientation: orientationSchema,
  /** Resolution tier (shorter side): 'sd' <720, 'hd' 720–2159, '4k' ≥2160. */
  quality: qualitySchema,
  cameraMake: z.string().optional(),
  /** storage_locations.id — filter to one BYOC source. Keyed by id (not name)
   *  because a library can hold two sources with the same name. */
  storage: z.number().int().optional(),
  year: z.number().int().min(1900).max(2100).optional(),
  tags: z.array(z.string()).optional(),
  /** "Mentioned" tags — derived from the spoken transcript (media_tags
   *  source='transcript'). A separate axis from visual `tags` so users can
   *  filter by what's SAID vs what's SEEN. */
  mentioned: z.array(z.string()).optional(),
  minLikes: z.number().int().min(1).max(MAX_LIKES).optional(),
  /** Whose ratings `minLikes` reads: 'mine' (default) = this user's own
   *  rating; 'everyone' = the community average over every user who gave it a
   *  positive rating (same aggregate as the DTO's communityLikeAvg). */
  likesBy: z.enum(['mine', 'everyone']).optional(),
  /** Drop items THIS user disliked (the mutually-exclusive -1 rating). */
  excludeDisliked: z.boolean().optional(),
  /** Only videos THIS user has marked a climax on (media_climax is per-user). */
  hasClimax: z.boolean().optional(),
  watched: watchedSchema,
  /** UUID of a person (from `people`) — limits results to items where at
   *  least one detected face belongs to this person. */
  person: z.string().optional(),
  /** Sensitive-content filter:
   *    'hide' → drop items where either NSFW or violence is above threshold;
   *    'only' → keep ONLY those items (review mode).
   *  Unset → no filter; flagged items still surface (with a badge). */
  sensitive: z.enum(['hide', 'only']).optional(),
  /** Result ordering. Unset → each view's natural default (browse: newest by
   *  capture date; search/similar: relevance). When `shuffleSeed` is set it
   *  overrides `sort` with a stable seeded random order. */
  sort: sortSchema,
  shuffleSeed: z.number().int().optional(),
  /** When shuffling, pin this item's uuid to the very top (Spotify-style
   *  "shuffle from the current track") so the item you were on stays first and
   *  everything else scatters. Ignored unless `shuffleSeed` is set. */
  shuffleAnchor: z.string().optional(),
});
export type MediaFilters = z.infer<typeof filterShape>;

// Build the ORDER BY clause + bind params for a list/search/similar query.
// `shuffleSeed` (when present) wins with a deterministic seeded permutation —
// stable across pages/reloads so the shuffle (and the slideshow that walks the
// same array) doesn't re-scramble per page. Otherwise honor `sort`; when
// neither is set, fall back to the caller's natural order (`fallback`, e.g.
// relevance for search). Non-chronological sorts get a captured-date tiebreaker
// so ties (0 likes/views) stay deterministic across pages.
const CHRON_TIEBREAK = 'COALESCE(m.captured_at, m.created_at) DESC';

function buildOrderBy(
  filters: MediaFilters,
  fallback: string,
  /** Optional priority key prepended to EVERY ordering below (sort AND shuffle),
   *  e.g. search passes "float user-tag / bookmark matches to the top" so a
   *  deliberate label wins regardless of the active sort. References only columns
   *  available in the caller's query. */
  leadExpr?: string,
  /** The current user id — needed only by the per-user time sorts
   *  ('viewed' / 'rated'), which rank by THIS user's last-viewed / last-rated
   *  timestamp. Bound via the returned `params` (spliced before LIMIT/OFFSET at
   *  every call site). */
  userId?: number,
): { sql: string; params: SqlParam[] } {
  // EVERY ordering ends with `m.id` — the primary key, so a fully-unique final
  // tiebreak. Without it, ties (shuffle_key hash collisions, equal timestamps,
  // equal like/view counts, equal relevance scores) leave those rows' relative
  // order UNDEFINED, so SQLite may sort them differently between the page-1 and
  // page-2 OFFSET queries — an item then straddles the boundary and lands in
  // BOTH pages. In the accumulated infinite list that's a duplicate uuid, which
  // React flags as "two children with the same key". m.id makes the order
  // strictly total, so offset pagination is stable.
  const TIEBREAK = 'm.id';
  const LEAD = leadExpr ? `${leadExpr}, ` : '';
  if (filters.shuffleSeed != null) {
    // shuffle_key is a custom SQL function registered per connection (see
    // src/db/client.ts) — a proper avalanche hash, stable per seed. An optional
    // anchor uuid is pinned to the very top: `(m.uuid = ?)` is 1 for the anchor
    // and 0 for everything else, so DESC floats it first; the rest scatter by
    // shuffle_key.
    if (filters.shuffleAnchor) {
      return {
        sql: `ORDER BY ${LEAD}(m.uuid = ?) DESC, shuffle_key(m.id, ?), ${TIEBREAK}`,
        params: [filters.shuffleAnchor, filters.shuffleSeed],
      };
    }
    return { sql: `ORDER BY ${LEAD}shuffle_key(m.id, ?), ${TIEBREAK}`, params: [filters.shuffleSeed] };
  }
  let expr: string;
  // Params the chosen ORDER BY expression binds (the per-user time sorts need
  // the user id). Spliced after the WHERE params and before LIMIT/OFFSET.
  const orderParams: SqlParam[] = [];
  switch (filters.sort) {
    case 'taken-desc': expr = 'COALESCE(m.captured_at, m.created_at) DESC'; break;
    case 'taken-asc':  expr = 'COALESCE(m.captured_at, m.created_at) ASC'; break;
    case 'added-desc': expr = 'm.created_at DESC'; break;
    case 'added-asc':  expr = 'm.created_at ASC'; break;
    case 'likes':      expr = `like_count DESC, ${CHRON_TIEBREAK}`; break;
    case 'likes-all':  expr = `(SELECT COALESCE(SUM(count), 0) FROM media_likes WHERE media_item_id = m.id AND count > 0) DESC, ${CHRON_TIEBREAK}`; break;
    case 'views':      expr = `(SELECT COALESCE(SUM(view_count), 0) FROM media_views WHERE media_item_id = m.id) DESC, ${CHRON_TIEBREAK}`; break;
    // This user's last-viewed / last-rated time. The correlated subquery is NULL
    // for items they've never viewed/rated; under DESC, SQLite sorts NULLs LAST,
    // so unseen/unrated items fall to the bottom (ordered by recency via the
    // tiebreak) — exactly "recently <X> first, the rest after".
    case 'viewed':
      expr = `(SELECT viewed_at FROM media_views WHERE media_item_id = m.id AND user_id = ?) DESC, ${CHRON_TIEBREAK}`;
      orderParams.push(userId ?? 0);
      break;
    case 'rated':
      expr = `(SELECT updated_at FROM media_likes WHERE media_item_id = m.id AND user_id = ?) DESC, ${CHRON_TIEBREAK}`;
      orderParams.push(userId ?? 0);
      break;
    default:           expr = fallback;
  }
  return { sql: `ORDER BY ${LEAD}${expr}, ${TIEBREAK}`, params: orderParams };
}

// Records that the current user has INTERACTED with the item (like, tag,
// playlist add) — ensures a media_views row exists so the "seen" flag/filter
// works, WITHOUT touching view_count (an interaction isn't a watch). Idempotent;
// the first viewed_at sticks.
function markViewed(
  sqlite: ReturnType<typeof getRawSqlite>,
  userId: number,
  mediaItemId: number,
) {
  ensureLibraryUser(sqlite, userId);
  sqlite.prepare(`
    INSERT INTO media_views (user_id, media_item_id, viewed_at)
    VALUES (?, ?, ?)
    ON CONFLICT (user_id, media_item_id) DO NOTHING
  `).run(userId, mediaItemId, Date.now());
}

// Records an actual WATCH (the user opened the item in the viewer): bumps the
// per-user view_count and refreshes viewed_at to the latest watch. The viewer
// dedupes per session, so this fires once per genuine open — not on re-renders
// or a looping slideshow. Feeds future relevance ranking.
function recordWatch(
  sqlite: ReturnType<typeof getRawSqlite>,
  userId: number,
  mediaItemId: number,
) {
  ensureLibraryUser(sqlite, userId);
  sqlite.prepare(`
    INSERT INTO media_views (user_id, media_item_id, viewed_at, view_count)
    VALUES (?, ?, ?, 1)
    ON CONFLICT (user_id, media_item_id)
    DO UPDATE SET view_count = view_count + 1, viewed_at = excluded.viewed_at
  `).run(userId, mediaItemId, Date.now());
}

// Exported so the playlist router can mark items viewed when they're added
// to a playlist (which counts as an interaction).
export function markItemViewedByUuid(
  librarySlug: string,
  userId: number,
  uuid: string,
) {
  const sqlite = getRawSqlite(librarySlug);
  const item = sqlite.prepare(
    'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
  ).get(uuid) as { id: number } | undefined;
  if (!item) return;
  markViewed(sqlite, userId, item.id);
}

// ─── Filter SQL builder ───────────────────────────────────────────────────
//
// Builds a WHERE-clause body (without the leading `WHERE`) plus the matching
// parameter array. SQLite comparisons against NULL evaluate to NULL (≈ false
// in WHERE), so items missing width/height/camera_make naturally drop out of
// "portrait" or "iPhone" filters without explicit IS NOT NULL guards.

interface FilterClauses {
  where: string;
  params: SqlParam[];
}

function buildFilterClauses(filters: MediaFilters, ctx: Context): FilterClauses {
  // media_items belong to the SHARED library (same for everyone); likes/views
  // below are scoped to the real signed-in user.
  const where: string[] = ['m.user_id = ?', 'm.deleted_at IS NULL'];
  const params: SqlParam[] = [ctx.sharedUserId];

  if (filters.kind) {
    where.push('m.kind = ?');
    params.push(filters.kind);
  }
  if (filters.orientation === 'portrait') where.push('m.height > m.width');
  else if (filters.orientation === 'landscape') where.push('m.width > m.height');
  else if (filters.orientation === 'square') where.push('m.width = m.height AND m.width > 0');

  if (filters.quality) {
    where.push(`(${QUALITY_TIER_SQL}) = ?`);
    params.push(filters.quality);
  }

  if (filters.cameraMake) {
    where.push('m.camera_make = ?');
    params.push(filters.cameraMake);
  }
  if (filters.storage != null) {
    where.push('m.storage_location_id = ?');
    params.push(filters.storage);
  }
  if (filters.year != null) {
    where.push(`strftime('%Y', m.captured_at / 1000, 'unixepoch') = ?`);
    params.push(String(filters.year));
  }
  if (filters.tags && filters.tags.length > 0) {
    // Within-facet semantics: OR (user wants items with ANY of the selected
    // tags). Across-facet semantics: AND (other filters apply too).
    // Scoped to SEEN tags (visual 'auto' + manual 'user') — transcript-derived
    // tags have their own `mentioned` axis below.
    const placeholders = filters.tags.map(() => '?').join(',');
    // Scoped to what this user can SEE (auto + shared + their own) — matches the
    // facet chips. Others' private tags aren't filterable (they're invisible).
    where.push(`m.id IN (
      SELECT DISTINCT mt.media_item_id FROM media_tags mt
      JOIN tags t ON t.id = mt.tag_id
      WHERE mt.source IN ('auto', 'user') AND t.name IN (${placeholders})
        AND (mt.source != 'user' OR mt.visibility = 'shared' OR mt.created_by = ?)
    )`);
    for (const t of filters.tags) params.push(t);
    params.push(ctx.userId);
  }
  if (filters.mentioned && filters.mentioned.length > 0) {
    // SAID tags — items whose transcript mentioned ANY of the selected terms.
    const placeholders = filters.mentioned.map(() => '?').join(',');
    where.push(`m.id IN (
      SELECT DISTINCT mt.media_item_id FROM media_tags mt
      JOIN tags t ON t.id = mt.tag_id
      WHERE mt.source = 'transcript' AND t.name IN (${placeholders})
    )`);
    for (const t of filters.mentioned) params.push(t);
  }

  if (filters.minLikes != null && filters.likesBy === 'everyone') {
    // Community-scoped: average of everyone's positive ratings. Dislikes (-1)
    // are personal signals and stay out of the average, matching like_avg.
    where.push(`(
      SELECT AVG(ml.count) FROM media_likes ml
      WHERE ml.media_item_id = m.id AND ml.count > 0
    ) >= ?`);
    params.push(filters.minLikes);
  } else if (filters.minLikes != null) {
    // User-scoped: each user has their own likes. EXISTS subquery instead of
    // JOIN so we don't need to also alter SELECT/GROUP BY in callers.
    where.push(`EXISTS (
      SELECT 1 FROM media_likes ml
      WHERE ml.media_item_id = m.id
        AND ml.user_id = ?
        AND ml.count >= ?
    )`);
    params.push(ctx.userId, filters.minLikes);
  }

  if (filters.hasClimax) {
    where.push(`EXISTS (
      SELECT 1 FROM media_climax mc
      WHERE mc.media_item_id = m.id AND mc.user_id = ?
    )`);
    params.push(ctx.userId);
  }

  if (filters.excludeDisliked) {
    // Hide items this user disliked (the single mutually-exclusive -1 row).
    where.push(`NOT EXISTS (
      SELECT 1 FROM media_likes ml
      WHERE ml.media_item_id = m.id
        AND ml.user_id = ?
        AND ml.count < 0
    )`);
    params.push(ctx.userId);
  }

  if (filters.watched === 'watched') {
    where.push(`EXISTS (
      SELECT 1 FROM media_views mv
      WHERE mv.media_item_id = m.id AND mv.user_id = ?
    )`);
    params.push(ctx.userId);
  } else if (filters.watched === 'unwatched') {
    where.push(`NOT EXISTS (
      SELECT 1 FROM media_views mv
      WHERE mv.media_item_id = m.id AND mv.user_id = ?
    )`);
    params.push(ctx.userId);
  }

  if (filters.person) {
    // people lives in user.db, media_faces in library.db — so we
    // resolve the uuid → numeric id here (small lookup, one row) and
    // then constrain media_items via EXISTS on the local media_faces.
    const userDb = getUserSqlite();
    const p = userDb.prepare(
      'SELECT id FROM people WHERE uuid = ? AND user_id = ?',
    ).get(filters.person, ctx.sharedUserId) as { id: number } | undefined;
    if (p) {
      where.push(`EXISTS (
        SELECT 1 FROM media_faces mf
        WHERE mf.media_item_id = m.id AND mf.person_id = ?
      )`);
      params.push(p.id);
    } else {
      // Unknown person → force-empty result rather than ignoring the filter.
      where.push('1 = 0');
    }
  }

  // Effective sensitivity = manual override if set (1/0), else auto-detection.
  // Mirror of effectiveSensitive() from sensitive-thresholds.ts, in SQL.
  if (filters.sensitive === 'hide') {
    where.push('COALESCE(m.sensitive_override, CASE WHEN m.nsfw_score >= ? OR m.violence_score >= ? THEN 1 ELSE 0 END) = 0');
    params.push(NSFW_THRESHOLD, VIOLENCE_THRESHOLD);
  } else if (filters.sensitive === 'only') {
    where.push('COALESCE(m.sensitive_override, CASE WHEN m.nsfw_score >= ? OR m.violence_score >= ? THEN 1 ELSE 0 END) = 1');
    params.push(NSFW_THRESHOLD, VIOLENCE_THRESHOLD);
  }

  return { where: where.join(' AND '), params };
}

// Strip one filter key — used for drill-down facets so that a facet's counts
// reflect the rest of the user's filters without filtering itself out.
function withoutKey(filters: MediaFilters, key: keyof MediaFilters): MediaFilters {
  return { ...filters, [key]: undefined };
}

// ─── Facets ───────────────────────────────────────────────────────────────

export interface FacetCounts {
  kinds: Array<{ value: 'photo' | 'video'; count: number }>;
  orientations: Array<{ value: 'portrait' | 'landscape' | 'square'; count: number }>;
  qualities: Array<{ value: 'sd' | 'hd' | '4k'; count: number }>;
  cameras: Array<{ value: string; count: number }>;
  /** BYOC storage sources holding items. `value` is the storage id; `name` +
   *  `root` (config root_path) let the UI disambiguate same-named sources. */
  storages: Array<{ value: number; name: string; root: string; count: number }>;
  years: Array<{ value: number; count: number }>;
  tags: Array<{ value: string; count: number }>;
  /** Transcript-derived tags (source='transcript') — the "Mentioned" axis. */
  mentioned: Array<{ value: string; count: number }>;
}

interface FacetContext {
  /** Text query: facets reflect items closest to this query in CLIP space. */
  query?: string;
  /** Similar-mode source: facets reflect items closest to this item. */
  similarToUuid?: string;
}

/**
 * Get the candidate set of media_item IDs to aggregate facets over.
 *
 * - No context: null (aggregate over the whole filtered library)
 * - Query: top-500 vector matches to the query
 * - Similar: top-500 nearest neighbors of the source item (excluding source)
 *
 * Using 500 keeps us under SQLite's 999-parameter limit for IN clauses while
 * giving enough breadth for meaningful facet counts.
 */
async function getCandidateIds(
  sqlite: ReturnType<typeof getRawSqlite>,
  ctx: Context,
  opts: FacetContext,
): Promise<number[] | null> {
  if (opts.query) {
    // Asset-ID query → facets reflect just that one item (no embedding work).
    if (isAssetId(opts.query)) {
      const row = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND user_id = ? AND deleted_at IS NULL',
      ).get(opts.query.trim(), ctx.sharedUserId) as { id: number } | undefined;
      return row ? [row.id] : [];
    }
    const queryEmbed = await embedTextOffThread(opts.query);
    const queryBuf = floatArrayToBuffer(queryEmbed);
    const rows = sqlite.prepare(`
      SELECT rowid AS id, distance FROM media_embeddings
      WHERE embedding MATCH ?
        AND k = 500
      ORDER BY distance
    `).all(queryBuf) as unknown as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }
  if (opts.similarToUuid) {
    const source = sqlite.prepare(`
      SELECT id FROM media_items WHERE uuid = ? AND user_id = ? AND deleted_at IS NULL
    `).get(opts.similarToUuid, ctx.sharedUserId) as { id: number } | undefined;
    if (!source) return [];
    const embRow = sqlite.prepare(
      'SELECT embedding FROM media_embeddings WHERE rowid = ?',
    ).get(BigInt(source.id)) as { embedding: Uint8Array } | undefined;
    if (!embRow) return [];
    const rows = sqlite.prepare(`
      SELECT rowid AS id, distance FROM media_embeddings
      WHERE embedding MATCH ?
        AND k = 501
      ORDER BY distance
    `).all(embRow.embedding) as unknown as Array<{ id: number }>;
    return rows.map((r) => r.id).filter((id) => id !== source.id);
  }
  return null;
}

async function computeFacets(
  filters: MediaFilters,
  ctx: Context,
  facetCtx: FacetContext,
): Promise<FacetCounts> {
  const sqlite = getRawSqlite(ctx.library.slug);

  // Candidate set narrows facet aggregation to "what's relevant right now".
  // null = no narrowing (recent mode); empty array = no matches at all.
  const candidateIds = await getCandidateIds(sqlite, ctx, facetCtx);

  const empty: FacetCounts = { kinds: [], orientations: [], qualities: [], cameras: [], storages: [], years: [], tags: [], mentioned: [] };
  if (candidateIds !== null && candidateIds.length === 0) return empty;

  // Build a candidate-membership clause + parameter array (or pass-through
  // when there's no context narrowing).
  const candidateClause = candidateIds === null
    ? ''
    : `AND m.id IN (${candidateIds.map(() => '?').join(',')})`;
  const candidateParams: SqlParam[] = candidateIds ?? [];

  // For each facet: filter clauses excluding this facet's own key + candidate
  // membership + group/order.
  const facet = (key: keyof MediaFilters) => {
    const f = buildFilterClauses(withoutKey(filters, key), ctx);
    return { where: f.where, params: [...f.params, ...candidateParams] };
  };

  const kf = facet('kind');
  const kinds = sqlite.prepare(`
    SELECT m.kind AS value, COUNT(*) AS count
    FROM media_items m
    WHERE ${kf.where} ${candidateClause}
    GROUP BY m.kind
    ORDER BY count DESC
  `).all(...kf.params) as unknown as FacetCounts['kinds'];

  const of_ = facet('orientation');
  const orientations = sqlite.prepare(`
    SELECT
      CASE
        WHEN m.height > m.width THEN 'portrait'
        WHEN m.width > m.height THEN 'landscape'
        WHEN m.width = m.height AND m.width > 0 THEN 'square'
        ELSE NULL
      END AS value,
      COUNT(*) AS count
    FROM media_items m
    WHERE ${of_.where} ${candidateClause}
    GROUP BY value
    HAVING value IS NOT NULL
    ORDER BY count DESC
  `).all(...of_.params) as unknown as FacetCounts['orientations'];

  const qf = facet('quality');
  const qualities = sqlite.prepare(`
    SELECT ${QUALITY_TIER_SQL} AS value, COUNT(*) AS count
    FROM media_items m
    WHERE ${qf.where} ${candidateClause}
    GROUP BY value
    HAVING value IS NOT NULL
    ORDER BY count DESC
  `).all(...qf.params) as unknown as FacetCounts['qualities'];

  const cf = facet('cameraMake');
  const cameras = sqlite.prepare(`
    SELECT m.camera_make AS value, COUNT(*) AS count
    FROM media_items m
    WHERE ${cf.where} AND m.camera_make IS NOT NULL ${candidateClause}
    GROUP BY m.camera_make
    ORDER BY count DESC, value ASC
    LIMIT 20
  `).all(...cf.params) as unknown as FacetCounts['cameras'];

  const sf = facet('storage');
  const storages = (sqlite.prepare(`
    SELECT m.storage_location_id AS value, sl.name AS name, sl.config AS config, COUNT(*) AS count
    FROM media_items m
    JOIN storage_locations sl ON sl.id = m.storage_location_id
    WHERE ${sf.where} ${candidateClause}
    GROUP BY m.storage_location_id
    ORDER BY count DESC, name ASC
  `).all(...sf.params) as unknown as Array<{ value: number; name: string; config: string; count: number }>)
    .map(({ value, name, config, count }) => {
      // config is JSON text — pull root_path for the UI's same-name disambiguation.
      let root = '';
      try { root = (JSON.parse(config) as { root_path?: string }).root_path ?? ''; } catch { /* leave blank */ }
      return { value, name, root, count };
    });

  const yf = facet('year');
  const years = (sqlite.prepare(`
    SELECT strftime('%Y', m.captured_at / 1000, 'unixepoch') AS value, COUNT(*) AS count
    FROM media_items m
    WHERE ${yf.where} AND m.captured_at IS NOT NULL ${candidateClause}
    GROUP BY value
    ORDER BY value DESC
    LIMIT 15
  `).all(...yf.params) as unknown as Array<{ value: string; count: number }>)
    .map((r) => ({ value: parseInt(r.value, 10), count: r.count }));

  const tf = facet('tags');
  // Display scope: auto tags (communal enrichment) + SHARED user tags (anyone's)
  // + this user's OWN tags. Others' PRIVATE tags never appear. (Mirrors
  // bookmarks: shared is visible to all, private is owner-only.)
  const tags = sqlite.prepare(`
    SELECT t.name AS value, COUNT(DISTINCT m.id) AS count
    FROM media_items m
    JOIN media_tags mt ON mt.media_item_id = m.id
    JOIN tags t ON t.id = mt.tag_id
    WHERE ${tf.where} AND mt.source IN ('auto', 'user') ${candidateClause}
      AND (mt.source != 'user' OR mt.visibility = 'shared' OR mt.created_by = ?)
    GROUP BY t.id
    ORDER BY count DESC, value ASC
    LIMIT 30
  `).all(...tf.params, ctx.userId) as unknown as FacetCounts['tags'];

  const mf = facet('mentioned');
  const mentioned = sqlite.prepare(`
    SELECT t.name AS value, COUNT(DISTINCT m.id) AS count
    FROM media_items m
    JOIN media_tags mt ON mt.media_item_id = m.id
    JOIN tags t ON t.id = mt.tag_id
    WHERE ${mf.where} AND mt.source = 'transcript' ${candidateClause}
    GROUP BY t.id
    ORDER BY count DESC, value ASC
    LIMIT 30
  `).all(...mf.params) as unknown as FacetCounts['mentioned'];

  return { kinds, orientations, qualities, cameras, storages, years, tags, mentioned };
}

// ─── Router ───────────────────────────────────────────────────────────────

export const mediaRouter = router({
  list: publicProcedure
    .input(z.object({
      limit: z.number().min(1).max(500).default(60),
      offset: z.number().min(0).default(0),
      // Cursor is the path used by useInfiniteQuery on mobile. When set, it
      // overrides `offset`. Desktop pagination still uses `offset`; both
      // shapes coexist so we didn't have to fork the endpoint.
      cursor: z.number().min(0).optional(),
      ...filterShape.shape,
    }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(ctx.library.slug);
      const { where, params } = buildFilterClauses(input, ctx);
      const order = buildOrderBy(input, 'COALESCE(m.captured_at, m.created_at) DESC', undefined, ctx.userId);
      const effectiveOffset = input.cursor ?? input.offset;
      // Fetch limit+1 to detect a next page without a separate COUNT(*).
      const rows = sqlite.prepare(`
        SELECT m.id, m.uuid, m.filename, m.kind, m.width, m.height, m.duration_ms,
               m.captured_at, m.captured_place, m.camera_make, m.camera_model,
               m.size_bytes, m.path, m.rotation, m.nsfw_score, m.violence_score, m.sensitive_override,
               m.face_focus_x, m.face_focus_y,
               ${LIKE_COUNT_EXPR}
        FROM media_items m
        WHERE ${where}
        ${order.sql}
        LIMIT ? OFFSET ?
      `).all(ctx.userId, ...params, ...order.params, input.limit + 1, effectiveOffset) as unknown as MediaRow[];
      const hasMore = rows.length > input.limit;
      // Exact total over the same filter clause — cheap (indexed COUNT) and
      // lets the UI show "Page X of Y" + a jump-to-last control. The leading
      // user_id placeholder is already in `params`.
      const total = sqlite.prepare(
        `SELECT COUNT(*) AS n FROM media_items m WHERE ${where}`,
      ).get(...params) as { n: number };
      return {
        items: rows.slice(0, input.limit).map((r) => rowToDto(r, ctx.library.slug)),
        hasMore,
        totalCount: total.n,
        nextCursor: hasMore ? effectiveOffset + input.limit : undefined,
      };
    }),

  get: publicProcedure
    .input(z.object({ id: z.number() }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(ctx.library.slug);
      const row = sqlite.prepare(`
        SELECT m.id, m.uuid, m.filename, m.kind, m.width, m.height, m.duration_ms,
               m.captured_at, m.captured_place, m.camera_make, m.camera_model,
               m.size_bytes, m.path, m.rotation, m.nsfw_score, m.violence_score, m.sensitive_override,
               m.face_focus_x, m.face_focus_y,
               ${LIKE_COUNT_EXPR}
        FROM media_items m
        WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL
      `).get(ctx.userId, input.id, ctx.sharedUserId) as unknown as MediaRow | undefined;
      if (!row) throw new Error('Not found');
      return rowToDto(row, ctx.library.slug);
    }),

  // Lazy-fetched item details — caption, OCR, tags, transcript, statuses.
  // Used by the viewer to surface AI-extracted metadata + debug fields for
  // verifying search relevance. Cross-library aware: pass librarySlug
  // explicitly (e.g. for items shown in a multi-library playlist).
  getDetails: publicProcedure
    .input(z.object({
      uuid: z.string(),
      librarySlug: z.string().optional(),
    }))
    .query(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const row = sqlite.prepare(`
        SELECT id, uuid, sha256, ai_caption, ai_summary, ocr_text, transcript,
               enrichment_status, embedding_status
        FROM media_items
        WHERE uuid = ? AND deleted_at IS NULL
      `).get(input.uuid) as {
        id: number;
        uuid: string;
        sha256: string | null;
        ai_caption: string | null;
        ai_summary: string | null;
        ocr_text: string | null;
        transcript: string | null;
        enrichment_status: string;
        embedding_status: string;
      } | undefined;
      if (!row) throw new Error('Not found');

      // Display scope: auto tags + SHARED user tags (anyone's) + this user's OWN.
      // `mine` flags the editable ones; others' private tags are never returned.
      const tagRows = sqlite.prepare(`
        SELECT t.name, mt.confidence, mt.source, mt.visibility,
               (mt.created_by = ?) AS mine
        FROM media_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.media_item_id = ?
          AND (mt.source != 'user' OR mt.visibility = 'shared' OR mt.created_by = ?)
        ORDER BY mine DESC, mt.source DESC, t.name
      `).all(ctx.userId, row.id, ctx.userId) as Array<{ name: string; confidence: number | null; source: string; visibility: string; mine: number }>;

      return {
        uuid: row.uuid,
        librarySlug: slug,
        sha256: row.sha256,
        aiCaption: row.ai_caption,
        aiSummary: row.ai_summary,
        ocrText: row.ocr_text,
        transcript: row.transcript,
        enrichmentStatus: row.enrichment_status,
        embeddingStatus: row.embedding_status,
        tags: tagRows,
      };
    }),

  /** Detected face boxes + the stored focal point for an item — powers the
   *  face-framing debug overlay. Boxes are normalized to 0..1 of the image so
   *  the client can draw them at any size. */
  faceBoxes: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .query(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const row = sqlite.prepare(
        `SELECT id, width, height, face_focus_x, face_focus_y, face_status
           FROM media_items WHERE uuid = ? AND deleted_at IS NULL`,
      ).get(input.uuid) as {
        id: number; width: number | null; height: number | null;
        face_focus_x: number | null; face_focus_y: number | null; face_status: string | null;
      } | undefined;
      if (!row) return null;
      const w = row.width ?? 0, h = row.height ?? 0;
      const raw = sqlite.prepare(
        `SELECT bbox_x, bbox_y, bbox_w, bbox_h, confidence FROM media_faces WHERE media_item_id = ?`,
      ).all(row.id) as Array<{ bbox_x: number; bbox_y: number; bbox_w: number; bbox_h: number; confidence: number | null }>;
      const faces = w > 0 && h > 0
        ? raw.map((f) => ({ x: f.bbox_x / w, y: f.bbox_y / h, w: f.bbox_w / w, h: f.bbox_h / h, confidence: f.confidence }))
        : [];
      return {
        width: row.width, height: row.height,
        faceStatus: row.face_status,
        focusX: row.face_focus_x, focusY: row.face_focus_y,
        faces,
      };
    }),

  similar: publicProcedure
    .input(z.object({
      uuid: z.string(),
      limit: z.number().min(1).max(500).default(60),
      offset: z.number().min(0).default(0),
      cursor: z.number().min(0).optional(),
      ...filterShape.shape,
    }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(ctx.library.slug);

      const source = sqlite.prepare(`
        SELECT m.id, m.uuid, m.filename, m.kind, m.width, m.height, m.duration_ms,
               m.captured_at, m.captured_place, m.camera_make, m.camera_model,
               m.size_bytes, m.path, m.rotation, m.nsfw_score, m.violence_score, m.sensitive_override,
               m.face_focus_x, m.face_focus_y,
               ${LIKE_COUNT_EXPR}
        FROM media_items m
        WHERE m.uuid = ? AND m.user_id = ? AND m.deleted_at IS NULL
      `).get(ctx.userId, input.uuid, ctx.sharedUserId) as unknown as MediaRow | undefined;

      if (!source) throw new Error('Source item not found');

      const embRow = sqlite.prepare(
        'SELECT embedding FROM media_embeddings WHERE rowid = ?',
      ).get(BigInt(source.id)) as { embedding: Uint8Array } | undefined;

      if (!embRow) return {
        source: rowToDto(source, ctx.library.slug),
        items: [],
        hasMore: false,
      };

      // Apply structural filters on the joined media_items row. The vector
      // KNN already operates on the full embedding table, then the structural
      // WHERE narrows results.
      const { where, params } = buildFilterClauses(input, ctx);
      // Nearest-neighbor ranking is the natural default; explicit sort/shuffle overrides.
      const order = buildOrderBy(input, 'v.vec_similarity DESC', undefined, ctx.userId);

      const effectiveOffset = input.cursor ?? input.offset;
      // Use offset+limit+1 to support pagination + hasMore detection. k is
      // tuned to comfortably exceed any reasonable offset+limit so vector
      // results don't run out before pagination does.
      const k = Math.max(500, effectiveOffset + input.limit + 2);
      const rows = sqlite.prepare(`
        WITH vec_results AS (
          SELECT rowid AS id,
                 distance,
                 MAX(0.0, 1.0 - (distance * distance) / 2.0) AS vec_similarity
          FROM media_embeddings
          WHERE embedding MATCH ?
            AND k = ?
          ORDER BY distance
        )
        SELECT
          m.id, m.uuid, m.filename, m.kind, m.width, m.height, m.duration_ms,
          m.captured_at, m.captured_place, m.camera_make, m.camera_model,
          m.size_bytes, m.path, m.rotation, m.nsfw_score, m.violence_score, m.sensitive_override,
          ${LIKE_COUNT_EXPR},
          v.vec_similarity AS vec_similarity,
          CAST(NULL AS REAL) AS fts_score,
          v.vec_similarity AS final_score
        FROM vec_results v
        JOIN media_items m ON m.id = v.id
        WHERE ${where} AND m.id != ?
        ${order.sql}
        LIMIT ? OFFSET ?
      `).all(
        embRow.embedding, k,
        ctx.userId,           // for LIKE_COUNT_EXPR in SELECT
        ...params,            // filter params (incl. minLikes if set)
        source.id,
        ...order.params,      // shuffle seed, if shuffling
        input.limit + 1, effectiveOffset,
      ) as unknown as SearchRow[];

      const hasMore = rows.length > input.limit;
      return {
        source: rowToDto(source, ctx.library.slug),
        items: rows.slice(0, input.limit).map((r) => ({
          ...rowToDto(r, ctx.library.slug),
          scores: { vector: r.vec_similarity, fts: r.fts_score, final: r.final_score },
        })),
        hasMore,
        nextCursor: hasMore ? effectiveOffset + input.limit : undefined,
      };
    }),

  search: publicProcedure
    .input(z.object({
      query: z.string().min(1).max(500),
      limit: z.number().min(1).max(500).default(60),
      offset: z.number().min(0).default(0),
      cursor: z.number().min(0).optional(),
      ...filterShape.shape,
    }))
    .query(async ({ input, ctx }) => {
      const sqlite = getRawSqlite(ctx.library.slug);

      // Asset-ID search: a bare UUID resolves to exactly that item, skipping
      // the embedding + FTS work entirely. Filters are intentionally ignored —
      // an explicit ID lookup should always find its target regardless of the
      // active facet filters (otherwise a deep link could "fail" just because
      // a leftover filter excludes the item).
      if (isAssetId(input.query)) {
        const row = sqlite.prepare(`
          SELECT m.id, m.uuid, m.filename, m.kind, m.width, m.height, m.duration_ms,
                 m.captured_at, m.captured_place, m.camera_make, m.camera_model,
                 m.size_bytes, m.path, m.rotation, m.nsfw_score, m.violence_score, m.sensitive_override,
               m.face_focus_x, m.face_focus_y,
                 ${LIKE_COUNT_EXPR}
          FROM media_items m
          WHERE m.uuid = ? AND m.user_id = ? AND m.deleted_at IS NULL
        `).get(ctx.userId, input.query.trim(), ctx.sharedUserId) as unknown as MediaRow | undefined;
        type SearchMatch = { source: 'ocr' | 'transcript' | 'bookmark'; tStartMs: number | null; tEndMs: number | null; text: string };
        return {
          items: row
            ? [{
                ...rowToDto(row, ctx.library.slug),
                // Exact ID match — report a full-confidence score so the item
                // shape matches the semantic-search branch (no union for
                // consumers) and any score badge reads as a 100% hit.
                scores: { vector: 1, fts: null as number | null, final: 1 },
                matches: [] as SearchMatch[],
              }]
            : [],
          hasMore: false,
          nextCursor: undefined as number | undefined,
        };
      }

      const queryEmbed = await embedTextOffThread(input.query);
      const queryBuf = floatArrayToBuffer(queryEmbed);
      const ftsQuery = toFtsQuery(input.query);

      const { where, params } = buildFilterClauses(input, ctx);
      // Relevance is the natural default; an explicit sort/shuffle overrides it.
      // A USER tag (boost 1.5) or a BOOKMARK match floats to the very top of the
      // results, ahead of the active sort/shuffle — a deliberate label the user
      // put on an item should win when they search that word. (Auto AI tags,
      // boost 0.4, stay in the relevance score below, not this top tier.)
      const order = buildOrderBy(
        input,
        'final_score DESC',
        '(CASE WHEN COALESCE(c.tag_boost, 0) > 1.0 OR c.has_bm = 1 THEN 1 ELSE 0 END) DESC',
        ctx.userId,
      );

      // Sanitized query tokens — drive the tag/bookmark candidate match below AND
      // the post-query occurrence highlighting further down.
      const tokens = input.query
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 2);
      // Match an item by a TAG name or BOOKMARK label containing any token —
      // these aren't in the FTS index, so without this a user's own tags /
      // bookmarks would never surface a result. `0` = never-match (empty query).
      const tagClause = tokens.length ? `(${tokens.map(() => 'LOWER(t.name) LIKE ?').join(' OR ')})` : '0';
      const bmClause = tokens.length ? `(${tokens.map(() => 'LOWER(mb.label) LIKE ?').join(' OR ')})` : '0';
      const likeParams = tokens.map((t) => `%${t}%`);

      const effectiveOffset = input.cursor ?? input.offset;
      // k must exceed offset+limit so pagination doesn't outrun the vector
      // candidate set. Default 500 is comfortable for typical browsing.
      const k = Math.max(500, effectiveOffset + input.limit + 2);
      const stmt = sqlite.prepare(`
        WITH vec_results AS (
          SELECT rowid AS id,
                 distance,
                 MAX(0.0, 1.0 - (distance * distance) / 2.0) AS vec_similarity
          FROM media_embeddings
          WHERE embedding MATCH ?
            AND k = ?
          ORDER BY distance
        ),
        fts_results AS (
          SELECT rowid AS id, bm25(media_fts) AS score
          FROM media_fts
          WHERE media_fts MATCH ?
        ),
        tag_results AS (
          -- Items whose TAG name matches the query. Manual ('user') tags get a
          -- big boost; automated ('auto'/'transcript') tags a small one, so a
          -- deliberate tag ranks well above an incidental AI label.
          -- Findability is GLOBAL — EVERY tag (anyone's, regardless of who
          -- applied it) makes its item surface, same as bookmarks. Tags are
          -- never shown to other users (see the display-scoped queries), so this
          -- only affects which items appear, never whose tag is revealed.
          SELECT mt.media_item_id AS id,
                 MAX(CASE WHEN mt.source = 'user' THEN 1.5 ELSE 0.4 END) AS tag_boost
          FROM media_tags mt
          JOIN tags t ON t.id = mt.tag_id
          WHERE ${tagClause}
          GROUP BY mt.media_item_id
        ),
        bm_results AS (
          -- Items with a user-authored bookmark label matching the query.
          -- Findability is GLOBAL regardless of visibility — a private bookmark
          -- still makes its item surface for everyone (same "find but don't see"
          -- rule as tags). The label text itself is NOT leaked: the match-snippet
          -- query below stays visibility-scoped, so another user only gets the
          -- item in results, never the private label. Bookmarks are deliberate →
          -- rank like manual tags.
          SELECT DISTINCT mb.media_item_id AS id
          FROM media_bookmarks mb
          WHERE ${bmClause}
        ),
        -- Candidate set = semantic neighbours PLUS anything matched by a manual
        -- tag or bookmark (which the vector search would otherwise miss). Each
        -- source contributes its score component in one column and NULL for the
        -- others; we carry them THROUGH the union (rather than joining back) so
        -- vec_results — a sqlite-vec KNN that can't be referenced twice — is read
        -- exactly once. Aggregate per id so an item matched by several sources
        -- keeps all its boosts.
        candidates AS (
          SELECT id, vec_similarity AS vec_sim, NULL AS tag_boost, 0 AS has_bm FROM vec_results
          UNION ALL SELECT id, NULL, tag_boost, 0 FROM tag_results
          UNION ALL SELECT id, NULL, NULL, 1 FROM bm_results
        ),
        merged AS (
          SELECT id,
                 MAX(vec_sim)   AS vec_similarity,
                 MAX(tag_boost) AS tag_boost,
                 MAX(has_bm)    AS has_bm
          FROM candidates
          GROUP BY id
        )
        SELECT
          m.id, m.uuid, m.filename, m.kind, m.width, m.height, m.duration_ms,
          m.captured_at, m.captured_place, m.camera_make, m.camera_model,
          m.size_bytes, m.path, m.rotation, m.nsfw_score, m.violence_score, m.sensitive_override,
          ${LIKE_COUNT_EXPR},
          COALESCE(c.vec_similarity, 0) AS vec_similarity,
          f.score          AS fts_score,
          (
            COALESCE(c.vec_similarity, 0) * 0.7
            + (1.0 / (1.0 + COALESCE(f.score, 99))) * 0.3
            + COALESCE(c.tag_boost, 0)
            + CASE WHEN c.has_bm = 1 THEN 1.5 ELSE 0 END
          ) AS final_score
        FROM merged c
        JOIN media_items m ON m.id = c.id
        LEFT JOIN fts_results f ON f.id = c.id
        WHERE ${where}
        ${order.sql}
        LIMIT ? OFFSET ?
      `);

      const rows = stmt.all(
        queryBuf, k, ftsQuery,
        ...likeParams,        // tag_results: tag-name LIKEs (no visibility gate — all findable)
        ...likeParams,        // bm_results: bookmark-label LIKEs (no visibility gate — all findable)
        ctx.userId,           // for LIKE_COUNT_EXPR in SELECT
        ...params,            // filter params (incl. minLikes if set)
        ...order.params,      // shuffle seed, if shuffling
        input.limit + 1, effectiveOffset,
      ) as unknown as SearchRow[];

      const hasMore = rows.length > input.limit;
      const visible = rows.slice(0, input.limit);

      // Per-item text occurrence matches — drives "match at 0:45" UX. One
      // batch query for all visible items keeps this off the N+1 hot path.
      // (`tokens` computed above, shared with the tag/bookmark candidate match.)
      const matchesByItem = new Map<number, Array<{
        source: 'ocr' | 'transcript' | 'bookmark';
        tStartMs: number | null;
        tEndMs: number | null;
        text: string;
      }>>();

      if (tokens.length > 0 && visible.length > 0) {
        const itemPlaceholders = visible.map(() => '?').join(',');
        const likeClause = tokens.map(() => 'LOWER(text) LIKE ?').join(' OR ');
        const occRows = sqlite.prepare(`
          SELECT media_item_id, source, t_start_ms, t_end_ms, text
          FROM media_text_occurrences
          WHERE media_item_id IN (${itemPlaceholders})
            AND (${likeClause})
          ORDER BY media_item_id,
                   /* NULL timestamps (photo OCR) come last; otherwise ascending */
                   t_start_ms IS NULL, t_start_ms
        `).all(
          ...visible.map((r) => r.id),
          ...tokens.map((t) => `%${t}%`),
        ) as Array<{
          media_item_id: number;
          source: 'ocr' | 'transcript';
          t_start_ms: number | null;
          t_end_ms: number | null;
          text: string;
        }>;

        // Cap at 3 per item — enough to communicate match count without bloat.
        for (const o of occRows) {
          const arr = matchesByItem.get(o.media_item_id) ?? [];
          if (arr.length < 3) {
            arr.push({
              source: o.source,
              tStartMs: o.t_start_ms,
              tEndMs: o.t_end_ms,
              text: o.text,
            });
            matchesByItem.set(o.media_item_id, arr);
          }
        }
      }

      // Bookmark match SNIPPETS — user-authored, timestamped labels ("tags").
      // Same shape as text occurrences so they deep-link identically. Unlike the
      // bm_results candidate set above (which is global — every bookmark makes an
      // item findable), this DISPLAY stays visibility-scoped: shared, or this
      // user's own private ones. So another user's private bookmark can surface
      // the item in results but never reveals its label/timestamp here.
      // Prepended so a deliberate bookmark ranks above incidental OCR/transcript hits.
      if (tokens.length > 0 && visible.length > 0) {
        const itemPlaceholders = visible.map(() => '?').join(',');
        const likeClause = tokens.map(() => 'LOWER(label) LIKE ?').join(' OR ');
        const bmRows = sqlite.prepare(`
          SELECT media_item_id, timestamp_ms, label
          FROM media_bookmarks
          WHERE media_item_id IN (${itemPlaceholders})
            AND (visibility = 'shared' OR created_by = ?)
            AND (${likeClause})
          ORDER BY media_item_id, timestamp_ms
        `).all(
          ...visible.map((r) => r.id),
          ctx.userId,
          ...tokens.map((t) => `%${t}%`),
        ) as Array<{ media_item_id: number; timestamp_ms: number; label: string }>;

        for (const b of bmRows) {
          const arr = matchesByItem.get(b.media_item_id) ?? [];
          arr.unshift({ source: 'bookmark', tStartMs: b.timestamp_ms, tEndMs: null, text: b.label });
          matchesByItem.set(b.media_item_id, arr.slice(0, 3));
        }
      }

      return {
        items: visible.map((r) => ({
          ...rowToDto(r, ctx.library.slug),
          scores: { vector: r.vec_similarity, fts: r.fts_score, final: r.final_score },
          matches: matchesByItem.get(r.id) ?? [],
        })),
        hasMore,
        nextCursor: hasMore ? effectiveOffset + input.limit : undefined,
      };
    }),

  // Records that the user has interacted with the item. Fired from the
  // client whenever the viewer opens. Idempotent — repeat calls keep the
  // original viewed_at. Server-side mutations (like, tag, playlist add) call
  // the same helper internally so any interaction counts.
  markViewed: publicProcedure
    .input(z.object({
      uuid: z.string(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');
      recordWatch(sqlite, ctx.userId, item.id);
      return { uuid: input.uuid };
    }),

  // Batch mark-viewed — used by the one-time client backfill that bridges
  // saved play positions (localStorage, per-device) into media_views. Items
  // can span libraries (each carries its own slug). Missing items are
  // skipped silently so a stale localStorage key can't fail the whole run.
  markViewedBatch: publicProcedure
    .input(z.object({
      items: z.array(z.object({
        librarySlug: z.string().min(1),
        uuid: z.string().min(1),
      })).max(2000),
    }))
    .mutation(({ input, ctx }) => {
      let marked = 0;
      for (const it of input.items) {
        try {
          markItemViewedByUuid(it.librarySlug, ctx.userId, it.uuid);
          marked++;
        } catch { /* unknown library / item — skip */ }
      }
      return { marked };
    }),

  // Set the like count on an item. The client passes the desired count (the
  // increment-then-wrap logic lives in the UI so the heart button feels
  // instant). Cross-library aware via optional librarySlug.
  //
  // Range is -1…MAX_LIKES. -1 is a DISLIKE (thumbs-down) — stored in the same
  // per-user row as likes, so the two are mutually exclusive by construction:
  // setting one overwrites the other. 0 clears either (the row is deleted).
  setLike: publicProcedure
    .input(z.object({
      uuid: z.string(),
      count: z.number().int().min(-1).max(MAX_LIKES),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);

      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');

      if (input.count === 0) {
        // No "0 likes" rows — delete instead so the table stays clean.
        sqlite.prepare(
          'DELETE FROM media_likes WHERE user_id = ? AND media_item_id = ?',
        ).run(ctx.userId, item.id);
      } else {
        ensureLibraryUser(sqlite, ctx.userId); // FK: real users live in user.db
        sqlite.prepare(`
          INSERT INTO media_likes (user_id, media_item_id, count, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT (user_id, media_item_id) DO UPDATE
            SET count = excluded.count, updated_at = excluded.updated_at
        `).run(ctx.userId, item.id, input.count, Date.now());
      }
      // Liking counts as an interaction.
      markViewed(sqlite, ctx.userId, item.id);
      // Fan out to the user's other sessions so they update their caches
      // without a refetch. Originating tab skips this on receipt via the
      // session id stamped on the envelope.
      publishToUser(ctx.userId, {
        sessionId: ctx.sessionId,
        event: {
          type: 'item.like',
          librarySlug: slug,
          uuid: input.uuid,
          count: input.count,
        },
      });
      return { uuid: input.uuid, count: input.count };
    }),

  // Set the client-applied rotation override for a photo. Stored as
  // degrees (must be 0/90/180/270). EXIF-based orientation is already
  // applied at indexer time; this is the user's *additional* correction
  // for photos that still come out sideways. File contents aren't
  // modified — the rotation is just a flag the client uses to apply a
  // CSS transform at render time.
  setRotation: publicProcedure
    .input(z.object({
      uuid: z.string(),
      rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');
      sqlite.prepare(
        'UPDATE media_items SET rotation = ?, updated_at = ? WHERE id = ?',
      ).run(input.rotation, Date.now(), item.id);

      // Cross-session fanout: other tabs/devices patch their caches with
      // the new rotation. Originating tab skips via the session id.
      publishToAll({
        sessionId: ctx.sessionId,
        event: {
          type: 'item.rotation',
          librarySlug: slug,
          uuid: input.uuid,
          rotation: input.rotation,
        },
      });
      return { uuid: input.uuid, rotation: input.rotation };
    }),

  // Report that a video failed to play. Each failed ENCOUNTER (one call per
  // player session that errored — the client dedupes retries) bumps a persisted
  // per-item counter shared across all users/sessions. Once it reaches
  // AUTO_EXCLUDE_FAILS, the item is auto-excluded (same soft-delete as `exclude`)
  // — a video that fails for many people is genuinely broken, whereas a single
  // user's one-off failure is likely a transient network/drive blip. This is
  // separate from the per-session retry count that shows the manual exclude
  // prompt after a few retries in one sitting.
  reportPlaybackFailure: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .mutation(({ input, ctx }) => {
      const AUTO_EXCLUDE_FAILS = 5;
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const item = sqlite.prepare(
        'SELECT id, kind, fail_count, health_status FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number; kind: string; fail_count: number; health_status: string | null } | undefined;
      // Already gone (purged or excluded) — nothing to count.
      if (!item) return { count: 0, autoExcluded: false };

      const count = (item.fail_count ?? 0) + 1;
      const now = Date.now();
      // Videos: the health check decides (triagePlaybackFailure, below) —
      // temporary errors are cleared, unplayable files excluded, fixable ones
      // repaired — so a count never hides a file that could play or be fixed.
      // Other kinds keep the count-based auto-exclude.
      const autoExcluded = item.kind !== 'video' && count >= AUTO_EXCLUDE_FAILS;
      sqlite.prepare(
        `UPDATE media_items
            SET fail_count = ?, ${autoExcluded ? 'deleted_at = ?, ' : ''}updated_at = ?
          WHERE id = ?`,
      ).run(...(autoExcluded ? [count, now, now, item.id] : [count, now, item.id]));

      if (autoExcluded) {
        // Fan out like a manual exclude, but with a SYNTHETIC session id (not the
        // caller's) so NO window skips it as its own echo — the device that
        // tripped the threshold must also drop the now-excluded item and close
        // its viewer, via the same `item.excluded` handler every other device uses.
        publishToAll({
          sessionId: 'server:autoexclude',
          event: { type: 'item.excluded', librarySlug: slug, uuid: input.uuid },
        });
      }
      // Diagnose it now, in the background, and act on the result.
      if (item.kind === 'video') triagePlaybackFailure(slug, item.id);
      return { count, autoExcluded };
    }),

  // Soft-delete ("exclude") an item: stamp deleted_at so it drops out of EVERY
  // result set (list/search/similar/playlists/people/facets/enrichment all
  // filter `deleted_at IS NULL`). The row and its files are left on disk —
  // recoverable by clearing deleted_at — so this is non-destructive. Use for
  // corrupted files or items that shouldn't be in the library.
  exclude: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');
      const now = Date.now();
      sqlite.prepare(
        'UPDATE media_items SET deleted_at = ?, updated_at = ? WHERE id = ?',
      ).run(now, now, item.id);

      // Fan out so every other tab/device drops it from their grids/viewers.
      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.excluded', librarySlug: slug, uuid: input.uuid },
      });
      return { uuid: input.uuid };
    }),

  // Manual sensitivity override (tri-state): 1 = force sensitive, 0 = force safe,
  // null = revert to auto-detection. Stored separately from the auto scores so
  // re-running enrich:sensitive never clobbers it. Mirrors setRotation.
  setSensitive: publicProcedure
    .input(z.object({
      uuid: z.string(),
      override: z.union([z.literal(0), z.literal(1), z.null()]),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');
      sqlite.prepare(
        'UPDATE media_items SET sensitive_override = ?, updated_at = ? WHERE id = ?',
      ).run(input.override, Date.now(), item.id);

      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.sensitive', librarySlug: slug, uuid: input.uuid, override: input.override },
      });
      return { uuid: input.uuid, override: input.override };
    }),

  // Bulk version of setSensitive for the multi-select Actions menu. Items may
  // span libraries (each ref carries its own slug); best-effort per item.
  setSensitiveBulk: publicProcedure
    .input(z.object({
      items: z.array(z.object({
        librarySlug: z.string(),
        itemUuid: z.string(),
      })).min(1).max(500),
      override: z.union([z.literal(0), z.literal(1), z.null()]),
    }))
    .mutation(({ input, ctx }) => {
      const touched = new Map<string, string>(); // library slug → one uuid, for sync
      let updated = 0;
      const now = Date.now();
      for (const it of input.items) {
        const sqlite = getRawSqlite(it.librarySlug);
        const item = sqlite.prepare(
          'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
        ).get(it.itemUuid) as { id: number } | undefined;
        if (!item) continue;
        sqlite.prepare(
          'UPDATE media_items SET sensitive_override = ?, updated_at = ? WHERE id = ?',
        ).run(input.override, now, item.id);
        updated++;
        if (!touched.has(it.librarySlug)) touched.set(it.librarySlug, it.itemUuid);
      }
      // One event per affected library — the handler just invalidates lists, so
      // a representative uuid is enough to refresh every changed item.
      for (const [slug, uuid] of touched) {
        publishToAll({
          sessionId: ctx.sessionId,
          event: { type: 'item.sensitive', librarySlug: slug, uuid, override: input.override },
        });
      }
      return { updated };
    }),

  // Move selected items to a DIFFERENT library: relocate each file under the
  // target storage (preserving its source-relative path), hard-remove it from
  // the source library, then re-index it in the target. Cross-library = cross-DB
  // + a physical file move, so this can't be one transaction — each item is
  // best-effort and reported individually. The file is moved BEFORE the source
  // purge: a failure there leaves an intact source (a duplicate at worst),
  // whereas purging first could orphan a file with no row. Indexing only — we do
  // NOT auto-enrich, since the enrich passes run over the whole target library,
  // not just the moved items.
  moveToLibrary: publicProcedure
    .input(z.object({
      items: z.array(z.object({
        librarySlug: z.string(),
        itemUuid: z.string(),
      })).min(1).max(500),
      targetLibrarySlug: z.string(),
      targetStorageId: z.number().int().positive(),
    }))
    .mutation(({ input, ctx }) => {
      const targetSlug = input.targetLibrarySlug;
      if (!getLibraryBySlug(targetSlug)) {
        throw new Error(`Target library "${targetSlug}" not found`);
      }
      const destSqlite = getRawSqlite(targetSlug);
      let destRoot: string;
      try {
        destRoot = getStorageRootPath(destSqlite, input.targetStorageId);
      } catch {
        throw new Error(`Storage ${input.targetStorageId} not found in "${targetSlug}"`);
      }
      if (destRoot === '/') {
        throw new Error('Cannot move into the catch-all "/" storage — pick a real storage location.');
      }
      if (!fs.existsSync(destRoot)) {
        throw new Error(`Target storage root "${destRoot}" is not currently available.`);
      }

      const moved: string[] = [];
      const failed: { uuid: string; error: string }[] = [];
      const sourceSlugs = new Set<string>();

      for (const it of input.items) {
        const sourceSlug = it.librarySlug;
        if (sourceSlug === targetSlug) {
          failed.push({ uuid: it.itemUuid, error: 'Already in the target library' });
          continue;
        }
        try {
          const srcSqlite = getRawSqlite(sourceSlug);
          const row = srcSqlite.prepare(
            `SELECT id, uuid, storage_location_id, path, thumbnail_path, preview_path
             FROM media_items WHERE uuid = ? AND deleted_at IS NULL`,
          ).get(it.itemUuid) as {
            id: number; uuid: string; storage_location_id: number;
            path: string; thumbnail_path: string | null; preview_path: string | null;
          } | undefined;
          if (!row) {
            failed.push({ uuid: it.itemUuid, error: 'Item not found' });
            continue;
          }

          const srcRoot = getStorageRootPath(srcSqlite, row.storage_location_id);
          const srcAbs = resolveMediaPath(srcRoot, row.path);
          // Preserve the source-relative path under the new storage root.
          const destAbs = uniquePath(path.join(destRoot, row.path));
          fs.mkdirSync(path.dirname(destAbs), { recursive: true });
          moveFile(srcAbs, destAbs);

          purgeMediaItem(srcSqlite, sourceSlug, {
            id: row.id,
            uuid: row.uuid,
            thumbnail_path: row.thumbnail_path,
            preview_path: row.preview_path,
          }, { unlinkOriginal: false });

          enqueue({
            command: 'indexer',
            args: { library: targetSlug, path: destAbs },
            librarySlug: targetSlug,
            userId: ctx.userId,
          });

          moved.push(it.itemUuid);
          sourceSlugs.add(sourceSlug);
        } catch (err) {
          failed.push({ uuid: it.itemUuid, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (moved.length > 0) {
        ensureRunnerStarted();
        // Drop the moved items from every affected source grid/viewer.
        for (const sourceSlug of sourceSlugs) {
          publishToAll({
            sessionId: ctx.sessionId,
            event: {
              type: 'items.moved',
              librarySlug: sourceSlug,
              targetLibrarySlug: targetSlug,
              count: moved.length,
            },
          });
        }
      }

      return { moved: moved.length, failed };
    }),

  // Add a user-typed tag to a media item. Tag name is normalized to lowercase
  // + trimmed so "Beach", "beach ", "BEACH" all canonicalize. Reuses an
  // existing tag row if name already exists in this library; the link is
  // marked source='user' so re-enrichment doesn't replace it.
  addUserTag: publicProcedure
    .input(z.object({
      uuid: z.string(),
      name: z.string().min(1).max(60),
      /** Whether this tag is visible to OTHER users (and appears in their
       *  facets). Defaults to the `tags.defaultShared` config. Either way the
       *  tag is globally searchable — this only controls visibility. */
      shared: z.boolean().optional(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);

      const normalized = input.name.trim().toLowerCase();
      if (!normalized) throw new Error('Tag name is empty');

      const visibility = (input.shared ?? getConfigValue('tags.defaultShared')) ? 'shared' : 'private';

      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');

      // Find-or-create the tag row. The `tags` table is the shared string
      // vocabulary (always user_id=1); per-user ownership lives on the link
      // below, not here. RETURNING gives the id for both insert and update.
      const tagRow = sqlite.prepare(`
        INSERT INTO tags (user_id, name, source) VALUES (1, ?, 'user')
        ON CONFLICT(user_id, name) DO UPDATE SET name = excluded.name
        RETURNING id
      `).get(normalized) as { id: number };

      // Upsert THIS user's link (created_by is part of the PK, so each user owns
      // their own link to the tag). A repeat updates its visibility. When the
      // tagger IS the library owner (id=1), this also promotes a matching auto
      // link to 'user'. `visibility` controls who SEES the tag (search is global
      // regardless).
      sqlite.prepare(`
        INSERT INTO media_tags (media_item_id, tag_id, confidence, source, created_by, visibility)
        VALUES (?, ?, NULL, 'user', ?, ?)
        ON CONFLICT(media_item_id, tag_id, created_by)
          DO UPDATE SET source = 'user', visibility = excluded.visibility
      `).run(item.id, BigInt(tagRow.id), ctx.userId, visibility);

      // Tagging counts as an interaction.
      markViewed(sqlite, ctx.userId, item.id);

      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.tag.changed', librarySlug: slug, uuid: input.uuid },
      });

      return { uuid: input.uuid, tag: normalized };
    }),

  // Remove a tag from a media item. Refuses to remove auto-tags so users
  // don't accidentally delete enrichment output (which would just come back
  // on next enrich run anyway).
  removeUserTag: publicProcedure
    .input(z.object({
      uuid: z.string(),
      name: z.string(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const normalized = input.name.trim().toLowerCase();

      // Only remove the CALLER's own link — a user can't delete someone else's
      // tag (and can't see it anyway).
      sqlite.prepare(`
        DELETE FROM media_tags
        WHERE media_item_id = (SELECT id FROM media_items WHERE uuid = ?)
          AND tag_id = (SELECT id FROM tags WHERE user_id = 1 AND name = ?)
          AND source = 'user'
          AND created_by = ?
      `).run(input.uuid, normalized, ctx.userId);

      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.tag.changed', librarySlug: slug, uuid: input.uuid },
      });

      return { uuid: input.uuid, tag: normalized };
    }),

  // Toggle one of YOUR tags between 'shared' (visible to other users + in their
  // facets) and 'private' (only you see it). Search is global either way — this
  // only controls visibility. Owner-only.
  setTagVisibility: publicProcedure
    .input(z.object({
      uuid: z.string(),
      name: z.string(),
      shared: z.boolean(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const normalized = input.name.trim().toLowerCase();

      sqlite.prepare(`
        UPDATE media_tags
        SET visibility = ?
        WHERE media_item_id = (SELECT id FROM media_items WHERE uuid = ?)
          AND tag_id = (SELECT id FROM tags WHERE user_id = 1 AND name = ?)
          AND source = 'user'
          AND created_by = ?
      `).run(input.shared ? 'shared' : 'private', input.uuid, normalized, ctx.userId);

      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.tag.changed', librarySlug: slug, uuid: input.uuid },
      });

      return { uuid: input.uuid, tag: normalized, shared: input.shared };
    }),

  /** An item's tags (user + auto), for the in-viewer tag panel. Lightweight
   *  vs. getDetails, which pulls AI metadata / faces / transcript too. */
  listTags: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(input.librarySlug ?? ctx.library.slug);
      // Display scope: auto + SHARED user tags (anyone's) + this user's OWN.
      // `mine` flags the editable ones (dedupe in the UI prefers mine). Others'
      // private tags never appear here, though they still feed search invisibly.
      return sqlite.prepare(`
        SELECT t.name, mt.source, mt.visibility,
               (mt.created_by = ?) AS mine
        FROM media_tags mt
        JOIN tags t ON t.id = mt.tag_id
        JOIN media_items m ON m.id = mt.media_item_id
        WHERE m.uuid = ?
          AND (mt.source != 'user' OR mt.visibility = 'shared' OR mt.created_by = ?)
        ORDER BY mine DESC, mt.source = 'user' DESC, t.name
      `).all(ctx.userId, input.uuid, ctx.userId) as Array<{ name: string; source: 'user' | 'auto'; visibility: 'shared' | 'private'; mine: number }>;
    }),

  /** The library's most-used user tags — powers the quick scroll-wheel tag
   *  picker (apply a common tag to a photo/video without typing). Mirrors
   *  topBookmarkLabels, but over item tags instead of bookmark labels. Only
   *  user-applied tags count (auto/AI tags are excluded — the wheel is for your
   *  own vocabulary). */
  topUserTags: publicProcedure
    .input(z.object({ librarySlug: z.string().optional(), limit: z.number().int().positive().max(50).default(20) }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(input.librarySlug ?? ctx.library.slug);
      const rows = sqlite.prepare(`
        SELECT t.name, COUNT(*) AS n
        FROM media_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.source = 'user' AND mt.created_by = ? AND TRIM(t.name) <> ''
        GROUP BY t.id
        ORDER BY n DESC, t.name ASC
        LIMIT ?
      `).all(ctx.userId, input.limit) as Array<{ name: string; n: number }>;
      return rows.map((r) => r.name);
    }),

  // ── Video bookmarks — timestamped, tagged, searchable markers ────────────

  /** Bookmarks visible to the current session for one item: every shared one
   *  plus this user's own private ones, earliest first. Also returns the admin
   *  default visibility so the "add" form can preselect it. */
  listBookmarks: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(input.librarySlug ?? ctx.library.slug);
      const rows = sqlite.prepare(`
        SELECT b.id, b.timestamp_ms AS timestampMs, b.label,
               b.visibility, b.created_by AS createdBy
        FROM media_bookmarks b
        JOIN media_items m ON m.id = b.media_item_id
        WHERE m.uuid = ? AND (b.visibility = 'shared' OR b.created_by = ?)
        ORDER BY b.timestamp_ms ASC
      `).all(input.uuid, ctx.userId) as Array<{
        id: number; timestampMs: number; label: string;
        visibility: 'shared' | 'private'; createdBy: number;
      }>;
      return {
        bookmarks: rows.map((r) => ({ ...r, mine: r.createdBy === ctx.userId })),
        defaultShared: getConfigValue('bookmarks.defaultShared'),
      };
    }),

  /** This user's most-used bookmark labels in the library — powers the quick
   *  scroll-wheel bookmark picker (add a common tag without typing). */
  topBookmarkLabels: publicProcedure
    .input(z.object({ librarySlug: z.string().optional(), limit: z.number().int().positive().max(50).default(20) }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(input.librarySlug ?? ctx.library.slug);
      const rows = sqlite.prepare(`
        SELECT label, COUNT(*) AS n
        FROM media_bookmarks
        WHERE created_by = ? AND TRIM(label) <> ''
        GROUP BY label
        ORDER BY n DESC, label ASC
        LIMIT ?
      `).all(ctx.userId, input.limit) as Array<{ label: string; n: number }>;
      return rows.map((r) => r.label);
    }),

  /** Add a bookmark at a timestamp with a free-text label (the searchable
   *  "tags"). Visibility defaults to the admin setting unless overridden. */
  addBookmark: publicProcedure
    .input(z.object({
      uuid: z.string(),
      timestampMs: z.number().int().nonnegative(),
      label: z.string().max(200).default(''),
      shared: z.boolean().optional(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');

      const shared = input.shared ?? getConfigValue('bookmarks.defaultShared');
      const row = sqlite.prepare(`
        INSERT INTO media_bookmarks (media_item_id, timestamp_ms, label, visibility, created_by)
        VALUES (?, ?, ?, ?, ?)
        RETURNING id
      `).get(
        item.id, input.timestampMs, input.label.trim(),
        shared ? 'shared' : 'private', ctx.userId,
      ) as { id: number };

      markViewed(sqlite, ctx.userId, item.id);
      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.bookmark.changed', librarySlug: slug, uuid: input.uuid },
      });
      return { id: row.id };
    }),

  /** Edit a bookmark's label or visibility. Creator or an admin only. */
  updateBookmark: publicProcedure
    .input(z.object({
      id: z.number().int().positive(),
      label: z.string().max(200).optional(),
      shared: z.boolean().optional(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const bm = sqlite.prepare(`
        SELECT b.created_by AS createdBy, m.uuid AS uuid
        FROM media_bookmarks b JOIN media_items m ON m.id = b.media_item_id
        WHERE b.id = ?
      `).get(input.id) as { createdBy: number; uuid: string } | undefined;
      if (!bm) throw new Error('Bookmark not found');
      if (bm.createdBy !== ctx.userId && !ctx.isAdmin) throw new Error('Not allowed');

      const sets: string[] = [];
      const params: SqlParam[] = [];
      if (input.label !== undefined) { sets.push('label = ?'); params.push(input.label.trim()); }
      if (input.shared !== undefined) { sets.push('visibility = ?'); params.push(input.shared ? 'shared' : 'private'); }
      if (sets.length) {
        params.push(input.id);
        sqlite.prepare(`UPDATE media_bookmarks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      }
      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.bookmark.changed', librarySlug: slug, uuid: bm.uuid },
      });
      return { ok: true };
    }),

  /** Remove a bookmark. Creator or an admin only. */
  removeBookmark: publicProcedure
    .input(z.object({ id: z.number().int().positive(), librarySlug: z.string().optional() }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const bm = sqlite.prepare(`
        SELECT b.created_by AS createdBy, m.uuid AS uuid
        FROM media_bookmarks b JOIN media_items m ON m.id = b.media_item_id
        WHERE b.id = ?
      `).get(input.id) as { createdBy: number; uuid: string } | undefined;
      if (!bm) return { ok: true }; // already gone
      if (bm.createdBy !== ctx.userId && !ctx.isAdmin) throw new Error('Not allowed');

      sqlite.prepare('DELETE FROM media_bookmarks WHERE id = ?').run(input.id);
      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.bookmark.changed', librarySlug: slug, uuid: bm.uuid },
      });
      return { ok: true };
    }),

  // ── Autoplay trim — per-video start/stop applied during the slideshow ────

  /** The autoplay trim (start/stop ms) for one video; nulls when unset. */
  getTrim: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(input.librarySlug ?? ctx.library.slug);
      const row = sqlite.prepare(
        'SELECT trim_start_ms AS startMs, trim_end_ms AS endMs FROM media_items WHERE uuid = ?',
      ).get(input.uuid) as { startMs: number | null; endMs: number | null } | undefined;
      return { startMs: row?.startMs ?? null, endMs: row?.endMs ?? null };
    }),

  /** Set or clear the autoplay trim. Either bound may be null; if both are set
   *  the end must exceed the start (a bad end is dropped). Shared per item. */
  setTrim: publicProcedure
    .input(z.object({
      uuid: z.string(),
      startMs: z.number().int().nonnegative().nullable(),
      endMs: z.number().int().nonnegative().nullable(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const start = input.startMs;
      let end = input.endMs;
      if (start != null && end != null && end <= start) end = null;
      const info = sqlite.prepare(
        'UPDATE media_items SET trim_start_ms = ?, trim_end_ms = ? WHERE uuid = ? AND deleted_at IS NULL',
      ).run(start, end, input.uuid);
      if (info.changes === 0) throw new Error('Item not found');
      publishToAll({
        sessionId: ctx.sessionId,
        event: { type: 'item.trim.changed', librarySlug: slug, uuid: input.uuid },
      });
      return { startMs: start, endMs: end };
    }),

  // ── Per-user "climax" marker — one remembered timestamp per (video, user).
  // A shortcut jumps to it; a broadcast jumps every one of the user's open
  // viewers to their own. Per-user (carries user_id), unlike the shared trim. ──

  /** This user's climax timestamp (ms) for one video; null when unset. */
  getClimax: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .query(({ input, ctx }) => {
      const sqlite = getRawSqlite(input.librarySlug ?? ctx.library.slug);
      const row = sqlite.prepare(`
        SELECT c.timestamp_ms AS timestampMs
        FROM media_climax c
        JOIN media_items m ON m.id = c.media_item_id
        WHERE m.uuid = ? AND c.user_id = ?
      `).get(input.uuid, ctx.userId) as { timestampMs: number } | undefined;
      return { timestampMs: row?.timestampMs ?? null };
    }),

  /** Set this user's climax for a video at the given ms (UPSERT). Broadcasts to
   *  this user's OTHER sessions only — the marker is per-user. */
  setClimax: publicProcedure
    .input(z.object({
      uuid: z.string(),
      timestampMs: z.number().int().nonnegative(),
      librarySlug: z.string().optional(),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const item = sqlite.prepare(
        'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(input.uuid) as { id: number } | undefined;
      if (!item) throw new Error('Item not found');
      sqlite.prepare(`
        INSERT INTO media_climax (media_item_id, user_id, timestamp_ms)
        VALUES (?, ?, ?)
        ON CONFLICT(media_item_id, user_id)
        DO UPDATE SET timestamp_ms = excluded.timestamp_ms, updated_at = unixepoch() * 1000
      `).run(item.id, ctx.userId, input.timestampMs);
      publishToUser(ctx.userId, {
        sessionId: ctx.sessionId,
        event: { type: 'item.climax.changed', librarySlug: slug, uuid: input.uuid },
      });
      return { timestampMs: input.timestampMs as number | null };
    }),

  /** Clear this user's climax for a video. */
  clearClimax: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      sqlite.prepare(`
        DELETE FROM media_climax
        WHERE user_id = ?
          AND media_item_id = (SELECT id FROM media_items WHERE uuid = ?)
      `).run(ctx.userId, input.uuid);
      publishToUser(ctx.userId, {
        sessionId: ctx.sessionId,
        event: { type: 'item.climax.changed', librarySlug: slug, uuid: input.uuid },
      });
      return { timestampMs: null as number | null };
    }),

  /** Scrub-preview sprite for a video: the montage URL + grid manifest (maps a
   *  hover time → tile), or null when it hasn't been generated. */
  scrubSprite: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string().optional() }))
    .query(({ input, ctx }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const sqlite = getRawSqlite(slug);
      const row = sqlite.prepare(
        'SELECT scrub_status AS status, scrub_meta AS meta FROM media_items WHERE uuid = ?',
      ).get(input.uuid) as { status: string | null; meta: string | null } | undefined;
      if (!row || row.status !== 'done' || !row.meta) return null;
      let m: { intervalMs: number; cols: number; rows: number; tileW: number; tileH: number; count: number };
      try { m = JSON.parse(row.meta); } catch { return null; }
      return { url: `/api/scrub-sprite/${input.uuid}?lib=${encodeURIComponent(slug)}`, ...m };
    }),

  // Drill-down facet aggregation for the current view + filter state.
  //
  // - Recent mode (no query/similarToUuid): aggregates over the filtered
  //   library — counts reflect the whole library's items matching filters.
  // - Search mode (query set): aggregates over the top-500 vector matches —
  //   counts reflect "what's similar to your query."
  // - Similar mode (similarToUuid set): aggregates over the top-500 nearest
  //   neighbors of the source item.
  //
  // In all cases, each individual facet's counts EXCLUDE its own active
  // filter (drill-down behavior), so users can see what they'd get by
  // switching options.
  facets: publicProcedure
    .input(z.object({
      ...filterShape.shape,
      query: z.string().optional(),
      similarToUuid: z.string().optional(),
    }))
    .query(async ({ input, ctx }) => {
      const { query, similarToUuid, ...filters } = input;
      return computeFacets(filters, ctx, { query, similarToUuid });
    }),
});

// Includes the library slug + bakes it into media URLs so cross-library
// rendering (e.g. playlists) works without depending on the active cookie.
function rowToDto(row: MediaRow, librarySlug: string) {
  const qs = `?lib=${librarySlug}`;
  return {
    id: row.id,
    uuid: row.uuid,
    filename: row.filename,
    kind: row.kind,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    capturedAt: row.captured_at,
    capturedPlace: row.captured_place,
    cameraMake: row.camera_make,
    cameraModel: row.camera_model,
    sizeBytes: row.size_bytes,
    likeCount: row.like_count,
    // Community rating — the average across everyone who's rated it, and how
    // many that is. avg is null when nobody has rated. Lets the UI show "what
    // others think" (esp. when the current user hasn't rated it themselves).
    communityLikeAvg: row.like_avg,
    communityLikeCount: row.like_raters,
    rotation: row.rotation,
    // Face-aware default framing (0..1 of width/height). null when the item has
    // no detected faces — the UI falls back to centre.
    focusX: row.face_focus_x,
    focusY: row.face_focus_y,
    nsfwScore: row.nsfw_score,
    violenceScore: row.violence_score,
    sensitiveOverride: row.sensitive_override,
    librarySlug,
    thumbnailUrl: `/api/thumbnails/${row.uuid}${qs}`,
    previewUrl: `/api/preview/${row.uuid}${qs}`,
    mediaUrl: `/api/media/${row.uuid}${qs}`,
  };
}

function toFtsQuery(input: string): string {
  const tokens = input
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (!tokens.length) return '""';
  return tokens.map((t) => `${t}*`).join(' OR ');
}

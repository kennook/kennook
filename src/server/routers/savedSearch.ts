/**
 * Per-user, per-library saved searches. A saved search is the query + facet
 * filters + sort that together define a browse/search view — stored in the
 * shared user.db, scoped by ctx.userId, and re-applied client-side via
 * url.set(). View-mode axes (playlist/person/similar), viewport (page/item),
 * and library are intentionally NOT part of a saved search.
 *
 * Mirrors the playlist router's user.db CRUD pattern.
 */

import { z } from 'zod';
import crypto from 'node:crypto';
import { router, publicProcedure } from '@/server/trpc';
import { getUserSqlite } from '@/db/user-client';
import { publishToUser, bumpDataRev } from '@/server/sync-broker';
import { slugify } from '@/lib/slugify';

/**
 * A URL-safe, per-user-unique slug for `/s/<slug>`. Slugifies `desired` (or the
 * search name) and appends -2, -3… until it doesn't collide with another of
 * this user's saved searches. `exceptUuid` lets a row keep/clear its own slug
 * without colliding with itself (used on rename).
 */
function uniqueSlug(userId: number, desired: string, exceptUuid?: string): string {
  const db = getUserSqlite();
  const base = slugify(desired);
  const taken = db.prepare(
    `SELECT slug FROM saved_searches WHERE user_id = ? AND slug IS NOT NULL${exceptUuid ? ' AND uuid != ?' : ''}`,
  ).all(...(exceptUuid ? [userId, exceptUuid] : [userId])) as Array<{ slug: string }>;
  const used = new Set(taken.map((r) => r.slug));
  let slug = base;
  let n = 2;
  while (used.has(slug)) slug = `${base}-${n++}`;
  return slug;
}

// The saveable subset of PageState. `.strict()` rejects any other key (viewport,
// library, view-mode), so only a real search ever gets persisted.
const savedSearchPayload = z.object({
  query: z.string().optional(),
  kind: z.string().nullable().optional(),
  orientation: z.string().nullable().optional(),
  quality: z.string().nullable().optional(),
  cameraMake: z.string().nullable().optional(),
  storage: z.number().nullable().optional(),
  year: z.number().nullable().optional(),
  tags: z.array(z.string()).optional(),
  mentioned: z.array(z.string()).optional(),
  minLikes: z.number().nullable().optional(),
  likesBy: z.string().nullable().optional(),
  excludeDisliked: z.boolean().optional(),
  hasClimax: z.boolean().optional(),
  watched: z.string().nullable().optional(),
  sensitive: z.string().nullable().optional(),
  sort: z.string().nullable().optional(),
  /** Shuffled order. Stored as on/off, not the seed: applying the search
   *  deals a fresh shuffle each time. */
  shuffle: z.boolean().optional(),
}).strict();

interface SavedSearchRow {
  uuid: string;
  name: string;
  slug: string | null;
  library_slug: string;
  search_json: string;
  created_at: number;
}

export const savedSearchRouter = router({
  list: publicProcedure
    .input(z.object({ librarySlug: z.string().optional() }).optional())
    .query(({ ctx, input }) => {
      const slug = input?.librarySlug ?? ctx.library.slug;
      const db = getUserSqlite();
      const rows = db.prepare(
        `SELECT uuid, name, slug, library_slug, search_json, created_at
         FROM saved_searches
         WHERE user_id = ? AND library_slug = ?
         ORDER BY updated_at DESC`,
      ).all(ctx.userId, slug) as unknown as SavedSearchRow[];
      return rows.map((r) => ({
        uuid: r.uuid,
        name: r.name,
        slug: r.slug,
        librarySlug: r.library_slug,
        createdAt: r.created_at,
        search: JSON.parse(r.search_json) as Record<string, unknown>,
      }));
    }),

  // Resolve a vanity slug to the saved search it names, for THIS user. Powers
  // the `/s/<slug>` route. Null when the user has no search by that slug.
  resolve: publicProcedure
    .input(z.object({ slug: z.string() }))
    .query(({ ctx, input }) => {
      const db = getUserSqlite();
      const row = db.prepare(
        `SELECT uuid, name, slug, library_slug, search_json, created_at
         FROM saved_searches
         WHERE user_id = ? AND slug = ?
         ORDER BY updated_at DESC LIMIT 1`,
      ).get(ctx.userId, input.slug) as SavedSearchRow | undefined;
      if (!row) return null;
      return {
        uuid: row.uuid,
        name: row.name,
        slug: row.slug,
        librarySlug: row.library_slug,
        search: JSON.parse(row.search_json) as Record<string, unknown>,
      };
    }),

  create: publicProcedure
    .input(z.object({
      name: z.string().min(1).max(120),
      // Desired vanity slug; slugified + deduped server-side. Defaults to the name.
      slug: z.string().max(120).optional(),
      librarySlug: z.string().optional(),
      search: savedSearchPayload,
    }))
    .mutation(({ ctx, input }) => {
      const slug = input.librarySlug ?? ctx.library.slug;
      const db = getUserSqlite();
      const uuid = crypto.randomUUID();
      const now = Date.now();
      const vanity = uniqueSlug(ctx.userId, input.slug?.trim() || input.name);
      db.prepare(
        `INSERT INTO saved_searches
           (uuid, user_id, library_slug, name, slug, search_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(uuid, ctx.userId, slug, input.name, vanity, JSON.stringify(input.search), now, now);
      publishToUser(ctx.userId, { sessionId: ctx.sessionId, event: { type: 'savedSearch.changed' } });
      bumpDataRev(ctx.userId);
      return { uuid, name: input.name, slug: vanity };
    }),

  // Rename a saved search and/or change its vanity slug. Either field is
  // optional; a provided slug is slugified + deduped (kept unique per user).
  rename: publicProcedure
    .input(z.object({
      uuid: z.string(),
      name: z.string().min(1).max(120).optional(),
      slug: z.string().max(120).optional(),
    }))
    .mutation(({ ctx, input }) => {
      const db = getUserSqlite();
      const existing = db.prepare(
        'SELECT name FROM saved_searches WHERE uuid = ? AND user_id = ?',
      ).get(input.uuid, ctx.userId) as { name: string } | undefined;
      if (!existing) return { ok: false as const };
      const sets: string[] = [];
      const args: Array<string | number> = [];
      if (input.name != null) { sets.push('name = ?'); args.push(input.name); }
      if (input.slug != null) {
        const vanity = uniqueSlug(ctx.userId, input.slug.trim() || input.name || existing.name, input.uuid);
        sets.push('slug = ?'); args.push(vanity);
      }
      if (sets.length === 0) return { ok: true as const };
      sets.push('updated_at = ?'); args.push(Date.now());
      args.push(input.uuid, ctx.userId);
      db.prepare(`UPDATE saved_searches SET ${sets.join(', ')} WHERE uuid = ? AND user_id = ?`).run(...args);
      publishToUser(ctx.userId, { sessionId: ctx.sessionId, event: { type: 'savedSearch.changed' } });
      bumpDataRev(ctx.userId);
      return { ok: true as const };
    }),

  // Overwrite an existing saved search's query/filters with a new payload
  // (the name is kept). Used by the "update with current search" affordance.
  update: publicProcedure
    .input(z.object({ uuid: z.string(), search: savedSearchPayload }))
    .mutation(({ ctx, input }) => {
      const db = getUserSqlite();
      db.prepare(
        'UPDATE saved_searches SET search_json = ?, updated_at = ? WHERE uuid = ? AND user_id = ?',
      ).run(JSON.stringify(input.search), Date.now(), input.uuid, ctx.userId);
      publishToUser(ctx.userId, { sessionId: ctx.sessionId, event: { type: 'savedSearch.changed' } });
      bumpDataRev(ctx.userId);
      return { uuid: input.uuid };
    }),

  delete: publicProcedure
    .input(z.object({ uuid: z.string() }))
    .mutation(({ ctx, input }) => {
      const db = getUserSqlite();
      db.prepare('DELETE FROM saved_searches WHERE uuid = ? AND user_id = ?')
        .run(input.uuid, ctx.userId);
      publishToUser(ctx.userId, { sessionId: ctx.sessionId, event: { type: 'savedSearch.changed' } });
      bumpDataRev(ctx.userId);
      return { ok: true as const };
    }),
});

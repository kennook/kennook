import { z } from 'zod';
import { router, adminProcedure } from '@/server/trpc';
import { getRawSqlite } from '@/db/client';
import { publishToAll } from '@/server/sync-broker';
import { restoreOriginal } from '@/server/video-health/repair';

/**
 * Admin → Video health. Videos that failed to play, grouped by what the
 * health check found (src/server/video-health/), with actions to clear,
 * exclude, restore or undo a repair. Checks and repairs themselves run as
 * admin jobs (health:check / health:repair) so they survive navigation and
 * show progress.
 */

const TABS = ['unchecked', 'repair', 'unplayable', 'transient', 'excluded', 'repaired'] as const;
type Tab = typeof TABS[number];

// Merged-away duplicates are excluded too, but they're not "errors".
const NOT_MERGED = `m.id NOT IN (SELECT dropped_id FROM media_merges WHERE undone_at IS NULL)`;
const BAD = `('damaged','truncated','unsupported','broken','missing')`;

const WHERE: Record<Tab, string> = {
  unchecked: `m.deleted_at IS NULL AND m.fail_count > 0 AND m.health_checked_at IS NULL`,
  repair: `m.deleted_at IS NULL AND m.health_status IN ('damaged','truncated','unsupported')`,
  unplayable: `m.deleted_at IS NULL AND m.health_status IN ('broken','missing')`,
  transient: `m.deleted_at IS NULL AND m.health_status = 'ok' AND m.fail_count > 0`,
  excluded: `m.deleted_at IS NOT NULL AND (m.fail_count > 0 OR m.health_status IN ${BAD}) AND ${NOT_MERGED}`,
  repaired: `m.id IN (SELECT media_item_id FROM media_repairs WHERE restored_at IS NULL)`,
};

const lib = z.object({ librarySlug: z.string() });
const ids = z.array(z.number().int()).min(1).max(5000);

function idList(sqlite: ReturnType<typeof getRawSqlite>, list: number[]) {
  return sqlite.prepare(`SELECT id, uuid FROM media_items WHERE id IN (${list.map(() => '?').join(',')})`)
    .all(...list) as Array<{ id: number; uuid: string }>;
}

export const healthRouter = router({
  summary: adminProcedure.input(lib).query(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    const out = {} as Record<Tab, number>;
    for (const t of TABS) {
      out[t] = (sqlite.prepare(`SELECT COUNT(*) AS n FROM media_items m WHERE m.kind = 'video' AND ${WHERE[t]}`).get() as { n: number }).n;
    }
    return out;
  }),

  list: adminProcedure
    .input(lib.extend({ tab: z.enum(TABS), limit: z.number().int().min(1).max(500).default(100) }))
    .query(({ input }) => {
      const sqlite = getRawSqlite(input.librarySlug);
      const where = `m.kind = 'video' AND ${WHERE[input.tab]}`;
      const total = (sqlite.prepare(`SELECT COUNT(*) AS n FROM media_items m WHERE ${where}`).get() as { n: number }).n;
      const rows = sqlite.prepare(`
        SELECT m.id, m.uuid, m.filename, m.path, m.duration_ms, m.size_bytes, m.width, m.height,
               m.fail_count, m.health_status, m.health_detail, m.health_checked_at, m.deleted_at,
               s.name AS storage_name,
               (SELECT mode FROM media_repairs r WHERE r.media_item_id = m.id AND r.restored_at IS NULL ORDER BY r.id DESC LIMIT 1) AS repaired_mode
        FROM media_items m LEFT JOIN storage_locations s ON s.id = m.storage_location_id
        WHERE ${where}
        ORDER BY m.fail_count DESC, m.id
        LIMIT ?
      `).all(input.limit) as unknown as Array<{
        id: number; uuid: string; filename: string; path: string; duration_ms: number | null; size_bytes: number | null;
        width: number | null; height: number | null; fail_count: number; health_status: string | null;
        health_detail: string | null; health_checked_at: number | null; deleted_at: number | null;
        storage_name: string | null; repaired_mode: string | null;
      }>;
      return { total, rows };
    }),

  /** Every id in a tab (for "… all" actions). */
  ids: adminProcedure.input(lib.extend({ tab: z.enum(TABS) })).query(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    return (sqlite.prepare(`SELECT m.id FROM media_items m WHERE m.kind = 'video' AND ${WHERE[input.tab]} ORDER BY m.id`).all() as Array<{ id: number }>).map((r) => r.id);
  }),

  /** The file plays fine: forget its failures. */
  clearErrors: adminProcedure.input(lib.extend({ ids })).mutation(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    const r = sqlite.prepare(`UPDATE media_items SET fail_count = 0 WHERE id IN (${input.ids.map(() => '?').join(',')})`).run(...input.ids);
    return { changed: Number(r.changes) };
  }),

  exclude: adminProcedure.input(lib.extend({ ids })).mutation(({ input, ctx }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    const now = Date.now();
    for (const it of idList(sqlite, input.ids)) {
      const r = sqlite.prepare('UPDATE media_items SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').run(now, now, it.id);
      if (r.changes) publishToAll({ sessionId: ctx.sessionId, event: { type: 'item.excluded', librarySlug: input.librarySlug, uuid: it.uuid } });
    }
    return { ok: true };
  }),

  /** Bring excluded videos back (failure count reset so they get a fresh start). */
  restore: adminProcedure.input(lib.extend({ ids })).mutation(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    const now = Date.now();
    const r = sqlite.prepare(`UPDATE media_items SET deleted_at = NULL, fail_count = 0, updated_at = ? WHERE id IN (${input.ids.map(() => '?').join(',')})`)
      .run(now, ...input.ids);
    return { changed: Number(r.changes) };
  }),

  restoreOriginal: adminProcedure.input(lib.extend({ id: z.number().int() })).mutation(({ input }) => {
    restoreOriginal(getRawSqlite(input.librarySlug), input.id);
    return { ok: true };
  }),
});

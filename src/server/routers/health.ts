import { z } from 'zod';
import { router, adminProcedure } from '@/server/trpc';
import { getRawSqlite } from '@/db/client';
import { publishToAll } from '@/server/sync-broker';
import { restoreOriginal } from '@/server/video-health/repair';

/**
 * Admin → Video health. Failed videos are diagnosed automatically when they
 * fail (video-health/triage.ts): temporary errors clear themselves, unplayable
 * files are excluded, fixable ones are repaired. What's left needs a person:
 *
 *   review    — not diagnosed yet (failures from before auto-triage, or a
 *               drive that was offline), fixable but not repaired (auto-repair
 *               off, or the repair failed), or unplayable but still visible.
 *   excluded  — hidden after failing (not merged-away duplicates).
 *   repaired  — KenNook rewrote the file; the original can be restored.
 *
 * Checks and repairs run as admin jobs (health:check / health:repair) so they
 * survive navigation and show progress.
 */

const TABS = ['review', 'excluded', 'repaired'] as const;
type Tab = typeof TABS[number];

// Merged-away duplicates are excluded too, but they're not "errors".
const NOT_MERGED = `m.id NOT IN (SELECT dropped_id FROM media_merges WHERE undone_at IS NULL)`;
const BAD = `('damaged','truncated','unsupported','broken','missing')`;
const UNCHECKED = `m.deleted_at IS NULL AND m.fail_count > 0 AND m.health_checked_at IS NULL`;

const WHERE: Record<Tab, string> = {
  review: `m.deleted_at IS NULL AND (m.health_status IN ${BAD} OR (m.fail_count > 0 AND m.health_checked_at IS NULL))`,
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
    const count = (where: string) =>
      (sqlite.prepare(`SELECT COUNT(*) AS n FROM media_items m WHERE m.kind = 'video' AND ${where}`).get() as { n: number }).n;
    const out = {} as Record<Tab, number> & { unchecked: number };
    for (const t of TABS) out[t] = count(WHERE[t]);
    out.unchecked = count(UNCHECKED);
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

  /** Every id in a tab (for "Select all N"), or the undiagnosed ones. */
  ids: adminProcedure.input(lib.extend({ tab: z.enum([...TABS, 'unchecked']) })).query(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    const where = input.tab === 'unchecked' ? UNCHECKED : WHERE[input.tab];
    return (sqlite.prepare(`SELECT m.id FROM media_items m WHERE m.kind = 'video' AND ${where} ORDER BY m.id`).all() as Array<{ id: number }>).map((r) => r.id);
  }),

  /**
   * An admin watched it and it plays fine: forget its failures and diagnosis,
   * and bring it back if it was excluded. A later real failure re-triggers the
   * automatic check.
   */
  markFine: adminProcedure.input(lib.extend({ ids })).mutation(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    const now = Date.now();
    const r = sqlite.prepare(`
      UPDATE media_items
         SET fail_count = 0, health_status = 'ok', health_detail = 'Marked as playing fine by an admin',
             health_checked_at = ?, deleted_at = NULL, updated_at = ?
       WHERE id IN (${input.ids.map(() => '?').join(',')})
    `).run(now, now, ...input.ids);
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

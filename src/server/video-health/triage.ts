import { getRawSqlite } from '@/db/client';
import { publishToAll } from '@/server/sync-broker';
import { checkItemHealth, UNRECOVERABLE, type HealthItem } from './check';

/**
 * A video just failed to play somewhere: find out why, in the background.
 * One check at a time (ffmpeg on a spinning drive), at most once per item per
 * RECHECK_MS. Unrecoverable files (nothing decodes) are excluded right away
 * instead of waiting for five failures; files that turn out fine are left
 * alone — the failure was transient (network, restart, cold drive).
 */
const RECHECK_MS = 10 * 60_000;
const queue: Array<{ slug: string; id: number }> = [];
const queued = new Set<string>();
let running = false;

export function triagePlaybackFailure(slug: string, id: number): void {
  const key = `${slug}:${id}`;
  if (queued.has(key)) return;
  const sqlite = getRawSqlite(slug);
  const row = sqlite.prepare('SELECT health_checked_at FROM media_items WHERE id = ?').get(id) as { health_checked_at: number | null } | undefined;
  if (!row || (row.health_checked_at && Date.now() - row.health_checked_at < RECHECK_MS)) return;
  queued.add(key);
  queue.push({ slug, id });
  void drain();
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const { slug, id } = queue.shift()!;
      queued.delete(`${slug}:${id}`);
      try {
        const sqlite = getRawSqlite(slug);
        const it = sqlite.prepare(`SELECT id, uuid, path, storage_location_id FROM media_items WHERE id = ? AND kind = 'video' AND deleted_at IS NULL`)
          .get(id) as HealthItem | undefined;
        if (!it) continue;
        let r = await checkItemHealth(sqlite, it);
        // Make sure before hiding anything: a drive hiccup shouldn't cost a file.
        if (r && UNRECOVERABLE.has(r.status)) {
          await new Promise((res) => setTimeout(res, 5000));
          r = await checkItemHealth(sqlite, it);
        }
        if (r && UNRECOVERABLE.has(r.status)) {
          const now = Date.now();
          sqlite.prepare('UPDATE media_items SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').run(now, now, id);
          publishToAll({ sessionId: 'server:autoexclude', event: { type: 'item.excluded', librarySlug: slug, uuid: it.uuid } });
        }
      } catch { /* best-effort */ }
    }
  } finally {
    running = false;
  }
}

import { getRawSqlite } from '@/db/client';
import { ensureRunnerStarted } from '@/server/admin/job-runner';
import type { HealthItem } from './check';
import { diagnoseAndSettle, queueRepairs } from './policy';

/**
 * A video just failed to play somewhere (the player has already skipped it):
 * diagnose it right away, in the background, and act on the result (see
 * policy.ts) so an admin only sees what truly needs a decision.
 *
 * One check at a time (ffmpeg on a spinning drive), at most once per item per
 * RECHECK_MS.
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
        const { outcome } = await diagnoseAndSettle(sqlite, slug, it);
        if (outcome === 'repair' && queueRepairs(slug, [id]) != null) ensureRunnerStarted();
      } catch { /* best-effort (ffmpeg missing, odd file…) */ }
    }
  } finally {
    running = false;
  }
}

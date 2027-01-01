import type { DatabaseSync } from 'node:sqlite';
import { publishToAll } from '@/server/sync-broker';
import { getConfigValue } from '@/server/app-config';
import { enqueueJob, listJobs } from '@/server/admin/job-store';
import { checkItemHealth, UNRECOVERABLE, type HealthItem, type HealthResult } from './check';

/**
 * What KenNook does with a diagnosis, shared by the on-failure triage (web
 * process) and the health:check job (child process):
 *
 *   ok                                → failure was temporary: clear its count.
 *   broken / missing                  → confirmed by a second check, then excluded.
 *   damaged / truncated / unsupported → repaired when `videoHealth.autoRepair`
 *                                       is on (the caller queues the repair job);
 *                                       otherwise left for Admin → Video health.
 *                                       A repair that already failed isn't retried.
 *   drive offline (null)              → nothing; can't tell.
 */
export const FIXABLE: ReadonlySet<string> = new Set(['damaged', 'truncated', 'unsupported']);
const SYSTEM_USER_ID = 1;

export type Outcome = 'cleared' | 'excluded' | 'repair' | 'left' | 'offline';

/** Check (and re-check before anything drastic), store the result, act on it. */
export async function diagnoseAndSettle(
  sqlite: DatabaseSync, slug: string, it: HealthItem,
): Promise<{ outcome: Outcome; result: HealthResult | null }> {
  // A repair that already failed (no space, ffmpeg error) isn't retried on
  // every playback: keep its message and leave it for an admin.
  const prior = sqlite.prepare('SELECT health_detail FROM media_items WHERE id = ?').get(it.id) as { health_detail: string | null } | undefined;
  const repairFailed = !!prior?.health_detail?.startsWith('Repair failed');
  let r = await checkItemHealth(sqlite, it);
  if (r && UNRECOVERABLE.has(r.status)) {
    // A drive hiccup shouldn't cost a file: look again before hiding it.
    await new Promise((res) => setTimeout(res, 5000));
    r = await checkItemHealth(sqlite, it);
  }
  if (!r) return { outcome: 'offline', result: null };
  if (r.status === 'ok') {
    sqlite.prepare('UPDATE media_items SET fail_count = 0 WHERE id = ?').run(it.id);
    return { outcome: 'cleared', result: r };
  }
  if (UNRECOVERABLE.has(r.status)) {
    const now = Date.now();
    const res = sqlite.prepare('UPDATE media_items SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').run(now, now, it.id);
    if (res.changes) publishToAll({ sessionId: 'server:autoexclude', event: { type: 'item.excluded', librarySlug: slug, uuid: it.uuid } });
    return { outcome: 'excluded', result: r };
  }
  if (FIXABLE.has(r.status) && repairFailed) {
    sqlite.prepare('UPDATE media_items SET health_detail = ? WHERE id = ?').run(prior!.health_detail, it.id);
    return { outcome: 'left', result: r };
  }
  if (FIXABLE.has(r.status) && getConfigValue('videoHealth.autoRepair')) return { outcome: 'repair', result: r };
  return { outcome: 'left', result: r };
}

/** Queue one repair job for these videos, skipping any a pending job already covers. */
export function queueRepairs(slug: string, ids: number[]): number | null {
  const covered = new Set<string>();
  for (const j of listJobs(200)) {
    if (j.command !== 'health:repair' || j.librarySlug !== slug || (j.status !== 'queued' && j.status !== 'running')) continue;
    for (const id of String(j.args.ids ?? '').split(',')) covered.add(id);
  }
  const todo = ids.filter((id) => !covered.has(String(id)));
  if (!todo.length) return null;
  return enqueueJob({ command: 'health:repair', args: { library: slug, ids: todo.join(',') }, librarySlug: slug, userId: SYSTEM_USER_ID }).id;
}

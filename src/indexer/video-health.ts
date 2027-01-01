// Check why videos won't play (damaged, incomplete, unsupported, broken,
// missing) and record it for Admin → Video health. Read-only on the files.
//
//   pnpm health:check                       # videos that have failed to play
//   pnpm health:check --scope all           # every video (slow: ~1 s each)
//   pnpm health:check --ids 12,34           # specific items
//   pnpm health:check --library robert

import { getRawSqlite } from '@/db/client';
import { DEFAULT_LIBRARY_SLUG, resolveLibrary } from '@/server/libraries';
import type { HealthItem } from '@/server/video-health/check';
import { diagnoseAndSettle, queueRepairs } from '@/server/video-health/policy';
import { emitProgress } from './progress';
import { installGracefulStop, shouldStop } from './graceful-stop';
import { matchStorageArg, storageClause } from './storage-arg';

function argValue(argv: string[], name: string): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) return argv[i + 1] ?? null;
    if (argv[i].startsWith(`--${name}=`)) return argv[i].split('=')[1];
  }
  return null;
}

async function main() {
  installGracefulStop();
  const argv = process.argv.slice(2);
  const library = resolveLibrary(argValue(argv, 'library') ?? DEFAULT_LIBRARY_SLUG);
  const scope = argValue(argv, 'scope') ?? 'failed';
  const ids = (argValue(argv, 'ids') ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  let storage: number | null = null;
  for (let i = 0; i < argv.length; i++) { const st = matchStorageArg(argv, i); if (st) storage = st.storage; }
  const sqlite = getRawSqlite(library.slug);

  const where = ids.length
    ? `id IN (${ids.join(',')})`
    : scope === 'all'
      ? `deleted_at IS NULL`
      : scope === 'unchecked'
        ? `deleted_at IS NULL AND health_checked_at IS NULL`
        // failed: anything that has failed to play and wasn't checked since
        : `fail_count > 0 AND (health_checked_at IS NULL OR health_checked_at < updated_at)`;
  const rows = sqlite.prepare(`
    SELECT id, uuid, path, storage_location_id FROM media_items
    WHERE kind = 'video' AND ${where}${storageClause(storage)}
    ORDER BY id
  `).all() as unknown as HealthItem[];

  console.log(`Checking ${rows.length} video${rows.length === 1 ? '' : 's'} in "${library.name}" (${library.slug})`);
  const counts: Record<string, number> = {};
  let offline = 0;
  const toRepair: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (shouldStop()) { console.log('\n[paused] stopping — progress saved.'); break; }
    const it = rows[i];
    emitProgress({
      step: 'Video health', current: i, total: rows.length,
      label: Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', '),
      currentItem: it.uuid, currentItemKind: 'uuid', currentItemLibrary: library.slug,
    });
    try {
      // Same follow-through as a live playback failure: clear the fine ones,
      // exclude the unplayable, collect the fixable for one repair job.
      const { outcome, result: r } = await diagnoseAndSettle(sqlite, library.slug, it);
      if (!r) { offline++; continue; }
      counts[r.status] = (counts[r.status] ?? 0) + 1;
      if (outcome === 'repair') toRepair.push(it.id);
      if (r.status !== 'ok') console.log(`${r.status.padEnd(11)} ${it.path} — ${r.detail}${outcome === 'excluded' ? ' (excluded)' : ''}`);
    } catch (e) {
      console.log(`✗ ${it.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (toRepair.length) {
    const job = queueRepairs(library.slug, toRepair);
    if (job != null) console.log(`Queued repair job #${job} for ${toRepair.length} fixable video${toRepair.length === 1 ? '' : 's'}.`);
  }
  console.log(`\nDone: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing checked'}${offline ? `, ${offline} skipped (drive offline)` : ''}. See Admin → Video health.`);
}

main().catch((err) => { console.error(err); process.exit(1); });

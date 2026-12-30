// Repair videos flagged by the health check: lossless rewrap for incomplete
// files, re-encode for damaged/unsupported ones. Originals are kept in
// <drive>/.kennook-originals/ and can be restored from Admin → Video health.
//
//   pnpm health:repair --library robert --ids 12,34

import { getRawSqlite } from '@/db/client';
import { DEFAULT_LIBRARY_SLUG, resolveLibrary } from '@/server/libraries';
import { repairItem } from '@/server/video-health/repair';
import { emitProgress } from './progress';
import { installGracefulStop, shouldStop } from './graceful-stop';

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
  const ids = (argValue(argv, 'ids') ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) { console.log('No --ids given.'); return; }
  const sqlite = getRawSqlite(library.slug);
  const rows = sqlite.prepare(`SELECT id, uuid, path FROM media_items WHERE id IN (${ids.join(',')}) ORDER BY id`)
    .all() as Array<{ id: number; uuid: string; path: string }>;

  console.log(`Repairing ${rows.length} video${rows.length === 1 ? '' : 's'} in "${library.name}"`);
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i++) {
    if (shouldStop()) { console.log('\n[paused] stopping after the current video.'); break; }
    const it = rows[i];
    const progress = (f: number) => emitProgress({
      step: 'Repair videos', current: i + f, total: rows.length,
      label: `${ok} repaired${failed ? `, ${failed} failed` : ''}`,
      currentItem: it.uuid, currentItemKind: 'uuid', currentItemLibrary: library.slug,
    });
    progress(0);
    try {
      const r = await repairItem(sqlite, it.id, { onProgress: progress });
      ok++;
      console.log(`✓ ${it.path} — ${r.detail}`);
    } catch (e) {
      failed++;
      const msg = e instanceof Error ? e.message : String(e);
      sqlite.prepare('UPDATE media_items SET health_detail = ? WHERE id = ?').run(`Repair failed: ${msg}`.slice(0, 300), it.id);
      console.log(`✗ ${it.path}: ${msg}`);
    }
  }
  console.log(`\nDone: ${ok} repaired, ${failed} failed.`);
}

main().catch((err) => { console.error(err); process.exit(1); });

// Find near-duplicates (same content re-encoded, resized, cropped or renamed)
// and record them for review in Admin → Duplicates. Never changes or removes
// anything; merging is a separate, manual step. Incremental: items already
// checked are skipped unless --full.
//
//   pnpm dedupe:scan                    # personal library
//   pnpm dedupe:scan --library work
//   pnpm dedupe:scan --full             # re-check every item

import { getRawSqlite } from '@/db/client';
import { DEFAULT_LIBRARY_SLUG, resolveLibrary } from '@/server/libraries';
import { checkItem, FingerprintCache } from '@/server/dedupe/core';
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
  const full = argv.includes('--full');
  let storage: number | null = null;
  for (let i = 0; i < argv.length; i++) {
    const st = matchStorageArg(argv, i);
    if (st) storage = st.storage;
  }
  const sqlite = getRawSqlite(library.slug);

  const rows = sqlite.prepare(`
    SELECT m.id, m.uuid FROM media_items m
    JOIN media_embeddings v ON v.rowid = m.id
    WHERE m.deleted_at IS NULL AND m.kind IN ('photo', 'video')
      ${full ? '' : 'AND m.id NOT IN (SELECT media_item_id FROM media_dedupe_checked)'}
      ${storageClause(storage, 'm.storage_location_id')}
    ORDER BY m.id
  `).all() as Array<{ id: number; uuid: string }>;

  console.log(`Checking ${rows.length} items for duplicates in "${library.name}" (${library.slug})${full ? ' — full re-check' : ''}`);
  if (!rows.length) { console.log('Nothing to check.'); return; }

  const fp = new FingerprintCache(sqlite);
  const start = Date.now();
  let found = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i++) {
    if (shouldStop()) { console.log('\n[paused] stopping — progress saved.'); break; }
    const row = rows[i];
    emitProgress({
      step: 'Find duplicates',
      current: i,
      total: rows.length,
      label: `${found} found`,
      currentItem: row.uuid,
      currentItemKind: 'uuid',
      currentItemLibrary: library.slug,
    });
    try {
      const n = await checkItem(sqlite, row.id, fp);
      if (n) {
        found += n;
        console.log(`≈ item ${row.uuid}: ${n} duplicate${n === 1 ? '' : 's'}`);
      }
    } catch (err) {
      failed++;
      console.log(`✗ item ${row.uuid}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const secs = ((Date.now() - start) / 1000).toFixed(0);
  console.log(`\nDone in ${secs}s: ${found} duplicate pair${found === 1 ? '' : 's'} found, ${failed} failed. Review them in Admin → Duplicates.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

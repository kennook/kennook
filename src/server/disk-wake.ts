import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { listLibraries } from '@/server/libraries';
import { getRawSqlite } from '@/db/client';
import { parseRootPath } from '@/server/storage';

/**
 * Spin up sleeping library drives before the user clicks a video.
 *
 * Browsing only touches thumbnails (internal disk), so an external media drive
 * can fall asleep (macOS `disksleep`, 10 min here) while you scroll — then the
 * first video waits seconds for spin-up. A client ping (app open + throttled
 * activity) calls `wakeDisks()`, which reads 4 KB at a random offset of a random
 * media file on each drive. Random so the OS page cache can't answer it.
 *
 * Kind to the drives: at most one read per drive every WAKE_GAP_MS, and only
 * while someone is actually using the app — when everyone goes idle the pings
 * stop and the drives sleep normally. No constant heartbeat.
 */
const WAKE_GAP_MS = 7 * 60_000; // under a 10-min disksleep, so an active user keeps it warm
const MIN_FILE_BYTES = 64 * 1024;

const lastWake = new Map<number, number>(); // st_dev → ms
const inflight = new Set<number>();
let internalDevs: Set<number> | null = null;

interface Target { root: string; libSlug: string; storageId: number }

function localTargets(): Target[] {
  const out: Target[] = [];
  for (const lib of listLibraries()) {
    let rows: { id: number; type: string; config: string }[] = [];
    try {
      rows = getRawSqlite(lib.slug)
        .prepare(`SELECT id, type, config FROM storage_locations`)
        .all() as typeof rows;
    } catch { continue; }
    for (const r of rows) {
      if (r.type !== 'local') continue;
      out.push({ root: parseRootPath(r.config), libSlug: lib.slug, storageId: r.id });
    }
  }
  return out;
}

function randomFile(t: Target): { abs: string; size: number } | null {
  const db = getRawSqlite(t.libSlug);
  // Random rowid seek — avoids ORDER BY RANDOM()'s full scan on big libraries.
  const row = db.prepare(`
    SELECT path, size_bytes FROM media_items
    WHERE storage_location_id = ? AND size_bytes >= ?
      AND id >= (SELECT abs(random()) % (max(id) + 1) FROM media_items)
    LIMIT 1
  `).get(t.storageId, MIN_FILE_BYTES) as { path: string; size_bytes: number } | undefined
    ?? db.prepare(`
      SELECT path, size_bytes FROM media_items
      WHERE storage_location_id = ? AND size_bytes >= ? LIMIT 1
    `).get(t.storageId, MIN_FILE_BYTES) as { path: string; size_bytes: number } | undefined;
  return row ? { abs: path.join(t.root, row.path), size: row.size_bytes } : null;
}

async function touch(file: { abs: string; size: number }): Promise<void> {
  const fh = await fs.promises.open(file.abs, 'r');
  try {
    const offset = Math.floor(Math.random() * Math.max(0, file.size - 4096));
    await fh.read(Buffer.alloc(4096), 0, 4096, offset);
  } finally {
    await fh.close();
  }
}

/** Fire-and-forget: wake every library drive not touched in the last WAKE_GAP_MS. */
export function wakeDisks(): { woke: number } {
  const now = Date.now();
  if (internalDevs === null) {
    // macOS splits the internal SSD into a sealed system volume (/) and a data
    // volume (/Users…) with different st_dev — neither ever needs spinning up.
    internalDevs = new Set<number>();
    for (const p of ['/', os.homedir(), process.cwd()]) {
      try { internalDevs.add(fs.statSync(p).dev); } catch { /* ignore */ }
    }
  }
  const byDev = new Map<number, Target[]>();
  for (const t of localTargets()) {
    let dev: number;
    try { dev = fs.statSync(t.root).dev; } catch { continue; } // unplugged / unmounted
    if (internalDevs.has(dev)) continue; // internal SSD: nothing to spin up
    const list = byDev.get(dev) ?? [];
    list.push(t);
    byDev.set(dev, list);
  }
  let woke = 0;
  for (const [dev, targets] of byDev) {
    if (inflight.has(dev) || now - (lastWake.get(dev) ?? 0) < WAKE_GAP_MS) continue;
    lastWake.set(dev, now);
    inflight.add(dev);
    woke++;
    void (async () => {
      // Try a couple of picks in case a row points at a moved/deleted file.
      for (let i = 0; i < 3; i++) {
        const t = targets[Math.floor(Math.random() * targets.length)];
        const f = randomFile(t);
        if (!f) continue;
        try { await touch(f); return; } catch { /* missing file — try another */ }
      }
    })().finally(() => inflight.delete(dev));
  }
  return { woke };
}

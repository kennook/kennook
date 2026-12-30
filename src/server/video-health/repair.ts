import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { probeVideo } from '@/indexer/ffmpeg';
import { checkVideoFile, itemFile } from './check';

/**
 * Repair a video in place, keeping the original.
 *
 *   remux     lossless rewrap (-c copy): fixes incomplete downloads (the new
 *             header matches the data that's actually there) and container
 *             problems. Seconds.
 *   reencode  H.264/AAC re-encode that skips corrupted frames: recovers
 *             damaged streams and unsupported codecs. Minutes.
 *
 * The output is written beside the original under <drive>/.kennook-originals/
 * (same drive, so the swap is an instant rename; dot-folders are never
 * indexed), verified to play cleanly, then swapped in. The original stays in
 * .kennook-originals/ and `restoreOriginal` puts it back. The item's size,
 * hash and indexed_files row are updated so a re-scan doesn't see a "new" file.
 */

export const ORIGINALS_DIR = '.kennook-originals';

interface Row {
  id: number; uuid: string; path: string; filename: string; storage_location_id: number;
  size_bytes: number | null; sha256: string | null; duration_ms: number | null;
  width: number | null; height: number | null; video_bitrate: number | null;
  video_codec: string | null; mime_type: string | null; fail_count: number | null;
  health_status: string | null; health_detail: string | null;
}

const COLS = 'id, uuid, path, filename, storage_location_id, size_bytes, sha256, duration_ms, width, height, video_bitrate, video_codec, mime_type, fail_count, health_status, health_detail';

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

function ffmpeg(args: string[], durationSec: number | null, onProgress?: (fraction: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-progress', 'pipe:1', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c: Buffer) => { if (err.length < 20_000) err += c.toString(); });
    p.stdout.on('data', (c: Buffer) => {
      const m = /out_time_us=(\d+)/.exec(c.toString());
      if (m && durationSec && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / durationSec));
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.trim().split('\n').slice(-2).join(' — ') || `ffmpeg exited ${code}`));
    });
  });
}

export async function repairItem(
  sqlite: DatabaseSync,
  itemId: number,
  opts: { mode?: 'remux' | 'reencode'; onProgress?: (fraction: number) => void } = {},
): Promise<{ mode: 'remux' | 'reencode'; detail: string }> {
  const it = sqlite.prepare(`SELECT ${COLS} FROM media_items WHERE id = ?`).get(itemId) as unknown as Row | undefined;
  if (!it) throw new Error('Item not found');
  const { file, root } = itemFile(sqlite, it);
  if (!fs.existsSync(file)) throw new Error('File not found');

  const before = await checkVideoFile(file, root);
  const mode = opts.mode ?? before.fix;
  if (!mode) throw new Error(before.status === 'ok' ? 'Nothing to repair: it plays cleanly' : `Can't be repaired (${before.detail})`);

  const size = fs.statSync(file).size;
  const free = fs.statfsSync(root);
  if (free.bavail * free.bsize < size * 1.5) throw new Error('Not enough free space on the drive');

  const work = path.join(root, ORIGINALS_DIR);
  fs.mkdirSync(work, { recursive: true });
  const tmp = path.join(work, `.tmp-${it.uuid}.mp4`);
  const kbps = it.video_bitrate ? Math.round(it.video_bitrate / 1000) : null;
  const common = ['-v', 'error', '-err_detect', 'ignore_err', '-fflags', '+genpts+discardcorrupt', '-i', file, '-map', '0:v:0', '-map', '0:a:0?'];
  const argsFor = (m: 'remux' | 'reencode') => (m === 'remux'
    ? [...common, '-c', 'copy', '-movflags', '+faststart', '-y', tmp]
    : [...common, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
      // Don't balloon low-bitrate sources: cap near the original's rate.
      ...(kbps ? ['-maxrate', `${Math.max(800, Math.round(kbps * 1.3))}k`, '-bufsize', `${Math.max(1600, Math.round(kbps * 2.6))}k`] : []),
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-y', tmp]);

  // A rewrap that doesn't come out clean falls back to a re-encode (unless
  // the caller asked for a specific mode).
  const attempts: Array<'remux' | 'reencode'> = opts.mode || mode === 'reencode' ? [mode] : ['remux', 'reencode'];
  let used: 'remux' | 'reencode' = mode;
  let lastErr: unknown = null;
  for (const m of attempts) {
    try {
      await ffmpeg(argsFor(m), before.durationSec, opts.onProgress);
      const after = await checkVideoFile(tmp, root);
      if (after.status !== 'ok') throw new Error(`Repaired file still has problems (${after.detail})`);
      used = m;
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
  if (lastErr) throw lastErr;

  // Swap: original → .kennook-originals/<rel>, repaired → original location
  // (with an .mp4 extension if it had another one).
  const rel = it.path;
  const newRel = path.extname(rel).toLowerCase() === '.mp4' ? rel : rel.replace(/\.[^./]+$/, '') + '.mp4';
  let backup = path.join(work, rel);
  if (fs.existsSync(backup)) backup = backup.replace(/(\.[^./]+)?$/, `.${Date.now()}$1`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.renameSync(file, backup);
  const dest = path.join(root, newRel);
  try {
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.renameSync(backup, file); // put the original back
    throw e;
  }

  const meta = await probeVideo(dest);
  const newSize = fs.statSync(dest).size;
  const newSha = await sha256(dest);
  const now = Date.now();
  const detail = used === 'remux' ? 'Repaired (lossless rewrap)' : 'Repaired (re-encoded)';
  sqlite.exec('BEGIN');
  try {
    sqlite.prepare(`
      UPDATE media_items SET path = ?, filename = ?, size_bytes = ?, sha256 = ?, duration_ms = ?,
        width = ?, height = ?, video_bitrate = ?, video_codec = ?, mime_type = 'video/mp4',
        fail_count = 0, health_status = 'ok', health_detail = ?, health_checked_at = ?, updated_at = ?
      WHERE id = ?
    `).run(newRel, path.basename(newRel), newSize, newSha, meta.durationMs ?? it.duration_ms,
      meta.width ?? it.width, meta.height ?? it.height, meta.bitrate ?? it.video_bitrate, meta.codec ?? it.video_codec,
      detail, now, now, it.id);
    sqlite.prepare('DELETE FROM indexed_files WHERE storage_location_id = ? AND path = ?').run(it.storage_location_id, rel);
    sqlite.prepare('INSERT OR REPLACE INTO indexed_files (storage_location_id, path, size_bytes, sha256) VALUES (?, ?, ?, ?)')
      .run(it.storage_location_id, newRel, newSize, newSha);
    sqlite.prepare('INSERT INTO media_repairs (media_item_id, mode, backup_path, prev_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(it.id, used, path.relative(root, backup), JSON.stringify(it), now);
    sqlite.exec('COMMIT');
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  }
  return { mode: used, detail };
}

/** Put the original file back (the repaired copy is deleted) and restore its metadata. */
export function restoreOriginal(sqlite: DatabaseSync, itemId: number): void {
  const rep = sqlite.prepare(`SELECT id, backup_path, prev_json FROM media_repairs WHERE media_item_id = ? AND restored_at IS NULL ORDER BY id DESC LIMIT 1`)
    .get(itemId) as { id: number; backup_path: string; prev_json: string } | undefined;
  if (!rep) throw new Error('No repair to undo');
  const prev = JSON.parse(rep.prev_json) as Row;
  const cur = sqlite.prepare('SELECT id, uuid, path, storage_location_id FROM media_items WHERE id = ?').get(itemId) as { id: number; uuid: string; path: string; storage_location_id: number };
  const { file: repaired, root } = itemFile(sqlite, cur);
  const backup = path.join(root, rep.backup_path);
  if (!fs.existsSync(backup)) throw new Error('The original is no longer in .kennook-originals');
  const dest = path.join(root, prev.path);
  if (fs.existsSync(repaired) && repaired !== dest) fs.unlinkSync(repaired);
  else if (fs.existsSync(dest)) fs.unlinkSync(dest);
  fs.renameSync(backup, dest);
  const now = Date.now();
  sqlite.exec('BEGIN');
  try {
    sqlite.prepare(`
      UPDATE media_items SET path = ?, filename = ?, size_bytes = ?, sha256 = ?, duration_ms = ?, width = ?, height = ?,
        video_bitrate = ?, video_codec = ?, mime_type = ?, fail_count = ?, health_status = ?, health_detail = ?, updated_at = ?
      WHERE id = ?
    `).run(prev.path, prev.filename, prev.size_bytes, prev.sha256, prev.duration_ms, prev.width, prev.height,
      prev.video_bitrate, prev.video_codec, prev.mime_type, prev.fail_count ?? 0, prev.health_status, prev.health_detail, now, itemId);
    sqlite.prepare('DELETE FROM indexed_files WHERE storage_location_id = ? AND path = ?').run(cur.storage_location_id, cur.path);
    if (prev.size_bytes != null && prev.sha256) {
      sqlite.prepare('INSERT OR REPLACE INTO indexed_files (storage_location_id, path, size_bytes, sha256) VALUES (?, ?, ?, ?)')
        .run(cur.storage_location_id, prev.path, prev.size_bytes, prev.sha256);
    }
    sqlite.prepare('UPDATE media_repairs SET restored_at = ? WHERE id = ?').run(now, rep.id);
    sqlite.exec('COMMIT');
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  }
}

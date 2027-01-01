import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { parseRootPath } from '@/server/storage';

/**
 * Why won't a video play? Probe the container, decode short samples across the
 * timeline, and check the data really reaches the end the header claims.
 *
 *   ok          decodes cleanly start to end (a playback failure was transient)
 *   damaged     corrupted stream at some points — re-encode recovers it
 *   truncated   data stops before the end (interrupted download) — a lossless
 *               rewrap makes it play cleanly up to where the data ends
 *   unsupported codec browsers can't play — re-encode to H.264/AAC
 *   broken      nothing decodable (or not a video) — unrecoverable
 *   missing     file gone while its drive is mounted
 *
 * Calibrated on a real library: of 204 videos with playback failures, 159
 * were fine, ~40 damaged, 5 truncated.
 */
export type HealthStatus = 'ok' | 'damaged' | 'truncated' | 'unsupported' | 'broken' | 'missing';

export interface HealthResult {
  status: HealthStatus;
  /** Short human summary, e.g. "corrupted at 10:15, 20:25" or "plays to 12:40 of 28:30". */
  detail: string;
  /** Repair that would help, if any. */
  fix: 'remux' | 'reencode' | null;
  durationSec: number | null;
}

/** Drive not mounted: say nothing rather than flag every file as missing. */
export class DriveOffline extends Error {}

const BROWSER_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'hevc']);
const BROWSER_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'alac']);

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (c: Buffer) => { if (out.length < 2_000_000) out += c.toString(); });
    p.stderr.on('data', (c: Buffer) => { if (err.length < 20_000) err += c.toString(); });
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', () => { clearTimeout(t); resolve({ code: -1, out, err: err || 'spawn failed' }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

export const fmtTime = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
};

interface Probe { durationSec: number | null; video: string | null; audio: string | null }

async function probe(file: string): Promise<Probe | null> {
  const r = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name', '-of', 'json', file,
  ], 30_000);
  try {
    const j = JSON.parse(r.out) as { format?: { duration?: string }; streams?: Array<{ codec_type: string; codec_name: string }> };
    const d = Number(j.format?.duration);
    return {
      durationSec: Number.isFinite(d) && d > 0 ? d : null,
      video: j.streams?.find((s) => s.codec_type === 'video')?.codec_name ?? null,
      audio: j.streams?.find((s) => s.codec_type === 'audio')?.codec_name ?? null,
    };
  } catch {
    return null;
  }
}

/** Decode ~2 s of video at `t`: how many frames came out, and any decoder errors. */
async function sample(file: string, t: number): Promise<{ frames: number; errors: string[] }> {
  const r = await run('ffmpeg', [
    '-v', 'error', '-ss', String(Math.max(0, t)), '-i', file, '-t', '2', '-map', '0:v:0', '-map', '0:a:0?', '-f', 'framemd5', '-',
  ], 45_000);
  // Stream 0 is the video (mapped first); audio lines start with "1,".
  const frames = r.out.split('\n').filter((l) => l.startsWith('0,')).length;
  // Muxer timestamp grumbles show up intermittently right after a seek even
  // on clean files (verified: packet timestamps were in order), so they're
  // not counted as damage.
  const errors = r.err.split('\n').map((l) => l.trim())
    .filter((l) => l && !/non monotonically increasing dts|Nothing was written|received no packets|Conversion failed/i.test(l));
  return { frames, errors };
}

/** Last time (sec) that still decodes, by bisection between `lo` (decodes) and `hi` (doesn't). */
async function lastDecodable(file: string, lo: number, hi: number): Promise<number> {
  for (let i = 0; i < 7 && hi - lo > 5; i++) {
    const mid = (lo + hi) / 2;
    if ((await sample(file, mid)).frames > 0) lo = mid; else hi = mid;
  }
  return lo;
}

export async function checkVideoFile(file: string, root: string): Promise<HealthResult> {
  if (!fs.existsSync(file)) {
    if (!fs.existsSync(root)) throw new DriveOffline(root);
    return { status: 'missing', detail: 'File not found on its drive', fix: null, durationSec: null };
  }
  const p = await probe(file);
  if (!p) return { status: 'broken', detail: 'Not a readable video file', fix: null, durationSec: null };
  if (!p.video) return { status: 'broken', detail: 'No video stream', fix: null, durationSec: p.durationSec };

  const dur = p.durationSec ?? 0;
  const codecs = `${p.video}${p.audio ? ` / ${p.audio}` : ''}`;
  const unsupported = !BROWSER_VIDEO.has(p.video) || (p.audio !== null && !BROWSER_AUDIO.has(p.audio));

  // Sample the opening, then across the timeline. A damaged opening doesn't
  // mean the rest is gone, so keep going: "broken" means nothing decodes
  // anywhere — the only verdict that excludes a file automatically.
  const points = dur < 12 ? [0] : [0, dur * 0.25, dur * 0.5, dur * 0.75, Math.max(0, dur - 8)];
  const samples: Array<{ t: number; frames: number; bad: boolean }> = [];
  for (const t of points) {
    const s = await sample(file, t);
    samples.push({ t, frames: s.frames, bad: s.errors.length > 0 });
  }
  const decoded = samples.filter((s) => s.frames > 0);
  if (!decoded.length) {
    return { status: 'broken', detail: 'Nothing decodes anywhere in the file', fix: null, durationSec: p.durationSec };
  }
  if (unsupported) {
    return { status: 'unsupported', detail: `${codecs} isn't playable in browsers`, fix: 'reencode', durationSec: p.durationSec };
  }

  // Data that stops partway: everything decodes up to a point, nothing after.
  const lastOk = samples.reduce((i, s, k) => (s.frames > 0 ? k : i), -1);
  const tailEmpty = lastOk < samples.length - 1 && samples.slice(lastOk + 1).every((s) => s.frames === 0);
  const holes = samples.slice(0, lastOk).filter((s) => s.frames === 0);
  if (tailEmpty && !holes.length) {
    const end = await lastDecodable(file, samples[lastOk].t, samples[lastOk + 1].t);
    return {
      status: 'truncated',
      detail: `Plays to about ${fmtTime(end)} of ${fmtTime(dur)} (incomplete file)`,
      fix: 'remux',
      durationSec: p.durationSec,
    };
  }

  const damagedAt = samples.filter((s) => s.bad || s.frames === 0).map((s) => s.t);
  if (damagedAt.length) {
    const unreadable = samples.filter((s) => s.frames === 0).length;
    return {
      status: 'damaged',
      detail: `Corrupted around ${damagedAt.map(fmtTime).join(', ')}${unreadable ? ` (${unreadable} of ${samples.length} spots unreadable)` : ''}`,
      fix: 'reencode',
      durationSec: p.durationSec,
    };
  }
  return { status: 'ok', detail: 'Plays cleanly', fix: null, durationSec: p.durationSec };
}

// ── DB glue ────────────────────────────────────────────────────────────────

export interface HealthItem { id: number; uuid: string; path: string; storage_location_id: number }

export function itemFile(sqlite: DatabaseSync, it: HealthItem): { file: string; root: string } {
  const row = sqlite.prepare('SELECT config FROM storage_locations WHERE id = ?').get(it.storage_location_id) as { config: string } | undefined;
  const root = row ? parseRootPath(row.config) : '/';
  return { file: path.join(root, it.path), root };
}

/** Check one item and store the result. Returns null when its drive is offline. */
export async function checkItemHealth(sqlite: DatabaseSync, it: HealthItem): Promise<HealthResult | null> {
  const { file, root } = itemFile(sqlite, it);
  let r: HealthResult;
  try {
    r = await checkVideoFile(file, root);
  } catch (e) {
    if (e instanceof DriveOffline) return null;
    throw e;
  }
  sqlite.prepare('UPDATE media_items SET health_status = ?, health_detail = ?, health_checked_at = ? WHERE id = ?')
    .run(r.status, r.detail, Date.now(), it.id);
  return r;
}

/** Statuses nothing can fix — safe to hide automatically (after a re-check).
 *  `missing` means the drive is there but the file isn't. */
export const UNRECOVERABLE: ReadonlySet<HealthStatus> = new Set(['broken', 'missing']);

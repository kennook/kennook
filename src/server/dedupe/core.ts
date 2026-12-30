import path from 'node:path';
import sharp from 'sharp';
import type { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { parseRootPath } from '@/server/storage';

/**
 * Near-duplicate detection. Exact byte copies never get in (sha256 at index
 * time); this finds the same content re-encoded, resized, cropped or renamed.
 *
 * 1. Candidates — nearest neighbours by CLIP thumbnail embedding (already
 *    stored for every item), closer than CANDIDATE_DIST.
 * 2. Verify — cheap pixel fingerprints (64-bit dHash), no AI model:
 *    - photos: resized/recompressed copies hash within PHOTO_SAME bits; crops
 *      are found by sliding crops of the larger frame over the smaller one.
 *    - videos: lengths within LENGTH_SLOP_MS count as the same video; we then
 *      compare frames at 25/50/75% (trying "no shift" and "shifted by the
 *      length difference", i.e. an intro). Longer-length gaps get the same
 *      shift test, so a re-upload with a 12 s intro still lines up.
 *    Calibrated on a real library: same video → 0–4 bits per frame, different
 *    videos that look alike → 12–40.
 */
export const CANDIDATE_DIST = 0.38;
export const LENGTH_SLOP_MS = 5_000;
// 256-bit dHash thresholds (calibrated: real copies ≤ 13 bits apart, the
// closest look-alikes — planets on black, burst shots — 23+).
// Photos get two tiers: near-identical shots (e.g. two Mars photos from the
// same angle) can land 11–15 bits apart, overlapping real re-saved copies, so
// that band goes to "Needs a look" instead of the bulk-mergeable "Same".
const FRAME_SAME = 24;
const PHOTO_SURE = 8;
const PHOTO_SAME = 20;
const CROP_SURE = 6;
const CROP_SAME = 14;
const MIN_LENGTH_RATIO = 0.8;

export type Match = 'same' | 'likely';

export interface PairResult {
  match: Match;
  reason: string;
  /** t_b = t_a + offsetMs; null when the timelines couldn't be aligned. */
  offsetMs: number | null;
}

export interface ItemRow {
  id: number;
  kind: string;
  path: string;
  storage_location_id: number;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  thumbnail_path: string | null;
}

const ITEM_COLS = 'id, kind, path, storage_location_id, duration_ms, width, height, thumbnail_path';

// ── fingerprints ─────────────────────────────────────────────────────────
// Grayscale image held in memory (~192 px) so crops can be hashed without
// re-decoding; dHash is 16×16 = 256 bits.

interface Gray { px: Float32Array; w: number; h: number }
type Hash = Uint8Array;

async function loadGray(src: string | Buffer, size = 192): Promise<Gray> {
  const { data, info } = await sharp(src).grayscale().resize(size, size, { fit: 'inside' })
    .raw().toBuffer({ resolveWithObject: true });
  return { px: Float32Array.from(data), w: info.width, h: info.height };
}

/** dHash of a region (area-averaged to 17×16 cells). */
function hashRegion(g: Gray, x0: number, y0: number, w: number, h: number): Hash {
  const cells = new Float32Array(17 * 16);
  for (let cy = 0; cy < 16; cy++) {
    for (let cx = 0; cx < 17; cx++) {
      const xs = Math.floor(x0 + (cx * w) / 17);
      const xe = Math.max(xs + 1, Math.floor(x0 + ((cx + 1) * w) / 17));
      const ys = Math.floor(y0 + (cy * h) / 16);
      const ye = Math.max(ys + 1, Math.floor(y0 + ((cy + 1) * h) / 16));
      let sum = 0;
      let n = 0;
      for (let y = ys; y < ye && y < g.h; y++) {
        for (let x = xs; x < xe && x < g.w; x++) { sum += g.px[y * g.w + x]; n++; }
      }
      cells[cy * 17 + cx] = n ? sum / n : 0;
    }
  }
  const out = new Uint8Array(256);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) out[y * 16 + x] = cells[y * 17 + x] > cells[y * 17 + x + 1] ? 1 : 0;
  }
  return out;
}

const hashAll = (g: Gray) => hashRegion(g, 0, 0, g.w, g.h);

function hamming(a: Hash, b: Hash): number {
  let c = 0;
  for (let i = 0; i < 256; i++) if (a[i] !== b[i]) c++;
  return c;
}

/** Smallest distance between `small` and any crop of `big` at small's aspect. */
function bestCrop(big: Gray, small: Gray): number {
  const target = hashAll(small);
  const ar = small.w / small.h;
  let best = 256;
  for (let sc = 1; sc >= 0.5; sc -= 0.04) {
    let w = big.w;
    let h = big.w / ar;
    if (h > big.h) { h = big.h; w = big.h * ar; }
    w *= sc;
    h *= sc;
    const stepX = Math.max(1, (big.w - w) / 12);
    const stepY = Math.max(1, (big.h - h) / 12);
    for (let y = 0; y <= big.h - h + 0.01; y += stepY) {
      for (let x = 0; x <= big.w - w + 0.01; x += stepX) {
        const d = hamming(hashRegion(big, x, y, w, h), target);
        if (d < best) best = d;
        if (best <= 4) return best;
      }
    }
  }
  return best;
}

/**
 * One video frame as raw 96×96 grayscale. Straight to rawvideo (no JPEG step):
 * the shared extractFrame's MJPEG encode rejects limited-range YUV sources,
 * which silently failed the comparison for some h264 files.
 */
const FRAME_PX = 96;
function grabGrayFrame(file: string, sec: number): Promise<Gray | null> {
  return new Promise((resolve) => {
    const ff = spawn('ffmpeg', [
      '-v', 'error', '-ss', String(sec), '-i', file, '-frames:v', '1',
      '-vf', `scale=${FRAME_PX}:${FRAME_PX},format=gray`, '-f', 'rawvideo', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    ff.stdout.on('data', (c: Buffer) => chunks.push(c));
    ff.on('error', () => resolve(null));
    ff.on('close', () => {
      const buf = Buffer.concat(chunks);
      resolve(buf.length >= FRAME_PX * FRAME_PX
        ? { px: Float32Array.from(buf.subarray(0, FRAME_PX * FRAME_PX)), w: FRAME_PX, h: FRAME_PX }
        : null);
    });
  });
}

/** Per-run cache so an item in several pairs is only decoded/seeked once. */
export class FingerprintCache {
  private grays = new Map<string, Promise<Gray | null>>();
  private roots = new Map<number, string>();
  constructor(private sqlite: DatabaseSync) {}

  absPath(it: ItemRow): string {
    let root = this.roots.get(it.storage_location_id);
    if (root === undefined) {
      const row = this.sqlite.prepare('SELECT config FROM storage_locations WHERE id = ?')
        .get(it.storage_location_id) as { config: string } | undefined;
      root = row ? parseRootPath(row.config) : '/';
      this.roots.set(it.storage_location_id, root);
    }
    return path.join(root, it.path);
  }

  thumb(it: ItemRow): Promise<Gray | null> {
    return this.memo(`t${it.id}`, async () => (it.thumbnail_path ? loadGray(it.thumbnail_path) : null));
  }

  async frame(it: ItemRow, ms: number): Promise<Hash | null> {
    const t = Math.max(0, Math.round(ms / 100) * 100);
    const g = await this.memo(`f${it.id}@${t}`, () => grabGrayFrame(this.absPath(it), t / 1000));
    return g ? hashAll(g) : null;
  }

  private memo(key: string, fn: () => Promise<Gray | null>): Promise<Gray | null> {
    let p = this.grays.get(key);
    if (!p) {
      p = fn().catch(() => null);
      this.grays.set(key, p);
      // Bound memory on long scans: frames are rarely reused after a while.
      if (this.grays.size > 4000) {
        const first = this.grays.keys().next().value;
        if (first !== undefined) this.grays.delete(first);
      }
    }
    return p;
  }
}

// ── verification ─────────────────────────────────────────────────────────

async function verifyPhotos(a: ItemRow, b: ItemRow, dist: number, fp: FingerprintCache): Promise<PairResult | null> {
  const [ga, gb] = await Promise.all([fp.thumb(a), fp.thumb(b)]);
  if (!ga || !gb) return null;
  const arA = ga.w / ga.h;
  const arB = gb.w / gb.h;
  const sameShape = Math.abs(arA - arB) / Math.max(arA, arB) < 0.03;
  if (sameShape) {
    const d = hamming(hashAll(ga), hashAll(gb));
    if (d <= PHOTO_SURE) return { match: 'same', reason: 'resized', offsetMs: 0 };
    if (d <= PHOTO_SAME) return { match: 'likely', reason: 'nearly identical', offsetMs: 0 };
  }
  // Crop/zoom: slide crops of each image (at the other's aspect) over the other.
  const crop = Math.min(bestCrop(ga, gb), bestCrop(gb, ga));
  if (crop <= CROP_SURE) return { match: 'same', reason: 'cropped', offsetMs: 0 };
  if (crop <= CROP_SAME) return { match: 'likely', reason: 'possibly cropped', offsetMs: 0 };
  // Very close by content but no pixel proof — edited/filtered? Let a human decide.
  if (dist < 0.15) return { match: 'likely', reason: 'similar', offsetMs: 0 };
  return null;
}

/** hits = frames that match; compared = frames we could actually decode on both sides. */
async function framesMatch(a: ItemRow, b: ItemRow, shiftMs: number, spanMs: number, fp: FingerprintCache): Promise<{ hits: number; compared: number }> {
  let hits = 0;
  let compared = 0;
  for (const f of [0.25, 0.5, 0.75]) {
    const ta = spanMs * f;
    const [x, y] = await Promise.all([fp.frame(a, ta), fp.frame(b, ta + shiftMs)]);
    if (x === null || y === null) continue;
    compared++;
    if (hamming(x, y) <= FRAME_SAME) hits++;
    // Early out: two decoded misses can't reach 2-of-3.
    if (compared - hits >= 2) break;
  }
  return { hits, compared };
}

async function verifyVideos(a: ItemRow, b: ItemRow, dist: number, fp: FingerprintCache): Promise<PairResult | null> {
  const da = a.duration_ms ?? 0;
  const db = b.duration_ms ?? 0;
  if (!da || !db) return null;
  const delta = db - da; // > 0: b is longer
  const shorter = Math.min(da, db);
  if (shorter / Math.max(da, db) < MIN_LENGTH_RATIO) return null; // clip/compilation, not a copy
  // Hypotheses: extra footage at the end (shift 0) or at the start (shift Δ).
  const shifts = delta === 0 ? [0] : [0, delta];
  let provenDifferent = true;
  for (const s of shifts) {
    const r = await framesMatch(a, b, s, shorter, fp);
    if (r.compared < 2) provenDifferent = false;
    if (r.hits >= 2) {
      const small = Math.abs(delta) <= LENGTH_SLOP_MS;
      return {
        match: 'same',
        reason: delta === 0 ? 'identical frames' : small ? 'same length' : s === 0 ? 'extra footage at end' : 'extra footage at start',
        offsetMs: s,
      };
    }
  }
  // Frames decoded and didn't match: different videos that share a thumbnail
  // (studio intro card, black frame). Only an unverifiable pair goes to review.
  if (!provenDifferent && dist < 0.15) {
    // Frames decode on one side but not the other mid-way: typically an
    // interrupted download whose header still claims the full length.
    const [x, y] = await Promise.all([fp.frame(a, shorter * 0.5), fp.frame(b, shorter * 0.5)]);
    const oneSided = (x === null) !== (y === null);
    return { match: 'likely', reason: oneSided ? 'one copy looks incomplete' : 'similar', offsetMs: oneSided ? 0 : null };
  }
  return null;
}

export async function verifyPair(a: ItemRow, b: ItemRow, dist: number, fp: FingerprintCache): Promise<PairResult | null> {
  if (a.kind !== b.kind) return null;
  if (a.kind === 'photo') return verifyPhotos(a, b, dist, fp);
  if (a.kind === 'video') return verifyVideos(a, b, dist, fp);
  return null;
}

// ── item-level check ─────────────────────────────────────────────────────

export function loadItem(sqlite: DatabaseSync, id: number): ItemRow | null {
  return (sqlite.prepare(`SELECT ${ITEM_COLS} FROM media_items WHERE id = ? AND deleted_at IS NULL`)
    .get(id) as ItemRow | undefined) ?? null;
}

/**
 * Check one item against its nearest neighbours and record any duplicates.
 * Pairs already decided (any status) are left alone, so a dismissed pair never
 * comes back. Returns how many new pairs were recorded.
 */
export async function checkItem(sqlite: DatabaseSync, id: number, fp: FingerprintCache, k = 6): Promise<number> {
  const self = loadItem(sqlite, id);
  const emb = sqlite.prepare('SELECT embedding FROM media_embeddings WHERE rowid = ?')
    .get(BigInt(id)) as { embedding: Uint8Array } | undefined;
  let found = 0;
  if (self && emb) {
    const neighbours = sqlite.prepare(`
      SELECT rowid AS id, distance FROM media_embeddings
      WHERE embedding MATCH ? AND k = ? ORDER BY distance
    `).all(emb.embedding, k + 1) as Array<{ id: number; distance: number }>;
    const known = sqlite.prepare('SELECT 1 FROM media_duplicates WHERE a_id = ? AND b_id = ?');
    const insert = sqlite.prepare(`
      INSERT OR IGNORE INTO media_duplicates (a_id, b_id, match, reason, distance, offset_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const n of neighbours) {
      if (n.id === id || n.distance >= CANDIDATE_DIST) continue;
      const [lo, hi] = id < n.id ? [id, n.id] : [n.id, id];
      if (known.get(lo, hi)) continue;
      const other = loadItem(sqlite, n.id);
      if (!other) continue;
      const [a, b] = lo === id ? [self, other] : [other, self];
      const r = await verifyPair(a, b, n.distance, fp);
      if (!r) continue;
      insert.run(lo, hi, r.match, r.reason, n.distance, r.offsetMs, Date.now());
      found++;
    }
  }
  sqlite.prepare(`
    INSERT INTO media_dedupe_checked (media_item_id, checked_at) VALUES (?, ?)
    ON CONFLICT (media_item_id) DO UPDATE SET checked_at = excluded.checked_at
  `).run(id, Date.now());
  return found;
}

/**
 * POST /api/admin/screensaver/upload — admin uploads a custom screensaver clip.
 *
 * Saves the raw upload under DATA_ROOT/screensavers/<id>/source<ext>, registers
 * the clip as `processing`, and queues an out-of-band ffmpeg normalization to
 * web-safe MP4 (see server/screensavers.ts). The response returns as soon as the
 * bytes are on disk — transcoding continues in the background and the admin UI
 * polls for the `ready`/`failed` flip.
 *
 * tRPC can't carry file bodies, so this is a plain route handler gated by
 * `requireAdmin`, mirroring /api/admin/upload.
 */

import { NextRequest } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { requireAdmin } from '@/server/admin/require-admin';
import { kindForExt } from '@/indexer/media-extensions';
import { ensureFfmpegAvailable } from '@/indexer/ffmpeg';
import { createScreensaver, removeScreensaver, screensaverDir, enqueueTranscode } from '@/server/screensavers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Screensaver SOURCES should be short loops, but 4K stock footage is easily a
// couple of GB. Generous cap that still rejects a whole movie; the encoded
// output is duration-clamped separately (see MAX_DURATION_SEC in
// server/screensavers.ts), so a big source only costs upload + temp disk.
const MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

// The file arrives as the raw request body (not multipart) with its name in the
// query string — so we stream it straight to disk instead of buffering the
// whole thing into memory via `req.formData()` (which would spike GBs of RAM on
// a large source). The byte cap is enforced as it streams, so there's no need to
// know the size up front.
const TOO_LARGE = 'KN_TOO_LARGE';

export async function POST(req: NextRequest): Promise<Response> {
  const guard = requireAdmin(req);
  if (guard.response) return guard.response;

  const filename = req.nextUrl.searchParams.get('filename') ?? '';
  const name = (req.nextUrl.searchParams.get('name') ?? '').trim();

  const ext = path.extname(filename).toLowerCase();
  if (kindForExt(ext) !== 'video') {
    return Response.json(
      { error: `Unsupported file type "${ext || filename}". Upload a video (mp4, mov, m4v, webm).` },
      { status: 415 },
    );
  }

  // Cheap early reject when the browser declares an oversize body, before we
  // bother creating the clip or streaming a doomed upload.
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    return Response.json(
      { error: `File too large (${(declared / 1e9).toFixed(2)} GB). Max ${(MAX_BYTES / 1e9).toFixed(0)} GB.` },
      { status: 413 },
    );
  }
  if (!req.body) {
    return Response.json({ error: 'Missing file body' }, { status: 400 });
  }

  // ffmpeg is the same system binary the indexer relies on. Fail fast with a
  // clear message if a misconfigured host doesn't have it, rather than accepting
  // the upload and marking it failed a moment later.
  if (!(await ensureFfmpegAvailable())) {
    return Response.json(
      { error: 'ffmpeg is not available on the server, so uploads can’t be processed. Install it (e.g. `brew install ffmpeg`).' },
      { status: 503 },
    );
  }

  const clip = createScreensaver(name || filename.replace(/\.[^.]+$/, '') || 'screensaver');
  const sourcePath = path.join(screensaverDir(clip.id), `source${ext}`);

  // Enforce the cap mid-stream (guards against an absent or lying
  // Content-Length): abort the pipeline the moment we cross MAX_BYTES.
  let received = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.length;
      if (received > MAX_BYTES) { cb(new Error(TOO_LARGE)); return; }
      cb(null, chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(req.body as unknown as NodeWebReadableStream),
      limiter,
      fs.createWriteStream(sourcePath),
    );
  } catch (err) {
    removeScreensaver(clip.id); // roll back the registry entry + partial file + dir
    if (err instanceof Error && err.message === TOO_LARGE) {
      return Response.json(
        { error: `File too large (over ${(MAX_BYTES / 1e9).toFixed(0)} GB). Upload was stopped.` },
        { status: 413 },
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    return Response.json({ error: `Failed to save file: ${msg}` }, { status: 500 });
  }

  enqueueTranscode(clip.id, sourcePath);
  return Response.json({ ok: true, id: clip.id, name: clip.name, status: clip.status });
}

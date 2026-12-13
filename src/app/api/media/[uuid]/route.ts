import { NextRequest } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { getRawSqlite } from '@/db/client';
import { parseLibraryCookie } from '@/server/libraries';
import { parseRootPath, resolveMediaPath } from '@/server/storage';

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.bmp': 'image/bmp', '.tiff': 'image/tiff', '.tif': 'image/tiff', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
};

const OPEN_RANGE_MAX = 2 * 1024 * 1024;

export async function GET(req: NextRequest, ctx: { params: Promise<{ uuid: string }> }) {
  const { uuid } = await ctx.params;
  const wsParam = req.nextUrl.searchParams.get('lib') ?? req.nextUrl.searchParams.get('ws');
  const library = wsParam ?? parseLibraryCookie(req.headers.get('cookie'));
  const sqlite = getRawSqlite(library);

  const row = sqlite.prepare(
    `SELECT m.path AS rel_path, m.mime_type, sl.config AS storage_config
     FROM media_items m
     JOIN storage_locations sl ON sl.id = m.storage_location_id
     WHERE m.uuid = ?`,
  ).get(uuid) as { rel_path: string; mime_type: string | null; storage_config: string } | undefined;

  if (!row) return new Response('Not found', { status: 404 });

  const absPath = resolveMediaPath(parseRootPath(row.storage_config), row.rel_path);
  if (!fs.existsSync(absPath)) return new Response('Not found', { status: 404 });

  const ext = path.extname(absPath).toLowerCase();
  const contentType = row.mime_type ?? MIME[ext] ?? 'application/octet-stream';
  const stat = await fs.promises.stat(absPath);
  const total = stat.size;

  const range = req.headers.get('range');
  if (range) {
    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      const start = parseInt(match[1], 10);
      if (start >= total) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } });
      }
      // Open-ended ranges ("bytes=X-", what <video> sends) get at most
      // OPEN_RANGE_MAX bytes; the player simply asks for the next piece. A
      // browser shares ONE HTTP/2 connection (15 MB receive window in Chrome)
      // across every tab of the origin, and each open video otherwise parks up
      // to 6 MB of unread data in it — two or three open videos starve the one
      // being scrubbed, so each seek waits seconds for window. Explicit
      // "bytes=X-Y" ranges are served as asked.
      const end = match[2]
        ? Math.min(parseInt(match[2], 10), total - 1)
        : Math.min(start + OPEN_RANGE_MAX - 1, total - 1);
      const chunkSize = end - start + 1;
      return new Response(fileStream(absPath, { start, end }, req.signal), {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${total}`,
          'accept-ranges': 'bytes',
          'content-length': String(chunkSize),
          'content-type': contentType,
        },
      });
    }
  }

  return new Response(fileStream(absPath, {}, req.signal), {
    headers: {
      'content-type': contentType,
      'content-length': String(total),
      'accept-ranges': 'bytes',
    },
  });
}

/**
 * A file as a real Web stream that stops when the client goes away. Video
 * scrubbing opens and cancels range requests many times a second. The old
 * fs.ReadStream-cast-to-ReadableStream had no backpressure through Next, so
 * each request buffered megabytes into the HTTP/2 stream; Node counts that
 * against the connection's memory budget and never refunds it for a cancelled
 * stream — after a few dozen seeks the server refused every request
 * (ENHANCE_YOUR_CALM) and dropped the connection (ERR_HTTP2_PROTOCOL_ERROR in
 * Chrome). Readable.toWeb restores backpressure; the abort listener closes the
 * file. See also H2_OPTIONS / recycleSessions in server.mjs.
 */
function fileStream(absPath: string, opts: { start?: number; end?: number }, signal: AbortSignal): ReadableStream {
  const node = fs.createReadStream(absPath, opts);
  if (signal.aborted) node.destroy();
  else signal.addEventListener('abort', () => node.destroy(), { once: true });
  return Readable.toWeb(node) as ReadableStream;
}

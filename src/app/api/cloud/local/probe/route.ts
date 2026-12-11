/**
 * GET /api/cloud/local/probe — "can this browser reach me directly?"
 *
 * Fetched cross-origin by a page loaded through the relay, at
 * `https://local.<vanity>/api/cloud/local/probe`. Success proves the browser
 * resolved the local name to our LAN IP AND completed TLS against our cert —
 * i.e. it is on our network. Only answers on a direct (non-relayed) connection,
 * and only to our own vanity origin. Chrome's Local/Private Network Access
 * checks need the CORS + Allow-Private-Network headers (and the preflight).
 */
import { readAgentCreds } from '@/server/cloud/store';
import { cloudConfigured } from '@/server/cloud/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function allowedOrigin(req: Request): string | null {
  if (req.headers.get('x-kennook-relayed') === '1' || !cloudConfigured()) return null;
  const vanity = readAgentCreds()?.vanity;
  const origin = req.headers.get('origin');
  if (!vanity || !origin) return null;
  try {
    return new URL(origin).hostname === vanity ? origin : null;
  } catch {
    return null;
  }
}

function cors(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET',
    'access-control-allow-private-network': 'true',
    'access-control-max-age': '600',
    'cache-control': 'no-store',
    vary: 'origin',
  };
}

export function OPTIONS(req: Request): Response {
  const origin = allowedOrigin(req);
  return origin ? new Response(null, { status: 204, headers: cors(origin) }) : new Response(null, { status: 404 });
}

export function GET(req: Request): Response {
  const origin = allowedOrigin(req);
  return origin ? Response.json({ ok: true }, { headers: cors(origin) }) : new Response(null, { status: 404 });
}

/**
 * GET /api/cloud/remote/probe — "is the server reachable through the relay?"
 *
 * The mirror of ../local/probe. Fetched cross-origin by a page (or the
 * service-worker fallback page) on `https://local.<vanity>` that has lost the
 * LAN — e.g. the phone left home Wi-Fi. Success proves the relay path works
 * AND the server is up, so it's worth moving the tab to `https://<vanity>`.
 * Answers only on a relayed connection and only to our own `local.` origin;
 * anything else — including the relay's own error page while the server is
 * restarting — fails the CORS check, so the page stays put. Reveals nothing.
 */
import { readAgentCreds } from '@/server/cloud/store';
import { cloudConfigured } from '@/server/cloud/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function allowedOrigin(req: Request): string | null {
  if (req.headers.get('x-kennook-relayed') !== '1' || !cloudConfigured()) return null;
  const vanity = readAgentCreds()?.vanity;
  const origin = req.headers.get('origin');
  if (!vanity || !origin) return null;
  try {
    return new URL(origin).hostname === `local.${vanity}` ? origin : null;
  } catch {
    return null;
  }
}

const cors = (origin: string): Record<string, string> => ({
  'access-control-allow-origin': origin,
  'access-control-allow-methods': 'GET',
  'access-control-max-age': '600',
  'cache-control': 'no-store',
  vary: 'origin',
});

export function OPTIONS(req: Request): Response {
  const origin = allowedOrigin(req);
  return origin ? new Response(null, { status: 204, headers: cors(origin) }) : new Response(null, { status: 404 });
}

export function GET(req: Request): Response {
  const origin = allowedOrigin(req);
  return origin ? Response.json({ ok: true }, { headers: cors(origin) }) : new Response(null, { status: 404 });
}

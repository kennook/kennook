/**
 * GET /api/cloud/local — for a browser that reached us through the cloud relay:
 * is there a direct, on-network address it could switch to?
 *
 * Returns `{ url, sameNetwork }`. `url` is `https://local.<vanity>` once the
 * installed cert covers it. `sameNetwork` is a HINT only (the browser's public
 * IP equals ours, i.e. same NAT) — it decides whether the client bothers to
 * probe, never what anyone may access: the switch only happens if the browser
 * can actually reach the LAN address (see ./probe). Open through the relay gate
 * (the login page needs it); reveals nothing beyond public DNS.
 */
import { readAgentCreds, readCertMeta } from '@/server/cloud/store';
import { cloudConfigured } from '@/server/cloud/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  const none = Response.json({ url: null, sameNetwork: false }, { headers: { 'cache-control': 'no-store' } });
  if (req.headers.get('x-kennook-relayed') !== '1' || !cloudConfigured()) return none;
  const creds = readAgentCreds();
  const local = readCertMeta()?.local ?? null;
  if (!creds || !local || local !== creds.localHost) return none;
  const port = Number(process.env.KENNOOK_TLS_PORT ?? 443);
  const clientIp = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim();
  return Response.json(
    {
      url: `https://${local}${port === 443 ? '' : `:${port}`}`,
      sameNetwork: !!clientIp && !!creds.publicIp && clientIp === creds.publicIp,
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}

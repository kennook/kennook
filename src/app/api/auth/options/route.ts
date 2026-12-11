/**
 * GET /api/auth/options — what the login page is allowed to offer. Public
 * (the login page is reached before any session exists). LAN-only info.
 */

import { getConfigValue } from '@/server/app-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  // Reached through the cloud relay (from the internet): anonymous viewing and
  // self sign-up are refused there (src/server/relay-gate.ts), so don't offer them.
  const remote = req.headers.get('x-kennook-relayed') === '1';
  return Response.json({
    anonymousViewing: !remote && getConfigValue('auth.anonymousViewing'),
    selfSignup: !remote && getConfigValue('auth.selfSignup'),
    remote,
  });
}

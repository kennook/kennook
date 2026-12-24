/**
 * Gate for requests that arrive through the cloud relay (remote access via
 * `<vanity>.kennook.net`), i.e. from the open internet rather than the LAN.
 *
 * The LAN posture is deliberately relaxed — "Continue anonymously", password-
 * less accounts, and media/thumbnail URLs that only need the item's id. None
 * of that is acceptable once the instance is reachable from anywhere, so every
 * relayed request passes through here first (server.mjs → globalThis hook):
 *
 *   - only the login page, static assets and the sign-in API are reachable
 *     without a session;
 *   - a session counts only if it's a real, PASSWORD-PROTECTED account — the
 *     anonymous Viewer's cookie is identical for everyone who ever clicked
 *     "Continue anonymously", and a password-less account can be assumed by
 *     anyone on the LAN, so neither may be replayed over the relay;
 *   - anonymous sign-in and self sign-up are refused remotely.
 *
 * The password requirement on sign-in itself is enforced in /api/auth/select,
 * which sees the `x-kennook-relayed` header server.mjs sets (and strips from
 * LAN traffic).
 */
import { DEFAULT_USER_ID, getSession, userHasPassword } from '@/server/auth';

export type RelayGateResult = { allow: true } | { allow: false; status: number; location?: string };

const OPEN_PREFIXES = ['/_next/static/', '/login/', '/screensaver/'];
const OPEN_EXACT = new Set([
  '/favicon.svg', '/favicon.ico', '/kennook.svg', '/icon-192.png', '/icon-512.png',
  '/icon-512-maskable.png', '/apple-touch-icon.png', '/manifest.webmanifest', '/robots.txt',
  '/api/auth/options', '/api/auth/users', '/api/auth/select', '/api/auth/logout', '/api/auth/me',
  '/api/cloud/local', // "is there a direct address?" — the login page asks before sign-in
  '/api/cloud/remote/probe', // "is the relay path up?" — asked by a local. page that lost the LAN
]);
const CLOSED_EXACT = new Set(['/api/auth/anonymous', '/api/auth/signup']);

function isOpen(path: string): boolean {
  if (OPEN_EXACT.has(path) || path === '/login') return true;
  return OPEN_PREFIXES.some((p) => path.startsWith(p));
}

export function relayGate(method: string, url: string, cookieHeader: string | undefined, accept: string | undefined): RelayGateResult {
  const path = (url.split('?')[0] || '/').replace(/\/{2,}/g, '/');
  if (CLOSED_EXACT.has(path)) return { allow: false, status: 403 };
  if (isOpen(path)) return { allow: true };

  let ok = false;
  try {
    const s = getSession(cookieHeader);
    ok = s.authenticated && s.userId !== DEFAULT_USER_ID && userHasPassword(s.userId);
  } catch { ok = false; }
  if (ok) return { allow: true };

  const isPageNav = method === 'GET' && !path.startsWith('/api/') && (accept ?? '').includes('text/html');
  return isPageNav ? { allow: false, status: 302, location: '/login' } : { allow: false, status: 401 };
}

/** Called once at boot (instrumentation) so the plain-JS server.mjs can reach it. */
export function installRelayGate(): void {
  (globalThis as { __kennookRelayGate?: typeof relayGate }).__kennookRelayGate = relayGate;
}

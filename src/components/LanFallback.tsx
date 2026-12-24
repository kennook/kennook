'use client';

/**
 * LAN → relay fallback for a page that's already open on `local.<vanity>`.
 *
 * When the phone leaves home Wi-Fi (or hops to cellular), `local.<vanity>`
 * still resolves to the LAN IP, which is now unreachable. The sync heartbeat
 * flips to `unreachable` and the ConnectionGuard overlay appears, which reads
 * as "KenNook is down". This moves the tab to `https://<vanity>` (the relay)
 * instead, but only when all of the following hold:
 *
 *   1. the heartbeat has been unreachable for a few seconds;
 *   2. the relay path answers /api/cloud/remote/probe. That needs our server
 *      up and the relay working, so during a server restart (where both paths
 *      are down) we stay on the overlay;
 *   3. the LAN still doesn't answer, re-checked right before hopping, so a
 *      server that just came back at home can't send us remote by accident;
 *   4. the net-hop loop guard allows another hop.
 *
 * Network-change signals (`online`, Network Information `change`) nudge the
 * heartbeat to re-check immediately instead of waiting out its backoff.
 */
import { useEffect } from 'react';
import { useConnection, useSync } from '@/lib/sync';
import { hopAllowed, hopUrl, isLocalHost, remoteOriginFor } from '@/lib/net-hop';

const GRACE_MS = 3_000;
const RETRY_MS = 10_000;

async function reachable(
  url: string, init: RequestInit, ms: number, ok: (r: Response) => boolean = (r) => r.ok,
): Promise<boolean> {
  try {
    const res = await fetch(url, { cache: 'no-store', ...init, signal: AbortSignal.timeout(ms) });
    return ok(res);
  } catch {
    return false;
  }
}

export function LanFallback(): null {
  const { status } = useConnection();
  const sync = useSync();

  // Network changed → check now rather than after the heartbeat's backoff.
  useEffect(() => {
    if (!isLocalHost()) return;
    const nudge = () => sync.checkNow();
    const conn = (navigator as Navigator & { connection?: EventTarget }).connection;
    window.addEventListener('online', nudge);
    conn?.addEventListener?.('change', nudge);
    return () => {
      window.removeEventListener('online', nudge);
      conn?.removeEventListener?.('change', nudge);
    };
  }, [sync]);

  useEffect(() => {
    if (status !== 'unreachable' || !isLocalHost()) return;
    let cancelled = false;
    let timer: number | undefined;

    const attempt = async () => {
      if (cancelled || !hopAllowed() || !navigator.onLine) return schedule();
      const remote = remoteOriginFor();
      const relayUp = await reachable(`${remote}/api/cloud/remote/probe`, { mode: 'cors', credentials: 'omit' }, 5_000);
      if (cancelled) return;
      if (!relayUp) return schedule();
      // Last check: is the LAN really gone (vs. the server just coming back)?
      // (Any non-5xx answer means the server is there — same rule as the heartbeat.)
      const lanUp = await reachable('/api/sync/state', {}, 2_500, (r) => r.status < 500);
      if (cancelled) return;
      if (lanUp) { sync.checkNow(); return; }
      location.replace(hopUrl(remote, 'local'));
    };
    const schedule = () => { if (!cancelled) timer = window.setTimeout(() => void attempt(), RETRY_MS); };

    timer = window.setTimeout(() => void attempt(), GRACE_MS);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [status, sync]);

  return null;
}

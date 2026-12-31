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
 *   1. the LAN gives NO answer at all — a network error or timeout. Any HTTP
 *      response (even a 5xx) proves we're still on the home network, so we
 *      never hop on one;
 *   2. that silence is sustained: at least GONE_STREAK consecutive checks
 *      spanning MIN_GONE_MS;
 *   3. the relay path answers /api/cloud/remote/probe. The probe is served by
 *      our app server through the tunnel, so while the server is restarting it
 *      fails too and we just keep waiting;
 *   4. the LAN is STILL silent on FINAL_CHECKS more looks after the relay
 *      answered. This is the restart safeguard: the moment the server is back,
 *      the relay answers, but the phone's first LAN request can fail on the
 *      connection it held to the old process. A real network change stays
 *      silent; a restart starts answering within a second or two;
 *   5. the net-hop loop guard allows another hop.
 *
 * Not in the installed phone app ("KenNook Local", isPinnedApp): hopping would
 * leave the app's origin and reopen it in an in-app browser. There the
 * ConnectionGuard overlay explains that the Local app needs home Wi-Fi.
 *
 * Network-change signals (`online`, Network Information `change`) nudge the
 * heartbeat to re-check immediately instead of waiting out its backoff.
 */
import { useEffect } from 'react';
import { useConnection, useSync } from '@/lib/sync';
import { hopAllowed, hopUrl, isLocalHost, isPinnedApp, remoteOriginFor } from '@/lib/net-hop';

const GRACE_MS = 5_000;
const CHECK_MS = 5_000;
const GONE_STREAK = 3;
const MIN_GONE_MS = 15_000;
const LAN_TIMEOUT_MS = 6_000;
const FINAL_CHECKS = 3;
const FINAL_GAP_MS = 2_000;

/** 'answered' = any HTTP response (status attached); 'gone' = network error / timeout. */
type LanCheck = { kind: 'answered'; status: number } | { kind: 'gone' };
async function checkLan(): Promise<LanCheck> {
  try {
    const res = await fetch('/api/sync/state', { cache: 'no-store', signal: AbortSignal.timeout(LAN_TIMEOUT_MS) });
    return { kind: 'answered', status: res.status };
  } catch {
    return { kind: 'gone' };
  }
}

async function relayUp(remote: string): Promise<boolean> {
  try {
    const res = await fetch(`${remote}/api/cloud/remote/probe`, {
      mode: 'cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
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
    if (status !== 'unreachable' || !isLocalHost() || isPinnedApp()) return;
    let cancelled = false;
    let timer: number | undefined;

    let streak = 0;
    let firstGoneAt = 0;

    const attempt = async () => {
      if (cancelled) return;
      const lan = await checkLan();
      if (cancelled) return;
      if (lan.kind === 'answered') {
        // Still home — the server is just restarting or slow. Never hop.
        streak = 0; firstGoneAt = 0;
        if (lan.status < 500) { sync.checkNow(); return; }
        return schedule();
      }
      streak++;
      if (!firstGoneAt) firstGoneAt = Date.now();
      if (streak < GONE_STREAK || Date.now() - firstGoneAt < MIN_GONE_MS) return schedule();
      if (!hopAllowed() || !navigator.onLine) return schedule();
      const remote = remoteOriginFor();
      if (!(await relayUp(remote)) || cancelled) return schedule();
      // The server is up (relay answered). Re-check the LAN a few times —
      // after a restart it answers again almost immediately.
      for (let i = 0; i < FINAL_CHECKS; i++) {
        await new Promise((r) => window.setTimeout(r, FINAL_GAP_MS));
        if (cancelled) return;
        const again = await checkLan();
        if (cancelled) return;
        if (again.kind === 'answered') {
          streak = 0; firstGoneAt = 0;
          if (again.status < 500) { sync.checkNow(); return; }
          return schedule();
        }
      }
      location.replace(hopUrl(remote, 'local'));
    };
    const schedule = () => { if (!cancelled) timer = window.setTimeout(() => void attempt(), CHECK_MS); };

    timer = window.setTimeout(() => void attempt(), GRACE_MS);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [status, sync]);

  return null;
}

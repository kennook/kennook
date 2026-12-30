'use client';

import { useEffect } from 'react';
import { trpc } from '@/lib/trpc-client';

/**
 * Keeps library drives spun up while someone is actually using KenNook, so
 * clicking a video doesn't wait on a cold hard drive. Pings the server on open
 * and then at most every PING_GAP_MS while there's recent input on a visible
 * page. Idle or hidden tabs send nothing, so the drives still sleep normally.
 * The server throttles per drive (see server/disk-wake.ts).
 */
const PING_GAP_MS = 2 * 60_000;

export function DiskWake() {
  const wake = trpc.system.wakeDisks.useMutation();
  const mutate = wake.mutate;

  useEffect(() => {
    let last = 0;
    const ping = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - last < PING_GAP_MS) return;
      last = now;
      mutate();
    };
    ping();
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;
    for (const e of events) window.addEventListener(e, ping, { passive: true, capture: true });
    document.addEventListener('visibilitychange', ping);
    return () => {
      for (const e of events) window.removeEventListener(e, ping, { capture: true });
      document.removeEventListener('visibilitychange', ping);
    };
  }, [mutate]);

  return null;
}

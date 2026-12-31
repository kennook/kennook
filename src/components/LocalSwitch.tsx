'use client';

/**
 * Automatic local ⇄ remote routing, the relay → LAN half (plus bookkeeping for
 * both directions).
 *
 * On the relay (`https://<vanity>`): when the browser is actually on the
 * instance's own network, move it to `https://local.<vanity>` — LAN speed, no
 * relay egress, and the instance treats it as local. Asks /api/cloud/local for
 * the direct address (only offered when the browser's public IP matches the
 * instance's, so remote browsers never probe and never see Chrome's
 * local-network permission prompt), then probes it. Only a successful
 * cross-origin fetch to the LAN name (DNS → private IP, TLS with our cert)
 * triggers the switch, so a wrong hint just means staying put. Checked once on
 * load, then again when the tab comes back to the foreground or the network
 * changes (throttled), so a phone that walks back in the door returns to LAN.
 *
 * The LAN → relay half lives in LanFallback (in-page) and public/sw.js (fresh
 * loads that can't reach the LAN at all); this component registers that
 * service worker on local. hosts. Every automatic hop goes through the
 * net-hop loop guard.
 *
 * Also shows the "connected remotely" pill on the relay origin for a device
 * that has used the LAN address before.
 *
 * Escape hatch for testing the relay from home: add `?via=relay` (sticks for the tab).
 *
 * Installed home-screen app (standalone display mode): no automatic hop. The
 * installed app is bound to the origin it was installed from, so navigating to
 * `local.<vanity>` leaves its scope and iOS/Android re-open the page in an
 * in-app browser with a URL bar and toolbar, which defeats installing it. It
 * stays on the relay, which works from anywhere.
 */
import { useEffect, useState } from 'react';
import {
  EVER_LOCAL_KEY, FELL_BACK_AT_KEY, hopAllowed, hopUrl, isLocalHost, msSinceHop, recordArrival,
} from '@/lib/net-hop';
import { RemotePill } from './RemotePill';

const STAY_KEY = 'kn.stayOnRelay';
const TRIED_KEY = 'kn.localTried';
/** Minimum gap between re-checks triggered by focus / network changes. */
const RECHECK_MIN_MS = 60_000;
/** After falling back from local, don't try to return for this long. */
const FALLBACK_COOLDOWN_MS = 2 * 60_000;

async function probeTimeoutMs(): Promise<number | null> {
  // Chrome gates public→LAN fetches behind a one-time permission prompt; give
  // the user time to answer it, and don't probe at all once it's been denied.
  try {
    const st = await navigator.permissions.query({ name: 'local-network-access' as PermissionName });
    if (st.state === 'denied') return null;
    if (st.state === 'prompt') return 60_000;
  } catch { /* not Chrome / no such permission — no prompt involved */ }
  return 2_500;
}

/** Try the LAN address; navigate there only if it actually answers. */
async function tryLocal(): Promise<void> {
  if (!hopAllowed()) return;
  const since = msSinceHop();
  if (since != null && since < FALLBACK_COOLDOWN_MS && sessionStorage.getItem('kn.arrivedFrom') === 'local') return;
  const hint = await fetch('/api/cloud/local', { cache: 'no-store' });
  if (!hint.ok) return;
  const { url, sameNetwork } = (await hint.json()) as { url: string | null; sameNetwork: boolean };
  if (!url || !sameNetwork) return;
  const timeout = await probeTimeoutMs();
  if (timeout == null) return;
  const probe = await fetch(`${url}/api/cloud/local/probe`, {
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(timeout),
    // Chrome (Local Network Access): declare the private target up front.
    targetAddressSpace: 'local',
  } as RequestInit);
  if (!probe.ok) return;
  try { localStorage.setItem(EVER_LOCAL_KEY, '1'); } catch { /* best effort */ }
  location.replace(hopUrl(url, 'remote'));
}

function isInstalledApp(): boolean {
  return window.matchMedia?.('(display-mode: standalone)').matches
    || window.matchMedia?.('(display-mode: fullscreen)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function isRelayHost(host: string): boolean {
  return !isLocalHost(host) && host !== 'localhost' && !/^[\d.]+$/.test(host) && !host.startsWith('[');
}

export function LocalSwitch() {
  const [onRelay, setOnRelay] = useState(false);

  useEffect(() => {
    const host = location.hostname;
    const from = recordArrival();
    try { if (from) sessionStorage.setItem('kn.arrivedFrom', from); } catch { /* ignore */ }

    // ── LAN origin: install the offline fallback worker ─────────────────────
    if (isLocalHost(host)) {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
      }
      return;
    }
    if (!isRelayHost(host)) return;

    // ── Relay origin ────────────────────────────────────────────────────────
    setOnRelay(true);
    if (from === 'local') {
      // Fell back here because the LAN was unreachable — remember for the pill.
      try {
        localStorage.setItem(EVER_LOCAL_KEY, '1');
        localStorage.setItem(FELL_BACK_AT_KEY, String(Date.now()));
      } catch { /* best effort */ }
    }

    if (isInstalledApp()) return;

    try {
      if (new URLSearchParams(location.search).get('via') === 'relay') sessionStorage.setItem(STAY_KEY, '1');
      if (sessionStorage.getItem(STAY_KEY)) return;
    } catch {
      return; // storage blocked — don't risk probing on every load
    }

    let lastCheck = 0;
    const check = () => {
      if (Date.now() - lastCheck < RECHECK_MIN_MS) return;
      lastCheck = Date.now();
      void tryLocal().catch(() => { /* unreachable from here — stay on the relay */ });
    };

    // Once per tab on load (the original behaviour)…
    let tried = false;
    try { tried = !!sessionStorage.getItem(TRIED_KEY); sessionStorage.setItem(TRIED_KEY, '1'); } catch { tried = true; }
    if (!tried && from !== 'local') check();
    else lastCheck = Date.now();

    // …then whenever the device may have changed networks.
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    const conn = (navigator as Navigator & { connection?: EventTarget }).connection;
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', check);
    conn?.addEventListener?.('change', check);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', check);
      conn?.removeEventListener?.('change', check);
    };
  }, []);

  return onRelay ? <RemotePill /> : null;
}

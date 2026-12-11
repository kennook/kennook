'use client';

/**
 * When this page came through the cloud relay but the browser is actually on
 * the instance's own network, move it to `https://local.<vanity>` — LAN speed,
 * no relay egress, and the instance treats it as local.
 *
 * Runs once per tab: asks /api/cloud/local for the direct address (only offered
 * when the browser's public IP matches the instance's — so remote browsers never
 * probe, and never see Chrome's local-network permission prompt), then probes it.
 * Only a successful cross-origin fetch to the LAN name (DNS → private IP, TLS
 * with our cert) triggers the switch, so a wrong hint just means staying put.
 *
 * Escape hatch for testing the relay from home: add `?via=relay` (sticks for the tab).
 */
import { useEffect } from 'react';

const STAY_KEY = 'kn.stayOnRelay';
const TRIED_KEY = 'kn.localTried';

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

export function LocalSwitch(): null {
  useEffect(() => {
    const host = location.hostname;
    if (host.startsWith('local.') || host === 'localhost' || /^[\d.]+$/.test(host) || host.startsWith('[')) return;
    try {
      if (new URLSearchParams(location.search).get('via') === 'relay') sessionStorage.setItem(STAY_KEY, '1');
      if (sessionStorage.getItem(STAY_KEY) || sessionStorage.getItem(TRIED_KEY)) return;
      sessionStorage.setItem(TRIED_KEY, '1');
    } catch {
      return; // storage blocked — don't risk probing on every load
    }

    void (async () => {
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
      location.replace(`${url}${location.pathname}${location.search}${location.hash}`);
    })().catch(() => { /* unreachable from here — stay on the relay */ });
  }, []);
  return null;
}

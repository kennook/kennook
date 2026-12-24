/**
 * Loop guard for automatic local ⇄ remote switching.
 *
 * A tab can move between `https://local.<vanity>` (LAN, direct) and
 * `https://<vanity>` (cloud relay) on its own: LocalSwitch hops remote→local
 * when the LAN is reachable, and the fallback (in-page, or the local.
 * service worker's offline page) hops local→remote when it isn't. Each
 * direction already requires the target to answer a real request first, so
 * the two can't both fire at once. This adds a hard cap on top, in case a
 * network flaps or a probe lies.
 *
 *   - Every automatic hop carries `kn_from=<local|remote>&kn_hop=<n>` in the
 *     URL. The two origins don't share storage, so the URL is the only channel.
 *   - On arrival the count is moved into sessionStorage (per tab, per origin)
 *     and the params are stripped from the address bar.
 *   - After MAX_HOPS hops within HOP_WINDOW_MS the tab stops auto-switching and
 *     stays where it is. The count resets once the window passes.
 *
 * Mirrored by the inline script in public/sw.js (which can't import this).
 */

const HOP_KEY = 'kn.hop';
export const MAX_HOPS = 3;
export const HOP_WINDOW_MS = 10 * 60_000;

/** Remote-origin localStorage: this device has been on the LAN address before. */
export const EVER_LOCAL_KEY = 'kn.everLocal';
/** Remote-origin localStorage: when we last fell back here from local. */
export const FELL_BACK_AT_KEY = 'kn.fellBackAt';

interface HopState { n: number; at: number }

function readHop(): HopState | null {
  try {
    const raw = sessionStorage.getItem(HOP_KEY);
    const v = raw ? (JSON.parse(raw) as HopState) : null;
    if (!v || Date.now() - v.at > HOP_WINDOW_MS) return null;
    return v;
  } catch {
    return null;
  }
}

export function isLocalHost(host = location.hostname): boolean {
  return host.startsWith('local.');
}

/** `https://<vanity>` for a page on `local.<vanity>` (relay is always :443). */
export function remoteOriginFor(host = location.hostname): string {
  return `https://${host.replace(/^local\./, '')}`;
}

/**
 * Read (and strip) the hop params on page load. Returns where this tab just
 * came from, or null for an ordinary load.
 */
export function recordArrival(): 'local' | 'remote' | null {
  try {
    const url = new URL(location.href);
    const from = url.searchParams.get('kn_from');
    const n = Number(url.searchParams.get('kn_hop'));
    if (from !== 'local' && from !== 'remote') return null;
    sessionStorage.setItem(HOP_KEY, JSON.stringify({ n: Number.isFinite(n) ? n : 1, at: Date.now() }));
    url.searchParams.delete('kn_from');
    url.searchParams.delete('kn_hop');
    history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    return from;
  } catch {
    return null;
  }
}

/** False once this tab has hopped MAX_HOPS times within the window. */
export function hopAllowed(): boolean {
  return (readHop()?.n ?? 0) < MAX_HOPS;
}

/** Current page's path on `targetOrigin`, tagged with the next hop count. */
export function hopUrl(targetOrigin: string, from: 'local' | 'remote'): string {
  const url = new URL(location.pathname + location.search + location.hash, targetOrigin);
  url.searchParams.set('kn_from', from);
  url.searchParams.set('kn_hop', String((readHop()?.n ?? 0) + 1));
  return url.toString();
}

/** How long ago (ms) this tab last arrived via an automatic hop, or null. */
export function msSinceHop(): number | null {
  const h = readHop();
  return h ? Date.now() - h.at : null;
}

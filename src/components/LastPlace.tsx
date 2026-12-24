'use client';

/**
 * "Pick up where you left off" for the installed app.
 *
 * The home-screen app always launches at the manifest's start_url (`/`, which
 * carries no state). iOS also cold-starts it after a while in the background,
 * so filters and searches were lost on every launch. This remembers the last
 * home-page URL state and restores it on a fresh launch.
 *
 *   - Installed app only (display-mode standalone / iOS navigator.standalone).
 *     A browser tab opening `/` still means "home".
 *   - Saved per user: a different profile, e.g. after the local ⇄ remote hop
 *     lands on another session, never gets someone else's place. Storage is
 *     per origin too, so local. and the relay each keep their own.
 *   - Restores only once per app session, and only when the launch URL is
 *     "empty" (nothing, or just the `lib` the library picker writes on load).
 *     Clearing your filters therefore sticks: the next launch restores the
 *     cleared state.
 *   - Viewport keys (open item, viewer mode, page, seek) aren't kept: you come
 *     back to the list, not into a half-played video.
 */
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCurrentUser } from '@/lib/current-user';

const KEY = 'kn.lastPlace';
const RESTORED_KEY = 'kn.lastPlaceRestored';
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** Not part of "where you were": viewer/viewport state and hop bookkeeping. */
const SKIP = new Set(['item', 'view', 't', 'page', 'kn_from', 'kn_hop', 'via']);

interface Saved { userId: number; qs: string; at: number }

function isInstalledApp(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function placeOf(params: URLSearchParams): string {
  const out = new URLSearchParams();
  for (const [k, v] of params) if (!SKIP.has(k)) out.append(k, v);
  return out.toString();
}

/** Nothing worth keeping beyond the library the picker anchors on load. */
function isEmptyLaunch(params: URLSearchParams): boolean {
  for (const k of params.keys()) if (k !== 'lib' && !SKIP.has(k)) return false;
  return true;
}

export function LastPlace(): null {
  const pathname = usePathname();
  const params = useSearchParams();
  const router = useRouter();
  const { user, loading } = useCurrentUser();
  // Saving waits until the restore decision is made (so the launch's empty URL
  // can't overwrite the place we're about to restore), and while a restore is
  // in flight it waits for that URL to actually land.
  const decided = useRef(false);
  const pending = useRef<string | null>(null);
  const mountedAt = useRef(Date.now());
  const [tick, setTick] = useState(0);

  // Restore (once per app session).
  useEffect(() => {
    if (decided.current || loading || pathname !== '/') return;
    if (!user || !isInstalledApp()) { decided.current = true; return; }
    // Let the library picker anchor `?lib=` first: it writes from a snapshot of
    // the URL, so landing after our restore would wipe it. Give up waiting
    // after 1.5s (e.g. no libraries yet).
    if (!params.has('lib') && Date.now() - mountedAt.current < 1500) {
      const t = window.setTimeout(() => setTick((n) => n + 1), 300);
      return () => window.clearTimeout(t);
    }
    decided.current = true;
    try {
      if (sessionStorage.getItem(RESTORED_KEY)) return;
      sessionStorage.setItem(RESTORED_KEY, '1');
      const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Saved | null;
      if (!saved || saved.userId !== user.id || Date.now() - saved.at > MAX_AGE_MS) return;
      if (!saved.qs || !isEmptyLaunch(new URLSearchParams(params.toString()))) return;
      pending.current = saved.qs;
      router.replace(`/?${saved.qs}`);
      // If it somehow never lands, don't leave saving switched off.
      window.setTimeout(() => { pending.current = null; }, 3000);
    } catch { /* storage blocked: just don't restore */ }
  }, [loading, user, pathname, params, router, tick]);

  // Save whenever the home page's URL state changes.
  useEffect(() => {
    if (!decided.current || pathname !== '/' || !user || !isInstalledApp()) return;
    const qs = placeOf(new URLSearchParams(params.toString()));
    if (pending.current != null) {
      if (qs !== pending.current) return; // restore not landed yet
      pending.current = null;
    }
    try {
      localStorage.setItem(KEY, JSON.stringify({ userId: user.id, qs, at: Date.now() } satisfies Saved));
    } catch { /* best effort */ }
  }, [pathname, params, user]);

  return null;
}

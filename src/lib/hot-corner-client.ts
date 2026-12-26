'use client';

/**
 * Client hooks for hot corners. Both read the SAME cached tRPC query
 * (`hotCorners.get`) so there's one fetch shared across the engine + every
 * viewer/player that consults the fade predicate (react-query dedupes).
 */

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { trpc } from '@/lib/trpc-client';
import { useSyncEvent } from '@/lib/sync';
import {
  cornerAt,
  DEFAULT_HOT_CORNERS,
  TRIGGER_ACTIONS,
  type Corner,
  type HotCornerAction,
  type HotCornerMap,
} from './hot-corner';

// ── Per-device override ───────────────────────────────────────────────────
// The account map syncs to every device, but corners interact with the local
// browser/OS (e.g. Chrome revealing its toolbar at the top edge in fullscreen,
// a dock or taskbar). A device can therefore keep its own map in localStorage;
// when present it wins over the account map on this device only.

const DEVICE_KEY = 'kn.hotCorners.device';
const DEVICE_EVENT = 'kn-hotcorners-device';
const CORNERS: Corner[] = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'];

let cachedRaw: string | null | undefined;
let cachedMap: HotCornerMap | null = null;
function readDeviceMap(): HotCornerMap | null {
  let raw: string | null = null;
  try { raw = localStorage.getItem(DEVICE_KEY); } catch { /* private mode */ }
  if (raw === cachedRaw) return cachedMap;
  cachedRaw = raw;
  cachedMap = null;
  if (raw) {
    try {
      const v = JSON.parse(raw) as Partial<HotCornerMap>;
      const out = { ...DEFAULT_HOT_CORNERS };
      for (const c of CORNERS) {
        const a = v[c];
        if (a === 'off' || a === 'screensaver' || a === 'hideControls') out[c] = a;
      }
      cachedMap = out;
    } catch { /* bad JSON → no override */ }
  }
  return cachedMap;
}

/** Set (or with `null`, clear) this device's hot-corner override. */
export function setDeviceHotCorners(map: HotCornerMap | null): void {
  try {
    if (map) localStorage.setItem(DEVICE_KEY, JSON.stringify(map));
    else localStorage.removeItem(DEVICE_KEY);
  } catch { /* ignore */ }
  window.dispatchEvent(new Event(DEVICE_EVENT));
}

function subscribeDevice(cb: () => void): () => void {
  const onStorage = (e: StorageEvent) => { if (e.key === DEVICE_KEY) cb(); };
  window.addEventListener(DEVICE_EVENT, cb);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(DEVICE_EVENT, cb);
    window.removeEventListener('storage', onStorage);
  };
}

/** This device's override map, or null when it follows the account. */
export function useDeviceHotCorners(): HotCornerMap | null {
  return useSyncExternalStore(subscribeDevice, readDeviceMap, () => null);
}

function useMap(): HotCornerMap {
  const q = trpc.hotCorners.get.useQuery(undefined, { staleTime: 60_000 });
  const device = useDeviceHotCorners();
  return device ?? q.data ?? DEFAULT_HOT_CORNERS;
}

/**
 * Returns a predicate `(clientX, clientY) => boolean` — true when the point sits
 * in a corner mapped to `hideControls`. The fullscreen viewer / video controls
 * call it to decide whether to IGNORE pointer movement for auto-hide (the
 * mouse-jiggler dead-corner, now on whichever corner(s) the user assigned).
 */
export function useHideCornerPredicate(): (x: number, y: number) => boolean {
  const map = useMap();
  return useCallback((x: number, y: number) => {
    const c = cornerAt(x, y);
    return c != null && map[c] === 'hideControls';
  }, [map]);
}

const COOLDOWN_MS = 1200;

/**
 * The global hot-corner engine — mount ONCE at the app root. Watches pointer
 * movement; when the cursor ENTERS a corner mapped to a trigger action
 * (screensaver), it calls `onAction(action)` — once per entry, with a cooldown,
 * and only after the cursor has left the corner before it can fire again. Hold
 * actions (hideControls) are handled by the predicate above, not here.
 */
export function useHotCornerEngine(onAction: (action: HotCornerAction) => void): void {
  const map = useMap();
  // Live updates: a save on another window/device arrives as `config.changed`
  // (same process, SSE) or `data.changed` (other process, via the rev poll).
  // The engine is mounted once, so this one listener refreshes the shared
  // query for every viewer/player that reads it.
  const utils = trpc.useUtils();
  useSyncEvent('config.changed', () => { void utils.hotCorners.get.invalidate(); });
  useSyncEvent('data.changed', () => { void utils.hotCorners.get.invalidate(); });
  const mapRef = useRef(map); mapRef.current = map;
  const onActionRef = useRef(onAction); onActionRef.current = onAction;
  // The corner the cursor currently occupies (so we fire on ENTRY, not while
  // parked), plus the last time we fired (cooldown).
  const inCornerRef = useRef<Corner | null>(null);
  const lastFireRef = useRef(0);

  useEffect(() => {
    let raf = 0;
    const onMove = (e: PointerEvent) => {
      if (raf) return; // throttle to one check per frame
      raf = requestAnimationFrame(() => {
        raf = 0;
        const corner = cornerAt(e.clientX, e.clientY);
        const prev = inCornerRef.current;
        inCornerRef.current = corner;
        if (!corner || corner === prev) return; // no change / left corner
        const action = mapRef.current[corner];
        if (!TRIGGER_ACTIONS.includes(action)) return;
        const now = Date.now();
        if (now - lastFireRef.current < COOLDOWN_MS) return;
        lastFireRef.current = now;
        onActionRef.current(action);
      });
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => { window.removeEventListener('pointermove', onMove); if (raf) cancelAnimationFrame(raf); };
  }, []);
}

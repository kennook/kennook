'use client';

import { useCallback } from 'react';
import { usePreference } from '@/lib/preferences';
import { useSync, useSyncEvent } from '@/lib/sync';

/**
 * Video volume LEVEL, shared by every window and device of the signed-in
 * user (mute stays per-window under the solo-audio rule). Local changes save
 * to the preference at once (sibling tabs follow via localStorage) and are
 * published, debounced, as `audio.volume` so other devices adopt them; the
 * server keeps the last level so a device opened later starts there too.
 */
const PUBLISH_DELAY_MS = 300;
let publishTimer: ReturnType<typeof setTimeout> | null = null;

// While the user is adjusting in ANY tab of this browser, every tab here
// ignores incoming levels. Remote levels lag behind fast changes (debounce,
// SSE, the state poll), and a sibling tab that applied a stale one would write
// it to the shared preference, so the tab being adjusted snaps back.
// The stamp lives in localStorage so all tabs see it; it's compared against
// this machine's own clock only, so device clock skew doesn't matter.
const LOCAL_WINS_MS = 3000;
const LOCAL_AT_KEY = 'kennook.volume.localAt';

function markLocalChange() {
  try { localStorage.setItem(LOCAL_AT_KEY, String(Date.now())); } catch { /* private mode */ }
}
function adjustingHere(): boolean {
  try {
    const at = Number(localStorage.getItem(LOCAL_AT_KEY));
    return Number.isFinite(at) && Date.now() - at < LOCAL_WINS_MS;
  } catch {
    return false;
  }
}

export function useVideoVolume() {
  const [volume, setPref] = usePreference('videoVolume');
  const sync = useSync();
  const setVolume = useCallback((v: number) => {
    const next = Math.round(Math.max(0, Math.min(1, v)) * 100) / 100;
    markLocalChange();
    setPref(next);
    if (publishTimer) clearTimeout(publishTimer);
    publishTimer = setTimeout(() => {
      publishTimer = null;
      sync.publish({ type: 'audio.volume', volume: next });
    }, PUBLISH_DELAY_MS);
  }, [setPref, sync]);
  return [volume, setVolume] as const;
}

/** Mounted once: applies volume changes made on other devices. */
export function VolumeSync() {
  const [volume, setPref] = usePreference('videoVolume');
  useSyncEvent('audio.volume', (e) => {
    if (adjustingHere()) return;
    if (e.volume !== volume) setPref(e.volume);
  });
  return null;
}

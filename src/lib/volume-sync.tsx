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
const PUBLISH_DELAY_MS = 250;
let publishTimer: ReturnType<typeof setTimeout> | null = null;
// While the user is adjusting here, ignore remote levels: a poll can still
// return the previous marker before ours is published, which would snap the
// slider back mid-drag.
const LOCAL_WINS_MS = 2000;
let lastLocalAt = 0;

export function useVideoVolume() {
  const [volume, setPref] = usePreference('videoVolume');
  const sync = useSync();
  const setVolume = useCallback((v: number) => {
    const next = Math.round(Math.max(0, Math.min(1, v)) * 100) / 100;
    setPref(next);
    lastLocalAt = Date.now();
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
    if (Date.now() - lastLocalAt < LOCAL_WINS_MS) return;
    if (e.volume !== volume) setPref(e.volume);
  });
  return null;
}

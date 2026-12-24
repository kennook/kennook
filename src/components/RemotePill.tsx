'use client';

/**
 * Subtle "you're connected remotely" reminder, shown on the relay origin to a
 * device that has used the home (local.) address before. It's there so a phone
 * that left home Wi-Fi doesn't silently stream through the relay, and so the
 * user knows why things may be a little slower.
 *
 * Dismissible: the dismissal sticks until the next time the device falls back
 * from local to remote (a fresh change of network brings it back).
 */
import { useEffect, useState } from 'react';
import { EVER_LOCAL_KEY, FELL_BACK_AT_KEY } from '@/lib/net-hop';
import { useIsMobile } from '@/lib/use-media-query';

const DISMISSED_AT_KEY = 'kn.remotePillDismissedAt';

export function RemotePill() {
  const [show, setShow] = useState(false);
  const isMobile = useIsMobile();

  useEffect(() => {
    try {
      if (localStorage.getItem(EVER_LOCAL_KEY) !== '1') return;
      const dismissedAt = Number(localStorage.getItem(DISMISSED_AT_KEY) ?? 0);
      const fellBackAt = Number(localStorage.getItem(FELL_BACK_AT_KEY) ?? 0);
      setShow(!dismissedAt || fellBackAt > dismissedAt);
    } catch { /* storage blocked — no pill */ }
  }, []);

  if (!show) return null;

  const dismiss = () => {
    try { localStorage.setItem(DISMISSED_AT_KEY, String(Date.now())); } catch { /* ignore */ }
    setShow(false);
  };

  return (
    <div
      role="status"
      // z-40: under the viewer (z-50) and screensaver so it never sits on media.
      // On mobile it floats centred just above the bottom tab bar.
      className={`fixed z-40 ${isMobile
                   ? 'left-1/2 -translate-x-1/2 bottom-[calc(env(safe-area-inset-bottom)+4.25rem)]'
                   : 'left-3 bottom-3'}
                 flex items-center gap-1.5 rounded-full bg-zinc-900/85 backdrop-blur
                 ring-1 ring-zinc-700/70 pl-2.5 pr-1 py-1 text-[11px] text-zinc-300 shadow-lg`}
      title="This device isn't on your home network, so KenNook is streaming through the cloud relay. It switches back automatically when you're home."
    >
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
           strokeWidth="1.5" strokeLinecap="round" aria-hidden className="text-sky-400">
        <circle cx="8" cy="8" r="6" />
        <path d="M2 8h12M8 2c1.8 1.7 2.7 3.7 2.7 6S9.8 12.3 8 14M8 2C6.2 3.7 5.3 5.7 5.3 8S6.2 12.3 8 14" />
      </svg>
      <span>Connected remotely</span>
      <button
        onClick={dismiss}
        aria-label="Dismiss"
        className="ml-0.5 w-5 h-5 rounded-full flex items-center justify-center
                   text-zinc-500 hover:text-zinc-200 hover:bg-white/10 transition"
      >
        <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M3 3l10 10M13 3L3 13" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}

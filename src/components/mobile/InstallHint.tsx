'use client';

import { useEffect, useState } from 'react';

const DISMISS_KEY = 'kn.installHintDismissed';

/**
 * One-time "Add KenNook to your Home Screen" tip for iPhone/iPad. iOS never
 * prompts to install a web app (no beforeinstallprompt), so without this the
 * full-screen home-screen app is undiscoverable. Hidden once installed
 * (navigator.standalone) and forever after the user dismisses it.
 */
export function InstallHint() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const nav = navigator as Navigator & { standalone?: boolean };
    const ios = /iPhone|iPad|iPod/.test(nav.userAgent)
      // iPadOS reports itself as a Mac; touch support gives it away.
      || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
    const installed = nav.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
    let dismissed = false;
    try { dismissed = localStorage.getItem(DISMISS_KEY) === '1'; } catch { /* private mode */ }
    setShow(ios && !installed && !dismissed);
  }, []);

  if (!show) return null;

  const dismiss = () => {
    try { localStorage.setItem(DISMISS_KEY, '1'); } catch { /* ignore */ }
    setShow(false);
  };

  return (
    <div className="mx-1 mt-1 flex items-start gap-3 rounded-lg bg-zinc-900 ring-1 ring-zinc-800 px-3 py-2.5">
      <div className="flex-1 text-[13px] leading-snug text-zinc-300">
        <span className="font-medium text-zinc-100">Install KenNook</span> — tap{' '}
        <ShareIcon /> <span className="text-zinc-100">Share</span>, then{' '}
        <span className="text-zinc-100">Add to Home Screen</span> for a full-screen app.
      </div>
      <button
        onClick={dismiss}
        aria-label="Dismiss"
        className="-mr-1 -mt-0.5 w-8 h-8 shrink-0 flex items-center justify-center rounded-full text-zinc-500 active:bg-zinc-800"
      >
        ×
      </button>
    </div>
  );
}

/** iOS share glyph (box with an up arrow). */
function ShareIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
         strokeLinecap="round" strokeLinejoin="round" className="inline -mt-0.5 text-sky-400" aria-hidden>
      <path d="M8 10V2M5 4.5 8 1.5l3 3" />
      <path d="M5.5 6.5H4a1 1 0 0 0-1 1V13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V7.5a1 1 0 0 0-1-1h-1.5" />
    </svg>
  );
}

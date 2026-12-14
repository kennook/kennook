'use client';

import { useEffect, useState } from 'react';

/**
 * Reactive matchMedia hook. Initial state is computed synchronously from
 * `window.matchMedia` on the client; on SSR it returns `false` (the most
 * common branch — desktop-class viewport). Hydration may flicker once on
 * mobile devices as a result; we accept that in exchange for not needing
 * a separate UA-detection round-trip.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    const m = window.matchMedia(query);
    const update = () => setMatches(m.matches);
    update();
    m.addEventListener('change', update);
    return () => m.removeEventListener('change', update);
  }, [query]);

  return matches;
}

/** Convention: anything ≤ 768px CSS px is the mobile tree (Tailwind's `md`
 *  breakpoint) — PLUS a phone held sideways. A landscape iPhone is 844–932px
 *  wide, so width alone flipped it to the desktop tree on rotation, unmounting
 *  the mobile app mid-video. A touch-only device with a short viewport (phones
 *  in landscape top out around 440px tall; tablets are 744+) stays mobile. */
export const MOBILE_QUERY =
  '(max-width: 768px), (hover: none) and (pointer: coarse) and (max-height: 500px)';

export function useIsMobile(): boolean {
  return useMediaQuery(MOBILE_QUERY);
}

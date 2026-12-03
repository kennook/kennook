'use client';

import { useEffect, useState } from 'react';
import { subscribeHud, type HudFlash, type HudIcon } from '@/lib/action-hud';

/**
 * Renders the transient action glyph centered over the media. Mount once inside
 * the viewer; it listens to the global HUD emitter. Pointer-events-none so it
 * never intercepts clicks. The `key={flash.id}` restarts the CSS pop animation
 * on every flash, and it clears itself when the animation ends.
 */
export function ActionHud() {
  const [flash, setFlash] = useState<HudFlash | null>(null);
  useEffect(() => subscribeHud(setFlash), []);

  if (!flash) return null;

  // Likes render as N red hearts (one per like, 1–5), no background — the count
  // comes through the label. Everything else is the ghosted glyph in a dark disc.
  const isLike = flash.icon === 'like';
  const likeCount = isLike ? Math.max(0, Math.min(5, parseInt(flash.label ?? '0', 10) || 0)) : 0;

  return (
    <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center">
      <div
        key={flash.id}
        className="kn-hud flex flex-col items-center gap-3"
        onAnimationEnd={() => setFlash((f) => (f?.id === flash.id ? null : f))}
      >
        {isLike ? (
          <div className="flex items-center gap-2 xl:gap-4 text-red-500 drop-shadow-lg">
            {likeCount === 0
              ? <Heart filled={false} />
              : Array.from({ length: likeCount }, (_, i) => <Heart key={i} filled />)}
          </div>
        ) : (
          <>
            <div className="rounded-full bg-black/45 backdrop-blur-sm p-7 text-white/85">
              <HudGlyph icon={flash.icon} />
            </div>
            {flash.label && (
              <div className="text-white/90 text-2xl font-semibold tabular-nums drop-shadow">
                {flash.label}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Heart({ filled }: { filled: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className="w-14 h-14 xl:w-36 xl:h-36"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor" strokeWidth={filled ? 0 : 1.8}
      strokeLinecap="round" strokeLinejoin="round"
    >
      {/* Clean, symmetric heart (Material "favorite") — scales without kinking. */}
      <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
    </svg>
  );
}

function HudGlyph({ icon }: { icon: HudIcon }) {
  const common = {
    width: 72,
    height: 72,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  switch (icon) {
    case 'play':
      return <svg {...common} fill="currentColor" stroke="none"><path d="M8 5v14l11-7z" /></svg>;
    case 'pause':
      return <svg {...common} fill="currentColor" stroke="none"><path d="M7 5h3v14H7zM14 5h3v14h-3z" /></svg>;
    case 'mute':
      return (
        <svg {...common}>
          <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" />
          <path d="M17 9l5 6M22 9l-5 6" />
        </svg>
      );
    case 'unmute':
      return (
        <svg {...common}>
          <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" stroke="none" />
          <path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" />
        </svg>
      );
    case 'like':
      return <svg {...common} fill="currentColor" stroke="none"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" /></svg>;
    case 'dislike':
      // Thumbs-down (Material "thumb_down"), filled.
      return <svg {...common} fill="currentColor" stroke="none"><path d="M15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L9.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2zm4 0v12h4V3h-4z" /></svg>;
    case 'next':
      return <svg {...common} fill="currentColor" stroke="none"><path d="M5 5l9 7-9 7zM16 5h3v14h-3z" /></svg>;
    case 'prev':
      return <svg {...common} fill="currentColor" stroke="none"><path d="M19 5l-9 7 9 7zM5 5h3v14H5z" /></svg>;
  }
}

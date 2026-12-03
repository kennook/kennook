'use client';

import { useEffect, useRef, useState } from 'react';
import { effectiveSensitive } from '@/lib/sensitive-thresholds';
import { likeFillColor } from '@/lib/like-colors';
import { SparkleBurst } from './SparkleBurst';
import { SpriteHoverPreview } from './SpriteHoverPreview';
import type { TextMatch } from './MediaGrid';

// Hover this long over a video tile before its sprite preview kicks in — so
// scrolling/skimming past tiles doesn't fire fetches or flicker previews.
const PREVIEW_DWELL_MS = 350;

// Suppress repeat sparkle bursts within this window — leading-edge so the
// first click in a rate-up gesture fires the visual, the rest don't stack.
const SPARKLE_COOLDOWN_MS = 500;

export const MAX_LIKES = 5;

interface MediaCardProps {
  id: number;
  uuid: string;
  librarySlug: string;
  thumbnailUrl: string;
  kind: 'photo' | 'video';
  filename: string;
  durationMs: number | null;
  score?: number;
  selected?: boolean;
  /** The last item opened in the viewer — ringed so you can find where you
   *  left off. Distinct from `selected` (multi-select). */
  highlighted?: boolean;
  selectionMode?: boolean;
  likeCount: number;
  /** Community rating: average across all raters (0-5), null when none. */
  communityLikeAvg?: number | null;
  /** How many users have rated it. */
  communityLikeCount?: number;
  /** Natural pixel dimensions — drive the masonry tile's aspect ratio. */
  width?: number | null;
  height?: number | null;
  /** Client-applied rotation override in degrees (0/90/180/270). */
  rotation?: number;
  /** Face-aware focal point (0..1). When set (and unrotated) the cover-crop is
   *  anchored here via object-position so faces aren't cropped out. */
  focusX?: number | null;
  focusY?: number | null;
  nsfwScore?: number;
  violenceScore?: number;
  /** Manual sensitivity override: null = auto, 1 = forced sensitive, 0 = safe. */
  sensitiveOverride?: number | null;
  /** Search hit text occurrences. When present and the first match has a
   *  timestamp, the tile swaps to the frame-at-timestamp thumbnail and
   *  surfaces a "0:45" badge. */
  matches?: TextMatch[];
  /** Receives the first timestamped match when the tile was opened from a
   *  search hit, so the parent can deep-link the viewer to that time. */
  onOpen: (match?: TextMatch) => void;
  onToggleSelection?: (e: React.MouseEvent) => void;
  onSetLikes?: (count: number) => Promise<void> | void;
}

export function MediaCard({
  uuid,
  librarySlug,
  thumbnailUrl,
  kind,
  filename,
  durationMs,
  score,
  selected,
  highlighted,
  selectionMode,
  likeCount,
  communityLikeAvg = null,
  communityLikeCount = 0,
  width,
  height,
  rotation = 0,
  focusX = null,
  focusY = null,
  nsfwScore = 0,
  violenceScore = 0,
  sensitiveOverride = null,
  matches,
  onOpen,
  onToggleSelection,
  onSetLikes,
}: MediaCardProps) {
  // Find the first timestamped match — that's the one we swap the
  // thumbnail to and badge. Photo OCR matches have tStartMs=null and
  // get badged as "text match" without a timestamp.
  const firstTsMatch = matches?.find((m) => m.tStartMs !== null);
  const tileThumb = firstTsMatch && firstTsMatch.source === 'ocr'
    ? `/api/text-frame/${uuid}?t=${firstTsMatch.tStartMs}&lib=${encodeURIComponent(librarySlug)}`
    : thumbnailUrl;
  // Optimistic local override for the heart so clicks feel instant. Clears
  // when the prop (server truth) catches up to it.
  const [optimisticCount, setOptimisticCount] = useState<number | null>(null);
  useEffect(() => {
    if (optimisticCount !== null && optimisticCount === likeCount) {
      setOptimisticCount(null);
    }
  }, [likeCount, optimisticCount]);
  const displayCount = optimisticCount ?? likeCount;

  // "Overall" score = the community average across ALL raters (includes your own
  // rating). Kept visible whenever the item has any rating, so it doesn't vanish
  // the moment you rate — in a single-user library it simply reflects your own
  // rating alongside the personal heart.
  const showCommunity = communityLikeAvg != null && communityLikeCount > 0;

  // Sparkle burst — re-mounted (via the `key` prop) when the leading-edge
  // cooldown allows it. Starts at 0 so the initial paint doesn't fire an
  // unwanted burst on grid mount.
  const [sparkleKey, setSparkleKey] = useState(0);
  const lastSparkleAtRef = useRef(0);

  // The thumbnail failed to load even after falling back to the main thumbnail —
  // on a local server that means the file/derivative is missing or unreadable,
  // i.e. the source is probably damaged. Surfaces a small warning badge.
  const [thumbBroken, setThumbBroken] = useState(false);

  // Dwell-to-preview: after PREVIEW_DWELL_MS hovering a VIDEO tile, mount the
  // sprite preview (which lazily fetches the sheet). Only one tile is hovered at
  // a time, so this is naturally a single active preview. Cleared on leave and
  // on unmount (masonic recycles tiles while scrolling).
  const canPreview = kind === 'video';
  const [previewing, setPreviewing] = useState(false);
  const dwellRef = useRef<number | null>(null);
  const clearDwell = () => { if (dwellRef.current) { clearTimeout(dwellRef.current); dwellRef.current = null; } };
  const onHoverEnter = () => {
    if (!canPreview || previewing) return;
    clearDwell();
    dwellRef.current = window.setTimeout(() => setPreviewing(true), PREVIEW_DWELL_MS);
  };
  const onHoverLeave = () => { clearDwell(); setPreviewing(false); };
  useEffect(() => () => clearDwell(), []);

  const handleCardClick = (e: React.MouseEvent) => {
    setPreviewing(false); // opening the viewer — drop the tile preview
    clearDwell();
    if (selectionMode && onToggleSelection) onToggleSelection(e);
    else if ((e.metaKey || e.ctrlKey || e.shiftKey) && onToggleSelection) onToggleSelection(e);
    else onOpen(firstTsMatch);
  };

  const handleHeartClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onSetLikes) return;
    // Click increments, wraps at MAX so the same button can reset to 0. A
    // disliked item (-1) clamps up to 0 first, so one click makes it a like.
    const base = Math.max(0, displayCount);
    const next = base >= MAX_LIKES ? 0 : base + 1;
    setOptimisticCount(next);
    const now = Date.now();
    if (now - lastSparkleAtRef.current > SPARKLE_COOLDOWN_MS) {
      lastSparkleAtRef.current = now;
      setSparkleKey((k) => k + 1);
    }
    try {
      await onSetLikes(next);
    } catch {
      setOptimisticCount(null);
    }
  };

  const checkboxVisible =
    selected || selectionMode ? 'opacity-100' : 'opacity-0 group-hover:opacity-100';
  const heartVisible = displayCount > 0 ? 'opacity-100' : 'opacity-0 group-hover:opacity-100';

  // Masonry tile aspect ratio from the item's natural dimensions, clamped so
  // panoramas / very tall shots stay tidy. A 90°/270° rotation swaps the
  // displayed aspect — but since the rotate transform on a non-square tile is
  // fiddly to fill cleanly, we keep those (rare) tiles square; object-cover +
  // rotate already handles a square correctly. Missing dims → square.
  const rotatedQuarter = rotation % 180 !== 0;
  const aspectRatio =
    width && height && !rotatedQuarter
      ? Math.min(2, Math.max(0.5, width / height))
      : 1;

  return (
    <div
      style={{ aspectRatio: String(aspectRatio) }}
      onMouseEnter={onHoverEnter}
      onMouseLeave={onHoverLeave}
      className={`group relative overflow-hidden rounded-lg bg-zinc-900 transition
                  ${selected ? 'ring-2 ring-emerald-400'
                    : highlighted ? 'ring-2 ring-sky-400'
                    : 'hover:ring-2 hover:ring-zinc-500'}`}
    >
      <button
        onClick={handleCardClick}
        className="absolute inset-0 focus:outline-none focus:ring-2 focus:ring-zinc-500 rounded-lg"
      >
        <img
          src={tileThumb}
          alt={filename}
          loading="lazy"
          className={`absolute inset-0 h-full w-full object-cover transition
                      ${thumbBroken ? 'opacity-0' : ''}
                      ${selected ? 'scale-95 brightness-75' : 'group-hover:scale-[1.02]'}`}
          // Anchor the cover-crop on the faces (object-position). This is applied
          // in the pre-transform (source) box, and any rotate() pivots around the
          // tile centre — so biasing the crop toward the faces keeps them in view
          // for rotated tiles too, no coordinate swap needed.
          style={{
            ...(rotation ? { transform: `rotate(${rotation}deg)` } : {}),
            ...(focusX != null && focusY != null
              ? { objectPosition: `${(focusX * 100).toFixed(1)}% ${(focusY * 100).toFixed(1)}%` }
              : {}),
          }}
          // If the frame-at-timestamp 256px JPEG isn't on disk (e.g. legacy
          // occurrences from before enrich-video-text shipped), fall back
          // to the item's main thumbnail. If THAT fails too, the source is
          // likely damaged/missing — flag it.
          onError={(e) => {
            const img = e.currentTarget;
            if (img.src !== thumbnailUrl) img.src = thumbnailUrl;
            else setThumbBroken(true);
          }}
        />
      </button>

      {/* Dwell preview — overlays the thumbnail (pointer-events-none, so clicks
          still hit the button beneath). Renders nothing until its sprite is
          fetched + decoded, and is a no-op for videos without a sprite. */}
      {previewing && !thumbBroken && (
        <SpriteHoverPreview uuid={uuid} librarySlug={librarySlug} />
      )}

      {/* Damaged / unreadable source — the thumbnail couldn't be shown. Faint
          centred glyph so the empty tile doesn't read as "still loading". */}
      {thumbBroken && (
        <div className="absolute inset-0 grid place-items-center pointer-events-none text-zinc-700">
          <BrokenMediaIcon />
        </div>
      )}

      {matches && matches.length > 0 && (
        <TextMatchBadge matches={matches} />
      )}

      {/* "Last viewed" chip — mirrors the external-source chip. Fades on hover
          so it never blocks the selection checkbox that appears there. */}
      {highlighted && (
        <div className="absolute top-2 left-2 z-20 flex items-center gap-1 bg-sky-400 text-zinc-900
                        text-[10px] font-semibold px-1.5 py-0.5 rounded-full shadow
                        pointer-events-none group-hover:opacity-0 transition">
          <svg width="8" height="8" viewBox="0 0 12 12" fill="currentColor"><path d="M3 2 L10 6 L3 10 Z" /></svg>
          Last viewed
        </div>
      )}

      {onToggleSelection && (
        <button
          onClick={(e) => { e.stopPropagation(); onToggleSelection(e); }}
          aria-label={selected ? 'Deselect' : 'Select'}
          aria-pressed={selected}
          className={`absolute top-2 left-2 z-10 w-5 h-5 rounded-full transition
                      flex items-center justify-center shrink-0
                      ${checkboxVisible}
                      ${selected
                        ? 'bg-emerald-400 shadow-lg'
                        : 'bg-black/55 backdrop-blur border border-white/50 hover:bg-black/80'}`}
        >
          {selected && (
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="black" strokeWidth="2">
              <path d="M3 6 L5 8 L9 4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </button>
      )}

      {/* Bottom-left rating cluster. The overall average (hollow heart) stays
          visible whenever the item has any rating — it doesn't disappear when you
          add your own. The personal heart (filled, colored) sits to its right,
          hover-revealed until you rate. */}
      {(onSetLikes || showCommunity) && (
        <div className="absolute bottom-2 left-2 z-10 flex items-center gap-1">
          {showCommunity && communityLikeAvg != null && (
            <div
              title={`Community: ${communityLikeAvg.toFixed(1)} of ${MAX_LIKES} — ${communityLikeCount} rating${communityLikeCount === 1 ? '' : 's'}`}
              className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-black/55 backdrop-blur
                         text-[10px] font-semibold tabular-nums text-zinc-100"
            >
              <HollowHeart />
              {communityLikeAvg.toFixed(1)}
            </div>
          )}
          {onSetLikes && (
            <button
              onClick={handleHeartClick}
              aria-label={`Set likes (currently ${displayCount})`}
              title={
                displayCount === 0 ? 'Like (click to add)'
                : displayCount >= MAX_LIKES ? `${MAX_LIKES} likes — click to reset`
                : `${displayCount} like${displayCount === 1 ? '' : 's'} — click for more`
              }
              className={`transition flex items-center gap-1 px-1.5 py-0.5 rounded-full
                          bg-black/55 backdrop-blur hover:bg-black/80 ${heartVisible}`}
            >
              <span className="relative inline-flex items-center justify-center">
                <Heart count={displayCount} />
                {sparkleKey > 0 && <SparkleBurst key={sparkleKey} />}
              </span>
              {displayCount > 0 && (
                <span
                  className="text-[10px] font-semibold tabular-nums"
                  style={{ color: likeFillColor(displayCount) ?? undefined }}
                >
                  {displayCount}
                </span>
              )}
            </button>
          )}
        </div>
      )}

      {kind === 'video' && (
        <div className="absolute bottom-2 right-2 flex items-center gap-1
                        bg-black/70 text-white text-xs px-1.5 py-0.5 rounded">
          <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
            <path d="M1 1 L9 5 L1 9 Z" />
          </svg>
          {durationMs ? formatDuration(durationMs) : 'video'}
        </div>
      )}

      {/* Top-right badges stack: sensitive warning above the search-score
          chip when both apply. Each is independent so either can show
          alone. */}
      <div className="absolute top-2 right-2 flex flex-col items-end gap-1 pointer-events-none">
        {thumbBroken && (
          <span
            // pointer-events-auto so the native tooltip shows (the stack is
            // pointer-events-none so badges never block the tile's click).
            title={`This ${kind === 'video' ? 'video' : 'image'} appears to be damaged — its preview couldn't be loaded (the file may be missing or corrupt)`}
            className="pointer-events-auto grid place-items-center w-5 h-5 rounded-full
                       bg-rose-950/85 text-rose-300 border border-rose-700/50 backdrop-blur"
          >
            <WarningIcon />
          </span>
        )}
        {effectiveSensitive(nsfwScore, violenceScore, sensitiveOverride) && (
          <span
            title={`Flagged — nsfw ${(nsfwScore * 100).toFixed(0)}%, violence ${(violenceScore * 100).toFixed(0)}%`}
            className="flex items-center gap-1 bg-amber-950/85 text-amber-300 text-[10px]
                       font-medium px-1.5 py-0.5 rounded-full border border-amber-700/50 backdrop-blur"
          >
            <WarningIcon />
            Sensitive
          </span>
        )}
        {typeof score === 'number' && !selected && (
          <div className="bg-black/70 text-white text-[10px] px-1.5 py-0.5 rounded font-mono">
            {(score * 100).toFixed(0)}%
          </div>
        )}
      </div>

      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent
                      p-2 pb-7 text-xs text-white truncate opacity-0 group-hover:opacity-100 transition
                      pointer-events-none">
        {filename}
      </div>
    </div>
  );
}

function WarningIcon() {
  return (
    <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 1.5l7 12.5H1L8 1.5z" />
      <path d="M8 6v4M8 12v0.5" />
    </svg>
  );
}

// Broken/torn film frame — the centred glyph on a tile whose preview failed.
function BrokenMediaIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9l5 3-5 3M21 9l-5 3 5 3" />
      <path d="M9 4l3 4 3-4M9 20l3-4 3 4" />
    </svg>
  );
}

function Heart({ count }: { count: number }) {
  const color = likeFillColor(count);
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill={color ?? 'none'}
      stroke={color ?? 'rgba(255,255,255,0.85)'}
      strokeWidth="1.6"
      strokeLinejoin="round"
    >
      <path d="M8 14s-5-3.5-5-7a3 3 0 0 1 5-2 3 3 0 0 1 5 2c0 3.5-5 7-5 7z" />
    </svg>
  );
}

/** Outline heart for the community score — visually distinct from the filled,
 *  color-coded personal Heart so "others' rating" never reads as "mine". */
function HollowHeart() {
  return (
    <svg
      width="11" height="11" viewBox="0 0 16 16"
      fill="none" stroke="rgba(255,255,255,0.9)" strokeWidth="1.6" strokeLinejoin="round"
    >
      <path d="M8 14s-5-3.5-5-7a3 3 0 0 1 5-2 3 3 0 0 1 5 2c0 3.5-5 7-5 7z" />
    </svg>
  );
}

function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return `${min}:${sec.toString().padStart(2, '0')}`;
}

/**
 * Search-result badge: surfaces "match at 0:45" + an extra-matches counter.
 * Tooltip carries the matched text so the user can preview without clicking.
 * OCR matches show in amber; transcript matches in sky-blue.
 */
function TextMatchBadge({ matches }: { matches: TextMatch[] }) {
  const first = matches[0];
  const extra = matches.length - 1;
  const tone = first.source === 'ocr'
    ? 'bg-amber-500/85 text-zinc-950'
    : first.source === 'bookmark'
      ? 'bg-fuchsia-500/90 text-white'
      : 'bg-sky-500/85 text-zinc-950';
  const label = first.tStartMs !== null
    ? formatDuration(first.tStartMs)
    : first.source === 'ocr'
      ? 'text'
      : 'said';
  const tooltip = matches
    .map((m) => `${m.tStartMs !== null ? formatDuration(m.tStartMs) : '—'}: ${m.text}`)
    .join('\n');

  return (
    <div
      className="absolute top-2 left-2 z-10 flex items-center gap-1 pointer-events-none"
      title={tooltip}
    >
      <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono leading-none ${tone}`}>
        {label}
      </span>
      {extra > 0 && (
        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono leading-none
                         bg-zinc-900/80 text-zinc-200 ring-1 ring-zinc-700">
          +{extra}
        </span>
      )}
    </div>
  );
}

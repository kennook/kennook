'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { MediaItemDto } from '@/components/MediaGrid';
import { LiteVideo } from './LiteVideo';
import { MobileTagsSheet } from './MobileTagsSheet';
import { MobileReportSheet } from './MobileReportSheet';
import { useCurrentUser } from '@/lib/current-user';
import { trpc } from '@/lib/trpc-client';
import { useSyncEvent } from '@/lib/sync';

const CHROME_IDLE_MS = 2500;
const SWIPE_THRESHOLD_PX = 50;
const SWIPE_MAX_DURATION_MS = 500;
const SWIPE_DOM_RATIO = 2; // |dx| must be at least 2× |dy| to count as horizontal
const MAX_LIKES = 5;

interface Props {
  item: MediaItemDto | null;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSetLikes?: (item: MediaItemDto, count: number) => Promise<void> | void;
  /** Persist a rotation override for the current photo. */
  onRotate?: (item: MediaItemDto, rotation: 0 | 90 | 180 | 270) => void;
  /** A video failed to play — report it for the cross-user auto-exclude count. */
  onPlaybackFailure?: (item: MediaItemDto) => void;
  /** Pause playback while the screensaver is up so audio doesn't leak behind it. */
  suspended?: boolean;
  /** Whether the images-only slideshow is currently running. */
  slideshow?: boolean;
  /** Show the play/pause control at all (needs ≥2 photos to be worthwhile). */
  canSlideshow?: boolean;
  /** Toggle the slideshow on/off. */
  onToggleSlideshow?: () => void;
  /** Current per-photo dwell (ms) — shown on the speed control. */
  slideshowMs?: number;
  /** Lengthen the dwell (slower). */
  onSlower?: () => void;
  /** Shorten the dwell (faster). */
  onFaster?: () => void;
  /** At the dwell bounds → disable the corresponding direction. */
  atMinSpeed?: boolean;
  atMaxSpeed?: boolean;
  /** How media fills the screen: 'cover' fills (cropping), 'contain' letterboxes. */
  fit?: 'cover' | 'contain';
  /** Flip the fit — persisted as the default via the shared preference. */
  onToggleFit?: () => void;
  /** Photo-aware prev/next for the slideshow transport (wrap; skip videos). */
  onSlideshowPrev?: () => void;
  onSlideshowNext?: () => void;
  /** "Play all" for videos: advance to the next video when one ends. */
  playAll?: boolean;
  onTogglePlayAll?: () => void;
  onVideoEnded?: () => void;
  /** Feed-style vertical swipe: up → next video, down → previous video.
   *  Undefined = nothing that way (the drag rubber-bands back). */
  onNextVideo?: () => void;
  onPrevVideo?: () => void;
}

/**
 * Touch-first viewer. Distinct from MediaViewer:
 *   - no sidebar, no hover affordances, no keyboard shortcuts
 *   - tap toggles chrome; swipe left/right navigates between items
 *   - chrome auto-hides after CHROME_IDLE_MS
 *
 * Videos play inline in the lite player (LiteVideo) rather than the OS
 * fullscreen player, so KenNook overlays — the screensaver above all — can
 * still cover them.
 */
export function MobileViewer({
  item, onClose, onPrev, onNext, onSetLikes, onRotate, onPlaybackFailure, suspended = false,
  slideshow = false, canSlideshow = false, onToggleSlideshow,
  slideshowMs = 0, onSlower, onFaster, atMinSpeed = false, atMaxSpeed = false,
  fit = 'cover', onToggleFit, onSlideshowPrev, onSlideshowNext,
  playAll = false, onTogglePlayAll, onVideoEnded, onNextVideo, onPrevVideo,
}: Props) {
  const [chromeVisible, setChromeVisible] = useState(true);
  const idleTimerRef = useRef<number | null>(null);
  // A paused video keeps its controls up — no auto-hide while you decide.
  const videoPausedRef = useRef(false);
  const onVideoPausedChange = useCallback((p: boolean) => {
    videoPausedRef.current = p;
    if (p) {
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
      setChromeVisible(true);
    }
  }, []);

  const touchRef = useRef<{ x: number; y: number; t: number } | null>(null);
  // Set by a manual slideshow step (prev/next) so the item-change effect keeps
  // the controls visible instead of hiding them the way it does on auto-advance.
  const manualNavRef = useRef(false);

  // Optimistic like overlay — same model as the desktop viewer's pendingLikes
  // but with a simpler single-tap path (no shortcut, no debounce; if you tap
  // four times rapidly we just send four requests — mobile users don't
  // typically drum on the heart).
  const [pendingLikes, setPendingLikes] = useState<number | null>(null);
  const displayLikes = pendingLikes ?? item?.likeCount ?? 0;

  useEffect(() => {
    setPendingLikes(null);
  }, [item?.uuid]);

  // Catch-up: clear optimistic once the server count matches.
  useEffect(() => {
    if (pendingLikes !== null && item && pendingLikes === item.likeCount) {
      setPendingLikes(null);
    }
  }, [item?.likeCount, item, pendingLikes]);

  const pulseChrome = () => {
    setChromeVisible(true);
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    idleTimerRef.current = window.setTimeout(
      () => { if (!videoPausedRef.current) setChromeVisible(false); },
      CHROME_IDLE_MS,
    );
  };

  useEffect(() => {
    if (!item) return;
    // A new item starts unpinned; LiteVideo re-reports for videos.
    videoPausedRef.current = false;
    // During a running slideshow, keep the chrome out of the way so it doesn't
    // flash on every AUTO-advance. But a MANUAL step (prev/next) should leave the
    // controls up — its onClick already pulsed them — so honor that flag.
    if (slideshow) {
      if (manualNavRef.current) { manualNavRef.current = false; return; }
      setChromeVisible(false);
      return;
    }
    pulseChrome();
    return () => {
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.uuid, slideshow]);

  // ── Tags (photos + videos) ────────────────────────────────────────────────
  // Most-used lists are fetched as soon as anything is open (and cached for
  // 5 min), so the wheels are populated by the time you reach for them. The
  // bookmark list's key matches LiteVideo's, so this warms that one too.
  const lib = item?.librarySlug ?? '';
  const tUtils = trpc.useUtils();
  const warm = { enabled: !!item, staleTime: 5 * 60_000 };
  const topTagsQ = trpc.media.topUserTags.useQuery({ librarySlug: lib }, warm);
  trpc.media.topBookmarkLabels.useQuery({ librarySlug: lib }, warm);
  const itemTagsQ = trpc.media.listTags.useQuery(
    { uuid: item?.uuid ?? '', librarySlug: lib }, { enabled: !!item },
  );
  useSyncEvent('item.tag.changed', (e) => {
    if (item && e.uuid === item.uuid) void tUtils.media.listTags.invalidate({ uuid: item.uuid, librarySlug: lib });
  });
  // Report to dev (admin): the item it was opened on rides along as context.
  const { user } = useCurrentUser();
  const isAdmin = user?.role === 'admin';
  const [reportItem, setReportItem] = useState<{ uuid: string; filename: string } | null>(null);
  // The item the sheet was opened on — tags always land there, and the sheet
  // closes if the viewer moves on. A running slideshow pauses while it's open.
  const [tagTarget, setTagTarget] = useState<{ uuid: string; librarySlug: string; resume: boolean } | null>(null);
  useEffect(() => {
    setTagTarget((t) => (t && t.uuid !== item?.uuid ? null : t));
  }, [item?.uuid]);
  const refreshTags = (uuid: string, librarySlug: string) => {
    void tUtils.media.listTags.invalidate({ uuid, librarySlug });
    void tUtils.media.topUserTags.invalidate({ librarySlug });
  };
  const addTagM = trpc.media.addUserTag.useMutation({
    onSuccess: (_d, v) => refreshTags(v.uuid, v.librarySlug ?? lib),
  });
  const removeTagM = trpc.media.removeUserTag.useMutation({
    onSuccess: (_d, v) => refreshTags(v.uuid, v.librarySlug ?? lib),
  });
  const openTags = () => {
    if (!item) return;
    const resume = slideshow;
    if (slideshow) onToggleSlideshow?.();
    setTagTarget({ uuid: item.uuid, librarySlug: item.librarySlug, resume });
  };
  const closeTags = () => {
    if (tagTarget?.resume && !slideshow) onToggleSlideshow?.();
    setTagTarget(null);
    pulseChrome();
  };

  // ── Feed-style vertical swipe ────────────────────────────────────────────
  // The stage (media + chrome) follows the finger vertically; release past a
  // distance/flick threshold slides it off and the next/previous video slides
  // in from the other side. No neighbour → rubber-band and spring back.
  // Controls (scrubber, buttons, the marks sheet) stop touch propagation, so
  // dragging those never starts a swipe.
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const axisRef = useRef<'v' | 'h' | null>(null);
  const dyRef = useRef(0);
  const enterFromRef = useRef<number | null>(null); // +1 = from below, -1 = from above
  const enterFallbackRef = useRef<number | undefined>(undefined);
  const vNavRef = useRef({ next: onNextVideo, prev: onPrevVideo });
  vNavRef.current = { next: onNextVideo, prev: onPrevVideo };

  const setStage = (y: number, ms = 0) => {
    const el = stageRef.current;
    if (!el) return;
    el.style.transition = ms ? `transform ${ms}ms cubic-bezier(0.2, 0.8, 0.2, 1)` : 'none';
    el.style.transform = y ? `translate3d(0, ${y}px, 0)` : '';
  };

  // Native, non-passive touchmove: we must preventDefault during a vertical
  // drag so iOS doesn't rubber-band / pull-to-refresh the page underneath.
  const hasItem = !!item;
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onMove = (e: TouchEvent) => {
      const start = touchRef.current;
      const t = e.touches[0];
      if (!start || !t || e.touches.length > 1) return;
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (!axisRef.current) {
        if (Math.abs(dy) > 10 && Math.abs(dy) > 1.5 * Math.abs(dx)) axisRef.current = 'v';
        else if (Math.abs(dx) > 10) axisRef.current = 'h';
        else return;
      }
      if (axisRef.current !== 'v') return;
      e.preventDefault();
      const allowed = dy < 0 ? !!vNavRef.current.next : !!vNavRef.current.prev;
      dyRef.current = dy;
      setStage(allowed ? dy : dy * 0.25);
    };
    root.addEventListener('touchmove', onMove, { passive: false });
    return () => root.removeEventListener('touchmove', onMove);
  }, [hasItem]);

  // Scroll lock while the viewer is open. The grid scrolls the WINDOW, and on
  // iOS any scroll of the page underneath (a drag that leaks past a control,
  // a rubber-band) collapses/expands Safari's toolbars — which shifts the
  // viewport and throws off taps on buttons and the bookmark wheel. overflow:
  // hidden alone isn't honoured by iOS, so pin the body with position: fixed
  // at the current offset and restore the exact scroll position on close.
  useEffect(() => {
    if (!hasItem) return;
    const { body, documentElement: html } = document;
    const y = window.scrollY;
    const prev = {
      position: body.style.position, top: body.style.top, left: body.style.left,
      right: body.style.right, width: body.style.width, overflow: body.style.overflow,
      htmlOverscroll: html.style.overscrollBehavior,
    };
    Object.assign(body.style, {
      position: 'fixed', top: `-${y}px`, left: '0', right: '0', width: '100%', overflow: 'hidden',
    });
    html.style.overscrollBehavior = 'none';
    return () => {
      Object.assign(body.style, {
        position: prev.position, top: prev.top, left: prev.left,
        right: prev.right, width: prev.width, overflow: prev.overflow,
      });
      html.style.overscrollBehavior = prev.htmlOverscroll;
      window.scrollTo(0, y);
    };
  }, [hasItem]);

  // A new item after a committed swipe → slide it in from the far side.
  useEffect(() => {
    const from = enterFromRef.current;
    if (from == null) return;
    enterFromRef.current = null;
    window.clearTimeout(enterFallbackRef.current);
    setStage(from * window.innerHeight);
    requestAnimationFrame(() => requestAnimationFrame(() => setStage(0, 240)));
  }, [item?.uuid]);
  useEffect(() => () => window.clearTimeout(enterFallbackRef.current), []);

  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    touchRef.current = { x: t.clientX, y: t.clientY, t: performance.now() };
    axisRef.current = null;
    dyRef.current = 0;
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    const start = touchRef.current;
    touchRef.current = null;
    if (!start) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    const dt = performance.now() - start.t;

    if (axisRef.current === 'v') {
      axisRef.current = null;
      const h = window.innerHeight;
      const go = dy < 0 ? vNavRef.current.next : vNavRef.current.prev;
      const flick = Math.abs(dy) > 40 && dt < 300;
      if (go && (Math.abs(dy) > h * 0.18 || flick)) {
        const dir = dy < 0 ? -1 : 1;
        setStage(dir * h, 180);
        window.setTimeout(() => {
          enterFromRef.current = -dir;
          go();
          // The item may not change (e.g. waiting on the next page) — don't
          // leave the stage parked off-screen.
          enterFallbackRef.current = window.setTimeout(() => {
            if (enterFromRef.current != null) { enterFromRef.current = null; setStage(0, 240); }
          }, 1500);
        }, 180);
      } else {
        setStage(0, 220);
      }
      return;
    }

    // Tap toggles the chrome (for videos that includes the transport).
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && dt < 350) {
      if (chromeVisible) setChromeVisible(false);
      else pulseChrome();
      return;
    }

    if (
      dt < SWIPE_MAX_DURATION_MS &&
      Math.abs(dx) > SWIPE_THRESHOLD_PX &&
      Math.abs(dx) > SWIPE_DOM_RATIO * Math.abs(dy)
    ) {
      if (dx < 0) onNext?.();
      else onPrev?.();
      pulseChrome();
    }
  };

  if (!item) return null;

  const tapLike = () => {
    if (!onSetLikes) return;
    const base = pendingLikes ?? item.likeCount;
    const next = base >= MAX_LIKES ? 0 : base + 1;
    setPendingLikes(next);
    void onSetLikes(item, next);
    pulseChrome();
  };

  // Chrome fades after CHROME_IDLE_MS unless touched again (a paused video
  // pins it — see videoPausedRef).
  const isVideo = item.kind === 'video';
  const chromeClass =
    `transition-opacity duration-200 ${chromeVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'}`;

  return (
    <div
      ref={rootRef}
      className="fixed inset-0 z-50 bg-black overflow-hidden overscroll-none touch-manipulation"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      onTouchCancel={() => { touchRef.current = null; axisRef.current = null; setStage(0, 220); }}
    >
      <div ref={stageRef} className="absolute inset-0 will-change-transform">
        {item.kind === 'photo' ? (
          <img
            src={item.previewUrl}
            alt={item.filename}
            draggable={false}
            className={`absolute inset-0 w-full h-full select-none transition-transform duration-200
                        ${fit === 'cover' ? 'object-cover' : 'object-contain'}`}
            style={item.rotation ? { transform: `rotate(${item.rotation}deg)` } : undefined}
          />
        ) : (
          <LiteVideo
            // Stable key: one <video> element across items, so "Play all" can
            // swap the src without leaving native fullscreen, and iOS keeps the
            // element's user-gesture playback permission (sound stays on).
            key="video"
            src={item.mediaUrl}
            uuid={item.uuid}
            librarySlug={item.librarySlug}
            progressKey={`${item.librarySlug}:${item.uuid}`}
            onError={onPlaybackFailure ? () => onPlaybackFailure(item) : undefined}
            suspended={suspended}
            fit={fit}
            onToggleFit={onToggleFit}
            chromeVisible={chromeVisible}
            onActivity={pulseChrome}
            onPausedChange={onVideoPausedChange}
            playAll={playAll}
            onTogglePlayAll={onTogglePlayAll}
            onEnded={onVideoEnded}
          />
        )}

        {/* Top chrome — close + like. Swallow touches so tapping a control
            doesn't also trigger the background's tap-to-toggle (which would hide
            the chrome out from under the press). */}
        <div
          onTouchStart={(e) => e.stopPropagation()}
          onTouchEnd={(e) => e.stopPropagation()}
          className={`absolute top-0 inset-x-0 z-10 ${chromeClass}
                      px-3 pt-[max(env(safe-area-inset-top),0.75rem)] pb-3
                      bg-gradient-to-b from-black/70 to-transparent
                      flex items-center justify-between`}
        >
          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              aria-label="Close"
              className="w-14 h-14 rounded-full bg-black/40 backdrop-blur
                         text-zinc-100 flex items-center justify-center"
            >
              <CloseIcon />
            </button>
            {isAdmin && (
              <button
                onClick={() => setReportItem({ uuid: item.uuid, filename: item.filename })}
                aria-label="Report to dev"
                className="w-11 h-11 rounded-full bg-black/30 backdrop-blur
                           text-zinc-300 flex items-center justify-center"
              >
                <FlagIcon />
              </button>
            )}
          </div>

          <div className="flex items-center gap-3">
            {canSlideshow && onToggleSlideshow && (
              <button
                onClick={onToggleSlideshow}
                aria-label={slideshow ? 'Pause slideshow' : 'Play slideshow'}
                className="w-14 h-14 rounded-full bg-black/40 backdrop-blur
                           text-zinc-100 flex items-center justify-center"
              >
                {slideshow ? <PauseIcon /> : <PlayIcon />}
              </button>
            )}
            <button
              onClick={openTags}
              aria-label="Tags"
              className="w-14 h-14 rounded-full bg-black/40 backdrop-blur
                         text-zinc-100 flex items-center justify-center text-2xl font-semibold"
            >
              <span aria-hidden>#</span>
            </button>
            {item.kind === 'photo' && onRotate && (
              <button
                onClick={() => {
                  const next = (((item.rotation ?? 0) + 90) % 360) as 0 | 90 | 180 | 270;
                  onRotate(item, next);
                }}
                aria-label="Rotate"
                className="w-14 h-14 rounded-full bg-black/40 backdrop-blur
                           text-zinc-100 flex items-center justify-center"
              >
                <RotateIcon />
              </button>
            )}
            {onSetLikes && (
              <button
                onClick={tapLike}
                aria-label="Like"
                className="h-14 px-5 rounded-full bg-black/40 backdrop-blur
                           text-zinc-100 flex items-center gap-2"
              >
                <Heart filled={displayLikes > 0} />
                {displayLikes > 0 && (
                  <span className="text-sm font-semibold text-rose-400 tabular-nums">
                    {displayLikes}
                  </span>
                )}
              </button>
            )}
          </div>
        </div>

        {/* Bottom chrome. During a slideshow this hosts the speed control; the
            rest of the time it's the photo's filename. On videos LiteVideo
            paints its own transport here, so we paint neither. */}
        {slideshow && onSlower && onFaster ? (
          <div
            onTouchStart={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            className={`absolute bottom-0 inset-x-0 z-10 ${chromeClass}
                        pb-[max(env(safe-area-inset-bottom),1rem)] pt-8
                        flex justify-center`}
          >
            <div className="flex items-center gap-1 rounded-full bg-black/50 backdrop-blur px-1.5 py-1.5">
              {onSlideshowPrev && (
                <SpeedButton
                  label="Previous photo"
                  onClick={() => { manualNavRef.current = true; onSlideshowPrev(); pulseChrome(); }}
                >
                  <PrevIcon />
                </SpeedButton>
              )}
              <SpeedButton label="Faster" disabled={atMinSpeed} onClick={() => { onFaster(); pulseChrome(); }}>
                <MinusIcon />
              </SpeedButton>
              <span className="w-12 text-center text-sm font-medium tabular-nums text-zinc-100">
                {formatInterval(slideshowMs)}
              </span>
              <SpeedButton label="Slower" disabled={atMaxSpeed} onClick={() => { onSlower(); pulseChrome(); }}>
                <PlusIcon />
              </SpeedButton>
              {onSlideshowNext && (
                <SpeedButton
                  label="Next photo"
                  onClick={() => { manualNavRef.current = true; onSlideshowNext(); pulseChrome(); }}
                >
                  <NextIcon />
                </SpeedButton>
              )}
              {onToggleFit && (
                <SpeedButton
                  label={fit === 'cover' ? 'Fit to screen' : 'Fill screen'}
                  onClick={() => { onToggleFit(); pulseChrome(); }}
                >
                  {fit === 'cover' ? <ContractIcon /> : <ExpandIcon />}
                </SpeedButton>
              )}
            </div>
          </div>
        ) : (!isVideo && (
          <div
            onTouchStart={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            className={`absolute bottom-0 inset-x-0 z-10 ${chromeClass}
                        px-4 pb-[max(env(safe-area-inset-bottom),0.75rem)] pt-6
                        bg-gradient-to-t from-black/70 to-transparent
                        flex items-center gap-2`}
          >
            <span className="flex-1 min-w-0 truncate text-zinc-300 text-xs">{item.filename}</span>
            {onToggleFit && (
              <button
                onClick={onToggleFit}
                aria-label={fit === 'cover' ? 'Fit whole photo to screen' : 'Fill the screen'}
                title={fit === 'cover' ? 'Fit to screen' : 'Fill screen'}
                className="shrink-0 w-11 h-11 -mr-1 flex items-center justify-center rounded-full
                           text-zinc-100 active:bg-white/10"
              >
                {fit === 'cover' ? <ContractIcon /> : <ExpandIcon />}
              </button>
            )}
          </div>
        ))}
      </div>
      {reportItem && (
        <MobileReportSheet
          item={reportItem}
          viewer={[slideshow && 'slideshow', playAll && 'play all'].filter(Boolean).join(' · ') || null}
          onClose={() => setReportItem(null)}
        />
      )}
      {tagTarget && (
        <MobileTagsSheet
          kind={item.kind === 'video' ? 'video' : 'photo'}
          labels={(topTagsQ.data ?? []).filter(
            (n) => !(itemTagsQ.data ?? []).some((t) => t.mine && t.source === 'user' && t.name === n))}
          labelsLoading={topTagsQ.data === undefined && !topTagsQ.isError}
          tags={itemTagsQ.data ?? []}
          onAdd={(name) => {
            addTagM.mutate({ uuid: tagTarget.uuid, librarySlug: tagTarget.librarySlug, name });
            closeTags();
          }}
          onRemove={(name) => removeTagM.mutate({ uuid: tagTarget.uuid, librarySlug: tagTarget.librarySlug, name })}
          onClose={closeTags}
        />
      )}
    </div>
  );
}

function FlagIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M3.5 14V2.5M3.5 2.5h8l-1.8 3 1.8 3h-8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M3 3l10 10M13 3L3 13" strokeLinecap="round" />
    </svg>
  );
}

/** Per-photo dwell as a short label, e.g. 5500 → "5.5s", 6000 → "6s". */
function formatInterval(ms: number): string {
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)}s`;
}

function SpeedButton({
  label, disabled = false, onClick, children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className="w-11 h-11 rounded-full flex items-center justify-center text-zinc-100
                 active:bg-white/10 disabled:opacity-30 transition"
    >
      {children}
    </button>
  );
}

function MinusIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M3 8h10" strokeLinecap="round" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M8 3v10M3 8h10" strokeLinecap="round" />
    </svg>
  );
}

function PrevIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <rect x="4" y="3.5" width="1.8" height="9" rx="0.6" />
      <path d="M12.5 4v8l-6-4z" />
    </svg>
  );
}

function NextIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M3.5 4v8l6-4z" />
      <rect x="10.2" y="3.5" width="1.8" height="9" rx="0.6" />
    </svg>
  );
}

/** Corner brackets pointing outward — "fill the screen". */
function ExpandIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" />
    </svg>
  );
}

/** Corner brackets pointing inward — "fit the whole photo". */
function ContractIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M4 2.5v11a.5.5 0 0 0 .77.42l8.5-5.5a.5.5 0 0 0 0-.84l-8.5-5.5A.5.5 0 0 0 4 2.5z" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <rect x="3.5" y="2.5" width="3.5" height="11" rx="1" />
      <rect x="9" y="2.5" width="3.5" height="11" rx="1" />
    </svg>
  );
}

function RotateIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 8a5 5 0 0 1 9-3" />
      <path d="M12 2v3h-3" />
    </svg>
  );
}

function Heart({ filled }: { filled: boolean }) {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 16 16"
      fill={filled ? '#f43f5e' : 'none'}
      stroke={filled ? '#f43f5e' : 'currentColor'}
      strokeWidth="1.6"
      strokeLinejoin="round"
    >
      <path d="M8 14s-5-3.5-5-7a3 3 0 0 1 5-2 3 3 0 0 1 5 2c0 3.5-5 7-5 7z" />
    </svg>
  );
}

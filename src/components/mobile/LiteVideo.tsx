'use client';

import { useEffect, useRef, useState } from 'react';
import {
  clearVideoProgress,
  getVideoProgress,
  setVideoProgress,
} from '@/lib/video-progress';
import { serverReachable } from '@/lib/server-reachable';
import { useSync, useSyncEvent } from '@/lib/sync';
import { readAudioOwner, writeAudioOwner } from '@/lib/audio-owner';
import { trpc } from '@/lib/trpc-client';
import { MobileMarksSheet } from './MobileMarksSheet';

const PROGRESS_SAVE_THROTTLE_MS = 2000;
const RESUME_MIN_S = 2;
const RESUME_TAIL_S = 5;
const SKIP_S = 10;
const LONG_PRESS_MS = 550;

type IOSVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

/**
 * "Lite" in-page video player for the mobile viewer.
 *
 * Previously mobile handed every video to the OS fullscreen player
 * (`webkitEnterFullscreen`). That player sits above the web page, so nothing
 * KenNook draws — the screensaver, the like button, our chrome — can appear
 * over it. This plays inline (`playsInline`, no native `controls`) with our own
 * minimal transport, so the page stays in charge of the screen:
 *
 *   - the screensaver overlay covers it like any photo, and playback pauses
 *     underneath and resumes when the screensaver is dismissed
 *   - native fullscreen is still one tap away (⤢), and is exited automatically
 *     if the screensaver starts while it's up
 *
 * Progress memory uses the same `<slug>:<uuid>` key as desktop, so resume
 * positions are shared cross-device.
 *
 * Shared cross-device behaviour, same rules as the desktop VideoPlayer /
 * MediaViewer:
 *   - solo audio: starts muted unless this tab is the audio owner; unmuting
 *     broadcasts `audio.unmuted` (everyone else mutes), and receiving it mutes us
 *   - climax: ★ jumps to your climax mark (→ first bookmark → trim start);
 *     long-press ★ makes every open viewer jump (`climax.jump`), and a jump
 *     broadcast from another screen seeks this one
 */
export function LiteVideo({
  src,
  uuid,
  librarySlug,
  progressKey,
  onError,
  suspended = false,
  fit = 'contain',
  onToggleFit,
  chromeVisible,
  onActivity,
  onPausedChange,
  playAll = false,
  onTogglePlayAll,
  onEnded,
}: {
  src: string;
  uuid: string;
  librarySlug: string;
  progressKey: string;
  /** Fired once per src when playback fails (feeds the cross-user auto-exclude). */
  onError?: () => void;
  /** Screensaver is up → pause (and leave native fullscreen); resume after. */
  suspended?: boolean;
  fit?: 'cover' | 'contain';
  onToggleFit?: () => void;
  /** Whether the viewer's chrome is showing — the transport fades with it. */
  chromeVisible: boolean;
  /** Any interaction with the transport → keep the chrome up a while longer. */
  onActivity: () => void;
  /** Lets the viewer keep its chrome pinned while the video is paused. */
  onPausedChange?: (paused: boolean) => void;
  /** "Play all": when a video ends, the viewer moves on to the next one. */
  playAll?: boolean;
  onTogglePlayAll?: () => void;
  /** Fired when playback reaches the end (the viewer advances if playAll). */
  onEnded?: () => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const lastSaveRef = useRef(0);
  const errorReportedRef = useRef(false);
  const [paused, setPaused] = useState(true);
  // Solo audio: only the audio owner starts with sound (see audio-owner.ts).
  const [muted, setMuted] = useState(() => !readAudioOwner());
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const sync = useSync();
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | undefined>(undefined);
  const flash = (msg: string) => {
    setNotice(msg);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 1600);
  };
  useEffect(() => () => window.clearTimeout(noticeTimerRef.current), []);

  const applyMute = (next: boolean) => {
    const v = ref.current;
    if (v) v.muted = next;
    setMuted(next);
    writeAudioOwner(!next);
    if (!next) sync.publish({ type: 'audio.unmuted' });
  };
  // Another window/device took the sound → mute here.
  useSyncEvent('audio.unmuted', () => {
    if (mutedRef.current) return;
    const v = ref.current;
    if (v) v.muted = true;
    setMuted(true);
    writeAudioOwner(false);
    flash('Muted: sound moved to another screen');
  });

  // ── Climax (per-user mark; same fallback chain as desktop) ──
  const utils = trpc.useUtils();
  const ident = { uuid, librarySlug };
  const climaxQ = trpc.media.getClimax.useQuery(ident);
  const bookmarksQ = trpc.media.listBookmarks.useQuery(ident);
  const trimQ = trpc.media.getTrim.useQuery(ident);
  const climaxMs = climaxQ.data?.timestampMs ?? null;
  const jumpTargetMs = climaxMs
    ?? bookmarksQ.data?.bookmarks?.[0]?.timestampMs
    ?? trimQ.data?.startMs
    ?? null;
  useSyncEvent('item.climax.changed', (e) => {
    if (e.uuid === uuid) void utils.media.getClimax.invalidate(ident);
  });
  useSyncEvent('item.bookmark.changed', (e) => {
    if (e.uuid === uuid) void utils.media.listBookmarks.invalidate(ident);
  });
  useSyncEvent('item.trim.changed', (e) => {
    if (e.uuid === uuid) void utils.media.getTrim.invalidate(ident);
  });

  // ── Bookmarks / climax editing (the marks sheet) ──
  // `marksAt` = the moment captured when the sheet opened (null = closed).
  const [marksAt, setMarksAt] = useState<number | null>(null);
  // Always on + cached (MobileViewer warms the same key the moment anything
  // opens), so the wheel is populated before the 🔖 tap.
  const topLabelsQ = trpc.media.topBookmarkLabels.useQuery(
    { librarySlug }, { staleTime: 5 * 60_000 },
  );
  const refreshBookmarks = () => {
    void utils.media.listBookmarks.invalidate(ident);
    void utils.media.topBookmarkLabels.invalidate({ librarySlug });
  };
  const addBookmarkM = trpc.media.addBookmark.useMutation({ onSuccess: refreshBookmarks });
  const removeBookmarkM = trpc.media.removeBookmark.useMutation({ onSuccess: refreshBookmarks });
  const setClimaxM = trpc.media.setClimax.useMutation({
    onSuccess: () => void utils.media.getClimax.invalidate(ident),
  });
  const clearClimaxM = trpc.media.clearClimax.useMutation({
    onSuccess: () => void utils.media.getClimax.invalidate(ident),
  });
  const openMarks = () => {
    setMarksAt(Math.round((ref.current?.currentTime ?? 0) * 1000));
    onActivity();
  };
  // A different video under an open sheet → close it (never save onto the wrong clip).
  useEffect(() => { setMarksAt(null); }, [src]);

  // ── Autoplay trim — enforced during "Play all" (desktop: the slideshow) ──
  const trimStartS = playAll && trimQ.data?.startMs != null ? trimQ.data.startMs / 1000 : null;
  const trimEndS = playAll && trimQ.data?.endMs != null ? trimQ.data.endMs / 1000 : null;
  const trimFiredRef = useRef(false);
  useEffect(() => { trimFiredRef.current = false; }, [src]);
  // Trim arrived after the metadata (or Play all was just switched on at the
  // very start): still skip the intro.
  useEffect(() => {
    const v = ref.current;
    if (!v || trimStartS == null || !v.duration) return;
    if (v.currentTime < 1.5 && v.currentTime < trimStartS - 0.5) {
      v.currentTime = Math.min(v.duration - 0.1, trimStartS);
    }
  }, [trimStartS]);
  const finish = () => {
    clearVideoProgress(progressKey);
    lastPosRef.current = null;
    lastSaveRef.current = 0;
    setPaused(true);
    onEnded?.();
  };
  const jumpToClimax = () => {
    const v = ref.current;
    if (!v || jumpTargetMs == null) return false;
    v.currentTime = jumpTargetMs / 1000;
    setCurrent(v.currentTime);
    if (!suspended) v.play().catch(() => {});
    return true;
  };
  useSyncEvent('climax.jump', () => {
    if (jumpToClimax()) flash('Jumped to climax');
  });
  const longPressRef = useRef<{ timer?: number; fired: boolean }>({ fired: false });
  const climaxPressStart = () => {
    longPressRef.current.fired = false;
    window.clearTimeout(longPressRef.current.timer);
    longPressRef.current.timer = window.setTimeout(() => {
      longPressRef.current.fired = true;
      jumpToClimax(); // no self-echo → jump here too
      sync.publish({ type: 'climax.jump' });
      flash('All screens: jump to climax');
      onActivity();
    }, LONG_PRESS_MS);
  };
  const climaxPressEnd = () => window.clearTimeout(longPressRef.current.timer);
  const climaxClick = () => {
    if (longPressRef.current.fired) { longPressRef.current.fired = false; return; }
    jumpToClimax();
    onActivity();
  };
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  // While the finger is on the scrubber we show its position, not the video's.
  const [scrub, setScrub] = useState<number | null>(null);

  useEffect(() => {
    errorReportedRef.current = false;
    setCurrent(0); setDuration(0); setBuffered(0); setScrub(null);
    setOutage(false);
    outageRef.current = null;
  }, [src, sync]);

  // Server outage vs. broken file (same approach as the desktop VideoPlayer).
  // A server restart mid-play surfaces as a media `error`. If the server isn't
  // answering, it's an outage: don't report a playback failure (that counts
  // toward auto-exclude), remember where we were and whether it was playing,
  // poll until the server is back, then reload and pick up from there.
  const [outage, setOutage] = useState(false);
  const outageRef = useRef<{ at: number; playing: boolean } | null>(null);
  useEffect(() => {
    if (!outage) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      if (await serverReachable()) {
        if (cancelled) return;
        setOutage(false);
        ref.current?.load(); // onLoadedMetadata seeks back; see below
        return;
      }
      timer = window.setTimeout(() => void tick(), 3000);
    };
    timer = window.setTimeout(() => void tick(), 1500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [outage]);

  useEffect(() => { onPausedChange?.(paused); }, [paused, onPausedChange]);

  // Last known position, tagged with the item it belongs to. The <video>
  // element is reused across items (so native fullscreen and the autoplay
  // permission survive "Play all"), which means by the time an item-change
  // cleanup runs the element already holds the NEXT src — so flush from this
  // snapshot, not from the element.
  const lastPosRef = useRef<{ key: string; t: number } | null>(null);
  const persist = (force = false) => {
    const v = ref.current;
    if (!v || !v.duration || Number.isNaN(v.duration)) return;
    lastPosRef.current = { key: progressKey, t: v.currentTime };
    const now = Date.now();
    if (!force && now - lastSaveRef.current < PROGRESS_SAVE_THROTTLE_MS) return;
    setVideoProgress(progressKey, v.currentTime);
    lastSaveRef.current = now;
  };

  // Flush on unmount / item change so the next open resumes here.
  useEffect(() => () => {
    const last = lastPosRef.current;
    if (last && last.key === progressKey) setVideoProgress(last.key, last.t);
    lastPosRef.current = null;
    lastSaveRef.current = 0;
  }, [progressKey]);

  // Start playing. The thumbnail tap is the user gesture, so sound is normally
  // allowed; if the browser refuses anyway, fall back to muted playback and let
  // the user unmute from the transport.
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.muted = mutedRef.current;
    v.play().then(() => {
      // Starting with sound as the audio owner → claim it (others mute).
      if (!v.muted) sync.publish({ type: 'audio.unmuted' });
    }).catch((err: unknown) => {
      if ((err as { name?: string })?.name !== 'NotAllowedError') return;
      v.muted = true;
      setMuted(true); // keep the owner intent; a later open can try again
      v.play().catch(() => { /* stays paused; the play button works */ });
    });
  }, [src, sync]);

  // Screensaver: leave native fullscreen (it would hide the overlay), pause,
  // and remember whether we were playing so dismissing it picks back up.
  const resumeAfterRef = useRef(false);
  useEffect(() => {
    const v = ref.current as IOSVideo | null;
    if (!v) return;
    if (suspended) {
      resumeAfterRef.current = !v.paused;
      if (v.webkitDisplayingFullscreen) {
        try { v.webkitExitFullscreen?.(); } catch { /* ignore */ }
      } else if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      v.pause();
    } else if (resumeAfterRef.current) {
      resumeAfterRef.current = false;
      v.play().catch(() => {});
    }
  }, [suspended]);

  const togglePlay = () => {
    const v = ref.current;
    if (!v) return;
    if (v.paused || v.ended) v.play().catch(() => {});
    else v.pause();
    onActivity();
  };

  const seekBy = (delta: number) => {
    const v = ref.current;
    if (!v || !v.duration) return;
    v.currentTime = Math.min(Math.max(v.currentTime + delta, 0), v.duration);
    setCurrent(v.currentTime);
    onActivity();
  };

  const toggleMute = () => {
    if (!ref.current) return;
    applyMute(!mutedRef.current);
    onActivity();
  };

  const enterNativeFullscreen = () => {
    const v = ref.current as IOSVideo | null;
    if (!v) return;
    if (typeof v.webkitEnterFullscreen === 'function') {
      try { v.webkitEnterFullscreen(); } catch { /* ignore */ }
    } else {
      v.requestFullscreen?.().catch(() => {});
    }
  };

  const updateBuffered = () => {
    const v = ref.current;
    if (!v || !v.buffered.length) return;
    // The range that contains the playhead (or the last one).
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime && v.currentTime <= v.buffered.end(i)) {
        setBuffered(v.buffered.end(i));
        return;
      }
    }
    setBuffered(v.buffered.end(v.buffered.length - 1));
  };

  const shown = scrub ?? current;
  const pct = (t: number) => (duration > 0 ? `${(t / duration) * 100}%` : '0%');
  // Transport is visible with the chrome, and always while paused.
  const visible = chromeVisible || paused;
  const fade = `transition-opacity duration-200 ${visible ? 'opacity-100' : 'opacity-0 pointer-events-none'}`;
  const swallow = {
    onTouchStart: (e: React.TouchEvent) => e.stopPropagation(),
    onTouchEnd: (e: React.TouchEvent) => e.stopPropagation(),
  };

  return (
    <>
      <video
        ref={ref}
        src={src}
        playsInline
        preload="metadata"
        className={`absolute inset-0 w-full h-full bg-black
                    ${fit === 'cover' ? 'object-cover' : 'object-contain'}`}
        onPlay={() => setPaused(false)}
        onPause={() => { setPaused(true); persist(true); }}
        onError={(e) => {
          const v = e.currentTarget;
          // Captured now: by the time the check returns, the element has moved on.
          const at = v.currentTime;
          const playing = !paused || outageRef.current?.playing === true;
          void serverReachable().then((up) => {
            if (!up) {
              outageRef.current = { at: at > 0 ? at : outageRef.current?.at ?? 0, playing };
              setOutage(true);
              return;
            }
            if (!errorReportedRef.current) { errorReportedRef.current = true; onError?.(); }
          });
        }}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          setDuration(v.duration || 0);
          // Back from a server outage → same spot, and keep playing if it was.
          const resume = outageRef.current;
          if (resume) {
            outageRef.current = null;
            v.currentTime = Math.max(0, Math.min((v.duration || 0) - 0.1, resume.at));
            if (resume.playing && !suspended) v.play().catch(() => {});
            return;
          }
          // Play all + trim-in: start at the trim point (wins over resume).
          if (trimStartS != null) {
            v.currentTime = Math.max(0, Math.min((v.duration || 0) - 0.1, trimStartS));
            return;
          }
          const saved = getVideoProgress(progressKey);
          if (
            saved !== null &&
            saved > RESUME_MIN_S &&
            v.duration > RESUME_TAIL_S &&
            saved < v.duration - RESUME_TAIL_S
          ) {
            v.currentTime = saved;
          }
        }}
        onDurationChange={(e) => setDuration(e.currentTarget.duration || 0)}
        onTimeUpdate={(e) => {
          const t = e.currentTarget.currentTime;
          setCurrent(t);
          persist(false);
          // Play all + trim-out: treat the trim end as the end of the video.
          if (trimEndS != null && t >= trimEndS && !trimFiredRef.current) {
            trimFiredRef.current = true;
            e.currentTarget.pause();
            finish();
          }
        }}
        onProgress={updateBuffered}
        onEnded={() => { if (!trimFiredRef.current) finish(); }}
      />

      {marksAt != null && (
        <MobileMarksSheet
          atMs={marksAt}
          labels={topLabelsQ.data ?? []}
          labelsLoading={topLabelsQ.data === undefined && !topLabelsQ.isError}
          bookmarks={bookmarksQ.data?.bookmarks ?? []}
          climaxMs={climaxMs}
          onAdd={(label) => {
            addBookmarkM.mutate({ uuid, librarySlug, timestampMs: marksAt, label });
            flash(`Bookmarked “${label}” at ${formatTime(marksAt / 1000)}`);
            setMarksAt(null);
          }}
          onSetClimax={() => {
            setClimaxM.mutate({ uuid, librarySlug, timestampMs: marksAt });
            flash(`Climax set at ${formatTime(marksAt / 1000)}`);
            setMarksAt(null);
          }}
          onClearClimax={() => {
            clearClimaxM.mutate({ uuid, librarySlug });
            flash('Climax cleared');
          }}
          onJump={(ms) => {
            const v = ref.current;
            if (v) { v.currentTime = ms / 1000; setCurrent(v.currentTime); }
            setMarksAt(null);
          }}
          onRemove={(id) => removeBookmarkM.mutate({ id, librarySlug })}
          onClose={() => setMarksAt(null)}
        />
      )}

      {notice && (
        <div className="absolute top-[max(env(safe-area-inset-top),0.75rem)] mt-16 inset-x-0 z-20
                        flex justify-center pointer-events-none">
          <div className="rounded-full bg-black/70 backdrop-blur px-4 py-2 text-xs font-medium text-zinc-100">
            {notice}
          </div>
        </div>
      )}

      {/* Centre play/pause — big target, shown with the chrome or when paused. */}
      <div className={`absolute inset-0 z-[5] flex items-center justify-center pointer-events-none ${fade}`}>
        <div className="flex items-center gap-8 pointer-events-auto" {...swallow}>
          <RoundButton label={`Back ${SKIP_S} seconds`} onClick={() => seekBy(-SKIP_S)}>
            <SkipIcon dir={-1} />
          </RoundButton>
          <button
            onClick={togglePlay}
            aria-label={paused ? 'Play' : 'Pause'}
            className="w-20 h-20 rounded-full bg-black/45 backdrop-blur text-white
                       flex items-center justify-center active:scale-95 transition"
          >
            {paused ? <PlayGlyph /> : <PauseGlyph />}
          </button>
          <RoundButton label={`Forward ${SKIP_S} seconds`} onClick={() => seekBy(SKIP_S)}>
            <SkipIcon dir={1} />
          </RoundButton>
        </div>
      </div>

      {/* Bottom transport: time · scrubber · duration · mute · fit · fullscreen. */}
      <div
        {...swallow}
        className={`absolute bottom-0 inset-x-0 z-10 ${fade}
                    px-4 pb-[max(env(safe-area-inset-bottom),0.75rem)] pt-10
                    pl-[max(env(safe-area-inset-left),1rem)] pr-[max(env(safe-area-inset-right),1rem)]
                    bg-gradient-to-t from-black/75 to-transparent`}
      >
        {onTogglePlayAll && (
          <div className="flex justify-end -mb-1">
            <button
              onClick={() => { onTogglePlayAll(); onActivity(); }}
              aria-label="Play all"
              aria-pressed={playAll}
              title={playAll ? 'Play all: on — next video starts when this one ends' : 'Play all: off'}
              className={`h-9 px-2.5 rounded-full flex items-center gap-1 text-[11px] font-semibold
                          transition ${playAll ? 'bg-white text-zinc-900' : 'bg-white/10 text-zinc-200'}`}
            >
              <PlayAllIcon />
              Play all
            </button>
          </div>
        )}
        <div className="relative h-8 flex items-center">
          {/* Track, buffered, played — painted under a transparent range input. */}
          <div className="absolute inset-x-0 h-1 rounded-full bg-white/20 overflow-hidden">
            <div className="absolute inset-y-0 left-0 bg-white/30" style={{ width: pct(buffered) }} />
            <div className="absolute inset-y-0 left-0 bg-white" style={{ width: pct(shown) }} />
          </div>
          {duration > 0 && (trimStartS != null || trimEndS != null) && (
            <>
              <div className="absolute h-1 left-0 bg-black/60 pointer-events-none"
                   style={{ width: pct(Math.min(duration, trimStartS ?? 0)) }} />
              <div className="absolute h-1 right-0 bg-black/60 pointer-events-none"
                   style={{ width: `calc(100% - ${pct(Math.min(duration, trimEndS ?? duration))})` }} />
            </>
          )}
          {duration > 0 && bookmarksQ.data?.bookmarks.map((b) => (
            <div
              key={b.id}
              className="absolute w-0.5 h-2.5 -ml-px rounded-sm bg-sky-300/90 pointer-events-none"
              style={{ left: pct(Math.min(duration, b.timestampMs / 1000)) }}
            />
          ))}
          {climaxMs != null && duration > 0 && (
            <div
              className="absolute w-1 h-3 -ml-0.5 rounded-sm bg-amber-400 pointer-events-none"
              style={{ left: pct(Math.min(duration, climaxMs / 1000)) }}
            />
          )}
          <div
            className="absolute w-3.5 h-3.5 -ml-[7px] rounded-full bg-white shadow pointer-events-none"
            style={{ left: pct(shown) }}
          />
          <input
            type="range"
            min={0}
            max={duration || 0}
            step={0.1}
            value={shown}
            aria-label="Seek"
            disabled={!duration}
            onChange={(e) => {
              const t = Number(e.target.value);
              setScrub(t);
              if (ref.current) ref.current.currentTime = t;
              onActivity();
            }}
            onPointerUp={() => setScrub(null)}
            onTouchEnd={() => setScrub(null)}
            className="absolute inset-0 w-full opacity-0"
          />
        </div>
        <div className="flex items-center gap-1 text-xs text-zinc-200 tabular-nums">
          <span>{formatTime(shown)}</span>
          <span className="text-zinc-500">/ {formatTime(duration)}</span>
          <span className="flex-1" />
          <IconButton label="Bookmarks & climax" onClick={openMarks}>
            <BookmarkIcon />
          </IconButton>
          {jumpTargetMs != null && (
            <button
              onClick={climaxClick}
              onPointerDown={climaxPressStart}
              onPointerUp={climaxPressEnd}
              onPointerLeave={climaxPressEnd}
              onPointerCancel={climaxPressEnd}
              onContextMenu={(e) => e.preventDefault()}
              aria-label="Jump to climax (hold: all screens)"
              title="Jump to climax · hold to make every screen jump"
              className="w-11 h-11 flex items-center justify-center rounded-full text-amber-300
                         active:bg-white/10 select-none [-webkit-touch-callout:none]"
            >
              <StarIcon />
            </button>
          )}
          <IconButton label={muted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
            {muted ? <MutedIcon /> : <SoundIcon />}
          </IconButton>
          {onToggleFit && (
            <IconButton
              label={fit === 'cover' ? 'Fit to screen' : 'Fill screen'}
              onClick={() => { onToggleFit(); onActivity(); }}
            >
              {fit === 'cover' ? <ContractIcon /> : <ExpandIcon />}
            </IconButton>
          )}
          <IconButton label="Full screen" onClick={enterNativeFullscreen}>
            <FullscreenIcon />
          </IconButton>
        </div>
      </div>
    </>
  );
}

function formatTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function RoundButton({ label, onClick, children }: {
  label: string; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      className="w-14 h-14 rounded-full bg-black/35 backdrop-blur text-white
                 flex items-center justify-center active:scale-95 transition"
    >
      {children}
    </button>
  );
}

function IconButton({ label, onClick, children }: {
  label: string; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      className="w-11 h-11 flex items-center justify-center rounded-full text-zinc-100 active:bg-white/10"
    >
      {children}
    </button>
  );
}

function PlayGlyph() {
  return (
    <svg width="34" height="34" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M5 2.8v10.4a.5.5 0 0 0 .77.42l8-5.2a.5.5 0 0 0 0-.84l-8-5.2A.5.5 0 0 0 5 2.8z" />
    </svg>
  );
}

function PauseGlyph() {
  return (
    <svg width="30" height="30" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <rect x="3.5" y="2.5" width="3.5" height="11" rx="1" />
      <rect x="9" y="2.5" width="3.5" height="11" rx="1" />
    </svg>
  );
}

function SkipIcon({ dir }: { dir: 1 | -1 }) {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <g transform={dir === 1 ? 'matrix(-1 0 0 1 24 0)' : undefined}>
        <path d="M4 12a8 8 0 1 0 2.5-5.8" />
        <path d="M4 3.5v4h4" />
      </g>
      <text x="12" y="15.5" textAnchor="middle" fontSize="7.5" fill="currentColor" stroke="none"
            fontWeight="600">10</text>
    </svg>
  );
}

function SoundIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 6h2.5L8 3v10L4.5 10H2z" fill="currentColor" />
      <path d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.5 6.5 0 0 1 0 9" />
    </svg>
  );
}

function MutedIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 6h2.5L8 3v10L4.5 10H2z" fill="currentColor" />
      <path d="M10.5 6l4 4M14.5 6l-4 4" />
    </svg>
  );
}

function BookmarkIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2" strokeLinejoin="round" aria-hidden>
      <path d="M6 3.5h12v17l-6-4.25-6 4.25v-17Z" />
    </svg>
  );
}

function StarIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 3.5l2.6 5.3 5.9.9-4.25 4.1 1 5.85L12 16.9l-5.25 2.75 1-5.85L3.5 9.7l5.9-.9L12 3.5Z" />
    </svg>
  );
}

function PlayAllIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M4 5.5v13l9-6.5-9-6.5Z" />
      <path d="M13 5.5v13l9-6.5-9-6.5Z" opacity="0.6" />
    </svg>
  );
}

function FullscreenIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="1.5" y="3" width="13" height="10" rx="1.5" />
      <path d="M5 6.5V5.5h1.5M11 6.5V5.5H9.5M5 9.5v1h1.5M11 9.5v1H9.5" />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" />
    </svg>
  );
}

function ContractIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" />
    </svg>
  );
}

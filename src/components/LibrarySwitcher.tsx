'use client';

import { useState, useRef, useEffect } from 'react';
import { trpc } from '@/lib/trpc-client';
import { usePageState } from '@/lib/url-state';
import { CreateLibraryDialog } from '@/components/CreateLibraryDialog';

// Skip the initial mount so we don't invalidate every query on every
// page load. Subsequent changes to url.library — whether from a
// dropdown pick or a cross-tab sync — are real switches that should
// trigger refetches.
const INITIAL_PREV = Symbol('initial');

const COOKIE_NAME = 'kennook_library';

function setLibraryCookie(slug: string) {
  // 400 days is the max chrome will honor; that's plenty. The cookie is
  // now a fallback for first-load visitors; URL state is the primary
  // source of truth per-tab.
  document.cookie = `${COOKIE_NAME}=${encodeURIComponent(slug)}; path=/; max-age=${60 * 60 * 24 * 400}; samesite=lax`;
}

interface LibrarySwitcherProps {
  /** Which side of the trigger button the dropdown anchors to. Default 'right'
   *  (suits top-bar usage where the trigger is near the right edge). Use 'left'
   *  when the trigger sits at the left edge of the viewport (e.g. admin sidebar). */
  align?: 'left' | 'right';
  /** 'sidebar' renders a full-width trigger for the utilities aside. */
  variant?: 'header' | 'sidebar';
  /** Show the "+ New library…" action. Creating libraries is an admin task, so
   *  only the admin sidebar opts in; the main app + mobile hide it. */
  allowCreate?: boolean;
  /** Hide the whole switcher when there's only one library (nothing to switch
   *  between). Used in the main app, where it's just clutter with a single lib. */
  hideWhenSingle?: boolean;
  /** Icon-only trigger (no library name) — for tight bars like the mobile
   *  header, where a long name ("Amazon Photos", or longer) eats the row. */
  compact?: boolean;
}

export function LibrarySwitcher({
  align = 'right',
  variant = 'header',
  allowCreate = false,
  hideWhenSingle = false,
  compact = false,
}: LibrarySwitcherProps = {}) {
  const url = usePageState();
  const libraries = trpc.library.list.useQuery();
  const current = trpc.library.current.useQuery();
  const utils = trpc.useUtils();

  const [open, setOpen] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);

  // Anchor this tab's library into the URL on first load. Tabs that
  // open without `?lib=` initially resolve their library from the shared
  // cookie; writing it back to the URL means subsequent reloads in THIS
  // tab can't get hijacked if another tab flips libraries in between.
  // `preservePage: true` keeps deep-linked page numbers intact.
  useEffect(() => {
    if (!url.library && current.data?.slug) {
      url.set({ library: current.data.slug }, { preservePage: true });
    }
    // Run only when the resolved library changes (or when URL drops it).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.data?.slug, url.library]);

  const switchTo = (slug: string) => {
    setLibraryCookie(slug);
    // URL update drives every subsequent request's library header.
    // Once it's in the URL, this tab is anchored — refreshing won't get
    // hijacked by another tab's cookie write. We deliberately DON'T
    // invalidate here: router.replace runs in startTransition, so
    // window.location lags one render behind, and any refetch fired
    // synchronously would still carry the old `x-kennook-library`
    // header. The effect below catches the URL change AFTER it commits.
    //
    // Clear ALL filters + viewer state on switch — items in the new
    // library almost never overlap with the previous one's filters
    // (different people, different tags, different cameras, etc.), so
    // carrying them over leads to mysterious empty-result screens.
    // The viewer's item/view also clear since the open item isn't in
    // the new library.
    url.set({
      library: slug,
      query: '',
      similar: null,
      playlist: null,
      source: null,
      person: null,
      kind: null,
      orientation: null,
      quality: null,
      cameraMake: null,
      storage: null,
      year: null,
      tags: [],
      mentioned: [],
      minLikes: null,
      likesBy: null,
      excludeDisliked: false,
      hasClimax: false,
      watched: null,
      sensitive: null,
      item: null,
      view: null,
    });
    setOpen(false);
  };

  // Cross-cuts dropdown picks (this tab), cookie back-fills on first
  // load (anchor effect above), and cross-tab syncs via the URL state.
  // Once url.library has actually changed in the DOM, invalidate every
  // cached query so the next request uses the new header.
  const prevLibraryRef = useRef<string | null | typeof INITIAL_PREV>(INITIAL_PREV);
  useEffect(() => {
    if (prevLibraryRef.current === INITIAL_PREV) {
      prevLibraryRef.current = url.library;
      return;
    }
    if (prevLibraryRef.current === url.library) return;
    prevLibraryRef.current = url.library;
    utils.invalidate();
  }, [url.library, utils]);

  // After a successful library create, switch to it and refresh the list.
  const handleCreated = (slug: string) => {
    setCreateDialogOpen(false);
    setLibraryCookie(slug);
    url.set({ library: slug });
    utils.invalidate();
  };

  // Nothing to switch between with a single library — hide entirely in the
  // main app. `?? 1` keeps it hidden while the list is still loading so the
  // switcher doesn't flash in and then vanish.
  if (hideWhenSingle && (libraries.data?.length ?? 1) <= 1) return null;

  return (
    <div className="relative" ref={ref}>
      {compact ? (
        <button
          onClick={() => setOpen((v) => !v)}
          aria-label={`Library: ${current.data?.name ?? ''} (switch)`}
          title={current.data?.name ?? 'Library'}
          className="w-11 h-11 flex items-center justify-center rounded-full
                     text-zinc-300 active:bg-zinc-800 transition"
        >
          <LibraryIcon />
        </button>
      ) : (
        <button
          onClick={() => setOpen((v) => !v)}
          className={variant === 'sidebar'
            ? `flex w-full items-center gap-2 bg-zinc-900/80 border border-zinc-800
               hover:border-zinc-700 rounded-lg px-3 py-1.5 text-sm transition`
            : `flex items-center gap-2 bg-zinc-900/80 border border-zinc-800
               hover:border-zinc-700 rounded-lg px-3 py-1.5 text-sm transition`}
        >
          <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
          <span className="text-zinc-200 truncate flex-1 text-left">{current.data?.name ?? '…'}</span>
          <svg width="10" height="10" viewBox="0 0 10 10" className="text-zinc-500 shrink-0">
            <path d="M1 3 L5 7 L9 3" stroke="currentColor" strokeWidth="1.5" fill="none" />
          </svg>
        </button>
      )}

      {open && (
        <div className={`absolute ${align === 'left' ? 'left-0' : 'right-0'} top-full mt-2
                        ${variant === 'sidebar' ? 'w-full' : 'w-64'}
                        bg-zinc-900 border border-zinc-800 rounded-lg shadow-xl py-1 z-20`}>
          <div className="px-3 py-1.5 text-[10px] uppercase tracking-wider text-zinc-500">
            Libraries
          </div>
          {libraries.data?.map((ws) => {
            const isCurrent = ws.slug === current.data?.slug;
            return (
              <button
                key={ws.slug}
                onClick={() => !isCurrent && switchTo(ws.slug)}
                className={`w-full text-left px-3 py-2 text-sm flex items-center justify-between
                            hover:bg-zinc-800 ${isCurrent ? 'text-zinc-100' : 'text-zinc-300'}`}
              >
                <span>{ws.name}</span>
                {isCurrent && (
                  <span className="text-emerald-400 text-xs">active</span>
                )}
              </button>
            );
          })}

          {allowCreate && (
            <>
              <div className="border-t border-zinc-800 my-1" />
              <button
                onClick={() => { setOpen(false); setCreateDialogOpen(true); }}
                className="w-full text-left px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              >
                + New library…
              </button>
            </>
          )}
        </div>
      )}

      {allowCreate && createDialogOpen && (
        <CreateLibraryDialog
          onCancel={() => setCreateDialogOpen(false)}
          onCreated={handleCreated}
        />
      )}
    </div>
  );
}

/** Stacked-layers glyph standing in for the library name in compact mode. */
function LibraryIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor"
         strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2 14 5 8 8 2 5 8 2Z" />
      <path d="M2.5 8 8 10.75 13.5 8M2.5 11 8 13.75 13.5 11" />
    </svg>
  );
}

'use client';

import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useCurrentUser } from '@/lib/current-user';
import { UploadAssetsCard } from '@/components/admin/UploadAssetsCard';
import { MobileReportSheet } from './MobileReportSheet';

/**
 * Mobile account menu — the round initial button in the header opens a bottom
 * sheet with who's signed in, admin shortcuts (Upload, Admin panel) and Sign
 * out / switch profile. Exists because an installed (home-screen) app has no
 * URL bar, so /admin and /login were unreachable from a phone.
 *
 * The sheets render through a portal to <body>: the button lives in the header,
 * whose backdrop-blur makes it the containing block for `position: fixed`
 * descendants, so an in-place sheet anchored to the header's bottom and opened
 * upward off the top of the screen.
 */
function ToBody({ children }: { children: ReactNode }) {
  return typeof document === 'undefined' ? null : createPortal(children, document.body);
}

export function MobileAccountButton() {
  const { user } = useCurrentUser();
  const [open, setOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  if (!user) return null;

  const isAdmin = user.role === 'admin';
  const initial = (user.name.trim()[0] ?? '?').toUpperCase();

  const signOut = async () => {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* gate still catches it */ }
    // Full reload so no per-user client state (caches, SSE) survives the switch.
    window.location.href = '/login';
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        aria-label={`Account — ${user.name}`}
        className="w-11 h-11 shrink-0 flex items-center justify-center rounded-full active:bg-zinc-900"
      >
        <span className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-semibold
                          ${isAdmin ? 'bg-emerald-900/70 text-emerald-200' : 'bg-zinc-800 text-zinc-200'}`}>
          {initial}
        </span>
      </button>

      {open && (
        <ToBody>
          <button onClick={() => setOpen(false)} aria-label="Close" className="fixed inset-0 z-40 bg-black/70" />
          <div className="fixed bottom-0 inset-x-0 z-50 bg-zinc-900 rounded-t-2xl border-t border-zinc-800
                          pb-[max(env(safe-area-inset-bottom),0.5rem)]">
            <div className="flex justify-center py-2">
              <div className="w-9 h-1 rounded-full bg-zinc-700" />
            </div>
            <div className="px-4 pb-3 flex items-center gap-3 border-b border-zinc-800">
              <span className="w-10 h-10 rounded-full bg-zinc-800 flex items-center justify-center text-base font-semibold">
                {initial}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[15px] font-medium text-zinc-100 truncate">{user.name}</div>
                <div className="text-xs text-zinc-500">{isAdmin ? 'Admin' : 'Viewer'}</div>
              </div>
              <button
                onClick={() => setOpen(false)}
                aria-label="Close"
                className="w-11 h-11 -mr-2 shrink-0 flex items-center justify-center rounded-full text-zinc-400 active:bg-zinc-800"
              >
                <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <ul className="py-1">
              {isAdmin && (
                <>
                  <SheetItem
                    label="Upload photos & videos"
                    onClick={() => { setOpen(false); setUploadOpen(true); }}
                  />
                  <SheetItem label="Admin panel" href="/admin" />
                  <SheetItem
                    label="Report to dev"
                    onClick={() => { setOpen(false); setReportOpen(true); }}
                  />
                </>
              )}
              <SheetItem label="Sign out / switch profile" onClick={signOut} danger />
            </ul>
            <div className="px-4 pt-1 pb-2 border-t border-zinc-800">
              <button
                onClick={() => setOpen(false)}
                className="w-full mt-2 py-3 rounded-xl bg-zinc-800 text-[15px] font-medium text-zinc-200 active:bg-zinc-700"
              >
                Cancel
              </button>
            </div>
          </div>
        </ToBody>
      )}

      {reportOpen && <ToBody><MobileReportSheet onClose={() => setReportOpen(false)} /></ToBody>}

      {uploadOpen && (
        <ToBody>
        <div className="fixed inset-0 z-50 bg-zinc-950 flex flex-col">
          <header className="flex items-center gap-2 px-3 pb-2 pt-[max(env(safe-area-inset-top),0.5rem)]
                             border-b border-zinc-900">
            <button
              onClick={() => setUploadOpen(false)}
              className="h-11 px-3 -ml-1 rounded-full text-sm text-zinc-300 active:bg-zinc-800"
            >
              Done
            </button>
            <div className="flex-1 text-center text-sm font-medium text-zinc-200 pr-14">Upload</div>
          </header>
          <div className="flex-1 overflow-y-auto px-4 py-4 pb-[max(env(safe-area-inset-bottom),1rem)]">
            <UploadAssetsCard />
          </div>
        </div>
        </ToBody>
      )}
    </>
  );
}

function SheetItem({
  label, onClick, href, danger = false,
}: {
  label: string;
  onClick?: () => void;
  href?: string;
  danger?: boolean;
}) {
  const cls = `w-full block px-4 py-3.5 text-[15px] text-left active:bg-zinc-800
               ${danger ? 'text-rose-300' : 'text-zinc-200'}`;
  return (
    <li>
      {href ? <a href={href} className={cls}>{label}</a> : <button onClick={onClick} className={cls}>{label}</button>}
    </li>
  );
}

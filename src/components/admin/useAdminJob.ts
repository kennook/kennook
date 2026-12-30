'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export interface AdminJobLite {
  id: number;
  command: string;
  librarySlug: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
  finishedAt: number | null;
  progress: { current?: number; total?: number; label?: string } | null;
}

/**
 * The latest job of `command` for this library, wherever it was started
 * (an admin page or the Storage run tree). Polls every 2 s while it's queued or
 * running, every 15 s otherwise; calls onFinished when a run completes or
 * reports new progress labels (e.g. more found).
 */
export function useAdminJob(command: string, librarySlug: string | null, onFinished: () => void) {
  const [job, setJob] = useState<AdminJobLite | null>(null);
  const [nonce, setNonce] = useState(0);
  const prevActive = useRef(false);
  const prevFound = useRef<string | undefined>(undefined);
  const finishedRef = useRef(onFinished);
  useEffect(() => { finishedRef.current = onFinished; }, [onFinished]);

  useEffect(() => {
    if (!librarySlug) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      let active = prevActive.current;
      try {
        const res = await fetch('/api/admin/jobs', { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json() as { jobs: AdminJobLite[] };
          const latest = data.jobs.find((j) => j.command === command && j.librarySlug === librarySlug) ?? null;
          if (stop) return;
          setJob(latest);
          active = !!latest && (latest.status === 'queued' || latest.status === 'running');
          // Refresh when a run ends, and as new duplicates turn up mid-scan.
          const found = latest?.progress?.label;
          if ((prevActive.current && !active) || (active && prevFound.current !== undefined && found !== prevFound.current)) {
            finishedRef.current();
          }
          prevFound.current = found;
          prevActive.current = active;
        }
      } catch { /* retry on the next tick */ }
      if (!stop) timer = setTimeout(poll, active ? 2000 : 15000);
    };
    void poll();
    return () => { stop = true; if (timer) clearTimeout(timer); };
  }, [command, librarySlug, nonce]);

  const poke = useCallback(() => setNonce((n) => n + 1), []);
  return { job, poke };
}


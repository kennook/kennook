'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { trpc } from '@/lib/trpc-client';

/**
 * Admin → Duplicates. Review groups found by the "Find duplicates" job and
 * merge each into the copy worth keeping. Merging copies tags, bookmarks,
 * likes, views, climax and trim onto the keeper (shifted onto its timeline
 * when the copies don't start at the same moment), then hides the others.
 * Files are never deleted, and every merge can be undone.
 */

type Match = 'same' | 'likely';

interface Item {
  uuid: string;
  kind: string;
  filename: string;
  path: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  size_bytes: number | null;
  video_bitrate: number | null;
  storage_name: string | null;
  tags: number;
  bookmarks: number;
  likes: number;
  views: number;
}
interface Pair { a: string; b: string; match: Match; reason: string; distance: number; offsetMs: number | null }
interface Group { key: string; suggestedKeeper: string; items: Item[]; pairs: Pair[] }

function shiftBetween(pairs: Pair[], from: string, to: string): number | null {
  const seen = new Set([from]);
  const q: Array<{ id: string; s: number | null }> = [{ id: from, s: 0 }];
  while (q.length) {
    const { id, s } = q.shift()!;
    if (id === to) return s;
    for (const p of pairs) {
      const next = p.a === id ? p.b : p.b === id ? p.a : null;
      if (!next || seen.has(next)) continue;
      const step = p.offsetMs == null ? null : p.a === id ? p.offsetMs : -p.offsetMs;
      seen.add(next);
      q.push({ id: next, s: s == null || step == null ? null : s + step });
    }
  }
  return null;
}

const fmtDur = (ms: number | null) => {
  if (!ms) return '';
  const t = Math.round(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};
const fmtSize = (b: number | null) => {
  if (!b) return '';
  if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(0)} MB`;
  return `${(b / 1e3).toFixed(0)} KB`;
};
// shift: t_keeper = t_item + shift.
const fmtShift = (ms: number) => {
  const s = Math.round(ms / 1000);
  if (Math.abs(s) < 1) return 'Timelines line up: bookmarks copy as-is';
  return `Timelines offset: bookmarks move ${s > 0 ? '+' : '−'}${Math.abs(s)}s on the keeper`;
};

interface ScanJob {
  id: number;
  command: string;
  librarySlug: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
  finishedAt: number | null;
  progress: { current?: number; total?: number; label?: string } | null;
}

/**
 * The latest "Find duplicates" job for this library, wherever it was started
 * (here or Storage → Duplicates step). Polls every 2 s while it's queued or
 * running, every 15 s otherwise; calls onFinished when a run completes or
 * finds more duplicates.
 */
function useScanJob(librarySlug: string | null, onFinished: () => void) {
  const [job, setJob] = useState<ScanJob | null>(null);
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
          const data = await res.json() as { jobs: ScanJob[] };
          const latest = data.jobs.find((j) => j.command === 'dedupe:scan' && j.librarySlug === librarySlug) ?? null;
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
  }, [librarySlug, nonce]);

  const poke = useCallback(() => setNonce((n) => n + 1), []);
  return { job, poke };
}

function ScanStatus({ job, unchecked, onCancel }: { job: ScanJob | null; unchecked: number | null; onCancel: (id: number) => void }) {
  const active = job && (job.status === 'queued' || job.status === 'running');
  if (active) {
    const cur = job.progress?.current ?? 0;
    const total = job.progress?.total ?? 0;
    const pct = total ? Math.min(100, Math.round((cur / total) * 100)) : 0;
    return (
      <div className="flex items-center gap-3 min-w-[320px]">
        <div className="flex-1">
          <div className="flex justify-between text-xs text-zinc-400 mb-1">
            <span>{job.status === 'queued' ? 'Waiting for other jobs to finish…' : `Checking ${cur.toLocaleString()} of ${total.toLocaleString()}`}</span>
            <span>{job.progress?.label ?? ''}</span>
          </div>
          <div className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
            <div className="h-full bg-sky-500 transition-[width] duration-500" style={{ width: `${pct}%` }} />
          </div>
        </div>
        <button onClick={() => onCancel(job.id)} className="text-xs text-zinc-400 hover:text-zinc-200">Stop</button>
      </div>
    );
  }
  const when = job?.finishedAt ? new Date(job.finishedAt).toLocaleString() : null;
  return (
    <span className="text-sm text-zinc-400">
      {job?.status === 'failed' && <span className="text-rose-300">Last scan failed{when ? ` (${when})` : ''}. </span>}
      {job?.status === 'canceled' && <>Last scan stopped{when ? ` (${when})` : ''}. </>}
      {job?.status === 'completed' && when && <>Last scan {when}. </>}
      {unchecked != null && (unchecked > 0 ? `${unchecked.toLocaleString()} items not checked yet.` : 'Every item has been checked.')}
    </span>
  );
}

export function DuplicatesReview() {
  const libs = trpc.library.list.useQuery();
  const current = trpc.library.current.useQuery();
  const [slug, setSlug] = useState<string | null>(null);
  const librarySlug = slug ?? current.data?.slug ?? null;
  const [tab, setTab] = useState<Match>('same');
  const [limit, setLimit] = useState(20);
  const [notice, setNotice] = useState<{ text: string; undo?: number[] } | null>(null);
  const [scanState, setScanState] = useState<'idle' | 'starting' | 'error'>('idle');
  const [bulk, setBulk] = useState<'idle' | 'confirm' | 'running'>('idle');

  const utils = trpc.useUtils();
  const enabled = !!librarySlug;
  const summary = trpc.dupes.summary.useQuery({ librarySlug: librarySlug ?? '' }, { enabled });
  const groups = trpc.dupes.groups.useQuery({ librarySlug: librarySlug ?? '', match: tab, limit }, { enabled });
  const recent = trpc.dupes.recentMerges.useQuery({ librarySlug: librarySlug ?? '' }, { enabled });
  const refresh = () => {
    void utils.dupes.summary.invalidate();
    void utils.dupes.groups.invalidate();
    void utils.dupes.recentMerges.invalidate();
  };
  const merge = trpc.dupes.merge.useMutation({ onSuccess: refresh });
  const dismiss = trpc.dupes.dismiss.useMutation({ onSuccess: refresh });
  const undo = trpc.dupes.undo.useMutation({ onSuccess: refresh });
  const { job: scanJob, poke } = useScanJob(librarySlug, refresh);
  const scanning = !!scanJob && (scanJob.status === 'queued' || scanJob.status === 'running');
  const cancelScan = async (id: number) => {
    try { await fetch(`/api/admin/jobs/${id}/cancel`, { method: 'POST' }); } finally { poke(); }
  };

  useEffect(() => { setLimit(20); setBulk('idle'); }, [tab, librarySlug]);

  const startScan = async () => {
    if (!librarySlug) return;
    setScanState('starting');
    try {
      const res = await fetch('/api/admin/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'dedupe:scan', args: { library: librarySlug } }),
      });
      setScanState(res.ok ? 'idle' : 'error');
    } catch {
      setScanState('error');
    }
    poke();
  };

  const doMerge = async (keeper: string, drops: string[]) => {
    const r = await merge.mutateAsync({ librarySlug: librarySlug!, keeperUuid: keeper, dropUuids: drops });
    return r.merged.map((m) => m.mergeId);
  };

  const mergeAllShown = async () => {
    const list = (groups.data?.groups ?? []) as Group[];
    setBulk('running');
    const ids: number[] = [];
    try {
      for (const g of list) {
        ids.push(...await doMerge(g.suggestedKeeper, g.items.map((i) => i.uuid).filter((u) => u !== g.suggestedKeeper)));
      }
      setNotice({ text: `Merged ${list.length} groups.`, undo: ids });
    } finally {
      setBulk('idle');
    }
  };

  const undoMany = async (ids: number[]) => {
    for (const id of ids) await undo.mutateAsync({ librarySlug: librarySlug!, mergeId: id });
    setNotice({ text: `Undid ${ids.length} merge${ids.length === 1 ? '' : 's'}.` });
  };

  const s = summary.data;
  const list = (groups.data?.groups ?? []) as Group[];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm text-zinc-400">
          Library{' '}
          <select
            value={librarySlug ?? ''}
            onChange={(e) => setSlug(e.target.value)}
            className="ml-1 bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-zinc-100"
          >
            {(libs.data ?? []).map((l) => <option key={l.slug} value={l.slug}>{l.name}</option>)}
          </select>
        </label>
        <button
          onClick={startScan}
          disabled={!librarySlug || scanState === 'starting' || scanning}
          className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-sm disabled:opacity-50"
        >
          Find duplicates
        </button>
        {scanState === 'error'
          ? <span className="text-sm text-rose-300">Couldn&apos;t start the scan.</span>
          : <ScanStatus job={scanJob} unchecked={s?.unchecked ?? null} onCancel={cancelScan} />}
      </div>

      {notice && (
        <div className="flex items-center gap-3 rounded-lg bg-emerald-950/60 ring-1 ring-emerald-800 px-3 py-2 text-sm text-emerald-200">
          <span>{notice.text}</span>
          {notice.undo && notice.undo.length > 0 && (
            <button onClick={() => { const ids = notice.undo!; setNotice(null); void undoMany(ids); }} className="underline">
              Undo
            </button>
          )}
          <button onClick={() => setNotice(null)} className="ml-auto text-emerald-400" aria-label="Dismiss">✕</button>
        </div>
      )}

      <div className="flex items-center gap-2 border-b border-zinc-800">
        {(['same', 'likely'] as const).map((m) => (
          <button
            key={m}
            onClick={() => setTab(m)}
            className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === m ? 'border-sky-500 text-zinc-100' : 'border-transparent text-zinc-400 hover:text-zinc-200'}`}
          >
            {m === 'same' ? 'Same content' : 'Needs a look'}
            {s && <span className="ml-1.5 text-zinc-500">{m === 'same' ? s.same : s.likely}</span>}
          </button>
        ))}
        {tab === 'same' && list.length > 1 && (
          <div className="ml-auto flex items-center gap-2 pb-1">
            {bulk === 'confirm' ? (
              <>
                <span className="text-sm text-zinc-300">Merge all {list.length} groups shown into their suggested keeper?</span>
                <button onClick={mergeAllShown} className="px-3 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white text-sm">Merge {list.length}</button>
                <button onClick={() => setBulk('idle')} className="px-2 py-1 text-sm text-zinc-400">Cancel</button>
              </>
            ) : (
              <button
                onClick={() => setBulk('confirm')}
                disabled={bulk === 'running'}
                className="px-3 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-sm text-zinc-200 disabled:opacity-50"
              >
                {bulk === 'running' ? 'Merging…' : `Merge all ${list.length} shown`}
              </button>
            )}
          </div>
        )}
      </div>

      <p className="text-sm text-zinc-500">
        {tab === 'same'
          ? 'Matching frames or pixels confirm these are the same photo or video (a different resolution, encode, crop or name).'
          : 'These look very alike but couldn’t be confirmed pixel by pixel (edits, filters, different cuts). Check before merging.'}
        {' '}Merging moves everyone&apos;s tags, bookmarks, likes, views, climax and trim onto the copy you keep and hides the rest. Files stay on disk, and you can undo.
      </p>

      {groups.isLoading && <p className="text-zinc-500 text-sm">Loading…</p>}
      {!groups.isLoading && list.length === 0 && (
        <p className="text-zinc-500 text-sm">Nothing here{s && s.unchecked > 0 ? ' yet: run Find duplicates first.' : '.'}</p>
      )}

      <div className="space-y-4">
        {list.map((g) => (
          <GroupCard
            key={g.key}
            group={g}
            librarySlug={librarySlug!}
            busy={merge.isPending || dismiss.isPending || bulk === 'running'}
            onMerge={async (keeper, drops) => {
              const ids = await doMerge(keeper, drops);
              setNotice({ text: `Merged ${drops.length} into the keeper.`, undo: ids });
            }}
            onDismiss={(only) => dismiss.mutate({ librarySlug: librarySlug!, uuids: g.items.map((i) => i.uuid), only })}
          />
        ))}
      </div>

      {groups.data && groups.data.total > list.length && (
        <button onClick={() => setLimit((l) => Math.min(100, l + 20))} className="px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-sm text-zinc-200">
          Show more ({groups.data.total - list.length} more groups)
        </button>
      )}

      {(recent.data?.length ?? 0) > 0 && (
        <details className="rounded-lg ring-1 ring-zinc-800 px-3 py-2">
          <summary className="text-sm text-zinc-300 cursor-pointer">Recent merges ({recent.data!.length})</summary>
          <ul className="mt-2 space-y-1">
            {recent.data!.map((m) => (
              <li key={m.id} className="flex items-center gap-2 text-sm text-zinc-400">
                <span className="truncate">{m.dropped_name} → {m.keeper_name}</span>
                <span className="text-zinc-600 shrink-0">{new Date(m.created_at).toLocaleString()}</span>
                <button
                  onClick={() => undo.mutate({ librarySlug: librarySlug!, mergeId: m.id })}
                  disabled={undo.isPending}
                  className="ml-auto shrink-0 text-sky-400 hover:text-sky-300 disabled:opacity-50"
                >
                  Undo
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function GroupCard({ group, librarySlug, busy, onMerge, onDismiss }: {
  group: Group;
  librarySlug: string;
  busy: boolean;
  onMerge: (keeper: string, drops: string[]) => Promise<void>;
  onDismiss: (only?: string) => void;
}) {
  const [keeper, setKeeper] = useState(group.suggestedKeeper);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const drops = group.items.map((i) => i.uuid).filter((u) => u !== keeper && !excluded.has(u));
  const reasons = useMemo(() => [...new Set(group.pairs.map((p) => p.reason))].join(', '), [group.pairs]);

  return (
    <div className="rounded-xl ring-1 ring-zinc-800 bg-zinc-900/40 p-3">
      <div className="flex items-center gap-2 mb-3 text-xs text-zinc-500">
        <span className="uppercase tracking-wide">{group.items[0]?.kind}</span>
        <span>·</span>
        <span>{reasons}</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        {group.items.map((it) => {
          const isKeeper = it.uuid === keeper;
          const shift = isKeeper ? 0 : shiftBetween(group.pairs, it.uuid, keeper);
          const off = excluded.has(it.uuid);
          return (
            <div
              key={it.uuid}
              className={`rounded-lg overflow-hidden ring-2 ${isKeeper ? 'ring-emerald-500' : off ? 'ring-zinc-800 opacity-50' : 'ring-zinc-700'}`}
            >
              <Preview item={it} librarySlug={librarySlug} />
              <div className="p-2 space-y-1 text-xs">
                <div className="text-zinc-200 truncate" title={it.filename}>{it.filename}</div>
                <div className="text-zinc-400">
                  {[it.width && it.height ? `${it.width}×${it.height}` : '', fmtDur(it.duration_ms), fmtSize(it.size_bytes),
                    it.video_bitrate ? `${Math.round(it.video_bitrate / 1000)} kb/s` : ''].filter(Boolean).join(' · ')}
                </div>
                <div className="text-zinc-500 truncate" title={it.path}>{it.storage_name ? `${it.storage_name}: ` : ''}{it.path}</div>
                <div className="text-zinc-500">
                  {it.tags} tags · {it.bookmarks} bookmarks · {it.likes} likes · {it.views} views
                </div>
                {it.kind === 'video' && !isKeeper && (
                  <div className={shift == null ? 'text-amber-300' : 'text-zinc-500'}>
                    {shift == null ? "Couldn't line up the timelines: bookmarks copy unshifted" : fmtShift(shift)}
                  </div>
                )}
                <div className="flex items-center gap-3 pt-1">
                  <label className="flex items-center gap-1 text-zinc-300">
                    <input type="radio" checked={isKeeper} onChange={() => setKeeper(it.uuid)} />
                    Keep
                    {it.uuid === group.suggestedKeeper && <span className="text-emerald-400">(best)</span>}
                  </label>
                  {!isKeeper && (
                    <button
                      onClick={() => setExcluded((s) => { const n = new Set(s); if (n.has(it.uuid)) n.delete(it.uuid); else n.add(it.uuid); return n; })}
                      className="text-zinc-400 hover:text-zinc-200"
                    >
                      {off ? 'Include' : 'Skip'}
                    </button>
                  )}
                  <button
                    onClick={() => onDismiss(it.uuid)}
                    disabled={busy}
                    className="ml-auto text-zinc-500 hover:text-zinc-300 disabled:opacity-50"
                    title="This one isn't a copy of the others"
                  >
                    Not a duplicate
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-2 mt-3">
        <button
          onClick={() => void onMerge(keeper, drops)}
          disabled={busy || drops.length === 0}
          className="px-3 py-1.5 rounded bg-emerald-700 hover:bg-emerald-600 text-white text-sm disabled:opacity-50"
        >
          Merge {drops.length} into keeper
        </button>
        <button
          onClick={() => onDismiss()}
          disabled={busy}
          className="px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-sm disabled:opacity-50"
        >
          Not duplicates
        </button>
      </div>
    </div>
  );
}

function Preview({ item, librarySlug }: { item: Item; librarySlug: string }) {
  const [play, setPlay] = useState(false);
  const q = `?lib=${encodeURIComponent(librarySlug)}`;
  const thumb = `/api/thumbnails/${encodeURIComponent(item.uuid)}${q}`;
  if (item.kind === 'video' && play) {
    return <video src={`/api/media/${encodeURIComponent(item.uuid)}${q}`} controls autoPlay muted className="w-full aspect-video bg-black" />;
  }
  return (
    <button
      onClick={() => (item.kind === 'video' ? setPlay(true) : window.open(`/api/media/${encodeURIComponent(item.uuid)}${q}`, '_blank'))}
      className="block w-full aspect-video bg-black"
      title={item.kind === 'video' ? 'Play here' : 'Open full size'}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={thumb} alt="" loading="lazy" className="w-full h-full object-contain" />
    </button>
  );
}

'use client';

import { useEffect, useState } from 'react';
import { trpc } from '@/lib/trpc-client';
import { useAdminJob, type AdminJobLite } from './useAdminJob';

/**
 * Admin → Video health. Videos that fail to play are diagnosed automatically
 * (server/video-health/triage.ts): temporary errors clear themselves,
 * unplayable files are excluded, fixable ones are repaired (toggle). This page
 * shows only what's left for a person, plus the history (excluded, repaired).
 *
 * Bulk actions apply to the checked rows only — nothing acts on "everything"
 * implicitly. The header checkbox selects the loaded rows; "Select all N"
 * extends it to the whole tab.
 */

type Tab = 'review' | 'excluded' | 'repaired';

const TABS: Array<{ id: Tab; label: string; blurb: string }> = [
  { id: 'review', label: 'Needs review', blurb: 'Videos the automatic check couldn’t settle: not diagnosed yet, fixable but not repaired, or unplayable. Watch one to judge for yourself: if it plays, mark it fine.' },
  { id: 'excluded', label: 'Excluded', blurb: 'Hidden after failing to play. Files stay on disk. Restore brings them back with a clean slate.' },
  { id: 'repaired', label: 'Repaired', blurb: 'Videos KenNook rewrote so they play. The original is kept in .kennook-originals on the same drive; Restore original swaps it back.' },
];

const STATUS_TONE: Record<string, string> = {
  ok: 'bg-emerald-900/60 text-emerald-200',
  damaged: 'bg-amber-900/60 text-amber-200',
  truncated: 'bg-amber-900/60 text-amber-200',
  unsupported: 'bg-sky-900/60 text-sky-200',
  broken: 'bg-rose-900/60 text-rose-200',
  missing: 'bg-rose-900/60 text-rose-200',
};
const STATUS_LABEL: Record<string, string> = {
  ok: 'plays fine', damaged: 'damaged · fixable', truncated: 'incomplete · fixable', unsupported: 'unsupported format · fixable', broken: 'unplayable', missing: 'file missing',
};

const fmtDur = (ms: number | null) => {
  if (!ms) return '';
  const t = Math.round(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};
const fmtSize = (b: number | null) => (!b ? '' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

interface Confirm { title: string; body: string[]; action: string; tone: 'danger' | 'normal'; run: () => Promise<void> }

export function VideoHealth() {
  const libs = trpc.library.list.useQuery();
  const current = trpc.library.current.useQuery();
  const [slug, setSlug] = useState<string | null>(null);
  const librarySlug = slug ?? current.data?.slug ?? null;
  const [tab, setTab] = useState<Tab>('review');
  const [limit, setLimit] = useState(100);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);

  const enabled = !!librarySlug;
  const q = { librarySlug: librarySlug ?? '' };
  const utils = trpc.useUtils();
  const summary = trpc.health.summary.useQuery(q, { enabled });
  const list = trpc.health.list.useQuery({ ...q, tab, limit }, { enabled });
  const config = trpc.config.list.useQuery();
  const setConfig = trpc.config.set.useMutation({ onSuccess: () => void utils.config.list.invalidate() });
  const autoRepair = config.data?.find((c) => c.key === 'videoHealth.autoRepair')?.value ?? true;
  const refresh = () => { void utils.health.invalidate(); };
  const markFine = trpc.health.markFine.useMutation({ onSuccess: refresh });
  const exclude = trpc.health.exclude.useMutation({ onSuccess: refresh });
  const restore = trpc.health.restore.useMutation({ onSuccess: refresh });
  const restoreOrig = trpc.health.restoreOriginal.useMutation({ onSuccess: refresh });
  const checkJob = useAdminJob('health:check', librarySlug, refresh);
  const repairJob = useAdminJob('health:repair', librarySlug, refresh);
  const busy = isActive(checkJob.job) || isActive(repairJob.job);

  // Open on the first tab that has anything in it, once.
  const [autoTab, setAutoTab] = useState(true);
  useEffect(() => {
    if (!autoTab || !summary.data) return;
    const first = TABS.find((t) => summary.data![t.id] > 0);
    if (first) setTab(first.id);
    setAutoTab(false);
  }, [summary.data, autoTab]);
  useEffect(() => { setSelected(new Set()); setLimit(100); setPlaying(null); }, [tab, librarySlug]);

  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;
  const unchecked = summary.data?.unchecked ?? 0;
  const ids = [...selected];
  const n = ids.length;
  const allLoadedSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const someSelected = n > 0 && !allLoadedSelected;

  const enqueue = async (command: 'health:check' | 'health:repair', args: Record<string, string>) => {
    const res = await fetch('/api/admin/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command, args: { library: librarySlug!, ...args } }),
    });
    if (!res.ok) throw new Error(await res.text().catch(() => 'Could not start the job'));
    (command === 'health:check' ? checkJob : repairJob).poke();
  };

  const confirmCheck = (list: number[]): Confirm => ({
    title: `Diagnose ${plural(list.length, 'video')}?`,
    body: ['Decodes samples from each file to find out why it won’t play. Read-only; about a second per video.',
      'Files that turn out fine are cleared and unplayable ones excluded. ' + (autoRepair
        ? 'Fixable ones are then repaired in the background (re-encoding can take minutes per video).'
        : 'Fixable ones stay here for you to repair.')],
    action: 'Diagnose', tone: 'normal',
    run: async () => { await enqueue('health:check', { ids: list.join(',') }); setNotice('Diagnosis started.'); },
  });
  const confirmFine = (list: number[]): Confirm => ({
    title: list.length === 1 ? 'Mark this video as playing fine?' : `Mark ${plural(list.length, 'video')} as playing fine?`,
    body: ['Clears the failure count and the diagnosis' + (tab === 'excluded' ? ', and brings it back everywhere.' : '.'),
      'If it fails to play again, KenNook checks it again automatically.'],
    action: 'Plays fine', tone: 'normal',
    run: async () => { const r = await markFine.mutateAsync({ ...q, ids: list }); setNotice(`Marked ${plural(r.changed, 'video')} as fine.`); },
  });

  const actions: Array<{ label: string; show: boolean; heavy?: boolean; confirm: () => Confirm }> = [
    { label: 'Diagnose', show: tab === 'review', heavy: true, confirm: () => confirmCheck(ids) },
    {
      label: 'Repair', show: tab === 'review', heavy: true,
      confirm: () => ({
        title: `Repair ${plural(n, 'video')}?`,
        body: [
          'Incomplete files are rewrapped losslessly (seconds each); damaged or unsupported ones are re-encoded to H.264 (minutes each, CPU-heavy). Videos that can’t be repaired are skipped.',
          'Each repaired file is checked before it replaces the original. Originals move to .kennook-originals on the same drive, and Restore original puts them back.',
        ],
        action: 'Repair', tone: 'normal',
        run: async () => { await enqueue('health:repair', { ids: ids.join(',') }); setNotice('Repair started.'); },
      }),
    },
    { label: 'Plays fine', show: tab !== 'repaired', confirm: () => confirmFine(ids) },
    {
      label: 'Exclude', show: tab === 'review',
      confirm: () => ({
        title: `Exclude ${plural(n, 'video')}?`,
        body: ['They disappear from every view and search. Files stay on disk, and you can restore them from the Excluded tab.'],
        action: 'Exclude', tone: 'danger',
        run: async () => { await exclude.mutateAsync({ ...q, ids }); setNotice(`Excluded ${plural(n, 'video')}.`); },
      }),
    },
    {
      label: 'Restore', show: tab === 'excluded',
      confirm: () => ({
        title: `Restore ${plural(n, 'video')}?`,
        body: ['They come back everywhere with their failure count reset. The diagnosis is kept.'],
        action: 'Restore', tone: 'normal',
        run: async () => { const r = await restore.mutateAsync({ ...q, ids }); setNotice(`Restored ${plural(r.changed, 'video')}.`); },
      }),
    },
  ];

  const toggle = (id: number) => setSelected((s) => { const x = new Set(s); if (x.has(id)) x.delete(id); else x.add(id); return x; });
  const toggleAll = () => setSelected(allLoadedSelected ? new Set() : new Set(rows.map((r) => r.id)));
  const selectEverything = async () => setSelected(new Set(await utils.health.ids.fetch({ ...q, tab })));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <label className="text-sm text-zinc-400">
          Library{' '}
          <select
            value={librarySlug ?? ''}
            onChange={(e) => { setSlug(e.target.value); setAutoTab(true); }}
            className="ml-1 bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-zinc-100"
          >
            {(libs.data ?? []).map((l) => <option key={l.slug} value={l.slug}>{l.name}</option>)}
          </select>
        </label>
        <JobLine job={checkJob.job} verb="Diagnosing" onStop={(id) => void cancel(id, checkJob.poke)} />
        <JobLine job={repairJob.job} verb="Repairing" onStop={(id) => void cancel(id, repairJob.poke)} />
      </div>

      <div className="rounded-lg bg-zinc-900/60 ring-1 ring-zinc-800 px-4 py-3 text-sm text-zinc-400 space-y-2">
        <p>
          When a video fails to play, the player skips it and KenNook diagnoses the file right away.
          Temporary errors are cleared and unplayable files are excluded on their own.
        </p>
        <label className="flex items-center gap-2 text-zinc-300">
          <input
            type="checkbox"
            checked={autoRepair}
            disabled={!config.data || setConfig.isPending}
            onChange={(e) => setConfig.mutate({ key: 'videoHealth.autoRepair', value: e.target.checked })}
          />
          Repair fixable videos automatically
          <span className="text-zinc-500">(originals are kept and can be restored)</span>
        </label>
      </div>

      {unchecked > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg bg-amber-950/40 ring-1 ring-amber-900 px-4 py-2.5 text-sm text-amber-200">
          <span>{plural(unchecked, 'video')} failed before automatic diagnosis existed (or while a drive was offline).</span>
          <button
            onClick={async () => setConfirm(confirmCheck(await utils.health.ids.fetch({ ...q, tab: 'unchecked' })))}
            disabled={busy}
            className="ml-auto px-3 py-1 rounded bg-amber-800/70 hover:bg-amber-700/70 text-amber-50 disabled:opacity-50"
          >
            Diagnose {unchecked}
          </button>
        </div>
      )}

      {notice && (
        <div className="flex items-center gap-3 rounded-lg bg-emerald-950/60 ring-1 ring-emerald-800 px-3 py-2 text-sm text-emerald-200">
          <span>{notice}</span>
          <button onClick={() => setNotice(null)} className="ml-auto text-emerald-400" aria-label="Dismiss">✕</button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1 border-b border-zinc-800">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === t.id ? 'border-sky-500 text-zinc-100' : 'border-transparent text-zinc-400 hover:text-zinc-200'}`}
          >
            {t.label}
            {summary.data && <span className="ml-1.5 text-zinc-500">{summary.data[t.id]}</span>}
          </button>
        ))}
      </div>

      <p className="text-sm text-zinc-500">{TABS.find((t) => t.id === tab)?.blurb}</p>

      {list.isLoading && <p className="text-sm text-zinc-500">Loading…</p>}
      {!list.isLoading && total === 0 && <p className="text-sm text-zinc-500">Nothing here.</p>}

      {rows.length > 0 && (
        <div className="rounded-xl ring-1 ring-zinc-800 divide-y divide-zinc-800">
          {tab !== 'repaired' && (
            <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 px-3 py-2 bg-zinc-950/95 rounded-t-xl">
              <label className="flex items-center gap-2 text-sm text-zinc-300 mr-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={allLoadedSelected}
                  ref={(el) => { if (el) el.indeterminate = someSelected; }}
                  onChange={toggleAll}
                  aria-label={allLoadedSelected ? 'Uncheck all' : 'Check all'}
                />
                {n ? `${n} selected` : 'Select all'}
              </label>
              {allLoadedSelected && total > rows.length && n < total && (
                <button onClick={() => void selectEverything()} className="text-sm text-sky-400 hover:text-sky-300 mr-2">
                  Select all {total}
                </button>
              )}
              {actions.filter((a) => a.show).map((a) => (
                <button
                  key={a.label}
                  onClick={() => setConfirm(a.confirm())}
                  disabled={!n || (busy && a.heavy)}
                  title={!n ? 'Check some videos first' : undefined}
                  className="px-3 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-sm text-zinc-200 disabled:opacity-40 disabled:hover:bg-zinc-800"
                >
                  {a.label}
                </button>
              ))}
              {n > 0 && (
                <button onClick={() => setSelected(new Set())} className="ml-auto px-2 py-1 text-sm text-zinc-400 hover:text-zinc-200">Uncheck all</button>
              )}
            </div>
          )}
          {rows.map((r) => (
            <div key={r.id} className="px-3 py-2">
              <div className="flex items-center gap-3">
                {tab !== 'repaired' && (
                  <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.filename}`} />
                )}
                <button
                  onClick={() => setPlaying((p) => (p === r.uuid ? null : r.uuid))}
                  className="shrink-0 w-24 aspect-video bg-black rounded overflow-hidden"
                  title="Watch here"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`/api/thumbnails/${encodeURIComponent(r.uuid)}?lib=${encodeURIComponent(librarySlug ?? '')}`} alt="" loading="lazy" className="w-full h-full object-cover" />
                </button>
                <div className="min-w-0 flex-1 text-xs space-y-0.5">
                  <div className="text-sm text-zinc-200 truncate" title={r.path}>{r.filename}</div>
                  <div className="text-zinc-500 truncate">
                    {[r.storage_name, fmtDur(r.duration_ms), fmtSize(r.size_bytes), r.width && r.height ? `${r.width}×${r.height}` : ''].filter(Boolean).join(' · ')}
                  </div>
                  <div className="flex items-center gap-2">
                    {r.health_status && (
                      <span className={`px-1.5 py-0.5 rounded ${STATUS_TONE[r.health_status] ?? 'bg-zinc-800 text-zinc-300'}`}>
                        {STATUS_LABEL[r.health_status] ?? r.health_status}
                      </span>
                    )}
                    <span className="text-zinc-400">{r.health_detail ?? 'Not diagnosed yet'}</span>
                  </div>
                </div>
                <div className="shrink-0 text-right text-xs text-zinc-500">
                  {r.fail_count > 0 && <div>{r.fail_count} failed play{r.fail_count === 1 ? '' : 's'}</div>}
                  {r.health_checked_at && <div>checked {new Date(r.health_checked_at).toLocaleDateString()}</div>}
                </div>
                {tab === 'repaired' ? (
                  <button
                    onClick={() => setConfirm({
                      title: 'Restore the original file?',
                      body: ['The repaired copy is deleted and the original goes back in its place, with its old problems.'],
                      action: 'Restore original', tone: 'danger',
                      run: async () => { await restoreOrig.mutateAsync({ ...q, id: r.id }); setNotice('Original restored.'); },
                    })}
                    className="shrink-0 px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
                  >
                    Restore original
                  </button>
                ) : (
                  <button
                    onClick={() => setConfirm(confirmFine([r.id]))}
                    className="shrink-0 px-2 py-1 rounded bg-zinc-800 hover:bg-emerald-900/60 text-xs text-zinc-200"
                    title="You watched it and it plays: clear its errors"
                  >
                    Plays fine
                  </button>
                )}
              </div>
              {playing === r.uuid && (
                <video
                  src={`/api/media/${encodeURIComponent(r.uuid)}?lib=${encodeURIComponent(librarySlug ?? '')}`}
                  controls autoPlay muted
                  className="mt-2 w-full max-w-xl aspect-video bg-black rounded"
                />
              )}
            </div>
          ))}
        </div>
      )}
      {total > rows.length && (
        <button onClick={() => setLimit((l) => Math.min(500, l + 100))} className="px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-sm text-zinc-200">
          Show more ({total - rows.length} more)
        </button>
      )}

      {confirm && (
        <ConfirmDialog
          c={confirm}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const c = confirm;
            setConfirm(null);
            try { await c.run(); setSelected(new Set()); } catch (e) { setNotice(e instanceof Error ? e.message : String(e)); }
          }}
        />
      )}
    </div>
  );
}

function isActive(job: AdminJobLite | null) {
  return !!job && (job.status === 'queued' || job.status === 'running');
}

async function cancel(id: number, poke: () => void) {
  try { await fetch(`/api/admin/jobs/${id}/cancel`, { method: 'POST' }); } finally { poke(); }
}

function JobLine({ job, verb, onStop }: { job: AdminJobLite | null; verb: string; onStop: (id: number) => void }) {
  if (!isActive(job)) return null;
  const cur = job!.progress?.current ?? 0;
  const total = job!.progress?.total ?? 0;
  const pct = total ? Math.min(100, Math.round((cur / total) * 100)) : 0;
  return (
    <div className="flex items-center gap-3 min-w-[300px]">
      <div className="flex-1">
        <div className="flex justify-between text-xs text-zinc-400 mb-1 gap-3">
          <span>{job!.status === 'queued' ? 'Waiting for other jobs…' : `${verb} ${Math.floor(cur).toLocaleString()} of ${total.toLocaleString()}`}</span>
          <span className="truncate">{job!.progress?.label ?? ''}</span>
        </div>
        <div className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
          <div className="h-full bg-sky-500 transition-[width] duration-500" style={{ width: `${pct}%` }} />
        </div>
      </div>
      <button onClick={() => onStop(job!.id)} className="text-xs text-zinc-400 hover:text-zinc-200">Stop</button>
    </div>
  );
}

function ConfirmDialog({ c, onCancel, onConfirm }: { c: Confirm; onCancel: () => void; onConfirm: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onCancel}>
      <div role="dialog" aria-modal="true" aria-labelledby="vh-confirm" onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-xl bg-zinc-900 ring-1 ring-zinc-700 p-5 space-y-4">
        <h2 id="vh-confirm" className="text-lg font-semibold text-zinc-100">{c.title}</h2>
        <ul className="text-sm text-zinc-300 space-y-1.5 list-disc pl-5">
          {c.body.map((b) => <li key={b}>{b}</li>)}
        </ul>
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onCancel} className="px-3 py-1.5 rounded text-sm text-zinc-300 hover:bg-zinc-800">Cancel</button>
          <button onClick={onConfirm} autoFocus
            className={`px-3 py-1.5 rounded text-sm text-white ${c.tone === 'danger' ? 'bg-rose-700 hover:bg-rose-600' : 'bg-emerald-700 hover:bg-emerald-600'}`}>
            {c.action}
          </button>
        </div>
      </div>
    </div>
  );
}

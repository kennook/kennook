'use client';

import { useEffect, useState } from 'react';
import { trpc } from '@/lib/trpc-client';
import { useAdminJob, type AdminJobLite } from './useAdminJob';

/**
 * Admin → Video health. Videos that failed to play, sorted by what the health
 * check found, with the fix that applies to each group.
 */

type Tab = 'unchecked' | 'repair' | 'unplayable' | 'transient' | 'excluded' | 'repaired';

const TABS: Array<{ id: Tab; label: string; blurb: string }> = [
  { id: 'unchecked', label: 'Not checked yet', blurb: 'Failed to play at least once but not diagnosed yet. Run a check to sort them.' },
  { id: 'repair', label: 'Can be repaired', blurb: 'Incomplete downloads get a lossless rewrap (plays cleanly up to where the data ends); damaged or unsupported videos get re-encoded. The original is kept in .kennook-originals on the same drive and can be restored.' },
  { id: 'unplayable', label: 'Unplayable', blurb: 'Nothing decodes, or the file is gone. Nothing to repair. Broken files are excluded automatically when they fail to play.' },
  { id: 'transient', label: 'File is fine', blurb: 'These decode cleanly start to end, so the failures were transient (network, a server restart, a sleeping drive). Clearing resets their failure count.' },
  { id: 'excluded', label: 'Excluded', blurb: 'Hidden after failing to play. Restore brings them back with a clean slate.' },
  { id: 'repaired', label: 'Repaired', blurb: 'Videos KenNook repaired. Restore original swaps the original file back.' },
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
  ok: 'plays fine', damaged: 'damaged', truncated: 'incomplete', unsupported: 'unsupported format', broken: 'broken', missing: 'missing',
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

interface Confirm { title: string; body: string[]; action: string; tone: 'danger' | 'normal'; run: () => Promise<void> }

export function VideoHealth() {
  const libs = trpc.library.list.useQuery();
  const current = trpc.library.current.useQuery();
  const [slug, setSlug] = useState<string | null>(null);
  const librarySlug = slug ?? current.data?.slug ?? null;
  const [tab, setTab] = useState<Tab>('unchecked');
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
  const refresh = () => { void utils.health.invalidate(); };
  const clear = trpc.health.clearErrors.useMutation({ onSuccess: refresh });
  const exclude = trpc.health.exclude.useMutation({ onSuccess: refresh });
  const restore = trpc.health.restore.useMutation({ onSuccess: refresh });
  const restoreOrig = trpc.health.restoreOriginal.useMutation({ onSuccess: refresh });
  const checkJob = useAdminJob('health:check', librarySlug, refresh);
  const repairJob = useAdminJob('health:repair', librarySlug, refresh);
  const busy = isActive(checkJob.job) || isActive(repairJob.job);

  // Auto-select the first tab that has anything in it, once.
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
  const allIds = async () => utils.health.ids.fetch({ ...q, tab });
  const target = async () => (selected.size ? [...selected] : await allIds());
  const scopeLabel = (n: number) => (selected.size ? `${n} selected` : `all ${n}`);

  const enqueue = async (command: 'health:check' | 'health:repair', args: Record<string, string>) => {
    const res = await fetch('/api/admin/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command, args: { library: librarySlug!, ...args } }),
    });
    if (!res.ok) throw new Error(await res.text().catch(() => 'Could not start the job'));
    (command === 'health:check' ? checkJob : repairJob).poke();
  };

  const n = selected.size || total;
  const actions: Array<{ label: string; show: boolean; confirm: () => Confirm }> = [
    {
      label: tab === 'unchecked' ? `Check ${scopeLabel(n)}` : `Re-check ${scopeLabel(n)}`,
      show: tab !== 'repaired',
      confirm: () => ({
        title: `Check ${n} video${n === 1 ? '' : 's'}?`,
        body: ['Decodes samples from each file to find out why it won’t play. Read-only; about a second per video.'],
        action: 'Check', tone: 'normal',
        run: async () => { await enqueue('health:check', { ids: (await target()).join(',') }); setNotice('Check started.'); },
      }),
    },
    {
      label: `Repair ${scopeLabel(n)}`,
      show: tab === 'repair',
      confirm: () => ({
        title: `Repair ${n} video${n === 1 ? '' : 's'}?`,
        body: [
          'Incomplete files are rewrapped losslessly (seconds each); damaged or unsupported ones are re-encoded to H.264 (minutes each, CPU-heavy).',
          'Each repaired file is checked before it replaces the original. Originals move to .kennook-originals on the same drive, and Restore original puts them back.',
          'Needs free space on the drive about the size of each file.',
        ],
        action: 'Repair', tone: 'normal',
        run: async () => { await enqueue('health:repair', { ids: (await target()).join(',') }); setNotice('Repair started.'); },
      }),
    },
    {
      label: `Clear errors (${scopeLabel(n)})`,
      show: tab === 'transient',
      confirm: () => ({
        title: `Clear errors on ${n} video${n === 1 ? '' : 's'}?`,
        body: ['Their files decode cleanly, so this just resets the failure count.'],
        action: 'Clear', tone: 'normal',
        run: async () => { const r = await clear.mutateAsync({ ...q, ids: await target() }); setNotice(`Cleared ${r.changed}.`); },
      }),
    },
    {
      label: `Exclude ${scopeLabel(n)}`,
      show: tab === 'repair' || tab === 'unplayable' || tab === 'unchecked',
      confirm: () => ({
        title: `Exclude ${n} video${n === 1 ? '' : 's'}?`,
        body: ['They disappear from every view and search. Files stay on disk, and you can restore them from the Excluded tab.'],
        action: 'Exclude', tone: 'danger',
        run: async () => { await exclude.mutateAsync({ ...q, ids: await target() }); setNotice(`Excluded ${n}.`); },
      }),
    },
    {
      label: `Restore ${scopeLabel(n)}`,
      show: tab === 'excluded',
      confirm: () => ({
        title: `Restore ${n} video${n === 1 ? '' : 's'}?`,
        body: ['They come back everywhere with their failure count reset.'],
        action: 'Restore', tone: 'normal',
        run: async () => { const r = await restore.mutateAsync({ ...q, ids: await target() }); setNotice(`Restored ${r.changed}.`); },
      }),
    },
  ];

  const toggle = (id: number) => setSelected((s) => { const x = new Set(s); if (x.has(id)) x.delete(id); else x.add(id); return x; });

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
        <JobLine job={checkJob.job} verb="Checking" onStop={(id) => void cancel(id, checkJob.poke)} />
        <JobLine job={repairJob.job} verb="Repairing" onStop={(id) => void cancel(id, repairJob.poke)} />
      </div>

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

      {total > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {actions.filter((a) => a.show).map((a) => (
            <button
              key={a.label}
              onClick={() => setConfirm(a.confirm())}
              disabled={busy && (a.label.startsWith('Repair') || a.label.includes('heck'))}
              className="px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-sm text-zinc-200 disabled:opacity-50"
            >
              {a.label}
            </button>
          ))}
          {selected.size > 0 && (
            <button onClick={() => setSelected(new Set())} className="px-2 py-1.5 text-sm text-zinc-400 hover:text-zinc-200">Clear selection</button>
          )}
        </div>
      )}

      {list.isLoading && <p className="text-sm text-zinc-500">Loading…</p>}
      {!list.isLoading && total === 0 && <p className="text-sm text-zinc-500">Nothing here.</p>}

      {rows.length > 0 && (
        <div className="rounded-xl ring-1 ring-zinc-800 divide-y divide-zinc-800">
          {rows.map((r) => (
            <div key={r.id} className="px-3 py-2">
              <div className="flex items-center gap-3">
                <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.filename}`} />
                <button
                  onClick={() => setPlaying((p) => (p === r.uuid ? null : r.uuid))}
                  className="shrink-0 w-24 aspect-video bg-black rounded overflow-hidden"
                  title="Play here"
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
                    <span className="text-zinc-400">{r.health_detail ?? 'Not checked yet'}</span>
                  </div>
                </div>
                <div className="shrink-0 text-right text-xs text-zinc-500">
                  <div>{r.fail_count} failed play{r.fail_count === 1 ? '' : 's'}</div>
                  {r.health_checked_at && <div>checked {new Date(r.health_checked_at).toLocaleDateString()}</div>}
                </div>
                {tab === 'repaired' && (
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

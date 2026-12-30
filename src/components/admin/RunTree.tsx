'use client';

/**
 * Hierarchical run tree for one drive (AWS Step-Functions-style). Renders the
 * pipeline — Index → Backfill → Enrich — as a tree of nodes, each showing its
 * pending count + ETA, a short description, and a LIVE status from this drive's
 * jobs.
 *
 * The operator drives it with checkboxes: each step (and each group) has one,
 * and the always-visible "Run selected" buttons enqueue exactly the checked set.
 * The per-row / per-group "Run" button is revealed on hover — it runs that one
 * node on its own. Steps can be dragged to reorder priority within a group, and
 * groups can be dragged to reorder the phases; that custom order + the checkbox
 * selection persist server-side (so it's the same on every device you admin
 * from). Hard dependencies are always honored at run time regardless of the
 * order you set — the server topologically sorts the selection before enqueuing.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminJobRow } from '@/server/admin/job-store';
import { trpc } from '@/lib/trpc-client';

interface Estimate {
  command: string;
  label: string;
  category: string;
  speed: 'fast' | 'medium' | 'slow' | 'very-slow' | null;
  pendingCount: number | null;
  etaSeconds: number | null;
}

interface Group { label: string; runCommand: string; steps: string[]; }

const GROUPS: Group[] = [
  { label: 'Index', runCommand: 'indexer', steps: ['indexer'] },
  { label: 'Backfill', runCommand: 'backfill:all', steps: ['backfill:vectors', 'backfill:previews', 'backfill:views'] },
  {
    label: 'Enrich', runCommand: 'enrich:all',
    steps: ['enrich:text', 'enrich:video-text', 'enrich:transcript', 'enrich:transcript-tags', 'enrich:scrub', 'enrich:faces', 'enrich:sensitive', 'enrich:people'],
  },
  { label: 'Duplicates', runCommand: 'dedupe:scan', steps: ['dedupe:scan'] },
];
// Commands whose pipeline includes an indexer pass need the drive's root path.
const NEEDS_PATH = new Set(['indexer', 'setup']);

const SHORT: Record<string, string> = {
  'indexer': 'Index',
  'backfill:vectors': 'Vectors', 'backfill:previews': 'Previews', 'backfill:views': 'Views',
  'enrich:text': 'Text (VLM)', 'enrich:video-text': 'Video text (OCR)', 'enrich:transcript': 'Transcript',
  'enrich:transcript-tags': 'Transcript tags', 'enrich:scrub': 'Scrub previews',
  'enrich:faces': 'Faces', 'enrich:sensitive': 'Sensitive', 'enrich:people': 'People (cluster)',
  'dedupe:scan': 'Find duplicates',
};

// One-line "what does this do" blurbs — surfaced under each step so the pipeline
// is legible without remembering what every pass does. (Fuller copy lives in the
// job catalog; these are the scannable version.)
const DESC: Record<string, string> = {
  'indexer': 'Scans a folder for new media and creates entries + thumbnails.',
  'backfill:vectors': 'Builds visual-search embeddings for items missing them.',
  'backfill:previews': 'Generates full-screen JPEG previews for photos.',
  'backfill:views': 'Marks items viewed from past likes, tags, and playlist adds.',
  'enrich:text': 'Captions, on-image text, and auto-tags for each item (VLM).',
  'enrich:video-text': 'Reads text that appears on-screen in videos (OCR).',
  'enrich:transcript': 'Transcribes spoken audio in videos, with timestamps.',
  'enrich:transcript-tags': 'Derives topic tags from each video transcript (LLM).',
  'enrich:scrub': 'Renders hover-scrub thumbnail strips for videos.',
  'enrich:faces': 'Detects faces + embeddings (required before People).',
  'enrich:sensitive': 'Scores each photo for NSFW / violence.',
  'enrich:people': 'Clusters detected faces into people across libraries.',
  'dedupe:scan': 'Flags photos and videos stored twice. Review in Admin → Duplicates.',
};

// ─── Persisted layout ────────────────────────────────────────────────────────
interface Layout {
  /** Group labels in display order. */
  groups: string[];
  /** group label → its step ids in display order. */
  steps: Record<string, string[]>;
  /** Step ids that are UNchecked (default: everything checked). */
  disabled: string[];
}

const DEFAULT_LAYOUT: Layout = {
  groups: GROUPS.map((g) => g.label),
  steps: Object.fromEntries(GROUPS.map((g) => [g.label, [...g.steps]])),
  disabled: [],
};

const GROUP_BY_LABEL = new Map(GROUPS.map((g) => [g.label, g]));
const ALL_STEP_IDS = new Set(GROUPS.flatMap((g) => g.steps));

/**
 * Merge a (possibly stale / partial) stored layout against the live catalog:
 * keep the stored order where it still makes sense, append anything new, drop
 * anything that no longer exists. Guarantees a usable layout no matter how the
 * catalog has shifted since it was saved.
 */
function normalizeLayout(raw: unknown): Layout {
  const stored = (raw && typeof raw === 'object') ? raw as Partial<Layout> : {};
  // Group order: stored known groups first, then any catalog groups it's missing.
  const storedGroups = Array.isArray(stored.groups) ? stored.groups.filter((l) => GROUP_BY_LABEL.has(l)) : [];
  const groups = [...storedGroups];
  for (const g of GROUPS) if (!groups.includes(g.label)) groups.push(g.label);

  const steps: Record<string, string[]> = {};
  for (const label of groups) {
    const known = GROUP_BY_LABEL.get(label)!.steps;
    const storedSteps = (stored.steps && Array.isArray(stored.steps[label]))
      ? stored.steps[label].filter((s) => known.includes(s))
      : [];
    const merged = [...storedSteps];
    for (const s of known) if (!merged.includes(s)) merged.push(s);
    steps[label] = merged;
  }

  const disabled = Array.isArray(stored.disabled)
    ? stored.disabled.filter((s) => ALL_STEP_IDS.has(s))
    : [];
  return { groups, steps, disabled };
}

function formatEta(sec: number | null): string | null {
  if (sec == null) return null;
  if (sec < 45) return '< 1 min';
  const min = Math.round(sec / 60);
  if (min < 90) return `~${min} min`;
  const hr = sec / 3600;
  return `~${hr.toFixed(hr < 10 ? 1 : 0)} hr`;
}

const TERMINAL = new Set(['completed', 'failed', 'canceled']);
const LAST_RUN_TONE: Record<string, string> = {
  completed: 'text-zinc-500', failed: 'text-red-400/80', canceled: 'text-zinc-500',
};
const STATUS_WORD: Record<string, string> = {
  completed: 'completed', failed: 'failed', canceled: 'canceled',
};

/** "yesterday @ 11:03 AM" / "2 days ago @ 5:12 PM" / "Jul 3 @ 9:40 AM". */
function whenLabel(ts: number): string {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startThat = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const daysAgo = Math.round((startToday - startThat) / 86_400_000);
  let day: string;
  if (daysAgo <= 0) day = 'today';
  else if (daysAgo === 1) day = 'yesterday';
  else if (daysAgo < 7) day = `${daysAgo} days ago`;
  else day = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${day} @ ${time}`;
}

function LastRunLine({ job }: { job: AdminJobRow | null }) {
  if (!job) return null;
  const ts = job.finishedAt ?? job.startedAt ?? job.enqueuedAt;
  return (
    <div className={`text-[10px] ${LAST_RUN_TONE[job.status] ?? 'text-zinc-500'}`} title={new Date(ts).toLocaleString()}>
      {STATUS_WORD[job.status] ?? job.status} {whenLabel(ts)}
    </div>
  );
}

type Chip = { label: string; cls: string; pulse?: boolean };

function GripIcon() {
  return (
    <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden className="fill-current">
      <circle cx="2" cy="3" r="1.3" /><circle cx="8" cy="3" r="1.3" />
      <circle cx="2" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" />
      <circle cx="2" cy="13" r="1.3" /><circle cx="8" cy="13" r="1.3" />
    </svg>
  );
}

/** A checkbox that supports an indeterminate (partial) state via ref. */
function Check({
  checked, indeterminate, onChange, label,
}: {
  checked: boolean; indeterminate?: boolean; onChange: () => void; label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = !!indeterminate && !checked; }, [indeterminate, checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      aria-label={label}
      onChange={onChange}
      onClick={(e) => e.stopPropagation()}
      className="shrink-0 w-4 h-4 accent-emerald-500 cursor-pointer"
    />
  );
}

export function RunTree({
  librarySlug, storageId, rootPath, onEnqueued, onError,
}: {
  librarySlug: string;
  storageId: number;
  rootPath: string;
  onEnqueued: (label: string, jobIds: number[]) => void;
  onError: (message: string) => void;
}) {
  const [estimates, setEstimates] = useState<Record<string, Estimate>>({});
  const [jobs, setJobs] = useState<AdminJobRow[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const activeRef = useRef(false);

  // Persisted layout (group/step order + checkbox selection). Loaded once from
  // the server, then local state is the source of truth; edits push back.
  const utils = trpc.useUtils();
  const layoutQuery = trpc.config.pipelineLayout.useQuery(undefined, { staleTime: Infinity });
  const saveLayoutMut = trpc.config.setPipelineLayout.useMutation({
    onError: () => onError('Couldn’t save pipeline layout — admin access required.'),
  });
  const [layout, setLayout] = useState<Layout | null>(null);
  const initedRef = useRef(false);
  useEffect(() => {
    if (initedRef.current || layoutQuery.data === undefined) return;
    initedRef.current = true;
    setLayout(normalizeLayout(layoutQuery.data.layout ? safeParse(layoutQuery.data.layout) : null));
  }, [layoutQuery.data]);

  // Persist a new layout: optimistic local update + fire-and-forget save. Keep
  // the query cache in sync too, so a remount (e.g. switching drives) re-reads
  // the latest layout rather than the stale initial fetch.
  const commitLayout = useCallback((next: Layout) => {
    setLayout(next);
    const json = JSON.stringify(next);
    utils.config.pipelineLayout.setData(undefined, { layout: json });
    saveLayoutMut.mutate({ layout: json });
  }, [saveLayoutMut, utils]);

  const loadEstimates = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/estimate?lib=${encodeURIComponent(librarySlug)}&storage=${storageId}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json() as { estimates: Estimate[] };
      setEstimates(Object.fromEntries(data.estimates.map((e) => [e.command, e])));
    } catch { /* best-effort */ }
  }, [librarySlug, storageId]);

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/jobs?storage=${storageId}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json() as { jobs: AdminJobRow[] };
      setJobs(data.jobs);
      const active = data.jobs.some((j) => j.status === 'running' || j.status === 'queued');
      // Refresh pending counts when work has just wrapped up.
      if (activeRef.current && !active) void loadEstimates();
      activeRef.current = active;
    } catch { /* best-effort */ }
  }, [storageId, loadEstimates]);

  useEffect(() => {
    void loadEstimates();
    void loadJobs();
    const t = setInterval(loadJobs, 2000);
    return () => clearInterval(t);
  }, [loadEstimates, loadJobs]);

  // Latest job per command for THIS drive (jobs come newest-first).
  const latestFor = (command: string): AdminJobRow | null => jobs.find((j) => j.command === command) ?? null;
  const statusById = (id: number) => jobs.find((j) => j.id === id)?.status ?? null;
  // Most recent FINISHED run — for the "completed yesterday @ 11am" line.
  const lastRunFor = (command: string): AdminJobRow | null =>
    jobs.find((j) => j.command === command && TERMINAL.has(j.status)) ?? null;
  const lastRunForCommands = (cmds: string[]): AdminJobRow | null =>
    jobs.find((j) => cmds.includes(j.command) && TERMINAL.has(j.status)) ?? null;

  const chipFor = (command: string): Chip | null => {
    const job = latestFor(command);
    if (!job) return null;
    switch (job.status) {
      case 'running': return { label: 'running', cls: 'text-emerald-300 bg-emerald-950/50 ring-emerald-800/60', pulse: true };
      case 'queued': {
        const waiting = job.dependsOn.some((d) => statusById(d) !== 'completed');
        return waiting
          ? { label: 'waiting', cls: 'text-amber-300 bg-amber-950/40 ring-amber-900/50' }
          : { label: 'queued', cls: 'text-zinc-300 bg-zinc-800/70 ring-zinc-700' };
      }
      case 'completed': return { label: 'done', cls: 'text-emerald-300 bg-emerald-950/30 ring-emerald-900/40' };
      case 'failed': return { label: 'failed', cls: 'text-red-300 bg-red-950/40 ring-red-900/50' };
      case 'canceled': return { label: 'skipped', cls: 'text-zinc-400 bg-zinc-900 ring-zinc-800' };
    }
  };

  // Run a single step / aggregate command (the per-row + per-group hover button).
  const run = useCallback(async (command: string, label: string) => {
    setBusy(command);
    try {
      const args: Record<string, string> = { library: librarySlug, storage: String(storageId) };
      if (NEEDS_PATH.has(command)) args.path = rootPath;
      const res = await fetch('/api/admin/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command, args, storageId }),
      });
      if (!res.ok) throw new Error(await res.text().catch(() => `Enqueue failed (${res.status})`));
      const data = await res.json() as { jobs: Array<{ id: number }> };
      onEnqueued(label, data.jobs.map((j) => j.id));
      void loadJobs();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, [librarySlug, storageId, rootPath, onEnqueued, onError, loadJobs]);

  // Run a hand-picked, pre-ordered subset (the "Run selected" buttons). The
  // server topologically sorts it so hard prerequisites still run first.
  const runMany = useCallback(async (commands: string[], label: string) => {
    if (commands.length === 0) return;
    setBusy('\u0000many'); // sentinel: disables every Run button while in flight
    try {
      // `path` is only consumed by the indexer step; other steps ignore it.
      const args: Record<string, string> = { library: librarySlug, storage: String(storageId), path: rootPath };
      const res = await fetch('/api/admin/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commands, args, storageId }),
      });
      if (!res.ok) throw new Error(await res.text().catch(() => `Enqueue failed (${res.status})`));
      const data = await res.json() as { jobs: Array<{ id: number }> };
      onEnqueued(label, data.jobs.map((j) => j.id));
      void loadJobs();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }, [librarySlug, storageId, rootPath, onEnqueued, onError, loadJobs]);

  // ─── Selection helpers ─────────────────────────────────────────────────────
  const disabledSet = new Set(layout?.disabled ?? []);
  const isChecked = (step: string) => !disabledSet.has(step);
  const checkedInGroup = (label: string) => (layout?.steps[label] ?? []).filter(isChecked);
  const allCheckedSteps = (): string[] =>
    (layout?.groups ?? []).flatMap((label) => checkedInGroup(label));

  const toggleStep = (step: string) => {
    if (!layout) return;
    const next = new Set(layout.disabled);
    if (next.has(step)) next.delete(step); else next.add(step);
    commitLayout({ ...layout, disabled: [...next] });
  };
  const toggleGroup = (label: string) => {
    if (!layout) return;
    const steps = layout.steps[label] ?? [];
    const allOn = steps.every(isChecked);
    const next = new Set(layout.disabled);
    for (const s of steps) { if (allOn) next.add(s); else next.delete(s); }
    commitLayout({ ...layout, disabled: [...next] });
  };

  // ─── Drag + drop ───────────────────────────────────────────────────────────
  // Step drag is scoped to one group (`stepDrag.group`); group drag reorders the
  // top-level phases. Both follow the native-DnD pattern used in SourcesManager.
  const [stepDrag, setStepDrag] = useState<{ group: string; id: string } | null>(null);
  const [stepOver, setStepOver] = useState<string | null>(null);
  const [groupDrag, setGroupDrag] = useState<string | null>(null);
  const [groupOver, setGroupOver] = useState<string | null>(null);

  const dropStepBefore = (label: string, target: string) => {
    if (!layout || !stepDrag || stepDrag.group !== label || stepDrag.id === target) {
      setStepDrag(null); setStepOver(null); return;
    }
    const order = [...(layout.steps[label] ?? [])];
    const from = order.indexOf(stepDrag.id);
    if (from >= 0) order.splice(from, 1);
    const to = order.indexOf(target);
    order.splice(to < 0 ? order.length : to, 0, stepDrag.id);
    commitLayout({ ...layout, steps: { ...layout.steps, [label]: order } });
    setStepDrag(null); setStepOver(null);
  };

  const dropGroupBefore = (target: string) => {
    if (!layout || !groupDrag || groupDrag === target) { setGroupDrag(null); setGroupOver(null); return; }
    const order = [...layout.groups];
    const from = order.indexOf(groupDrag);
    if (from >= 0) order.splice(from, 1);
    const to = order.indexOf(target);
    order.splice(to < 0 ? order.length : to, 0, groupDrag);
    commitLayout({ ...layout, groups: order });
    setGroupDrag(null); setGroupOver(null);
  };

  const RunBtn = ({ command, label, reveal, onRun }: { command: string; label: string; reveal?: boolean; onRun: () => void }) => (
    <button
      type="button"
      onClick={onRun}
      disabled={busy !== null}
      title={`Run ${label} now`}
      className={`shrink-0 px-2 py-0.5 text-xs rounded transition disabled:opacity-40
        text-zinc-300 ring-1 ring-zinc-700 hover:bg-zinc-800
        ${reveal ? 'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100' : ''}
        ${busy === command ? 'opacity-100' : ''}`}
    >
      {busy === command ? '…' : 'Run'}
    </button>
  );

  const selectedCount = allCheckedSteps().length;

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-xs uppercase tracking-wider text-zinc-500">Run pipeline</h3>
        <button
          type="button"
          onClick={() => runMany(allCheckedSteps(), `Pipeline — ${selectedCount} selected`)}
          disabled={busy !== null || selectedCount === 0}
          title="Run every checked step, in your order"
          className="shrink-0 px-2.5 py-1 text-xs rounded transition disabled:opacity-40
                     bg-emerald-700 hover:bg-emerald-600 text-emerald-50"
        >
          {busy === '\u0000many' ? 'Running…' : `Run selected${selectedCount ? ` (${selectedCount})` : ''}`}
        </button>
      </div>

      <div className="space-y-1">
        {(layout?.groups ?? DEFAULT_LAYOUT.groups).map((label) => {
          const g = GROUP_BY_LABEL.get(label);
          if (!g) return null;
          const stepIds = layout?.steps[label] ?? g.steps;
          const isGroup = g.steps.length > 1;
          const checkedHere = stepIds.filter(isChecked);
          const allOn = stepIds.every(isChecked);
          const someOn = checkedHere.length > 0;

          return (
            <div
              key={label}
              className={`rounded-lg ring-1 bg-zinc-950/40 transition-colors
                ${groupOver === label && groupDrag && groupDrag !== label ? 'ring-emerald-600/60' : 'ring-zinc-800'}
                ${groupDrag === label ? 'opacity-50' : ''}`}
              draggable
              onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; setGroupDrag(label); }}
              onDragOver={(e) => { if (groupDrag) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setGroupOver(label); } }}
              onDrop={(e) => { if (groupDrag) { e.preventDefault(); dropGroupBefore(label); } }}
              onDragEnd={() => { setGroupDrag(null); setGroupOver(null); }}
            >
              {/* Group header */}
              <div className="group/row flex items-center gap-2 px-3 py-2">
                <span className="shrink-0 text-zinc-600 hover:text-zinc-400 cursor-grab active:cursor-grabbing" title="Drag to reorder phases">
                  <GripIcon />
                </span>
                <Check
                  checked={allOn}
                  indeterminate={someOn}
                  onChange={() => toggleGroup(label)}
                  label={`Select all of ${g.label}`}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-zinc-200 font-medium">{g.label}</span>
                    {isGroup && <span className="text-[10px] text-zinc-600">({g.steps.length})</span>}
                    {/* Single-step nodes (Index) surface their live status here. */}
                    {!isGroup && (() => {
                      const chip = chipFor(g.steps[0]);
                      return chip ? (
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-full ring-1 ${chip.cls} ${chip.pulse ? 'animate-pulse' : ''}`}>
                          {chip.label}
                        </span>
                      ) : null;
                    })()}
                  </div>
                  {/* Single-step groups show their description inline. */}
                  {!isGroup && DESC[g.steps[0]] && (
                    <div className="text-[11px] text-zinc-500 leading-snug">{DESC[g.steps[0]]}</div>
                  )}
                  {/* Last finished run — for a group, the most recent among its steps. */}
                  <LastRunLine job={isGroup ? lastRunForCommands(g.steps) : lastRunFor(g.steps[0])} />
                </div>
                <div className="flex-1" />
                {!isGroup && (() => {
                  const eta = formatEta(estimates[g.steps[0]]?.etaSeconds ?? null);
                  const pending = estimates[g.steps[0]]?.pendingCount ?? null;
                  return (pending != null && pending > 0) || eta ? (
                    <span className="text-[11px] text-zinc-500 tabular-nums">
                      {pending != null && pending > 0 ? `${pending.toLocaleString()} pending` : ''}{eta ? ` · ${eta}` : ''}
                    </span>
                  ) : null;
                })()}
                <RunBtn
                  command={isGroup ? `\u0000grp:${label}` : g.steps[0]}
                  label={isGroup ? `${g.label} — checked` : SHORT[g.steps[0]] ?? g.steps[0]}
                  reveal
                  onRun={() => (isGroup
                    ? runMany(checkedInGroup(label), `${g.label} — ${checkedInGroup(label).length} selected`)
                    : run(g.steps[0], SHORT[g.steps[0]] ?? g.steps[0]))}
                />
              </div>

              {/* Steps */}
              {isGroup && (
                <div className="border-t border-zinc-900 px-3 py-1.5 space-y-0.5">
                  {stepIds.map((s) => {
                    const est = estimates[s];
                    const chip = chipFor(s);
                    const eta = formatEta(est?.etaSeconds ?? null);
                    const pending = est?.pendingCount ?? null;
                    const dragging = stepDrag?.id === s;
                    const over = stepOver === s && stepDrag && stepDrag.group === label && stepDrag.id !== s;
                    return (
                      <div
                        key={s}
                        className={`group/row flex items-center gap-2 pl-1 pr-0.5 py-0.5 rounded-md relative transition-colors
                          ${over ? 'bg-emerald-950/20 ring-1 ring-emerald-700/40' : ''}
                          ${dragging ? 'opacity-50' : ''}`}
                        draggable
                        onDragStart={(e) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; setStepDrag({ group: label, id: s }); }}
                        onDragOver={(e) => { if (stepDrag?.group === label) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; setStepOver(s); } }}
                        onDrop={(e) => { if (stepDrag?.group === label) { e.preventDefault(); e.stopPropagation(); dropStepBefore(label, s); } }}
                        onDragEnd={() => { setStepDrag(null); setStepOver(null); }}
                      >
                        <span className="shrink-0 text-zinc-700 group-hover/row:text-zinc-500 cursor-grab active:cursor-grabbing" title="Drag to reorder">
                          <GripIcon />
                        </span>
                        <Check checked={isChecked(s)} onChange={() => toggleStep(s)} label={`Include ${SHORT[s] ?? s}`} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm text-zinc-300">{SHORT[s] ?? s}</span>
                            {chip && (
                              <span className={`text-[10px] px-1.5 py-0.5 rounded-full ring-1 ${chip.cls} ${chip.pulse ? 'animate-pulse' : ''}`}>
                                {chip.label}
                              </span>
                            )}
                          </div>
                          {DESC[s] && <div className="text-[11px] text-zinc-500 leading-snug">{DESC[s]}</div>}
                          <LastRunLine job={lastRunFor(s)} />
                        </div>
                        <div className="flex-1" />
                        <span className="text-[11px] text-zinc-500 tabular-nums">
                          {pending != null && pending > 0 ? `${pending.toLocaleString()} pending` : (chip?.label === 'done' ? '' : 'nothing pending')}
                          {eta ? ` · ${eta}` : ''}
                        </span>
                        <RunBtn command={s} label={SHORT[s] ?? s} reveal onRun={() => run(s, SHORT[s] ?? s)} />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-[11px] text-zinc-600">
        Check the steps to include, then <span className="text-zinc-400">Run selected</span>. Drag the grips to reorder
        steps within a phase, or whole phases. Steps run one at a time; a step shows{' '}
        <span className="text-amber-300">waiting</span> until its prerequisites finish, and dependencies are always
        honored regardless of the order you set (a prerequisite still runs first).
      </p>
    </div>
  );
}

/** Parse stored layout JSON, tolerating corruption (returns null → defaults). */
function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}

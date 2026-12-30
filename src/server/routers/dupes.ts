import { z } from 'zod';
import { router, adminProcedure } from '@/server/trpc';
import { getRawSqlite } from '@/db/client';
import { publishToAll } from '@/server/sync-broker';
import { mergeInto, undoMerge } from '@/server/dedupe/merge';

/**
 * Admin → Duplicates. Pairs found by the dedupe scan (src/server/dedupe/core)
 * are grouped (A≈B, B≈C → one group of three) for review: merge into a keeper,
 * or mark as not duplicates. All admin-only.
 */

interface PairRow { a_id: number; b_id: number; match: 'same' | 'likely'; reason: string; distance: number; offset_ms: number | null }

interface ItemInfo {
  id: number;
  uuid: string;
  kind: string;
  filename: string;
  path: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  size_bytes: number | null;
  video_bitrate: number | null;
  captured_at: number | null;
  storage_name: string | null;
  trim_start_ms: number | null;
  trim_end_ms: number | null;
  tags: number;
  bookmarks: number;
  likes: number;
  views: number;
}

function openPairs(sqlite: ReturnType<typeof getRawSqlite>): PairRow[] {
  return sqlite.prepare(`
    SELECT d.a_id, d.b_id, d.match, d.reason, d.distance, d.offset_ms
    FROM media_duplicates d
    JOIN media_items a ON a.id = d.a_id AND a.deleted_at IS NULL
    JOIN media_items b ON b.id = d.b_id AND b.deleted_at IS NULL
    WHERE d.status = 'open'
  `).all() as unknown as PairRow[];
}

/** Union-find over pairs → connected groups of item ids. */
function groupPairs(pairs: PairRow[]): Array<{ ids: number[]; pairs: PairRow[] }> {
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  for (const p of pairs) {
    if (!parent.has(p.a_id)) parent.set(p.a_id, p.a_id);
    if (!parent.has(p.b_id)) parent.set(p.b_id, p.b_id);
    const [ra, rb] = [find(p.a_id), find(p.b_id)];
    if (ra !== rb) parent.set(ra, rb);
  }
  const groups = new Map<number, { ids: Set<number>; pairs: PairRow[] }>();
  for (const p of pairs) {
    const r = find(p.a_id);
    const g = groups.get(r) ?? { ids: new Set<number>(), pairs: [] };
    g.ids.add(p.a_id);
    g.ids.add(p.b_id);
    g.pairs.push(p);
    groups.set(r, g);
  }
  return [...groups.values()].map((g) => ({ ids: [...g.ids], pairs: g.pairs }));
}

/**
 * Timeline shift from `from` to `to` through the group's pairs
 * (t_to = t_from + shift). null when any hop couldn't be aligned.
 */
function shiftBetween(pairs: PairRow[], from: number, to: number): number | null {
  const seen = new Set([from]);
  const queue: Array<{ id: number; shift: number | null }> = [{ id: from, shift: 0 }];
  while (queue.length) {
    const { id, shift } = queue.shift()!;
    if (id === to) return shift;
    for (const p of pairs) {
      let next: number | null = null;
      let step: number | null = null;
      if (p.a_id === id) { next = p.b_id; step = p.offset_ms; }
      else if (p.b_id === id) { next = p.a_id; step = p.offset_ms == null ? null : -p.offset_ms; }
      if (next === null || seen.has(next)) continue;
      seen.add(next);
      queue.push({ id: next, shift: shift == null || step == null ? null : shift + step });
    }
  }
  return null;
}

function itemInfo(sqlite: ReturnType<typeof getRawSqlite>, ids: number[]): ItemInfo[] {
  if (!ids.length) return [];
  return sqlite.prepare(`
    SELECT m.id, m.uuid, m.kind, m.filename, m.path, m.width, m.height, m.duration_ms,
           m.size_bytes, m.video_bitrate, m.captured_at, m.trim_start_ms, m.trim_end_ms,
           s.name AS storage_name,
           (SELECT COUNT(*) FROM media_tags t WHERE t.media_item_id = m.id AND t.source = 'user') AS tags,
           (SELECT COUNT(*) FROM media_bookmarks b WHERE b.media_item_id = m.id) AS bookmarks,
           (SELECT COUNT(*) FROM media_likes l WHERE l.media_item_id = m.id) AS likes,
           (SELECT COALESCE(SUM(v.view_count), 0) FROM media_views v WHERE v.media_item_id = m.id) AS views
    FROM media_items m
    LEFT JOIN storage_locations s ON s.id = m.storage_location_id
    WHERE m.id IN (${ids.map(() => '?').join(',')})
  `).all(...ids) as unknown as ItemInfo[];
}

/** Best copy to keep: most pixels, then bitrate, then file size, then most user data. */
function suggestKeeper(items: ItemInfo[]): ItemInfo {
  const score = (i: ItemInfo) => [
    (i.width ?? 0) * (i.height ?? 0),
    i.video_bitrate ?? 0,
    i.size_bytes ?? 0,
    i.tags + i.bookmarks + i.likes,
    -i.id,
  ];
  return [...items].sort((x, y) => {
    const [a, b] = [score(x), score(y)];
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return b[k] - a[k];
    return 0;
  })[0];
}

const lib = z.object({ librarySlug: z.string() });

/** Open groups for one tab, closest matches first. */
function tabGroups(sqlite: ReturnType<typeof getRawSqlite>, match: 'same' | 'likely') {
  return groupPairs(openPairs(sqlite))
    .filter((g) => (match === 'same') === g.pairs.every((p) => p.match === 'same'))
    .sort((a, b) => Math.min(...a.pairs.map((p) => p.distance)) - Math.min(...b.pairs.map((p) => p.distance)));
}

type ItemRefRow = { id: number; uuid: string; trim_start_ms: number | null; trim_end_ms: number | null };
const refById = (sqlite: ReturnType<typeof getRawSqlite>, id: number) => sqlite.prepare(
  'SELECT id, uuid, trim_start_ms, trim_end_ms FROM media_items WHERE id = ? AND deleted_at IS NULL',
).get(id) as ItemRefRow | undefined;

const KEEPER_EVENTS = ['item.tag.changed', 'item.bookmark.changed', 'item.climax.changed', 'item.trim.changed'] as const;

export const dupesRouter = router({
  summary: adminProcedure.input(lib).query(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    const groups = groupPairs(openPairs(sqlite));
    const sure = groups.filter((g) => g.pairs.every((p) => p.match === 'same')).length;
    const unchecked = (sqlite.prepare(`
      SELECT COUNT(*) AS n FROM media_items
      WHERE deleted_at IS NULL AND kind IN ('photo','video') AND embedding_status = 'indexed'
        AND id NOT IN (SELECT media_item_id FROM media_dedupe_checked)
    `).get() as { n: number }).n;
    return { groups: groups.length, same: sure, likely: groups.length - sure, unchecked };
  }),

  groups: adminProcedure
    .input(lib.extend({ match: z.enum(['same', 'likely']), limit: z.number().int().min(1).max(100).default(20) }))
    .query(({ input }) => {
      const sqlite = getRawSqlite(input.librarySlug);
      const groups = tabGroups(sqlite, input.match);
      return {
        total: groups.length,
        groups: groups.slice(0, input.limit).map((g) => {
          const items = itemInfo(sqlite, g.ids);
          const keeper = suggestKeeper(items);
          const byId = new Map(items.map((i) => [i.id, i]));
          return {
            key: g.ids.slice().sort((a, b) => a - b).join('-'),
            suggestedKeeper: keeper.uuid,
            items: items.map(({ id: _id, ...rest }) => ({
              ...rest,
              // Relationship to the suggested keeper: how its timeline maps on.
              shiftToKeeperMs: rest.uuid === keeper.uuid ? 0 : shiftBetween(g.pairs, _id, keeper.id),
            })),
            pairs: g.pairs.map((p) => ({
              a: byId.get(p.a_id)?.uuid ?? '',
              b: byId.get(p.b_id)?.uuid ?? '',
              match: p.match,
              reason: p.reason,
              distance: p.distance,
              offsetMs: p.offset_ms,
            })),
          };
        }),
      };
    }),

  merge: adminProcedure
    .input(lib.extend({ keeperUuid: z.string(), dropUuids: z.array(z.string()).min(1).max(50) }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug;
      const sqlite = getRawSqlite(slug);
      const ref = (uuid: string) => sqlite.prepare(
        'SELECT id, uuid, trim_start_ms, trim_end_ms FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
      ).get(uuid) as { id: number; uuid: string; trim_start_ms: number | null; trim_end_ms: number | null } | undefined;
      const keeper = ref(input.keeperUuid);
      if (!keeper) throw new Error('Keeper not found');
      const pairs = openPairs(sqlite);
      const merged: Array<{ mergeId: number; uuid: string; shiftMs: number | null }> = [];
      for (const uuid of input.dropUuids) {
        if (uuid === keeper.uuid) continue;
        const d = ref(uuid);
        if (!d) continue;
        const shift = shiftBetween(pairs, d.id, keeper.id);
        // Re-read the keeper each time: an earlier drop may have set its trim.
        const k = ref(keeper.uuid)!;
        const mergeId = mergeInto(sqlite, slug, k, d, shift, ctx.userId);
        merged.push({ mergeId, uuid, shiftMs: shift });
        publishToAll({ sessionId: ctx.sessionId, event: { type: 'item.excluded', librarySlug: slug, uuid } });
      }
      for (const type of ['item.tag.changed', 'item.bookmark.changed', 'item.climax.changed', 'item.trim.changed'] as const) {
        publishToAll({ sessionId: ctx.sessionId, event: { type, librarySlug: slug, uuid: keeper.uuid } });
      }
      return { merged };
    }),

  /** Mark items as not duplicates. With `only`, just that item's pairs with
   *  the rest of `uuids`; otherwise every pair among `uuids`. */
  dismiss: adminProcedure
    .input(lib.extend({ uuids: z.array(z.string()).min(2).max(100), only: z.string().optional() }))
    .mutation(({ input }) => {
      const sqlite = getRawSqlite(input.librarySlug);
      const ids = (sqlite.prepare(`SELECT id, uuid FROM media_items WHERE uuid IN (${input.uuids.map(() => '?').join(',')})`)
        .all(...input.uuids) as Array<{ id: number; uuid: string }>);
      const set = new Set(ids.map((r) => r.id));
      const only = input.only ? ids.find((r) => r.uuid === input.only)?.id ?? null : null;
      let n = 0;
      for (const p of openPairs(sqlite)) {
        if (!set.has(p.a_id) || !set.has(p.b_id)) continue;
        if (only !== null && p.a_id !== only && p.b_id !== only) continue;
        n += Number(sqlite.prepare(`UPDATE media_duplicates SET status = 'dismissed' WHERE a_id = ? AND b_id = ? AND status = 'open'`)
          .run(p.a_id, p.b_id).changes);
      }
      return { dismissed: n };
    }),

  /**
   * Merge every open group in a tab. Groups the admin adjusted on screen pass
   * their chosen keeper + skipped items; every other group uses the suggested
   * best copy. Returns all merge ids so the batch can be undone together.
   */
  mergeAll: adminProcedure
    .input(lib.extend({
      match: z.enum(['same', 'likely']),
      choices: z.array(z.object({ keeperUuid: z.string(), skipUuids: z.array(z.string()).max(100) })).max(2000).default([]),
    }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug;
      const sqlite = getRawSqlite(slug);
      const groups = tabGroups(sqlite, input.match);
      const pairs = groups.flatMap((g) => g.pairs);
      const mergeIds: number[] = [];
      let groupsMerged = 0;
      for (const g of groups) {
        const items = itemInfo(sqlite, g.ids);
        const byUuid = new Map(items.map((i) => [i.uuid, i]));
        const choice = input.choices.find((c) => byUuid.has(c.keeperUuid));
        const keeper = choice ? byUuid.get(choice.keeperUuid)! : suggestKeeper(items);
        const skip = new Set(choice?.skipUuids ?? []);
        let any = false;
        for (const it of items) {
          if (it.id === keeper.id || skip.has(it.uuid)) continue;
          const k = refById(sqlite, keeper.id);
          const d = refById(sqlite, it.id);
          if (!k || !d) continue;
          mergeIds.push(mergeInto(sqlite, slug, k, d, shiftBetween(pairs, d.id, k.id), ctx.userId));
          publishToAll({ sessionId: ctx.sessionId, event: { type: 'item.excluded', librarySlug: slug, uuid: d.uuid } });
          any = true;
        }
        if (any) {
          groupsMerged++;
          for (const type of KEEPER_EVENTS) publishToAll({ sessionId: ctx.sessionId, event: { type, librarySlug: slug, uuid: keeper.uuid } });
        }
      }
      return { groups: groupsMerged, items: mergeIds.length, mergeIds };
    }),

  /** Undo several merges (e.g. a whole "Merge all" batch), newest first. */
  undoMany: adminProcedure
    .input(lib.extend({ mergeIds: z.array(z.number().int()).min(1).max(20000) }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug;
      const sqlite = getRawSqlite(slug);
      let undone = 0;
      for (const id of [...input.mergeIds].sort((a, b) => b - a)) {
        try {
          const { keeperUuid } = undoMerge(sqlite, slug, id);
          undone++;
          for (const type of KEEPER_EVENTS) publishToAll({ sessionId: ctx.sessionId, event: { type, librarySlug: slug, uuid: keeperUuid } });
        } catch { /* already undone */ }
      }
      return { undone };
    }),

  recentMerges: adminProcedure.input(lib).query(({ input }) => {
    const sqlite = getRawSqlite(input.librarySlug);
    return sqlite.prepare(`
      SELECT g.id, g.created_at, g.offset_ms,
             k.uuid AS keeper_uuid, k.filename AS keeper_name,
             d.uuid AS dropped_uuid, d.filename AS dropped_name
      FROM media_merges g
      JOIN media_items k ON k.id = g.keeper_id
      JOIN media_items d ON d.id = g.dropped_id
      WHERE g.undone_at IS NULL
      ORDER BY g.id DESC LIMIT 30
    `).all() as unknown as Array<{ id: number; created_at: number; offset_ms: number | null; keeper_uuid: string; keeper_name: string; dropped_uuid: string; dropped_name: string }>;
  }),

  undo: adminProcedure
    .input(lib.extend({ mergeId: z.number().int() }))
    .mutation(({ input, ctx }) => {
      const slug = input.librarySlug;
      const { keeperUuid, droppedUuid } = undoMerge(getRawSqlite(slug), slug, input.mergeId);
      for (const type of ['item.tag.changed', 'item.bookmark.changed', 'item.climax.changed', 'item.trim.changed'] as const) {
        publishToAll({ sessionId: ctx.sessionId, event: { type, librarySlug: slug, uuid: keeperUuid } });
      }
      return { keeperUuid, droppedUuid };
    }),
});

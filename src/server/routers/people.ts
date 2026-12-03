import { z } from 'zod';
import { router, publicProcedure } from '@/server/trpc';
import { getUserSqlite } from '@/db/user-client';
import { getRawSqlite, type Statement } from '@/db/client';
import { listLibraries } from '@/server/libraries';
import { LIKE_COUNT_EXPR } from './media';

interface PersonRow {
  id: number;
  uuid: string;
  name: string | null;
  cover_face_id: number | null;
  cover_library_slug: string | null;
  face_count: number;
  created_at: number;
  updated_at: number;
}

interface MediaItemRow {
  id: number;
  uuid: string;
  filename: string;
  kind: 'photo' | 'video';
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  captured_at: number | null;
  captured_place: string | null;
  camera_make: string | null;
  camera_model: string | null;
  size_bytes: number | null;
  path: string;
  like_count: number;
  rotation: number;
  nsfw_score: number;
  violence_score: number;
  sensitive_override: number | null;
}

function rowToDto(row: MediaItemRow, librarySlug: string) {
  const qs = `?lib=${librarySlug}`;
  return {
    id: row.id,
    uuid: row.uuid,
    filename: row.filename,
    kind: row.kind,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    capturedAt: row.captured_at,
    capturedPlace: row.captured_place,
    cameraMake: row.camera_make,
    cameraModel: row.camera_model,
    sizeBytes: row.size_bytes,
    likeCount: row.like_count,
    rotation: row.rotation ?? 0,
    nsfwScore: row.nsfw_score ?? 0,
    violenceScore: row.violence_score ?? 0,
    sensitiveOverride: row.sensitive_override ?? null,
    librarySlug,
    thumbnailUrl: `/api/thumbnails/${row.uuid}${qs}`,
    previewUrl: `/api/preview/${row.uuid}${qs}`,
    mediaUrl: `/api/media/${row.uuid}${qs}`,
  };
}

/**
 * Resolve a cover thumbnail URL for a person. The cover row lives in
 * `people` (user.db) but its `cover_face_id` points at a row in a
 * specific library's `media_faces` table — so we look up the parent
 * media item there to get the uuid that the thumbnail route serves.
 */
function coverThumbnailUrl(
  coverFaceId: number | null,
  coverLibrarySlug: string | null,
): string | null {
  if (!coverFaceId || !coverLibrarySlug) return null;
  try {
    const sqlite = getRawSqlite(coverLibrarySlug);
    const row = sqlite.prepare(`
      SELECT m.uuid FROM media_faces mf
      JOIN media_items m ON m.id = mf.media_item_id
      WHERE mf.id = ? AND m.deleted_at IS NULL
    `).get(coverFaceId) as { uuid: string } | undefined;
    if (!row) return null;
    return `/api/thumbnails/${row.uuid}?lib=${coverLibrarySlug}`;
  } catch {
    return null;
  }
}

export const peopleRouter = router({
  // ── List people. Sorted by face_count first regardless of label, so
  // unnamed clusters with many appearances aren't buried beneath
  // sparsely-attested labeled ones. At the same count, named precedes
  // unnamed (alphabetical), with updated_at as a final tiebreaker. We
  // skip orphans (face_count = 0) which shouldn't exist after clustering
  // but we tolerate. ────────────────────────────────────────────────
  // `scope`:
  //   'library' (default) — only people with faces in the ACTIVE library, with
  //     a library-scoped count. Used by the People sidebar so it never lists a
  //     person who'd return "no results" (people are global in user.db, but the
  //     gallery's person filter only matches the current library's media_faces).
  //   'all' — every clustered person across libraries. Used by the reassign
  //     picker, which must be able to assign a face to someone not yet present
  //     in this library.
  list: publicProcedure
    .input(z.object({
      scope: z.enum(['library', 'all']).default('library'),
      // Hide the long tail of one-off/background faces from the sidebar: only
      // surface people appearing in at least this many of the library's items.
      // Named people are always kept regardless. UI passes 1 to reveal all.
      // Only applied to 'library' scope; 'all' (the reassign picker) is never
      // filtered so any person remains assignable.
      minFaceCount: z.number().min(1).default(2),
    }).nullish())
    .query(({ input, ctx }) => {
      const db = getUserSqlite();
      const rows = db.prepare(`
        SELECT id, uuid, name, cover_face_id, cover_library_slug, face_count,
               created_at, updated_at
        FROM people
        WHERE user_id = ? AND face_count > 0
      `).all(ctx.sharedUserId) as unknown as PersonRow[];

      const toDto = (p: PersonRow, faceCount: number) => ({
        uuid: p.uuid,
        name: p.name,
        faceCount,
        coverThumbnailUrl: coverThumbnailUrl(p.cover_face_id, p.cover_library_slug),
        createdAt: p.created_at,
        updatedAt: p.updated_at,
      });
      // count desc → named before unnamed → name → recency.
      const byProminence = (
        a: { faceCount: number; name: string | null; updatedAt: number },
        b: { faceCount: number; name: string | null; updatedAt: number },
      ) =>
        b.faceCount - a.faceCount
        || (a.name ? 0 : 1) - (b.name ? 0 : 1)
        || (a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base' })
        || b.updatedAt - a.updatedAt;

      if (input?.scope === 'all') {
        return rows.map((p) => toDto(p, p.face_count)).sort(byProminence);
      }

      // Library scope: count this library's (non-deleted) faces per person and
      // keep only those present, using that library-scoped count for display.
      let localCounts = new Map<number, number>();
      try {
        const lib = getRawSqlite(ctx.library.slug);
        const counts = lib.prepare(`
          SELECT mf.person_id AS pid, COUNT(DISTINCT mf.media_item_id) AS cnt
          FROM media_faces mf
          JOIN media_items m ON m.id = mf.media_item_id
          WHERE mf.person_id IS NOT NULL AND m.deleted_at IS NULL
          GROUP BY mf.person_id
        `).all() as unknown as Array<{ pid: number; cnt: number }>;
        localCounts = new Map(counts.map((c) => [c.pid, c.cnt]));
      } catch {
        // No media_faces yet (faces never enriched here) — show no people
        // rather than a stale cross-library list.
      }

      const minCount = input?.minFaceCount ?? 2;
      return rows
        .filter((p) => localCounts.has(p.id))
        .map((p) => toDto(p, localCounts.get(p.id) ?? 0))
        .filter((p) => p.faceCount >= minCount || p.name != null)
        .sort(byProminence);
    }),

  // ── Fetch one person + their photos (cross-library, paginated).
  // We aggregate across libraries in memory then sort + slice. Fine for
  // the typical face-count distribution; if any single person ever has
  // > ~10k photos we'd want to push the sort/pagination into SQL using
  // an UNION across attached library DBs. ─────────────────────────
  get: publicProcedure
    .input(z.object({
      uuid: z.string(),
      limit: z.number().min(1).max(200).default(60),
      offset: z.number().min(0).default(0),
      cursor: z.number().min(0).optional(),
    }))
    .query(({ input, ctx }) => {
      const db = getUserSqlite();
      const person = db.prepare(`
        SELECT id, uuid, name, cover_face_id, cover_library_slug, face_count,
               created_at, updated_at
        FROM people WHERE uuid = ? AND user_id = ?
      `).get(input.uuid, ctx.sharedUserId) as unknown as PersonRow | undefined;
      if (!person) throw new Error('Person not found');

      const aggregated: Array<{
        item: ReturnType<typeof rowToDto>;
        sortKey: number;
      }> = [];

      for (const ws of listLibraries()) {
        try {
          const sqlite = getRawSqlite(ws.slug);
          // DISTINCT in case a single image has multiple faces of this
          // person (group photos with the same person matched twice by
          // the detector — rare but possible).
          const items = sqlite.prepare(`
            SELECT DISTINCT m.id, m.uuid, m.filename, m.kind, m.width, m.height, m.duration_ms,
                   m.captured_at, m.captured_place, m.camera_make, m.camera_model,
                   m.size_bytes, m.path, m.rotation, m.nsfw_score, m.violence_score, m.sensitive_override,
                   ${LIKE_COUNT_EXPR}
            FROM media_items m
            JOIN media_faces mf ON mf.media_item_id = m.id
            WHERE mf.person_id = ? AND m.deleted_at IS NULL
          `).all(ctx.sharedUserId, person.id) as unknown as MediaItemRow[];

          for (const r of items) {
            aggregated.push({
              item: rowToDto(r, ws.slug),
              sortKey: r.captured_at ?? 0,
            });
          }
        } catch {
          // Library gone or unreadable — skip it.
        }
      }

      aggregated.sort((a, b) => b.sortKey - a.sortKey);

      const effectiveOffset = input.cursor ?? input.offset;
      const slice = aggregated.slice(effectiveOffset, effectiveOffset + input.limit);
      const hasMore = effectiveOffset + slice.length < aggregated.length;

      return {
        person: {
          uuid: person.uuid,
          name: person.name,
          faceCount: person.face_count,
          coverThumbnailUrl: coverThumbnailUrl(
            person.cover_face_id,
            person.cover_library_slug,
          ),
        },
        items: slice.map((s) => s.item),
        totalCount: aggregated.length,
        hasMore,
        nextCursor: hasMore ? effectiveOffset + input.limit : undefined,
      };
    }),

  // ── People recognized in ONE media item. Powers the "Recognized" section
  // at the top of the viewer info panel: the clustered people whose faces the
  // detector found in this photo/video, each linkable to "all media of that
  // person". Faces live in the item's own library DB (media_faces); the person
  // records (name, cover) live globally in user.db — so we read both.
  // Named people sort first, then by detection confidence. Returns [] when the
  // library has no faces table yet (never enriched).
  inItem: publicProcedure
    .input(z.object({ uuid: z.string(), librarySlug: z.string() }))
    .query(({ input, ctx }) => {
      let faces: Array<{ person_id: number; conf: number }> = [];
      try {
        const lib = getRawSqlite(input.librarySlug);
        const item = lib.prepare(
          'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
        ).get(input.uuid) as { id: number } | undefined;
        if (!item) return [];
        faces = lib.prepare(`
          SELECT mf.person_id AS person_id, MAX(mf.confidence) AS conf
          FROM media_faces mf
          WHERE mf.media_item_id = ? AND mf.person_id IS NOT NULL
          GROUP BY mf.person_id
        `).all(item.id) as Array<{ person_id: number; conf: number }>;
      } catch {
        return []; // no media_faces table in this library — faces never enriched
      }
      if (faces.length === 0) return [];

      const db = getUserSqlite();
      const confById = new Map(faces.map((f) => [f.person_id, f.conf ?? 0]));
      const ids = faces.map((f) => f.person_id);
      const placeholders = ids.map(() => '?').join(',');
      const persons = db.prepare(`
        SELECT id, uuid, name, cover_face_id, cover_library_slug
        FROM people
        WHERE user_id = ? AND id IN (${placeholders})
      `).all(ctx.sharedUserId, ...ids) as unknown as Array<
        Pick<PersonRow, 'id' | 'uuid' | 'name' | 'cover_face_id' | 'cover_library_slug'>
      >;

      return persons
        .map((p) => ({
          uuid: p.uuid,
          name: p.name,
          confidence: confById.get(p.id) ?? 0,
          coverThumbnailUrl: coverThumbnailUrl(p.cover_face_id, p.cover_library_slug),
        }))
        // named first, then strongest detection first.
        .sort((a, b) =>
          (a.name ? 0 : 1) - (b.name ? 0 : 1)
          || b.confidence - a.confidence
          || (a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base' }));
    }),

  rename: publicProcedure
    .input(z.object({
      uuid: z.string(),
      name: z.string().max(120).nullable(),
    }))
    .mutation(({ input, ctx }) => {
      const db = getUserSqlite();
      const trimmed = input.name?.trim();
      const final = trimmed && trimmed.length > 0 ? trimmed : null;
      db.prepare(`
        UPDATE people SET name = ?, updated_at = ?
        WHERE uuid = ? AND user_id = ?
      `).run(final, Date.now(), input.uuid, ctx.sharedUserId);
      return { uuid: input.uuid, name: final };
    }),

  // ── Merge `src` into `dst`. All faces previously assigned to src get
  // reassigned to dst across every library; src is deleted. Used to
  // fix split clusters (the same person showing up under two ids
  // because their photos didn't all link via the distance threshold).
  merge: publicProcedure
    .input(z.object({
      srcUuid: z.string(),
      dstUuid: z.string(),
    }))
    .mutation(({ input, ctx }) => {
      if (input.srcUuid === input.dstUuid) return { movedFaces: 0 };
      const db = getUserSqlite();
      const src = db.prepare(
        'SELECT id FROM people WHERE uuid = ? AND user_id = ?',
      ).get(input.srcUuid, ctx.sharedUserId) as { id: number } | undefined;
      const dst = db.prepare(
        'SELECT id FROM people WHERE uuid = ? AND user_id = ?',
      ).get(input.dstUuid, ctx.sharedUserId) as { id: number } | undefined;
      if (!src || !dst) throw new Error('Person not found');

      let moved = 0;
      for (const ws of listLibraries()) {
        const res = getRawSqlite(ws.slug).prepare(
          'UPDATE media_faces SET person_id = ? WHERE person_id = ?',
        ).run(dst.id, src.id);
        moved += Number(res.changes);
      }

      // Recompute face_count for the destination.
      let total = 0;
      for (const ws of listLibraries()) {
        const c = getRawSqlite(ws.slug).prepare(
          'SELECT COUNT(*) AS n FROM media_faces WHERE person_id = ?',
        ).get(dst.id) as { n: number };
        total += c.n;
      }
      db.prepare(`
        UPDATE people SET face_count = ?, updated_at = ? WHERE id = ?
      `).run(total, Date.now(), dst.id);

      db.prepare('DELETE FROM people WHERE id = ?').run(src.id);
      return { movedFaces: moved };
    }),

  // ── Reassign one or more items' faces from one person to another (or
  // unassign, or split into a fresh new person). Use cases:
  //   • Viewer: a single misidentified photo → array of one item.
  //   • Selection bar: bulk fix when the user spots several mistakes →
  //     array of N items.
  //
  // For each item we touch the face(s) currently assigned to
  // `fromPersonUuid`. If a photo has multiple faces all matching the same
  // person (rare; one box per person is typical), we reassign all of them.
  // Items where no matching face exists are silently skipped — easier
  // mental model than throwing per-item errors during a batch.
  reassignFaces: publicProcedure
    .input(z.object({
      items: z.array(z.object({
        librarySlug: z.string(),
        itemUuid: z.string(),
      })).min(1).max(500),
      fromPersonUuid: z.string(),
      // Tagged union so the server validates the three modes explicitly.
      to: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('person'), uuid: z.string() }),
        z.object({ kind: z.literal('unassign') }),
        z.object({ kind: z.literal('new') }),
      ]),
    }))
    .mutation(({ input, ctx }) => {
      const userDb = getUserSqlite();

      const from = userDb.prepare(
        'SELECT id FROM people WHERE uuid = ? AND user_id = ?',
      ).get(input.fromPersonUuid, ctx.sharedUserId) as { id: number } | undefined;
      if (!from) throw new Error('Source person not found');

      // Resolve target person_id (or null to unassign). For 'new' we
      // need a cover face — we pick the best face from the first item
      // that actually has one assigned to the source person, so an empty
      // 'new' cluster never gets created.
      let toPersonId: number | null = null;
      let createdPersonUuid: string | null = null;

      // Walk every item, collecting faces to reassign.
      type Pending = {
        librarySlug: string;
        faces: Array<{ id: number; confidence: number }>;
      };
      const pending: Pending[] = [];
      let firstCover: { faceId: number; librarySlug: string } | null = null;

      for (const item of input.items) {
        try {
          const ws = getRawSqlite(item.librarySlug);
          const row = ws.prepare(
            'SELECT id FROM media_items WHERE uuid = ? AND deleted_at IS NULL',
          ).get(item.itemUuid) as { id: number } | undefined;
          if (!row) continue;
          const faces = ws.prepare(`
            SELECT id, confidence FROM media_faces
            WHERE media_item_id = ? AND person_id = ?
            ORDER BY confidence DESC
          `).all(row.id, from.id) as Array<{ id: number; confidence: number }>;
          if (faces.length === 0) continue;
          pending.push({ librarySlug: item.librarySlug, faces });
          if (!firstCover) {
            firstCover = { faceId: faces[0].id, librarySlug: item.librarySlug };
          }
        } catch {
          // Library gone or unreadable — skip this item.
        }
      }

      if (pending.length === 0) {
        return { ok: true, movedFaces: 0, skipped: input.items.length, createdPersonUuid: null };
      }

      // Resolve target now that we know we have at least one face to move.
      if (input.to.kind === 'unassign') {
        toPersonId = null;
      } else if (input.to.kind === 'new') {
        const newUuid = crypto.randomUUID();
        const res = userDb.prepare(`
          INSERT INTO people (uuid, user_id, face_count, cover_face_id, cover_library_slug)
          VALUES (?, ?, 0, ?, ?)
          RETURNING id
        `).get(
          newUuid, ctx.sharedUserId,
          firstCover!.faceId, firstCover!.librarySlug,
        ) as { id: number };
        toPersonId = res.id;
        createdPersonUuid = newUuid;
      } else {
        if (input.to.uuid === input.fromPersonUuid) {
          return { ok: true, movedFaces: 0, skipped: 0, createdPersonUuid: null };
        }
        const to = userDb.prepare(
          'SELECT id FROM people WHERE uuid = ? AND user_id = ?',
        ).get(input.to.uuid, ctx.sharedUserId) as { id: number } | undefined;
        if (!to) throw new Error('Target person not found');
        toPersonId = to.id;
      }

      // Reassign. Cached statement per library so big batches don't
      // pay the prepare cost N times.
      const updateStmts = new Map<string, Statement>();
      const getUpd = (slug: string): Statement => {
        const existing = updateStmts.get(slug);
        if (existing) return existing;
        const stmt = getRawSqlite(slug).prepare(
          'UPDATE media_faces SET person_id = ? WHERE id = ?',
        );
        updateStmts.set(slug, stmt);
        return stmt;
      };
      let moved = 0;
      for (const p of pending) {
        const upd = getUpd(p.librarySlug);
        for (const f of p.faces) {
          upd.run(toPersonId, f.id);
          moved++;
        }
      }

      // Recompute face_count for source + target. Cross-library sum.
      const countFor = (pid: number): number => {
        let total = 0;
        for (const w of listLibraries()) {
          try {
            const c = getRawSqlite(w.slug).prepare(
              'SELECT COUNT(*) AS n FROM media_faces WHERE person_id = ?',
            ).get(pid) as { n: number };
            total += c.n;
          } catch { /* skip unreadable library */ }
        }
        return total;
      };

      const fromCount = countFor(from.id);
      if (fromCount === 0) {
        const info = userDb.prepare(
          'SELECT name FROM people WHERE id = ?',
        ).get(from.id) as { name: string | null };
        if (info.name === null) {
          userDb.prepare('DELETE FROM people WHERE id = ?').run(from.id);
        } else {
          userDb.prepare(
            'UPDATE people SET face_count = 0, updated_at = ? WHERE id = ?',
          ).run(Date.now(), from.id);
        }
      } else {
        userDb.prepare(
          'UPDATE people SET face_count = ?, updated_at = ? WHERE id = ?',
        ).run(fromCount, Date.now(), from.id);
      }

      if (toPersonId !== null) {
        const toCount = countFor(toPersonId);
        userDb.prepare(
          'UPDATE people SET face_count = ?, updated_at = ? WHERE id = ?',
        ).run(toCount, Date.now(), toPersonId);
      }

      return {
        ok: true,
        movedFaces: moved,
        skipped: input.items.length - pending.length,
        createdPersonUuid,
      };
    }),

  // ── Mark a cluster as garbage (false-positive detections, multi-person
  // mush). Faces lose their assignment but are NOT deleted — re-running
  // cluster-faces could re-cluster them. The people row is removed.
  delete: publicProcedure
    .input(z.object({ uuid: z.string() }))
    .mutation(({ input, ctx }) => {
      const db = getUserSqlite();
      const p = db.prepare(
        'SELECT id FROM people WHERE uuid = ? AND user_id = ?',
      ).get(input.uuid, ctx.sharedUserId) as { id: number } | undefined;
      if (!p) throw new Error('Person not found');

      for (const ws of listLibraries()) {
        getRawSqlite(ws.slug).prepare(
          'UPDATE media_faces SET person_id = NULL WHERE person_id = ?',
        ).run(p.id);
      }
      db.prepare('DELETE FROM people WHERE id = ?').run(p.id);
      return { ok: true };
    }),
});

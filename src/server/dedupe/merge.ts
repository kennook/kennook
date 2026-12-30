import type { DatabaseSync } from 'node:sqlite';
import { getUserSqlite } from '@/db/user-client';

/**
 * Merge a duplicate into the copy you keep. Everything people added to the
 * dropped item — tags, bookmarks, likes, views, climax, trim, framing,
 * playlist membership — is COPIED onto the keeper (bookmarks/climax/trim
 * shifted onto the keeper's timeline), then the dropped item is excluded
 * (deleted_at). Its own rows and its file are left untouched, and every change
 * to the keeper is written to `media_merges.undo`, so Undo restores both sides
 * exactly.
 */

export interface UndoLog {
  tags: Array<{ tag_id: number; created_by: number }>;
  likes: Array<{ user_id: number; prev: number | null }>;
  views: Array<{ user_id: number; prev: { viewed_at: number; view_count: number } | null }>;
  climax: number[]; // user ids inserted on the keeper
  bookmarks: number[]; // bookmark ids inserted on the keeper
  trim: { start: number | null; end: number | null } | null; // keeper's previous trim, if changed
  viewState: string[]; // orientations inserted on the keeper
  playlists: Array<{ playlist_id: number }>; // keeper rows inserted
  covers: number[]; // playlist ids whose cover moved dropped → keeper
}

interface ItemRef { id: number; uuid: string; trim_start_ms: number | null; trim_end_ms: number | null }

/** shiftMs maps dropped → keeper: t_keeper = t_dropped + shiftMs. */
export function mergeInto(
  sqlite: DatabaseSync,
  librarySlug: string,
  keeper: ItemRef,
  dropped: ItemRef,
  shiftMs: number | null,
  userId: number,
): number {
  const s = shiftMs ?? 0;
  const at = (ms: number) => Math.max(0, ms + s);
  const undo: UndoLog = { tags: [], likes: [], views: [], climax: [], bookmarks: [], trim: null, viewState: [], playlists: [], covers: [] };
  const K = keeper.id;
  const D = dropped.id;
  const now = Date.now();

  sqlite.exec('BEGIN');
  try {
    // Tags — insert the ones the keeper doesn't already have (per owner).
    for (const t of sqlite.prepare('SELECT tag_id, confidence, source, created_by, visibility FROM media_tags WHERE media_item_id = ?').all(D) as Array<{ tag_id: number; confidence: number | null; source: string; created_by: number; visibility: string }>) {
      const r = sqlite.prepare(`INSERT OR IGNORE INTO media_tags (media_item_id, tag_id, confidence, source, created_by, visibility) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(K, t.tag_id, t.confidence, t.source, t.created_by, t.visibility);
      if (r.changes) undo.tags.push({ tag_id: t.tag_id, created_by: t.created_by });
    }

    // Likes — the keeper's own rating wins; copy only where it has none.
    for (const l of sqlite.prepare('SELECT user_id, count FROM media_likes WHERE media_item_id = ?').all(D) as Array<{ user_id: number; count: number }>) {
      const r = sqlite.prepare('INSERT OR IGNORE INTO media_likes (user_id, media_item_id, count, updated_at) VALUES (?, ?, ?, ?)')
        .run(l.user_id, K, l.count, now);
      if (r.changes) undo.likes.push({ user_id: l.user_id, prev: null });
    }

    // Views — most recent view wins, counts add up.
    for (const v of sqlite.prepare('SELECT user_id, viewed_at, view_count FROM media_views WHERE media_item_id = ?').all(D) as Array<{ user_id: number; viewed_at: number; view_count: number }>) {
      const prev = sqlite.prepare('SELECT viewed_at, view_count FROM media_views WHERE user_id = ? AND media_item_id = ?')
        .get(v.user_id, K) as { viewed_at: number; view_count: number } | undefined;
      if (prev) {
        sqlite.prepare('UPDATE media_views SET viewed_at = ?, view_count = ? WHERE user_id = ? AND media_item_id = ?')
          .run(Math.max(prev.viewed_at, v.viewed_at), prev.view_count + v.view_count, v.user_id, K);
      } else {
        sqlite.prepare('INSERT INTO media_views (user_id, media_item_id, viewed_at, view_count) VALUES (?, ?, ?, ?)')
          .run(v.user_id, K, v.viewed_at, v.view_count);
      }
      undo.views.push({ user_id: v.user_id, prev: prev ? { viewed_at: prev.viewed_at, view_count: prev.view_count } : null });
    }

    // Climax — per user, only where the keeper has none.
    for (const c of sqlite.prepare('SELECT user_id, timestamp_ms FROM media_climax WHERE media_item_id = ?').all(D) as Array<{ user_id: number; timestamp_ms: number }>) {
      const r = sqlite.prepare('INSERT OR IGNORE INTO media_climax (media_item_id, user_id, timestamp_ms, updated_at) VALUES (?, ?, ?, ?)')
        .run(K, c.user_id, at(c.timestamp_ms), now);
      if (r.changes) undo.climax.push(c.user_id);
    }

    // Bookmarks — copy, skipping ones the keeper already has (same owner and
    // label within 3 s).
    const existing = sqlite.prepare('SELECT timestamp_ms, label, created_by FROM media_bookmarks WHERE media_item_id = ?')
      .all(K) as Array<{ timestamp_ms: number; label: string; created_by: number }>;
    for (const b of sqlite.prepare('SELECT timestamp_ms, label, visibility, created_by, created_at FROM media_bookmarks WHERE media_item_id = ?').all(D) as Array<{ timestamp_ms: number; label: string; visibility: string; created_by: number; created_at: number }>) {
      const t = at(b.timestamp_ms);
      if (existing.some((e) => e.created_by === b.created_by && e.label.trim().toLowerCase() === b.label.trim().toLowerCase() && Math.abs(e.timestamp_ms - t) <= 3000)) continue;
      const r = sqlite.prepare('INSERT INTO media_bookmarks (media_item_id, timestamp_ms, label, visibility, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(K, t, b.label, b.visibility, b.created_by, b.created_at);
      undo.bookmarks.push(Number(r.lastInsertRowid));
    }

    // Trim — only if the keeper has none.
    if (keeper.trim_start_ms == null && keeper.trim_end_ms == null && (dropped.trim_start_ms != null || dropped.trim_end_ms != null)) {
      sqlite.prepare('UPDATE media_items SET trim_start_ms = ?, trim_end_ms = ? WHERE id = ?')
        .run(dropped.trim_start_ms == null ? null : at(dropped.trim_start_ms), dropped.trim_end_ms == null ? null : at(dropped.trim_end_ms), K);
      undo.trim = { start: keeper.trim_start_ms, end: keeper.trim_end_ms };
    }

    // Pan/zoom framing per orientation.
    for (const v of sqlite.prepare('SELECT orientation, x, y, zoom FROM media_view_state WHERE media_item_id = ?').all(D) as Array<{ orientation: string; x: number; y: number; zoom: number }>) {
      const r = sqlite.prepare('INSERT OR IGNORE INTO media_view_state (media_item_id, orientation, x, y, zoom) VALUES (?, ?, ?, ?, ?)')
        .run(K, v.orientation, v.x, v.y, v.zoom);
      if (r.changes) undo.viewState.push(v.orientation);
    }

    sqlite.prepare('UPDATE media_items SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, D);
    sqlite.prepare(`UPDATE media_duplicates SET status = 'merged' WHERE (a_id = ? AND b_id = ?) OR (a_id = ? AND b_id = ?)`).run(
      Math.min(K, D), Math.max(K, D), Math.min(K, D), Math.max(K, D),
    );

    // Playlists live in user.db (by uuid). Best-effort but logged for undo.
    const udb = getUserSqlite();
    for (const p of udb.prepare('SELECT playlist_id, position FROM playlist_items WHERE library_slug = ? AND item_uuid = ?').all(librarySlug, dropped.uuid) as Array<{ playlist_id: number; position: number }>) {
      const r = udb.prepare('INSERT OR IGNORE INTO playlist_items (playlist_id, library_slug, item_uuid, position) VALUES (?, ?, ?, ?)')
        .run(p.playlist_id, librarySlug, keeper.uuid, p.position);
      if (r.changes) undo.playlists.push({ playlist_id: p.playlist_id });
    }
    for (const c of udb.prepare('SELECT id FROM playlists WHERE cover_library = ? AND cover_item_uuid = ?').all(librarySlug, dropped.uuid) as Array<{ id: number }>) {
      udb.prepare('UPDATE playlists SET cover_item_uuid = ? WHERE id = ?').run(keeper.uuid, c.id);
      undo.covers.push(c.id);
    }

    const r = sqlite.prepare('INSERT INTO media_merges (keeper_id, dropped_id, offset_ms, undo, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(K, D, shiftMs, JSON.stringify(undo), userId, now);
    sqlite.exec('COMMIT');
    return Number(r.lastInsertRowid);
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  }
}

/** Reverse a merge: strip what was copied onto the keeper, restore the dropped item. */
export function undoMerge(sqlite: DatabaseSync, librarySlug: string, mergeId: number): { keeperUuid: string; droppedUuid: string } {
  const m = sqlite.prepare('SELECT keeper_id, dropped_id, undo, undone_at FROM media_merges WHERE id = ?')
    .get(mergeId) as { keeper_id: number; dropped_id: number; undo: string; undone_at: number | null } | undefined;
  if (!m) throw new Error('Merge not found');
  if (m.undone_at) throw new Error('Already undone');
  const u = JSON.parse(m.undo) as UndoLog;
  const K = m.keeper_id;
  const D = m.dropped_id;
  const uuids = sqlite.prepare('SELECT id, uuid FROM media_items WHERE id IN (?, ?)').all(K, D) as Array<{ id: number; uuid: string }>;
  const keeperUuid = uuids.find((x) => x.id === K)?.uuid ?? '';
  const droppedUuid = uuids.find((x) => x.id === D)?.uuid ?? '';
  const now = Date.now();

  sqlite.exec('BEGIN');
  try {
    for (const t of u.tags) sqlite.prepare('DELETE FROM media_tags WHERE media_item_id = ? AND tag_id = ? AND created_by = ?').run(K, t.tag_id, t.created_by);
    for (const l of u.likes) sqlite.prepare('DELETE FROM media_likes WHERE media_item_id = ? AND user_id = ?').run(K, l.user_id);
    for (const v of u.views) {
      if (v.prev) sqlite.prepare('UPDATE media_views SET viewed_at = ?, view_count = ? WHERE user_id = ? AND media_item_id = ?').run(v.prev.viewed_at, v.prev.view_count, v.user_id, K);
      else sqlite.prepare('DELETE FROM media_views WHERE user_id = ? AND media_item_id = ?').run(v.user_id, K);
    }
    for (const uid of u.climax) sqlite.prepare('DELETE FROM media_climax WHERE media_item_id = ? AND user_id = ?').run(K, uid);
    for (const id of u.bookmarks) sqlite.prepare('DELETE FROM media_bookmarks WHERE id = ? AND media_item_id = ?').run(id, K);
    if (u.trim) sqlite.prepare('UPDATE media_items SET trim_start_ms = ?, trim_end_ms = ? WHERE id = ?').run(u.trim.start, u.trim.end, K);
    for (const o of u.viewState) sqlite.prepare('DELETE FROM media_view_state WHERE media_item_id = ? AND orientation = ?').run(K, o);
    sqlite.prepare('UPDATE media_items SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(now, D);
    sqlite.prepare(`UPDATE media_duplicates SET status = 'open' WHERE a_id = ? AND b_id = ? AND status = 'merged'`).run(Math.min(K, D), Math.max(K, D));
    sqlite.prepare('UPDATE media_merges SET undone_at = ? WHERE id = ?').run(now, mergeId);

    const udb = getUserSqlite();
    for (const p of u.playlists) udb.prepare('DELETE FROM playlist_items WHERE playlist_id = ? AND library_slug = ? AND item_uuid = ?').run(p.playlist_id, librarySlug, keeperUuid);
    for (const id of u.covers) udb.prepare('UPDATE playlists SET cover_item_uuid = ? WHERE id = ? AND cover_item_uuid = ?').run(droppedUuid, id, keeperUuid);
    sqlite.exec('COMMIT');
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  }
  return { keeperUuid, droppedUuid };
}

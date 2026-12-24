/**
 * Saved-search vanity URL — `/s/<slug>`.
 *
 * Resolves the slug to one of the signed-in user's saved searches, then
 * redirects into the app with that search's filters applied as URL params
 * (reusing the normal URL-state the home page already understands, including
 * switching to the search's library). Saved searches are per-user, so a slug
 * resolves in the viewer's own session; an unknown slug shows a small notice.
 */

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import Link from 'next/link';
import { isAuthenticated, parseUserCookie } from '@/server/auth';
import { getUserSqlite } from '@/db/user-client';

export const dynamic = 'force-dynamic';

// Saved-search payload key → URL-state key (mirrors url-state.ts applyPatchToParams).
const PARAM_KEY: Record<string, string> = {
  query: 'q', kind: 'kind', orientation: 'orientation', quality: 'quality',
  cameraMake: 'camera', storage: 'storage', year: 'year', minLikes: 'likes', likesBy: 'likesby',
  watched: 'seen', sensitive: 'sensitive', sort: 'sort',
};

function buildQuery(librarySlug: string, search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  params.set('lib', librarySlug);
  for (const [k, urlKey] of Object.entries(PARAM_KEY)) {
    const v = search[k];
    if (v == null || v === '') continue;
    params.set(urlKey, String(v));
  }
  // Shuffle is stored as on/off; deal a fresh seed on every visit.
  if (search.shuffle === true) params.set('shuffle', String(Math.floor(Math.random() * 2_000_000_000)));
  for (const k of ['tags', 'mentioned'] as const) {
    const v = search[k];
    if (Array.isArray(v) && v.length) params.set(k, v.filter(Boolean).join(','));
  }
  return params.toString();
}

export default async function SavedSearchVanityPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const cookieHeader = (await headers()).get('cookie');
  if (!isAuthenticated(cookieHeader)) {
    redirect(`/login?returnTo=${encodeURIComponent(`/s/${slug}`)}`);
  }

  const userId = parseUserCookie(cookieHeader);
  const row = getUserSqlite().prepare(
    `SELECT library_slug, search_json FROM saved_searches
     WHERE user_id = ? AND slug = ? ORDER BY updated_at DESC LIMIT 1`,
  ).get(userId, slug) as { library_slug: string; search_json: string } | undefined;

  if (row) {
    let search: Record<string, unknown> = {};
    try { search = JSON.parse(row.search_json); } catch { /* treat as empty filters */ }
    redirect(`/?${buildQuery(row.library_slug, search)}`);
  }

  // Unknown slug → a small notice rather than a silent bounce home.
  return (
    <main className="min-h-screen bg-black text-zinc-200 flex flex-col items-center justify-center gap-4 p-6 text-center">
      <div className="text-lg font-medium">Saved search not found</div>
      <p className="text-sm text-zinc-500 max-w-sm">
        There’s no saved search at <code className="text-zinc-300">/s/{slug}</code> for your account.
      </p>
      <Link href="/" className="text-sm text-emerald-400 hover:text-emerald-300 transition">
        Go to your library →
      </Link>
    </main>
  );
}

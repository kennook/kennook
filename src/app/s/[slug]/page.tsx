/** Saved-search vanity URL — `/s/<slug>` opens the search. See saved-search-link. */

import { resolveSavedSearchLink } from '@/server/saved-search-link';

export const dynamic = 'force-dynamic';

export default async function SavedSearchVanityPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return resolveSavedSearchLink(slug, 'open');
}

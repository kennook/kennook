/** `/play/<slug>` — open a saved search and start its slideshow straight away. */

import { resolveSavedSearchLink } from '@/server/saved-search-link';

export const dynamic = 'force-dynamic';

export default async function PlaySavedSearchPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return resolveSavedSearchLink(slug, 'play');
}

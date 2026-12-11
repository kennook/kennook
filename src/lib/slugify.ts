/**
 * URL-safe slug from arbitrary text — used for saved-search vanity URLs
 * (`/s/<slug>`). Lowercase, letters/numbers kept, everything else collapsed to
 * single hyphens, trimmed, capped. Unicode letters are folded to ASCII where a
 * decomposition exists (é → e), then dropped otherwise. Falls back to 'search'
 * so the result is never empty.
 */
export function slugify(input: string): string {
  const s = (input ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip combining diacritics
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, ''); // re-trim in case the slice landed on a hyphen
  return s || 'search';
}

import { NextResponse, type NextRequest } from 'next/server';
import { isLocalAppHost } from '@/lib/app-variant';

/**
 * Web-app manifest, per host. Makes KenNook installable as a desktop/mobile PWA.
 *
 * Why it exists: Chrome grants an INSTALLED PWA autoplay-with-sound, and that
 * permission survives a page reload — including the silent auto-update reload a
 * new release triggers. `display: 'standalone'` is the part that matters there.
 *
 * Two apps: installing from `local.<vanity>` gives "KenNook Local" (green icon
 * with a house badge), which talks to the library over the home network only;
 * installing from `<vanity>` gives the regular "KenNook", which works anywhere.
 * An installed app is bound to its origin, so on phones neither one hops to the
 * other's address (see isPinnedApp in net-hop.ts). Icons come from
 * scripts/gen-pwa-icons.mjs.
 *
 * A route handler rather than app/manifest.ts so it can read the Host header;
 * the root layout links it.
 */
export const dynamic = 'force-dynamic';

export function GET(req: NextRequest) {
  const local = isLocalAppHost(req.headers.get('host'));
  const sfx = local ? '-local' : '';
  const bg = local ? '#14532D' : '#1A1815';
  return NextResponse.json(
    {
      id: '/',
      name: local ? 'KenNook Local' : 'KenNook',
      short_name: local ? 'KN Local' : 'KenNook',
      description: local
        ? 'Your KenNook library over your home network.'
        : 'Your personal media library, smarter.',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#1A1815',
      theme_color: bg,
      orientation: 'any',
      icons: [
        { src: `/icon-192${sfx}.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `/icon-512${sfx}.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: `/icon-512-maskable${sfx}.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    },
    { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' } },
  );
}

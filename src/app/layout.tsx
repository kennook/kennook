import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import { isLocalAppHost } from '@/lib/app-variant';
import { TRPCProvider } from '@/lib/trpc-client';
import { TooltipLayer } from '@/components/TooltipLayer';
import { LocalSwitch } from '@/components/LocalSwitch';
import './globals.css';

// Per host: `local.<vanity>` installs as "KenNook Local" with the green
// house-badge icon, everything else as "KenNook" (see manifest.webmanifest).
export async function generateMetadata(): Promise<Metadata> {
  const local = isLocalAppHost((await headers()).get('host'));
  const appName = local ? 'KenNook Local' : 'KenNook';
  return {
    title: 'KenNook',
    description: 'Your personal media library, smarter.',
    manifest: '/manifest.webmanifest',
    icons: {
      icon: [{ url: '/favicon.svg', type: 'image/svg+xml' }],
      apple: [{ url: local ? '/apple-touch-icon-local.png' : '/apple-touch-icon.png', sizes: '180x180' }],
    },
    // Installed-PWA hints. The manifest is what makes it installable — an
    // installed PWA gets Chrome autoplay-with-sound that survives the
    // auto-update reload. These round out the install / standalone experience
    // (iOS takes the home-screen name from appleWebApp.title).
    applicationName: appName,
    appleWebApp: { capable: true, title: appName, statusBarStyle: 'black-translucent' },
  };
}

// Disable pinch + double-tap zoom on mobile. The viewer's video element
// triggers iOS Safari's tap-to-zoom heuristic when the user taps near
// the native controls, which throws the layout off and competes with
// our chrome. Trading away page zoom is acceptable here because the
// content (photos / videos) is already presented at the right scale.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  // Lay the page out under the status bar / home indicator. Required by the
  // installed iOS app's black-translucent status bar: without it iOS shifts the
  // whole page down by the status-bar height, cutting off bottom sheets (the
  // profile menu). The mobile tree pads with env(safe-area-inset-*) throughout.
  viewportFit: 'cover',
  themeColor: '#1A1815',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <TRPCProvider>{children}</TRPCProvider>
        <TooltipLayer />
        <LocalSwitch />
      </body>
    </html>
  );
}

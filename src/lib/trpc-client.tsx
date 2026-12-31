'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import { useState } from 'react';
import superjson from 'superjson';
import type { AppRouter } from '@/server/routers/_app';
import { PreferencesProvider } from '@/lib/preferences';
import { CurrentUserProvider } from '@/lib/current-user';
import { SyncProvider, SESSION_ID } from '@/lib/sync';
import { ViewedBackfill } from '@/components/ViewedBackfill';
import { ReloadPrompt } from '@/components/ReloadPrompt';
import { LanFallback } from '@/components/LanFallback';
import { DiskWake } from '@/components/DiskWake';
import { VolumeSync } from '@/lib/volume-sync';
import { LastPlace } from '@/components/LastPlace';
import { Suspense } from 'react';
import { ConnectionGuard, AppErrorBoundary } from '@/components/ConnectionGuard';
import { ScreensaverShroud } from '@/components/ScreensaverShroud';

export const trpc = createTRPCReact<AppRouter>();

export function TRPCProvider({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: [
        httpBatchLink({
          url: '/api/trpc',
          transformer: superjson,
          // Per-request headers:
          //   x-kennook-session — stable per-tab id; lets server-published
          //                       sync events be skipped by their originator.
          //   x-kennook-library — pulled fresh from window.location each
          //                       time, so changing `?lib=` mid-session
          //                       routes the next request to the right
          //                       library without re-creating the client.
          //                       `?ws=` is still read as a back-compat
          //                       fallback for any bookmarked old URLs.
          headers() {
            const headers: Record<string, string> = {
              'x-kennook-session': SESSION_ID,
            };
            if (typeof window !== 'undefined') {
              const params = new URLSearchParams(window.location.search);
              const lib = params.get('lib') ?? params.get('ws');
              if (lib) headers['x-kennook-library'] = lib;
            }
            return headers;
          },
        }),
      ],
    }),
  );

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <PreferencesProvider>
          <CurrentUserProvider>
            <SyncProvider>
              <ViewedBackfill />
              <ReloadPrompt />
              {/* Overlay sits ABOVE the boundary so it stays visible even if a
                  child render crashes during the outage. */}
              <ConnectionGuard />
              {/* local. page lost the LAN → hop to the relay (see LanFallback). */}
              <LanFallback />
              {/* Spin up sleeping media drives while someone's browsing. */}
              <DiskWake />
              <VolumeSync />
              {/* Installed app: restore the last filters/search on launch. */}
              <Suspense fallback={null}><LastPlace /></Suspense>
              <AppErrorBoundary>
                <ScreensaverShroud>{children}</ScreensaverShroud>
              </AppErrorBoundary>
            </SyncProvider>
          </CurrentUserProvider>
        </PreferencesProvider>
      </QueryClientProvider>
    </trpc.Provider>
  );
}

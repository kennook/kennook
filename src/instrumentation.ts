/**
 * Next.js startup hook (runs once when the server boots, in BOTH dev and prod).
 *
 * CRITICAL: Next.js AWAITS `register()` before the server starts serving
 * requests — so this function must return fast and NEVER block on slow work.
 * mDNS discovery and (especially) loading the heavy AI stack
 * (onnxruntime + transformers) to warm the embed worker take real time on a
 * modest box; awaiting them here made the very first page load hang for minutes.
 * We now kick both off in the BACKGROUND so the server serves immediately; the
 * warm-up finishes on its own (only the first search waits for it, once).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  // Remote-access gate for relayed requests (server.mjs reads it off globalThis;
  // until it's installed, relayed requests are refused — fail closed).
  void import('@/server/relay-gate')
    .then(({ installRelayGate }) => installRelayGate())
    .catch((err) => console.error('[startup] relay gate failed:', err));

  // mDNS advertise + the "connect a device" banner. Fire-and-forget.
  void import('@/server/discovery')
    .then(({ startDiscovery }) => startDiscovery())
    .catch((err) => console.error('[startup] discovery failed:', err));

  // Pre-spawn + warm the search embed worker (loads the CLIP model). This import
  // alone drags in onnxruntime/transformers, so keep it OFF the startup path.
  void import('@/ai/embed-client')
    .then(({ warmEmbedWorker }) => warmEmbedWorker())
    .catch((err) => console.error('[startup] embed warm failed:', err));

  // Cloud agent — resumes heartbeat if this instance is already enrolled. A
  // no-op unless KENNOOK_CLOUD_ENABLED opts in, so the default build stays
  // strictly LAN-only. Fire-and-forget; a cloud hiccup never affects boot.
  void import('@/server/cloud/agent')
    .then(({ startCloudAgent }) => startCloudAgent())
    .catch((err) => console.error('[startup] cloud agent failed:', err));
}

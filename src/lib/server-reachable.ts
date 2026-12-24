/** Is the KenNook server answering? Any non-5xx counts (same rule as the sync
 *  heartbeat), so an auth hiccup doesn't read as an outage. Used by the video
 *  players to tell a server outage apart from a genuinely broken file. */
export async function serverReachable(timeoutMs = 2500): Promise<boolean> {
  try {
    const res = await fetch('/api/sync/state', { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    return res.status < 500;
  } catch {
    return false;
  }
}

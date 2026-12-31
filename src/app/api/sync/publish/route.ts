import type { NextRequest } from 'next/server';
import { publishToUser, setScreensaverState, setAudioSolo, setAudioVolume } from '@/server/sync-broker';
import { getSession } from '@/server/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Forwards a client-originated sync event to all other sessions for the
 * same user. The payload is opaque to the server — the client constructs
 * the envelope (including its `sessionId` for self-echo suppression) and
 * the server just fans it out via SSE.
 *
 * Server-initiated events (from tRPC mutations) bypass this route and call
 * `publishToUser` directly. This endpoint exists for client-only state
 * that the server doesn't otherwise know about — currently: screensaver
 * on/off.
 */
export async function POST(req: NextRequest) {
  let payload: unknown;
  try { payload = await req.json(); }
  catch { return new Response('Invalid JSON', { status: 400 }); }

  // Every client-published event is PER-USER UI/device state — the screensaver
  // and the solo-audio (unmute) rule — so it only reaches the signed-in user's
  // own windows/devices, never other accounts. Screensaver additionally
  // persists under the user's id so a (re)connecting tab syncs to their truth.
  const userId = getSession(req.headers.get('cookie')).userId;
  const env = payload as { sessionId?: string; event?: { type?: string; open?: boolean; owner?: string; volume?: unknown } };
  const evt = env?.event;
  if (evt?.type === 'screensaver' && typeof evt.open === 'boolean') {
    setScreensaverState(userId, evt.open, evt.owner ?? null);
  } else if (evt?.type === 'audio.unmuted') {
    // Persist the solo owner (origin session) so cross-process devices mute via
    // the poll — the in-memory publishToUser below only reaches this process.
    setAudioSolo(userId, `${Date.now()}:${env.sessionId ?? ''}`);
  } else if (evt?.type === 'audio.volume') {
    const v = Number(evt.volume);
    if (!Number.isFinite(v) || v < 0 || v > 1) return new Response('Bad volume', { status: 400 });
    setAudioVolume(userId, `${Date.now()}:${(env.sessionId ?? '').replace(/:/g, '')}:${Math.round(v * 100) / 100}`);
  }
  publishToUser(userId, payload);
  return new Response(null, { status: 204 });
}

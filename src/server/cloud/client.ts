/**
 * Thin typed client for the KenNook cloud spine HTTP API. Shapes mirror the
 * handlers exactly (snake_case as the API returns). Every call has a short
 * timeout and surfaces errors to the caller, which is responsible for swallowing
 * them — the agent must never let a cloud hiccup affect the local app.
 */

import { CLOUD_API_URL } from './config';

const TIMEOUT_MS = 15_000;

async function call<T>(pathname: string, init: RequestInit): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${CLOUD_API_URL}${pathname}`, {
      ...init,
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : {};
    if (!res.ok) {
      throw new Error(`spine ${pathname} → ${res.status} ${(body as { error?: string }).error ?? ''}`.trim());
    }
    return body as T;
  } finally {
    clearTimeout(t);
  }
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

// ── Enrollment (unauthenticated) ─────────────────────────────────────────────

export interface EnrollStartResp {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  interval: number;    // seconds between polls
  expires_in: number;  // seconds until the code dies
}
export function enrollStart(): Promise<EnrollStartResp> {
  return call<EnrollStartResp>('/enroll/start', { method: 'POST', body: '{}' });
}

export type EnrollPollResp =
  | { status: 'pending' }
  | { status: 'approved'; agent_id: string; hash: string; token: string };
export function enrollPoll(deviceCode: string): Promise<EnrollPollResp> {
  return call<EnrollPollResp>('/enroll/poll', {
    method: 'POST',
    body: JSON.stringify({ device_code: deviceCode }),
  });
}

// ── Agent (bearer-token) ─────────────────────────────────────────────────────

export interface HeartbeatBody {
  version?: string;
  buildId?: string;
  health?: string;
  ipv4?: string[];
}
export interface RelayUsage {
  period: string;            // UTC month, `2026-12`
  relayBytes: number;
  quotaBytes: number | null; // null = unlimited
  entitled: boolean;
  allowed: boolean;          // entitled AND under quota
}
export interface HeartbeatResp {
  entitlements: {
    tier: string;
    membershipActive: boolean;
    features: { remoteAccess: boolean; cloudAI: boolean; metadataSync: boolean };
  };
  entitlements_ttl: number;
  /** `local` = the stable on-network name (`local.<name>.<zone>`) → LAN IPs. */
  vanity?: { name: string; hostname: string; local?: string } | null;
  vanity_zone?: string | null;
  /** This agent's public IP as the spine sees it (heartbeat source address). */
  public_ip?: string;
  /** Remote-access relay this agent should hold a tunnel to (null = none). */
  relay?: { host: string } | null;
  /** This month's relay usage for the account (null if the spine couldn't read it). */
  usage?: RelayUsage | null;
  commands: unknown[];
  server_time: string;
}
export function heartbeat(token: string, body: HeartbeatBody): Promise<HeartbeatResp> {
  return call<HeartbeatResp>('/agent/heartbeat', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify(body),
  });
}

export interface AgentMeResp { agent_id: string; account_id: string; hash: string }
export function getMe(token: string): Promise<AgentMeResp> {
  return call<AgentMeResp>('/agent/me', { method: 'GET', headers: authHeaders(token) });
}

// ── Certificate issuance (bearer-token) ──────────────────────────────────────
// POST submits the agent's locally-generated CSR (field is `csr`); the spine
// marks the row `issuing`, async-invokes the ACME issuer, and returns 202. GET
// polls: `issued` carries the PEM under `certificate` (leaf+chain concatenated)
// and the `domain`; `failed` carries the issuer's error; otherwise
// `issuing`/`none` (a stuck `issuing` is still bounded by the caller's timeout).

export interface SubmitCsrResp { status: 'issuing' }
export function submitCsr(token: string, csr: string): Promise<SubmitCsrResp> {
  return call<SubmitCsrResp>('/agent/cert', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ csr }),
  });
}

export type PollCertResp =
  | { status: 'issued'; domain: string | null; certificate: string }
  | { status: 'issuing' }
  | { status: 'failed'; error: string }
  | { status: 'none' };
export function pollCert(token: string): Promise<PollCertResp> {
  return call<PollCertResp>('/agent/cert', { method: 'GET', headers: authHeaders(token) });
}

// ── Vanity hostname (bearer-token) ───────────────────────────────────────────
// Claim (or rename to) `<name>.<vanity zone>`. Errors surface as the thrown
// `spine /agent/vanity → <status> <code>` message: invalid_name / name_taken /
// name_reserved.
export interface ClaimVanityResp { vanity: { name: string; hostname: string; local?: string } }
export function claimVanity(token: string, name: string): Promise<ClaimVanityResp> {
  return call<ClaimVanityResp>('/agent/vanity', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ name }),
  });
}

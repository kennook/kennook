'use client';

/**
 * Admin control for connecting this instance to the KenNook cloud (the spine).
 * Device-code flow: click Connect → a short code + link appear → approve it in
 * the cloud in your browser → this card flips to "Connected" once the agent's
 * background poll sees the approval. All cloud work is off unless the operator
 * opted in via env, so this card is honest about that state too.
 */

import { useState } from 'react';
import { trpc } from '@/lib/trpc-client';
import type { CloudStatus } from '@/server/cloud/agent';

export function CloudConnection() {
  const utils = trpc.useUtils();
  const status = trpc.cloud.status.useQuery(undefined, {
    // While an enrollment is pending — or a cert is being issued — poll so the
    // card updates on its own the moment the background agent makes progress.
    refetchInterval: (q) => (q.state.data?.connecting || q.state.data?.certPending ? 3000 : false),
  });
  const s = status.data;

  const connect = trpc.cloud.connect.useMutation({ onSettled: () => utils.cloud.status.invalidate() });
  const cancel = trpc.cloud.cancel.useMutation({ onSettled: () => utils.cloud.status.invalidate() });
  const disconnect = trpc.cloud.disconnect.useMutation({ onSettled: () => utils.cloud.status.invalidate() });
  const requestCert = trpc.cloud.requestCert.useMutation({ onSettled: () => utils.cloud.status.invalidate() });

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-6 max-w-2xl">
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-sm font-medium text-zinc-200">Cloud connection</h2>
        <StatusChip s={s} />
      </div>
      <p className="text-xs text-zinc-500 mb-5 leading-relaxed">
        Connect this instance to the KenNook cloud for a real hostname + HTTPS
        (which also gives every browser HTTP/2, ending the multi-window connection
        crunch), remote access, and membership features. Your media never leaves
        this machine — only a secure identity + heartbeat.
      </p>

      {!s ? (
        <div className="text-xs text-zinc-500">Loading…</div>
      ) : !s.enabled ? (
        <div className="text-xs text-zinc-400 bg-zinc-950/40 ring-1 ring-zinc-800 rounded-md p-3 leading-relaxed">
          Cloud is not enabled on this instance. Set{' '}
          <code className="text-zinc-300">KENNOOK_CLOUD_ENABLED=1</code> and{' '}
          <code className="text-zinc-300">KENNOOK_CLOUD_API_URL</code> (the spine API
          base) in the server environment, then restart.
        </div>
      ) : s.connecting && s.pending ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-zinc-300">
            Approve this instance in the cloud to finish connecting:
          </p>
          <div className="flex items-center gap-3">
            <span className="text-2xl font-semibold tracking-[0.2em] tabular-nums text-emerald-300">
              {s.pending.userCode}
            </span>
            <a
              href={s.pending.verificationUri}
              target="_blank"
              rel="noreferrer"
              className="text-sm text-emerald-400 hover:text-emerald-300 underline underline-offset-2"
            >
              Open approval page ↗
            </a>
          </div>
          <p className="text-xs text-zinc-500">Waiting for approval…</p>
          <button
            onClick={() => cancel.mutate()}
            disabled={cancel.isPending}
            className="self-start text-sm text-zinc-400 hover:text-red-300 transition disabled:opacity-40"
          >
            Cancel
          </button>
        </div>
      ) : s.enrolled ? (
        <div className="flex flex-col gap-4">
          <Entitlements s={s} />
          <VanityName s={s} />
          <RemoteAccess s={s} />
          <Certificate
            s={s}
            onRequest={() => requestCert.mutate()}
            requesting={requestCert.isPending}
          />
          <div className="text-[11px] text-zinc-600 font-mono truncate">agent {s.agentId}</div>
          <button
            onClick={() => disconnect.mutate()}
            disabled={disconnect.isPending}
            className="self-start text-sm text-zinc-400 hover:text-red-300 transition disabled:opacity-40"
          >
            {disconnect.isPending ? 'Disconnecting…' : 'Disconnect this instance'}
          </button>
        </div>
      ) : (
        <button
          onClick={() => connect.mutate()}
          disabled={connect.isPending}
          className="bg-zinc-200 text-zinc-900 rounded-md px-3 py-1.5 text-sm font-medium
                     hover:bg-white disabled:opacity-40 transition"
        >
          {connect.isPending ? 'Starting…' : 'Connect this instance'}
        </button>
      )}

      {(connect.error || s?.lastError) && (
        <div className="text-xs text-red-400 mt-3">{connect.error?.message ?? s?.lastError}</div>
      )}
    </div>
  );
}

function StatusChip({ s }: { s: CloudStatus | undefined }) {
  const [label, cls] = !s || !s.enabled
    ? ['Off', 'bg-zinc-800 text-zinc-400']
    : s.enrolled
      ? ['Connected', 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30']
      : s.connecting
        ? ['Connecting…', 'bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30']
        : ['Not connected', 'bg-zinc-800 text-zinc-400'];
  return <span className={`text-xs px-2 py-0.5 rounded-full ${cls}`}>{label}</span>;
}

function Entitlements({ s }: { s: CloudStatus }) {
  const e = s.entitlements;
  if (!e) return <div className="text-xs text-zinc-500">Fetching membership…</div>;
  return (
    <div className="flex flex-col gap-2">
      <div className="text-sm text-zinc-200">
        Plan: <span className="font-medium">{e.tier}</span>
        {e.membershipActive
          ? <span className="ml-2 text-emerald-300">· membership active</span>
          : <span className="ml-2 text-zinc-500">· free</span>}
      </div>
      <div className="flex flex-wrap gap-2 text-[11px]">
        <Feature on={e.features.remoteAccess} label="Remote access" />
        <Feature on={e.features.cloudAI} label="Cloud AI" />
        <Feature on={e.features.metadataSync} label="Metadata sync" />
      </div>
    </div>
  );
}

function Feature({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={`px-2 py-0.5 rounded-full ring-1 ${on
      ? 'text-emerald-300 ring-emerald-700/60'
      : 'text-zinc-500 ring-zinc-700'}`}>
      {label} {on ? 'on' : 'off'}
    </span>
  );
}

/** Pick (or change) this instance's friendly hostname — `<name>.kennook.net`. */
function VanityName({ s }: { s: CloudStatus }) {
  const utils = trpc.useUtils();
  const current = s.vanity && s.vanityZone ? s.vanity.slice(0, -(s.vanityZone.length + 1)) : '';
  const [name, setName] = useState(current);
  const [editing, setEditing] = useState(!s.vanity);
  const claim = trpc.cloud.claimVanity.useMutation({
    onSuccess: () => setEditing(false),
    onSettled: () => utils.cloud.status.invalidate(),
  });
  if (!s.vanityZone) return null; // spine doesn't offer names (yet)

  const clean = name.trim().toLowerCase();
  const valid = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){2,31}$/.test(clean);

  return (
    <div className="flex flex-col gap-2 border-t border-zinc-800 pt-4">
      <div className="flex items-center justify-between">
        <span className="text-sm text-zinc-200">Your address</span>
        {s.vanity && !editing && (
          <button onClick={() => { setName(current); setEditing(true); claim.reset(); }} className="text-xs text-zinc-400 hover:text-zinc-200 transition">
            Change
          </button>
        )}
      </div>
      {s.vanity && !editing ? (
        <div className="text-sm font-mono text-emerald-300 truncate">{s.vanity}</div>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => { e.preventDefault(); if (valid && !claim.isPending) claim.mutate({ name: clean }); }}
        >
          <div className="flex items-center gap-0 rounded-md ring-1 ring-zinc-700 focus-within:ring-emerald-500/60 bg-zinc-950/60 overflow-hidden max-w-md">
            <input
              value={name}
              onChange={(e) => { setName(e.target.value); claim.reset(); }}
              placeholder="yourname"
              autoFocus={!!s.vanity}
              spellCheck={false}
              autoCapitalize="off"
              maxLength={32}
              className="flex-1 min-w-0 bg-transparent px-3 py-1.5 text-sm font-mono text-zinc-100 placeholder:text-zinc-600 outline-none"
            />
            <span className="pr-3 text-sm font-mono text-zinc-500 select-none">.{s.vanityZone}</span>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="submit"
              disabled={!valid || claim.isPending || clean === current}
              className="text-sm text-emerald-400 hover:text-emerald-300 transition disabled:opacity-40"
            >
              {claim.isPending ? 'Claiming…' : s.vanity ? 'Rename' : 'Claim name'}
            </button>
            {s.vanity && (
              <button type="button" onClick={() => setEditing(false)} className="text-sm text-zinc-500 hover:text-zinc-300 transition">
                Cancel
              </button>
            )}
          </div>
          {claim.error ? (
            <div className="text-xs text-amber-400">{claim.error.message}</div>
          ) : (
            <p className="text-xs text-zinc-500">
              {clean && !valid
                ? '3–32 lowercase letters, numbers or single hyphens, starting with a letter.'
                : 'A friendly name for this instance. Your certificate is re-issued to include it (about a minute).'}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(b >= 1e11 ? 0 : 1)} GB` : `${Math.round(b / 1e6)} MB`);

/** Remote access through the relay: tunnel state + this month's allowance. */
function RemoteAccess({ s }: { s: CloudStatus }) {
  if (!s.vanity) return null;
  const u = s.entitlements?.relayUsage ?? null;
  const t = s.relay;
  const pct = u?.quotaBytes ? Math.min(100, (u.relayBytes / u.quotaBytes) * 100) : 0;
  const nextMonth = (() => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
      .toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
  })();
  return (
    <div className="flex flex-col gap-2 border-t border-zinc-800 pt-4">
      <div className="flex items-center justify-between">
        <span className="text-sm text-zinc-200">Remote access</span>
        <span className={`text-xs ${t?.state === 'connected' ? 'text-emerald-400' : 'text-amber-400'}`}>
          {t?.state === 'connected' ? '● connected' : t ? `● ${t.state}` : '● not running'}
        </span>
      </div>
      {t?.state !== 'connected' && (
        <p className="text-xs text-zinc-500">
          {t?.detail ?? (s.tlsActive ? 'Waiting for the cloud to assign a relay…' : 'Start with pnpm start:tls to reach this instance from anywhere.')}
        </p>
      )}
      {u && !u.entitled && (
        <p className="text-xs text-amber-400">Remote access isn&apos;t included in this account&apos;s plan.</p>
      )}
      {u && u.entitled && (
        <>
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>This month</span>
            <span>{u.quotaBytes ? `${gb(u.relayBytes)} of ${gb(u.quotaBytes)}` : `${gb(u.relayBytes)} (unlimited)`}</span>
          </div>
          {u.quotaBytes && (
            <div className="h-1.5 rounded bg-zinc-800 overflow-hidden">
              <div
                className={`h-full ${pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-400' : 'bg-emerald-500'}`}
                style={{ width: `${pct}%` }}
              />
            </div>
          )}
          {!u.allowed && (
            <p className="text-xs text-red-300">
              Monthly limit reached — remote access is paused until {nextMonth}. Home network access is unaffected.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Certificate({ s, onRequest, requesting }: {
  s: CloudStatus;
  onRequest: () => void;
  requesting: boolean;
}) {
  // Cert issuance isn't opted into on this instance.
  if (!s.certZone) {
    return (
      <div className="border-t border-zinc-800 pt-4 text-xs text-zinc-500 leading-relaxed">
        TLS certificate issuance isn&apos;t configured. Set{' '}
        <code className="text-zinc-300">KENNOOK_CLOUD_CERT_ZONE</code> (e.g.{' '}
        <code className="text-zinc-300">d.kennook.dev</code>) to get a wildcard HTTPS
        certificate for this instance&apos;s hostname.
      </div>
    );
  }
  const busy = requesting || s.certPending;
  return (
    <div className="flex flex-col gap-2 border-t border-zinc-800 pt-4">
      <div className="flex items-center justify-between">
        <span className="text-sm text-zinc-200">TLS certificate</span>
        {s.cert
          ? <ExpiryChip notAfter={s.cert.notAfter} />
          : <span className="text-xs text-zinc-500">{busy ? 'issuing…' : 'none yet'}</span>}
      </div>
      {s.cert ? (
        <>
          <div className="text-xs text-zinc-400 font-mono truncate">{s.cert.domain}</div>
          {s.secureUrls.length > 0 && (
            <div className="flex flex-col gap-1 mt-1">
              <div className="flex items-center gap-2 text-xs text-zinc-500">
                <span>Secure addresses</span>
                <span className={s.tlsActive ? 'text-emerald-400' : 'text-amber-400'}>
                  {s.tlsActive ? '● serving HTTPS / HTTP-2' : '● not serving TLS — start with pnpm start:tls'}
                </span>
              </div>
              {s.secureUrls.map((u) => (
                <a
                  key={u}
                  href={u}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-mono text-emerald-300 hover:text-emerald-200 truncate"
                >
                  {u}
                </a>
              ))}
            </div>
          )}
        </>
      ) : (
        <p className="text-xs text-zinc-500">
          No certificate yet{busy ? '' : ' — request one to enable HTTPS / HTTP-2 on this instance’s hostname.'}
        </p>
      )}
      {s.certError && !busy && (
        <div className="text-xs text-amber-400">Last attempt failed: {s.certError}</div>
      )}
      <button
        onClick={onRequest}
        disabled={busy}
        className="self-start text-sm text-emerald-400 hover:text-emerald-300 transition disabled:opacity-40"
      >
        {busy ? 'Issuing…' : s.cert ? 'Renew certificate' : 'Request certificate'}
      </button>
    </div>
  );
}

function ExpiryChip({ notAfter }: { notAfter: number | null }) {
  if (!notAfter) return <span className="text-xs text-emerald-300">issued</span>;
  const days = Math.round((notAfter - Date.now()) / 86_400_000);
  const cls = days < 0 ? 'text-red-300' : days < 15 ? 'text-amber-300' : 'text-emerald-300';
  return <span className={`text-xs ${cls}`}>{days < 0 ? 'expired' : `expires in ${days}d`}</span>;
}

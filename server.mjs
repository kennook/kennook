/**
 * KenNook native TLS terminator (opt-in) — "Slice 2b".
 *
 * Serves the built Next app directly over HTTP/2 + TLS using the wildcard cert
 * the cloud agent obtained (data/cloud/certs/), so no separate reverse proxy
 * (caddy) is needed. HTTP/2 multiplexing is the point: one browser connection
 * instead of the 6-per-origin HTTP/1.1 cap, which ends the multi-window
 * connection clog.
 *
 * OPT-IN + NON-BREAKING: this is an ALTERNATE entry point (`pnpm start:tls`).
 * The default `next start` / `pnpm start:prod` path is untouched. And even here,
 * with no cert on disk we fall back to plain HTTP on KENNOOK_PORT — i.e. exactly
 * today's behavior — so nothing breaks before a cert exists.
 *
 * Env:
 *   KENNOOK_TLS_PORT            TLS listen port (default 443). Binding 443 needs
 *                               privilege — same as caddy does today. On Linux:
 *                               `setcap 'cap_net_bind_service=+ep' $(command -v node)`
 *                               or run under a service manager that grants it.
 *   KENNOOK_PORT                plain-HTTP fallback port when no cert (default 3001).
 *   KENNOOK_HOST                bind host (default '::' — dual-stack, like start:prod).
 *   KENNOOK_HTTP_REDIRECT_PORT  if set, also bind this port and 308-redirect to HTTPS.
 *   KENNOOK_DATA_ROOT           data dir (default ./data); cert lives under cloud/certs.
 *
 * Why the http2 adapter below: Next's Node request handler assumes an HTTP/1
 * ServerResponse and copies req.headers into a Web Headers for Route Handlers.
 * Over HTTP/2 that breaks two ways — a missing `_implicitHeader` and the ':'
 * pseudo-headers. The adapter bridges both. Validated (harness) across RSC
 * render, SSE (incremental), byte-range, static, and POST bodies. `allowHTTP1`
 * keeps a transparent HTTP/1.1 fallback for any client that can't do h2.
 */
import { createSecureServer } from 'node:http2';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import next from 'next';

const DATA_ROOT = process.env.KENNOOK_DATA_ROOT ?? './data';
const CERTS_DIR = path.join(DATA_ROOT, 'cloud', 'certs');
const KEY_PATH = path.join(CERTS_DIR, 'key.pem');
const CHAIN_PATH = path.join(CERTS_DIR, 'fullchain.pem');
const TLS_PORT = Number(process.env.KENNOOK_TLS_PORT ?? 443);
const HTTP_PORT = Number(process.env.KENNOOK_PORT ?? 3001);
const HOST = process.env.KENNOOK_HOST ?? '::';

/**
 * HTTP/2 server options. Node counts data queued for a stream against the
 * connection's memory budget and does NOT give it back when the client resets
 * that stream — and video scrubbing resets range requests many times a second
 * (so do quick like/tag/bookmark bursts alongside a playing video). With the
 * 10 MB default the budget ran out after ~150 cancels: Node then refused every
 * new request (ENHANCE_YOUR_CALM) and killed the connection, which Chrome
 * reports as ERR_HTTP2_PROTOCOL_ERROR on everything in flight.
 * Two-part fix: a roomier budget, plus recycleSession() below so the leak can
 * never accumulate on one long-lived connection.
 */
const H2_OPTIONS = { maxSessionMemory: 256 /* MB */ };
/** Streams per connection before we ask the browser to move to a fresh one. */
const H2_STREAMS_PER_SESSION = 1000;

/** Graceful GOAWAY (NO_ERROR) after H2_STREAMS_PER_SESSION streams: in-flight
 *  requests finish, the browser opens a new connection for the next ones. */
function recycleSessions(server) {
  server.on('session', (session) => {
    let n = 0;
    session.on('stream', () => {
      if (++n === H2_STREAMS_PER_SESSION && !session.closed && !session.destroyed) session.close();
    });
  });
}

function haveCert() {
  try { return fs.existsSync(KEY_PATH) && fs.existsSync(CHAIN_PATH); } catch { return false; }
}
function loadCert() {
  return { key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(CHAIN_PATH) };
}

/** Bridge an HTTP/2 request/response so Next's HTTP/1-oriented handler accepts
 *  it. Only touches h2 requests; the h1 path is byte-for-byte unchanged. */
function adaptHttp2(req, res) {
  // Snapshot method/url first — on the h2 compat request these getters read
  // :method / :path out of req.headers, so we must read them before swapping it.
  const method = req.method;
  const url = req.url;
  // Hand Next a headers object free of ':'-prefixed HTTP/2 pseudo-headers, which
  // a Web Headers object (used by Route Handlers) rejects.
  const clean = Object.create(null);
  for (const k in req.headers) if (k.charCodeAt(0) !== 58 /* ':' */) clean[k] = req.headers[k];
  // HTTP/2 carries the host in :authority, not Host. Keep it as `host` so
  // anything reading the Host header (per-host manifest / app name) sees it.
  if (!clean.host && req.headers[':authority']) clean.host = req.headers[':authority'];
  Object.defineProperty(req, 'headers', { value: clean, configurable: true, writable: true });
  Object.defineProperty(req, 'method', { value: method, configurable: true, writable: true });
  Object.defineProperty(req, 'url', { value: url, configurable: true, writable: true });
  // Polyfill the HTTP/1-only ServerResponse internal Next calls when flushing
  // headers implicitly.
  if (typeof res._implicitHeader !== 'function') {
    res._implicitHeader = () => { if (!res.headersSent) res.writeHead(res.statusCode || 200); };
  }
  // When the client resets a stream (RST_STREAM — e.g. a video seek), Node's
  // h2 compat response often reports writableFinished=true even though we never
  // called end(). Next treats that as "completed normally", so it never aborts
  // req.signal or cancels the body stream: the pipe hangs forever and holds the
  // file open (one leaked fd per seek). Only report finished once end() ran.
  let ended = false;
  const end = res.end;
  res.end = function (...args) { ended = true; return end.apply(this, args); };
  Object.defineProperty(res, 'writableFinished', {
    configurable: true,
    get() { return ended && res.stream.writableFinished; },
  });
}

// Tell the in-process Next app how it's actually being served, so the startup
// banner / connect info advertise the right scheme + port (not Next's :3000).
if (haveCert()) {
  process.env.KENNOOK_LISTEN_SCHEME = 'https';
  process.env.PORT = String(TLS_PORT);
} else {
  process.env.KENNOOK_LISTEN_SCHEME = 'http';
  process.env.PORT = String(HTTP_PORT);
}

const app = next({ dev: false });
const handle = app.getRequestHandler();
await app.prepare();

function onRequest(req, res) {
  if (req.httpVersionMajor >= 2) adaptHttp2(req, res);
  // LAN request: this header is only ever set by the relayed listener below.
  delete req.headers['x-kennook-relayed'];
  dispatch(req, res);
}

function dispatch(req, res) {
  handle(req, res).catch((e) => {
    console.error('[request] handler error:', e);
    try { if (!res.headersSent) res.statusCode = 500; res.end('Internal Server Error'); } catch { /* already gone */ }
  });
}

// ── Remote access (cloud relay) ─────────────────────────────────────────────
// Remote browsers reach us through an outbound tunnel (cloud-tunnel.mjs) whose
// streams land on a SEPARATE loopback-only TLS listener. Same cert, same app —
// but every request is marked relayed and must pass the remote-access gate
// (src/server/relay-gate.ts): real password-protected sessions only.

/** local socket port → remote client IP (the tunnel knows it; TLS hides it). */
const relayedClientIp = new Map();
/** Sign-in attempts per remote IP — slows password guessing over the internet. */
const signInAttempts = new Map();
const SIGNIN_WINDOW_MS = 10 * 60_000;
const SIGNIN_MAX = 10;

function signInLimited(ip) {
  const now = Date.now();
  const hits = (signInAttempts.get(ip) ?? []).filter((t) => now - t < SIGNIN_WINDOW_MS);
  hits.push(now);
  signInAttempts.set(ip, hits);
  if (signInAttempts.size > 10_000) signInAttempts.clear();
  return hits.length > SIGNIN_MAX;
}

function onRelayedRequest(req, res) {
  if (req.httpVersionMajor >= 2) adaptHttp2(req, res);
  const ip = relayedClientIp.get(req.socket?.remotePort) ?? '';
  req.headers['x-kennook-relayed'] = '1';
  if (ip) req.headers['x-forwarded-for'] = ip;
  const gate = globalThis.__kennookRelayGate;
  const verdict = gate
    ? gate(req.method, req.url ?? '/', req.headers.cookie, req.headers.accept)
    : { allow: false, status: 503 }; // gate not installed yet → fail closed
  if (verdict.allow && req.method === 'POST' && (req.url ?? '').split('?')[0] === '/api/auth/select' && signInLimited(ip || '?')) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '600' });
    res.end(JSON.stringify({ error: 'Too many sign-in attempts. Try again in a few minutes.' }));
    return;
  }
  if (!verdict.allow) {
    const headers = { 'cache-control': 'no-store' };
    if (verdict.location) headers.location = verdict.location;
    else headers['content-type'] = 'application/json';
    res.writeHead(verdict.status, headers);
    const msg = verdict.status === 403
      ? 'Not available from outside your home network — sign in with a password-protected account.'
      : verdict.status === 503 ? 'Starting up — try again in a moment.' : 'Sign in required.';
    res.end(verdict.location ? '' : JSON.stringify({ error: msg }));
    return;
  }
  dispatch(req, res);
}

let relayedServer = null;
let relayedPort = null;

/** KENNOOK_H2_DEBUG=1 — log HTTP/2 trouble (frame errors, non-zero stream
 *  resets, GOAWAYs, and the request/response behind them) to pin down
 *  browser-side ERR_HTTP2_PROTOCOL_ERRORs. Off by default: noisy. */
function h2Debug(server, label) {
  if (process.env.KENNOOK_H2_DEBUG === 'media') return h2MediaLog(server, label);
  if (process.env.KENNOOK_H2_DEBUG !== '1') return;
  const t = () => new Date().toISOString().slice(11, 23);
  server.on('session', (session) => {
    const peer = `${session.socket?.remoteAddress}:${session.socket?.remotePort}`;
    session.on('frameError', (type, code, id) => console.error(`[h2 ${label} ${t()}] frameError peer=${peer} type=${type} code=${code} stream=${id}`));
    session.on('goaway', (code, last) => console.error(`[h2 ${label} ${t()}] GOAWAY from client peer=${peer} code=${code} lastStream=${last}`));
    session.on('error', (e) => console.error(`[h2 ${label} ${t()}] session error peer=${peer} ${e.code ?? ''} ${e.message}`));
    session.on('close', () => console.error(`[h2 ${label} ${t()}] session closed peer=${peer}`));
  });
  server.on('stream', (stream, headers) => {
    const req = `${headers[':method']} ${String(headers[':path']).slice(0, 120)}`;
    let resp = null;
    const origRespond = stream.respond.bind(stream);
    stream.respond = (h, o) => { resp = h; return origRespond(h, o); };
    let sent = 0;
    const origWrite = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => { sent += chunk?.length ?? 0; return origWrite(chunk, ...rest); };
    stream.on('error', (e) => console.error(`[h2 ${label} ${t()}] stream error ${req} ${e.code ?? ''} ${e.message}`));
    stream.on('close', () => {
      if (stream.rstCode && stream.rstCode !== 8 /* CANCEL = normal abort */) {
        console.error(`[h2 ${label} ${t()}] stream reset code=${stream.rstCode} ${req} sent=${sent} resp=${JSON.stringify(resp)}`);
      }
    });
  });
}

/** KENNOOK_H2_DEBUG=media: one line per /api/media stream — when it started,
 *  ms to response headers / first byte, bytes, duration, how it ended.
 *  Written to KENNOOK_H2_LOG (a file) if set, else stderr. */
function h2MediaLog(server, label) {
  const file = process.env.KENNOOK_H2_LOG;
  const out = (line) => (file ? fs.appendFile(file, line + '\n', () => {}) : console.error(line));
  const t = () => new Date().toISOString().slice(11, 23);
  let seq = 0;
  server.on('stream', (stream, headers) => {
    const p = String(headers[':path'] ?? '');
    if (!p.startsWith('/api/media/')) return;
    const id = ++seq;
    const t0 = performance.now();
    const peer = stream.session?.socket?.remoteAddress ?? '?';
    const range = headers.range ?? '-';
    let hdrMs = -1, firstMs = -1, sent = 0;
    const origRespond = stream.respond.bind(stream);
    stream.respond = (h, o) => { hdrMs = performance.now() - t0; return origRespond(h, o); };
    const origWrite = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
      if (firstMs < 0) firstMs = performance.now() - t0;
      sent += chunk?.length ?? 0;
      return origWrite(chunk, ...rest);
    };
    // connWin = bytes the client still lets us send on the whole connection
    // (its HTTP/2 connection receive window); near 0 means streams starve.
    const connWin = () => {
      const w = stream.session?.state?.remoteWindowSize;
      return w == null ? 'n/a' : `${(w / 1e6).toFixed(2)}MB`;
    };
    out(`[media ${label} ${t()}] #${id} start peer=${peer} ${range} ${p.slice(11, 47)} connWin=${connWin()}`);
    stream.on('close', () => {
      const dur = performance.now() - t0;
      out(`[media ${label} ${t()}] #${id} end hdr=${hdrMs.toFixed(0)}ms first=${firstMs.toFixed(0)}ms `
        + `sent=${(sent / 1e6).toFixed(2)}MB dur=${dur.toFixed(0)}ms rst=${stream.rstCode ?? 0} connWin=${connWin()}`);
    });
  });
}

function startRelayed() {
  if (process.env.KENNOOK_CLOUD_ENABLED !== '1') return;
  relayedServer = createSecureServer(
    { ...loadCert(), ...H2_OPTIONS, allowHTTP1: true, ALPNProtocols: ['h2', 'http/1.1'] },
    onRelayedRequest,
  );
  relayedServer.on('sessionError', () => {});
  recycleSessions(relayedServer);
  h2Debug(relayedServer, 'relayed');
  relayedServer.on('error', (e) => console.error('[relay listener error]', e.message));
  relayedServer.on('connection', (sock) => {
    const port = sock.remotePort;
    sock.once('close', () => relayedClientIp.delete(port));
  });
  relayedServer.listen(0, '127.0.0.1', async () => {
    relayedPort = relayedServer.address().port;
    const { startTunnel } = await import('./cloud-tunnel.mjs');
    startTunnel({
      credsFile: path.join(DATA_ROOT, 'cloud', 'agent.json'),
      localPort: () => relayedPort,
      onUpstream: (port, ip) => { if (ip) relayedClientIp.set(port, ip); },
    });
  });
}

/** Reload the SecureContext live when the cert on disk changes (renewal, or a
 *  manual swap) — no restart, no dropped connections. Debounced because a cert
 *  write touches several files in quick succession. */
function watchCert(server) {
  let timer = null;
  try {
    fs.watch(CERTS_DIR, (_evt, file) => {
      if (file && !/^(fullchain\.pem|key\.pem)$/.test(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const ctx = loadCert();
          server.setSecureContext(ctx);
          relayedServer?.setSecureContext(ctx);
          console.log('[tls] certificate reloaded');
        }
        catch (e) { console.error('[tls] cert reload failed:', e.message); }
      }, 1000);
    });
  } catch (e) {
    console.error('[tls] could not watch cert dir (renewal needs a restart):', e.message);
  }
}

function maybeRedirect() {
  const rp = process.env.KENNOOK_HTTP_REDIRECT_PORT;
  if (!rp) return;
  const suffix = TLS_PORT === 443 ? '' : `:${TLS_PORT}`;
  http.createServer((req, res) => {
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    res.writeHead(308, { location: `https://${host}${suffix}${req.url}` });
    res.end();
  }).on('error', (e) => console.error('[redirect] error:', e.message))
    .listen(Number(rp), HOST, () => console.log(`KenNook HTTP→HTTPS redirect on ${HOST}:${rp}`));
}

function startTls() {
  const server = createSecureServer(
    { ...loadCert(), ...H2_OPTIONS, allowHTTP1: true, ALPNProtocols: ['h2', 'http/1.1'] },
    onRequest,
  );
  server.on('sessionError', (e) => console.error('[tls sessionError]', e.message));
  recycleSessions(server);
  h2Debug(server, 'lan');
  server.on('error', (e) => console.error('[tls server error]', e.message));
  server.listen(TLS_PORT, HOST, () => {
    // The Next app runs in this same process; this tells it (admin Cloud card)
    // that the secure addresses are actually being served right now.
    process.env.KENNOOK_TLS_ACTIVE = '1';
    console.log(`KenNook serving TLS/HTTP-2 on ${HOST}:${TLS_PORT}`);
  });
  watchCert(server);
  maybeRedirect();
  startRelayed();
}

if (haveCert()) {
  startTls();
} else {
  // No cert yet → serve plain HTTP so the instance is usable on the LAN while
  // the operator connects the cloud. The moment a cert lands on disk we bring
  // TLS/HTTP-2 up IN-PROCESS — no restart — and keep the HTTP listener running
  // as a LAN fallback (e.g. for clients whose DNS can't resolve the cert names).
  const server = http.createServer(onRequest);
  server.on('error', (e) => console.error('[http server error]', e.message));
  server.listen(HTTP_PORT, HOST, () =>
    console.log(`KenNook serving HTTP on ${HOST}:${HTTP_PORT} (no cert yet — TLS will activate once one is issued)`));

  let started = false;
  let timer = null;
  try {
    fs.mkdirSync(CERTS_DIR, { recursive: true, mode: 0o700 });
    const watcher = fs.watch(CERTS_DIR, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (started || !haveCert()) return;
        try {
          startTls();
          started = true;
          watcher.close(); // startTls() installed its own reload watcher
        } catch (e) {
          // e.g. caught the cert mid-write — keep watching; the next write retries.
          console.error('[tls] could not start after cert arrived:', e.message);
        }
      }, 1000);
    });
  } catch (e) {
    console.error('[tls] could not watch for a cert (restart after issuance to enable TLS):', e.message);
  }
}

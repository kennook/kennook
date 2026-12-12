/**
 * Remote access: hold an outbound tunnel to the KenNook relay so this instance
 * is reachable at `https://<vanity>.kennook.net` from anywhere — no port
 * forwarding, and the home's changing IP never matters.
 *
 * END-TO-END: the relay only splices ciphertext. Each remote browser connection
 * arrives here as an HTTP/2 CONNECT stream carrying the browser's raw TLS
 * bytes; we pipe it into a loopback-only TLS listener (server.mjs) that
 * terminates TLS with this instance's own certificate. The relay never holds
 * a key.
 *
 * Protocol (see kennook-cloud/relay): TLS to the relay host, send
 * `KENNOOK-TUNNEL/1 <agent token>\n`, read `OK …\n` / `ERR <code>\n`, then
 * speak HTTP/2 as the SERVER (the relay is the h2 client and opens streams).
 *
 * Driven entirely by data/cloud/agent.json (written by the cloud agent's
 * heartbeat): it connects only when the spine has handed us a relay host and
 * we hold a vanity name, and tears down when either goes away.
 */
import tls from 'node:tls';
import net from 'node:net';
import http2 from 'node:http2';
import fs from 'node:fs';
import { Duplex } from 'node:stream';

const WINDOW = 16 << 20;
const PING_EVERY_MS = 25_000;
const CHECK_EVERY_MS = 30_000;

/** Handle-less Duplex over a socket (re-injecting already-read bytes). Node's
 *  HTTP/2 reads a TLS socket's native handle directly, which would drop bytes
 *  we consumed reading the OK line. */
function wrapSocket(sock, pre) {
  const d = new Duplex({
    read() { sock.resume(); },
    write(chunk, _enc, cb) { sock.write(chunk, cb); },
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });
  if (pre?.length) d.push(pre);
  sock.on('data', (b) => { if (!d.push(b)) sock.pause(); });
  sock.on('end', () => d.push(null));
  sock.on('error', (e) => d.destroy(e));
  sock.on('close', () => d.destroy());
  sock.resume();
  return d;
}

/** null = not enrolled (file gone); undefined = unreadable right now (caught
 *  mid-write) — the caller keeps its current state rather than flapping. */
function readCreds(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return e?.code === 'ENOENT' ? null : undefined; }
  try { return JSON.parse(raw); } catch { return undefined; }
}

/**
 * @param {object} o
 * @param {string} o.credsFile   data/cloud/agent.json
 * @param {() => number | null} o.localPort  loopback port of the relayed TLS listener
 * @param {(port: number, ip: string) => void} o.onUpstream  record client IP for a local socket
 */
export function startTunnel({ credsFile, localPort, onUpstream }) {
  let session = null;
  let connecting = false;
  let current = null; // "host|token" the live session was opened with
  let backoff = 1000;
  let retryAt = 0;
  let lastState = '';
  let lastDetail = null;
  let lastHost = null;
  const state = (s, extra = '') => {
    if (s !== lastState) console.log(`[relay] ${s}${extra ? ` — ${extra}` : ''}`);
    lastState = s;
    lastDetail = extra || null;
  };
  // Read by the in-process Next app (admin Cloud card → getCloudStatus).
  globalThis.__kennookTunnel = {
    status: () => (lastState ? { state: lastState, host: lastHost, detail: lastDetail } : null),
  };

  function desired() {
    const c = readCreds(credsFile);
    if (c === undefined) return undefined;
    if (!c?.token || !c.relayHost || !c.vanity || !localPort()) return null;
    return { host: c.relayHost, token: c.token, key: `${c.relayHost}|${c.token}` };
  }

  function fail(reason, slow = false) {
    connecting = false;
    const wait = slow ? 5 * 60_000 : backoff + Math.floor(Math.random() * backoff * 0.3);
    if (!slow) backoff = Math.min(backoff * 2, 60_000);
    retryAt = Date.now() + wait;
    state('disconnected', `${reason}; retry in ${Math.round(wait / 1000)}s`);
    setTimeout(tick, wait + 50).unref();
  }

  function connect(d) {
    connecting = true;
    lastHost = d.host;
    const [host, port] = d.host.split(':'); // `host[:port]` (port only for local testing)
    const sock = tls.connect({ host, port: Number(port ?? 443), servername: host, minVersion: 'TLSv1.2' });
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30_000);
    const t = setTimeout(() => sock.destroy(new Error('handshake timeout')), 15_000);
    sock.on('error', (e) => { if (connecting) { clearTimeout(t); fail(e.message); } });
    sock.once('secureConnect', () => sock.write(`KENNOOK-TUNNEL/1 ${d.token}\n`));
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(10);
      if (nl < 0) { if (buf.length > 4096) sock.destroy(); return; }
      sock.off('data', onData);
      sock.pause();
      clearTimeout(t);
      const line = buf.subarray(0, nl).toString('utf8').trim();
      if (!line.startsWith('OK')) {
        const code = line.replace(/^ERR\s*/, '') || 'refused';
        sock.destroy();
        // Auth / config refusals won't fix themselves in seconds.
        return fail(`relay refused: ${code}`, /unauthorized|no_vanity|not_entitled/.test(code));
      }
      open(wrapSocket(sock, buf.subarray(nl + 1)), d);
    };
    sock.on('data', onData);
  }

  function open(stream, d) {
    const s = http2.performServerHandshake(stream, {
      settings: { initialWindowSize: WINDOW, maxConcurrentStreams: 1000, enablePush: false },
    });
    session = s;
    current = d.key;
    connecting = false;
    const upAt = Date.now();
    s.setLocalWindowSize?.(WINDOW * 4);
    state('connected', d.host);

    s.on('stream', (st, headers) => {
      if (headers[':method'] !== 'CONNECT') { st.respond({ ':status': 405 }); st.end(); return; }
      const port = localPort();
      if (!port) { st.respond({ ':status': 503 }); st.end(); return; }
      const up = net.connect({ host: '127.0.0.1', port });
      up.setNoDelay(true);
      up.once('connect', () => {
        // The relay's dual-stack listener reports IPv4 clients as `::ffff:a.b.c.d`.
        onUpstream(up.localPort, String(headers['x-kennook-client-ip'] ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, ''));
        st.respond({ ':status': 200 });
        up.pipe(st);
        st.pipe(up);
      });
      const done = () => { up.destroy(); if (!st.destroyed) st.close(http2.constants.NGHTTP2_CANCEL); };
      up.on('error', done);
      up.on('close', done);
      st.on('error', done);
      st.on('close', done);
    });

    const ping = setInterval(() => s.ping((err) => { if (err) s.destroy(); }), PING_EVERY_MS);
    s.on('error', () => {});
    s.on('close', () => {
      clearInterval(ping);
      if (session === s) { session = null; current = null; }
      if (Date.now() - upAt > 60_000) backoff = 1000; // it was healthy; reconnect fast
      fail('tunnel closed');
    });
  }

  function tick() {
    const d = desired();
    if (d === undefined) return;
    if (session && (!d || d.key !== current)) { session.close(); return; } // config changed → reconnect
    if (!d) { if (lastState) state('stopped', 'no relay host or vanity name'); return; }
    if (session || connecting || Date.now() < retryAt) return;
    connect(d);
  }

  tick();
  setInterval(tick, CHECK_EVERY_MS).unref();
  return { isConnected: () => !!session };
}

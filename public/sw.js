/*
 * KenNook service worker — registered ONLY on `local.<vanity>` (LocalSwitch).
 *
 * One job: when a page load (navigation) on the LAN address fails — typically
 * a phone or the installed home-screen app opening `local.` while away from
 * home Wi-Fi — answer with a small fallback page instead of the browser's
 * "can't connect / Try again" error. That page moves the tab to the relay
 * (`https://<vanity>`) if, and only if, the relay answers and the LAN doesn't.
 *
 * Deliberately minimal: no caching, nothing offline. Every non-navigation
 * request (API calls, media, chunks) is left to the network untouched, and
 * successful navigations pass straight through.
 *
 * The fallback's hop counting mirrors src/lib/net-hop.ts (kn.hop in
 * sessionStorage, kn_from/kn_hop URL params, MAX 3 hops per 10 minutes) so a
 * flapping network can't bounce the tab back and forth forever.
 *
 * In the installed phone app ("KenNook Local" — mirrors isPinnedApp in
 * net-hop.ts) it never hops: that would leave the app's origin and reopen it
 * in an in-app browser. It says the Local app needs home Wi-Fi and keeps
 * retrying the LAN instead.
 */

const NAV_TIMEOUT_MS = 8000;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.mode !== 'navigate' || req.method !== 'GET') return; // not ours — untouched
  event.respondWith(navigate(req));
});

async function navigate(req) {
  let timer;
  const timeout = new Promise((_, reject) => {
    // An unroutable LAN IP on a foreign network can hang for a minute+.
    timer = setTimeout(() => reject(new Error('timeout')), NAV_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([fetch(req), timeout]);
    // A gateway error (a proxy in front of a restarting app server): show the
    // fallback page, which sees the LAN answering, waits, and reloads — it
    // never hops to the relay on an answer like this.
    if (res.status >= 502 && res.status <= 504) return fallback();
    return res;
  } catch {
    return fallback();
  } finally {
    clearTimeout(timer);
  }
}

function fallback() {
  return new Response(FALLBACK_HTML, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const FALLBACK_HTML = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#1A1815">
<title>KenNook</title>
<style>
  html,body{margin:0;height:100%;background:#0a0a0a;color:#e5e5e5;
    font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  main{min-height:100%;display:flex;flex-direction:column;align-items:center;
    justify-content:center;gap:14px;padding:24px;text-align:center;box-sizing:border-box}
  h1{font-size:18px;font-weight:600;margin:0;color:#f5f5f5}
  p{margin:0;max-width:22rem;color:#a3a3a3;font-size:14px}
  small{color:#737373;font-size:12px}
  .spin{width:36px;height:36px;border-radius:50%;border:3px solid #333;border-top-color:#a3a3a3;
    animation:s 1s linear infinite}
  @keyframes s{to{transform:rotate(360deg)}}
  button{background:#262626;color:#e5e5e5;border:1px solid #404040;border-radius:8px;
    padding:7px 16px;font:inherit;font-size:14px}
  [hidden]{display:none}
</style></head>
<body><main>
  <div class="spin" id="spin"></div>
  <h1 id="title">Checking your connection…</h1>
  <p id="msg">Reconnecting to your library.</p>
  <small id="status"></small>
  <button id="retry" hidden>Try now</button>
</main>
<script>
(function () {
  var HOP_KEY = 'kn.hop', MAX_HOPS = 3, WINDOW_MS = 600000, RETRY_MS = 5000;
  // Mirrors LanFallback: hop only after the LAN has been SILENT (no HTTP
  // answer at all) for GONE_STREAK checks spanning MIN_GONE_MS.
  var GONE_STREAK = 3, MIN_GONE_MS = 15000, streak = 0, firstGoneAt = 0;
  var remote = 'https://' + location.hostname.replace(/^local\\./, '');
  var $ = function (id) { return document.getElementById(id); };
  var timer;
  var mm = function (q) { return !!(window.matchMedia && window.matchMedia(q).matches); };
  var pinned = (mm('(display-mode: standalone)') || mm('(display-mode: fullscreen)') || navigator.standalone === true)
    && mm('(hover: none) and (pointer: coarse)');

  function hop() {
    try {
      var v = JSON.parse(sessionStorage.getItem(HOP_KEY) || 'null');
      return v && Date.now() - v.at <= WINDOW_MS ? v.n : 0;
    } catch (e) { return 0; }
  }
  function reach(url, init, ms, okFn) {
    var c = new AbortController(); var t = setTimeout(function () { c.abort(); }, ms);
    init.signal = c.signal; init.cache = 'no-store';
    return fetch(url, init).then(function (r) { clearTimeout(t); return okFn(r); },
                                 function () { clearTimeout(t); return false; });
  }
  function show(title, msg, status, spinning) {
    $('title').textContent = title; $('msg').textContent = msg;
    $('status').textContent = status || ''; $('spin').hidden = !spinning;
    $('retry').hidden = spinning;
  }
  function later() { clearTimeout(timer); timer = setTimeout(attempt, RETRY_MS); }

  // Resolves 'gone' (network error / timeout) or the HTTP status. Any status —
  // even a 502 while the app server restarts — means we're still home.
  function checkLan() {
    var c = new AbortController(); var t = setTimeout(function () { c.abort(); }, 6000);
    return fetch('/api/sync/state', { cache: 'no-store', signal: c.signal })
      .then(function (r) { clearTimeout(t); return r.status; },
            function () { clearTimeout(t); return 'gone'; });
  }

  function attempt() {
    clearTimeout(timer);
    if (!navigator.onLine) {
      show('You’re offline', 'Connect to Wi-Fi or mobile data and KenNook will pick back up.', 'Waiting for a connection…', false);
      return;
    }
    checkLan().then(function (lan) {
      if (lan !== 'gone') {
        streak = 0; firstGoneAt = 0;
        if (lan < 500) {
          // Back. Reload at most once per 30s so a page that keeps failing
          // while the API answers can't spin; otherwise keep polling.
          var last = Number(sessionStorage.getItem('kn.swReloadAt') || 0);
          if (Date.now() - last > 30000) {
            sessionStorage.setItem('kn.swReloadAt', String(Date.now()));
            location.reload();
            return;
          }
        }
        show('Your library is restarting', 'Your home server is reachable and starting back up. This page reloads on its own.', 'Waiting for the server…', true);
        later();
        return;
      }
      streak++;
      if (!firstGoneAt) firstGoneAt = Date.now();
      if (pinned) {
        show('Not on your home network', 'KenNook Local only works on your home Wi-Fi. If you’re away, open the regular KenNook app instead.', 'Retrying every few seconds…', false);
        later();
        return;
      }
      if (streak < GONE_STREAK || Date.now() - firstGoneAt < MIN_GONE_MS) {
        show('Checking your connection…', 'Can’t reach your library on this network yet. Giving it a few more seconds before switching to the remote connection.', '', true);
        later();
        return;
      }
      if (hop() >= MAX_HOPS) {
        show('Can’t reach your library', 'The connection keeps changing, so KenNook stopped switching automatically.', '', false);
        return;
      }
      show('Switching connection…', 'This device can’t reach your library on this network. Trying the remote connection.', 'Checking…', true);
      reach(remote + '/api/cloud/remote/probe', { mode: 'cors', credentials: 'omit' }, 5000,
            function (r) { return r.ok; }).then(function (relayUp) {
        if (!relayUp) {
          show('Can’t reach your library', 'KenNook isn’t answering on this network or remotely right now. It may be restarting — this page keeps trying.', 'Retrying every few seconds…', false);
          $('retry').hidden = false;
          later();
          return;
        }
        // The server is up (the relay probe is served by it). Re-check the LAN
        // a few times: right after a restart it answers again within a second
        // or two, while a real network change stays silent.
        var left = 3;
        (function again() {
          setTimeout(function () {
            checkLan().then(function (l) {
              if (l !== 'gone') { streak = 0; firstGoneAt = 0; attempt(); return; }
              if (--left > 0) { again(); return; }
              var u = new URL(location.pathname + location.search + location.hash, remote);
              u.searchParams.set('kn_from', 'local');
              u.searchParams.set('kn_hop', String(hop() + 1));
              location.replace(u.toString());
            });
          }, 2000);
        })();
      });
    });
  }

  $('retry').onclick = attempt;
  window.addEventListener('online', attempt);
  attempt();
})();
</script>
</body></html>`;

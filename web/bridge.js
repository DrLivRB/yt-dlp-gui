/* yt-dlp-web YouTube bridge.
 *
 * This file is a TEMPLATE. The app turns it into a bookmarklet / userscript after
 * replacing __APP_ORIGIN__ and __APP_URL__ with its own origin and URL, so the
 * bridge will only ever talk to the app that generated it.
 *
 * Why it exists: googlevideo.com only grants CORS to https://www.youtube.com and
 * the innertube API rejects every other origin. Stream URLs are also bound to the
 * IP address that asked for them. Code running in a youtube.com tab, in the
 * user's own browser, can make every request yt-dlp needs, from the user's own IP,
 * and read the responses. The bridge does exactly that and nothing else: it relays
 * fetch() calls for an allowlist of YouTube/Google hosts back to the app via
 * postMessage. The bytes go youtube.com tab -> app tab inside the browser; no
 * server ever sees them.
 *
 * Recommended page: https://www.youtube.com/robots.txt (no CSP, COOP is
 * report-only, so window.opener survives and nothing heavy loads).
 */
(function () {
  'use strict';
  var APP_ORIGIN = '__APP_ORIGIN__';
  var APP_URL = '__APP_URL__';
  var PROTO = 1;
  var CHUNK = 4 * 1024 * 1024;
  /* Embedded: the app put robots.txt in a hidden iframe and a userscript runs
     this inside it. Parent<->iframe messaging is unaffected by COOP. Third-party
     cookies are partitioned there, so "use my login" needs the top-level tab. */
  var EMBEDDED = window.parent !== window;

  if (location.origin !== 'https://www.youtube.com') {
    alert('yt-dlp-web bridge: open https://www.youtube.com/robots.txt and run the bookmarklet there.');
    return;
  }
  if (window.__ytdlpBridge) {
    window.__ytdlpBridge.announce();
    return;
  }

  function start() {
  var ALLOWED_HOSTS = [
    /^(?:[a-z0-9-]+\.)*youtube\.com$/,
    /^(?:[a-z0-9-]+\.)*youtube-nocookie\.com$/,
    /^(?:[a-z0-9-]+\.)*googlevideo\.com$/,
    /^(?:[a-z0-9-]+\.)*ytimg\.com$/,
    /^(?:[a-z0-9-]+\.)*ggpht\.com$/,
    /^(?:[a-z0-9-]+\.)*googleusercontent\.com$/,
    /^youtubei\.googleapis\.com$/,
    /^jnn-pa\.googleapis\.com$/,
    /^(?:www\.)?youtu\.be$/
  ];
  /* Hosts that receive the user's YouTube cookies when "use my login" is on. */
  var COOKIE_HOSTS = [/^(?:[a-z0-9-]+\.)*youtube\.com$/, /^youtubei\.googleapis\.com$/];
  /* Headers a page cannot set; the browser would drop them anyway. */
  var FORBIDDEN = /^(?:accept-charset|accept-encoding|access-control-request-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|user-agent|proxy-.*|sec-.*)$/i;

  var peer = null;
  var connected = false;
  var useLogin = false;
  var controllers = new Map();
  var stats = { requests: 0, bytes: 0, errors: 0, active: 0 };
  var ui = buildUi();

  function hostAllowed(host, list) {
    host = host.toLowerCase();
    for (var i = 0; i < list.length; i++) if (list[i].test(host)) return true;
    return false;
  }

  function send(msg, transfer) {
    if (!peer || peer.closed) return;
    msg.ytdlpBridge = PROTO;
    try { peer.postMessage(msg, APP_ORIGIN, transfer || []); } catch (e) { /* peer gone */ }
  }

  function announce() {
    send({ type: 'hello', version: PROTO, login: useLogin, embedded: EMBEDDED, ua: navigator.userAgent });
    if (!EMBEDDED) ui.focus();
  }

  function handleFetch(m) {
    var url;
    try { url = new URL(m.url); } catch (e) { return send({ type: 'error', id: m.id, message: 'bad url' }); }
    if (url.protocol !== 'https:' || !hostAllowed(url.hostname, ALLOWED_HOSTS)) {
      return send({ type: 'error', id: m.id, message: 'bridge refuses host ' + url.hostname + ' (not a YouTube/Google host)' });
    }
    var headers = new Headers();
    (m.headers || []).forEach(function (kv) {
      if (!FORBIDDEN.test(kv[0])) { try { headers.append(kv[0], kv[1]); } catch (e) { /* invalid value */ } }
    });
    var ctl = new AbortController();
    controllers.set(m.id, ctl);
    /* Inactivity timeout (like a socket timeout): re-armed whenever data arrives. */
    var timer = null;
    function arm() {
      if (!m.timeout) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { ctl.abort(); }, m.timeout * 1000);
    }
    arm();
    stats.requests++; stats.active++; ui.update();
    var init = {
      method: m.method || 'GET',
      headers: headers,
      body: m.body && m.method !== 'GET' && m.method !== 'HEAD' ? m.body : undefined,
      credentials: useLogin && hostAllowed(url.hostname, COOKIE_HOSTS) ? 'include' : 'omit',
      redirect: 'follow',
      cache: 'no-store',
      referrerPolicy: 'strict-origin-when-cross-origin',
      signal: ctl.signal
    };
    fetch(url.href, init).catch(function (err) {
      /* A redirect to a host without CORS (e.g. google.com/sorry, the bot check)
         surfaces as a bare "Failed to fetch"; find out and say so. */
      if (err && err.name === 'AbortError') throw err;
      init.redirect = 'manual';
      return fetch(url.href, init).then(function (r) {
        if (r.type === 'opaqueredirect') {
          throw new Error('YouTube redirected this request to another site (usually the "confirm you are not a bot" page when this IP is rate-limited)');
        }
        throw err;
      }, function () { throw err; });
    }).then(function (res) {
      var hdrs = [];
      res.headers.forEach(function (v, k) { hdrs.push([k, v]); });
      send({ type: 'head', id: m.id, status: res.status, statusText: res.statusText, url: res.url, headers: hdrs });
      if (!res.body || m.method === 'HEAD') return;
      var reader = res.body.getReader();
      var buf = [], size = 0;
      function flush() {
        if (!size) return;
        var out = new Uint8Array(size), off = 0;
        for (var i = 0; i < buf.length; i++) { out.set(buf[i], off); off += buf[i].length; }
        buf = []; size = 0;
        send({ type: 'chunk', id: m.id, data: out.buffer }, [out.buffer]);
      }
      function pump() {
        return reader.read().then(function (r) {
          arm();
          if (r.done) { flush(); return; }
          buf.push(r.value); size += r.value.length; stats.bytes += r.value.length;
          if (size >= CHUNK) { flush(); ui.update(); }
          return pump();
        });
      }
      return pump();
    }).then(function () {
      send({ type: 'end', id: m.id });
    }, function (err) {
      stats.errors++;
      send({ type: 'error', id: m.id, message: (err && err.name === 'AbortError') ? 'aborted' : String(err && err.message || err) });
    }).then(function () {
      if (timer) clearTimeout(timer);
      controllers.delete(m.id);
      stats.active--; ui.update();
    });
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin !== APP_ORIGIN) return;
    var m = ev.data;
    if (!m || m.ytdlpBridge !== PROTO) return;
    if (peer && ev.source !== peer && !peer.closed) return;
    if (!peer || peer.closed) peer = ev.source;
    switch (m.type) {
      case 'hello-ack':
        if (!connected) { connected = true; ui.update(); }
        break;
      case 'ping':
        send({ type: 'pong', id: m.id, login: useLogin });
        break;
      case 'fetch':
        handleFetch(m);
        break;
      case 'abort':
        var c = controllers.get(m.id);
        if (c) c.abort();
        break;
      case 'cookies':
        /* Only non-HttpOnly cookies are visible here (e.g. SAPISID, which yt-dlp
           needs to compute the SAPISIDHASH Authorization header). HttpOnly ones
           are attached by the browser itself when "use my login" is on. */
        if (useLogin) send({ type: 'cookies', id: m.id, cookies: document.cookie });
        else send({ type: 'error', id: m.id, message: 'login sharing is off in the bridge tab' });
        break;
    }
  });

  function buildUi() {
    var root = document.createElement('div');
    root.style.cssText = 'font:14px/1.5 system-ui,sans-serif;max-width:46em;margin:2em auto;padding:1.5em;border:1px solid #888;border-radius:8px;background:#fff;color:#111';
    var h = document.createElement('h2'); h.textContent = 'yt-dlp-web bridge'; h.style.margin = '0 0 .5em';
    var status = document.createElement('p');
    var counters = document.createElement('p'); counters.style.fontFamily = 'ui-monospace,monospace';
    var label = document.createElement('label');
    var box = document.createElement('input'); box.type = 'checkbox';
    box.onchange = function () { useLogin = box.checked; announce(); ui.update(); };
    label.appendChild(box);
    label.appendChild(document.createTextNode(' Use my YouTube login (sends this browser\'s youtube.com cookies with bridge requests). Leave off unless you need age-restricted, private or members-only videos.'));
    if (EMBEDDED) label.style.display = 'none';
    var note = document.createElement('p');
    note.textContent = 'Keep this tab open while downloading. It only relays requests to YouTube/Google hosts for ' + APP_ORIGIN + ' and shows everything it does below.';
    note.style.color = '#555';
    var open = document.createElement('button');
    open.textContent = 'Open / focus the app';
    open.onclick = function () { connectToApp(true); };
    root.appendChild(h); root.appendChild(status); root.appendChild(counters);
    root.appendChild(label); root.appendChild(note); root.appendChild(open);
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    document.body.appendChild(root);
    document.title = 'yt-dlp-web bridge';
    function mb(n) { return (n / 1048576).toFixed(1) + ' MiB'; }
    return {
      update: function () {
        status.textContent = connected
          ? 'Connected to ' + APP_ORIGIN + (useLogin ? ' (using your YouTube login)' : ' (anonymous)')
          : 'Waiting for the app at ' + APP_ORIGIN + ' ...';
        status.style.color = connected ? '#0a0' : '#a60';
        counters.textContent = 'requests ' + stats.requests + ' · active ' + stats.active + ' · received ' + mb(stats.bytes) + ' · errors ' + stats.errors;
      },
      focus: function () { try { window.focus(); } catch (e) { /* ignore */ } }
    };
  }

  function connectToApp(userAction) {
    if (EMBEDDED) {
      peer = window.parent;
    } else if (window.opener && !window.opener.closed && !userAction) {
      peer = window.opener;
    } else if (!peer || peer.closed || userAction) {
      /* No opener (e.g. the user opened robots.txt by hand): open the app and
         keep the reference. youtube.com/robots.txt has no enforcing COOP, so the
         reference stays usable. */
      peer = window.open(APP_URL + '#from-bridge', 'ytdlp-web-app');
    }
    var tries = 0;
    var iv = setInterval(function () {
      if (connected || ++tries > 120) { clearInterval(iv); return; }
      announce();
    }, 500);
    announce();
  }

  window.__ytdlpBridge = { announce: announce };
  ui.update();
  connectToApp(false);
  setInterval(function () {
    if (connected && (!peer || peer.closed)) { connected = false; ui.update(); }
  }, 2000);
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();

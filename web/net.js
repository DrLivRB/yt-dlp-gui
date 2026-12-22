/* Network transports for yt-dlp-web.
 *
 * Every request yt-dlp makes ends up here and is sent one of three ways:
 *   bridge - through the YouTube bridge tab (fetch from https://www.youtube.com)
 *   proxy  - through this server's capped /proxy endpoint (pages and APIs only)
 *   direct - fetch() from this page (works when the target sends CORS headers)
 *
 * All transports return the same shape:
 *   { status, statusText, url, headers: [[k, v]...], route, body: AsyncQueue<Uint8Array>, abort() }
 */

export const BRIDGE_ORIGIN = 'https://www.youtube.com';
export const BRIDGE_PAGE = 'https://www.youtube.com/robots.txt#ytdlp-bridge';

const BRIDGE_HOSTS = [
  /^(?:[a-z0-9-]+\.)*youtube\.com$/, /^(?:[a-z0-9-]+\.)*youtube-nocookie\.com$/,
  /^(?:[a-z0-9-]+\.)*googlevideo\.com$/, /^(?:[a-z0-9-]+\.)*ytimg\.com$/,
  /^(?:[a-z0-9-]+\.)*ggpht\.com$/, /^(?:[a-z0-9-]+\.)*googleusercontent\.com$/,
  /^youtubei\.googleapis\.com$/, /^jnn-pa\.googleapis\.com$/, /^(?:www\.)?youtu\.be$/,
];
const MEDIA_HOSTS = [/^(?:[a-z0-9-]+\.)*googlevideo\.com$/];
// Headers fetch() refuses to set (it drops them silently); filtered so logs stay honest.
const FORBIDDEN = /^(?:accept-charset|accept-encoding|access-control-request-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|te|trailer|transfer-encoding|upgrade|via|user-agent|proxy-.*|sec-.*)$/i;

export function needsBridge(url) {
  try { return BRIDGE_HOSTS.some((re) => re.test(new URL(url).hostname)); } catch { return false; }
}
export function isMediaHost(url) {
  try { return MEDIA_HOSTS.some((re) => re.test(new URL(url).hostname)); } catch { return false; }
}

export class NetError extends Error {
  constructor(message, kind = 'transport') { super(message); this.kind = kind; }
}

/** Minimal async queue of byte chunks with backpressure-free push. */
export class ByteQueue {
  constructor() { this.items = []; this.waiters = []; this.done = false; this.error = null; this.received = 0; }
  push(chunk) {
    if (!chunk || !chunk.byteLength) return;
    this.received += chunk.byteLength;
    this.items.push(chunk);
    this._wake();
  }
  end() { this.done = true; this._wake(); }
  fail(err) { this.error = err; this.done = true; this._wake(); }
  _wake() { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); }
  /** Resolve once data, end or error is available. */
  ready() {
    if (this.items.length || this.done) return Promise.resolve();
    return new Promise((r) => this.waiters.push(r));
  }
  /** Take up to max bytes that are already buffered (may return empty). */
  take(max) {
    if (!this.items.length) return new Uint8Array(0);
    if (this.items[0].byteLength >= max || this.items.length === 1) {
      const first = this.items[0];
      if (first.byteLength <= max) return this.items.shift();
      this.items[0] = first.subarray(max);
      return first.subarray(0, max);
    }
    let size = 0, n = 0;
    while (n < this.items.length && size + this.items[n].byteLength <= max) size += this.items[n++].byteLength;
    const out = new Uint8Array(size);
    let off = 0;
    for (const it of this.items.splice(0, n)) { out.set(it, off); off += it.byteLength; }
    return out;
  }
  get buffered() { return this.items.reduce((a, b) => a + b.byteLength, 0); }
  async readAll() {
    const parts = [];
    for (;;) {
      await this.ready();
      if (this.items.length) { parts.push(...this.items); this.items = []; continue; }
      if (this.error) throw this.error;
      if (this.done) break;
    }
    const size = parts.reduce((a, b) => a + b.byteLength, 0);
    const out = new Uint8Array(size);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.byteLength; }
    return out;
  }
}

function filterHeaders(pairs) {
  const h = new Headers();
  for (const [k, v] of pairs || []) {
    if (FORBIDDEN.test(k)) continue;
    try { h.append(k, v); } catch { /* invalid header value */ }
  }
  return h;
}

/** Inactivity timer: like a socket timeout, it only fires when nothing arrives
 *  for `seconds`; slow but steady transfers are never cut off. */
function idleTimer(seconds, onIdle) {
  if (!seconds) return { kick() {}, clear() {} };
  let t = setTimeout(onIdle, seconds * 1000);
  return {
    kick() { clearTimeout(t); t = setTimeout(onIdle, seconds * 1000); },
    clear() { clearTimeout(t); },
  };
}

async function pumpBody(res, queue, timer) {
  if (!res.body) { queue.end(); timer.clear(); return; }
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      timer.kick();
      queue.push(value);
    }
    queue.end();
  } catch (e) {
    queue.fail(new NetError(e.name === 'AbortError' ? 'no data received within the timeout' : `body read failed: ${e.message || e}`));
  } finally {
    timer.clear();
  }
}

function headerPairs(headers) {
  const out = [];
  headers.forEach((v, k) => out.push([k, v]));
  return out;
}

/* ------------------------------------------------------------------ direct */
export async function directFetch(req) {
  const ctl = new AbortController();
  const timer = idleTimer(req.timeout, () => ctl.abort());
  let res;
  try {
    res = await fetch(req.url, {
      method: req.method || 'GET', headers: filterHeaders(req.headers),
      body: req.body && !['GET', 'HEAD'].includes(req.method) ? req.body : undefined,
      mode: 'cors', credentials: 'omit', redirect: 'follow', cache: 'no-store', signal: ctl.signal,
      referrerPolicy: 'no-referrer',
    });
  } catch (e) {
    timer.clear();
    const host = new URL(req.url).hostname;
    throw new NetError(e.name === 'AbortError' ? `timed out fetching ${host}`
      : `browser could not read ${host} directly (no CORS permission or network error)`, 'cors');
  }
  const body = new ByteQueue();
  timer.kick();
  pumpBody(res, body, timer);
  return { status: res.status, statusText: res.statusText, url: res.url || req.url, headers: headerPairs(res.headers), route: 'direct', body, abort: () => ctl.abort() };
}

/* ------------------------------------------------------------------- proxy */
export async function proxyFetch(req, proxyURL) {
  const ctl = new AbortController();
  // The proxy buffers the whole (≤ 8 MiB) response before answering, so allow it
  // the upstream timeout plus some slack before the first byte.
  const timer = idleTimer(req.timeout ? req.timeout + 10 : 0, () => ctl.abort());
  let body_b64 = null;
  if (req.body && req.body.byteLength) {
    let s = '';
    const u8 = req.body;
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    body_b64 = btoa(s);
  }
  let res;
  try {
    res = await fetch(proxyURL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal, cache: 'no-store',
      body: JSON.stringify({ url: req.url, method: req.method || 'GET', headers: req.headers || [], body_b64 }),
    });
  } catch (e) {
    timer.clear();
    throw new NetError(e.name === 'AbortError' ? 'proxy timed out' : `proxy unreachable: ${e.message || e}`);
  }
  if (!res.headers.has('X-Proxy-Status')) {
    timer.clear();
    let msg = `proxy refused (${res.status})`;
    try { msg = `proxy: ${(await res.json()).error}`; } catch { /* not json */ }
    throw new NetError(msg, res.status === 415 || res.status === 413 ? 'proxy-media' : res.status === 429 ? 'rate-limited' : 'refused');
  }
  const body = new ByteQueue();
  timer.kick();
  pumpBody(res, body, timer);
  let finalUrl = req.url;
  try { finalUrl = decodeURIComponent(res.headers.get('X-Proxy-Url') || req.url); } catch { /* keep req.url */ }
  return {
    status: Number(res.headers.get('X-Proxy-Status')), statusText: '',
    url: finalUrl,
    headers: JSON.parse(res.headers.get('X-Proxy-Headers') || '[]'),
    route: 'proxy', body, abort: () => ctl.abort(),
  };
}

/* ------------------------------------------------------------------ bridge */
export class Bridge extends EventTarget {
  constructor() {
    super();
    this.win = null;
    this.frame = null;
    this.frameWin = null;
    this.connected = false;
    this.embedded = false;
    this.login = false;
    this.ua = '';
    this.seq = 0;
    this.reqs = new Map();
    window.addEventListener('message', (ev) => this._onMessage(ev));
    setInterval(() => this._checkAlive(), 1500);
  }

  open() {
    // A named target lets a second click reuse the same tab.
    const w = window.open(BRIDGE_PAGE, 'ytdlp-web-bridge');
    if (w) this.win = w;
    return !!w;
  }

  /** Hidden iframe for users with the userscript: connects with no clicks. */
  embed() {
    if (this.frame) return;
    const f = document.createElement('iframe');
    f.src = BRIDGE_PAGE;
    f.title = 'YouTube bridge (userscript)';
    f.referrerPolicy = 'no-referrer';
    f.style.cssText = 'position:absolute;width:1px;height:1px;border:0;opacity:0;pointer-events:none;left:-9999px';
    f.setAttribute('aria-hidden', 'true');
    document.body.appendChild(f);
    this.frame = f;
  }

  _send(msg, transfer, win = this.win) {
    msg.ytdlpBridge = 1;
    win.postMessage(msg, BRIDGE_ORIGIN, transfer || []);
  }

  _setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    if (!v) {
      for (const r of this.reqs.values()) r.fail(new NetError('YouTube bridge tab was closed'));
      this.reqs.clear();
    }
    this.dispatchEvent(new Event('change'));
  }

  _checkAlive() {
    if (this.frame && !this.frame.isConnected) { this.frame = null; this.frameWin = null; }
    if (this.connected && (!this.win || this.win.closed)) {
      if (this.frameWin && this.frame && this.win !== this.frameWin) {
        // The bridge tab went away but the userscript frame is still here: use it.
        for (const [id, r] of this.reqs) { if (r.win === this.win) { this.reqs.delete(id); r.fail(new NetError('YouTube bridge tab was closed')); } }
        this.win = this.frameWin;
        this.embedded = true;
        this.login = false;
        this.dispatchEvent(new Event('change'));
      } else {
        this._setConnected(false);
      }
    }
  }

  _onMessage(ev) {
    if (ev.origin !== BRIDGE_ORIGIN) return;
    const m = ev.data;
    if (!m || m.ytdlpBridge !== 1) return;
    if (m.type === 'hello') {
      // A top-level bridge tab wins over the embedded frame (it can use the login).
      if (this.connected && this.win !== ev.source && !this.embedded && m.embedded && !this.win.closed) {
        this._send({ type: 'hello-ack' }, null, ev.source);
        return;
      }
      if (m.embedded) this.frameWin = ev.source;
      this.win = ev.source;
      this.login = !!m.login;
      this.embedded = !!m.embedded;
      this.ua = m.ua || '';
      this._send({ type: 'hello-ack' });
      if (this.connected) this.dispatchEvent(new Event('change')); // login/window may have changed
      else this._setConnected(true);
      return;
    }
    const r = this.reqs.get(m.id);
    if (r && r.win !== ev.source) return; // replies only count from the window we asked
    if (m.type === 'pong' || m.type === 'cookies') { if (r) { this.reqs.delete(m.id); r.resolveValue(m); } return; }
    if (!r) return;
    switch (m.type) {
      case 'head': r.onHead(m); break;
      case 'chunk': r.body.push(new Uint8Array(m.data)); break;
      case 'end': this.reqs.delete(m.id); r.body.end(); break;
      case 'error': this.reqs.delete(m.id); r.fail(new NetError(`bridge: ${m.message}`)); break;
    }
  }

  fetch(req) {
    if (!this.connected || !this.win || this.win.closed) {
      return Promise.reject(new NetError('YouTube bridge is not connected: open the bridge tab and click the bookmarklet', 'needs-bridge'));
    }
    const id = ++this.seq;
    const body = new ByteQueue();
    return new Promise((resolve, reject) => {
      let settled = false;
      // Watchdogs: a bridge tab that navigated away or was discarded never
      // answers and isn't "closed" either, so don't wait forever.
      const headLimit = ((req.timeout || 30) + 15) * 1000;
      let lastActivity = performance.now();
      const watchdog = setInterval(() => {
        const idle = performance.now() - lastActivity;
        if (!settled && idle > headLimit) entry.fail(new NetError('YouTube bridge did not answer (is the bridge tab still open on robots.txt?)'));
        else if (settled && !body.done && idle > 90000) entry.fail(new NetError('YouTube bridge stopped sending data for 90 s'));
        if (body.done) clearInterval(watchdog);
      }, 5000);
      const origPush = body.push.bind(body);
      body.push = (chunk) => { lastActivity = performance.now(); origPush(chunk); };
      const entry = {
        win: this.win,
        body,
        onHead: (m) => {
          lastActivity = performance.now();
          settled = true;
          resolve({ status: m.status, statusText: m.statusText, url: m.url || req.url, headers: m.headers, route: 'bridge', body, abort: () => { if (!entry.win.closed) this._send({ type: 'abort', id }, null, entry.win); } });
        },
        fail: (err) => {
          clearInterval(watchdog);
          if (this.reqs.get(id) === entry) this.reqs.delete(id);
          if (!settled) { settled = true; reject(err); }
          if (!body.done) body.fail(err);
        },
      };
      this.reqs.set(id, entry);
      const data = req.body && req.body.byteLength ? req.body.slice().buffer : undefined;
      this._send({ type: 'fetch', id, method: req.method || 'GET', url: req.url, headers: req.headers || [], body: data, timeout: req.timeout || 0 }, data ? [data] : []);
    });
  }

  cookies() {
    if (!this.connected) return Promise.reject(new NetError('bridge not connected'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.reqs.set(id, { win: this.win, resolveValue: (m) => resolve(m.cookies || ''), fail: reject, body: new ByteQueue() });
      this._send({ type: 'cookies', id });
      setTimeout(() => { if (this.reqs.delete(id)) reject(new NetError('bridge did not answer')); }, 5000);
    });
  }
}

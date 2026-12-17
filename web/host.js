/* Host operations: everything Python asks the page to do (see web/py/ytdlp_web/host.py). */
import { ByteQueue, NetError, directFetch, isMediaHost, needsBridge, proxyFetch } from './net.js';

const FIRST_CHUNK = 1 << 20;   // bytes returned together with response headers
/* Pages whose content depends on a User-Agent that browsers refuse to let a page
   set. YouTube serves the TV app config (and with it the TV player JS URL) only
   to TV user agents, so this small HTML page goes through the server proxy with
   yt-dlp's TV User-Agent. The player API call and all media still use the bridge. */
const UA_DEPENDENT_PAGES = [/^https:\/\/www\.youtube\.com\/tv(?:[?#]|$)/];
const MAX_STREAMS = 64;
/* googlevideo redirects requests that reach the "wrong" cache node with a 302.
   The 302 carries CORS headers, but after a cross-origin redirect the browser
   sends the next hop with `Origin: null`, which googlevideo does not grant, so
   fetch() fails. With `alr=yes` googlevideo answers 200 text/plain containing
   the next URL instead (YouTube's own player does this); we re-request that URL
   from the youtube.com origin. */
const GOOGLEVIDEO_PLAYBACK = /^https:\/\/[a-z0-9-]+\.googlevideo\.com\/videoplayback\?/i;
const MAX_GV_HOPS = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* A yield that background-tab timer throttling doesn't stretch to 1 s. */
const tick = () => new Promise((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });

function headerValue(pairs, name) {
  const n = name.toLowerCase();
  for (const [k, v] of pairs || []) if (k.toLowerCase() === n) return v;
  return null;
}

/** fetch() decodes gzip/br itself; make the headers yt-dlp sees describe the bytes it gets.
 *  `complete` is the body length when the whole body is already buffered, else null. */
function normalizeHeaders(res, method, complete) {
  const enc = headerValue(res.headers, 'content-encoding');
  let headers = res.headers;
  if (res.route === 'proxy' || method === 'HEAD') return headers; // proxy already decoded
  if (enc && !/^identity$/i.test(enc)) {
    headers = headers.filter(([k]) => !/^(content-encoding|content-length)$/i.test(k));
  }
  const len = headerValue(headers, 'content-length');
  if (complete !== null && complete !== undefined) {
    // Cross-origin responses can show Content-Length (CORS-safelisted) while hiding
    // Content-Encoding, so the length may be the *compressed* size. We have the
    // whole decoded body: state its real length.
    if (len !== String(complete)) {
      headers = headers.filter(([k]) => !/^content-length$/i.test(k));
      headers.push(['Content-Length', String(complete)]);
    }
  } else if (len) {
    // Still streaming: keep the length only where compression is implausible
    // (media, byte ranges); otherwise drop it rather than risk a wrong value.
    const ctype = (headerValue(headers, 'content-type') || '').toLowerCase();
    const media = /^(video|audio)\/|octet-stream|mp2t|mp4|webm/.test(ctype);
    if (!media && res.status !== 206) headers = headers.filter(([k]) => !/^content-length$/i.test(k));
  }
  return headers;
}

export class Host {
  constructor({ bridge, settings, proxyURL, log, onStats }) {
    this.bridge = bridge;
    this.settings = settings;
    this.proxyURL = proxyURL;
    this.proxyEnabled = false;
    this.log = log;
    this.onStats = onStats || (() => {});
    this.streams = new Map();
    this.jobs = new Map();
    this.seq = 0;
    this.prefetch = new Prefetcher(this);
    this.interrupt = false;
    this.warned = new Set();
    this.ffmpeg = null; // set by app.js when ffmpeg.wasm is available
    this.stats = { bridge: 0, proxy: 0, direct: 0, bytes: 0 };
    this.gvResolved = new Map(); // original googlevideo URL -> URL on the node that serves it
    this.directHosts = new Set(); // hosts the proxy refused as media: fetch their GETs directly
  }

  /** Bridge fetch for googlevideo media, following alr=yes hops (see GOOGLEVIDEO_PLAYBACK). */
  async googlevideoFetch(req) {
    const original = req.url;
    let url = this.gvResolved.get(original) || original;
    for (let hop = 0; hop <= MAX_GV_HOPS; hop++) {
      const u = new URL(url);
      if (!u.searchParams.has('alr')) u.searchParams.set('alr', 'yes');
      const res = await this.bridge.fetch({ ...req, url: u.href });
      const ctype = (headerValue(res.headers, 'content-type') || '').toLowerCase();
      if (res.status !== 200 || !ctype.startsWith('text/plain')) {
        if (url !== original) this.gvResolved.set(original, url);
        return res;
      }
      const text = new TextDecoder().decode(await res.body.readAll()).trim();
      if (!GOOGLEVIDEO_PLAYBACK.test(text)) {
        throw new NetError(`googlevideo answered with text instead of media: ${text.slice(0, 120)}`, 'http');
      }
      url = text;
    }
    throw new NetError('googlevideo redirected too many times', 'http');
  }

  warnOnce(key, msg) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log(msg, 'warn');
  }

  /** Pick a transport for one request (see net.js for what each one means). */
  async request(req) {
    const cached = this.prefetch.take(req);
    if (cached) return cached;
    return this.requestNoCache(req);
  }

  async requestNoCache(req) {
    const url = req.url;
    let res;
    // Never let YouTube/Google credentials leave the browser through the server:
    // with "use my login", yt-dlp's jar holds the account's SAPISID cookies.
    const anonymous = (r) => ({ ...r, headers: (r.headers || []).filter(([k]) => !/^(cookie|authorization|x-goog-authuser|x-goog-pageid)$/i.test(k)) });
    if (this.proxyEnabled && UA_DEPENDENT_PAGES.some((re) => re.test(url)) && headerValue(req.headers, 'user-agent')) {
      res = await proxyFetch(anonymous(req), this.proxyURL);
    } else if (needsBridge(url)) {
      if (this.bridge.connected) {
        res = (GOOGLEVIDEO_PLAYBACK.test(url) && (req.method || 'GET') === 'GET')
          ? await this.googlevideoFetch(req)
          : await this.bridge.fetch(req);
      } else if (!isMediaHost(url) && this.proxyEnabled) {
        this.warnOnce('yt-proxy', 'YouTube bridge not connected: YouTube pages/API go through the server proxy. ' +
          'Listing formats works, but the stream URLs will be locked to the server\'s IP and cannot be downloaded. ' +
          'Connect the bridge to download.');
        res = await proxyFetch(anonymous(req), this.proxyURL);
      } else {
        throw new NetError('This needs the YouTube bridge: click "Open YouTube bridge tab" and run the bookmarklet there.', 'needs-bridge');
      }
    } else {
      // Media (ranges, prefetched fragments, hosts already seen serving media) goes
      // straight from the site to the browser; pages and APIs try the proxy first.
      const host = new URL(url).hostname;
      const isGet = !req.method || req.method === 'GET';
      const mediaFirst = !!headerValue(req.headers, 'range') || req.media || this.directHosts.has(host);
      const useProxy = this.settings.routePages === 'proxy' && this.proxyEnabled;
      if (!mediaFirst && useProxy) {
        try {
          res = await proxyFetch(req, this.proxyURL);
        } catch (e) {
          if (!isGet || !['proxy-media', 'rate-limited'].includes(e.kind)) throw e;
          if (e.kind === 'proxy-media') this.directHosts.add(host); // stop sending this host's GETs to the proxy
          res = await directFetch(req);
        }
      } else {
        try {
          res = await directFetch(req);
        } catch (e) {
          // A host that serves media may also serve pages without CORS.
          if (e.kind !== 'cors' || !useProxy || headerValue(req.headers, 'range')) throw e;
          res = await proxyFetch(req, this.proxyURL);
        }
      }
    }
    this.stats[res.route] = (this.stats[res.route] || 0) + 1;
    this.onStats(this.stats);
    return res;
  }

  /** Entry point for every host call. Returns {meta, data}. */
  async handle(op, meta, data) {
    if (this.interrupt && op !== 'http_close' && op !== 'dl_close') {
      this.interrupt = false;
      return { meta: { interrupt: true } };
    }
    try {
      const fn = this[`op_${op}`];
      if (!fn) throw new NetError(`unknown host op ${op}`, 'error');
      const out = await fn.call(this, meta, data);
      return out || { meta: {} };
    } catch (e) {
      return { meta: { error: e.message || String(e), kind: e.kind || 'error' } };
    }
  }

  /* ---------------- plain requests, streamed ---------------- */
  async op_http(meta, data) {
    const res = await this.request({
      method: meta.method, url: meta.url, headers: meta.headers, timeout: meta.timeout,
      body: data && data.byteLength ? data : null,
    });
    // Return headers with whatever body arrives quickly, so small responses take one
    // round trip but slow streams are not held back.
    if (meta.method !== 'HEAD') {
      await res.body.ready();
      const until = performance.now() + 25;
      while (!res.body.done && res.body.buffered < FIRST_CHUNK && performance.now() < until) await tick();
    }
    if (res.body.error && !res.body.buffered) throw res.body.error;
    const first = res.body.take(FIRST_CHUNK);
    const complete = res.body.done && !res.body.items.length && !res.body.error ? first.byteLength : null;
    let stream = null;
    // Keep the stream if more data is coming *or* an error is still to be reported.
    if (!(res.body.done && !res.body.items.length && !res.body.error)) {
      if (this.streams.size >= MAX_STREAMS) {
        // yt-dlp forgot to close something; drop the oldest.
        const [oldest] = this.streams.keys();
        this.op_http_close({ stream: oldest });
      }
      stream = ++this.seq;
      this.streams.set(stream, res);
    }
    this.stats.bytes += first.byteLength;
    return {
      meta: { status: res.status, statusText: res.statusText, url: res.url, headers: normalizeHeaders(res, meta.method, complete), route: res.route, stream },
      data: first,
    };
  }

  async op_http_read(meta) {
    const res = this.streams.get(meta.stream);
    if (!res) return { meta: { eof: true } };
    await res.body.ready();
    const chunk = res.body.take(meta.max || (1 << 20));
    if (!chunk.byteLength && res.body.error) { this.streams.delete(meta.stream); throw res.body.error; }
    // A failed body is never a clean EOF: the error is raised on the next read.
    const eof = res.body.done && !res.body.items.length && !res.body.error;
    if (eof) this.streams.delete(meta.stream);
    this.stats.bytes += chunk.byteLength;
    return { meta: { eof }, data: chunk };
  }

  op_http_close(meta) {
    const res = this.streams.get(meta.stream);
    if (res) { this.streams.delete(meta.stream); try { res.abort(); } catch { /* ignore */ } }
    return { meta: {} };
  }

  /* ---------------- parallel ranged download (-N) ---------------- */
  op_dl_open(meta) {
    const job = new RangeJob(this, meta);
    const id = ++this.seq;
    this.jobs.set(id, job);
    job.launch();
    return { meta: { job: id, ranges: job.ranges.length, concurrency: job.concurrency, route: needsBridge(meta.url) ? 'YouTube bridge' : 'direct browser fetch' } };
  }

  async op_dl_read(meta) {
    const job = this.jobs.get(meta.job);
    if (!job) throw new NetError('unknown download job');
    const data = await job.read(meta.max || (4 << 20));
    this.stats.bytes += data ? data.byteLength : 0;
    return { meta: { eof: !data }, data: data || null };
  }

  op_dl_close(meta) {
    const job = this.jobs.get(meta.job);
    if (job) { job.close(); this.jobs.delete(meta.job); }
    return { meta: {} };
  }

  /* ---------------- fragment prefetch (HLS/DASH -N) ---------------- */
  op_prefetch(meta) {
    this.prefetch.start(meta.items || [], meta.concurrency || 1); // empty list = drop leftovers
    return { meta: { concurrency: this.prefetch.n } };
  }

  /* ---------------- misc ---------------- */
  async op_sleep(meta) {
    const ms = Math.min(Math.max(0, meta.seconds * 1000), 6 * 3600 * 1000);
    const end = performance.now() + ms;
    while (performance.now() < end) {
      if (this.interrupt) break;
      await sleep(Math.min(250, end - performance.now()));
    }
    return { meta: {} };
  }

  op_js_info() {
    const ua = navigator.userAgent;
    const m = ua.match(/(Firefox|Edg|OPR|Chrome|Chromium|Version)\/(\d+(?:\.\d+)*)/);
    const name = m ? ({ Edg: 'edge', OPR: 'opera', Version: 'safari' }[m[1]] || m[1].toLowerCase()) : 'browser';
    return { meta: { name: `browser-${name}`, version: m ? m[2] : '1.0' } };
  }

  async op_js_run(meta) {
    const result = await runSandboxed(meta.code, (meta.timeout || 60) * 1000);
    return { meta: result };
  }

  async op_cookies() {
    const cookies = await this.bridge.cookies();
    return { meta: { cookies } };
  }

  async op_ffmpeg_info() {
    if (!this.ffmpeg) return { meta: { available: false } };
    return { meta: await this.ffmpeg.info() };
  }

  async op_ffmpeg(meta, data) {
    if (!this.ffmpeg) throw new NetError('ffmpeg.wasm is not available on this site', 'error');
    return this.ffmpeg.exec(meta, data || new Uint8Array(0));
  }
}

/* Download one file as N concurrent byte ranges, handed out strictly in order. */
class RangeJob {
  constructor(host, meta) {
    this.host = host;
    this.url = meta.url;
    this.headers = (meta.headers || []).filter(([k]) => k.toLowerCase() !== 'range');
    this.total = meta.total;
    this.concurrency = Math.max(1, Math.min(meta.concurrency || 1, 32));
    this.retries = Math.max(0, Math.min(meta.retries ?? 10, 20));
    const chunk = Math.max(64 * 1024, meta.chunk || (10 << 20));
    this.ranges = [];
    for (let s = meta.start || 0; s < this.total; s += chunk) this.ranges.push([s, Math.min(s + chunk, this.total) - 1]);
    this.openEnd = !!meta.open_end; // size only advisory: last range runs to the real end
    this.slots = new Map();
    this.next = 0;
    this.head = 0;
    this.active = 0;
    this.closed = false;
  }

  launch() {
    // Keep at most `concurrency` requests in flight and one extra finished range buffered.
    while (!this.closed && this.active < this.concurrency && this.next < this.ranges.length
           && this.next <= this.head + this.concurrency) {
      this._start(this.next++);
    }
  }

  async _start(idx) {
    const slot = { queue: new ByteQueue(), res: null };
    this.slots.set(idx, slot);
    this.active++;
    let [start, end] = this.ranges[idx];
    const openEnd = this.openEnd && idx === this.ranges.length - 1;
    let attempt = 0;
    try {
      while (!this.closed) {
        try {
          const res = await this.host.request({
            method: 'GET', url: this.url, timeout: 120,
            headers: [...this.headers, ['Range', openEnd ? `bytes=${start}-` : `bytes=${start}-${end}`]],
          });
          if (this.closed) { res.abort(); return; }
          slot.res = res;
          const whole = start === 0 && (openEnd || end === this.total - 1);
          if (res.status === 416) {
            res.abort();
            throw new NetError(`range ${start}- is past the end of the file`, 'size-mismatch');
          }
          if (res.status === 200 && !whole) {
            res.abort();
            throw new NetError('the server ignores byte ranges (HTTP 200 for a range request)', 'no-range');
          }
          if (!(res.status === 206 || (res.status === 200 && whole))) {
            res.abort();
            throw new NetError(`HTTP ${res.status} for bytes ${start}-${openEnd ? '' : end}`, res.status === 403 ? 'forbidden' : 'http');
          }
          const cl = Number(headerValue(res.headers, 'content-length'));
          if (!openEnd && cl && cl < end - start + 1) {
            res.abort();
            throw new NetError(`server has fewer bytes than expected (${cl} < ${end - start + 1})`, 'size-mismatch');
          }
          for (;;) {
            await res.body.ready();
            const piece = res.body.take(1 << 30);
            if (piece.byteLength) {
              const allowed = openEnd ? Infinity : end - start + 1;
              const use = piece.byteLength > allowed ? piece.subarray(0, allowed) : piece;
              slot.queue.push(use);
              start += use.byteLength;
              if (!openEnd && start > end) { res.abort(); break; }
              continue;
            }
            if (res.body.error) throw res.body.error;
            if (res.body.done) break;
          }
          if (!openEnd && start <= end) throw new NetError(`connection closed early (${end - start + 1} bytes missing)`);
          slot.queue.end();
          return;
        } catch (e) {
          if (this.closed) return;
          if (++attempt > this.retries || ['needs-bridge', 'forbidden', 'no-range', 'size-mismatch'].includes(e.kind)) {
            slot.queue.fail(e);
            return;
          }
          this.host.log(`[download] range ${idx + 1}/${this.ranges.length}: ${e.message}; retry ${attempt}/${this.retries}`, 'warn');
          await sleep(Math.min(500 * 2 ** (attempt - 1), 8000));
        }
      }
    } finally {
      this.active--;
      this.launch();
    }
  }

  async read(max) {
    for (;;) {
      if (this.head >= this.ranges.length) return null;
      if (!this.slots.has(this.head)) this.launch();
      const slot = this.slots.get(this.head);
      if (!slot) throw new NetError('download scheduler stalled');
      await slot.queue.ready();
      if (slot.queue.items.length) return slot.queue.take(max);
      if (slot.queue.error) throw slot.queue.error;
      if (slot.queue.done) {
        this.slots.delete(this.head);
        this.head++;
        this.launch();
      }
    }
  }

  close() {
    this.closed = true;
    for (const slot of this.slots.values()) { try { slot.res && slot.res.abort(); } catch { /* ignore */ } }
    this.slots.clear();
  }
}

/* Fetch upcoming fragments concurrently; yt-dlp's sequential requests are served from here. */
class Prefetcher {
  constructor(host) { this.host = host; this.reset(); }
  reset() {
    for (const res of this.inflight || []) { try { res.abort(); } catch { /* ignore */ } }
    this.inflight = new Set();
    this.items = []; this.byKey = new Map(); this.launched = 0; this.consumed = 0; this.n = 1; this.active = 0; this.gen = (this.gen || 0) + 1;
  }
  static key(method, url, headers) { return `${(method || 'GET').toUpperCase()} ${url} ${headerValue(headers, 'range') || ''}`; }
  start(items, n) {
    this.reset();
    this.items = items.map((it, idx) => ({ ...it, idx, key: Prefetcher.key('GET', it.url, it.headers) }));
    this.n = Math.max(1, Math.min(n, 32));
    this.pump();
  }
  pump() {
    const gen = this.gen;
    while (this.active < this.n && this.launched < this.items.length && this.launched < this.consumed + 2 * this.n) {
      const item = this.items[this.launched++];
      this.active++;
      const p = this.host.requestNoCache({ method: 'GET', url: item.url, headers: item.headers, timeout: 60, media: true })
        .then(async (res) => {
          if (gen !== this.gen) { res.abort(); throw new NetError('prefetch cancelled'); }
          this.inflight.add(res);
          let data;
          try { data = await res.body.readAll(); } finally { this.inflight.delete(res); }
          const body = new ByteQueue();
          body.push(data);
          body.end();
          return { ...res, body, abort() {} };
        });
      p.catch(() => {}).finally(() => { if (gen === this.gen) { this.active--; this.pump(); } });
      if (!this.byKey.has(item.key)) this.byKey.set(item.key, { idx: item.idx, promise: p });
    }
  }
  take(req) {
    if (!this.byKey.size || (req.method && req.method !== 'GET')) return null;
    const key = Prefetcher.key(req.method, req.url, req.headers);
    const hit = this.byKey.get(key);
    if (!hit) return null;
    this.byKey.delete(key);
    this.consumed = Math.max(this.consumed, hit.idx + 1);
    this.pump();
    return hit.promise;
  }
}

/* Run YouTube's player code (via the yt-dlp-ejs solver) away from the app.
 *
 * Preferred: a sandboxed, opaque-origin iframe (no access to this origin's
 * storage or service worker) whose CSP is `default-src 'none'`, so fetch, XHR,
 * WebSocket, importScripts and dynamic import() are all refused. Each job runs in
 * a throwaway worker inside it, which inherits that CSP. Verified in Chromium and
 * Firefox: none of those reached the network. If the iframe can't start, a plain
 * worker with network APIs stubbed out is used instead (weaker: import() works).
 */
const SANDBOX_WORKER_SRC = `
'use strict';
self.onmessage = (e) => {
  const out = [], err = [];
  const fmt = (a) => a.map((x) => typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch (_) { return String(x); } })()).join(' ');
  const consoleShim = { log: (...a) => out.push(fmt(a)), info: (...a) => out.push(fmt(a)), warn: (...a) => err.push(fmt(a)), error: (...a) => err.push(fmt(a)), debug() {}, trace() {} };
  try { (new Function('console', e.data))(consoleShim); }
  catch (x) { err.push(String((x && x.stack) || x)); }
  self.postMessage({ stdout: out.join('\\n'), stderr: err.join('\\n') });
};`;
const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:";
const SANDBOX_DOC = `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}"><script>
const url = URL.createObjectURL(new Blob([${JSON.stringify(SANDBOX_WORKER_SRC)}], { type: 'text/javascript' }));
onmessage = (e) => {
  if (e.source !== parent) return;
  const w = new Worker(url);
  w.onmessage = (m) => { parent.postMessage({ id: e.data.id, result: m.data }, '*'); w.terminate(); };
  w.onerror = (x) => { parent.postMessage({ id: e.data.id, result: { stdout: '', stderr: 'JS sandbox error: ' + x.message } }, '*'); w.terminate(); };
  w.postMessage(e.data.code);
};
parent.postMessage({ ready: true, origin: String(self.origin) }, '*');
<\/script>`;

class FrameSandbox {
  constructor() { this.frame = null; this.ready = null; this.pending = new Map(); this.seq = 0; this.listening = false; }
  _listen() {
    if (this.listening) return;
    this.listening = true;
    window.addEventListener('message', (ev) => {
      if (!this.frame || ev.source !== this.frame.contentWindow) return;
      const m = ev.data || {};
      if (m.ready) { if (m.origin === 'null') this._onReady(); else this._onFail(new Error('sandbox is not opaque')); return; }
      const p = this.pending.get(m.id);
      if (p) { this.pending.delete(m.id); p(m.result); }
    });
  }
  ensure() {
    if (this.ready) return this.ready;
    this._listen();
    this.ready = new Promise((resolve, reject) => {
      this._onReady = resolve;
      this._onFail = reject;
      const f = document.createElement('iframe');
      f.sandbox = 'allow-scripts';
      f.srcdoc = SANDBOX_DOC;
      f.title = 'JS challenge sandbox';
      f.style.display = 'none';
      document.body.appendChild(f);
      this.frame = f;
      setTimeout(() => reject(new Error('sandbox frame did not start')), 5000);
    });
    this.ready.catch(() => this.destroy());
    return this.ready;
  }
  destroy() {
    if (this.frame) this.frame.remove();
    this.frame = null;
    this.ready = null;
    for (const p of this.pending.values()) p({ stdout: '', stderr: 'JS sandbox was reset' });
    this.pending.clear();
  }
  async run(code, timeoutMs) {
    await this.ensure();
    const id = ++this.seq;
    const t0 = performance.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); this.destroy(); resolve({ stdout: '', stderr: `JS sandbox timed out after ${timeoutMs} ms` }); }, timeoutMs);
      this.pending.set(id, (r) => { clearTimeout(timer); resolve({ ...r, ms: Math.round(performance.now() - t0), sandbox: 'opaque-csp-frame' }); });
      this.frame.contentWindow.postMessage({ id, code }, '*');
    });
  }
}
const frameSandbox = new FrameSandbox();

const STUB_PRELUDE = `
(() => {
  const blocked = (name) => function () { throw new Error(name + ' is disabled in the challenge sandbox'); };
  for (const k of ['fetch', 'importScripts']) {
    try { Object.defineProperty(self, k, { value: blocked(k), configurable: false, writable: false }); } catch (e) {}
  }
  for (const k of ['XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'BroadcastChannel', 'Worker', 'SharedWorker']) {
    try { Object.defineProperty(self, k, { value: blocked(k), configurable: false, writable: false }); } catch (e) {}
  }
  for (const k of ['indexedDB', 'caches']) {
    try { Object.defineProperty(self, k, { value: undefined, configurable: false, writable: false }); } catch (e) {}
  }
})();`;
let stubURL = null;

function runInStubWorker(code, timeoutMs) {
  stubURL = stubURL || URL.createObjectURL(new Blob([STUB_PRELUDE + SANDBOX_WORKER_SRC], { type: 'text/javascript' }));
  return new Promise((resolve) => {
    const w = new Worker(stubURL);
    const t0 = performance.now();
    const timer = setTimeout(() => { w.terminate(); resolve({ stdout: '', stderr: `JS sandbox timed out after ${timeoutMs} ms` }); }, timeoutMs);
    w.onmessage = (e) => { clearTimeout(timer); w.terminate(); resolve({ ...e.data, ms: Math.round(performance.now() - t0), sandbox: 'stub-worker' }); };
    w.onerror = (e) => { clearTimeout(timer); w.terminate(); resolve({ stdout: '', stderr: `JS sandbox error: ${e.message}` }); };
    w.postMessage(code);
  });
}

export async function runSandboxed(code, timeoutMs) {
  try {
    return await frameSandbox.run(code, timeoutMs);
  } catch {
    return runInStubWorker(code, timeoutMs);
  }
}

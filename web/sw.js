/* Service worker with two jobs: a synchronous call channel for browsers without
 * JSPI, and (in built sites only) an offline copy of the app.
 *
 * 1. Sync channel. The Pyodide worker cannot await anything while Python is running, but it can
 * make a *synchronous* XMLHttpRequest. Such a request to /__ytdlp_sync__/... is
 * intercepted here and forwarded to the page that owns the worker; the page does
 * the (async) work and posts the answer back, which becomes the XHR response.
 *
 * 2. Offline copy. scripts/build_site.py replaces PRECACHE below with a
 * {path: sha256} list of the site's files. Each file is checked against its hash,
 * stored once, and from then on served from this browser without asking the
 * server. In the source tree PRECACHE is null and nothing is cached, so edits
 * show up on a normal reload.
 *
 * Every other request goes to the network as usual.
 */
const PRECACHE = null; // replaced by scripts/build_site.py

const SCOPE = self.registration.scope;
// Cache storage is shared by the whole origin (all of <user>.github.io), so name it by scope.
const CACHE = `ytdlp-web-files:${SCOPE}`;
const PREFIX = new URL('./__ytdlp_sync__/', self.registration.scope).pathname;
const pages = new Map();   // pageId -> clientId
const pending = new Map(); // reqKey -> resolve(ArrayBuffer)

// First visit: install at once (the page needs the sync channel) and let the page
// request the files one by one. Update: the old version is still serving, so take
// over only once every new file is stored; if that fails, the old version stays.
self.addEventListener('install', (event) => {
  if (PRECACHE && self.registration.active) event.waitUntil(storeAll());
});
self.addEventListener('activate', (event) => event.waitUntil(dropOldFiles().then(() => self.clients.claim())));

self.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'ytdlp-claim') {
    // After a hard reload (Shift+Reload) the page starts uncontrolled; take it over.
    event.waitUntil(self.clients.claim());
  } else if (m.type === 'ytdlp-activate-update') {
    event.waitUntil(activateIfAlone().then((activating) => event.ports[0].postMessage({ activating })));
  } else if (m.type === 'ytdlp-cache-next') {
    event.waitUntil(storeNext().catch((e) => ({ error: e.message || String(e) })).then((r) => event.ports[0].postMessage(r)));
  } else if (m.type === 'ytdlp-register' && event.source) {
    pages.set(m.pageId, event.source.id);
    event.source.postMessage({ type: 'ytdlp-registered', pageId: m.pageId });
  } else if (m.type === 'ytdlp-sync-reply') {
    const resolve = pending.get(m.key);
    if (resolve) {
      pending.delete(m.key);
      resolve(m.body);
    }
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(PREFIX)) {
    event.respondWith(relay(event.request, url));
    return;
  }
  const path = sitePath(url);
  if (path !== null && ['GET', 'HEAD'].includes(event.request.method)) event.respondWith(serve(event.request, path));
});

/* ------------------------------------------------------------ offline copy */
/** The PRECACHE entry for a URL, or null. The page itself is listed as ''. */
function sitePath(url) {
  const base = new URL(SCOPE).pathname;
  if (!PRECACHE || !url.pathname.startsWith(base)) return null;
  const path = url.pathname.slice(base.length).replace(/^index\.html$/, '');
  return Object.hasOwn(PRECACHE, path) ? path : null;
}

/** Keys include the hash, so files that did not change survive an update. */
function cacheKey(path) { return `${new URL(path, SCOPE).href}?sha256=${PRECACHE[path]}`; }

async function serve(request, path) {
  let hit;
  try { hit = await (await caches.open(CACHE)).match(cacheKey(path)); } catch { /* storage unavailable */ }
  if (!hit) return fetch(request);
  return request.method === 'HEAD' ? new Response(null, { headers: hit.headers }) : hit;
}

async function missingFiles() {
  const have = new Set((await (await caches.open(CACHE)).keys()).map((r) => r.url));
  return Object.keys(PRECACHE).filter((p) => !have.has(cacheKey(p)));
}

async function storeFile(path) {
  // The HTTP cache usually still has what the page just loaded. If that copy is
  // from another version, ask the server.
  for (const cache of ['default', 'reload']) {
    const res = await fetch(new URL(path, SCOPE), { cache });
    if (!res.ok) throw new Error(`${path || 'index.html'}: HTTP ${res.status}`);
    const bytes = await res.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') !== PRECACHE[path]) continue;
    await (await caches.open(CACHE)).put(cacheKey(path), new Response(bytes, {
      headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream', 'Content-Length': String(bytes.byteLength) },
    }));
    return;
  }
  throw new Error(`${path || 'index.html'} does not match this version of the site`);
}

async function storeAll() {
  for (const path of await missingFiles()) await storeFile(path);
}

/** Store one more file. One per message keeps each service-worker event short. */
async function storeNext() {
  if (!PRECACHE) return { total: 0, left: 0 };
  const missing = await missingFiles();
  if (missing.length) await storeFile(missing.shift());
  return { total: Object.keys(PRECACHE).length, left: missing.length };
}

async function dropOldFiles() {
  if (!PRECACHE) { await caches.delete(CACHE); return; }
  const cache = await caches.open(CACHE);
  const keep = new Set(Object.keys(PRECACHE).map(cacheKey));
  await Promise.all((await cache.keys()).filter((r) => !keep.has(r.url)).map((r) => cache.delete(r)));
}

/** Switch to this (waiting) version unless another tab may be mid-download on the old one. */
async function activateIfAlone() {
  const tabs = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => c.url.startsWith(SCOPE));
  if (tabs.length > 1) return false;
  self.skipWaiting(); // not awaited: it may only settle after this event ends
  return true;
}

/* ------------------------------------------------------------ sync channel */

async function relay(request, url) {
  const [pageId, reqId] = url.pathname.slice(PREFIX.length).split('/');
  const key = `${pageId}/${reqId}`;
  const body = await request.arrayBuffer();
  let client = pages.has(pageId) ? await self.clients.get(pages.get(pageId)) : null;
  const answer = new Promise((resolve) => pending.set(key, resolve));
  if (client) {
    client.postMessage({ type: 'ytdlp-sync', key, pageId, body }, [body]);
  } else {
    // The service worker may have been restarted and lost its registry: ask every window.
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) c.postMessage({ type: 'ytdlp-sync', key, pageId, body: body.slice(0) });
  }
  const reply = await answer;
  return new Response(reply, {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
  });
}

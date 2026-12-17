/* Service worker: synchronous call channel for browsers without JSPI.
 *
 * The Pyodide worker cannot await anything while Python is running, but it can
 * make a *synchronous* XMLHttpRequest. Such a request to /__ytdlp_sync__/... is
 * intercepted here and forwarded to the page that owns the worker; the page does
 * the (async) work and posts the answer back, which becomes the XHR response.
 *
 * Nothing else is intercepted: every other request goes to the network as usual.
 */
const PREFIX = new URL('./__ytdlp_sync__/', self.registration.scope).pathname;
const pages = new Map();   // pageId -> clientId
const pending = new Map(); // reqKey -> resolve(ArrayBuffer)

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'ytdlp-claim') {
    // After a hard reload (Shift+Reload) the page starts uncontrolled; take it over.
    event.waitUntil(self.clients.claim());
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
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) return;
  event.respondWith(relay(event.request, url));
});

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

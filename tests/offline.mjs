#!/usr/bin/env node
/* Offline-copy test: does a built site stop needing its server?
 *
 *   python3 scripts/build_site.py && node tests/offline.mjs [--browser chromium|firefox] [--channel auto|sw]
 *
 * Serves dist/ the way GitHub Pages does (under a sub-path, Cache-Control:
 * max-age=600) and records every request that reaches the server during a first
 * visit, a second visit, a visit with the server down, and a site update.
 * Needs no internet access.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const playwright = createRequire(import.meta.url)('playwright');
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const CHANNEL = opt('channel', 'auto');
const BASE = '/yt-dlp-web/';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json' };

const overrides = new Map(); // path -> new content, to simulate a deploy
let hits = [];
const read = (p) => overrides.get(p) ?? (fs.existsSync(path.join(DIST, p)) ? fs.readFileSync(path.join(DIST, p)) : null);
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const rel = p.startsWith(BASE) ? p.slice(BASE.length) : null;
  hits.push(`${req.method} ${rel ?? p}`);
  const body = rel === null ? null : read(rel || 'index.html');
  if (!body) { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(rel || 'index.html')] || 'application/octet-stream', 'Content-Length': body.length, 'Cache-Control': 'max-age=600' });
  res.end(req.method === 'HEAD' ? undefined : body);
});
const listen = (port) => new Promise((r) => server.listen(port, '127.0.0.1', r));
const goOffline = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
const report = (what) => { const h = hits; hits = []; console.log(`${what}: ${h.length} request(s)${h.length < 6 ? ' ' + JSON.stringify(h) : ''}`); return h; };

await listen(0);
const { port } = server.address();
const browser = await playwright[opt('browser', 'chromium')].launch();
try {
  console.log(`browser: ${browser.version()}, channel: ${CHANNEL}`);
  const ctx = await browser.newContext();
  await ctx.addInitScript((channel) => localStorage.setItem('ytdlp-web-settings', JSON.stringify({ channel })), CHANNEL);
  const visit = async () => {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.error('[page error]', e));
    await page.goto(`http://localhost:${port}${BASE}`);
    await page.waitForFunction(() => /\b(ok|warn)\b/.test(document.querySelector('#st-offline')?.className), null, { timeout: 120000 })
      .catch(async (e) => { console.error(await page.textContent('#out')); throw e; });
    assert.equal(await page.textContent('#st-offline span'), 'saved', await page.textContent('#out'));
    return page;
  };
  const run = (page, cmd) => page.evaluate((c) => window.ytdlpWeb.run(c), cmd);

  let page = await visit();
  const first = report('first visit');
  assert(first.includes('GET vendor/ffmpeg/ffmpeg-core.wasm'), 'ffmpeg must be stored before it is needed');
  assert(!first.some((h) => h.includes('proxy')), 'a static site must not look for /proxy');
  assert.equal((await run(page, 'yt-dlp --version')).code, 0);
  assert.equal((await page.evaluate(() => window.ytdlpWeb.host.ffmpeg.info())).available, true);
  assert.deepEqual(report('using it, including ffmpeg'), []);
  await page.close();

  page = await visit();
  await page.waitForTimeout(1500);
  assert(report('second visit').every((h) => h === 'GET sw.js'), 'only the update check may reach the server');
  await page.close();

  await goOffline();
  page = await visit();
  assert.equal((await run(page, 'yt-dlp --version')).code, 0);
  await page.evaluate(() => { localStorage.removeItem(Object.keys(localStorage).find((k) => k.startsWith('ytdlp-web-ffmpeg-info'))); });
  assert.equal((await page.evaluate(() => window.ytdlpWeb.host.ffmpeg.info())).available, true);
  console.log('server down: app, yt-dlp and ffmpeg.wasm all start');
  await page.close();
  await listen(port);
  hits = [];

  // Deploy a new app.js. The browser's HTTP cache still holds the old one.
  // (Not style.css: Firefox may render its in-memory copy of a stylesheet until
  // the max-age it was first served with runs out, whatever the service worker says.)
  const app = Buffer.concat([read('app.js'), Buffer.from('\nwindow.deployed = 2;\n')]);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  overrides.set('sw.js', Buffer.from(read('sw.js').toString().replace(sha(read('app.js')), sha(app))));
  overrides.set('app.js', app);
  const version = (p) => p.evaluate(() => window.deployed ?? 1);
  page = await visit();
  assert.equal(await version(page), 1, 'the visit that finds an update keeps running the old version');
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration('./')).waiting, null, { timeout: 30000 });
  const update = report('visit that finds an update');
  assert(update.every((h) => ['GET sw.js', 'GET app.js'].includes(h)), 'only changed files may be downloaded');

  const second = await visit(); // the first tab is still open, so the update must wait
  assert.equal(await version(second), 1, 'an update must not take over while another tab is open');
  await second.close();
  await page.close();
  page = await visit();
  assert.equal(await version(page), 2, 'the next visit runs the new version');
  assert.equal((await run(page, 'yt-dlp --version')).code, 0);
  assert(report('visits after the update').every((h) => h === 'GET sw.js'));
  console.log('PASS');
} finally {
  await browser.close();
  server.close();
  server.closeAllConnections();
}

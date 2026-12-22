/* yt-dlp-web page logic: UI, worker wiring, sync channel, bridge setup. */
import { Bridge, BRIDGE_PAGE } from './net.js';
import { Host } from './host.js';
import { FFmpegHost } from './ffmpeg.js';

const $ = (sel) => document.querySelector(sel);
const BASE = new URL('./', location.href);
const CONFIG = {
  pyodideURL: new URL('vendor/pyodide/', BASE).href,
  ytdlpURL: new URL('vendor/yt-dlp.zip', BASE).href,
  ejsURL: new URL('vendor/yt-dlp-ejs.zip', BASE).href,
  pyURL: new URL('py/', BASE).href,
  ffmpegURL: new URL('vendor/ffmpeg/', BASE).href,
  proxyURL: new URL('proxy', BASE).href,
  syncPrefix: new URL('__ytdlp_sync__/', BASE).pathname,
};

/* ------------------------------------------------------------ settings */
const settings = Object.assign({
  routePages: 'proxy', channel: 'auto', autoSave: true, shareLogin: false, embedBridge: false, ytdlpSource: 'bundled',
}, JSON.parse(localStorage.getItem('ytdlp-web-settings') || '{}'));
function saveSettings() { localStorage.setItem('ytdlp-web-settings', JSON.stringify(settings)); }

/* ------------------------------------------------------------ terminal */
class Terminal {
  constructor(el) { this.el = el; this.cur = null; this.cr = false; this.lines = 0; this.newLine(); }
  newLine(cls) {
    this.cur = document.createElement('div');
    if (cls) this.cur.className = cls;
    this.el.appendChild(this.cur);
    if (++this.lines > 4000) { this.el.firstChild.remove(); this.lines--; }
  }
  classify() {
    const t = this.cur.textContent;
    this.cur.className = /^ERROR:|^Traceback|Error:/.test(t) ? 'err' : /^WARNING:/.test(t) ? 'warn' : /^\[debug\]/.test(t) ? 'dbg' : this.cur.dataset.cls || '';
  }
  write(text, cls) {
    const stick = this.el.scrollTop + this.el.clientHeight >= this.el.scrollHeight - 30;
    text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    for (const part of text.split(/(\r\n|\n|\r)/)) {
      if (part === '\n' || part === '\r\n') { this.classify(); this.newLine(); this.cr = false; continue; }
      if (part === '\r') { this.cr = true; continue; }
      if (!part) continue;
      if (this.cr) { this.cur.textContent = ''; this.cr = false; }
      if (cls) this.cur.dataset.cls = cls;
      this.cur.textContent += part;
    }
    this.classify();
    if (stick) this.el.scrollTop = this.el.scrollHeight;
  }
  sys(text, cls = 'sys') {
    if (this.cur.textContent) this.newLine();
    this.write(text + '\n', cls);
  }
}
const term = new Terminal($('#out'));

/* ------------------------------------------------------------ status pills */
function pill(id, text, state) {
  const el = $(id);
  el.querySelector('span').textContent = text;
  el.classList.remove('ok', 'warn', 'bad');
  if (state) el.classList.add(state);
}

/* ------------------------------------------------------------ bridge */
const bridge = new Bridge();
bridge.addEventListener('change', () => {
  if (bridge.connected) {
    const how = bridge.embedded ? 'userscript' : bridge.login ? 'tab, your login' : 'tab';
    pill('#st-bridge', `connected (${how})`, 'ok');
    $('#bridge-setup').classList.add('connected');
    term.sys(`[bridge] YouTube bridge connected via ${bridge.embedded ? 'userscript (hidden frame)' : 'bridge tab'}` + (bridge.login ? ', sharing your YouTube login' : ''));
  } else {
    pill('#st-bridge', 'not connected', 'warn');
    $('#bridge-setup').classList.remove('connected');
  }
});

async function buildBridgeCode() {
  const src = await (await fetch('bridge.js', { cache: 'no-cache' })).text();
  return src.replaceAll('__APP_ORIGIN__', location.origin).replaceAll('__APP_URL__', location.href.split('#')[0]);
}

async function setupBridgeLinks() {
  const code = await buildBridgeCode();
  // Keep comments out of the bookmarklet (a `//` comment would swallow the rest).
  const compact = code.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  const href = 'javascript:' + encodeURIComponent(compact);
  const a = $('#bookmarklet');
  a.href = href;
  a.addEventListener('click', (e) => { e.preventDefault(); alert('Drag this link to your bookmarks bar, then click it on the YouTube bridge tab.'); });
  $('#copy-bookmarklet').addEventListener('click', async () => {
    await navigator.clipboard.writeText(href);
    term.sys('[bridge] bookmarklet copied: create a bookmark and paste it as the URL.');
  });
  const userscript = [
    '// ==UserScript==',
    `// @name         yt-dlp-web bridge for ${location.host}`,
    '// @namespace    yt-dlp-web',
    `// @version      ${Date.now()}`,
    '// @description  Relays yt-dlp-web requests from a youtube.com/robots.txt tab',
    '// @match        https://www.youtube.com/robots.txt*',
    '// @grant        none',
    '// @run-at       document-end',
    '// ==/UserScript==',
    "if (location.hash === '#ytdlp-bridge') {",
    code,
    '}',
  ].join('\n');
  $('#userscript').href = URL.createObjectURL(new Blob([userscript], { type: 'text/javascript' }));
  $('#userscript').addEventListener('click', () => {
    // Once the userscript is installed, a hidden frame can connect automatically.
    settings.embedBridge = true;
    saveSettings();
    $('#embed-bridge').checked = true;
    term.sys('[bridge] after installing the userscript, reload this page: the bridge then connects by itself.');
  });
  $('#open-bridge').addEventListener('click', () => {
    if (!bridge.open()) term.sys('[bridge] the popup was blocked; allow popups for this site or open ' + BRIDGE_PAGE, 'warn');
  });
}

/* ------------------------------------------------------------ host + channels */
const host = new Host({
  bridge, settings, proxyURL: CONFIG.proxyURL,
  log: (msg, cls) => term.sys(msg, cls === 'warn' ? 'warn' : 'sys'),
});
host.ffmpeg = new FFmpegHost(CONFIG.ffmpegURL, (msg) => term.sys(msg));
window.ytdlpWebHost = host; // handy for debugging from devtools

const enc = new TextEncoder();
const dec = new TextDecoder();
function encodeFrame(header, data) {
  const h = enc.encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + (data ? data.byteLength : 0));
  new DataView(out.buffer).setUint32(0, h.length, true);
  out.set(h, 4);
  if (data) out.set(data, 4 + h.length);
  return out;
}
function decodeFrame(buf) {
  const u8 = new Uint8Array(buf);
  const n = new DataView(u8.buffer, u8.byteOffset).getUint32(0, true);
  const header = JSON.parse(dec.decode(u8.subarray(4, 4 + n)));
  return { header, data: u8.byteLength > 4 + n ? u8.slice(4 + n) : null };
}

const pendingOps = new Map();
let pendingSeq = 0;
const LONG_POLL_MS = 15000;

/** Service-worker channel: answer within LONG_POLL_MS or hand back a token to wait on. */
async function answerSync(op, metaJson, data) {
  let p;
  if (op === '__wait') {
    const token = JSON.parse(metaJson).__pending;
    p = pendingOps.get(token);
    pendingOps.delete(token);
    if (!p) return { meta: { error: 'lost pending operation', kind: 'transport' } };
  } else {
    p = host.handle(op, JSON.parse(metaJson || '{}'), data);
  }
  const winner = await Promise.race([p.then((r) => ({ r })), new Promise((r) => setTimeout(() => r(null), LONG_POLL_MS))]);
  if (winner) return winner.r;
  const token = ++pendingSeq;
  pendingOps.set(token, p);
  return { meta: { __pending: token } };
}

async function chooseChannel() {
  const jspi = typeof WebAssembly.Suspending === 'function';
  const pref = settings.channel;
  if (pref === 'jspi' && !jspi) term.sys('[sync] JSPI not supported by this browser; using the service-worker channel', 'warn');
  if ((pref === 'auto' || pref === 'jspi') && jspi) return 'jspi';
  if (!('serviceWorker' in navigator)) throw new Error('This browser has neither JSPI nor service workers; cannot run yt-dlp.');
  return 'sw';
}

async function registerServiceWorker() {
  const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
  await navigator.serviceWorker.ready;
  return reg;
}

/** Send a message to a service worker and wait for its answer. */
function askServiceWorker(sw, msg, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => reject(new Error('the service worker did not answer')), timeoutMs);
    ch.port1.onmessage = (ev) => { clearTimeout(t); ch.port1.close(); resolve(ev.data); };
    sw.postMessage(msg, [ch.port2]);
  });
}

/** A newer version of the site was stored during an earlier visit: switch to it
 *  now, before anything runs. Resolves to true if the page is about to reload. */
async function applySiteUpdate() {
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration('./');
    if (!reg || !reg.waiting || reg.scope !== BASE.href) return false;
    const changed = new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', () => resolve(true), { once: true });
      setTimeout(() => resolve(false), 5000);
    });
    const { activating } = await askServiceWorker(reg.waiting, { type: 'ytdlp-activate-update' }, 3000);
    if (!activating || !(await changed)) return false; // another tab is open: next time
    location.reload();
    return true;
  } catch { return false; }
}

/** Built sites only: keep every file in this browser so later visits need no server. */
async function saveOfflineCopy() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await registerServiceWorker();
    for (;;) {
      const r = await askServiceWorker(reg.active, { type: 'ytdlp-cache-next' }, 300000);
      if (r.error) throw new Error(r.error);
      if (!r.total) return; // running from the source tree: nothing is cached
      $('#st-offline').hidden = false;
      if (!r.left) break;
      pill('#st-offline', `saving ${r.total - r.left}/${r.total}`);
    }
    pill('#st-offline', 'saved', 'ok');
  } catch (e) {
    $('#st-offline').hidden = false;
    pill('#st-offline', 'incomplete', 'warn');
    term.sys(`[offline] could not save the whole app in this browser (${e.message}); it will try again on the next visit`, 'warn');
  }
}

async function setupServiceWorker(pageId) {
  const reg = await registerServiceWorker();
  if (!navigator.serviceWorker.controller && reg.active) {
    // First visit or Shift+Reload: ask the active worker to claim this page.
    reg.active.postMessage({ type: 'ytdlp-claim' });
  }
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
      setTimeout(resolve, 3000);
    });
  }
  if (!navigator.serviceWorker.controller) {
    throw new Error('service worker did not take control of the page (reload once to fix)');
  }
  navigator.serviceWorker.addEventListener('message', async (ev) => {
    const m = ev.data;
    if (!m || m.type !== 'ytdlp-sync' || m.pageId !== pageId) return;
    const { header, data } = decodeFrame(m.body);
    const out = await answerSync(header.op, header.meta, data);
    const frame = encodeFrame({ meta: JSON.stringify(out.meta || {}) }, out.data || null);
    (ev.source || navigator.serviceWorker.controller).postMessage({ type: 'ytdlp-sync-reply', key: m.key, body: frame.buffer }, [frame.buffer]);
  });
  navigator.serviceWorker.controller.postMessage({ type: 'ytdlp-register', pageId });
  return reg;
}

/* ------------------------------------------------------------ worker */
let worker = null;
let runSeq = 0;
let running = null;
const fileWaiters = new Map();
let fileSeq = 0;

function onWorkerMessage(ev) {
  const m = ev.data;
  switch (m.type) {
    case 'status':
      pill('#st-runtime', m.text);
      break;
    case 'ready':
      pill('#st-runtime', `yt-dlp ${m.ytdlp} · Python ${m.python}`, 'ok');
      term.sys(`[runtime] yt-dlp ${m.ytdlp} (${m.source}) on Python ${m.python} (Pyodide ${m.pyodide}) ready in ${(m.ms / 1000).toFixed(1)} s`);
      $('#run').disabled = false;
      saveOfflineCopy();
      break;
    case 'host':
      host.handle(m.op, JSON.parse(m.meta || '{}'), m.data).then((out) => {
        let data = out.data || null;
        // A view into a bigger buffer would be cloned whole: copy just the view, then transfer it.
        if (data && (data.byteOffset !== 0 || data.byteLength !== data.buffer.byteLength)) data = data.slice();
        worker.postMessage({ type: 'host-reply', id: m.id, meta: JSON.stringify(out.meta || {}), data }, data ? [data.buffer] : []);
      });
      break;
    case 'notify':
      onNotify(m.kind, m.payload);
      break;
    case 'done':
      finishRun(m.code, m.files);
      break;
    case 'files':
      renderFiles(m.files);
      break;
    case 'file-chunk': {
      const w = fileWaiters.get(m.id);
      if (w) w.parts.push(new Blob([m.data])); // let the browser hold it outside the JS heap
      break;
    }
    case 'file-end': {
      const w = fileWaiters.get(m.id);
      if (w) { fileWaiters.delete(m.id); w.resolve({ parts: w.parts, size: m.size }); }
      break;
    }
    case 'written':
      term.sys(`[files] uploaded ${m.path} (${fmtSize(m.size)}) — refer to it by that path in your command`);
      break;
    case 'fatal':
      if (m.where === 'read-file' && fileWaiters.has(m.id)) {
        const w = fileWaiters.get(m.id);
        fileWaiters.delete(m.id);
        w.reject(new Error(m.message.split('\n')[0]));
        break;
      }
      term.sys(`[runtime] ${m.where} failed: ${m.message}`, 'err');
      if (m.where === 'init') pill('#st-runtime', 'failed to load', 'bad');
      if (m.where === 'run') finishRun(1, null);
      break;
  }
}

const savedPaths = new Set();
function onNotify(kind, p) {
  if (kind === 'out') term.write(p.text, p.stream === 'stderr' ? undefined : undefined);
  else if (kind === 'file') {
    if (settings.autoSave && !savedPaths.has(p.path)) {
      savedPaths.add(p.path);
      pendingAutoSave.push(p.path);
    }
  }
}
const pendingAutoSave = [];

/* ------------------------------------------------------------ files */
function basename(p) { return p.split('/').pop(); }
function fmtSize(n) {
  if (n == null) return '?';
  const u = ['B', 'KiB', 'MiB', 'GiB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 2 : 0)} ${u[i]}`;
}
/** Resolves to {parts: Uint8Array[], size}. */
function readFile(path) {
  const id = ++fileSeq;
  return new Promise((resolve, reject) => { fileWaiters.set(id, { parts: [], resolve, reject }); worker.postMessage({ type: 'read-file', id, path }); });
}
async function saveFile(path) {
  const { parts, size } = await readFile(path);
  const blob = new Blob(parts, { type: guessType(path) });
  parts.length = 0;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = basename(path);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  term.sys(`[files] saved ${basename(path)} (${fmtSize(size)})`);
}
function guessType(p) {
  const ext = p.split('.').pop().toLowerCase();
  return { mp4: 'video/mp4', m4a: 'audio/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mp3: 'audio/mpeg', opus: 'audio/ogg', ogg: 'audio/ogg', json: 'application/json', vtt: 'text/vtt', srt: 'text/plain', jpg: 'image/jpeg', webp: 'image/webp', png: 'image/png' }[ext] || 'application/octet-stream';
}
function renderFiles(files) {
  const ul = $('#file-list');
  ul.textContent = '';
  const shown = (files || []).filter((f) => !/\.(part|ytdl)$/.test(f.path)).sort((a, b) => b.mtime - a.mtime);
  if (!shown.length) {
    const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'Nothing downloaded yet.'; ul.appendChild(li);
  }
  for (const f of shown) {
    const li = document.createElement('li');
    const name = document.createElement('span'); name.className = 'name'; name.textContent = `${f.path.replace(/^\/downloads\//, '')}  (${fmtSize(f.size)})`;
    const actions = document.createElement('span');
    const save = document.createElement('button'); save.textContent = 'Save'; save.onclick = () => saveFile(f.path);
    const del = document.createElement('button'); del.textContent = 'Delete'; del.onclick = () => worker.postMessage({ type: 'delete-file', path: f.path });
    actions.append(save, ' ', del);
    li.append(name, actions);
    ul.appendChild(li);
  }
  const total = shown.reduce((a, f) => a + (f.size || 0), 0);
  $('#files-note').textContent = shown.length ? `${fmtSize(total)} in this tab's memory` : '';
}

/* ------------------------------------------------------------ run */
/** document.cookie pairs from the bridge -> Netscape cookies.txt for yt-dlp's --cookies. */
function toNetscape(cookieString) {
  const lines = ['# Netscape HTTP Cookie File', '# from the yt-dlp-web bridge (www.youtube.com, non-HttpOnly cookies only)'];
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const names = new Set();
  for (const pair of cookieString.split(/;\s*/)) {
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    names.add(pair.slice(0, i));
    lines.push(['.youtube.com', 'TRUE', '/', 'TRUE', expires, pair.slice(0, i), pair.slice(i + 1)].join('\t'));
  }
  // yt-dlp only treats the session as logged in if LOGIN_INFO is in its jar
  // (extractor/youtube/_base.py _has_auth_cookies), but LOGIN_INFO is HttpOnly
  // and invisible to the bridge. A placeholder satisfies the check; it never
  // reaches YouTube, because pages cannot set the Cookie header. The browser
  // sends the real LOGIN_INFO itself (credentials: 'include' in the bridge).
  if (!names.has('LOGIN_INFO') && ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'].some((n) => names.has(n))) {
    lines.push(['.youtube.com', 'TRUE', '/', 'TRUE', expires, 'LOGIN_INFO', 'httponly-sent-by-browser'].join('\t'));
  }
  return lines.join('\n') + '\n';
}

async function startRun(command) {
  if (running) return;
  running = ++runSeq;
  host.interrupt = false;
  host.prefetch.reset();
  savedPaths.clear(); // auto-save dedupe is per run
  $('#run').disabled = true;
  $('#stop').disabled = false;
  term.sys(`$ ${command}`, 'sys');
  let cookies = null;
  if (settings.shareLogin) {
    if (bridge.connected && bridge.login) {
      try { cookies = toNetscape(await bridge.cookies()); term.sys('[bridge] using your YouTube login cookies for this run'); }
      catch (e) { term.sys(`[bridge] could not read login cookies: ${e.message}`, 'warn'); }
    } else {
      term.sys('[bridge] "use my login" is on here but not in the bridge tab; running anonymously', 'warn');
    }
  }
  worker.postMessage({ type: 'run', id: running, command, cookies });
}
async function finishRun(code, files) {
  running = null;
  host.prefetch.reset(); // drop fragments a stopped/failed run left behind
  $('#run').disabled = false;
  $('#stop').disabled = true;
  term.sys(`[exit ${code}]`, code ? 'err' : 'sys');
  if (files) renderFiles(files);
  while (pendingAutoSave.length) {
    const p = pendingAutoSave.shift();
    if (files && !files.some((f) => f.path === p)) continue;
    try { await saveFile(p); } catch (e) { term.sys(`[files] could not save ${basename(p)}: ${e.message}`, 'warn'); }
  }
}

/* ------------------------------------------------------------ boot */
async function main() {
  if (await applySiteUpdate()) return;
  term.sys('yt-dlp-web: the real yt-dlp compiled for your browser. Type a command and press Run.');
  setupBridgeLinks().catch((e) => term.sys(`[bridge] ${e.message}`, 'err'));

  $('#route-pages').value = settings.routePages;
  $('#channel-pref').value = settings.channel;
  $('#ytdlp-source').value = settings.ytdlpSource;
  $('#ytdlp-source').onchange = (e) => { settings.ytdlpSource = e.target.value; saveSettings(); term.sys('[runtime] reload the page to load that yt-dlp'); };
  $('#auto-save').checked = settings.autoSave;
  $('#share-login').checked = settings.shareLogin;
  $('#embed-bridge').checked = settings.embedBridge;
  $('#embed-bridge').onchange = (e) => { settings.embedBridge = e.target.checked; saveSettings(); if (e.target.checked) bridge.embed(); };
  if (settings.embedBridge) bridge.embed();
  $('#route-pages').onchange = (e) => { settings.routePages = e.target.value; saveSettings(); };
  $('#channel-pref').onchange = (e) => { settings.channel = e.target.value; saveSettings(); term.sys('[sync] reload the page to switch channel'); };
  $('#auto-save').onchange = (e) => { settings.autoSave = e.target.checked; saveSettings(); };
  $('#share-login').onchange = (e) => { settings.shareLogin = e.target.checked; saveSettings(); };

  $('#upload').addEventListener('change', async (e) => {
    for (const file of e.target.files) {
      if (!worker) break;
      const data = await file.arrayBuffer();
      const safe = file.name.replace(/[\/\0]/g, '_');
      worker.postMessage({ type: 'write-file', id: ++fileSeq, path: `/uploads/${safe}`, data }, [data]);
    }
    e.target.value = '';
  });
  $('#cmd-form').addEventListener('submit', (e) => { e.preventDefault(); startRun($('#cmd').value.trim()); });
  $('#stop').addEventListener('click', () => { host.interrupt = true; term.sys('[stop] stopping after the current request…', 'warn'); });
  document.querySelectorAll('.quick button').forEach((b) => b.addEventListener('click', () => { $('#cmd').value = b.dataset.cmd; }));

  const hasProxy = document.querySelector('meta[name="ytdlp-proxy"]')?.content !== 'none';
  if (!hasProxy) pill('#st-proxy', 'none (static hosting)', 'warn');
  else fetch(CONFIG.proxyURL, { cache: 'no-store' }).then((r) => r.json()).then((j) => {
    host.proxyEnabled = !!j.enabled;
    pill('#st-proxy', j.enabled ? `on (≤ ${(j.max_bytes / 1048576).toFixed(0)} MiB/resp, no media)` : 'off', j.enabled ? 'ok' : 'warn');
  }).catch(() => pill('#st-proxy', 'none (static hosting)', 'warn'));
  pill('#st-bridge', 'not connected', 'warn');

  const pageId = crypto.randomUUID();
  let mode;
  try {
    mode = await chooseChannel();
    if (mode === 'sw') await setupServiceWorker(pageId);
  } catch (e) {
    pill('#st-channel', 'unavailable', 'bad');
    term.sys(`[sync] ${e.message}`, 'err');
    return;
  }
  pill('#st-channel', mode === 'jspi' ? 'JSPI' : 'service worker', 'ok');

  worker = new Worker('worker.js', { type: 'module' });
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => { term.sys(`[runtime] worker error: ${e.message}`, 'err'); pill('#st-runtime', 'crashed', 'bad'); };
  worker.postMessage({ type: 'init', config: { ...CONFIG, mode, pageId, ytdlpSource: settings.ytdlpSource } });

  // Expose a tiny API for automation/tests.
  window.ytdlpWeb = {
    run: (cmd) => new Promise((resolve) => {
      const done = (ev) => { if (ev.data.type === 'done') { worker.removeEventListener('message', done); resolve(ev.data); } };
      worker.addEventListener('message', done);
      startRun(cmd);
    }),
    readFile: async (p) => { const { parts } = await readFile(p); return new Uint8Array(await new Blob(parts).arrayBuffer()); },
    bridge, host,
  };
}

main();

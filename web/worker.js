/* Pyodide worker: runs the real yt-dlp.
 *
 * Talks to the page with postMessage. Python's synchronous host calls are
 * implemented either with JSPI (Python stack suspended while a promise settles)
 * or with a synchronous XHR answered by the service worker (sw.js).
 */
const PY_FILES = ['__init__.py', 'host.py', 'rh.py', 'jsc.py', 'fd.py', 'ffmpeg.py', 'youtube.py', 'cli.py'];
const LIB_DIR = '/lib/ytdlp';
const DOWNLOADS = '/downloads';

let pyodide = null;
let runFn = null;
let cfg = null;
let seq = 0;
const replies = new Map();

const enc = new TextEncoder();
const dec = new TextDecoder();

function post(msg, transfer) { self.postMessage(msg, transfer || []); }
function status(text, extra) { post({ type: 'status', text, ...extra }); }

/* ---- frame codec shared with app.js: [u32 headerLen][header JSON][payload] ---- */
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
  const data = u8.byteLength > 4 + n ? u8.slice(4 + n) : null;
  return { header, data };
}

/* ---- ffmpeg: move files between Pyodide's FS and the page without touching Python ---- */
function ffmpegRequest(metaJson) {
  const meta = JSON.parse(metaJson);
  const parts = (meta.inputs || []).map((inp) => pyodide.FS.readFile(inp.path));
  let size = 0;
  parts.forEach((p, i) => { meta.inputs[i].size = p.byteLength; size += p.byteLength; });
  const data = new Uint8Array(size);
  let off = 0;
  for (const p of parts) { data.set(p, off); off += p.byteLength; }
  return { metaJson: JSON.stringify(meta), data };
}
function ffmpegResponse(res) {
  if (!res.meta || res.meta.startsWith('{"error"')) return res;
  const meta = JSON.parse(res.meta);
  const data = res.data ? new Uint8Array(res.data.buffer || res.data, res.data.byteOffset || 0, res.data.byteLength) : new Uint8Array(0);
  let off = 0;
  for (const out of meta.outputs || []) {
    if (out.size == null) continue;
    pyodide.FS.writeFile(out.path, data.subarray(off, off + out.size));
    off += out.size;
  }
  delete meta.outputs;
  return { meta: JSON.stringify(meta), data: null };
}

/* ---- the object Python sees as js.ytdlpHost ---- */
self.ytdlpHost = {
  mode: 'jspi',
  notify(kind, payloadJson) {
    post({ type: 'notify', kind, payload: JSON.parse(payloadJson) });
  },
  async callAsync(op, metaJson, data) {
    if (op === 'ffmpeg') {
      const req = ffmpegRequest(metaJson);
      return ffmpegResponse(await self.ytdlpHost.callAsync('ffmpeg_run', req.metaJson, req.data));
    }
    let res = await hostRoundTrip(op === 'ffmpeg_run' ? 'ffmpeg' : op, metaJson, data);
    while (res.meta && res.meta.startsWith('{"__pending"')) {
      res = await hostRoundTrip('__wait', res.meta, null);
    }
    return res;
  },
  callSync(op, metaJson, data) {
    if (op === 'ffmpeg') {
      const req = ffmpegRequest(metaJson);
      return ffmpegResponse(self.ytdlpHost.callSync('ffmpeg_run', req.metaJson, req.data));
    }
    let res = syncRoundTrip(op === 'ffmpeg_run' ? 'ffmpeg' : op, metaJson, data);
    // The page answers long operations with {"__pending": token}; poll until done.
    // (Keeps each service-worker fetch event short-lived.)
    while (res.meta && res.meta.startsWith('{"__pending"')) {
      res = syncRoundTrip('__wait', res.meta, null);
    }
    return res;
  },
};

function hostRoundTrip(op, metaJson, data) {
  const id = ++seq;
  const bytes = data ? (data instanceof Uint8Array ? data.slice() : new Uint8Array(data)) : null;
  return new Promise((resolve) => {
    replies.set(id, resolve);
    post({ type: 'host', id, op, meta: metaJson, data: bytes }, bytes ? [bytes.buffer] : []);
  });
}

function syncRoundTrip(op, metaJson, data) {
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `${cfg.syncPrefix}${cfg.pageId}/${++seq}`, false);
  xhr.responseType = 'arraybuffer';
  const bytes = data ? (data instanceof Uint8Array ? data : new Uint8Array(data)) : null;
  try {
    xhr.send(encodeFrame({ op, meta: metaJson }, bytes));
  } catch (e) {
    return { meta: JSON.stringify({ error: `sync channel failed: ${e.message || e}`, kind: 'transport' }), data: null };
  }
  if (xhr.status !== 200 || !xhr.response) {
    return { meta: JSON.stringify({ error: `sync channel HTTP ${xhr.status}`, kind: 'transport' }), data: null };
  }
  const { header, data: payload } = decodeFrame(xhr.response);
  return { meta: header.meta, data: payload };
}

/* ---- boot ---- */
async function boot(config) {
  cfg = config;
  self.ytdlpHost.mode = cfg.mode;
  const t0 = performance.now();
  status('loading Pyodide…');
  const { loadPyodide } = await import(cfg.pyodideURL + 'pyodide.mjs');
  pyodide = await loadPyodide({
    indexURL: cfg.pyodideURL,
    stdout: (s) => post({ type: 'notify', kind: 'out', payload: { stream: 'stdout', text: s + '\n' } }),
    stderr: (s) => post({ type: 'notify', kind: 'out', payload: { stream: 'stderr', text: s + '\n' } }),
  });
  status('loading yt-dlp…');
  pyodide.FS.mkdirTree(LIB_DIR);
  const source = await loadYtdlp();
  pyodide.FS.mkdirTree(`${LIB_DIR}/ytdlp_web`);
  await Promise.all(PY_FILES.map(async (f) => {
    const text = await (await fetch(`${cfg.pyURL}ytdlp_web/${f}`, { cache: 'no-cache' })).text();
    pyodide.FS.writeFile(`${LIB_DIR}/ytdlp_web/${f}`, text);
  }));
  pyodide.FS.mkdirTree(DOWNLOADS);
  status('importing yt-dlp…');
  await pyodide.runPythonAsync(`
import sys
sys.path.insert(0, ${JSON.stringify(LIB_DIR)})
import ytdlp_web
ytdlp_web.install()
import yt_dlp.version
`);
  const run = pyodide.pyimport('ytdlp_web').run;
  runFn = (cfg.mode === 'jspi' && run.callPromising) ? (cmd, ck) => run.callPromising(cmd, ck) : async (cmd, ck) => run(cmd, ck);
  const version = pyodide.runPython('yt_dlp.version.__version__');
  const pyver = pyodide.runPython('import sys; sys.version.split()[0]');
  post({ type: 'ready', ytdlp: version, python: pyver, pyodide: pyodide.version, source, ms: Math.round(performance.now() - t0) });
}

async function fetchBytes(url, sha256) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (sha256) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    if (hex !== sha256) throw new Error(`${url}: sha256 mismatch (got ${hex}, PyPI says ${sha256})`);
  }
  return bytes;
}

/* ---- optional: newer yt-dlp straight from PyPI (its JSON API and files allow CORS) ---- */
const PYPI = 'https://pypi.org/pypi/';
function versionKey(v) {
  return v.split(/[.]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p.startsWith('dev') ? -1 : 0));
}
function newer(a, b) {
  const x = versionKey(a), y = versionKey(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}
async function pypiWheel(project, version) {
  const res = await fetch(`${PYPI}${project}/${version ? version + '/' : ''}json`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`PyPI ${project}: HTTP ${res.status}`);
  const meta = await res.json();
  return { meta, files: version ? meta.urls : null };
}
async function resolveYtdlpFromPyPI(channel) {
  const { meta } = await pypiWheel('yt-dlp');
  let version = meta.info.version;
  if (channel === 'nightly') {
    for (const v of Object.keys(meta.releases)) {
      if (meta.releases[v].some((f) => f.packagetype === 'bdist_wheel' && !f.yanked) && newer(v, version)) version = v;
    }
  }
  const whl = meta.releases[version].find((f) => f.packagetype === 'bdist_wheel');
  if (!whl) throw new Error(`no wheel for yt-dlp ${version}`);
  return { version, url: whl.url, sha256: whl.digests.sha256 };
}
async function resolveEjsFromPyPI(version) {
  const { files } = await pypiWheel('yt-dlp-ejs', version);
  const whl = files.find((f) => f.packagetype === 'bdist_wheel');
  if (!whl) throw new Error(`no wheel for yt-dlp-ejs ${version}`);
  return { version, url: whl.url, sha256: whl.digests.sha256 };
}

async function loadYtdlp() {
  if (cfg.ytdlpSource === 'pypi' || cfg.ytdlpSource === 'nightly') {
    try {
      status(`fetching yt-dlp (${cfg.ytdlpSource}) from PyPI…`);
      const y = await resolveYtdlpFromPyPI(cfg.ytdlpSource);
      pyodide.unpackArchive(await fetchBytes(y.url, y.sha256), 'zip', { extractDir: LIB_DIR });
      // yt-dlp pins the challenge-solver version it accepts; fetch exactly that one.
      const info = pyodide.FS.readFile(`${LIB_DIR}/yt_dlp/extractor/youtube/jsc/_builtin/vendor/_info.py`, { encoding: 'utf8' });
      const ejsVersion = (info.match(/VERSION\s*=\s*['"]([^'"]+)['"]/) || [])[1];
      if (!ejsVersion) throw new Error('cannot tell which yt-dlp-ejs this yt-dlp needs');
      const e = await resolveEjsFromPyPI(ejsVersion);
      pyodide.unpackArchive(await fetchBytes(e.url, e.sha256), 'zip', { extractDir: LIB_DIR });
      return `PyPI ${cfg.ytdlpSource === 'nightly' ? 'nightly' : 'release'} ${y.version}, verified sha256`;
    } catch (err) {
      post({ type: 'notify', kind: 'out', payload: { stream: 'stderr', text: `[runtime] could not load yt-dlp from PyPI (${err.message}); using the bundled copy\n` } });
      for (const d of ['yt_dlp', 'yt_dlp_ejs']) { try { rmTree(`${LIB_DIR}/${d}`); } catch { /* not there */ } }
    }
  }
  const [ytdlp, ejs] = await Promise.all([fetchBytes(cfg.ytdlpURL), fetchBytes(cfg.ejsURL)]);
  pyodide.unpackArchive(ytdlp, 'zip', { extractDir: LIB_DIR });
  pyodide.unpackArchive(ejs, 'zip', { extractDir: LIB_DIR });
  return 'bundled';
}

function rmTree(path) {
  const FS = pyodide.FS;
  if (!FS.analyzePath(path).exists) return;
  if (FS.isDir(FS.stat(path).mode)) {
    for (const n of FS.readdir(path)) if (n !== '.' && n !== '..') rmTree(`${path}/${n}`);
    FS.rmdir(path);
  } else {
    FS.unlink(path);
  }
}

function listFiles(dir = DOWNLOADS, out = []) {
  for (const name of pyodide.FS.readdir(dir)) {
    if (name === '.' || name === '..') continue;
    const path = `${dir}/${name}`;
    const st = pyodide.FS.stat(path);
    if (pyodide.FS.isDir(st.mode)) listFiles(path, out);
    else out.push({ path, size: st.size, mtime: st.mtime instanceof Date ? st.mtime.getTime() : st.mtime });
  }
  return out;
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    switch (m.type) {
      case 'init':
        await boot(m.config);
        break;
      case 'host-reply': {
        const resolve = replies.get(m.id);
        if (resolve) { replies.delete(m.id); resolve({ meta: m.meta, data: m.data }); }
        break;
      }
      case 'run': {
        let cookiePath = null;
        if (m.cookies) {
          cookiePath = '/tmp/ytdlp-web-cookies.txt';
          pyodide.FS.mkdirTree('/tmp');
          pyodide.FS.writeFile(cookiePath, m.cookies);
        }
        const code = await runFn(m.command, cookiePath);
        if (cookiePath) { try { pyodide.FS.unlink(cookiePath); } catch { /* already gone */ } }
        post({ type: 'done', id: m.id, code, files: listFiles() });
        break;
      }
      case 'list':
        post({ type: 'files', files: listFiles() });
        break;
      case 'read-file': {
        // Stream in slices so a large file is never copied whole into the JS heap.
        const SLICE = 16 * 1024 * 1024;
        const stream = pyodide.FS.open(m.path, 'r');
        try {
          const size = pyodide.FS.stat(m.path).size;
          for (let pos = 0; pos < size; pos += SLICE) {
            const buf = new Uint8Array(Math.min(SLICE, size - pos));
            pyodide.FS.read(stream, buf, 0, buf.length, pos);
            post({ type: 'file-chunk', id: m.id, data: buf }, [buf.buffer]);
          }
          post({ type: 'file-end', id: m.id, size });
        } finally {
          pyodide.FS.close(stream);
        }
        break;
      }
      case 'write-file': {
        const dir = m.path.slice(0, m.path.lastIndexOf('/')) || '/';
        pyodide.FS.mkdirTree(dir);
        pyodide.FS.writeFile(m.path, new Uint8Array(m.data));
        post({ type: 'written', id: m.id, path: m.path, size: m.data.byteLength });
        break;
      }
      case 'delete-file':
        pyodide.FS.unlink(m.path);
        post({ type: 'files', files: listFiles() });
        break;
    }
  } catch (e) {
    post({ type: 'fatal', where: m.type, id: m.id, message: String(e && e.stack || e) });
  }
};

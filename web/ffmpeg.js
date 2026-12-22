/* ffmpeg.wasm runner used by yt-dlp's post-processors (see py/ytdlp_web/ffmpeg.py).
 *
 * Loaded lazily: the 32 MB core is only fetched the first time yt-dlp actually
 * needs ffmpeg. The answer to yt-dlp's capability probe (`ffmpeg -bsfs`) is
 * cached in localStorage so later visits don't load the core just to answer it.
 */
const BIG_JOB = 96 * 1024 * 1024; // release the wasm heap after jobs this large

export class FFmpegHost {
  constructor(baseURL, log) {
    this.base = baseURL;
    this.log = log || (() => {});
    this.ff = null;
    this.loading = null;
    this.queue = Promise.resolve();
    this.logs = null;
    this.present = null;
  }

  async isPresent() {
    if (this.present === null) {
      try {
        const r = await fetch(this.base + 'ffmpeg-core.wasm', { method: 'HEAD', cache: 'no-store' });
        this.present = r.ok;
      } catch { this.present = false; }
    }
    return this.present;
  }

  load() {
    if (this.ff) return Promise.resolve(this.ff);
    if (!this.loading) {
      this.loading = (async () => {
        const t0 = performance.now();
        const { FFmpeg } = await import(this.base + 'ffmpeg/index.js');
        const ff = new FFmpeg();
        ff.on('log', (e) => { if (this.logs) this.logs.push(e); });
        await ff.load({ coreURL: this.base + 'ffmpeg-core.js', wasmURL: this.base + 'ffmpeg-core.wasm' });
        try { await ff.createDir('/work'); } catch { /* exists */ }
        this.ff = ff;
        this.log(`[ffmpeg] ffmpeg.wasm loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
        return ff;
      })().finally(() => { this.loading = null; });
    }
    return this.loading;
  }

  unload() {
    if (this.ff) { try { this.ff.terminate(); } catch { /* ignore */ } }
    this.ff = null;
  }

  /** Serialize all ffmpeg.wasm use: one instance, one job at a time. */
  _exclusive(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async info() {
    if (!(await this.isPresent())) return { available: false, reason: 'ffmpeg.wasm files not found on this site' };
    const key = 'ytdlp-web-ffmpeg-info:' + this.base;
    const cached = localStorage.getItem(key);
    if (cached) return JSON.parse(cached);
    const info = await this._exclusive(async () => {
      const ff = await this.load();
      const capture = async (args) => {
        this.logs = [];
        await ff.exec(args);
        const text = this.logs.map((l) => l.message).join('\n') + '\n';
        this.logs = null;
        return text;
      };
      return { available: true, bsfs: await capture(['-bsfs']), version: await capture(['-version']) };
    });
    localStorage.setItem(key, JSON.stringify(info));
    return info;
  }

  /** meta: {prog, args, inputs:[{name,size}], outputs:[{path,name}]}, data: inputs concatenated. */
  exec(meta, data) {
    return this._exclusive(async () => {
      const ff = await this.load();
      let ok = false;
      let total = 0;
      try {
        const result = await this._run(ff, meta, data, (n) => { total += n; });
        ok = true;
        return result;
      } finally {
        for (const f of [...(meta.inputs || []), ...(meta.outputs || []), { name: '/work/ffprobe.out' }]) {
          try { await ff.deleteFile(f.name); } catch { /* not created */ }
        }
        if (!ok || total > BIG_JOB) this.unload(); // give the memory back / don't reuse a broken instance
      }
    });
  }

  async _run(ff, meta, data, count) {
    let off = 0;
    let total = 0;
    for (const inp of meta.inputs || []) {
      // writeFile transfers (detaches) the buffer, so give each file its own copy.
      const bytes = data.slice(off, off + inp.size);
      off += inp.size;
      total += inp.size;
      await ff.writeFile(inp.name, bytes);
    }
    this.logs = [];
    const t0 = performance.now();
    let code;
    let probeOut = null;
    try {
      if (meta.prog === 'ffprobe') {
        // ffmpeg.wasm's ffprobe does not reliably surface stdout (and returns -1
        // when main() returns normally), so have it write its report to a file.
        const outName = '/work/ffprobe.out';
        code = await ff.ffprobe([...meta.args, '-o', outName]);
        try {
          probeOut = new TextDecoder().decode(await ff.readFile(outName));
          await ff.deleteFile(outName);
          if (code === -1) code = 0;
        } catch { /* no report written */ }
      } else {
        code = await ff.exec(meta.args);
      }
    } catch (e) {
      code = 1;
      this.logs.push({ type: 'stderr', message: `ffmpeg.wasm crashed: ${e.message || e}` });
    }
    const logs = this.logs;
    this.logs = null;
    const outputs = [];
    const parts = [];
    for (const out of meta.outputs || []) {
      try {
        const bytes = await ff.readFile(out.name);
        outputs.push({ path: out.path, name: out.name, size: bytes.byteLength });
        parts.push(bytes);
        total += bytes.byteLength;
      } catch {
        outputs.push({ path: out.path, name: out.name, size: null });
      }
    }
    count(total);
    const size = parts.reduce((a, p) => a + p.byteLength, 0);
    const joined = new Uint8Array(size);
    let p = 0;
    for (const part of parts) { joined.set(part, p); p += part.byteLength; }
    const text = (type) => logs.filter((l) => l.type === type).map((l) => l.message).join('\n') + (logs.length ? '\n' : '');
    this.log(`[ffmpeg] ${meta.prog} finished with code ${code} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    const stdout = probeOut !== null ? probeOut : text('stdout');
    return { meta: { code, stdout, stderr: text('stderr'), outputs }, data: joined };
  }
}

#!/usr/bin/env node
/* End-to-end test: real app + real YouTube bridge tab in Chromium.
 *
 *   node tests/e2e.mjs [--channel jspi|sw] [--cmd "yt-dlp -f mp4 -N 10 https://youtu.be/dQw4w9WgXcQ"]
 *
 * Starts server/serve.py, opens the app, opens https://www.youtube.com/robots.txt
 * from the app (as the "Open YouTube bridge tab" button does), runs the bridge
 * code in that tab (what clicking the bookmarklet does), runs the command and
 * saves the resulting download(s) to tests/output/.
 *
 * Uses HTTPS_PROXY for Chromium if set (CI/sandbox egress proxies).
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const playwright = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'output');
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const CHANNEL = opt('channel', 'auto');
const YTDLP_SOURCE = opt('ytdlp', 'bundled'); // bundled | pypi | nightly
const CMDS = args.flatMap((a, i) => (a === '--cmd' ? [args[i + 1]] : []));
if (!CMDS.length) CMDS.push('yt-dlp -f mp4 -N 10 https://youtu.be/dQw4w9WgXcQ');
const PORT = Number(opt('port', 8790));
const TIMEOUT = Number(opt('timeout', 300)) * 1000;
const NO_BRIDGE = args.includes('--no-bridge');
const BROWSER = opt('browser', 'chromium'); // chromium | firefox | webkit (must be installed for Playwright)
const EMBEDDED = args.includes('--embedded'); // emulate an installed userscript
const APP = `http://localhost:${PORT}/`;

fs.mkdirSync(OUT, { recursive: true });

const SERVER_ARGS = args.includes('--static-only') ? ['--no-proxy'] : [];
const server = spawn('python3', [path.join(ROOT, 'server/serve.py'), '--port', String(PORT), '--quiet', ...SERVER_ARGS], {
  stdio: ['ignore', 'inherit', 'inherit'],
  // Some sandboxes (like the one this was developed in) re-sign TLS with a local CA.
  env: { ...process.env, ...(!process.env.SSL_CERT_FILE && fs.existsSync('/root/.ccr/ca-bundle.crt') ? { SSL_CERT_FILE: '/root/.ccr/ca-bundle.crt' } : {}) },
});
const stop = () => { try { server.kill(); } catch { /* ignore */ } };
process.on('exit', stop);

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(APP); if (r.ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}

(async () => {
  await waitForServer();
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = await playwright[BROWSER].launch(proxy ? { proxy: { server: proxy, bypass: 'localhost,127.0.0.1' } } : {});
  console.log(`browser: ${BROWSER} ${browser.version()}`);
  const ctx = await browser.newContext({ ignoreHTTPSErrors: !!proxy, acceptDownloads: true });
  await ctx.addInitScript(([ch, embedded, src]) => {
    if (location.hostname === 'localhost') {
      const s = JSON.parse(localStorage.getItem('ytdlp-web-settings') || '{}');
      s.channel = ch; s.autoSave = true; s.embedBridge = embedded; s.ytdlpSource = src;
      localStorage.setItem('ytdlp-web-settings', JSON.stringify(s));
    }
  }, [CHANNEL, EMBEDDED, YTDLP_SOURCE]);
  if (EMBEDDED) {
    // What a userscript manager does: run the bridge inside youtube.com/robots.txt#ytdlp-bridge frames.
    const code = fs.readFileSync(path.join(ROOT, 'web/bridge.js'), 'utf8')
      .replaceAll('__APP_ORIGIN__', new URL(APP).origin).replaceAll('__APP_URL__', APP);
    await ctx.addInitScript({ content: `if (location.href.startsWith('https://www.youtube.com/robots.txt') && location.hash === '#ytdlp-bridge') {\n${code}\n}` });
  }
  const page = await ctx.newPage();
  const log = [];
  page.on('console', (m) => { if (m.type() === 'error') console.error('[page console]', m.text()); });
  page.on('pageerror', (e) => console.error('[page error]', e));
  const t0 = Date.now();
  await page.goto(APP);
  // A first visit may need the service worker to claim the page; the app tells us.
  await page.waitForFunction(() => !document.querySelector('#run').disabled
    || /failed|crashed|unavailable/.test(document.querySelector('#st-runtime span').textContent + document.querySelector('#st-channel span').textContent), null, { timeout: 120000 });
  const runtime = await page.textContent('#st-runtime span');
  const channel = await page.textContent('#st-channel span');
  console.log(`runtime: ${runtime} | channel: ${channel} | boot ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (await page.locator('#run').isDisabled()) throw new Error('runtime failed: ' + await page.textContent('#out'));

  if (EMBEDDED) {
    await page.waitForSelector('#st-bridge.ok', { timeout: 20000 });
    console.log('bridge:', await page.textContent('#st-bridge span'));
  } else if (!NO_BRIDGE) {
    const [popup] = await Promise.all([ctx.waitForEvent('page'), page.click('#open-bridge')]);
    await popup.waitForLoadState('domcontentloaded');
    console.log('bridge tab:', popup.url());
    // Run exactly what the user would drag to the bookmarks bar.
    const href = await page.getAttribute('#bookmarklet', 'href');
    if (!href || !href.startsWith('javascript:')) throw new Error('bookmarklet link not generated');
    const src = decodeURIComponent(href.slice('javascript:'.length));
    console.log(`bookmarklet: ${href.length} chars`);
    await popup.evaluate(src); // == clicking the bookmarklet
    await page.waitForSelector('#st-bridge.ok', { timeout: 15000 });
    console.log('bridge:', await page.textContent('#st-bridge span'));
  }

  const EVAL = opt('eval', null); // JS expression evaluated in the app page after the bridge connects
  if (EVAL) {
    console.log('eval:', JSON.stringify(await page.evaluate(EVAL)));
    if (!args.includes('--cmd')) { await browser.close(); stop(); process.exit(0); }
  }

  const downloads = [];
  page.on('download', async (d) => {
    const file = path.join(OUT, d.suggestedFilename());
    await d.saveAs(file);
    downloads.push(file);
    console.log('saved:', file, fs.statSync(file).size, 'bytes');
  });

  let result = { code: 0 };
  for (const CMD of CMDS) {
    const t1 = Date.now();
    result = await Promise.race([
      page.evaluate((cmd) => window.ytdlpWeb.run(cmd), CMD),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), TIMEOUT)),
    ]).catch((e) => ({ code: 'timeout', error: e.message }));
    console.log(`$ ${CMD}\n  -> exit code: ${result.code} in ${((Date.now() - t1) / 1000).toFixed(1)} s; files in tab: ${JSON.stringify((result.files || []).map((f) => [f.path, f.size]))}`);
    if (result.code !== 0) break;
  }
  await page.waitForTimeout(1500); // let auto-save downloads land
  const out = await page.evaluate(() => document.querySelector('#out').innerText);
  fs.writeFileSync(path.join(OUT, 'terminal.txt'), out);
  console.log('---- terminal (tail) ----');
  console.log(out.split('\n').slice(-40).join('\n'));
  console.log('-------------------------');
  console.log(`downloads saved: ${downloads.length}`);
  await browser.close();
  stop();
  process.exit(result.code === 0 ? 0 : 1);
})().catch((e) => { console.error(e); stop(); process.exit(2); });

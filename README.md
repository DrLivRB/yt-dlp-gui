# yt-dlp-web

The **real, unmodified yt-dlp** (2026.12.12) running **inside the browser**. Python
runs as WebAssembly through Pyodide, and a small browser plugin replaces the
parts a web page can't do: sockets, threads and subprocesses.

```
yt-dlp -f mp4 -N 10 https://youtu.be/dQw4w9WgXcQ
```

Typed into the page, this produces **the same file, byte for byte**, as desktop
yt-dlp. Tested: sha256 `104ef873…0ee1e`, 11,829,048 bytes, fetched as 10 parallel
ranges, in Chromium and Firefox.
- The video bytes travel from YouTube straight to your browser.
- For YouTube the server only has to **host the static files**; this was
  verified with the proxy switched off.
- A small capped proxy, which refuses media, is optional. It helps other sites
  whose pages lack CORS: they are fetched by the server, but their media never is.

> What doesn't work, and why: **[docs/SHORTCOMINGS.md](docs/SHORTCOMINGS.md)**.
> How it works, with the measurements behind each decision: **[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**.

## Quick start

```sh
scripts/vendor.sh              # fetch Pyodide, build yt-dlp from its latest tag, yt-dlp-ejs, ffmpeg.wasm  (~47 MB)
python3 server/serve.py        # http://127.0.0.1:8000/
```

Then, in the page:

1. **YouTube only:** set up the bridge once. Either
   - drag the **yt-dlp bridge** bookmarklet to your bookmarks bar, click
     **Open YouTube bridge tab**, and click the bookmark in that tab; or
   - install the **userscript** (Tampermonkey, Violentmonkey, …), enable
     *Auto-connect* in Settings, and reload. It then connects by itself in a
     hidden frame.
2. Type a yt-dlp command and press **Run**. Finished files are saved to your
   computer automatically, or with the **Save** buttons.

When YouTube changes break the bundled yt-dlp, users can pick **Settings → yt-dlp version → latest release / nightly from PyPI**. It loads at start-up, sha256-verified, with the matching yt-dlp-ejs, and needs no redeploy.

`scripts/vendor.sh` clones the latest yt-dlp release tag by default:
- `YTDLP_REF=2026.12.12` pins a version.
- `YTDLP_SRC=~/src/yt-dlp` uses your own, possibly patched, clone.

Everything under `web/` is static. You can host it anywhere, for example:

```sh
python3 server/serve.py --host 0.0.0.0 --port 8080 --trust-forwarded   # behind your HTTPS reverse proxy
python3 server/serve.py --no-proxy                                     # static only
```

### GitHub Pages, and working without the server

```sh
python3 scripts/build_site.py       # web/ -> dist/, a static site that keeps itself in the browser
```

A built site stores all of its files (about 47 MB, ffmpeg.wasm included) in the
visitor's browser on the first visit. The **offline copy** pill shows when that
is done. After that, YouTube downloads need nothing from your server. Each later
visit makes one small request, `sw.js`, to check for an update, and works without
it if the server is down. Updates download only the changed files and take effect
on the next visit.

`.github/workflows/pages.yml` builds and publishes this on every push to `main`:

1. In the repository, set **Settings -> Pages -> Source** to **GitHub Actions**.
2. Push to `main`, or use **Actions -> Deploy to GitHub Pages -> Run workflow**.
   Run it again whenever you want the newest yt-dlp release.

Use a custom domain, or an account with no other Pages sites: all of
`<user>.github.io` is one origin, and the bridge accepts requests from any page
on the app's origin. Read [SHORTCOMINGS section 9](docs/SHORTCOMINGS.md#9-security-model)
before making a site public.

Hosting requirements:
- The service worker (offline copy, and the sync fallback) needs HTTPS, or `localhost`.
- No COOP/COEP headers are needed. Don't add `Cross-Origin-Opener-Policy`: it
  would cut the bridge tab's link to the app.

## How it works (short version)

```
 ┌──────────── your browser ─────────────────────────────────────────────┐
 │                                                                       │
 │  app tab (your site)                    youtube.com/robots.txt tab    │
 │  ┌──────────────────────┐  postMessage  ┌──────────────────────────┐  │
 │  │ page: UI, transports,│◄────────────►│ bridge (bookmarklet or   │  │
 │  │ -N range engine,     │  (bytes are   │ userscript): fetch() as  │──┼──► youtube.com, googlevideo.com
 │  │ ffmpeg.wasm          │  transferred) │ https://www.youtube.com  │  │     (your IP, CORS allowed)
 │  └─────────▲────────────┘               └──────────────────────────┘  │
 │            │ sync calls (JSPI, or service-worker sync XHR)            │
 │  ┌─────────┴────────────┐                                             │
 │  │ Web Worker: Pyodide  │  unmodified yt-dlp + web/py/ytdlp_web       │
 │  │ (CPython 3.14 wasm)  │  (request handler, JS-challenge runtime,    │
 │  └──────────────────────┘   downloader, ffmpeg shim)                  │
 └───────────────────────────────────────────────────────────────────────┘
          │ small pages/APIs only (≤ 8 MiB, never media, never Range)
          ▼
   your server: static files + /proxy
```

- **Why a bridge.** googlevideo only grants CORS to `https://www.youtube.com`.
  YouTube's API rejects other origins. Stream URLs are locked to the IP that
  requested them. Only code on the youtube.com origin, in your own browser, can
  do both steps. See [HOW-IT-WORKS](docs/HOW-IT-WORKS.md#1-what-youtube-allows).
- **Request handler.** yt-dlp's request handlers are replaced by one that asks
  the page to make each request: through the bridge, the proxy, or a direct
  `fetch`. Response bodies are streamed back on demand.
- **JS challenges.** yt-dlp-ejs, the same solver desktop yt-dlp feeds to deno or
  node, runs in a throwaway worker using the browser's own JS engine.
- **`-N`.** Pyodide has no threads, so the page does the parallel work.
  - Single files become `-N` concurrent byte ranges.
  - HLS/DASH fragments are prefetched `-N` at a time.
  - Python still writes the `.part` file and prints yt-dlp's own progress.
- **ffmpeg.** yt-dlp's ffmpeg/ffprobe subprocess calls run in ffmpeg.wasm, so
  merging (`bv+ba`), fixups and `-x --audio-format mp3` work.

## What was verified

All runs used headless Chromium 158 against live YouTube, through
`tests/e2e.mjs`.

| Command | Result |
|---|---|
| `-f mp4 -N 10 https://youtu.be/dQw4w9WgXcQ` | byte-identical to desktop yt-dlp. Chromium 158: JSPI and service-worker channels, bookmarklet tab and userscript iframe, with and without the proxy. Firefox 155: both channels. |
| `-f 233 -N 10 …` (HLS, 38 fragments) | byte-identical to desktop |
| `-f 'bv*[height<=360][ext=mp4]+ba[ext=m4a]'` | merged by ffmpeg.wasm (AV1 + AAC) |
| `-x --audio-format mp3` | Opus → MP3 via ffmpeg.wasm |
| `-f worst -N 10 https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8` | non-YouTube HLS without the bridge: 64 fragments 10 at a time + MPEG-TS fixup |

## Tests

The end-to-end test needs Node and Playwright (`npm install && npx playwright install chromium firefox`).

```sh
python3 -m unittest discover -s tests             # plugin unit tests (fake JS host, vendored yt-dlp)
node tests/offline.mjs                            # built site (dist/): offline copy, server down, updates
node tests/e2e.mjs                                # full browser run of the target command
node tests/e2e.mjs --channel sw --embedded --cmd "yt-dlp -F https://youtu.be/dQw4w9WgXcQ"
node tests/e2e.mjs --static-only                  # server with --no-proxy
PLAYWRIGHT_BROWSERS_PATH=… node tests/e2e.mjs --browser firefox
```

`tests/e2e.mjs` starts the server and opens the app in Chromium. It then
either opens the bridge tab and runs the generated bookmarklet in it, or with
`--embedded` emulates the userscript. Finally it runs the command and saves the
download to `tests/output/`.

## Layout

```
web/index.html, style.css     UI
web/app.js                    page logic: worker, sync channel, bridge setup, files
web/net.js                    transports: bridge client, proxy, direct fetch
web/host.js                   operations Python calls: http, -N range engine, prefetch, JS sandbox, sleep
web/ffmpeg.js                 ffmpeg.wasm runner for yt-dlp's post-processors
web/worker.js                 Pyodide worker (loads yt-dlp, JSPI / sync-XHR host calls)
web/sw.js                     service worker: sync-XHR fallback channel, offline copy in built sites
web/bridge.js                 the YouTube bridge (template for bookmarklet + userscript)
web/py/ytdlp_web/             browser plugin for yt-dlp (no yt-dlp source is modified)
server/serve.py               static host + capped proxy (stdlib only)
scripts/vendor.sh             fetches/builds everything in web/vendor/
scripts/build_site.py         web/ -> dist/: static site with the offline copy enabled
.github/workflows/pages.yml   builds dist/ and publishes it to GitHub Pages
tests/                        unit tests and the Chromium end-to-end test
```

## Licenses

yt-dlp is under the Unlicense, Pyodide under MPL-2.0, and ffmpeg.wasm under MIT.
FFmpeg itself is LGPL/GPL depending on the build; the `@ffmpeg/core` build used
here includes GPL components (x264/x265). Check before redistributing.

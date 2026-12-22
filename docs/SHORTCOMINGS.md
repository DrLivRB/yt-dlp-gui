# Shortcomings and limits

What doesn't work, what works differently from desktop yt-dlp, and why.
"Verified" means it was run in this repository's end-to-end tests (headless
Chromium 158, December 2026). Everything else is reasoning or documentation and
is marked as such.

## 1. YouTube needs the bridge

**What you have to do:** run the bridge, either as a bookmarklet in a
`https://www.youtube.com/robots.txt` tab you keep open, or as a userscript that
connects by itself. Without it, YouTube *metadata* still works through the
server proxy (`-F`, `-j`, `--print`), but **downloads fail.**

**Why it can't be avoided.** All three were measured from this sandbox:

| Constraint | Effect |
|---|---|
| `googlevideo.com` (YouTube's media servers) return `Access-Control-Allow-Origin` **only for `https://www.youtube.com`**. Every other origin gets `Vary: Origin` and no grant. | No page on our domain can read media bytes with `fetch`/XHR. |
| The innertube API (`/youtubei/v1/player` on every YouTube host and on `youtubei.googleapis.com`) answers foreign origins with **403**, even for CORS "simple" requests. | Our page can't even ask for stream URLs itself. |
| Stream URLs carry `ip=<requester>` inside the signed `sparams`. | If the server asks for the URLs, they only work from the *server's* IP. That would make the server carry the video, which is exactly what we must not do. |

So the request for stream URLs and the media download must both come from the
user's browser **and** from the `https://www.youtube.com` origin. Code running in
a youtube.com tab is the only way a plain web page can get that. The bridge is
about 250 lines; it relays `fetch()` calls for an allowlist of YouTube/Google hosts
and nothing else.

**Fragility (reasoned, not verified):**
- The bookmarklet tab relies on `robots.txt` having no enforcing
  Cross-Origin-Opener-Policy. Today it is `report-only`, which is why Chromium
  logs "COOP policy would block the window.postMessage call". If YouTube enforces
  it, the tab loses its link to the app. The **userscript in a hidden iframe**
  keeps working, because parent/iframe messaging isn't subject to COOP.
- The iframe mode relies on `robots.txt` being framable (no `X-Frame-Options` and
  no `frame-ancestors` today). If that changes, the tab mode still works.
- If YouTube added a `connect-src` CSP to `robots.txt`, both modes would break.
  Any other youtube.com page without such a CSP would still work as a host.
- Mobile browsers make bookmarklets awkward: you type the bookmark's name into
  the address bar instead of clicking it. A userscript needs a userscript-capable
  browser or extension.

## 2. Requests look like a browser, not like yt-dlp

A web page **cannot set** `User-Agent`, `Cookie`, `Origin`, `Referer`,
`Accept-Encoding`, `Sec-Fetch-*`, `Connection` or `Host`. The browser silently
replaces or drops them (verified with Chromium `fetch`). It also never shows a
page the response's `Set-Cookie` header.

Consequences:
- `--user-agent`, `--referer` and `--add-header` for those names are ignored on
  bridge and direct routes. The server-proxy route honours them.
- yt-dlp's cookie jar learns nothing from bridge or direct responses. It does
  learn from proxied responses.
- **YouTube's TV client config (`/tv`) is User-Agent dependent.** With a desktop
  browser UA it returns a 5.7 KB landing page without the TV player. With a TV UA
  it returns the 222 KB app page (verified). Two workarounds are in place:
  - With the proxy available, that one small HTML page goes through it with
    yt-dlp's TV User-Agent.
  - Otherwise the plugin reads the current player ID from `/iframe_api`, which is
    UA-independent, and uses its TV variant. **Verified with `--no-proxy`
    (static hosting only): the target command still gives the byte-identical
    file.**
  - The bridge never forwards yt-dlp's User-Agent, in any browser: a custom
    User-Agent would make googlevideo's CORS preflight fail.
- `--proxy` is rejected: a browser can't use an arbitrary proxy.

## 3. Other sites

- **Pages and APIs** go through the server proxy by default. Sites then see the
  *server's* IP for those requests. You can switch to direct fetches in Settings;
  that only works for sites that send CORS headers.
- **Media** is fetched by the browser itself, so the site must send
  `Access-Control-Allow-Origin`.
  - Many video CDNs do, because web players need it. The Mux HLS test stream
    was verified end to end.
  - Others don't, and then yt-dlp reports "browser could not read … directly
    (no CORS permission …)".
- **The proxy refuses media:**
  - by content type;
  - by sniffing the first bytes (MPEG-TS, MP4/fMP4 boxes, Matroska/WebM, Ogg,
    FLAC, MP3/ADTS, RIFF), whatever the label;
  - for known media hosts;
  - for any `Range` request;
  - above 8 MiB, measured after decompression.
- Ranged requests, prefetched fragments, and hosts the proxy has already refused
  as media go to the site directly first. So after the first refusal, a CDN's
  fragments no longer touch the proxy.
- Requests routed through the proxy carry yt-dlp's cookies for that site, as
  they must; for example the cookies from an uploaded `cookies.txt`.
  **YouTube/Google credentials are the exception**: the page strips them, and the
  server drops them too.
- Sites that bind media URLs to the IP that fetched the page will fail when the
  page came through the proxy. This is the same IP problem as YouTube's, without
  a bridge to fix it.
- Sites that need a specific User-Agent or cookies on the *media* request can't
  be satisfied (see §2).

## 4. Runtime differences from desktop yt-dlp

| Area | Desktop | Here |
|---|---|---|
| Threads | Thread pools for `-N` on HLS/DASH | Pyodide has no threads. HLS/DASH stay sequential in Python, but the page **prefetches the next `-N` fragments concurrently**, so the parallelism is real (verified: 38 and 64 fragments, 10 at a time). |
| `-N` on single-file https formats | Ignored; 10 MiB chunks one after another | Used: the file is split into `-N` concurrent ranges (verified: format 18 as 10 ranges). The output is **byte-identical** to desktop. The page caps `-N` at 32 and prints the effective value. |
| Subprocesses | ffmpeg, aria2c, `--exec`, JS runtimes | Only ffmpeg/ffprobe are emulated (ffmpeg.wasm). `--exec`, external downloaders, `--cookies-from-browser` and keyrings don't work. |
| Updating (`-U`) | Replaces the binary | `-U` doesn't work. Instead, Settings → *yt-dlp version* loads the **latest release or nightly from PyPI** at start-up, with the matching yt-dlp-ejs; each wheel is checked against PyPI's sha256 (verified with nightly 2026.12.14.235905: byte-identical target output). Alternatively, re-run `scripts/vendor.sh`. The plugin patches a few yt-dlp internals, so a future yt-dlp could need a plugin update; if one fails to load, switch back to *bundled*. |
| JS challenges | deno/node/bun/quickjs | The browser's own engine runs the same yt-dlp-ejs solver in a throwaway sandbox worker with network APIs stubbed out. Script hashes are still verified. |
| Files | Your disk | In memory: Pyodide's MEMFS keeps each file as a JS typed array in the worker, regrown with a copy as it grows. Saving builds a Blob from 16 MiB slices. Practical ceiling is roughly 1–2 GB of downloads per tab, depending on the browser's per-tab memory limit. Reloading the tab discards them. Save them with the Save button or auto-save. |
| Cache | `~/.cache/yt-dlp` persists | In memory only. The player JS is fetched again each session (a few hundred ms). |
| Config files | `yt-dlp.conf` etc. | None. Put options on the command line, or upload a file and use `--config-locations /uploads/x.conf`. |
| Live streams | ffmpeg or websocket downloaders | **Not supported.** They need FFmpegFD or threads. |
| `--download-sections`, RTMP, `m3u8` via ffmpeg | FFmpegFD | **Not supported.** ffmpeg.wasm has no network access. |
| `time.sleep` | Real sleep | The page waits instead of the CPU busy-looping. Site-mandated waits still happen. |

## 5. ffmpeg.wasm

- The build is `@ffmpeg/core` 0.12.10: **FFmpeg 5.1.4**, single-threaded, no SIMD
  assembly. yt-dlp detects it as `ffmpeg 5.1.4 (setts)` (verified).
- **Verified:**
  - `bv+ba` merge with `-c copy`,
  - the ffprobe checks and the HLS MPEG-TS → MP4 fixup,
  - `-x --audio-format mp3`: a 3.5-minute Opus track re-encoded to MP3 in 3.1 s.
- **Encoders present** (from the build's own `-encoders`): aac, libmp3lame,
  libopus, libvorbis, flac, alac, pcm, libx264, libx265, libvpx (VP8/VP9),
  libtheora, mjpeg, png, libwebp.
- **No AV1 encoder.** AV1 *streams* can still be copied and merged.
- Every input and output is copied between Pyodide's file system, the page and
  ffmpeg.wasm's memory. A merge transiently needs about **5–6× the input size** in
  RAM. Large 4K merges can fail on low-memory machines. The ffmpeg.wasm instance
  is discarded after jobs over 96 MB and after any failed job.
- Re-encoding (`--recode-video`, `-x` to another codec) is many times slower
  than native.

## 6. Browser support

- **Verified:** the target command is byte-identical in
  - **Chromium 158**: JSPI and service-worker channels, bookmarklet tab and
    userscript iframe;
  - **Firefox 155**: both channels, bookmarklet tab.
- **Not tested:** Safari/WebKit (it couldn't launch in the test sandbox) and
  mobile browsers.
  - Safari is believed to lack JSPI, so it would use the service-worker channel.
  - That channel needs a **secure context** (HTTPS or `localhost`) and a browser
    that routes a dedicated worker's synchronous XHR through the service worker.
- WebAssembly and module workers are required, so very old browsers won't work.

## 7. YouTube specifics

- There is **no PO-token provider.** yt-dlp's default clients here (`tv_samsung`,
  `visionos`) don't need one for this video. Clients or videos that require
  GVS/player PO tokens will be missing formats, exactly like desktop yt-dlp
  without a PO-token plugin.
  - A BotGuard provider could run in the bridge: `jnn-pa.googleapis.com` grants
    CORS to the youtube.com origin (verified). It isn't implemented.
- The **"use my YouTube login"** path (cookies via the bridge) is implemented,
  but a real logged-in download is **untested** (no test account).
  - It sends this browser's youtube.com cookies with bridge requests.
  - It hands yt-dlp the non-HttpOnly cookies, such as `SAPISID`, plus a
    placeholder `LOGIN_INFO` so yt-dlp treats the session as logged in. Verified:
    yt-dlp reports `is_authenticated` and builds `SAPISIDHASH`.
  - Only enable it if you understand that it uses your account's cookies.
- **SABR-only formats are skipped**, the same as desktop yt-dlp 2026.12.12. If
  YouTube moves the clients used here to SABR-only, downloads would need a SABR
  client like the one YMusic ships. See HOW-IT-WORKS §8.
- If YouTube rate-limits your IP, `/watch` redirects to the "confirm you're not a
  bot" page. The bridge reports this explicitly. yt-dlp continues with other
  clients, the same as desktop. This sandbox's datacenter IP hits it every time.
- `-N 10` means ten simultaneous range requests from your IP. That's fine for one
  video; aggressive use can get throttled. That would happen with desktop yt-dlp
  too.

## 8. The server

- `server/serve.py` is a small, standard-library-only reference server: no TLS
  and no auth. Put it behind a real web server or reverse proxy for public use.
- The SSRF guard resolves the hostname before fetching. A DNS-rebinding race
  between that check and urllib's own resolution is possible.
- Defaults are 240 requests/min and 256 MiB/hour per client IP. Set
  `--trust-forwarded` behind a reverse proxy, or every client shares one bucket.
- You can host **static only** (`--no-proxy`, or any static host). YouTube via
  the bridge still works fully (verified, byte-identical). Other sites then need
  CORS on their pages too.
- **Offline copy** (sites built with `scripts/build_site.py`). Verified in Chromium
  and Firefox with `tests/offline.mjs`: after the first visit only `sw.js` is
  requested, and the app, yt-dlp and ffmpeg.wasm start with the server down.
  - That one `sw.js` request per visit is the browser's own update check and
    can't be turned off.
  - The browser may delete the copy: when the user clears site data, when disk
    space is short, or (Safari, not tested) after a period without visits. The
    next visit then downloads it again.
  - A visit that finds an update still runs the old version; the next one runs
    the new version, unless another tab of the app is open.
  - After an update, Firefox may show the old `style.css` until the host's
    `max-age` from the first visit runs out (10 minutes on GitHub Pages).

## 9. Security model

> **Review status.** Two independent reviews (Python plugin and JS runtime)
> plus a docs-vs-code review were each adversarially verified. Their fixes
> include several with security impact:
> - YouTube credentials were reaching the proxy;
> - the JS sandbox could be escaped with `import()`;
> - decompression wasn't capped;
> - `X-Forwarded-For` was spoofable;
> - octet-stream media got through the proxy.
>
> A dedicated security audit was attempted but could not be completed by the
> tooling used, so **get an independent security review before hosting this
> publicly.**


- The bridge runs in the youtube.com origin, so it *could* read anything that
  origin can. It only:
  - accepts messages from the exact app origin baked into it,
  - only fetches https URLs on an allowlist of YouTube/Google hosts,
  - only sends YouTube cookies when you tick "use my login" **in the bridge
    tab itself**,
  - shows a live request counter.
- The bookmarklet embeds its full code, so it doesn't load scripts from the
  server at run time. Updating the app therefore means re-dragging the
  bookmarklet.
- YouTube's player JS (through the yt-dlp-ejs solver) runs in a throwaway
  worker inside a **sandboxed, opaque-origin iframe**.
  - Its CSP is `default-src 'none'`, so it can't reach the network at all:
    `fetch`, XHR, WebSocket, `importScripts` and dynamic `import()` are all
    refused.
  - It can't touch this site's storage or service worker.
  - It is killed after 60 s.
  - Verified in Chromium and Firefox with exfiltration attempts against a local
    server.
  - If that iframe can't start, a plain worker with network APIs stubbed out is
    used instead. That fallback is weaker: `import()` would still work there.

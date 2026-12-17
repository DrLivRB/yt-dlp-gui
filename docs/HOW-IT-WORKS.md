# How yt-dlp-web works

This document explains each design decision and the measurement behind it. The
measurements were taken in December 2026 with curl and headless Chromium 158
against live YouTube.

## 1. What YouTube allows

### Cross-origin reads (CORS)

| Endpoint | `Origin: https://example.org` (our page) | `Origin: https://www.youtube.com` |
|---|---|---|
| `www.youtube.com/youtubei/v1/player`, and the same path on `m.`, `music.`, `youtube-nocookie.com`, `youtubei.googleapis.com` | **403**, even for "simple" requests; preflight 403 | preflight 200; ACAO `https://www.youtube.com` |
| `*.googlevideo.com/videoplayback` (media) | 206 *with data*, but **no ACAO** (only `Vary: Origin`), so the browser can't read it | 206 + ACAO; preflight allows `Range` |
| `www.youtube.com/api/timedtext` (subtitles) | n/a | ACAO `https://www.youtube.com` |
| `i.ytimg.com` (thumbnails) | ACAO `*` | ACAO `*` |
| `jnn-pa.googleapis.com` (BotGuard / PO tokens) | ACAO reflected | ACAO reflected |
| `www.youtube.com/oembed`, `www.googleapis.com/youtube/v3` | ACAO reflected | ACAO reflected |

The server can carry neither the API call nor the media. Every stream URL
carries `ip=<requester>` and lists `ip` in its signed `sparams`, so the
signature covers the address. This sandbox could not test a truly different
network, because its egress stays inside one /24. Binding stream URLs to the
requesting IP is also the documented reason Invidious and Piped proxy video.
So the API call must come from the user's IP, which rules out the server, and
the media must be read by the youtube.com origin, which rules out our page.

### The bridge's host page

`https://www.youtube.com/robots.txt` has these headers:

```
content-type: text/plain
cross-origin-opener-policy-report-only: same-origin; report-to="youtube"
```

It has no CSP, no X-Frame-Options and no enforcing COOP. That has three
consequences:
- a bookmarklet runs there unhindered and can `fetch()` as `https://www.youtube.com`;
- a tab opened by the app keeps `window.opener`, so postMessage works both ways;
- the page can be framed, so a userscript can run the same bridge inside a
  hidden iframe.

Regular YouTube pages send `cross-origin-opener-policy: same-origin-allow-popups`
and a strict CSP with Trusted Types, which is why they aren't used.

## 2. Running yt-dlp: Pyodide 314.0.8 (CPython 3.14.2, wasm32)

**Imports.** `ssl`, `sqlite3`, `ctypes` and the other C modules ship in the
stdlib zip and import fine. Measured in Chromium: boot to "ready" takes about
2.5 s (`loadPyodide` ~1.5 s, then `import yt_dlp` and the plugin). The PyPI and
tag builds include `lazy_extractors.py`, which keeps `YoutubeDL()` around 0.2 s.

**What breaks, and what replaces it.** Nothing in yt-dlp's source is edited:

| Breaks in Pyodide | Replacement (in `web/py/ytdlp_web/`) |
|---|---|
| sockets: urllib and requests handlers | `rh.BrowserRH`, registered as the *only* request handler |
| `subprocess`: deno/node for JS challenges | `jsc.BrowserJCP`, plus a `browser` JS runtime registered in `supported_js_runtimes` |
| `subprocess`: ffmpeg/ffprobe | `ffmpeg.FFmpegWasmPopen`, a `Popen` shim for those two programs only |
| threads: `-N` thread pools in FragmentFD | sequential in Python plus a concurrent prefetch in the page (`fd.py`) |
| `time.sleep` busy-waits the CPU | waits in the page |
| `setproctitle` probes `libc.so.6` | no-op |

### Synchronous calls from Python into the page

yt-dlp is synchronous, and browser networking is not. Two channels connect them:

1. **JSPI** (WebAssembly JavaScript Promise Integration), when
   `WebAssembly.Suspending` exists. Python calls
   `pyodide.ffi.run_sync(promise)` and its stack is suspended while the worker's
   event loop keeps running. No special headers are needed.
2. **Service-worker sync XHR** otherwise. The worker issues a *synchronous*
   `XMLHttpRequest` to `/__ytdlp_sync__/…`; `sw.js` forwards the call to the page
   and answers when the page is done. Calls longer than 15 s are answered with a
   "still pending" token and polled, so no single service-worker fetch event lives
   long.

SharedArrayBuffer + `Atomics.wait` was rejected. It needs cross-origin
isolation (COOP `same-origin`), which would sever the bridge tab's
`window.opener`.

Both channels pass the end-to-end test.

## 3. Traps found along the way

### Silent truncation

googlevideo's `Access-Control-Expose-Headers` lists `Content-Length` but not
`Content-Range`. yt-dlp's HttpFD reads Content-Range to decide whether more
10 MiB chunks follow. Without it, a stock port **reports success after the first
chunk**: 10.2 of 11.3 MB, no error.

`BrowserRH` rebuilds `Content-Range` for 206 responses from the requested range,
the received length and the total. The total comes from the URL's `clen`, a
learnt size, or a HEAD request (googlevideo's HEAD returns the full
`Content-Length`).

### UA-dependent TV config

yt-dlp's default `tv_samsung` client first loads `https://www.youtube.com/tv`
to find the TV player JS. That page depends on the User-Agent, which a web page
can't set:

| User-Agent | Response | TV player URL |
|---|---|---|
| desktop browser | 5.7 KB | none |
| TV | 222 KB | yes |

Without the player there is no signature timestamp. The player API then answers
**UNPLAYABLE** and format 18 disappears; yt-dlp picked a 229 MB AV1 stream
instead.

The fix routes only that page through the server proxy, with yt-dlp's TV
User-Agent. It is small HTML and not IP-bound. The player API call and the media
stay on the bridge.

### Redirects to the bot-check page

A rate-limited IP is redirected from `/watch` to `google.com/sorry`. The browser
reports this cross-origin redirect as a bare "Failed to fetch". The bridge
re-checks with `redirect: 'manual'` and reports what happened.

### The JS sandbox

The solver runs in a blob worker inside an `<iframe sandbox="allow-scripts">`
(opaque origin) whose `srcdoc` sets a `default-src 'none'` CSP. The worker
inherits that CSP, so the player code has no network access of any kind,
dynamic `import()` included. An earlier version only stubbed `fetch` and its
siblings inside a same-origin worker; the review found that `import()` still
escaped. The player code references `XMLHttpRequest.prototype` and similar
objects when it loads, which is why the APIs are blocked by policy rather than
deleted.

### ffprobe in ffmpeg.wasm

ffprobe returns `-1` and prints nothing on stdout. The shim runs it with
`-o <file>` and reads the report back from that file.

## 4. `-N` without threads

- **Single-file https formats** (e.g. YouTube format 18): `BrowserHttpFD` learns
  the total size and asks the page to fetch `-N` byte ranges concurrently.
  - Each range is at most the site's chunk size (10 MiB for YouTube) and at
    least 1 MiB, so small files still use all `-N` connections.
  - The page hands bytes back in order. Python writes the `.part` file, reports
    progress through yt-dlp's own hooks, renames it, and resumes from an existing
    `.part`.
  - Failed ranges are retried with backoff.
- **HLS/DASH:** just before yt-dlp's (now sequential) fragment loop, the page is
  given the fragment list and prefetches up to `-N` fragments ahead. yt-dlp's
  requests are then served from that cache, so decryption, byte ranges, retries
  and skips stay yt-dlp's own code.

Desktop yt-dlp ignores `-N` for single-file formats. Using it here changes
timing, not bytes: the output is identical.

## 5. The bridge protocol

The bridge's postMessage `targetOrigin` is the app origin baked into it. The app
only accepts messages whose origin is `https://www.youtube.com`.

```
bridge → app   {type:'hello', login, embedded, ua}
app → bridge   {type:'hello-ack'}
app → bridge   {type:'fetch', id, method, url, headers, body?, timeout}
bridge → app   {type:'head', id, status, url, headers}   then
               {type:'chunk', id, data: ArrayBuffer}*    (transferred, ≤ 4 MiB each)
               {type:'end', id} | {type:'error', id, message}
app → bridge   {type:'abort', id} | {type:'ping'} | {type:'cookies', id}
```

The bridge refuses non-https URLs and hosts outside its allowlist: youtube.com,
youtube-nocookie.com, googlevideo.com, ytimg.com, ggpht.com,
googleusercontent.com, youtubei/jnn-pa.googleapis.com and youtu.be.

By default it sends no cookies (`credentials: 'omit'`), the same as yt-dlp
without `--cookies`. With "use my login" ticked *in the bridge tab*, it does two
things:
- includes this browser's youtube.com cookies on YouTube hosts;
- answers `cookies` requests with `document.cookie`. These are the non-HttpOnly
  cookies such as `SAPISID`; yt-dlp loads them through `--cookies` and signs
  requests with `SAPISIDHASH`.

yt-dlp only considers itself logged in when `LOGIN_INFO` is in its cookie jar
(`_has_auth_cookies`), and `LOGIN_INFO` is HttpOnly. The app therefore adds a
placeholder `LOGIN_INFO` to that cookie file. The placeholder never reaches
YouTube: a page can't set the `Cookie` header, so bridge requests carry the
browser's real cookies instead. The app also strips `Cookie`,
`Authorization` and `X-Goog-*` from the few YouTube requests that go through the
proxy (the `/tv` config page), and the server drops them for Google hosts as
well. Verified: yt-dlp then reports `is_authenticated` and builds the
`SAPISIDHASH` header. A live logged-in download was not tested.

## 6. Data path and memory

Media bytes flow:
1. youtube.com tab (`fetch`),
2. app page (transferred `ArrayBuffer`, no copy),
3. Pyodide worker (copied into Python),
4. the `.part` file in MEMFS. MEMFS keeps file contents as JS typed arrays in
   the worker, regrown with a copy as the file grows.

Saving reads the file out in 16 MiB slices, each wrapped in a `Blob` as it
arrives, so the browser may keep them outside the JS heap. The download is then
triggered from a Blob of those parts.

ffmpeg.wasm jobs copy their inputs into ffmpeg's own heap. A merge therefore
transiently holds about 5–6× its input size; the instance is discarded after big
or failed jobs.

## 7. The proxy

`POST /proxy` takes a JSON envelope `{url, method, headers, body_b64}` and
returns the body with `X-Proxy-Status`, `X-Proxy-Url` and `X-Proxy-Headers`
(including `Set-Cookie`, which yt-dlp's cookie jar then learns). It refuses:
- non-http(s) URLs, odd ports, and private, loopback or link-local addresses,
  re-checked on every redirect;
- any `Range` request;
- audio/video content types (HLS/DASH manifests are allowed);
- bodies whose first bytes are a media container or elementary stream,
  whatever the content type;
- known media hosts, googlevideo among them;
- responses over 8 MiB after decompression; gzip/deflate is decoded as a stream
  and cut off at the cap;
- more than 240 requests/min or 256 MiB/hour per client. Behind a reverse
  proxy, use `--trust-forwarded`; it keys on the last X-Forwarded-For hop.

It drops `Cookie`/`Authorization` for Google/YouTube hosts. Any host that the
proxy refused as media is fetched directly by the page from then on.

## 8. Comparison: YMusic

The YMusic app (open source as
[ymusic-io/YMusicV4](https://github.com/ymusic-io/YMusicV4); commit `ea69b06`
read, December 2026) solves the same problems on the user's own device.

- **Auth:** only the user's real Google cookies.
  - On Android these come from a WebView sign-in, so HttpOnly cookies are
    included.
  - On desktop they are pasted, or handed over from the phone by QR.
  - YMusic computes `SAPISIDHASH`, takes `X-Goog-AuthUser` from ytcfg
    `SESSION_INDEX`, and sends one consistent User-Agent.
  - It has no OAuth. yt-dlp also removed YouTube OAuth, in November 2024.
  - The bridge's "use my login" is the browser equivalent. It is arguably
    simpler, because the browser attaches the HttpOnly cookies itself.
- **Streams:** YMusic runs YouTube's real WEB player headless, in QuickJS with a
  faked browser environment. It mints a BotGuard PO token through
  `jnn-pa.googleapis.com` and downloads with its own **SABR/UMP** client, one
  sequential session with no parallel ranges.
  - IP binding is never an issue for it, because every request leaves from the
    user's device, which is what the bridge achieves here.
- **Lesson for us:** if yt-dlp's `tv_samsung`/`visionos` clients stop yielding
  formats, the fallback is the WEB client. That needs two things:
  1. a PO-token provider backed by the bridge. BotGuard would run natively in the
     youtube.com tab, and `jnn-pa` grants CORS there (verified).
  2. a SABR downloader. yt-dlp 2026.12.12 has none and skips SABR-only formats.

  Neither is implemented here.

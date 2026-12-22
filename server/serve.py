#!/usr/bin/env python3
"""Static host + deliberately limited fetch proxy for yt-dlp-web.

The browser app does all the real work. This server only:

  1. serves the static files in ``web/`` (HTML/JS, Pyodide, the yt-dlp wheel, ...)
  2. offers ``POST /proxy`` so the in-browser yt-dlp can fetch *small* things
     (web pages, JSON APIs, manifests) from sites that do not send CORS
     headers.  It is built so that it can NOT be used as a media relay:

       * every upstream response is capped (default 8 MiB) and aborted beyond that
       * audio/video content types and known media CDNs are refused outright
       * a per-client token bucket limits requests and bytes per hour
       * private / loopback / link-local destinations are refused (SSRF guard)

Only the Python standard library is used, so it runs anywhere with Python 3.9+:

    python3 server/serve.py --port 8000            # then open http://localhost:8000/

Run ``python3 server/serve.py --help`` for the knobs.
"""

from __future__ import annotations

import argparse
import base64
import gzip
import http.client
import http.server
import ipaddress
import json
import mimetypes
import os
import posixpath
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib

MIB = 1024 * 1024

# Hosts whose responses are media payloads.  The proxy refuses them no matter
# what the Content-Type says, so it never ends up carrying a video stream.
MEDIA_HOST_SUFFIXES = (
    'googlevideo.com',
    'video.google.com',
    'akamaized.net',      # very common media CDN; extend with --deny-host
    'vod-adaptive-ak.vimeocdn.com',
    'ttvnw.net',          # twitch video edge
)
MEDIA_CONTENT_PREFIXES = ('video/', 'audio/')
# Playlists/manifests are small text files that happen to use audio/* or
# application/* types; they are allowed (still under the size cap).
MANIFEST_CONTENT_TYPES = {
    'application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl',
    'audio/x-mpegurl', 'application/dash+xml', 'video/vnd.mpeg.dash.mpd',
    'application/f4m+xml', 'audio/x-scpls',
}
MEDIA_CONTENT_TYPES = {
    'application/octet-stream+media',
    'video/mp2t',
    'application/vnd.yt-ump',  # YouTube SABR/UMP stream
}

def looks_like_media(head: bytes) -> bool:
    """Recognise audio/video payloads by their first bytes, whatever Content-Type says."""
    if len(head) >= 377 and head[0] == 0x47 and head[188] == 0x47 and head[376] == 0x47:
        return True  # MPEG-TS packets
    if len(head) >= 8 and head[4:8] in (b'ftyp', b'moof', b'styp', b'sidx', b'mdat', b'moov', b'emsg'):
        return True  # ISO BMFF (mp4/m4a/m4s/cmaf)
    signatures = (
        b'\x1a\x45\xdf\xa3',  # Matroska / WebM
        b'OggS', b'fLaC', b'ID3', b'FLV\x01',
        b'RIFF',              # WAV/AVI
        b'#!AMR', b'.RMF',
    )
    if head.startswith(signatures):
        return True
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xF6) == 0xF0:
        return True  # AAC ADTS
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0 and (head[1] & 0x06) and head[1] not in (0xFE, 0xFF):
        return True  # MPEG audio (mp3) frame sync (but not a UTF-16 byte-order mark)
    return False


HOP_BY_HOP = {
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'content-length',
    'accept-encoding', 'forwarded', 'x-forwarded-for', 'x-forwarded-host',
    'x-forwarded-proto', 'x-real-ip', 'via',
}


class ProxyRefused(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class TokenBucket:
    """Per-client limiter: ``rate`` tokens per ``period`` seconds, burst ``rate``."""

    def __init__(self, rate: float, period: float):
        self.rate = rate
        self.period = period
        self._state: dict[str, tuple[float, float]] = {}
        self._lock = threading.Lock()

    def take(self, key: str, amount: float = 1.0) -> bool:
        now = time.monotonic()
        with self._lock:
            tokens, last = self._state.get(key, (self.rate, now))
            tokens = min(self.rate, tokens + (now - last) * self.rate / self.period)
            if tokens < amount:
                self._state[key] = (tokens, now)
                return False
            self._state[key] = (tokens - amount, now)
            if len(self._state) > 10000:  # crude memory bound
                self._state.clear()
            return True


def _host_matches(host: str, suffixes) -> bool:
    host = host.lower().rstrip('.')
    return any(host == s or host.endswith('.' + s) for s in suffixes)


def _check_destination(url: str, cfg) -> urllib.parse.SplitResult:
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError as e:
        raise ProxyRefused(400, f'bad url: {e}')
    if parts.scheme not in ('http', 'https'):
        raise ProxyRefused(400, f'scheme not allowed: {parts.scheme!r}')
    host = parts.hostname
    if not host:
        raise ProxyRefused(400, 'url has no host')
    if parts.port not in (None, 80, 443) and not cfg.allow_any_port:
        raise ProxyRefused(403, f'port {parts.port} not allowed')
    if _host_matches(host, MEDIA_HOST_SUFFIXES + tuple(cfg.deny_host)):
        raise ProxyRefused(403, f'{host} serves media; this proxy never relays media. '
                                'Fetch it from the browser (e.g. through the YouTube bridge).')
    if cfg.allow_host and not _host_matches(host, cfg.allow_host):
        raise ProxyRefused(403, f'{host} is not in the proxy allowlist')
    if not cfg.allow_private:
        try:
            infos = socket.getaddrinfo(host, parts.port or (443 if parts.scheme == 'https' else 80))
        except socket.gaierror as e:
            # Behind an egress HTTP proxy we may not be able to resolve; let the
            # proxy decide in that case, but literal IPs are still checked.
            infos = []
            if _is_ip_literal(host):
                raise ProxyRefused(502, f'cannot resolve {host}: {e}')
        addrs = {info[4][0] for info in infos}
        if _is_ip_literal(host):
            addrs.add(host.strip('[]'))
        for addr in addrs:
            ip = ipaddress.ip_address(addr.split('%')[0])
            if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast
                    or ip.is_reserved or ip.is_unspecified):
                raise ProxyRefused(403, f'{host} resolves to a non-public address')
    return parts


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip('[]'))
        return True
    except ValueError:
        return False


class _CheckedRedirects(urllib.request.HTTPRedirectHandler):
    max_redirections = 10

    def __init__(self, cfg):
        self.cfg = cfg

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _check_destination(newurl, self.cfg)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class _NoErrors(urllib.request.HTTPErrorProcessor):
    """Return 4xx/5xx responses as ordinary responses (the client wants them)."""

    def http_response(self, request, response):
        return response

    https_response = http_response


class _Decoder:
    """Streaming gzip/deflate decoder that refuses to expand past the cap."""

    def __init__(self, encoding: str, cap: int):
        self.cap = cap
        self.out = 0
        encs = [e.strip() for e in encoding.split(',') if e.strip() and e.strip() != 'identity']
        if len(encs) > 1:
            raise ProxyRefused(502, f'unsupported content-encoding chain {encoding!r}')
        enc = encs[0] if encs else ''
        if enc in ('gzip', 'x-gzip'):
            self.z = zlib.decompressobj(16 + zlib.MAX_WBITS)
        elif enc == 'deflate':
            self.z = zlib.decompressobj(zlib.MAX_WBITS)  # zlib wrapper; raw deflate retried below
            self.raw_fallback = True
        elif enc == '':
            self.z = None
        else:
            raise ProxyRefused(502, f'unsupported content-encoding {enc!r}')
        self.started = False

    def _account(self, data: bytes) -> bytes:
        self.out += len(data)
        if self.out > self.cap:
            raise ProxyRefused(413, f'decompressed body exceeds proxy cap of {self.cap} bytes')
        return data

    def feed(self, chunk: bytes) -> bytes:
        if self.z is None:
            return chunk
        try:
            data = self.z.decompress(chunk, self.cap - self.out + 1)
        except zlib.error:
            if getattr(self, 'raw_fallback', False) and not self.started:
                self.z = zlib.decompressobj(-zlib.MAX_WBITS)
                self.raw_fallback = False
                data = self.z.decompress(chunk, self.cap - self.out + 1)
            else:
                raise ProxyRefused(502, 'corrupt compressed body from upstream')
        self.started = True
        if self.z.unconsumed_tail:
            raise ProxyRefused(413, f'decompressed body exceeds proxy cap of {self.cap} bytes')
        return self._account(data)

    def finish(self) -> bytes:
        if self.z is None:
            return b''
        return self._account(self.z.flush())


def _decode_body(data: bytes, encoding: str) -> bytes:
    for enc in reversed([e.strip().lower() for e in encoding.split(',') if e.strip()]):
        if enc in ('gzip', 'x-gzip'):
            data = gzip.decompress(data)
        elif enc == 'deflate':
            try:
                data = zlib.decompress(data)
            except zlib.error:
                data = zlib.decompress(data, -zlib.MAX_WBITS)
        elif enc in ('identity', ''):
            pass
        else:
            raise ProxyRefused(502, f'unsupported content-encoding {enc!r}')
    return data


def proxy_fetch(envelope: dict, cfg) -> tuple[int, str, list, bytes]:
    url = envelope.get('url')
    method = (envelope.get('method') or 'GET').upper()
    if not isinstance(url, str):
        raise ProxyRefused(400, 'missing url')
    if method not in ('GET', 'POST', 'HEAD', 'PUT', 'OPTIONS'):
        raise ProxyRefused(400, f'method not allowed: {method}')
    _check_destination(url, cfg)

    body = None
    if envelope.get('body_b64'):
        body = base64.b64decode(envelope['body_b64'])

    headers = {}
    host = (urllib.parse.urlsplit(url).hostname or '').lower()
    # Defence in depth: account credentials for Google/YouTube never transit this server.
    credential_host = _host_matches(host, ('youtube.com', 'google.com', 'googleapis.com', 'youtu.be', 'youtube-nocookie.com'))
    for k, v in envelope.get('headers') or []:
        lk = k.lower()
        if lk in HOP_BY_HOP or lk.startswith(('sec-', 'proxy-')):
            continue
        if credential_host and lk in ('cookie', 'authorization', 'x-goog-authuser'):
            continue
        headers[k] = v
    # We decode compressed bodies here so the browser side receives plain bytes.
    headers['Accept-Encoding'] = 'gzip, deflate'
    # Never fetch partial media through the proxy.
    if 'Range' in headers or 'range' in {h.lower() for h in headers}:
        raise ProxyRefused(403, 'range requests are media downloads; refused by design')

    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    opener = urllib.request.build_opener(_CheckedRedirects(cfg), _NoErrors())
    try:
        resp = opener.open(req, timeout=cfg.timeout)
    except urllib.error.URLError as e:
        raise ProxyRefused(502, f'upstream error: {e.reason}')
    except (http.client.HTTPException, OSError) as e:
        raise ProxyRefused(502, f'upstream error: {e}')

    with resp:
        ctype = (resp.headers.get('Content-Type') or '').split(';')[0].strip().lower()
        if ctype not in MANIFEST_CONTENT_TYPES and (
                ctype.startswith(MEDIA_CONTENT_PREFIXES) or ctype in MEDIA_CONTENT_TYPES):
            raise ProxyRefused(415, f'upstream returned media ({ctype}); this proxy never relays media')
        declared = resp.headers.get('Content-Length')
        if declared and declared.isdigit() and int(declared) > cfg.max_bytes:
            raise ProxyRefused(413, f'upstream body is {int(declared)} bytes; proxy cap is {cfg.max_bytes}')
        encoding = (resp.headers.get('Content-Encoding') or '').strip().lower()
        decoder = _Decoder(encoding, cfg.max_bytes)
        chunks, total, sniffed = [], 0, False
        while True:
            chunk = resp.read(256 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > cfg.max_bytes:
                raise ProxyRefused(413, f'upstream body exceeds proxy cap of {cfg.max_bytes} bytes')
            plain = decoder.feed(chunk)
            if plain:
                chunks.append(plain)
                if not sniffed and sum(map(len, chunks)) >= 512:
                    sniffed = True
                    if looks_like_media(b''.join(chunks)[:4096]):
                        raise ProxyRefused(415, 'upstream body is audio/video data; this proxy never relays media')
        chunks.append(decoder.finish())
        data = b''.join(chunks)
        if not sniffed and looks_like_media(data[:4096]):
            raise ProxyRefused(415, 'upstream body is audio/video data; this proxy never relays media')
        out_headers = []
        for k, v in resp.headers.items():
            lk = k.lower()
            if lk in ('content-encoding', 'content-length', 'transfer-encoding', 'connection'):
                continue
            out_headers.append([k, v])
        return resp.status, resp.geturl(), out_headers, data


class Handler(http.server.SimpleHTTPRequestHandler):
    server_version = 'yt-dlp-web/1'
    cfg = None
    req_bucket: TokenBucket = None
    byte_bucket: TokenBucket = None

    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.wasm': 'application/wasm',
        '.mjs': 'text/javascript',
        '.js': 'text/javascript',
        '.json': 'application/json',
        '.whl': 'application/zip',
        '.zip': 'application/zip',
        '.tar': 'application/x-tar',
        '.data': 'application/octet-stream',
        '.py': 'text/x-python',
        '.svg': 'image/svg+xml',
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=self.cfg.root, **kwargs)

    # ---- logging: never log query strings (they may contain signatures) ----
    def log_message(self, fmt, *args):
        if self.cfg.quiet:
            return
        sys.stderr.write('%s - %s\n' % (self.address_string(), fmt % args))

    def _client_key(self) -> str:
        if self.cfg.trust_forwarded:
            # The reverse proxy appends the real client address as the *last* hop;
            # earlier entries are whatever the client chose to send.
            fwd = self.headers.get('X-Forwarded-For')
            if fwd:
                return fwd.split(',')[-1].strip()
        return self.client_address[0]

    def end_headers(self):
        if self.cfg.cors_origin:
            self.send_header('Access-Control-Allow-Origin', self.cfg.cors_origin)
            self.send_header('Vary', 'Origin')
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith('/vendor/'):
            self.send_header('Cache-Control', 'public, max-age=604800')
        elif not path.startswith('/proxy'):
            self.send_header('Cache-Control', 'no-cache')
        if path.endswith('sw.js'):
            self.send_header('Service-Worker-Allowed', '/')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        super().end_headers()

    def _json(self, status: int, obj: dict):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        if self.cfg.cors_origin:
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            self.send_header('Access-Control-Expose-Headers',
                             'X-Proxy-Status, X-Proxy-Url, X-Proxy-Headers')
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == '/proxy':
            return self._json(200, {
                'enabled': not self.cfg.no_proxy,
                'max_bytes': self.cfg.max_bytes,
                'refuses': 'audio/video payloads, Range requests, media CDNs, private addresses',
            })
        return super().do_GET()

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path != '/proxy':
            return self._json(404, {'error': 'not found'})
        if self.cfg.no_proxy:
            return self._json(403, {'error': 'proxy disabled on this server'})
        client = self._client_key()
        if not self.req_bucket.take(client):
            return self._json(429, {'error': 'proxy request rate limit reached'})
        length = int(self.headers.get('Content-Length') or 0)
        if length > self.cfg.max_request_bytes:
            return self._json(413, {'error': 'request too large'})
        try:
            envelope = json.loads(self.rfile.read(length) or b'{}')
            status, final_url, headers, data = proxy_fetch(envelope, self.cfg)
        except ProxyRefused as e:
            return self._json(e.status, {'error': e.message})
        except (ValueError, json.JSONDecodeError) as e:
            return self._json(400, {'error': f'bad envelope: {e}'})
        if not self.byte_bucket.take(client, len(data)):
            return self._json(429, {'error': 'proxy byte budget for this hour exhausted'})
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('X-Proxy-Status', str(status))
        # Fully percent-encoded so the page can decodeURIComponent() it back exactly.
        self.send_header('X-Proxy-Url', urllib.parse.quote(final_url, safe=''))
        self.send_header('X-Proxy-Headers', json.dumps(headers, ensure_ascii=True))
        self.end_headers()
        self.wfile.write(data)

    def translate_path(self, path):
        # SimpleHTTPRequestHandler already normalises; refuse dotfiles too.
        p = super().translate_path(path)
        rel = os.path.relpath(p, self.cfg.root)
        if any(part.startswith('.') for part in rel.split(os.sep) if part not in ('.', '..')):
            return os.path.join(self.cfg.root, '__nonexistent__')
        return p


def main(argv=None):
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--root', default=os.path.join(here, '..', 'web'), help='directory to serve (default: ../web)')
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--port', type=int, default=8000)
    ap.add_argument('--max-bytes', type=int, default=8 * MIB, help='cap per proxied response (default 8 MiB)')
    ap.add_argument('--max-request-bytes', type=int, default=2 * MIB)
    ap.add_argument('--requests-per-minute', type=float, default=240)
    ap.add_argument('--bytes-per-hour', type=float, default=256 * MIB, help='proxy egress budget per client')
    ap.add_argument('--timeout', type=float, default=25)
    ap.add_argument('--allow-host', action='append', default=[], help='restrict proxy to these host suffixes (repeatable)')
    ap.add_argument('--deny-host', action='append', default=[], help='extra media host suffixes to refuse (repeatable)')
    ap.add_argument('--allow-private', action='store_true', help='allow proxying to private/loopback addresses (unsafe)')
    ap.add_argument('--allow-any-port', action='store_true')
    ap.add_argument('--no-proxy', action='store_true', help='static hosting only')
    ap.add_argument('--cors-origin', default='', help='set if the app is served from another origin')
    ap.add_argument('--trust-forwarded', action='store_true',
                    help='rate-limit by the last X-Forwarded-For hop (only behind a reverse proxy that appends it)')
    ap.add_argument('--quiet', action='store_true')
    cfg = ap.parse_args(argv)
    cfg.root = os.path.abspath(cfg.root)

    Handler.cfg = cfg
    Handler.req_bucket = TokenBucket(cfg.requests_per_minute, 60)
    Handler.byte_bucket = TokenBucket(cfg.bytes_per_hour, 3600)
    mimetypes.add_type('application/wasm', '.wasm')

    srv = http.server.ThreadingHTTPServer((cfg.host, cfg.port), Handler)
    srv.daemon_threads = True
    print(f'yt-dlp-web: serving {cfg.root} on http://{cfg.host}:{cfg.port}/ '
          f'(proxy {"off" if cfg.no_proxy else f"on, cap {cfg.max_bytes} B/response"})', file=sys.stderr)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()

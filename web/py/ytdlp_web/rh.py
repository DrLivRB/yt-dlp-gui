"""A yt-dlp RequestHandler that sends every request through the browser.

The page decides *how* each request travels (see ``app.js``):

* YouTube / Google hosts -> the YouTube bridge tab (fetch() from the
  https://www.youtube.com origin, i.e. the user's own browser and IP)
* other pages/APIs       -> the server's small capped proxy (or direct fetch)
* other media            -> direct fetch() from the browser (needs CORS)

Response bodies are streamed: the first part comes back with the headers and
the rest is pulled on demand, so large bodies never have to sit in memory twice.
"""
from __future__ import annotations

import io
import urllib.parse
import urllib.request
import urllib.response
from email.message import Message

from yt_dlp.networking.common import Features, RequestHandler, Response, register_rh
from yt_dlp.networking.exceptions import (
    HTTPError,
    IncompleteRead,
    RequestError,
    SSLError,
    TransportError,
)
from yt_dlp.utils import parse_http_range

from . import host

# Total sizes learnt for URLs (googlevideo hides Content-Range from cross-origin
# readers, so we remember sizes from 'clen' or from previous responses).
_SIZE_HINTS: dict[str, int] = {}


def remember_size(url: str, size: int | None):
    if size:
        _SIZE_HINTS[_strip_range(url)] = int(size)


def _strip_range(url):
    parts = urllib.parse.urlsplit(url)
    if 'range=' not in parts.query:
        return url
    q = [(k, v) for k, v in urllib.parse.parse_qsl(parts.query, keep_blank_values=True) if k != 'range']
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(q)))


def size_hint(url: str) -> int | None:
    url = _strip_range(url)
    if url in _SIZE_HINTS:
        return _SIZE_HINTS[url]
    try:
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    except ValueError:
        return None
    clen = q.get('clen', [None])[0]
    return int(clen) if clen and clen.isdigit() else None


class _HostStream(io.RawIOBase):
    """File-like object over a response body held by the JS host."""

    def __init__(self, first: bytes, stream_id, expected=None):
        super().__init__()
        self._buf = first
        self._stream = stream_id
        self._read = 0
        self._expected = expected

    def readable(self):
        return True

    def _pull(self, want):
        if self._stream is None:
            return b''
        try:
            meta, data = host.call('http_read', {'stream': self._stream, 'max': max(want, 1 << 16)})
        except host.HostError as e:
            self._stream = None
            raise TransportError(cause=e) from e
        if meta.get('eof'):
            self._stream = None
        return data

    def read(self, amt=-1):
        if amt is None or amt < 0:
            chunks = [self._buf]
            self._buf = b''
            while self._stream is not None:
                chunks.append(self._pull(4 << 20))
            out = b''.join(chunks)
        else:
            while not self._buf and self._stream is not None:
                self._buf = self._pull(amt)
            out, self._buf = self._buf[:amt], self._buf[amt:]
        self._read += len(out)
        if not out and self._expected is not None and self._read < self._expected:
            raise IncompleteRead(partial=self._read, expected=self._expected - self._read)
        return out

    def readinto(self, b):
        data = self.read(len(b))
        b[:len(data)] = data
        return len(data)

    def close(self):
        if self._stream is not None:
            try:
                host.call('http_close', {'stream': self._stream})
            except host.HostError:
                pass
            self._stream = None
        super().close()


class _CookieResponse:
    """Minimal object for http.cookiejar.CookieJar.extract_cookies()."""

    def __init__(self, headers: Message):
        self._headers = headers

    def info(self):
        return self._headers


@register_rh
class BrowserRH(RequestHandler):
    RH_NAME = 'browser'
    _SUPPORTED_URL_SCHEMES = ('http', 'https', 'data')
    _SUPPORTED_PROXY_SCHEMES = ()
    _SUPPORTED_FEATURES = (Features.NO_PROXY, Features.ALL_PROXY)

    def _check_extensions(self, extensions):
        super()._check_extensions(extensions)
        extensions.pop('cookiejar', None)
        extensions.pop('timeout', None)
        extensions.pop('legacy_ssl', None)
        extensions.pop('keep_header_casing', None)

    def _send(self, request):
        if request.url.startswith('data:'):
            return self._send_data_url(request)

        headers = self._get_headers(request)
        cookiejar = self._get_cookiejar(request)
        url_req = urllib.request.Request(request.url, headers=headers, method=request.method)
        if cookiejar is not None:
            cookiejar.add_cookie_header(url_req)
            cookie = url_req.get_header('Cookie') or url_req.unredirected_hdrs.get('Cookie')
            if cookie:
                headers['Cookie'] = cookie

        data = request.data
        if data is not None and not isinstance(data, (bytes, bytearray)):
            data = data.read() if hasattr(data, 'read') else bytes(data)

        meta = {
            'method': request.method,
            'url': request.url,
            'headers': list(headers.items()),
            'timeout': self._calculate_timeout(request),
        }
        try:
            res_meta, first = host.call('http', meta, data)
        except host.HostError as e:
            if e.kind == 'ssl':
                raise SSLError(cause=e) from e
            if e.kind == 'refused':
                raise RequestError(msg=str(e)) from e
            raise TransportError(cause=e) from e

        res_headers = Message()
        for k, v in res_meta.get('headers', []):
            res_headers.add_header(k, v)

        status = int(res_meta['status'])
        final_url = res_meta.get('url') or request.url

        # Store cookies the server set (only visible on proxied requests; the
        # browser hides Set-Cookie from scripts on direct/bridge requests).
        if cookiejar is not None and res_headers.get_all('Set-Cookie'):
            try:
                # After redirects the cookies belong to the final URL, not the first one.
                origin_req = url_req if final_url == request.url else urllib.request.Request(final_url, method=request.method)
                cookiejar.extract_cookies(_CookieResponse(res_headers), origin_req)
            except Exception as e:  # never fail a request over a cookie
                self._logger.debug(f'browser RH: ignoring bad cookie: {e}')

        self._fix_content_range(request, headers, status, res_headers, res_meta, final_url)

        expected = None
        if request.method != 'HEAD' and res_headers.get('Content-Length', '').isdigit():
            expected = int(res_headers['Content-Length'])
        fp = _HostStream(first, res_meta.get('stream'), expected)
        response = Response(
            fp=io.BufferedReader(fp, buffer_size=1 << 20), url=final_url, headers=_HeaderItems(res_headers),
            status=status, reason=res_meta.get('statusText') or None,
            extensions={'route': res_meta.get('route')})
        if not 200 <= status < 400:
            raise HTTPError(response, redirect_loop=False)
        return response

    @staticmethod
    def _fix_content_range(request, headers, status, res_headers, res_meta, url):
        """Recreate Content-Range for 206 responses whose header was hidden by CORS.

        googlevideo only exposes Content-Length/Content-Type to cross-origin
        readers. Without Content-Range, yt-dlp's chunked HTTP downloader would
        think the first chunk is the whole file.
        """
        total = None
        cr = res_headers.get('Content-Range')
        if cr:
            _, _, total = parse_http_range(cr)
            remember_size(url, total)
            remember_size(request.url, total)
            return
        rng = headers.get('Range')
        if status != 206 or not rng:
            if status == 200 and not rng and res_headers.get('Content-Length', '').isdigit():
                remember_size(request.url, int(res_headers['Content-Length']))
            return
        start, end, _ = parse_http_range(rng)
        length = res_headers.get('Content-Length')
        total = size_hint(request.url) or size_hint(url)
        if start is None or not (length or '').isdigit():
            return
        last = start + int(length) - 1
        if not total and end is not None and last < end:
            # Fewer bytes than asked for: the server has reached the end of the file.
            total = last + 1
            remember_size(request.url, total)
        res_headers['Content-Range'] = f'bytes {start}-{last}/{total if total else "*"}'

    def _send_data_url(self, request):
        res = urllib.request.DataHandler().data_open(urllib.request.Request(request.url))
        return Response(fp=res, url=request.url, headers=dict(res.headers.items()), status=200)


class _HeaderItems(dict):
    """Pass a Message (which may repeat headers) to Response() preserving repeats."""

    def __init__(self, message: Message):
        super().__init__()
        self._items = list(message.items())

    def items(self):
        return self._items


def install_exclusive():
    """Make BrowserRH the only request handler (sockets don't exist in Pyodide)."""
    from yt_dlp.networking import common
    for key in list(common._REQUEST_HANDLERS):
        if key != BrowserRH.RH_KEY:
            del common._REQUEST_HANDLERS[key]
    common._REQUEST_HANDLERS.setdefault(BrowserRH.RH_KEY, BrowserRH)

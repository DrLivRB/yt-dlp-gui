"""Download paths adapted to the browser.

Pyodide has no threads, so yt-dlp's thread pools (``-N`` for HLS/DASH) cannot
run. Instead the *page* does the parallel fetching:

* ``BrowserHttpFD``: for a single-file format of known size, the page fetches
  ``-N`` byte ranges concurrently and hands them back to Python in order;
  Python writes them to the ``.part`` file and reports progress exactly as
  yt-dlp's HttpFD does. Without a known size (or with ``-N 1``) it falls back to
  yt-dlp's own HttpFD, which still works through the browser request handler.

* Fragment downloads (HLS/DASH): before yt-dlp walks the fragment list one by
  one, the page is asked to prefetch the next ``-N`` fragments concurrently. The
  sequential requests yt-dlp then makes are answered from that prefetch cache.
"""
from __future__ import annotations

import os
import time

from yt_dlp.downloader import fragment as fragment_mod
from yt_dlp.downloader.http import HttpFD
from yt_dlp.networking.common import HEADRequest
from yt_dlp.utils import ContentTooShortError, DownloadError, parse_http_range

from . import host
from .rh import remember_size, size_hint

DEFAULT_CHUNK = 10 * 1024 * 1024
MAX_RETRIES = 20


class _FallBack(Exception):
    """Abandon the parallel path and let stock HttpFD do the download."""


class BrowserHttpFD(HttpFD):
    def real_download(self, filename, info_dict):
        if (self.params.get('test') or info_dict.get('request_data') or info_dict.get('impersonate')
                or self.params.get('ratelimit') or self.params.get('throttledratelimit')):
            # yt-dlp's own HttpFD implements these (rate limiting paces its reads).
            return self._stock(filename, info_dict)

        headers = dict(info_dict.get('http_headers') or {})
        headers['Accept-Encoding'] = 'identity'
        if headers.get('Range'):  # a caller-specified range: keep yt-dlp's logic
            return self._stock(filename, info_dict)

        url = info_dict['url']
        # Exact sizes first (URL clen / a size learnt from Content-Range / a probe);
        # the extractor's filesize is only a plan and may be approximate.
        exact = size_hint(url) or self._probe_size(url, headers)
        total = exact or info_dict.get('filesize')
        if not total:
            self.to_screen('[download] Size unknown; using a single unchunked stream')
            return self._stock(filename, info_dict, unchunked=True)
        if exact:
            remember_size(url, exact)

        # Same checks and messages as HttpFD (yt-dlp only enforces these in the downloader).
        min_size, max_size = self.params.get('min_filesize'), self.params.get('max_filesize')
        if min_size is not None and total < min_size:
            self.to_screen(f'\r[download] File is smaller than min-filesize ({total} bytes < {min_size} bytes). Aborting.')
            return False
        if max_size is not None and total > max_size:
            self.to_screen(f'\r[download] File is larger than max-filesize ({total} bytes > {max_size} bytes). Aborting.')
            return False

        try:
            return self._parallel(filename, info_dict, url, headers, total, bool(exact))
        except _FallBack as e:
            self.to_screen(f'[download] {e}; falling back to a single unchunked stream')
            tmp = self.temp_name(filename)
            if tmp != '-' and os.path.isfile(tmp):
                os.remove(tmp)
            return self._stock(filename, info_dict, unchunked=True)

    def _stock(self, filename, info_dict, unchunked=False):
        if not unchunked:
            return super().real_download(filename, info_dict)
        info = dict(info_dict, downloader_options={**(info_dict.get('downloader_options') or {}), 'http_chunk_size': 0})
        saved = self.params.get('http_chunk_size')
        self.params['http_chunk_size'] = 0
        try:
            return super().real_download(filename, info)
        finally:
            self.params['http_chunk_size'] = saved

    def _parallel(self, filename, info_dict, url, headers, total, exact):
        concurrency = max(1, int(self.params.get('concurrent_fragment_downloads') or 1))
        site_chunk = (info_dict.get('downloader_options') or {}).get('http_chunk_size')
        user_chunk = self.params.get('http_chunk_size')
        chunk = user_chunk or site_chunk or DEFAULT_CHUNK
        if concurrency == 1 and not (user_chunk or site_chunk):
            chunk = max(chunk, total)  # plain single request, like desktop yt-dlp without -N
        elif concurrency > 1 and not user_chunk:
            # Use every connection -N allows, even for files smaller than N chunks
            # (never below 1 MiB per range, never above the site's chunk size).
            chunk = min(chunk, max(1 << 20, -(-total // concurrency)))

        retries = self.params.get('retries')
        retries = MAX_RETRIES if retries in (None, float('inf')) else min(int(retries), MAX_RETRIES)

        tmpfilename = self.temp_name(filename)
        if tmpfilename == '-':
            raise DownloadError('writing to stdout is not possible in the browser')
        start, mode = 0, 'wb'
        if self.params.get('continuedl', True) and os.path.isfile(tmpfilename):
            start = os.path.getsize(tmpfilename)
            if 0 < start < total:
                self.report_resuming_byte(start)
                mode = 'ab'
            else:
                start = 0

        started = time.time()
        try:
            meta, _ = host.call('dl_open', {
                'url': url, 'headers': list(headers.items()), 'start': start, 'total': total,
                'chunk': int(chunk), 'concurrency': concurrency, 'retries': retries,
                # With only an advisory size, let the last range run to the real end.
                'open_end': not exact,
            })
        except host.HostError as e:
            raise DownloadError(f'unable to start download: {e}') from e
        job = meta['job']
        if concurrency > 1:
            self.to_screen(f'[download] Fetching {"" if exact else "~"}{total} bytes as {meta.get("ranges", "?")} ranges, '
                           f'{meta.get("concurrency", concurrency)} at a time (via {meta.get("route", "browser")})')

        stream, tmpfilename = self.sanitize_open(tmpfilename, mode)
        self.report_destination(filename)
        downloaded = start
        try:
            while True:
                try:
                    meta, data = host.call('dl_read', {'job': job, 'max': 4 << 20})
                except host.HostError as e:
                    if e.kind == 'no-range' and downloaded == start and start == 0:
                        raise _FallBack('the server ignores byte ranges')
                    if e.kind == 'size-mismatch' and not exact:
                        raise _FallBack(f'the real size differs from the expected {total} bytes')
                    raise DownloadError(f'download failed at byte {downloaded}: {e}') from e
                if data:
                    stream.write(data)
                    downloaded += len(data)
                if meta.get('eof'):
                    break
                now = time.time()
                self._hook_progress({
                    'status': 'downloading',
                    'downloaded_bytes': downloaded,
                    'total_bytes': max(total, downloaded),
                    'tmpfilename': tmpfilename,
                    'filename': filename,
                    'eta': self.calc_eta(started, now, total - start, downloaded - start),
                    'speed': self.calc_speed(started, now, downloaded - start),
                    'elapsed': now - started,
                    'ctx_id': info_dict.get('ctx_id'),
                }, info_dict)
        finally:
            stream.close()
            try:
                host.call('dl_close', {'job': job})
            except host.HostError:
                pass

        if exact and downloaded != total:
            raise ContentTooShortError(downloaded, total)
        if not exact and downloaded < total:
            # The advisory size was too big but the server said EOF: accept the real size,
            # exactly like stock HttpFD would (it never sees info_dict['filesize']).
            self.write_debug(f'expected ~{total} bytes, server ended at {downloaded}')
        self.try_rename(tmpfilename, filename)
        self._hook_progress({
            'downloaded_bytes': downloaded,
            'total_bytes': downloaded,
            'filename': filename,
            'status': 'finished',
            'elapsed': time.time() - started,
            'ctx_id': info_dict.get('ctx_id'),
        }, info_dict)
        return True

    def _probe_size(self, url, headers):
        """HEAD, then a 1-byte range, to learn the size (Content-Length is CORS-visible)."""
        from yt_dlp.networking import Request
        for req_headers, method in ((headers, 'HEAD'), ({**headers, 'Range': 'bytes=0-0'}, 'GET')):
            try:
                req = HEADRequest(url, headers=req_headers) if method == 'HEAD' else Request(url, headers=req_headers)
                with self.ydl.urlopen(req) as res:
                    cr = res.headers.get('Content-Range')
                    if cr:
                        total = parse_http_range(cr)[2]
                        if total:
                            return total
                    if method == 'HEAD' and res.status == 200:
                        cl = res.headers.get('Content-Length')
                        if cl and cl.isdigit() and int(cl) > 0:
                            return int(cl)
            except Exception as e:
                self.write_debug(f'size probe ({method}) failed: {e}')
        return None


_orig_dl_and_append = fragment_mod.FragmentFD.download_and_append_fragments


def _download_and_append_fragments(self, ctx, fragments, info_dict, **kwargs):
    """Sequential in Python, parallel in the page via a prefetch window."""
    from yt_dlp.networking import Request

    n = max(1, int(self.params.get('concurrent_fragment_downloads') or 1))
    kwargs.pop('tpe', None)
    live = info_dict.get('is_live') or ctx.get('live') or info_dict.get('protocol') == 'http_dash_segments_generator'
    if n > 1 and not isinstance(fragments, (list, tuple)) and not live:
        fragments = list(fragments)  # DASH passes a generator; a finished VOD list is finite
    if n > 1 and isinstance(fragments, (list, tuple)) and len(fragments) > 1 and not info_dict.get('request_data'):
        items = []
        base_headers = dict(info_dict.get('http_headers') or {})
        for frag in fragments:
            h = dict(base_headers)
            br = frag.get('byte_range')
            if br:
                h['Range'] = 'bytes=%d-%d' % (br['start'], br['end'] - 1)
            # Same normalisation yt-dlp's Request applies, so the page's cache keys match.
            items.append({'url': Request(frag['url']).url, 'headers': list(h.items())})
        try:
            meta, _ = host.call('prefetch', {'items': items, 'concurrency': n})
            self.to_screen(f'[download] Prefetching {len(items)} fragments, {meta.get("concurrency", n)} at a time')
        except host.HostError as e:
            self.report_warning(f'fragment prefetch unavailable: {e}')
    saved = self.params.get('concurrent_fragment_downloads')
    self.params['concurrent_fragment_downloads'] = 1  # no threads in Pyodide
    try:
        return _orig_dl_and_append(self, ctx, fragments, info_dict, **kwargs)
    finally:
        self.params['concurrent_fragment_downloads'] = saved
        try:
            host.call('prefetch', {'items': [], 'concurrency': 1})  # drop leftovers
        except host.HostError:
            pass


def _download_and_append_fragments_multiple(self, *args, **kwargs):
    """Used for --live-from-start with several formats: run them one after another."""
    for ctx, fragments, info_dict in args:
        if not self.download_and_append_fragments(ctx, fragments, info_dict, **kwargs):
            return False
    return True


def install():
    import yt_dlp.downloader as dl_pkg
    import yt_dlp.downloader.external as ext
    dl_pkg.HttpFD = BrowserHttpFD  # default downloader for http/https
    fragment_mod.FragmentFD.download_and_append_fragments = _download_and_append_fragments
    fragment_mod.FragmentFD.download_and_append_fragments_multiple = _download_and_append_fragments_multiple
    # ffmpeg.wasm (if present) is only for post-processing; it has no network.
    ext.FFmpegFD.can_download = classmethod(lambda cls, info_dict, path=None: False)
    ext.FFmpegFD.available = classmethod(lambda cls, path=None: False)

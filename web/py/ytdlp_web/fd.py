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


class BrowserHttpFD(HttpFD):
    def real_download(self, filename, info_dict):
        concurrency = max(1, int(self.params.get('concurrent_fragment_downloads') or 1))
        if self.params.get('test') or info_dict.get('request_data') or info_dict.get('impersonate'):
            return super().real_download(filename, info_dict)

        headers = dict(info_dict.get('http_headers') or {})
        headers['Accept-Encoding'] = 'identity'
        if headers.get('Range'):  # a caller-specified range: keep yt-dlp's logic
            return super().real_download(filename, info_dict)

        url = info_dict['url']
        total = info_dict.get('filesize') or size_hint(url) or self._probe_size(url, headers)
        if not total:
            self.to_screen('[download] Size unknown; using a single sequential stream')
            return super().real_download(filename, info_dict)
        remember_size(url, total)

        chunk = (self.params.get('http_chunk_size')
                 or (info_dict.get('downloader_options') or {}).get('http_chunk_size')
                 or DEFAULT_CHUNK)
        if concurrency == 1 and not (info_dict.get('downloader_options') or {}).get('http_chunk_size'):
            chunk = max(chunk, total)  # plain single request, like desktop yt-dlp without -N
        elif concurrency > 1:
            # Use every connection -N allows, even for files smaller than N chunks
            # (never below 1 MiB per range, never above the site's chunk size).
            chunk = min(chunk, max(1 << 20, -(-total // concurrency)))

        tmpfilename = self.temp_name(filename)
        start = 0
        mode = 'wb'
        if self.params.get('continuedl', True) and tmpfilename != '-' and os.path.isfile(tmpfilename):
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
                'chunk': int(chunk), 'concurrency': concurrency,
                'retries': self.params.get('retries') if isinstance(self.params.get('retries'), int) else 10,
            })
        except host.HostError as e:
            raise DownloadError(f'unable to start download: {e}') from e
        job = meta['job']
        if concurrency > 1:
            self.to_screen(f'[download] Fetching {total} bytes as {meta.get("ranges", "?")} ranges, '
                           f'{concurrency} at a time (via {meta.get("route", "browser")})')

        stream, tmpfilename = self.sanitize_open(tmpfilename, mode)
        self.report_destination(filename)
        downloaded = start
        try:
            while downloaded < total:
                try:
                    meta, data = host.call('dl_read', {'job': job, 'max': 4 << 20})
                except host.HostError as e:
                    raise DownloadError(f'download failed at byte {downloaded}: {e}') from e
                if not data and meta.get('eof'):
                    break
                stream.write(data)
                downloaded += len(data)
                now = time.time()
                speed = self.calc_speed(started, now, downloaded - start)
                self._hook_progress({
                    'status': 'downloading',
                    'downloaded_bytes': downloaded,
                    'total_bytes': total,
                    'tmpfilename': tmpfilename,
                    'filename': filename,
                    'eta': self.calc_eta(started, now, total - start, downloaded - start),
                    'speed': speed,
                    'elapsed': now - started,
                    'ctx_id': info_dict.get('ctx_id'),
                }, info_dict)
        finally:
            stream.close()
            try:
                host.call('dl_close', {'job': job})
            except host.HostError:
                pass

        if downloaded != total:
            raise ContentTooShortError(downloaded, total)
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
        for req_headers, method in ((headers, 'HEAD'), ({**headers, 'Range': 'bytes=0-0'}, 'GET')):
            try:
                req = HEADRequest(url, headers=req_headers) if method == 'HEAD' else None
                if req is None:
                    from yt_dlp.networking import Request
                    req = Request(url, headers=req_headers)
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
    n = max(1, int(self.params.get('concurrent_fragment_downloads') or 1))
    kwargs.pop('tpe', None)
    if n > 1 and isinstance(fragments, (list, tuple)) and len(fragments) > 1:
        items = []
        base_headers = dict(info_dict.get('http_headers') or {})
        for frag in fragments:
            h = dict(base_headers)
            br = frag.get('byte_range')
            if br:
                h['Range'] = 'bytes=%d-%d' % (br['start'], br['end'] - 1)
            items.append({'url': frag['url'], 'headers': list(h.items())})
        if not info_dict.get('request_data'):
            try:
                host.call('prefetch', {'items': items, 'concurrency': n})
                self.to_screen(f'[download] Prefetching {len(items)} fragments, {n} at a time')
            except host.HostError as e:
                self.report_warning(f'fragment prefetch unavailable: {e}')
    saved = self.params.get('concurrent_fragment_downloads')
    self.params['concurrent_fragment_downloads'] = 1  # no threads in Pyodide
    try:
        return _orig_dl_and_append(self, ctx, fragments, info_dict, **kwargs)
    finally:
        self.params['concurrent_fragment_downloads'] = saved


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

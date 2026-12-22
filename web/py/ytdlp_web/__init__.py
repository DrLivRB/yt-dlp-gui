"""Glue that lets an unmodified yt-dlp run in a browser Web Worker under Pyodide.

``install()`` is called once after yt-dlp is importable. It:

* makes :class:`rh.BrowserRH` the only request handler,
* registers the ``browser`` JS runtime + challenge provider (``jsc``),
* swaps in the browser download paths (``fd``),
* routes ffmpeg/ffprobe subprocess calls to ffmpeg.wasm (``ffmpeg``),
* patches the few environment assumptions that don't hold in a browser.

Nothing in yt-dlp's source tree is edited; everything here uses yt-dlp's own
extension points (request-handler registry, JS-runtime registry, provider
registry, downloader map) or narrow monkeypatches.
"""
from __future__ import annotations

import os
import time

from . import host

__version__ = '0.1.0'
_installed = False


def _patch_environment():
    import shutil

    os.environ.setdefault('HOME', '/home/pyodide')
    os.environ.setdefault('COLUMNS', '120')
    shutil.get_terminal_size = lambda fallback=(120, 40): os.terminal_size((120, 40))

    # time.sleep would busy-spin the CPU in WebAssembly; let the page wait instead.
    _busy_sleep = time.sleep

    def sleep(seconds):
        if seconds is None or seconds <= 0:
            return
        if seconds < 0.02:
            return _busy_sleep(seconds)
        host.call('sleep', {'seconds': float(seconds)})

    time.sleep = sleep

    # yt-dlp sets the process title through ctypes + libc.so.6, which makes
    # Pyodide log a locateFile error. There is no process title in a browser.
    import yt_dlp
    import yt_dlp.utils
    yt_dlp.setproctitle = yt_dlp.utils.setproctitle = lambda *_, **__: None


def _patch_ytdl_hooks():
    """Tell the page about finished files and structured progress."""
    from yt_dlp import YoutubeDL

    orig_init = YoutubeDL.__init__

    def __init__(self, *args, **kwargs):
        orig_init(self, *args, **kwargs)
        last = [0.0]

        def progress_hook(d):
            now = time.monotonic()
            if d.get('status') == 'downloading' and now - last[0] < 0.25:
                return
            last[0] = now
            host.notify('progress', {
                'status': d.get('status'),
                'filename': d.get('filename'),
                'downloaded': d.get('downloaded_bytes'),
                'total': d.get('total_bytes') or d.get('total_bytes_estimate'),
                'speed': d.get('speed'),
                'eta': d.get('eta'),
            })

        def post_hook(path):
            try:
                size = os.path.getsize(path)
            except OSError:
                size = None
            host.notify('file', {'path': os.path.abspath(path), 'size': size})

        self.add_progress_hook(progress_hook)
        self.add_post_hook(post_hook)

    YoutubeDL.__init__ = __init__


def install():
    global _installed
    if _installed:
        return
    _patch_environment()

    from . import ffmpeg, fd, jsc, rh, youtube

    rh.install_exclusive()
    jsc.install()
    fd.install()
    ffmpeg.install()
    youtube.install()
    _patch_ytdl_hooks()
    _installed = True


def run(command, cookie_file=None) -> int:
    install()
    from .cli import run as _run
    return _run(command, cookie_file)

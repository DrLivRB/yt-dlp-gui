"""Run the yt-dlp command line inside the browser worker."""
from __future__ import annotations

import io
import os
import shlex
import sys
import time

from . import host

DOWNLOAD_DIR = '/downloads'
DEFAULT_ARGS = ['--no-js-runtimes', '--js-runtimes', 'browser']


class UIStream(io.TextIOBase):
    """sys.stdout / sys.stderr replacement that streams text to the page."""

    def __init__(self, name):
        super().__init__()
        self.name = name
        self._buf = []
        self._size = 0
        self._last = 0.0

    @property
    def encoding(self):
        return 'utf-8'

    def isatty(self):
        return False

    def writable(self):
        return True

    def write(self, s):
        if not isinstance(s, str):
            raise TypeError(f'{self.name} accepts text only (got {type(s).__name__})')
        if not s:
            return 0
        self._buf.append(s)
        self._size += len(s)
        now = time.monotonic()
        # Newlines flush at once; '\r' progress rewrites at most ~10 times a second.
        if '\n' in s or self._size > 8192 or now - self._last > 0.1:
            self.flush()
        return len(s)

    def flush(self):
        if self._buf:
            text = ''.join(self._buf)
            self._buf.clear()
            self._size = 0
            self._last = time.monotonic()
            host.notify('out', {'stream': self.name, 'text': text})


def _parse_argv(command):
    if isinstance(command, (list, tuple)):
        argv = list(command)
    else:
        argv = shlex.split(command)
    if argv and os.path.basename(argv[0]) in ('yt-dlp', 'yt-dlp.exe', 'youtube-dl', 'yt_dlp', 'python3', 'python'):
        if argv[0].startswith('python') and argv[1:3] == ['-m', 'yt_dlp']:
            argv = argv[3:]
        else:
            argv = argv[1:]
    return argv


def _writes_to_stdout(argv):
    for i, a in enumerate(argv):
        if a in ('-o', '--output') and i + 1 < len(argv) and argv[i + 1] == '-':
            return True
        if a in ('-o-', '--output=-'):
            return True
    return False


def run(command, cookie_file=None) -> int:
    """Run one yt-dlp invocation. Returns the exit code."""
    import yt_dlp

    out, err = UIStream('stdout'), UIStream('stderr')
    try:
        argv = _parse_argv(command)
    except ValueError as e:  # e.g. an unbalanced quote
        err.write(f'yt-dlp: error: cannot parse command line: {e}\n')
        err.flush()
        return 2
    if _writes_to_stdout(argv):
        err.write('yt-dlp: error: "-o -" (writing to stdout) is not possible in the browser; '
                  'files are saved from the Files list instead\n')
        err.flush()
        return 2
    if cookie_file:
        argv = ['--cookies', cookie_file, *argv]
    os.makedirs(DOWNLOAD_DIR, exist_ok=True)
    os.chdir(DOWNLOAD_DIR)
    old = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    code = 0
    try:
        yt_dlp.main([*DEFAULT_ARGS, *argv])
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
        if isinstance(e.code, str):
            err.write(e.code + '\n')
    except KeyboardInterrupt:
        err.write('\nERROR: Interrupted by user\n')
        code = 130
    except BaseException as e:  # never let the worker die silently
        import traceback
        err.write(''.join(traceback.format_exception(e)))
        code = 1
    finally:
        sys.stdout, sys.stderr = old
        for stream in (out, err):
            try:
                stream.flush()
            except Exception:
                pass
    return code

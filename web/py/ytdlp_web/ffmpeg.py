"""ffmpeg/ffprobe for yt-dlp's post-processors, backed by ffmpeg.wasm.

yt-dlp runs ffmpeg as a subprocess (merging bv+ba, fixups, audio extraction,
metadata/thumbnail embedding). Pyodide cannot start processes, so ``Popen`` is
replaced, *only for ffmpeg and ffprobe*, by a shim that:

1. rewrites the file arguments (``-i``, ``-attach``, the output, ffprobe's input)
   to names inside ffmpeg.wasm's own virtual file system,
2. asks the page to run ffmpeg.wasm; the worker copies input files out of
   Pyodide's file system and copies outputs back (bytes never pass through Python),
3. returns the exit code and stdout/stderr text yt-dlp expects.

Any other program still fails exactly as before ("emscripten does not support
processes").
"""
from __future__ import annotations

import errno
import os
import posixpath
import subprocess

from . import host

_PROGRAMS = ('ffmpeg', 'ffprobe')
_info_cache = None


def _info():
    global _info_cache
    if _info_cache is None:
        try:
            meta, _ = host.call('ffmpeg_info')
        except host.HostError as e:
            meta = {'available': False, 'reason': str(e)}
        _info_cache = meta
    return _info_cache


def _strip_file_prefix(arg):
    return arg[5:] if arg.startswith('file:') else arg


class FFmpegWasmPopen:
    """Just enough of yt_dlp.utils.Popen for FFmpegPostProcessor and exe probing."""

    def __init__(self, args, *_, text=False, encoding=None, errors=None, stdin=None,
                 stdout=None, stderr=None, env=None, shell=False, **__):
        args = [str(a) for a in (args if isinstance(args, (list, tuple)) else [args])]
        prog = posixpath.basename(args[0]) if args else ''
        if prog not in _PROGRAMS or not _info().get('available'):
            raise OSError(errno.ENOSYS, 'emscripten does not support processes')
        self.prog = prog
        self.args = args[1:]
        self.text = bool(text or encoding)
        self.merge_stderr = stderr == subprocess.STDOUT
        self.returncode = None
        self.pid = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def kill(self, *_, **__):
        pass

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        return self.returncode

    def _map_files(self):
        """Return (rewritten args, inputs, outputs) with absolute Pyodide paths."""
        args = list(self.args)
        inputs, outputs = [], []

        def as_input(i):
            path = os.path.abspath(_strip_file_prefix(args[i]))
            if not os.path.exists(path):
                return
            name = f'/work/in{len(inputs)}{posixpath.splitext(path)[1]}'
            inputs.append({'path': path, 'name': name})
            args[i] = 'file:' + name

        if self.prog == 'ffprobe':
            if args:
                as_input(len(args) - 1)
            return args, inputs, outputs

        for i, a in enumerate(args[:-1]):
            if a in ('-i', '-attach') and i + 1 < len(args):
                as_input(i + 1)
        if args and not args[-1].startswith('-'):
            target = _strip_file_prefix(args[-1])
            if target != '-' and not target.startswith('pipe:'):
                path = os.path.abspath(target)
                name = f'/work/out{posixpath.splitext(path)[1]}'
                outputs.append({'path': path, 'name': name})
                args[-1] = 'file:' + name
        return args, inputs, outputs

    def communicate_or_kill(self, input=None, timeout=None):
        info = _info()
        if self.args in (['-bsfs'], ['-version']):
            out = info.get('bsfs' if self.args == ['-bsfs'] else 'version') or ''
            self.returncode = 0
            return self._result(out, '')
        args, inputs, outputs = self._map_files()
        try:
            meta, _ = host.call('ffmpeg', {'prog': self.prog, 'args': args, 'inputs': inputs, 'outputs': outputs})
        except host.HostError as e:
            self.returncode = 1
            return self._result('', f'ffmpeg.wasm failed: {e}\n')
        self.returncode = int(meta.get('code', 1))
        return self._result(meta.get('stdout', ''), meta.get('stderr', ''))

    communicate = communicate_or_kill

    def _result(self, out, err):
        if self.merge_stderr:
            out, err = out + err, None
        if not self.text:
            out = out.encode() if out is not None else None
            err = err.encode() if err is not None else None
        return out, err

    @classmethod
    def run(cls, *args, timeout=None, input=None, **kwargs):
        with cls(*args, **kwargs) as proc:
            stdout, stderr = proc.communicate_or_kill(input=input, timeout=timeout)
            empty = '' if proc.text else b''
            return stdout or empty, stderr or empty, proc.returncode


def install():
    import yt_dlp.postprocessor.ffmpeg as ffpp
    import yt_dlp.utils._utils as utils_mod

    real_popen = utils_mod.Popen

    class Popen(real_popen):  # keep isinstance()/attributes for non-ffmpeg callers
        def __new__(cls, args, *a, **kw):
            seq = args if isinstance(args, (list, tuple)) else [args]
            if seq and posixpath.basename(str(seq[0])) in _PROGRAMS:
                return FFmpegWasmPopen(args, *a, **kw)
            return super().__new__(cls)

        @classmethod
        def run(cls, args, *a, **kw):
            seq = args if isinstance(args, (list, tuple)) else [args]
            if seq and posixpath.basename(str(seq[0])) in _PROGRAMS:
                return FFmpegWasmPopen.run(args, *a, **kw)
            return real_popen.run(args, *a, **kw)

    utils_mod.Popen = Popen
    ffpp.Popen = Popen
    ffpp.FFmpegPostProcessor._version_cache = {None: None}
    ffpp.FFmpegPostProcessor._features_cache = {}

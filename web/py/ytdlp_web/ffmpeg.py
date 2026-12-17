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
import re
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


def _is_concat_input(args, i):
    """True if the -i at index i is preceded (since the previous -i) by `-f concat`."""
    j = i - 1
    while j >= 0 and args[j] != '-i':
        if args[j] == 'concat' and j > 0 and args[j - 1] == '-f':
            return True
        j -= 1
    return False


def _ffmpeg_unquote(token):
    """Undo ffmpeg-utils quoting: '...' quoted runs and backslash escapes."""
    out, i, quoted = [], 0, False
    while i < len(token):
        c = token[i]
        if c == "'":
            quoted = not quoted
        elif c == '\\' and not quoted and i + 1 < len(token):
            i += 1
            out.append(token[i])
        else:
            out.append(c)
        i += 1
    return ''.join(out)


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
        self._cleanup = []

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
                if a == '-i' and _is_concat_input(args, i):
                    self._map_concat(args, i + 1, inputs)
                else:
                    as_input(i + 1)
        if args and not args[-1].startswith('-'):
            target = _strip_file_prefix(args[-1])
            if target != '-' and not target.startswith('pipe:'):
                path = os.path.abspath(target)
                name = f'/work/out{posixpath.splitext(path)[1]}'
                outputs.append({'path': path, 'name': name})
                args[-1] = 'file:' + name
        return args, inputs, outputs

    def _map_concat(self, args, idx, inputs):
        """The concat demuxer reads file names *inside* its spec: map those too.

        yt-dlp writes `file 'file:<path>'` lines (plus inpoint/outpoint/duration)
        for --sponsorblock-remove, --remove-chapters and playlist concatenation.
        A rewritten copy of the spec, naming the files' ffmpeg.wasm paths, is
        what ffmpeg.wasm receives.
        """
        spec_path = os.path.abspath(_strip_file_prefix(args[idx]))
        if not os.path.exists(spec_path):
            return
        with open(spec_path, encoding='utf-8') as f:
            lines = f.read().splitlines()
        out_lines = []
        for line in lines:
            m = re.match(r'^\s*file\s+(.+?)\s*$', line)
            if not m:
                out_lines.append(line)
                continue
            ref = _strip_file_prefix(_ffmpeg_unquote(m.group(1)))
            path = ref if os.path.isabs(ref) else (
                os.path.join(os.path.dirname(spec_path), ref)
                if os.path.exists(os.path.join(os.path.dirname(spec_path), ref)) else os.path.abspath(ref))
            name = f'/work/in{len(inputs)}{posixpath.splitext(path)[1]}'
            inputs.append({'path': path, 'name': name})
            out_lines.append(f"file 'file:{name}'")
        mapped = spec_path + '.wasm.concat'
        with open(mapped, 'w', encoding='utf-8') as f:
            f.write('\n'.join(out_lines) + '\n')
        self._cleanup.append(mapped)
        name = f'/work/in{len(inputs)}.concat'
        inputs.append({'path': mapped, 'name': name})
        args[idx] = 'file:' + name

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
        finally:
            for path in self._cleanup:
                try:
                    os.remove(path)
                except OSError:
                    pass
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

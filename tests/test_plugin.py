"""Unit tests for web/py/ytdlp_web, run on desktop CPython with a fake JS host.

    python3 -m unittest discover -s tests -v      (after scripts/vendor.sh)

The vendored yt-dlp (web/vendor/yt-dlp.zip) and yt-dlp-ejs are imported
straight from their zips so the tests use exactly what the browser runs.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import types
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Browsers have no proxy environment; don't let the test machine's leak in.
for _k in list(os.environ):
    if _k.lower() in ('http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'):
        del os.environ[_k]
VENDOR = os.path.join(ROOT, 'web', 'vendor')
for z in ('yt-dlp.zip', 'yt-dlp-ejs.zip'):
    sys.path.insert(0, os.path.join(VENDOR, z))
sys.path.insert(0, os.path.join(ROOT, 'web', 'py'))


# ---------------------------------------------------------------- fake JS side
class _Bytes:
    def __init__(self, b):
        self.b = bytes(b)

    def to_bytes(self):
        return self.b


class _Res:
    def __init__(self, meta, data=None):
        self.meta = json.dumps(meta)
        self.data = _Bytes(data) if data is not None else None


class FakeHost:
    """Implements host ops in Python; tests register handlers per op."""
    mode = 'sync'

    def __init__(self):
        self.handlers = {}
        self.calls = []
        self.notes = []

    def on(self, op, fn):
        self.handlers[op] = fn

    def callSync(self, op, meta_json, data):
        meta = json.loads(meta_json)
        self.calls.append((op, meta))
        fn = self.handlers.get(op)
        if not fn:
            return _Res({'error': f'no fake for {op}'})
        out = fn(meta, bytes(data) if data is not None else None)
        meta_out, data_out = out if isinstance(out, tuple) else (out, None)
        return _Res(meta_out, data_out)

    def notify(self, kind, payload):
        self.notes.append((kind, json.loads(payload)))


FAKE = FakeHost()
js_mod = types.ModuleType('js')
js_mod.ytdlpHost = FAKE
sys.modules['js'] = js_mod
pyodide_mod = types.ModuleType('pyodide')
ffi_mod = types.ModuleType('pyodide.ffi')
ffi_mod.to_js = lambda mv: bytes(mv)
ffi_mod.jsnull = object()
ffi_mod.run_sync = lambda x: x
pyodide_mod.ffi = ffi_mod
sys.modules['pyodide'] = pyodide_mod
sys.modules['pyodide.ffi'] = ffi_mod

import yt_dlp  # noqa: E402
import ytdlp_web  # noqa: E402
from ytdlp_web import cli, ffmpeg, fd, host, jsc, rh  # noqa: E402

ytdlp_web.install()


def reset():
    FAKE.handlers.clear()
    FAKE.calls.clear()
    FAKE.notes.clear()
    rh._SIZE_HINTS.clear()


def make_ydl(**params):
    from yt_dlp import YoutubeDL
    return YoutubeDL({'quiet': True, 'no_warnings': True, 'noprogress': True, **params})


# ---------------------------------------------------------------- tests
class RequestHandlerTests(unittest.TestCase):
    def setUp(self):
        reset()

    def test_only_browser_handler(self):
        ydl = make_ydl()
        self.assertEqual(list(ydl._request_director.handlers), ['Browser'])

    def test_streamed_body_and_headers(self):
        chunks = [b'world', b'!']
        FAKE.on('http', lambda m, d: ({'status': 200, 'url': m['url'], 'headers': [['Content-Type', 'text/plain'], ['X-A', '1'], ['X-A', '2']], 'stream': 7}, b'hello '))
        FAKE.on('http_read', lambda m, d: ({'eof': len(chunks) == 1}, chunks.pop(0)))
        FAKE.on('http_close', lambda m, d: {})
        with make_ydl().urlopen('https://example.com/x') as res:
            self.assertEqual(res.read(), b'hello world!')
            self.assertEqual(res.headers.get_all('X-A'), ['1', '2'])

    def test_http_error_keeps_body(self):
        FAKE.on('http', lambda m, d: ({'status': 404, 'url': m['url'], 'headers': [], 'stream': None}, b'nope'))
        from yt_dlp.networking.exceptions import HTTPError
        with self.assertRaises(HTTPError) as cm:
            make_ydl().urlopen('https://example.com/missing')
        self.assertEqual(cm.exception.status, 404)
        self.assertEqual(cm.exception.response.read(), b'nope')

    def test_transport_error(self):
        FAKE.on('http', lambda m, d: {'error': 'bridge: Failed to fetch', 'kind': 'transport'})
        from yt_dlp.networking.exceptions import TransportError
        with self.assertRaises(TransportError):
            make_ydl().urlopen('https://example.com/x')

    def test_content_range_rebuilt_from_clen(self):
        url = 'https://rr1---sn-x.googlevideo.com/videoplayback?itag=18&clen=25'
        FAKE.on('http', lambda m, d: ({'status': 206, 'url': m['url'], 'headers': [['Content-Length', '10']], 'stream': None}, b'0123456789'))
        from yt_dlp.networking import Request
        with make_ydl().urlopen(Request(url, headers={'Range': 'bytes=10-19'})) as res:
            self.assertEqual(res.headers['Content-Range'], 'bytes 10-19/25')

    def test_content_range_rebuilt_from_learnt_size(self):
        url = 'https://cdn.example.com/f.mp4'
        rh.remember_size(url, 1000)
        FAKE.on('http', lambda m, d: ({'status': 206, 'url': m['url'], 'headers': [['Content-Length', '4']], 'stream': None}, b'abcd'))
        from yt_dlp.networking import Request
        with make_ydl().urlopen(Request(url, headers={'Range': 'bytes=0-3'})) as res:
            self.assertEqual(res.headers['Content-Range'], 'bytes 0-3/1000')

    def test_cookies_sent_and_stored(self):
        seen = {}

        def http(m, d):
            seen['headers'] = dict(m['headers'])
            return ({'status': 200, 'url': m['url'], 'headers': [['Set-Cookie', 'b=2; Domain=.example.com; Path=/']], 'stream': None}, b'')
        FAKE.on('http', http)
        ydl = make_ydl()
        import http.cookiejar
        ydl.cookiejar.set_cookie(http.cookiejar.Cookie(
            0, 'a', '1', None, False, '.example.com', True, True, '/', True, False, None, False, None, None, {}))
        ydl.urlopen('https://www.example.com/').read()
        self.assertEqual(seen['headers'].get('Cookie'), 'a=1')
        self.assertIn('b', {c.name for c in ydl.cookiejar})

    def test_short_206_reveals_total(self):
        # PY-1: fewer bytes than requested means EOF: total = last + 1, never '/*' then.
        FAKE.on('http', lambda m, d: ({'status': 206, 'url': m['url'], 'headers': [['Content-Length', '4']], 'stream': None}, b'wxyz'))
        from yt_dlp.networking import Request
        with make_ydl().urlopen(Request('https://cdn.example.com/short.bin', headers={'Range': 'bytes=10-1033'})) as res:
            self.assertEqual(res.headers['Content-Range'], 'bytes 10-13/14')

    def test_cookies_extracted_against_final_url(self):
        # PY-7
        FAKE.on('http', lambda m, d: ({'status': 200, 'url': 'https://player.cdn-host.example/embed/1',
                                       'headers': [['Set-Cookie', 'consent=yes; Domain=.cdn-host.example; Path=/']], 'stream': None}, b''))
        ydl = make_ydl()
        ydl.urlopen('https://site.example/v/1').read()
        self.assertIn(('.cdn-host.example', 'consent'), {(c.domain, c.name) for c in ydl.cookiejar})

    def test_data_url(self):
        with make_ydl().urlopen('data:text/plain;base64,aGk=') as res:
            self.assertEqual(res.read(), b'hi')

    def test_proxy_option_rejected(self):
        FAKE.on('http', lambda m, d: ({'status': 200, 'url': m['url'], 'headers': [], 'stream': None}, b''))
        from yt_dlp.networking.exceptions import RequestError
        with self.assertRaises(RequestError):
            make_ydl(proxy='http://127.0.0.1:1').urlopen('https://example.com/')


class HostTests(unittest.TestCase):
    def setUp(self):
        reset()

    def test_interrupt_raises_keyboardinterrupt(self):
        FAKE.on('sleep', lambda m, d: {'interrupt': True})
        with self.assertRaises(KeyboardInterrupt):
            host.call('sleep', {'seconds': 1})

    def test_error_kinds(self):
        FAKE.on('x', lambda m, d: {'error': 'nope', 'kind': 'refused'})
        with self.assertRaises(host.HostError) as cm:
            host.call('x')
        self.assertEqual(cm.exception.kind, 'refused')


class DownloaderTests(unittest.TestCase):
    def setUp(self):
        reset()
        self.tmp = tempfile.mkdtemp()

    def _fake_job(self, payload, chunk_seen):
        state = {'pos': 0}

        def dl_open(m, d):
            chunk_seen.update(m)
            state['pos'] = m['start']
            return {'job': 1, 'ranges': 3, 'route': 'test'}

        def dl_read(m, d):
            if state['pos'] >= len(payload):
                return {'eof': True}
            piece = payload[state['pos']:state['pos'] + 7]
            state['pos'] += len(piece)
            return ({'eof': False}, piece)
        FAKE.on('dl_open', dl_open)
        FAKE.on('dl_read', dl_read)
        FAKE.on('dl_close', lambda m, d: {})

    def test_parallel_download_writes_file_and_splits_for_N(self):
        payload = bytes(range(256)) * 40  # 10240 bytes
        opened = {}
        self._fake_job(payload, opened)
        ydl = make_ydl(concurrent_fragment_downloads=10)
        out = os.path.join(self.tmp, 'v.mp4')
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        info = {'url': 'https://x.googlevideo.com/v', 'filesize': len(payload),
                'downloader_options': {'http_chunk_size': 10 << 20}, 'http_headers': {}}
        self.assertTrue(dl.real_download(out, info))
        with open(out, 'rb') as f:
            self.assertEqual(f.read(), payload)
        self.assertEqual(opened['concurrency'], 10)
        self.assertEqual(opened['chunk'], 1 << 20)  # min(10 MiB, max(1 MiB, ceil(total/N)))
        self.assertFalse(os.path.exists(out + '.part'))

    def test_resume_from_part_file(self):
        payload = b'x' * 100
        opened = {}
        self._fake_job(payload, opened)
        out = os.path.join(self.tmp, 'r.mp4')
        with open(out + '.part', 'wb') as f:
            f.write(payload[:40])
        ydl = make_ydl()
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        self.assertTrue(dl.real_download(out, {'url': 'https://e.com/f', 'filesize': 100, 'http_headers': {}}))
        self.assertEqual(opened['start'], 40)
        with open(out, 'rb') as f:
            self.assertEqual(f.read(), payload)

    def test_short_download_raises_for_exact_size(self):
        payload = b'y' * 50
        self._fake_job(payload, {})
        ydl = make_ydl()
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        from yt_dlp.utils import ContentTooShortError
        with self.assertRaises(ContentTooShortError):  # clen= makes the size exact
            dl.real_download(os.path.join(self.tmp, 's.mp4'), {'url': 'https://x.googlevideo.com/v?clen=80', 'http_headers': {}})

    def test_advisory_filesize_accepts_real_end(self):
        # PY-2: info_dict['filesize'] is only a plan; the last range is open-ended.
        payload = b'z' * 50
        opened = {}
        self._fake_job(payload, opened)
        FAKE.on('http', lambda m, d: {'error': 'no HEAD', 'kind': 'transport'})  # probes fail
        ydl = make_ydl()
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        out = os.path.join(self.tmp, 'adv.mp4')
        self.assertTrue(dl.real_download(out, {'url': 'https://e.com/f', 'filesize': 80, 'http_headers': {}}))
        self.assertTrue(opened['open_end'])
        self.assertEqual(os.path.getsize(out), 50)

    def test_max_filesize_enforced(self):
        # PY-4
        self._fake_job(b'q' * 100, {})
        ydl = make_ydl(max_filesize=10)
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        out = os.path.join(self.tmp, 'big.mp4')
        self.assertFalse(dl.real_download(out, {'url': 'https://x.googlevideo.com/v?clen=100', 'http_headers': {}}))
        self.assertFalse(os.path.exists(out))
        self.assertNotIn('dl_open', [c[0] for c in FAKE.calls])

    def test_no_range_server_falls_back_to_stock(self):
        # PY-9: the page reports 'no-range'; BrowserHttpFD retries unchunked via HttpFD.
        FAKE.on('dl_open', lambda m, d: {'job': 1, 'ranges': 2})
        FAKE.on('dl_read', lambda m, d: {'error': 'the server ignores byte ranges', 'kind': 'no-range'})
        FAKE.on('dl_close', lambda m, d: {})
        seen = []

        def http(m, d):
            seen.append(dict(m['headers']))
            return ({'status': 200, 'url': m['url'], 'headers': [['Content-Length', '6']], 'stream': None}, b'abcdef')
        FAKE.on('http', http)
        ydl = make_ydl(concurrent_fragment_downloads=4)
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        out = os.path.join(self.tmp, 'nr.bin')
        self.assertTrue(dl.real_download(out, {'url': 'https://e.com/nr?clen=6', 'http_headers': {}}))
        with open(out, 'rb') as f:
            self.assertEqual(f.read(), b'abcdef')
        self.assertNotIn('Range', seen[-1])

    def test_chunk_size_and_retries_options(self):
        # PY-12: --http-chunk-size honoured with -N 1; infinite retries capped.
        opened = {}
        self._fake_job(b'c' * 100, opened)
        ydl = make_ydl(http_chunk_size=10, retries=float('inf'))
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        self.assertTrue(dl.real_download(os.path.join(self.tmp, 'c.bin'), {'url': 'https://x.googlevideo.com/v?clen=100', 'http_headers': {}}))
        self.assertEqual(opened['chunk'], 10)
        self.assertEqual(opened['retries'], fd.MAX_RETRIES)

    def test_ratelimit_uses_stock_httpfd(self):
        self._fake_job(b'r' * 10, {})
        FAKE.on('http', lambda m, d: ({'status': 200, 'url': m['url'], 'headers': [['Content-Length', '10']], 'stream': None}, b'r' * 10))
        FAKE.on('sleep', lambda m, d: {})
        ydl = make_ydl(ratelimit=1000)
        dl = fd.BrowserHttpFD(ydl, ydl.params)
        self.assertTrue(dl.real_download(os.path.join(self.tmp, 'rl.bin'), {'url': 'https://e.com/rl?clen=10', 'http_headers': {}}))
        self.assertNotIn('dl_open', [c[0] for c in FAKE.calls])

    def test_downloader_is_selected_for_https(self):
        from yt_dlp.downloader import get_suitable_downloader
        self.assertIs(get_suitable_downloader({'url': 'https://e.com/a.mp4', 'protocol': 'https'}, {}), fd.BrowserHttpFD)

    def test_dash_generator_is_prefetched_with_normalized_urls(self):
        # PY-3 / PY-11: DASH passes a generator; URLs must match yt-dlp's normalised request URLs.
        calls = []
        FAKE.on('prefetch', lambda m, d: calls.append(m) or {})
        ydl = make_ydl(concurrent_fragment_downloads=3)
        from yt_dlp.downloader.fragment import FragmentFD
        orig = fd._orig_dl_and_append
        fd._orig_dl_and_append = lambda self, ctx, fragments, info_dict, **kw: list(fragments) and True
        try:
            gen = ({'url': f'https://e.com/seg {i}|x.m4s', 'frag_index': i + 1} for i in range(4))
            FragmentFD(ydl, ydl.params).download_and_append_fragments({}, gen, {'http_headers': {}})
        finally:
            fd._orig_dl_and_append = orig
        self.assertEqual(calls[0]['concurrency'], 3)
        self.assertEqual(calls[0]['items'][0]['url'], 'https://e.com/seg%200%7Cx.m4s')
        self.assertEqual(calls[-1]['items'], [])  # leftovers dropped afterwards

    def test_fragment_prefetch_and_no_threads(self):
        calls = []
        FAKE.on('prefetch', lambda m, d: calls.append(m) or {})
        ydl = make_ydl(concurrent_fragment_downloads=4)
        from yt_dlp.downloader.fragment import FragmentFD
        called = {}

        def fake_orig(self, ctx, fragments, info_dict, **kw):
            called['n'] = self.params['concurrent_fragment_downloads']
            return True
        orig = fd._orig_dl_and_append
        fd._orig_dl_and_append = fake_orig
        try:
            fdl = FragmentFD(ydl, ydl.params)
            frags = [{'url': f'https://e.com/s{i}.ts', 'frag_index': i + 1} for i in range(5)]
            fdl.download_and_append_fragments({}, frags, {'http_headers': {'A': 'b'}})
        finally:
            fd._orig_dl_and_append = orig
        self.assertEqual(called['n'], 1)
        self.assertEqual(ydl.params['concurrent_fragment_downloads'], 4)
        self.assertEqual(calls[0]['concurrency'], 4)
        self.assertEqual([i['url'] for i in calls[0]['items']], [f['url'] for f in frags])


class FFmpegShimTests(unittest.TestCase):
    def setUp(self):
        reset()
        ffmpeg._info_cache = None
        FAKE.on('ffmpeg_info', lambda m, d: {'available': True,
                                            'bsfs': 'ffmpeg version 5.1.4 Copyright\n  libavformat    59. 27.100 / 59. 27.100\nBitstream filters:\naac_adtstoasc\nsetts\n',
                                            'version': 'ffmpeg version 5.1.4\n'})
        self.tmp = tempfile.mkdtemp()

    def test_detection(self):
        from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor
        FFmpegPostProcessor._version_cache = {None: None}
        FFmpegPostProcessor._features_cache = {}
        pp = FFmpegPostProcessor(make_ydl())
        self.assertTrue(pp.available)
        self.assertEqual(pp._version, '5.1.4')
        self.assertTrue(pp._features.get('setts'))

    def test_merge_argument_mapping(self):
        v = os.path.join(self.tmp, 'a b.f137.mp4')
        a = os.path.join(self.tmp, 'a b.f140.m4a')
        for p in (v, a):
            open(p, 'wb').close()
        out = os.path.join(self.tmp, 'a b.temp.mp4')
        seen = {}

        def run(m, d):
            seen.update(m)
            return {'code': 0, 'stdout': '', 'stderr': 'done\n'}
        FAKE.on('ffmpeg', run)
        from yt_dlp.postprocessor import ffmpeg as ffpp
        stdout, stderr, rc = ffpp.Popen.run(
            ['ffmpeg', '-y', '-loglevel', 'repeat+info', '-i', f'file:{v}', '-i', f'file:{a}', '-c', 'copy',
             '-map', '0:v:0', '-map', '1:a:0', '-movflags', '+faststart', f'file:{out}'],
            text=True, stdout=-1, stderr=-1, stdin=-1)
        self.assertEqual(rc, 0)
        self.assertEqual(stderr, 'done\n')
        self.assertEqual([i['path'] for i in seen['inputs']], [v, a])
        self.assertEqual(seen['outputs'], [{'path': out, 'name': '/work/out.mp4'}])
        self.assertIn('file:/work/in0.mp4', seen['args'])
        self.assertIn('file:/work/in1.m4a', seen['args'])
        self.assertEqual(seen['args'][-1], 'file:/work/out.mp4')

    def test_concat_spec_files_are_mapped(self):
        # PY-5: --sponsorblock-remove / --remove-chapters use the concat demuxer.
        from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor
        media = os.path.join(self.tmp, "it's [x].mp4")
        open(media, 'wb').close()
        out = os.path.join(self.tmp, 'o.temp.mp4')
        spec = out + '.concat'
        with open(spec, 'w') as f:
            f.writelines(FFmpegPostProcessor._concat_spec([media, media], [{'inpoint': 1}, {'outpoint': 9}]))
        seen = {}

        def run(m, d):
            seen.update(m)
            mapped = next(i for i in m['inputs'] if i['name'].endswith('.concat'))
            with open(mapped['path']) as f:
                seen['spec'] = f.read()
            return {'code': 0, 'stdout': '', 'stderr': ''}
        FAKE.on('ffmpeg', run)
        from yt_dlp.postprocessor import ffmpeg as ffpp
        _, _, rc = ffpp.Popen.run(['ffmpeg', '-y', '-hide_banner', '-nostdin', '-f', 'concat', '-safe', '0', '-i', f'file:{spec}',
                                   '-c', 'copy', f'file:{out}'], text=True, stdout=-1, stderr=-1, stdin=-1)
        self.assertEqual(rc, 0)
        self.assertEqual([i['path'] for i in seen['inputs'][:2]], [media, media])
        self.assertIn("file 'file:/work/in0.mp4'", seen['spec'])
        self.assertIn('inpoint 1', seen['spec'])
        self.assertTrue(seen['args'][seen['args'].index('-i') + 1].endswith('.concat'))
        self.assertFalse(os.path.exists(spec + '.wasm.concat'))  # temp spec cleaned up

    def test_ffprobe_maps_last_argument(self):
        f = os.path.join(self.tmp, 'x.mp4')
        open(f, 'wb').close()
        seen = {}
        FAKE.on('ffmpeg', lambda m, d: seen.update(m) or {'code': 0, 'stdout': '{"format": {}}', 'stderr': ''})
        from yt_dlp.postprocessor import ffmpeg as ffpp
        out, _, rc = ffpp.Popen.run(['ffprobe', '-show_format', '-print_format', 'json', f'file:{f}'], text=True, stdout=-1, stderr=-1)
        self.assertEqual(seen['prog'], 'ffprobe')
        self.assertEqual(seen['args'][-1], 'file:/work/in0.mp4')
        self.assertEqual(json.loads(out), {'format': {}})

    def test_other_programs_not_shimmed(self):
        # The shim only intercepts ffmpeg/ffprobe; anything else goes to the real
        # Popen (which raises OSError in Pyodide).
        from yt_dlp.utils import _utils
        self.assertNotIsInstance(_utils.Popen.__new__(_utils.Popen, ['definitely-not-a-program']), ffmpeg.FFmpegWasmPopen)

    def test_unavailable_when_no_wasm(self):
        ffmpeg._info_cache = None
        FAKE.on('ffmpeg_info', lambda m, d: {'available': False})
        from yt_dlp.utils import _utils
        with self.assertRaises(OSError):
            _utils.Popen(['ffmpeg', '-bsfs'])


class JscTests(unittest.TestCase):
    def test_stdin_drops_preprocessed_echo(self):
        p = jsc.BrowserJCP.__new__(jsc.BrowserJCP)
        p.__dict__['_lib_script'] = types.SimpleNamespace(code='var lib={};')
        p.__dict__['_core_script'] = types.SimpleNamespace(code='var jsc={default:x=>x};')
        from yt_dlp.extractor.youtube.jsc.provider import JsChallengeRequest, JsChallengeType, NChallengeInput
        req = JsChallengeRequest(JsChallengeType.N, NChallengeInput('https://www.youtube.com/s/player/x/base.js', ['abc']), 'vid')
        stdin = p._construct_stdin('PLAYER "output_preprocessed": true}', False, [req])
        self.assertNotIn(', "output_preprocessed": true})', stdin)
        self.assertIn('PLAYER \\"output_preprocessed\\": true}', stdin)  # player text untouched

    def test_runtime_registered(self):
        from yt_dlp.globals import supported_js_runtimes
        self.assertIs(supported_js_runtimes.value.get('browser'), jsc.BrowserJsRuntime)


class CliTests(unittest.TestCase):
    def test_argv_parsing(self):
        self.assertEqual(cli._parse_argv('yt-dlp -f mp4 -N 10 https://youtu.be/x'), ['-f', 'mp4', '-N', '10', 'https://youtu.be/x'])
        self.assertEqual(cli._parse_argv("python3 -m yt_dlp -f 'bv*+ba' URL"), ['-f', 'bv*+ba', 'URL'])
        self.assertEqual(cli._parse_argv('-F URL'), ['-F', 'URL'])

    def test_stdout_output_rejected(self):
        # PY-8
        reset()
        self.assertEqual(cli.run('yt-dlp -o - https://example.com/a.mp4'), 2)
        self.assertIs(sys.stdout, sys.__stdout__)
        self.assertEqual(cli.run('yt-dlp -o "unbalanced https://x'), 2)

    def test_version_run_exit_code(self):
        reset()
        old = cli.DOWNLOAD_DIR
        cli.DOWNLOAD_DIR = tempfile.mkdtemp()
        cwd = os.getcwd()
        try:
            code = cli.run('yt-dlp --version')
        finally:
            os.chdir(cwd)
            cli.DOWNLOAD_DIR = old
        self.assertEqual(code, 0)
        text = ''.join(p['text'] for k, p in FAKE.notes if k == 'out')
        self.assertIn(yt_dlp.version.__version__, text)


if __name__ == '__main__':
    unittest.main()

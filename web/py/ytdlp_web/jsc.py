"""YouTube JS challenge solving with the browser's own JavaScript engine.

Desktop yt-dlp pipes the yt-dlp-ejs solver script into deno/node/bun/quickjs.
In the browser we already *have* a JS engine, so the identical script is run
in a throwaway sandbox Worker (terminated after each run, with a timeout) and
its console output is returned. Script hashes are still verified by yt-dlp's
EJS base class exactly as on desktop.
"""
from __future__ import annotations

import json

from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP
from yt_dlp.extractor.youtube.jsc.provider import (
    JsChallengeProvider,
    JsChallengeProviderError,
    JsChallengeRequest,
    register_preference,
    register_provider,
)
from yt_dlp.extractor.youtube.pot._provider import BuiltinIEContentProvider
from yt_dlp.globals import supported_js_runtimes
from yt_dlp.utils import version_tuple
from yt_dlp.utils._jsruntime import JsRuntime, JsRuntimeInfo

from . import host

RUNTIME_NAME = 'browser'


class BrowserJsRuntime(JsRuntime):
    def _info(self):
        try:
            meta, _ = host.call('js_info')
        except host.HostError:
            return None
        version = meta.get('version') or '0'
        return JsRuntimeInfo(
            name=meta.get('name') or RUNTIME_NAME, path='(in-browser sandbox worker)',
            version=version, version_tuple=version_tuple(version, lenient=True), supported=True)


@register_provider
class BrowserJCP(EJSBaseJCP, BuiltinIEContentProvider):
    PROVIDER_NAME = 'browser'
    JS_RUNTIME_NAME = RUNTIME_NAME

    def _construct_stdin(self, player, preprocessed, requests, /):
        # yt-dlp keeps the preprocessed-player cache disabled, so don't ask the
        # solver to echo the ~4 MB preprocessed player back to us.
        stdin = super()._construct_stdin(player, preprocessed, requests)
        if not self._ENABLE_PREPROCESSED_PLAYER_CACHE:
            head, sep, tail = stdin.rpartition(', "output_preprocessed": true}')
            if sep:
                stdin = head + '}' + tail
        return stdin

    def _run_js_runtime(self, stdin: str, /) -> str:
        self.logger.debug(f'Running challenge solver in a sandboxed browser worker ({len(stdin)} chars)')
        try:
            meta, _ = host.call('js_run', {'code': stdin, 'timeout': 60})
        except host.HostError as e:
            raise JsChallengeProviderError(f'browser JS sandbox failed: {e}') from e
        if meta.get('stderr'):
            raise JsChallengeProviderError(f'Error running JS in browser: {meta["stderr"].strip()}')
        self.logger.debug(f'Challenge solver finished in {meta.get("ms", "?")} ms (sandbox: {meta.get("sandbox", "?")})')
        stdout = meta.get('stdout') or ''
        try:
            json.loads(stdout)
        except ValueError as e:
            raise JsChallengeProviderError(f'solver produced no JSON output: {stdout[:200]!r}') from e
        return stdout


@register_preference(BrowserJCP)
def _preference(provider: JsChallengeProvider, requests: list[JsChallengeRequest]) -> int:
    return 1000


def install():
    supported_js_runtimes.value[RUNTIME_NAME] = BrowserJsRuntime

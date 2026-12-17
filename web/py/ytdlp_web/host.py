"""Synchronous calls from Python (in the Pyodide worker) to the page's JS host.

yt-dlp is synchronous: it calls ``urlopen()`` and expects bytes back.  The
browser can only do networking asynchronously.  Two ways bridge that gap:

* ``jspi``: WebAssembly JavaScript Promise Integration.  Python calls
  ``pyodide.ffi.run_sync(promise)``; the WebAssembly stack is suspended until the
  promise settles while the worker's event loop keeps running.
* ``sw``: the worker issues a *synchronous* XMLHttpRequest to a magic URL; the
  page's service worker intercepts it and answers once the page has done the
  async work.  Works in browsers without JSPI.

Either way every call is ``call(op, meta) -> (meta, data)`` where ``meta`` is a
JSON-able dict and ``data`` optional bytes.  The JS side (``worker.js`` +
``app.js``) implements the operations.
"""
from __future__ import annotations

import json

import js  # provided by Pyodide

_MODE = None


class HostError(Exception):
    def __init__(self, message, kind='error', meta=None):
        super().__init__(message)
        self.kind = kind
        self.meta = meta or {}


def mode():
    global _MODE
    if _MODE is None:
        _MODE = str(js.ytdlpHost.mode)
    return _MODE


def _present(value):
    """False for None and for JS null/undefined (Pyodide maps null to ``jsnull``)."""
    if value is None:
        return False
    try:
        from pyodide.ffi import jsnull
        if value is jsnull:
            return False
    except ImportError:
        pass
    return type(value).__name__ not in ('JsNull', 'JsUndefined')


def _to_js_bytes(data):
    if data is None:
        return None
    from pyodide.ffi import to_js
    return to_js(memoryview(data))


def call(op: str, meta: dict | None = None, data: bytes | None = None):
    """Run host operation ``op`` and return ``(meta, data_bytes)``.  Raises HostError."""
    meta_json = json.dumps(meta or {}, separators=(',', ':'))
    payload = _to_js_bytes(data)
    if mode() == 'jspi':
        from pyodide.ffi import run_sync
        res = run_sync(js.ytdlpHost.callAsync(op, meta_json, payload))
    else:
        res = js.ytdlpHost.callSync(op, meta_json, payload)
    out_meta = json.loads(str(res.meta)) if _present(res.meta) else {}
    out_data = res.data.to_bytes() if _present(res.data) else b''
    if out_meta.get('interrupt'):
        raise KeyboardInterrupt
    if out_meta.get('error'):
        raise HostError(out_meta['error'], out_meta.get('kind', 'error'), out_meta)
    return out_meta, out_data


def notify(kind: str, payload: dict | None = None):
    """Fire-and-forget message to the page (worker postMessage is synchronous)."""
    js.ytdlpHost.notify(kind, json.dumps(payload or {}, separators=(',', ':')))

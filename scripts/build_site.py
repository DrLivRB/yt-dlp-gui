#!/usr/bin/env python3
"""Build the static, offline-capable site into dist/ (run scripts/vendor.sh first).

    python3 scripts/build_site.py                 # -> dist/, for GitHub Pages or any static host
    python3 scripts/build_site.py --keep-proxy    # the host also runs server/serve.py's /proxy

It copies web/ and makes two changes in the copy:

  * sw.js gets the list of files with their sha256. The service worker stores
    them in the visitor's browser, so later visits load without the server.
    Any changed file changes sw.js, which is how browsers notice an update.
  * index.html is told there is no /proxy, so the page doesn't ask for it.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, 'web')
REQUIRED = ('vendor/pyodide/pyodide.asm.wasm', 'vendor/yt-dlp.zip', 'vendor/yt-dlp-ejs.zip', 'vendor/ffmpeg/ffmpeg-core.wasm')
# Never requested by the app, so not worth storing in every visitor's browser.
NOT_CACHED = ('sw.js', 'vendor/manifest.json')
NOT_CACHED_SUFFIXES = ('.d.ts', '/package.json')


def replace_once(path: str, old: str, new: str) -> None:
    with open(path, encoding='utf-8', newline='') as f:
        text = f.read()
    if text.count(old) != 1:
        sys.exit(f'{path}: expected exactly one {old!r}, found {text.count(old)}')
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(text.replace(old, new))


def site_files(out: str) -> dict[str, str]:
    files = {}
    for base, _, names in os.walk(out):
        for name in names:
            path = os.path.join(base, name)
            rel = os.path.relpath(path, out).replace(os.sep, '/')
            if rel.startswith('.') or rel in NOT_CACHED or rel.endswith(NOT_CACHED_SUFFIXES):
                continue
            with open(path, 'rb') as f:
                # The page itself is requested as './', so it is listed as ''.
                files['' if rel == 'index.html' else rel] = hashlib.sha256(f.read()).hexdigest()
    return dict(sorted(files.items()))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', default=os.path.join(ROOT, 'dist'), help='output directory, replaced if it is an earlier build')
    ap.add_argument('--keep-proxy', action='store_true', help='let the page look for /proxy on the host')
    args = ap.parse_args()
    out = os.path.abspath(args.out)

    missing = [p for p in REQUIRED if not os.path.isfile(os.path.join(WEB, p))]
    if missing:
        sys.exit(f'missing in web/: {", ".join(missing)}\nrun scripts/vendor.sh first')
    if os.path.exists(out):
        # .nojekyll is only ever written by this script, so it marks an earlier build.
        if os.listdir(out) and not os.path.isfile(os.path.join(out, '.nojekyll')):
            sys.exit(f'{out} is not an earlier build; not replacing it')
        shutil.rmtree(out)

    shutil.copytree(WEB, out, ignore=shutil.ignore_patterns('__pycache__', '*.pyc', '.*'))
    # Without this, GitHub Pages' branch deploys drop files starting with "_" (__init__.py).
    open(os.path.join(out, '.nojekyll'), 'w').close()
    if not args.keep_proxy:
        replace_once(os.path.join(out, 'index.html'), 'name="ytdlp-proxy" content="auto"', 'name="ytdlp-proxy" content="none"')

    files = site_files(out)
    replace_once(os.path.join(out, 'sw.js'), 'const PRECACHE = null;', f'const PRECACHE = {json.dumps(files)};')
    size = sum(os.path.getsize(os.path.join(out, p or 'index.html')) for p in files)
    print(f'{out}: {len(files)} files stored offline, {size / 1048576:.1f} MiB')


if __name__ == '__main__':
    main()

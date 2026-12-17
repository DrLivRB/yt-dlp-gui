#!/usr/bin/env bash
# Fetch every third-party file the browser app needs into web/vendor/, so the
# site can be self-hosted with no CDN at runtime.
#
#   scripts/vendor.sh                      # latest yt-dlp release tag, pinned versions below
#   YTDLP_REF=2026.12.12 scripts/vendor.sh # a specific yt-dlp tag, branch or commit SHA
#   YTDLP_SRC=~/src/yt-dlp scripts/vendor.sh  # use your own (possibly patched) clone (copied, not modified)
#
# yt-dlp-ejs (the JS challenge solver) is pinned by yt-dlp itself; the matching
# version is read from the yt-dlp source unless EJS_VERSION is set.
#
# Produces:
#   web/vendor/pyodide/          Pyodide runtime (CPython compiled to WebAssembly)
#   web/vendor/yt-dlp.zip        the yt_dlp package (with lazy extractors) from the clone
#   web/vendor/yt-dlp-ejs.zip    yt-dlp's JavaScript challenge solver scripts
#   web/vendor/ffmpeg/           ffmpeg.wasm (single-threaded core) for merging/remuxing
#   web/vendor/manifest.json     versions + sha256 of everything above
set -euo pipefail

PYODIDE_VERSION="${PYODIDE_VERSION:-314.0.8}"
FFMPEG_VERSION="${FFMPEG_VERSION:-0.12.15}"
FFMPEG_UTIL_VERSION="${FFMPEG_UTIL_VERSION:-0.12.2}"
FFMPEG_CORE_VERSION="${FFMPEG_CORE_VERSION:-0.12.10}"
YTDLP_REPO="${YTDLP_REPO:-https://github.com/yt-dlp/yt-dlp.git}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/web/vendor"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

need() { command -v "$1" >/dev/null || { echo "missing required tool: $1" >&2; exit 1; }; }
need git; need python3; need npm; need tar

npm_fetch() { # <package> <version> <dest-dir>
  local tgz
  tgz="$(cd "$WORK" && npm pack --silent "$1@$2")"
  rm -rf "$3" && mkdir -p "$3"
  tar -xzf "$WORK/$tgz" -C "$3" --strip-components=1
}

echo "==> Pyodide $PYODIDE_VERSION"
npm_fetch pyodide "$PYODIDE_VERSION" "$WORK/pyodide"
rm -rf "$OUT/pyodide" && mkdir -p "$OUT/pyodide"
for f in pyodide.mjs pyodide.js pyodide.asm.mjs pyodide.asm.wasm python_stdlib.zip pyodide-lock.json package.json; do
  [ -f "$WORK/pyodide/$f" ] && cp "$WORK/pyodide/$f" "$OUT/pyodide/"
done

echo "==> yt-dlp"
SRC="$WORK/yt-dlp"
if [ -n "${YTDLP_SRC:-}" ]; then
  # Work on a copy so generating lazy_extractors.py doesn't touch your clone.
  mkdir -p "$SRC" && cp -R "$(cd "$YTDLP_SRC" && pwd)/yt_dlp" "$(cd "$YTDLP_SRC" && pwd)/devscripts" "$SRC/"
else
  REF="${YTDLP_REF:-}"
  if [ -z "$REF" ]; then
    REF="$(git ls-remote --tags --refs "$YTDLP_REPO" | awk -F/ '{print $3}' | grep -E '^[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[0-9]+)?$' | sort -V | tail -1)"
  fi
  echo "    fetching $YTDLP_REPO @ $REF"
  if printf '%s' "$REF" | grep -qE '^[0-9a-f]{7,40}$'; then
    git init -q "$SRC" && git -C "$SRC" fetch -q --depth 1 "$YTDLP_REPO" "$REF" && git -C "$SRC" -c advice.detachedHead=false checkout -q FETCH_HEAD
  else
    git -c advice.detachedHead=false clone -q --depth 1 --branch "$REF" "$YTDLP_REPO" "$SRC"
  fi
fi
YTDLP_VERSION="$(cd "$SRC" && python3 -c 'import yt_dlp.version as v; print(v.__version__)')"
( cd "$SRC" && python3 devscripts/make_lazy_extractors.py >/dev/null )
( cd "$SRC" && python3 - "$OUT/yt-dlp.zip" <<'EOF'
import os, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for base, dirs, files in os.walk('yt_dlp'):
        dirs[:] = [d for d in dirs if d != '__pycache__']
        for f in files:
            if f.endswith(('.py', '.pyi')) or f == 'py.typed':
                z.write(os.path.join(base, f))
EOF
)
echo "    yt-dlp $YTDLP_VERSION"
EJS_VERSION="${EJS_VERSION:-$(cd "$SRC" && python3 -c 'from yt_dlp.extractor.youtube.jsc._builtin.vendor._info import VERSION; print(VERSION)')}"

echo "==> yt-dlp-ejs $EJS_VERSION"
python3 -m pip download -q --no-deps --only-binary=:all: "yt-dlp-ejs==$EJS_VERSION" -d "$WORK/ejs" \
  || { echo "cannot fetch yt-dlp-ejs $EJS_VERSION (required by yt-dlp $YTDLP_VERSION)" >&2; exit 1; }
cp "$WORK"/ejs/yt_dlp_ejs-*.whl "$OUT/yt-dlp-ejs.zip"

echo "==> ffmpeg.wasm $FFMPEG_VERSION (core $FFMPEG_CORE_VERSION)"
rm -rf "$OUT/ffmpeg" && mkdir -p "$OUT/ffmpeg"
npm_fetch @ffmpeg/ffmpeg "$FFMPEG_VERSION" "$WORK/ffmpeg"
npm_fetch @ffmpeg/util "$FFMPEG_UTIL_VERSION" "$WORK/ffmpeg-util"
npm_fetch @ffmpeg/core "$FFMPEG_CORE_VERSION" "$WORK/ffmpeg-core"
cp -r "$WORK/ffmpeg/dist/esm" "$OUT/ffmpeg/ffmpeg"
cp -r "$WORK/ffmpeg-util/dist/esm" "$OUT/ffmpeg/util"
cp "$WORK/ffmpeg-core/dist/esm/ffmpeg-core.js" "$WORK/ffmpeg-core/dist/esm/ffmpeg-core.wasm" "$OUT/ffmpeg/"

echo "==> manifest"
python3 - "$OUT" "$PYODIDE_VERSION" "$YTDLP_VERSION" "$EJS_VERSION" "$FFMPEG_VERSION" "$FFMPEG_CORE_VERSION" <<'EOF'
import hashlib, json, os, sys
out, pyo, ytdlp, ejs, ff, ffcore = sys.argv[1:]
files = {}
for base, _, names in os.walk(out):
    for n in sorted(names):
        p = os.path.join(base, n)
        rel = os.path.relpath(p, out)
        if rel == 'manifest.json':
            continue
        files[rel] = hashlib.sha256(open(p, 'rb').read()).hexdigest()
json.dump({'pyodide': pyo, 'yt_dlp': ytdlp, 'yt_dlp_ejs': ejs, 'ffmpeg_wasm': ff,
           'ffmpeg_core': ffcore, 'files': files}, open(os.path.join(out, 'manifest.json'), 'w'), indent=1)
EOF
du -sh "$OUT"
echo "done: serve with  python3 server/serve.py"

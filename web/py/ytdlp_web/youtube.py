"""YouTube-specific adjustments for running inside a browser.

The TV clients (yt-dlp's default ``tv_samsung``) learn which player JS to use
from ``https://www.youtube.com/tv``, a page YouTube only serves in full to TV
User-Agents. Chromium-based browsers ignore a User-Agent set by a page, so
through the bridge that page has no player URL. Without the player there is no
signature timestamp, the player API answers UNPLAYABLE, and formats such as 18
silently disappear.

The page normally routes ``/tv`` through the server proxy (see web/host.js).
For static-only hosting, or if that fails, this falls back to
``/iframe_api``: a 1 KB script, identical for every User-Agent, that names the
current player ID. The TV variant of that player is used, and yt-dlp's own
variant-override logic still applies on top.
"""
from __future__ import annotations

import re

_IFRAME_API = 'https://www.youtube.com/iframe_api'
_PLAYER_ID_RE = r'player\\?/(?P<id>[0-9a-zA-Z_-]{8})\\?/'


def install():
    try:
        from yt_dlp.extractor.youtube._base import YoutubeBaseInfoExtractor
        from yt_dlp.extractor.youtube._video import YoutubeIE
    except ImportError:
        return
    if not hasattr(YoutubeBaseInfoExtractor, '_download_ytcfg'):
        return
    tv_path = getattr(YoutubeIE, '_PLAYER_JS_VARIANT_MAP', {}).get('tv', 'tv-player-ias.vflset/tv-player-ias.js')
    orig = YoutubeBaseInfoExtractor._download_ytcfg

    def _download_ytcfg(self, client, video_id):
        ytcfg = orig(self, client, video_id)
        if not client.startswith('tv') or (ytcfg or {}).get('PLAYER_JS_URL'):
            return ytcfg
        if not self._get_default_ytcfg(client).get('REQUIRE_JS_PLAYER', True):
            return ytcfg
        cache = self.__dict__.setdefault('_ytdlp_web_player_id', {})
        if 'id' not in cache:
            script = self._download_webpage(
                _IFRAME_API, video_id, fatal=False,
                note='Downloading iframe API (to find the player; the TV page needs a TV User-Agent)')
            cache['id'] = self._search_regex(_PLAYER_ID_RE, script or '', 'player id', default=None, group='id')
        if not cache['id']:
            return ytcfg
        ytcfg = dict(ytcfg or {})
        ytcfg['PLAYER_JS_URL'] = f'/s/player/{cache["id"]}/{tv_path}'
        self.write_debug(f'{client}: no player URL in client config; using {ytcfg["PLAYER_JS_URL"]} from the iframe API')
        return ytcfg

    YoutubeBaseInfoExtractor._download_ytcfg = _download_ytcfg

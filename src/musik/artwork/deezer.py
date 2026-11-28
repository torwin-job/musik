"""Album covers from the public Deezer API (no key, no account).

Deezer's open API returns album artwork (cover_xl) and does not return lyric
text or audio. A match has to be the same artist and the same album; an edition
suffix such as "(Remastered)" is allowed, a different artist is not.
"""

from __future__ import annotations

import json
import logging
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from musik.artwork.online import _edition_base, _norm

logger = logging.getLogger(__name__)

DEEZER_ALBUM_SEARCH = "https://api.deezer.com/search/album"
USER_AGENT = "musik/0.1.0 (self-hosted)"
# Deezer allows ~50 requests per 5 s and answers HTTP 200 with
# {"error": {"code": 4}} past that.
_QUOTA_CODE = 4
_QUOTA_RETRIES = 3
_sleep = time.sleep  # patched in tests


class RateLimited(RuntimeError):
    """Deezer keeps refusing requests; the batch should stop."""


def _request(url: str, *, timeout: float = 30.0) -> tuple[bytes, str]:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read(), (resp.headers.get("Content-Type") or "")


def _get_json(url: str, *, timeout: float = 30.0) -> Any:
    raw, _ = _request(url, timeout=timeout)
    return json.loads(raw.decode("utf-8"))


def _search(query: str, *, timeout: float) -> list[dict[str, Any]]:
    url = f"{DEEZER_ALBUM_SEARCH}?{urllib.parse.urlencode({'q': query, 'limit': 10})}"
    for attempt in range(_QUOTA_RETRIES + 1):
        data = _get_json(url, timeout=timeout)
        error = data.get("error") if isinstance(data, dict) else None
        if not error:
            items = data.get("data") if isinstance(data, dict) else None
            return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []
        if not isinstance(error, dict) or error.get("code") != _QUOTA_CODE:
            raise ValueError(f"deezer error: {error}")
        if attempt == _QUOTA_RETRIES:
            raise RateLimited("deezer quota exceeded")
        _sleep(5.0 * (attempt + 1))
    return []


def _artist_name(item: dict[str, Any]) -> str:
    artist = item.get("artist")
    if isinstance(artist, dict):
        return str(artist.get("name") or "")
    return str(artist or "")


def _album_score(got: Any, album: str) -> int:
    """0 = no match, 1 = same album with a different edition suffix, 2 = exact."""
    left = _norm(got)
    right = _norm(album)
    if not left or not right:
        return 0
    if left == right:
        return 2
    if _edition_base(left) == _edition_base(right):
        return 1
    return 0


def _cover_url(item: dict[str, Any]) -> str:
    url = str(item.get("cover_xl") or item.get("cover_big") or "").strip()
    # Albums without art use an empty image hash: ".../cover//1000x1000-...".
    if not url or "/cover//" in url or not str(item.get("md5_image") or "").strip():
        return ""
    return url


def _image(raw: bytes) -> bool:
    if raw[:3] == b"\xff\xd8\xff":
        return True
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return True
    return len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"


def pick_album(items: list[dict[str, Any]], *, artist: str, album: str) -> dict[str, Any] | None:
    """Highest-scoring album that is this artist and still has a real cover."""
    best: dict[str, Any] | None = None
    best_score = 0
    for item in items:
        if _norm(_artist_name(item)) != _norm(artist):
            continue
        score = _album_score(item.get("title"), album)
        if score > best_score and _cover_url(item):
            best = item
            best_score = score
    return best


def fetch_album_cover(artist: str, album: str, *, timeout: float = 30.0) -> bytes | None:
    """Download one album cover, or None when Deezer has no exact match.

    Network and quota failures raise. A download that is not an image is a miss.
    """
    artist = str(artist or "").strip()
    album = str(album or "").strip()
    if not artist or not album:
        return None
    picked = pick_album(_search(f"{artist} {album}", timeout=timeout), artist=artist, album=album)
    if picked is None:
        return None
    url = _cover_url(picked)
    try:
        raw, _ = _request(url, timeout=timeout)
    except (urllib.error.URLError, OSError):
        logger.exception("deezer cover download failed: %s", url)
        raise
    if not _image(raw):
        return None
    return raw

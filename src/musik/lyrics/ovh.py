"""Plain lyrics from lyrics.ovh. No account and no synced lines.

The host is slower than LRCLIB and often answers 404 after a few seconds,
so callers keep the timeout short and only ask it when LRCLIB had no text.
"""

from __future__ import annotations

import json
import logging
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

logger = logging.getLogger(__name__)

USER_AGENT = "musik/0.1.0 (self-hosted)"


def fetch_lyrics(*, artist: str, title: str, timeout: float = 3.0) -> dict[str, Any] | None:
    artist = (artist or "").strip()
    title = (title or "").strip()
    if not artist or not title:
        return None
    path = urllib.parse.quote(artist, safe="") + "/" + urllib.parse.quote(title, safe="")
    url = f"https://api.lyrics.ovh/v1/{path}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError:
        return None
    except Exception:
        logger.info("lyrics.ovh lookup failed for %s — %s", artist, title)
        return None
    if not isinstance(data, dict):
        return None
    text = str(data.get("lyrics") or "").strip()
    if not text:
        return None
    return {
        "plain_lyrics": text,
        "synced_lyrics": "",
        "instrumental": False,
        "source": "lyrics.ovh",
        "source_id": "",
    }

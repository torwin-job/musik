"""Covers from Deezer and lyrics from LRCLIB for tracks scanned from disc.

Neither API needs an account. Audio files are not downloaded or replaced.
A cover already stored for the album, or a cover file sitting in the album
folder, is left in place. One Deezer search serves every track of that album.
"""

from __future__ import annotations

import logging
import re
import time
from pathlib import Path
from typing import Any, Callable

from musik.artwork.deezer import RateLimited, fetch_album_cover
from musik.artwork.pipeline import (
    _miss_cutoff,
    _use_folder_covers,
    album_key,
    save_cover,
)
from musik.db.schema import connect
from musik.db.store import (
    list_tracks_needing_artwork,
    recent_artwork_misses,
    record_artwork_lookup,
    save_artwork_path,
)
from musik.lyrics.pipeline import fetch_library_lyrics

logger = logging.getLogger(__name__)
_sleep = time.sleep  # patched in tests
# Some rips keep the disc name in the filename instead of the album tag:
# LUMEN — Ночь [альбом "Покажите Солнце", 2020]
_ALBUM_IN_TITLE = re.compile(r'\[альбом\s+"([^"]+)"(?:,\s*\d{4})?\]', re.IGNORECASE)


def _same(left: str, right: str) -> bool:
    return " ".join(left.split()).casefold() == " ".join(right.split()).casefold()


def prepare_tags(track: dict[str, Any]) -> tuple[str, str, str]:
    """Artist, title and album to send to Deezer and LRCLIB.

    Stored tags stay as they are. A title that repeats the artist and hides the
    album in brackets is only cleaned for the lookup.
    """
    artist = str(track.get("artist") or "").strip()
    title = str(track.get("title") or "").strip()
    album = str(track.get("album") or "").strip()
    found = _ALBUM_IN_TITLE.search(title)
    if found and not album:
        album = found.group(1).strip()
    title = _ALBUM_IN_TITLE.sub("", title).strip()
    for sep in (" — ", " – ", " - "):
        if sep not in title:
            continue
        head, tail = title.split(sep, 1)
        if _same(head, artist) and tail.strip():
            title = tail.strip()
        break
    return artist, title, album


def _tracks_with_album_in_title() -> list[dict[str, Any]]:
    """Tracks with an empty album tag whose title still names the disc."""
    sql = """
        SELECT t.id, t.path, t.file_md5, t.artist AS artist, t.title, t.album, t.artwork_path
        FROM tracks t
        WHERE t.is_active = 1 AND COALESCE(t.is_duplicate_of, 0) = 0
          AND trim(COALESCE(t.artist, '')) != ''
          AND trim(COALESCE(t.album, '')) = ''
          AND t.file_md5 IS NOT NULL AND t.file_md5 != ''
    """
    with connect() as conn:
        rows = [dict(row) for row in conn.execute(sql).fetchall()]
    found: list[dict[str, Any]] = []
    for row in rows:
        artist, title, album = prepare_tags(row)
        if not album:
            continue
        row["artist"] = artist
        row["title"] = title
        row["album"] = album
        found.append(row)
    return found


def deezer_key(artist: str, album: str) -> str:
    """Miss key separate from the iTunes lookup, so one source does not block the other."""
    return f"deezer|{album_key(artist, album)}"


def _report(on_progress: Callable[[dict[str, Any]], None] | None, **payload: Any) -> None:
    if on_progress is not None:
        on_progress(payload)


def _covers(
    *,
    limit: int | None,
    force: bool,
    delay_sec: float,
    on_progress: Callable[[dict[str, Any]], None] | None,
) -> dict[str, Any]:
    tracks = list_tracks_needing_artwork(limit=limit if force else None, force=force)
    tracks.extend(_tracks_with_album_in_title())
    local_ids: list[int] = []
    if not force:
        tracks = [
            t
            for t in tracks
            if not t.get("artwork_path") or not Path(str(t["artwork_path"])).is_file()
        ]
        tracks = _use_folder_covers(tracks, local_ids)
        recent = recent_artwork_misses(_miss_cutoff())
        tracks = [
            t
            for t in tracks
            if deezer_key(str(t.get("artist") or ""), str(t.get("album") or "")) not in recent
        ]
        if limit is not None:
            tracks = tracks[:limit]

    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for track in tracks:
        key = (str(track.get("artist") or ""), str(track.get("album") or ""))
        groups.setdefault(key, []).append(track)

    found = 0
    missing = 0
    failed = 0
    errors: list[str] = []
    rate_limited = False
    done = 0
    pending = list(groups.items())
    for index, ((artist, album), group) in enumerate(pending):
        hit = None
        looked_up = False
        try:
            hit = fetch_album_cover(artist=artist, album=album)
        except RateLimited as exc:
            logger.warning("deezer covers stopped: %s", exc)
            rate_limited = True
            failed += sum(len(item) for _, item in pending[index:])
            errors.append(f"{artist} — {album}: {exc}")
            break
        except Exception as exc:  # noqa: BLE001
            logger.exception("deezer cover failed album=%s — %s", artist, album)
            failed += len(group)
            errors.append(f"{artist} — {album}: {exc}")
            hit = None
            looked_up = False
        else:
            looked_up = True
        if looked_up:
            record_artwork_lookup(deezer_key(artist, album), found=hit is not None)
        if looked_up and hit is None:
            missing += len(group)
        elif hit is not None:
            saved = 0
            for track in group:
                try:
                    path = save_cover(str(track["file_md5"]), hit, overwrite=force)
                    save_artwork_path(int(track["id"]), path)
                    saved += 1
                except Exception as exc:  # noqa: BLE001
                    logger.exception("deezer cover save failed track_id=%s", track.get("id"))
                    failed += 1
                    errors.append(f"{track.get('id')}: {exc}")
            found += saved
        done += len(group)
        _report(
            on_progress,
            phase="deezer",
            pct=round(60.0 * done / len(tracks), 1) if tracks else 60.0,
            message=f"обложки {done}/{len(tracks)} · {artist} — {album}",
        )
        if delay_sec > 0:
            _sleep(delay_sec)

    if not tracks:
        _report(on_progress, phase="deezer", pct=60.0, message="обложки уже есть")
    return {
        "local": len(local_ids),
        "queued": len(tracks),
        "found": found,
        "missing": missing,
        "failed": failed,
        "rate_limited": rate_limited,
        "errors": errors[:20],
    }


def enrich_library(
    *,
    limit: int | None = None,
    force: bool = False,
    delay_sec: float = 0.4,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Update existing tracks: Deezer covers, then lyrics from LRCLIB and lyrics.ovh."""
    covers = _covers(limit=limit, force=force, delay_sec=delay_sec, on_progress=on_progress)
    base = 60.0 if covers["queued"] or covers["local"] else 0.0
    span = 40.0 if base else 100.0

    def lyrics_progress(info: dict[str, Any]) -> None:
        pct = float(info.get("pct") or 0)
        _report(
            on_progress,
            phase="deezer",
            pct=round(base + pct / 100.0 * span, 1),
            message=f"тексты {info.get('done')}/{info.get('total')}",
        )

    lyrics = fetch_library_lyrics(
        limit=limit,
        force=force,
        # Deezer can be asked faster than LRCLIB. A zero delay in tests stays zero.
        delay_sec=0.0 if delay_sec <= 0 else 0.7,
        on_progress=lyrics_progress,
        prepare=prepare_tags,
    )
    if lyrics.total == 0:
        _report(on_progress, phase="deezer", pct=100.0, message="тексты уже есть")
    return {
        "covers": covers,
        "lyrics": {
            "queued": lyrics.total,
            "found": lyrics.found,
            "missing": lyrics.missing,
            "failed": lyrics.failed,
        },
    }

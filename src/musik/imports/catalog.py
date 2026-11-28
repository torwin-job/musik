"""Apply the catalog a plugin attached to an import.

The scanner creates tracks from the audio files. This step fills the fields a
file does not carry: title, artist, album, lyrics, and a cover image the
plugin wrote next to the audio.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import select

from musik.config import get_settings
from musik.db.models import Track
from musik.db.schema import connect, utcnow
from musik.db.store import set_genres
from musik.lyrics.store import upsert_lyrics


def apply_import_catalog(catalog: dict[str, Any] | None) -> dict[str, Any]:
    """Update tracks that the latest scan already stored. Unknown paths are skipped."""
    catalog = catalog or {}
    tracks = catalog.get("tracks") if isinstance(catalog.get("tracks"), list) else []
    albums = catalog.get("albums") if isinstance(catalog.get("albums"), list) else []
    root = get_settings().library.resolve()
    applied = 0
    lyrics = 0
    covers = 0
    pending_genres: list[tuple[int, list[str]]] = []
    pending_lyrics: list[tuple[int, str, str]] = []
    with connect() as conn:
        session = conn.session
        for entry in tracks:
            if not isinstance(entry, dict):
                continue
            track = _track_for(session, root, entry.get("path"))
            if track is None:
                continue
            _fill_track(track, entry)
            if _assign_cover(track, root, entry.get("cover")):
                covers += 1
            applied += 1
            genres = entry.get("genres")
            if isinstance(genres, list) and genres:
                pending_genres.append((int(track.id), [str(name) for name in genres if str(name).strip()]))
            plain = str(entry.get("lyrics") or "")
            synced = str(entry.get("synced_lyrics") or "")
            if plain or synced:
                pending_lyrics.append((int(track.id), plain, synced))
        session.flush()
        for entry in albums:
            if not isinstance(entry, dict):
                continue
            covers += _fill_album(session, root, entry)
    for track_id, names in pending_genres:
        set_genres(track_id, names)
    for track_id, plain, synced in pending_lyrics:
        upsert_lyrics(track_id, plain_lyrics=plain, synced_lyrics=synced, source="plugin", status="ready")
        lyrics += 1
    return {"tracks": applied, "albums": len(albums), "lyrics": lyrics, "covers": covers}


def _track_for(session: Any, root: Path, relative: object) -> Track | None:
    target = _inside(root, relative)
    if target is None:
        return None
    return session.scalar(select(Track).where(Track.path == str(target)))


def _inside(root: Path, relative: object) -> Path | None:
    if not isinstance(relative, str) or not relative or relative.startswith("/") or ".." in relative.split("/"):
        return None
    target = (root / relative).resolve()
    if root != target and root not in target.parents:
        return None
    return target


def _fill_track(track: Track, entry: dict[str, Any]) -> None:
    for key in ("title", "artist", "album", "album_artist"):
        value = entry.get(key)
        if isinstance(value, str) and value.strip():
            setattr(track, key, value.strip())
    number = entry.get("track_number")
    if isinstance(number, int) and not isinstance(number, bool):
        track.track_number = number
    year = entry.get("year")
    if isinstance(year, int) and not isinstance(year, bool):
        track.year = year
    track.updated_at = utcnow()


def _assign_cover(track: Track, root: Path, relative: object) -> bool:
    cover = _inside(root, relative)
    if cover is None or not cover.is_file():
        return False
    track.artwork_path = str(cover)
    return True


def _fill_album(session: Any, root: Path, entry: dict[str, Any]) -> int:
    title = str(entry.get("title") or "").strip()
    artist = str(entry.get("artist") or "").strip()
    if not title or not artist:
        return 0
    cover = _inside(root, entry.get("cover"))
    cover_path = str(cover) if cover is not None and cover.is_file() else ""
    year = entry.get("year") if isinstance(entry.get("year"), int) else None
    used = 0
    rows = session.scalars(select(Track).where(Track.album == title)).all()
    for track in rows:
        owner = (track.album_artist or track.artist or "").strip()
        if _same(owner, artist) or _same(track.artist or "", artist):
            if cover_path and not track.artwork_path:
                track.artwork_path = cover_path
                used += 1
            if year is not None and track.year is None:
                track.year = year
            track.updated_at = utcnow()
    return used


def _same(left: str, right: str) -> bool:
    return " ".join(left.split()).casefold() == " ".join(right.split()).casefold()

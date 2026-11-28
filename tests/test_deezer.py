"""Deezer covers and LRCLIB lyrics attach to tracks that are already scanned."""

from pathlib import Path

from musik.artwork.deezer import RateLimited, fetch_album_cover, pick_album
from musik.config import get_settings
from musik.db import ensure_db
from musik.db.schema import connect
from musik.db.store import upsert_track
from musik.enrich.library import enrich_library, prepare_tags
from musik.lyrics.store import get_lyrics


def _album(title, artist, *, md5="abc", cover="https://cdn.example/cover.jpg"):
    return {
        "title": title,
        "md5_image": md5,
        "cover_xl": cover,
        "artist": {"name": artist},
    }


def test_prepare_tags_reads_album_hidden_in_the_title():
    artist, title, album = prepare_tags({
        "artist": "Lumen",
        "title": 'LUMEN — Ночь [альбом "Покажите Солнце", 2020]',
        "album": None,
    })
    assert artist == "Lumen"
    assert title == "Ночь"
    assert album == "Покажите Солнце"


def test_enrich_uses_album_named_only_in_the_title(tmp_path: Path, monkeypatch, test_database):
    monkeypatch.setenv("MUSIK_ARTWORK_CACHE", str(tmp_path / "artwork"))
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path / "data"))
    test_database(tmp_path / "data" / "db" / "t.db")
    get_settings.cache_clear()
    ensure_db()
    upsert_track({
        "path": str(tmp_path / "a.flac"),
        "title": 'LUMEN — Ночь [альбом "Покажите Солнце", 2020]',
        "artist": "Lumen",
        "album": "",
        "file_md5": "md5-a",
        "duration": 200,
    })
    seen = {}

    def cover(*, artist, album):
        seen["artist"] = artist
        seen["album"] = album
        return b"\xff\xd8\xff\x00cover"

    monkeypatch.setattr("musik.enrich.library.fetch_album_cover", cover)
    monkeypatch.setattr("musik.enrich.library._sleep", lambda *_: None)
    monkeypatch.setattr("musik.lyrics.pipeline.fetch_lyrics", lambda **kwargs: None)
    monkeypatch.setattr("musik.lyrics.pipeline.fetch_ovh", lambda **kwargs: None)

    result = enrich_library(delay_sec=0)
    assert seen == {"artist": "Lumen", "album": "Покажите Солнце"}
    assert result["covers"]["found"] == 1


def test_pick_album_keeps_exact_artist_and_edition_suffix():
    chosen = pick_album(
        [
            _album("OK Computer", "Someone", md5="nope", cover="https://cdn.example/other.jpg"),
            _album("OK Computer (Remastered)", "Radiohead", md5="yes", cover="https://cdn.example/ok.jpg"),
        ],
        artist="radiohead",
        album="OK Computer",
    )
    assert chosen["md5_image"] == "yes"


def test_pick_album_skips_placeholder_cover():
    assert pick_album(
        [_album("OK Computer", "Radiohead", md5="", cover="https://cdn.example/cover//1000.jpg")],
        artist="Radiohead",
        album="OK Computer",
    ) is None


def test_fetch_album_cover_downloads_the_matching_image(monkeypatch):
    monkeypatch.setattr(
        "musik.artwork.deezer._search",
        lambda *args, **kwargs: [
            _album("OK Computer", "Radiohead"),
            _album("OK Computer", "Other", md5="zzz", cover="https://cdn.example/other.jpg"),
        ],
    )
    seen = {}

    def grab(url, **kwargs):
        seen["url"] = url
        return b"\xff\xd8\xff\x00", "image/jpeg"

    monkeypatch.setattr("musik.artwork.deezer._request", grab)
    raw = fetch_album_cover(artist="Radiohead", album="OK Computer")
    assert raw.startswith(b"\xff\xd8")
    assert seen["url"] == "https://cdn.example/cover.jpg"


def test_enrich_writes_cover_and_lyrics_then_skips_them(tmp_path: Path, monkeypatch, test_database):
    monkeypatch.setenv("MUSIK_ARTWORK_CACHE", str(tmp_path / "artwork"))
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path / "data"))
    test_database(tmp_path / "data" / "db" / "t.db")
    get_settings.cache_clear()
    ensure_db()
    first = upsert_track({
        "path": str(tmp_path / "a.flac"),
        "title": "Creep",
        "artist": "Radiohead",
        "album": "Pablo Honey",
        "file_md5": "md5-a",
        "duration": 238,
    })
    second = upsert_track({
        "path": str(tmp_path / "b.flac"),
        "title": "Anyone Can Play Guitar",
        "artist": "Radiohead",
        "album": "Pablo Honey",
        "file_md5": "md5-b",
        "duration": 214,
    })
    calls = {"covers": 0}

    def cover(**kwargs):
        calls["covers"] += 1
        return b"\xff\xd8\xff\x00cover"

    monkeypatch.setattr("musik.enrich.library.fetch_album_cover", cover)
    monkeypatch.setattr("musik.enrich.library._sleep", lambda *_: None)
    monkeypatch.setattr(
        "musik.lyrics.pipeline.fetch_lyrics",
        lambda **kwargs: {"plain_lyrics": "текст", "synced_lyrics": "", "source": "lrclib", "source_id": "1"},
    )
    monkeypatch.setattr("musik.lyrics.pipeline.fetch_ovh", lambda **kwargs: None)

    result = enrich_library(delay_sec=0)
    assert result["covers"]["found"] == 2
    assert result["lyrics"]["found"] == 2
    assert calls["covers"] == 1
    with connect() as conn:
        paths = {
            row[0]
            for row in conn.execute("SELECT artwork_path FROM tracks WHERE id IN (:a, :b)", {"a": first, "b": second})
        }
    assert len(paths) == 2
    assert all(path and Path(path).is_file() for path in paths)
    assert get_lyrics(first)["plain_lyrics"] == "текст"

    again = enrich_library(delay_sec=0)
    assert again["covers"]["queued"] == 0
    assert again["lyrics"]["queued"] == 0
    assert calls["covers"] == 1


def test_enrich_does_not_remember_a_rate_limit_as_a_miss(tmp_path: Path, monkeypatch, test_database):
    monkeypatch.setenv("MUSIK_ARTWORK_CACHE", str(tmp_path / "artwork"))
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path / "data"))
    test_database(tmp_path / "data" / "db" / "t.db")
    get_settings.cache_clear()
    ensure_db()
    upsert_track({
        "path": str(tmp_path / "a.flac"),
        "title": "Creep",
        "artist": "Radiohead",
        "album": "Pablo Honey",
        "file_md5": "md5-a",
        "duration": 238,
    })

    def limited(**kwargs):
        raise RateLimited("quota")

    monkeypatch.setattr("musik.enrich.library.fetch_album_cover", limited)
    monkeypatch.setattr("musik.enrich.library._sleep", lambda *_: None)
    monkeypatch.setattr("musik.lyrics.pipeline.fetch_lyrics", lambda **kwargs: None)
    monkeypatch.setattr("musik.lyrics.pipeline.fetch_ovh", lambda **kwargs: None)

    result = enrich_library(delay_sec=0)
    assert result["covers"]["rate_limited"] is True
    assert result["covers"]["found"] == 0
    with connect() as conn:
        rows = conn.execute("SELECT album_key FROM artwork_lookups").fetchall()
    assert rows == []

"""A plugin catalog fills tags, lyrics, and covers after the file is in the library."""

from pathlib import Path

from musik.config import get_settings
from musik.db import ensure_db
from musik.db.schema import connect
from musik.db.store import upsert_track
from musik.imports.catalog import apply_import_catalog


def test_catalog_fills_track_album_cover_and_lyrics(tmp_path: Path, monkeypatch, test_database) -> None:
    library = tmp_path / "music"
    folder = library / "imports" / "deezer"
    folder.mkdir(parents=True)
    first = folder / "01.mp3"
    second = folder / "02.mp3"
    cover = folder / "cover.jpg"
    first.write_bytes(b"a")
    second.write_bytes(b"b")
    cover.write_bytes(b"jpeg")
    monkeypatch.setenv("MUSIK_LIBRARY", str(library))
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path / "data"))
    test_database(tmp_path / "data" / "db" / "t.db")
    get_settings.cache_clear()
    ensure_db()
    upsert_track({"path": str(first.resolve()), "title": "raw", "artist": "raw", "album": "raw", "file_md5": "a"})
    upsert_track({
        "path": str(second.resolve()), "title": "Two", "artist": "Artist", "album": "Album", "file_md5": "b",
    })

    applied = apply_import_catalog({
        "tracks": [{
            "path": "imports/deezer/01.mp3",
            "title": "Song",
            "artist": "Artist",
            "album": "Album",
            "album_artist": "Artist",
            "track_number": 1,
            "year": 2020,
            "genres": ["pop"],
            "lyrics": "line one\nline two",
            "cover": "imports/deezer/cover.jpg",
        }],
        "albums": [{
            "title": "Album",
            "artist": "Artist",
            "year": 1999,
            "cover": "imports/deezer/cover.jpg",
        }],
    })
    assert applied["tracks"] == 1
    assert applied["lyrics"] == 1

    with connect() as conn:
        rows = conn.execute(
            "SELECT title, artist, album, artwork_path, year FROM tracks ORDER BY title"
        ).fetchall()
        lyrics = conn.execute("SELECT plain_lyrics, source FROM lyrics").fetchone()
        genre = conn.execute(
            """
            SELECT g.name FROM genres g
            JOIN track_genres tg ON tg.genre_id = g.id
            JOIN tracks t ON t.id = tg.track_id
            WHERE t.title = 'Song'
            """
        ).fetchone()
    by_title = {row["title"]: row for row in rows}
    assert by_title["Song"]["artist"] == "Artist"
    assert by_title["Song"]["album"] == "Album"
    assert by_title["Song"]["artwork_path"].endswith("cover.jpg")
    assert by_title["Two"]["artwork_path"].endswith("cover.jpg")
    assert by_title["Two"]["year"] == 1999
    assert lyrics["plain_lyrics"] == "line one\nline two"
    assert lyrics["source"] == "plugin"
    assert genre["name"] == "pop"
    get_settings.cache_clear()

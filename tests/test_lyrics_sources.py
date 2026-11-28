"""Lyrics lookup uses LRCLIB, then lyrics.ovh, and remembers a double miss."""

from pathlib import Path

from musik.config import get_settings
from musik.db import ensure_db
from musik.db.store import upsert_track
from musik.lyrics.ovh import fetch_lyrics as fetch_ovh
from musik.lyrics.pipeline import resolve_lyrics
from musik.lyrics.store import list_tracks_needing_lyrics, upsert_lyrics


def test_resolve_asks_ovh_when_lrclib_misses(monkeypatch):
    monkeypatch.setattr("musik.lyrics.pipeline.fetch_lyrics", lambda **kwargs: None)
    monkeypatch.setattr(
        "musik.lyrics.pipeline.fetch_ovh",
        lambda **kwargs: {
            "plain_lyrics": "текст",
            "synced_lyrics": "",
            "source": "lyrics.ovh",
            "source_id": "",
            "instrumental": False,
        },
    )
    hit = resolve_lyrics(artist="Radiohead", title="Creep")
    assert hit["source"] == "lyrics.ovh"
    assert hit["plain_lyrics"] == "текст"


def test_ovh_reads_plain_lyrics(monkeypatch):
    def fake(req, timeout=None):
        assert req.full_url.endswith("/Radiohead/Creep")

        class Resp:
            def read(self):
                return b'{"lyrics":"  hello  "}'

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        return Resp()

    monkeypatch.setattr("musik.lyrics.ovh.urllib.request.urlopen", fake)
    hit = fetch_ovh(artist="Radiohead", title="Creep", timeout=1)
    assert hit["plain_lyrics"] == "hello"
    assert hit["source"] == "lyrics.ovh"


def test_recent_double_miss_is_not_fetched_again(tmp_path: Path, monkeypatch, test_database):
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path / "data"))
    test_database(tmp_path / "data" / "db" / "t.db")
    get_settings.cache_clear()
    ensure_db()
    both = upsert_track({
        "path": str(tmp_path / "a.flac"),
        "title": "Creep",
        "artist": "Radiohead",
        "album": "Pablo Honey",
        "file_md5": "a",
    })
    only_lrclib = upsert_track({
        "path": str(tmp_path / "b.flac"),
        "title": "Night",
        "artist": "Lumen",
        "album": "Sun",
        "file_md5": "b",
    })
    upsert_lyrics(both, status="missing", source="lrclib,lyrics.ovh", error="not found")
    upsert_lyrics(only_lrclib, status="missing", source="lrclib", error="not found")

    ids = {row["id"] for row in list_tracks_needing_lyrics()}
    assert both not in ids
    assert only_lrclib in ids
    forced = {row["id"] for row in list_tracks_needing_lyrics(force=True)}
    assert both in forced

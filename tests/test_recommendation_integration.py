from __future__ import annotations

import json
from datetime import datetime, timezone

import numpy as np

from musik.brain import generators, mixes
from musik.brain.store import latest_playlist
from musik.config import get_settings
from musik.db.schema import connect, init_db, utcnow
from musik.index.brute import EmbeddingIndex


def _catalog(size: int = 36) -> EmbeddingIndex:
    rng = np.random.default_rng(7)
    half = size // 2
    left = np.column_stack(
        [
            np.ones(half),
            rng.normal(0, 0.15, half),
            rng.normal(0, 0.08, half),
            rng.normal(0, 0.08, half),
        ]
    )
    right_size = size - half
    right = np.column_stack(
        [
            rng.normal(0, 0.15, right_size),
            np.ones(right_size),
            rng.normal(0, 0.08, right_size),
            rng.normal(0, 0.08, right_size),
        ]
    )
    matrix = np.vstack([left, right]).astype(np.float32)
    matrix /= np.linalg.norm(matrix, axis=1, keepdims=True)
    return EmbeddingIndex(
        track_ids=np.arange(1, size + 1, dtype=np.int64),
        matrix=matrix,
        meta=[
            {
                "id": i + 1,
                "artist": f"artist-{i % 9}",
                "title": f"track-{i + 1}",
                "album": f"album-{i % 6}",
                "cluster_id": 0 if i < half else 1,
                "created_at": utcnow(),
            }
            for i in range(size)
        ],
        md5s=[f"md5-{i}" for i in range(size)],
    )


def _save_online_taste(vector: np.ndarray) -> None:
    normalized = vector / (np.linalg.norm(vector) + 1e-12)
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO user_profile_snapshots(context, embedding, created_at, profile_id)
            VALUES ('global', :embedding, :now, :profile)
            """,
            {"embedding": normalized.astype(np.float32).tobytes(), "now": utcnow(), "profile": conn.profile_id},
        )


def _insert_tracks(index: EmbeddingIndex) -> None:
    now = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        for meta in index.meta:
            conn.execute(
                """
                INSERT INTO tracks(
                    id, path, title, artist, album, is_active, created_at, updated_at
                ) VALUES (:id, :path, :title, :artist, :album, 1, :now, :now)
                """,
                {
                    "id": meta["id"], "path": f"/music/{meta['id']}.flac",
                    "title": meta["title"], "artist": meta["artist"],
                    "album": meta["album"], "now": now,
                },
            )


def test_feedback_changes_taste_and_next_mix_pack(monkeypatch, tmp_path, test_database) -> None:
    test_database(tmp_path / "musik.db")
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    init_db()
    index = _catalog()
    monkeypatch.setattr(mixes, "load_index", lambda: index)
    monkeypatch.setattr(generators, "load_index", lambda: index)

    _insert_tracks(index)

    taste_before = index.matrix[:6].mean(axis=0)
    _save_online_taste(taste_before)
    first_result = mixes.generate_mix_pack(
        daily_size=6,
        for_you_size=8,
        weekday_size=5,
        weekly_size=8,
        new_size=5,
    )
    first = latest_playlist("for_you")
    assert first is not None

    # Simulate the Go feedback path: listen + explicit like followed by the
    # persisted online EMA snapshot consumed by the Python mix worker.
    liked_track = 30
    with connect() as conn:
        for action in ("start", "like"):
            conn.execute(
                """
                INSERT INTO listening_history(track_id, ts, source, action, weekday, profile_id)
                VALUES (:track_id, :now, 'integration-test', :action, 5, :profile)
                """,
                {"track_id": liked_track, "now": utcnow(), "action": action, "profile": conn.profile_id},
            )
    taste_after = 0.25 * taste_before + 0.75 * index.matrix[liked_track - 1]
    _save_online_taste(taste_after)

    second_result = mixes.generate_mix_pack(
        daily_size=6,
        for_you_size=8,
        weekday_size=5,
        weekly_size=8,
        new_size=5,
    )
    second = latest_playlist("for_you")
    assert second is not None

    before_ids = {track["track_id"] for track in first["tracks"]}
    after_ids = {track["track_id"] for track in second["tracks"]}
    overlap = len(before_ids & after_ids) / len(before_ids | after_ids)
    taste_cosine = float(
        np.dot(
            taste_before / np.linalg.norm(taste_before),
            taste_after / np.linalg.norm(taste_after),
        )
    )

    assert first_result["for_you"]["id"] != second_result["for_you"]["id"]
    assert first["id"] != second["id"]
    assert taste_cosine < 0.9
    assert overlap <= 0.5
    assert liked_track not in after_ids
    get_settings.cache_clear()


def test_mix_pack_has_distinct_shelf_openings_without_weekday_history(
    monkeypatch,
    tmp_path, test_database,
) -> None:
    test_database(tmp_path / "musik.db")
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    init_db()
    index = _catalog(220)
    monkeypatch.setattr(mixes, "load_index", lambda: index)
    monkeypatch.setattr(generators, "load_index", lambda: index)
    _insert_tracks(index)
    _save_online_taste(index.matrix[:20].mean(axis=0))

    mixes.generate_mix_pack(
        daily_size=12,
        for_you_size=12,
        weekday_size=12,
        weekly_size=12,
        new_size=12,
        reserve_prefix=10,
    )

    kinds = [
        str(item["kind"])
        for item in mixes.load_mix_contract()
        if item.get("source") == "generated"
    ]
    openings: dict[str, set[int]] = {}
    full: dict[str, set[int]] = {}
    first_ids: dict[str, int] = {}
    for kind in kinds:
        playlist = latest_playlist(kind)
        assert playlist is not None
        ids = [int(track["track_id"]) for track in playlist["tracks"]]
        assert len(ids) == 12
        first_ids[kind] = ids[0]
        openings[kind] = set(ids[:10])
        full[kind] = set(ids)

    assert len(set(first_ids.values())) == len(kinds)
    for pos, left in enumerate(kinds):
        for right in kinds[pos + 1 :]:
            assert openings[left].isdisjoint(openings[right])
            overlap = len(full[left] & full[right]) / len(full[left] | full[right])
            assert overlap <= 0.2

    with connect() as conn:
        weekday_meta = conn.execute(
            """
            SELECT meta_json FROM playlists
            WHERE kind = 'weekday_tue'
            ORDER BY id DESC LIMIT 1
            """
        ).fetchone()
    assert weekday_meta is not None
    assert json.loads(weekday_meta["meta_json"])["weekday_signals"] == 0
    get_settings.cache_clear()


def test_mix_pack_keeps_shelves_disjoint_and_uses_this_week(monkeypatch, tmp_path, test_database) -> None:
    test_database(tmp_path / "musik.db")
    monkeypatch.setenv("MUSIK_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    init_db()
    index = _catalog(180)
    monkeypatch.setattr(mixes, "load_index", lambda: index)
    monkeypatch.setattr(generators, "load_index", lambda: index)
    _insert_tracks(index)
    _save_online_taste(index.matrix[:20].mean(axis=0))
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO listening_history(track_id, ts, source, action, reason, weekday, profile_id)
            VALUES (1, :now, 'week', 'track_end', 'completed', 0, :profile)
            """,
            {"now": utcnow(), "profile": conn.profile_id},
        )

    mixes.generate_mix_pack(
        daily_size=8,
        for_you_size=8,
        weekday_size=8,
        weekly_size=8,
        new_size=8,
    )

    kinds = [
        str(item["kind"])
        for item in mixes.load_mix_contract()
        if item.get("source") == "generated"
    ]
    seen: set[int] = set()
    for kind in kinds:
        playlist = latest_playlist(kind)
        assert playlist is not None
        ids = [int(track["track_id"]) for track in playlist["tracks"]]
        assert len(ids) == 8
        assert seen.isdisjoint(ids)
        seen.update(ids)
        counts: dict[str, int] = {}
        for track_id in ids:
            artist = index.meta[track_id - 1]["artist"]
            counts[artist] = counts.get(artist, 0) + 1
        assert max(counts.values()) <= 3
    assert 1 not in seen

    monday = latest_playlist("weekday_mon")
    assert monday is not None
    meta = json.loads(monday["meta_json"])
    assert meta["weekday_signals"] >= 1
    assert meta["weekday_blend"] == 0.65
    get_settings.cache_clear()

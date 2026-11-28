"""Persist lyrics in SQLite."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from musik.db.schema import connect, utcnow


def get_lyrics(track_id: int) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute(
            """
            SELECT track_id, plain_lyrics, synced_lyrics, source, source_id,
                   instrumental, status, error, updated_at
            FROM lyrics WHERE track_id = :track_id
            """,
            {"track_id": track_id},
        ).fetchone()
    return dict(row) if row else None


def upsert_lyrics(
    track_id: int,
    *,
    plain_lyrics: str = "",
    synced_lyrics: str = "",
    source: str = "lrclib",
    source_id: str = "",
    instrumental: bool = False,
    status: str = "ready",
    error: str | None = None,
) -> None:
    now = utcnow()
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO lyrics (
                track_id, plain_lyrics, synced_lyrics, source, source_id,
                instrumental, status, error, updated_at
            ) VALUES (
                :track_id, :plain_lyrics, :synced_lyrics, :source, :source_id,
                :instrumental, :status, :error, :now
            )
            ON CONFLICT(track_id) DO UPDATE SET
                plain_lyrics = excluded.plain_lyrics,
                synced_lyrics = excluded.synced_lyrics,
                source = excluded.source,
                source_id = excluded.source_id,
                instrumental = excluded.instrumental,
                status = excluded.status,
                error = excluded.error,
                updated_at = excluded.updated_at
            """,
            {
                "track_id": track_id, "plain_lyrics": plain_lyrics, "synced_lyrics": synced_lyrics,
                "source": source, "source_id": source_id, "instrumental": 1 if instrumental else 0,
                "status": status, "error": error, "now": now,
            },
        )


# A miss from both sources is not asked again until this expires. --force ignores it.
MISS_RETRY_DAYS = 30


def list_tracks_needing_lyrics(*, limit: int | None = None, force: bool = False) -> list[dict[str, Any]]:
    sql = """
        SELECT t.id, t.artist, t.title, t.album, t.duration
        FROM tracks t
        LEFT JOIN lyrics l ON l.track_id = t.id
        WHERE t.is_active = 1 AND COALESCE(t.is_duplicate_of, 0) = 0
    """
    params: dict[str, Any] = {}
    if not force:
        # Old rows only record an LRCLIB miss. Those are still fetched once so
        # lyrics.ovh gets a turn. After both sources miss, wait out the cooldown.
        cutoff = (utcnow_dt() - timedelta(days=MISS_RETRY_DAYS)).isoformat()
        params["cutoff"] = cutoff
        sql += """
          AND (
            l.track_id IS NULL
            OR l.status IN ('pending', 'failed')
            OR (
              l.status = 'missing' AND (
                COALESCE(l.source, '') NOT LIKE '%lyrics.ovh%'
                OR l.updated_at < :cutoff
              )
            )
          )
        """
    sql += " ORDER BY t.id"
    if limit is not None:
        sql += f" LIMIT {int(limit)}"
    with connect() as conn:
        rows = conn.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def utcnow_dt():
    from datetime import datetime, timezone

    return datetime.now(timezone.utc)

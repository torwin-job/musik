"""Batch lyrics fetch for the library."""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from typing import Any, Callable

from rich.console import Console
from rich.progress import Progress

from musik.lyrics.lrclib import fetch_lyrics, set_request_gap
from musik.lyrics.ovh import fetch_lyrics as fetch_ovh
from musik.lyrics.store import list_tracks_needing_lyrics, upsert_lyrics

logger = logging.getLogger(__name__)
console = Console()
# Four tracks at once, but LRCLIB still sees about one request per 0.7 s
# (under the ~90/min allowance of an identified client).
_WORKERS = 4


def resolve_lyrics(
    *,
    artist: str,
    title: str,
    album: str = "",
    duration_sec: float | None = None,
) -> dict[str, Any] | None:
    """LRCLIB first (plain and synced). lyrics.ovh only when that misses."""
    hit = fetch_lyrics(
        artist=artist,
        title=title,
        album=album,
        duration_sec=duration_sec,
    )
    if hit is not None:
        return hit
    return fetch_ovh(artist=artist, title=title)


@dataclass
class LyricsResult:
    total: int = 0
    found: int = 0
    missing: int = 0
    failed: int = 0
    errors: list[str] = field(default_factory=list)


def _fetch_one(
    track: dict[str, Any],
    prepare: Callable[[dict[str, Any]], tuple[str, str, str]] | None,
) -> tuple[int, dict[str, Any] | None, str | None]:
    artist = str(track.get("artist") or "")
    title = str(track.get("title") or "")
    album = str(track.get("album") or "")
    if prepare is not None:
        artist, title, album = prepare(track)
    try:
        hit = resolve_lyrics(
            artist=artist,
            title=title,
            album=album,
            duration_sec=track.get("duration"),
        )
    except Exception as exc:
        logger.exception("lyrics failed track_id=%s", track.get("id"))
        return int(track["id"]), None, str(exc)
    return int(track["id"]), hit, None


def fetch_library_lyrics(
    *,
    limit: int | None = None,
    force: bool = False,
    delay_sec: float = 0.7,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    prepare: Callable[[dict[str, Any]], tuple[str, str, str]] | None = None,
) -> LyricsResult:
    tracks = list_tracks_needing_lyrics(limit=limit, force=force)
    result = LyricsResult(total=len(tracks))
    if not tracks:
        console.print("[yellow]Нечего качать — тексты уже есть или библиотека пуста.[/yellow]")
        return result

    # delay_sec is the gap between LRCLIB calls, not a pause after each track.
    # Several tracks run at once, so the wall clock is the network, not N times the gap.
    set_request_gap(max(0.0, delay_sec))
    try:
        with Progress(console=console) as progress:
            task = progress.add_task("Lyrics", total=len(tracks))
            workers = max(1, min(_WORKERS, len(tracks)))
            done = 0
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = [pool.submit(_fetch_one, track, prepare) for track in tracks]
                for future in as_completed(futures):
                    tid, hit, error = future.result()
                    done += 1
                    if error is not None:
                        upsert_lyrics(tid, status="failed", error=error[:500])
                        result.failed += 1
                        result.errors.append(f"{tid}: {error}")
                    elif hit is None:
                        upsert_lyrics(
                            tid,
                            status="missing",
                            source="lrclib,lyrics.ovh",
                            error="not found",
                        )
                        result.missing += 1
                    else:
                        upsert_lyrics(
                            tid,
                            plain_lyrics=hit.get("plain_lyrics") or "",
                            synced_lyrics=hit.get("synced_lyrics") or "",
                            source=hit.get("source") or "lrclib",
                            source_id=hit.get("source_id") or "",
                            instrumental=bool(hit.get("instrumental")),
                            status="ready",
                        )
                        result.found += 1
                    if on_progress is not None:
                        on_progress(
                            {
                                "phase": "lyrics",
                                "done": done,
                                "total": len(tracks),
                                "pct": round(100.0 * done / len(tracks), 1),
                                "message": (
                                    f"lyrics {done}/{len(tracks)} · "
                                    f"found={result.found} missing={result.missing} fail={result.failed}"
                                ),
                            }
                        )
                    progress.update(
                        task,
                        advance=1,
                        description=f"Lyrics · found={result.found} miss={result.missing}",
                    )
    finally:
        set_request_gap(0)

    return result

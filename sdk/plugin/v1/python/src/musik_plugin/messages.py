"""Parse and build protocol v1 messages.

Unknown fields are retained. The protocol version is the exact string ``1``.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from musik_plugin.errors import (
    CODE_INTERNAL,
    CODE_INVALID_REQUEST,
    CODE_UNSUPPORTED_ACTION,
    CODE_WRITE_FAILED,
    PluginError,
)
from musik_plugin.paths import validate_relative_path
from musik_plugin.protocol import (
    COVER_SUFFIXES,
    CAPABILITY_RE,
    DEFAULT_SEARCH_LIMIT,
    ERROR_CODE_RE,
    ACCOUNT_AUTH,
    AUTH_METHODS,
    AUTH_OPS,
    AUTH_STATUSES,
    HTTPS_URL_RE,
    LIBRARY_IMPORT_URL,
    LIBRARY_RE,
    LIBRARY_SEARCH,
    MAX_AUTH_CODE_CHARS,
    MAX_AUTH_EXPIRES,
    MAX_AUTH_INTERVAL,
    MAX_CAPABILITIES,
    MAX_DESCRIPTION_CHARS,
    MAX_DURATION,
    MAX_ERROR_MESSAGE,
    MAX_GENRES,
    MAX_ITEM_TEXT,
    MAX_LIBRARY_CHARS,
    MAX_LYRICS_CHARS,
    MAX_NAME_CHARS,
    MAX_PROGRESS_MESSAGE,
    MAX_QUERY_CHARS,
    MAX_RESULT_PATHS,
    MAX_SEARCH_ITEMS,
    MAX_SEARCH_LIMIT,
    MAX_URL_CHARS,
    MAX_VERSION_CHARS,
    PHASE_RE,
    PLUGIN_ID_RE,
    PROTOCOL_VERSION,
    REQUEST_ID_RE,
    SEARCH_KINDS,
    TEXT_RE,
    clean_text,
    describe_unknown_fields,
    peek_id,
    request_unknown_fields,
    require_protocol,
)


@dataclass(frozen=True)
class Request:
    id: str
    action: str
    input: Mapping[str, Any]
    extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SearchRequest:
    id: str
    query: str
    limit: int
    input_extra: Mapping[str, Any] = field(default_factory=dict)
    extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class AuthRequest:
    id: str
    op: str
    handle: str = ""
    secret: str = ""
    input_extra: Mapping[str, Any] = field(default_factory=dict)
    extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ImportURLRequest:
    id: str
    url: str
    library: str
    dest_dir: str
    input_extra: Mapping[str, Any] = field(default_factory=dict)
    extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Progress:
    id: str
    pct: float | None = None
    phase: str | None = None
    message: str | None = None
    extra: Mapping[str, Any] = field(default_factory=dict)
    progress_extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Result:
    id: str
    paths: tuple[str, ...]
    tracks: tuple[Mapping[str, Any], ...] = ()
    albums: tuple[Mapping[str, Any], ...] = ()
    extra: Mapping[str, Any] = field(default_factory=dict)
    result_extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ErrorMessage:
    id: str
    code: str
    message: str
    extra: Mapping[str, Any] = field(default_factory=dict)
    error_extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Describe:
    id: str
    capabilities: tuple[str, ...]
    name: str = ""
    version: str = ""
    description: str = ""
    extra: Mapping[str, Any] = field(default_factory=dict)

    @property
    def protocol(self) -> str:
        return PROTOCOL_VERSION


def _object(payload: object) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise PluginError(CODE_INVALID_REQUEST, "malformed request")
    return payload


def _require_type(payload: Mapping[str, Any], expected: str) -> None:
    if payload.get("type") != expected:
        raise PluginError(CODE_INVALID_REQUEST, "message type is invalid")


def _require_id(payload: Mapping[str, Any]) -> str:
    value = payload.get("id")
    if not isinstance(value, str) or REQUEST_ID_RE.fullmatch(value) is None:
        raise PluginError(CODE_INVALID_REQUEST, "request id is invalid")
    return value


def _optional_text(payload: Mapping[str, Any], key: str, *, limit: int) -> str:
    if key not in payload:
        return ""
    value = payload[key]
    if not isinstance(value, str) or TEXT_RE.fullmatch(value) is None or not 1 <= len(value) <= limit:
        raise PluginError(CODE_INVALID_REQUEST, "message field is invalid")
    return value


def _capabilities(payload: Mapping[str, Any]) -> tuple[str, ...]:
    value = payload.get("capabilities")
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_CAPABILITIES or len(value) != len(set(value)):
        raise PluginError(CODE_INVALID_REQUEST, "capabilities are invalid")
    capabilities: list[str] = []
    for item in value:
        if not isinstance(item, str) or CAPABILITY_RE.fullmatch(item) is None:
            raise PluginError(CODE_INVALID_REQUEST, "capabilities are invalid")
        capabilities.append(item)
    return tuple(capabilities)


def parse_request(payload: object) -> Request:
    data = _object(payload)
    _require_type(data, "request")
    require_protocol(data.get("protocol"))
    action = data.get("action")
    if not isinstance(action, str) or CAPABILITY_RE.fullmatch(action) is None:
        raise PluginError(CODE_INVALID_REQUEST, "action is invalid")
    raw_input = data.get("input")
    if not isinstance(raw_input, dict):
        raise PluginError(CODE_INVALID_REQUEST, "input is invalid")
    return Request(
        id=_require_id(data),
        action=action,
        input=dict(raw_input),
        extra=request_unknown_fields(data),
    )


def bind_search_request(request: Request) -> SearchRequest:
    """Validate a ``library.search`` input and fill the default limit."""
    if request.action != LIBRARY_SEARCH:
        raise PluginError(CODE_UNSUPPORTED_ACTION, "unsupported action")
    query = request.input.get("query")
    if not isinstance(query, str) or TEXT_RE.fullmatch(query) is None or len(query) > MAX_QUERY_CHARS:
        raise PluginError(CODE_INVALID_REQUEST, "query is invalid")
    limit = DEFAULT_SEARCH_LIMIT
    if "limit" in request.input and request.input.get("limit") is not None:
        raw_limit = request.input["limit"]
        if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or not 1 <= raw_limit <= MAX_SEARCH_LIMIT:
            raise PluginError(CODE_INVALID_REQUEST, "limit is invalid")
        limit = raw_limit
    extra = {key: value for key, value in request.input.items() if key not in {"query", "limit"}}
    return SearchRequest(
        id=request.id,
        query=query,
        limit=limit,
        input_extra=extra,
        extra=dict(request.extra),
    )


def bind_import_request(request: Request, *, plugin_id: str) -> ImportURLRequest:
    """Validate a ``library.import_url`` input and fill the default directory."""
    if request.action != LIBRARY_IMPORT_URL:
        raise PluginError(CODE_UNSUPPORTED_ACTION, "unsupported action")
    if PLUGIN_ID_RE.fullmatch(plugin_id) is None:
        raise PluginError(CODE_INVALID_REQUEST, "plugin id is invalid")
    url = request.input.get("url")
    library = request.input.get("library")
    if not isinstance(url, str) or TEXT_RE.fullmatch(url) is None or len(url) > MAX_URL_CHARS:
        raise PluginError(CODE_INVALID_REQUEST, "url is invalid")
    if (
        not isinstance(library, str)
        or LIBRARY_RE.fullmatch(library) is None
        or len(library) > MAX_LIBRARY_CHARS
    ):
        raise PluginError(CODE_INVALID_REQUEST, "library path is invalid")
    if "dest_dir" in request.input:
        dest = request.input["dest_dir"]
        try:
            dest_dir = validate_relative_path(dest)
        except PluginError:
            raise PluginError(CODE_INVALID_REQUEST, "destination is invalid") from None
    else:
        dest_dir = validate_relative_path(f"imports/{plugin_id}")
    extra = {
        key: value
        for key, value in request.input.items()
        if key not in {"url", "library", "dest_dir"}
    }
    return ImportURLRequest(
        id=request.id,
        url=url,
        library=library,
        dest_dir=dest_dir,
        input_extra=extra,
        extra=dict(request.extra),
    )


def parse_progress(payload: object) -> Progress:
    data = _object(payload)
    _require_type(data, "progress")
    require_protocol(data.get("protocol"))
    body = data.get("progress")
    if not isinstance(body, dict):
        raise PluginError(CODE_INVALID_REQUEST, "progress is invalid")
    pct = body.get("pct") if "pct" in body else None
    if pct is not None:
        if isinstance(pct, bool) or not isinstance(pct, (int, float)) or pct != pct or not 0 <= pct <= 100:
            raise PluginError(CODE_INVALID_REQUEST, "progress is invalid")
    phase = body.get("phase") if "phase" in body else None
    if phase is not None and (not isinstance(phase, str) or PHASE_RE.fullmatch(phase) is None):
        raise PluginError(CODE_INVALID_REQUEST, "progress is invalid")
    message = body.get("message") if "message" in body else None
    if message is not None and (
        not isinstance(message, str) or TEXT_RE.fullmatch(message) is None or len(message) > MAX_PROGRESS_MESSAGE
    ):
        raise PluginError(CODE_INVALID_REQUEST, "progress is invalid")
    if pct is None and phase is None and message is None:
        raise PluginError(CODE_INVALID_REQUEST, "progress is invalid")
    return Progress(
        id=_require_id(data),
        pct=None if pct is None else float(pct),
        phase=phase,
        message=message,
        extra=_without(data, {"type", "protocol", "id", "progress"}),
        progress_extra=_without(body, {"pct", "phase", "message"}),
    )


def parse_result(payload: object) -> Result:
    data = _object(payload)
    _require_type(data, "result")
    require_protocol(data.get("protocol"))
    body = data.get("result")
    if not isinstance(body, dict):
        raise PluginError(CODE_INVALID_REQUEST, "result is invalid")
    raw_paths = body.get("paths")
    if not isinstance(raw_paths, list) or not 1 <= len(raw_paths) <= MAX_RESULT_PATHS:
        raise PluginError(CODE_INVALID_REQUEST, "result paths are invalid")
    paths = tuple(validate_relative_path(item) for item in raw_paths)
    known = set(paths)
    tracks = tuple(normalize_catalog_tracks(body.get("tracks"), known=known, code=CODE_INVALID_REQUEST)) if "tracks" in body else ()
    albums = tuple(normalize_catalog_albums(body.get("albums"), code=CODE_INVALID_REQUEST)) if "albums" in body else ()
    return Result(
        id=_require_id(data),
        paths=paths,
        tracks=tracks,
        albums=albums,
        extra=_without(data, {"type", "protocol", "id", "result"}),
        result_extra=_without(body, {"paths", "tracks", "albums"}),
    )


def parse_error(payload: object) -> ErrorMessage:
    data = _object(payload)
    _require_type(data, "error")
    require_protocol(data.get("protocol"))
    body = data.get("error")
    if not isinstance(body, dict):
        raise PluginError(CODE_INVALID_REQUEST, "error is invalid")
    code = body.get("code")
    message = body.get("message")
    if not isinstance(code, str) or ERROR_CODE_RE.fullmatch(code) is None:
        raise PluginError(CODE_INVALID_REQUEST, "error is invalid")
    if not isinstance(message, str) or TEXT_RE.fullmatch(message) is None or len(message) > MAX_ERROR_MESSAGE:
        raise PluginError(CODE_INVALID_REQUEST, "error is invalid")
    return ErrorMessage(
        id=_require_id(data),
        code=code,
        message=message,
        extra=_without(data, {"type", "protocol", "id", "error"}),
        error_extra=_without(body, {"code", "message"}),
    )


def parse_describe(payload: object) -> Describe:
    data = _object(payload)
    _require_type(data, "describe")
    require_protocol(data.get("protocol"))
    plugin_id = data.get("id")
    if not isinstance(plugin_id, str) or PLUGIN_ID_RE.fullmatch(plugin_id) is None:
        raise PluginError(CODE_INVALID_REQUEST, "plugin id is invalid")
    return Describe(
        id=plugin_id,
        capabilities=_capabilities(data),
        name=_optional_text(data, "name", limit=MAX_NAME_CHARS),
        version=_optional_text(data, "version", limit=MAX_VERSION_CHARS),
        description=_optional_text(data, "description", limit=MAX_DESCRIPTION_CHARS),
        extra=describe_unknown_fields(data),
    )


_PROGRESS_ITEM_STATUS = frozenset({"pending", "running", "done", "error"})


def normalize_progress_items(items: object) -> list[dict[str, Any]]:
    """Track rows a progress line may carry. A bad row is skipped."""
    if isinstance(items, (str, bytes)) or not isinstance(items, Sequence):
        raise PluginError(CODE_INTERNAL, "progress update is invalid")
    found: list[dict[str, Any]] = []
    for item in list(items)[:100]:
        if not isinstance(item, Mapping):
            continue
        title = item.get("title")
        status = item.get("status")
        if not isinstance(title, str) or not isinstance(status, str):
            continue
        if status not in _PROGRESS_ITEM_STATUS:
            continue
        try:
            text = clean_text(title, limit=MAX_PROGRESS_MESSAGE)
        except PluginError:
            continue
        row: dict[str, Any] = {"title": text, "status": status}
        pct = item.get("pct")
        if pct is not None and not isinstance(pct, bool) and isinstance(pct, (int, float)) and pct == pct and 0 <= float(pct) <= 100:
            row["pct"] = int(pct) if float(pct) == int(pct) else round(float(pct), 2)
        found.append(row)
    return found


def build_progress(
    *,
    request_id: str,
    pct: float | None = None,
    phase: str | None = None,
    message: str | None = None,
    items: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    if REQUEST_ID_RE.fullmatch(request_id) is None:
        raise PluginError(CODE_INTERNAL, "request id is invalid")
    body: dict[str, Any] = {}
    if pct is not None:
        if isinstance(pct, bool) or not isinstance(pct, (int, float)) or pct != pct or not 0 <= float(pct) <= 100:
            raise PluginError(CODE_INTERNAL, "progress update is invalid")
        body["pct"] = int(pct) if float(pct) == int(pct) else round(float(pct), 2)
    if phase is not None:
        if not isinstance(phase, str) or PHASE_RE.fullmatch(phase) is None:
            raise PluginError(CODE_INTERNAL, "progress update is invalid")
        body["phase"] = phase
    if message is not None:
        if not isinstance(message, str):
            raise PluginError(CODE_INTERNAL, "progress update is invalid")
        body["message"] = clean_text(message, limit=MAX_PROGRESS_MESSAGE)
    if items is not None:
        rows = normalize_progress_items(items)
        if rows:
            body["items"] = rows
    if not body:
        raise PluginError(CODE_INTERNAL, "progress update is invalid")
    return {"type": "progress", "protocol": PROTOCOL_VERSION, "id": request_id, "progress": body}


def normalize_search_items(items: object, *, code: str = CODE_INTERNAL) -> list[dict[str, Any]]:
    """Return search rows the protocol result may carry."""
    if isinstance(items, (str, bytes)) or not isinstance(items, Sequence):
        raise PluginError(code, "search result is invalid")
    if len(items) > MAX_SEARCH_ITEMS:
        raise PluginError(code, "search result is invalid")
    return [_search_item(item, code=code) for item in items]


def _search_item(item: object, *, code: str) -> dict[str, Any]:
    if not isinstance(item, Mapping):
        raise PluginError(code, "search result is invalid")
    title = item.get("title")
    url = item.get("url")
    if not isinstance(title, str) or TEXT_RE.fullmatch(title) is None or len(title) > MAX_ITEM_TEXT:
        raise PluginError(code, "search result is invalid")
    if not isinstance(url, str) or TEXT_RE.fullmatch(url) is None or len(url) > MAX_URL_CHARS:
        raise PluginError(code, "search result is invalid")
    result: dict[str, Any] = {"title": title, "url": url}
    if "artist" in item and item.get("artist") is not None:
        artist = item["artist"]
        if not isinstance(artist, str) or TEXT_RE.fullmatch(artist) is None or len(artist) > MAX_ITEM_TEXT:
            raise PluginError(code, "search result is invalid")
        result["artist"] = artist
    if "duration" in item and item.get("duration") is not None:
        duration = item["duration"]
        if isinstance(duration, bool) or not isinstance(duration, int) or not 0 <= duration <= MAX_DURATION:
            raise PluginError(code, "search result is invalid")
        result["duration"] = duration
    if "album" in item and item.get("album") is not None:
        album = item["album"]
        if not isinstance(album, str) or TEXT_RE.fullmatch(album) is None or len(album) > MAX_ITEM_TEXT:
            raise PluginError(code, "search result is invalid")
        result["album"] = album
    if "kind" in item and item.get("kind") is not None:
        kind = item["kind"]
        if kind not in SEARCH_KINDS:
            raise PluginError(code, "search result is invalid")
        result["kind"] = kind
    if "cover" in item and item.get("cover") is not None:
        cover = item["cover"]
        if not isinstance(cover, str) or TEXT_RE.fullmatch(cover) is None or len(cover) > MAX_URL_CHARS:
            raise PluginError(code, "search result is invalid")
        result["cover"] = cover
    return result


def parse_search_result(payload: object) -> tuple[str, tuple[dict[str, Any], ...]]:
    """Validate a ``library.search`` result line and return its id and items."""
    data = _object(payload)
    _require_type(data, "result")
    require_protocol(data.get("protocol"))
    body = data.get("result")
    if not isinstance(body, dict) or "items" not in body:
        raise PluginError(CODE_INVALID_REQUEST, "result is invalid")
    return _require_id(data), tuple(normalize_search_items(body.get("items"), code=CODE_INVALID_REQUEST))


def build_search_result(*, request_id: str, items: object) -> dict[str, Any]:
    if REQUEST_ID_RE.fullmatch(request_id) is None:
        raise PluginError(CODE_INTERNAL, "request id is invalid")
    return {
        "type": "result",
        "protocol": PROTOCOL_VERSION,
        "id": request_id,
        "result": {"items": normalize_search_items(items)},
    }


def bind_auth_request(request: Request) -> AuthRequest:
    """Validate an ``account.auth`` input. The host sends one op per process."""
    if request.action != ACCOUNT_AUTH:
        raise PluginError(CODE_UNSUPPORTED_ACTION, "unsupported action")
    op = request.input.get("op")
    if op not in AUTH_OPS:
        raise PluginError(CODE_INVALID_REQUEST, "auth op is invalid")
    handle = ""
    secret = ""
    if op == "poll":
        handle = _auth_token(request.input.get("handle"))
    elif "handle" in request.input:
        raise PluginError(CODE_INVALID_REQUEST, "auth handle is invalid")
    if op == "submit":
        secret = _auth_token(request.input.get("secret"))
    elif "secret" in request.input:
        raise PluginError(CODE_INVALID_REQUEST, "auth secret is invalid")
    extra = {key: value for key, value in request.input.items() if key not in {"op", "handle", "secret"}}
    return AuthRequest(
        id=request.id,
        op=op,
        handle=handle,
        secret=secret,
        input_extra=extra,
        extra=dict(request.extra),
    )


def parse_auth_result(payload: object) -> tuple[str, dict[str, Any]]:
    """Validate an ``account.auth`` result line and return its id and public view."""
    data = _object(payload)
    _require_type(data, "result")
    require_protocol(data.get("protocol"))
    body = data.get("result")
    if not isinstance(body, dict) or body.get("op") not in AUTH_OPS:
        raise PluginError(CODE_INVALID_REQUEST, "auth result is invalid")
    return _require_id(data), normalize_auth_result(str(body["op"]), body, code=CODE_INVALID_REQUEST)


def build_auth_result(*, request_id: str, op: str, body: object) -> dict[str, Any]:
    if REQUEST_ID_RE.fullmatch(request_id) is None:
        raise PluginError(CODE_INTERNAL, "request id is invalid")
    return {
        "type": "result",
        "protocol": PROTOCOL_VERSION,
        "id": request_id,
        "result": normalize_auth_result(op, body),
    }


def normalize_auth_result(op: str, body: object, *, code: str = CODE_INTERNAL) -> dict[str, Any]:
    """Return the public account.auth view. Unknown fields are dropped."""
    if op not in AUTH_OPS or not isinstance(body, Mapping):
        raise PluginError(code, "auth result is invalid")
    if "op" in body and body.get("op") != op:
        raise PluginError(code, "auth result is invalid")
    if op == "status":
        connected = body.get("connected")
        if not isinstance(connected, bool):
            raise PluginError(code, "auth result is invalid")
        result: dict[str, Any] = {
            "op": op,
            "connected": connected,
            "methods": _auth_methods(body.get("methods") if "methods" in body else None, code=code),
        }
        for key, limit in (
            ("account", MAX_ITEM_TEXT),
            ("detail", MAX_PROGRESS_MESSAGE),
            ("warning", MAX_ERROR_MESSAGE),
        ):
            if key in body and body.get(key) is not None:
                result[key] = _auth_line(body[key], limit=limit, code=code)
        return result
    if op == "start":
        user_code = _auth_line(body.get("user_code"), limit=MAX_AUTH_CODE_CHARS, code=code)
        handle = _auth_token(body.get("handle"), code=code)
        verification = body.get("verification_url")
        if (
            not isinstance(verification, str)
            or len(verification) > MAX_URL_CHARS
            or HTTPS_URL_RE.fullmatch(verification) is None
            or TEXT_RE.fullmatch(verification) is None
        ):
            raise PluginError(code, "auth result is invalid")
        interval = body.get("interval")
        expires = body.get("expires_in")
        if isinstance(interval, bool) or not isinstance(interval, int) or not 1 <= interval <= MAX_AUTH_INTERVAL:
            raise PluginError(code, "auth result is invalid")
        if isinstance(expires, bool) or not isinstance(expires, int) or not 1 <= expires <= MAX_AUTH_EXPIRES:
            raise PluginError(code, "auth result is invalid")
        result = {
            "op": op,
            "user_code": user_code,
            "handle": handle,
            "verification_url": verification,
            "interval": interval,
            "expires_in": expires,
        }
        if "message" in body and body.get("message") is not None:
            result["message"] = _auth_line(body["message"], limit=MAX_PROGRESS_MESSAGE, code=code)
        return result
    if op == "poll":
        status = body.get("status")
        if status not in AUTH_STATUSES:
            raise PluginError(code, "auth result is invalid")
        result = {"op": op, "status": status}
        if "error" in body and body.get("error") is not None:
            result["error"] = _auth_line(body["error"], limit=MAX_ERROR_MESSAGE, code=code)
        return result
    if body.get("ok") is not True:
        raise PluginError(code, "auth result is invalid")
    return {"op": op, "ok": True}


def _auth_token(value: object, *, code: str = CODE_INVALID_REQUEST) -> str:
    if not isinstance(value, str) or TEXT_RE.fullmatch(value) is None or not 1 <= len(value) <= MAX_URL_CHARS:
        raise PluginError(code, "auth input is invalid")
    return value


def _auth_line(value: object, *, limit: int, code: str) -> str:
    if not isinstance(value, str) or TEXT_RE.fullmatch(value) is None or not 1 <= len(value) <= limit:
        raise PluginError(code, "auth result is invalid")
    return value


def _auth_methods(value: object, *, code: str) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence):
        raise PluginError(code, "auth result is invalid")
    if len(value) > 2 or len(set(value)) != len(value):
        raise PluginError(code, "auth result is invalid")
    methods: list[str] = []
    for item in value:
        if item not in AUTH_METHODS:
            raise PluginError(code, "auth result is invalid")
        methods.append(item)
    return methods


def build_result(
    *,
    request_id: str,
    paths: Sequence[str],
    tracks: Sequence[Mapping[str, Any]] | None = None,
    albums: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    if REQUEST_ID_RE.fullmatch(request_id) is None:
        raise PluginError(CODE_INTERNAL, "request id is invalid")
    if isinstance(paths, str) or not 1 <= len(paths) <= MAX_RESULT_PATHS:
        raise PluginError(CODE_WRITE_FAILED, "import produced no files")
    clean_paths = [validate_relative_path(item) for item in paths]
    body: dict[str, Any] = {"paths": clean_paths}
    if tracks:
        body["tracks"] = normalize_catalog_tracks(tracks, known=set(clean_paths))
    if albums:
        body["albums"] = normalize_catalog_albums(albums)
    return {
        "type": "result",
        "protocol": PROTOCOL_VERSION,
        "id": request_id,
        "result": body,
    }


def build_error(*, request_id: str, code: str, message: str) -> dict[str, Any]:
    safe_id = request_id if REQUEST_ID_RE.fullmatch(request_id) else peek_id({})
    safe_code = code if ERROR_CODE_RE.fullmatch(code) else CODE_INTERNAL
    return {
        "type": "error",
        "protocol": PROTOCOL_VERSION,
        "id": safe_id,
        "error": {"code": safe_code, "message": clean_text(message, limit=MAX_ERROR_MESSAGE)},
    }


def _without(payload: Mapping[str, Any], known: set[str]) -> dict[str, Any]:
    return {key: value for key, value in payload.items() if key not in known}


def _catalog_name(value: object, *, code: str) -> str:
    if not isinstance(value, str) or TEXT_RE.fullmatch(value) is None or len(value) > MAX_ITEM_TEXT:
        raise PluginError(code, "catalog field is invalid")
    return value


def _catalog_lyrics(value: object, *, code: str) -> str:
    if not isinstance(value, str) or "\x00" in value or len(value) > MAX_LYRICS_CHARS:
        raise PluginError(code, "catalog field is invalid")
    if any(ord(char) < 32 and char not in "\n\r\t" for char in value):
        raise PluginError(code, "catalog field is invalid")
    if not value.strip():
        raise PluginError(code, "catalog field is invalid")
    return value


def _cover_path(value: object, *, code: str) -> str:
    path = validate_relative_path(value)
    suffix = path[path.rfind(".") :].lower() if "." in path else ""
    if suffix not in COVER_SUFFIXES:
        raise PluginError(code, "cover path is invalid")
    return path


def normalize_catalog_tracks(raw: object, *, known: set[str], code: str = CODE_WRITE_FAILED) -> list[dict[str, Any]]:
    """Validate track rows. Each path must be one of the imported audio files."""
    if isinstance(raw, str) or not isinstance(raw, Sequence):
        raise PluginError(code, "result tracks are invalid")
    if len(raw) > MAX_RESULT_PATHS:
        raise PluginError(code, "result tracks are invalid")
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, Mapping):
            raise PluginError(code, "result tracks are invalid")
        path = validate_relative_path(item.get("path"))
        if path not in known:
            raise PluginError(code, "result tracks are invalid")
        row: dict[str, Any] = {"path": path}
        for key in ("title", "artist", "album", "album_artist"):
            if key in item and item.get(key) is not None:
                row[key] = _catalog_name(item[key], code=code)
        if "track_number" in item and item.get("track_number") is not None:
            number = item["track_number"]
            if isinstance(number, bool) or not isinstance(number, int) or not 1 <= number <= 999:
                raise PluginError(code, "result tracks are invalid")
            row["track_number"] = number
        if "year" in item and item.get("year") is not None:
            year = item["year"]
            if isinstance(year, bool) or not isinstance(year, int) or not 1000 <= year <= 9999:
                raise PluginError(code, "result tracks are invalid")
            row["year"] = year
        if "genres" in item and item.get("genres") is not None:
            genres = item["genres"]
            if isinstance(genres, str) or not isinstance(genres, Sequence) or len(genres) > MAX_GENRES:
                raise PluginError(code, "result tracks are invalid")
            clean: list[str] = []
            for genre in genres:
                name = _catalog_name(genre, code=code)
                if name not in clean:
                    clean.append(name)
            row["genres"] = clean
        for key in ("lyrics", "synced_lyrics"):
            if key in item and item.get(key) is not None:
                row[key] = _catalog_lyrics(item[key], code=code)
        if "cover" in item and item.get("cover") is not None:
            row["cover"] = _cover_path(item["cover"], code=code)
        out.append(row)
    return out


def normalize_catalog_albums(raw: object, *, code: str = CODE_WRITE_FAILED) -> list[dict[str, Any]]:
    if isinstance(raw, str) or not isinstance(raw, Sequence):
        raise PluginError(code, "result albums are invalid")
    if len(raw) > MAX_RESULT_PATHS:
        raise PluginError(code, "result albums are invalid")
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, Mapping):
            raise PluginError(code, "result albums are invalid")
        row = {
            "title": _catalog_name(item.get("title"), code=code),
            "artist": _catalog_name(item.get("artist"), code=code),
        }
        if "year" in item and item.get("year") is not None:
            year = item["year"]
            if isinstance(year, bool) or not isinstance(year, int) or not 1000 <= year <= 9999:
                raise PluginError(code, "result albums are invalid")
            row["year"] = year
        if "cover" in item and item.get("cover") is not None:
            row["cover"] = _cover_path(item["cover"], code=code)
        out.append(row)
    return out

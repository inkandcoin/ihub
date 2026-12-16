"""Dashboard adapter: 5 read routes + 1 write route, contract in ``api-contract.md`` at the repo root.

Placement follows contract §10.1:
  * only add this file, **never touch ``ihub/server/main.py``** -- ``TOOL_META['routes']`` is
    registered automatically.
  * Fetching, caching, the three states and snapshots all live in ``_dashboard_sources.py``
    (leading underscore, so ``discover_adapters()`` skips it and the launcher gains no tool).
  * Endpoints validate their own parameters: ``raise ToolError('message', hint='what to do')``
    -> standard 400 body, not FastAPI's 422 (contract §2.2).
  * The wall's **presentation** is File over app: ``~/.ihub/wall.yaml`` (people + agents: theme,
    pages, which items and in what order, size tiers, hidden ids) and ``~/.ihub/wall.layout.json``
    (the app: drag coordinates and icon folders). ``GET/POST /api/dashboard/wall`` is that pair's
    read/write face; the page polls it every few seconds, so a hand edit shows up without a restart.
    Cell *semantics* (title / zone / order / enabled / params) stay in ``~/.ihub/dashboard.json``,
    read by ``_dashboard_sources``.
"""

from __future__ import annotations

import functools
import logging
from typing import Callable, Optional

from fastapi.responses import JSONResponse

from ihub.i18n import tr

from . import ToolError
from ._dashboard_sources import (
    _SNAP_ID_RE,
    build_cells,
    get_snapshot,
    history_series,
    list_snapshots,
    maybe_write_snapshot,
)
from ._wall_config import ensure_files, save_wall, wall_payload

LOG = logging.getLogger("ihub.dashboard")

_ZONES = ("todo", "status")
_STATUSES = ("ok", "warn", "alert")
_STALENESSES = ("fresh", "stale", "expired")
_BOOLEANS = ("true", "false")


def _guard(fn: Callable) -> Callable:
    """A 500 also returns the standard error body (contract §2.2) without leaking the traceback to
    the frontend (R7)."""

    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except ToolError:
            raise
        except Exception:
            LOG.exception("[dashboard] %s 出了未预期的异常", fn.__name__)
            return JSONResponse(
                status_code=500,
                content={
                    "ok": False,
                    "error": tr("dashboard.err.internal"),
                    "hint": tr("dashboard.err.internal_hint"),
                },
            )

    return wrapper


# --------------------------------------------------------- parameter validation (400)


def _enum_param(name: str, value: str | None, choices: tuple[str, ...]) -> str | None:
    if value is None:
        return None
    if value not in choices:
        if name == "zone":
            hint = tr("dashboard.err.zone_hint")
        elif name == "status":
            hint = tr("dashboard.err.status_hint")
        elif name == "staleness":
            hint = tr("dashboard.err.staleness_hint")
        else:
            hint = tr("dashboard.err.enum_hint",
                       name=name, choices=tr("dashboard.list_separator").join(choices))
        raise ToolError(tr("dashboard.err.unsupported", name=name, value=value), hint=hint)
    return value


def _int_param(name: str, value: str | None, low: int, high: int, default: int) -> int:
    if value is None:
        return default
    try:
        number = int(value.strip())
    except (ValueError, AttributeError):
        raise ToolError(tr("dashboard.err.unsupported", name=name, value=value),
                        hint=tr("dashboard.err.int_hint", name=name, low=low, high=high))
    if number < low or number > high:
        raise ToolError(tr("dashboard.err.unsupported", name=name, value=value),
                        hint=tr("dashboard.err.int_hint", name=name, low=low, high=high))
    return number


def _bool_param(name: str, value: str | None) -> bool | None:
    if value is None:
        return None
    if value not in _BOOLEANS:
        raise ToolError(tr("dashboard.err.unsupported", name=name, value=value),
                        hint=tr("dashboard.err.bool_hint", name=name))
    return value == "true"


def _not_found(error: str, hint: str) -> JSONResponse:
    return JSONResponse(status_code=404, content={"ok": False, "error": error, "hint": hint})


# ----------------------------------------------------------- the 4 GET routes


@_guard
def _cells_route(
    zone: Optional[str] = None,
    status: Optional[str] = None,
    staleness: Optional[str] = None,
    enabled: Optional[str] = None,
    source: Optional[str] = None,
    ids: Optional[str] = None,
    limit: Optional[str] = None,
    offset: Optional[str] = None,
):
    """Cell list (M1~M6 all live here, contract §4.1). The wall's normal use is one call with no
    parameters that returns everything."""
    zone = _enum_param("zone", zone, _ZONES)
    status = _enum_param("status", status, _STATUSES)
    staleness = _enum_param("staleness", staleness, _STALENESSES)
    enabled_flag = _bool_param("enabled", enabled)
    limit_value = _int_param("limit", limit, 1, 200, 200)
    offset_value = _int_param("offset", offset, 0, 10**9, 0)

    wanted: set[str] | None = None
    if ids is not None:
        wanted = {part.strip() for part in ids.split(",") if part.strip()}
        if len(wanted) > 50:
            raise ToolError(tr("dashboard.err.ids_too_many"),
                            hint=tr("dashboard.err.ids_too_many_hint"))

    payload = build_cells()
    cells = payload["cells"]
    filtered = []
    for cell in cells:
        if zone is not None and cell["zone"] != zone:
            continue
        if status is not None and cell["status"] != status:
            continue
        if staleness is not None and cell["staleness"] != staleness:
            continue
        if enabled_flag is not None and cell["enabled"] is not enabled_flag:
            continue
        if source is not None and cell["source"] != source:
            continue
        if wanted is not None and cell["id"] not in wanted:
            continue
        filtered.append(cell)

    page = filtered[offset_value: offset_value + limit_value]
    maybe_write_snapshot(cells, payload["generated_at"], skip=bool(payload.get("pending_refresh")))
    return {
        "ok": True,
        "generated_at": payload["generated_at"].isoformat(timespec="seconds"),
        "next_refresh_in": payload["next_refresh_in"],
        "total": len(filtered),
        "count": len(page),
        "cells": page,
    }


@_guard
def _cell_route(cell_id: str):
    """A single cell (contract §4.2): for manual refresh, troubleshooting and contract smoke
    tests -- not for frontend polling."""
    payload = build_cells()
    for cell in payload["cells"]:
        if cell["id"] == cell_id:
            return {
                "ok": True,
                "generated_at": payload["generated_at"].isoformat(timespec="seconds"),
                "cell": cell,
            }
    return _not_found(
        tr("dashboard.err.cell_not_found", cell=cell_id),
        tr("dashboard.err.cell_not_found_hint"),
    )


@_guard
def _history_route(points: Optional[str] = None):
    """Mini trends for the wall: the primary number of every cell over the last N snapshots.

    Batched on purpose — the wall draws dozens of cards, and one request per cell would be dozens of
    requests per poll. Cells without three readable, changing numbers are simply absent.
    """
    count = _int_param("points", points, 6, 240, 48)
    return {"ok": True, "points": count, "series": history_series(count)}


@_guard
def _snapshots_route(
    limit: Optional[str] = None,
    before: Optional[str] = None,
    flagged: Optional[str] = None,
):
    """Historical snapshot list (contract §4.3): newest first, cursor paging."""
    limit_value = _int_param("limit", limit, 1, 200, 30)
    flagged_flag = _bool_param("flagged", flagged)
    if before is not None and not _SNAP_ID_RE.match(before):
        raise ToolError(tr("dashboard.err.before_invalid", before=before),
                        hint=tr("dashboard.err.before_hint"))

    items, has_more = list_snapshots(limit_value, before, flagged_flag)
    return {"ok": True, "snapshots": items, "has_more": has_more}


@_guard
def _snapshot_route(snapshot_id: str):
    """One snapshot in detail (contract §4.4): the full cell array of that moment; to compare with
    the previous period, fetch two snapshots and diff them."""
    record = get_snapshot(snapshot_id)
    if record is None:
        return _not_found(
            tr("dashboard.err.snapshot_not_found", id=snapshot_id),
            tr("dashboard.err.snapshot_not_found_hint"),
        )
    return {"ok": True, "snapshot": record}


@_guard
def _wall_route():
    """The wall config a page needs at boot: appearance, page names, order, size tiers, hidden ids,
    drag coordinates and icon folders, plus the two file paths and any hand-edit warnings.

    Reading it creates ``wall.yaml`` from the commented template on first use, so "there is a file to
    edit" is true the first time anyone looks — the file is the product, not an export.
    """
    ensure_files()
    return wall_payload()


@_guard
def _wall_save_route(payload: Optional[dict] = None):
    """Write one full wall snapshot back (the UI's drag / theme / size / hide path).

    Body: ``{config: {...}, base_version?: "..."}``. ``config`` uses the same field names as
    ``GET /api/dashboard/wall``. ``base_version`` is the version the caller last saw: when it is stale
    the **YAML half** (theme / packing / tiers / hidden) is left to the file — a hand edit wins — while
    the layout half still applies, because the two halves carry disjoint fields (see
    ``_wall_config``). Sending no version means "I am the only writer" (scripts, the first save).
    """
    body = payload if isinstance(payload, dict) else {}
    return save_wall(body)


ROUTES = [
    {
        "method": "GET",
        "path": "/api/dashboard/cells",
        "endpoint": _cells_route,
    },
    {"method": "GET", "path": "/api/dashboard/wall", "endpoint": _wall_route},
    {"method": "POST", "path": "/api/dashboard/wall", "endpoint": _wall_save_route},
    {"method": "GET", "path": "/api/dashboard/cells/{cell_id}", "endpoint": _cell_route},
    {
        "method": "GET",
        "path": "/api/dashboard/history",
        "endpoint": _history_route,
    },
    {
        "method": "GET",
        "path": "/api/dashboard/snapshots",
        "endpoint": _snapshots_route,
    },
    {"method": "GET", "path": "/api/dashboard/snapshots/{snapshot_id}", "endpoint": _snapshot_route},
]

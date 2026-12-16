"""Shared ready/status probe cache for `/api/tools` and `/api/commands`.

Plugin status hooks can be expensive (the installed token-ledger plugin walks multi-GB agent logs).
Both the sidebar's tool list and the launcher's command catalog read those hooks; doing so on the
request path made startup wait many seconds. This module:

* returns the cached value immediately;
* on a cold key returns a benign placeholder (ready, empty text) and runs the probe in the
  background after a short delay, so an immediate wall fetch gets the plugin locks first;
* runs probes through the per-plugin lock (see `_plugin_locks.py`) so a status probe and a wall fetch
  never scan the same plugin state concurrently;
* refreshes expired entries in the background while serving the stale value;
* exposes `invalidate()` for registry changes (plugin install/remove/disable).
"""

from __future__ import annotations

import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from typing import Any, Iterator

from ._plugin_locks import lock_for

LOG = logging.getLogger("ihub.toolstatus")

#: Cache freshness for a probed status; after this the old value is served while refreshing.
TTL = 10.0
#: Cold probes start after this pause so a wall fetch right after launch takes the plugin locks first.
PROBE_DELAY = 10.0

_LOCK = threading.Lock()
_CACHE: dict[str, dict[str, Any]] = {}
_PENDING: dict[str, threading.Timer] = {}
_REFRESHING: set[str] = set()
_GEN = 0
_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="ihub-toolstatus")

# Dashboard fetches get priority: status probes wait while a wall build is in flight, so a probe
# never competes with a cold wall for the GIL/plugin locks.
_DASH_LOCK = threading.Lock()
_DASH_IDLE = threading.Condition(_DASH_LOCK)
_DASH_ACTIVE = 0


@contextmanager
def dashboard_scope() -> Iterator[None]:
    global _DASH_ACTIVE
    with _DASH_IDLE:
        _DASH_ACTIVE += 1
    try:
        yield
    finally:
        with _DASH_IDLE:
            _DASH_ACTIVE -= 1
            if _DASH_ACTIVE == 0:
                _DASH_IDLE.notify_all()


def _wait_dashboard_idle() -> None:
    with _DASH_IDLE:
        while _DASH_ACTIVE > 0:
            _DASH_IDLE.wait(timeout=30.0)


def invalidate() -> None:
    """Forget every cached value (the adapter/command registry changed)."""
    global _GEN
    with _LOCK:
        _GEN += 1
        for timer in _PENDING.values():
            timer.cancel()
        _PENDING.clear()
        _CACHE.clear()
        _REFRESHING.clear()


def _resolve(value: Any) -> Any:
    return value() if callable(value) else value


def _probe_owner(owner: str, ready: Any, status: Any, gen: int) -> dict[str, Any] | None:
    _wait_dashboard_idle()
    with (lock_for(owner) if owner else nullcontext()):
        probe = {
            "ready": _resolve(ready),
            "status": _resolve(status),
        }
    entry = {
        "ready": probe["ready"],
        "status": probe["status"],
        "at": time.monotonic(),
    }
    with _LOCK:
        if gen == _GEN:
            _CACHE[owner] = entry
    return entry


def _run_probe(owner: str, ready: Any, status: Any, gen: int) -> None:
    with _LOCK:
        if gen != _GEN:
            return
    try:
        _probe_owner(owner, ready, status, gen)
    except Exception as exc:  # noqa: BLE001 — a plugin status hook must not break the caller
        LOG.warning("[tools] 工具 %s 状态探测失败：%s", owner or "?", exc)
    finally:
        with _LOCK:
            if gen == _GEN:
                _PENDING.pop(owner, None)


def _refresh(owner: str, ready: Any, status: Any, gen: int) -> None:
    with _LOCK:
        if gen != _GEN:
            return
    try:
        _probe_owner(owner, ready, status, gen)
    except Exception as exc:  # noqa: BLE001
        LOG.warning("[tools] 工具 %s 状态刷新失败：%s", owner or "?", exc)
    finally:
        with _LOCK:
            if gen == _GEN:
                _REFRESHING.discard(owner)


def status_for(owner: str, ready: Any, status: Any) -> dict[str, Any]:
    """Non-blocking `{ready, status}` for one owning tool/plugin."""
    owner = str(owner or "")
    now = time.monotonic()
    refresh: tuple[str, Any, Any, int] | None = None
    with _LOCK:
        entry = _CACHE.get(owner)
        if entry is not None:
            if now - float(entry.get("at", 0)) >= TTL and owner not in _REFRESHING:
                _REFRESHING.add(owner)
                refresh = (owner, ready, status, _GEN)
            result = {"ready": entry.get("ready"), "status": entry.get("status")}
        else:
            if owner not in _PENDING:
                gen = _GEN

                def later() -> None:
                    _POOL.submit(_run_probe, owner, ready, status, gen)

                timer = threading.Timer(PROBE_DELAY, later)
                timer.daemon = True
                _PENDING[owner] = timer
                timer.start()
            result = {"ready": True, "status": ""}
    if refresh is not None:
        _POOL.submit(_refresh, *refresh)
    return result

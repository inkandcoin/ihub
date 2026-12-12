"""Panel isolation: an isolated plugin panel lives on **its own origin** and reaches only its own routes.

Why an origin and not a path prefix: a panel is plugin-supplied JavaScript. Served from the host origin
its `fetch('/api/...')` is a *same-origin* request, so it can read every other plugin's configuration,
the settings file and the plugin manager — and `POST /api/plugin-install` is a path to loading arbitrary
code. A path prefix cannot fix that (the same script can simply call the real path); the only boundary a
browser enforces for us is an origin boundary. An isolated panel is therefore served from
``<plugin-id>.plugins.localhost`` and the server answers **that host only** for:

* the plugin's own declared routes (``faces.routes``), method included;
* its own panel HTML (``GET /api/plugins/<id>/panel``);
* a tiny read-only shared allowlist (the UI language / theme).

Nothing else: no other plugin's routes, no settings writes, no plugin manager, no capsules.

``*.localhost`` resolves to the loopback on macOS/Windows/Linux per RFC 6761, so no hosts file and no DNS
are involved. The route table is rebuilt from the adapter registry (``refresh``), so a plugin installed,
updated or removed while the server runs cannot leave a stale permission behind.

The switch lives in settings (``panel_isolation``):

* ``"subdomain"`` (default) — the boundary above, panels reachable only on their own host;
* ``"off"`` — the legacy behaviour: panels served on the host origin with the host's privileges. It
  exists as an escape hatch for a panel that legitimately needs a host-level route, and it is the value
  that keeps pre-isolation behaviour testable.
"""

from __future__ import annotations

import re
from typing import Any, Iterable, Pattern

SUFFIX = ".plugins.localhost"

#: Host-level reads every panel may make (UI language / theme). Read-only, no secrets, no writes.
SHARED_GET = frozenset({"/api/settings", "/api/health"})

_PANEL_PATH = "/api/plugins/{plugin_id}/panel"


def panel_path(plugin_id: str) -> str:
    return _PANEL_PATH.format(plugin_id=plugin_id)


def host_for(plugin_id: str) -> str:
    return f"{plugin_id}{SUFFIX}"


def plugin_of(host: str | None) -> str | None:
    """``weather.plugins.localhost`` → ``weather``; every other host (including a capsule's) → None."""
    text = (host or "").lower().strip()
    if not text.endswith(SUFFIX):
        return None
    plugin_id = text[: -len(SUFFIX)].strip(".")
    return plugin_id or None


# ---------------------------------------------------------------- the switch


def isolation_on() -> bool:
    """Whether panels are isolated. Unreadable settings → on (the safe default)."""
    try:
        from .settings import read_settings, read_value

        settings, _warnings = read_settings()
        return read_value(settings, "panel_isolation") == "subdomain"
    except Exception:  # noqa: BLE001 — a settings problem must not turn the boundary off silently
        return True


# ---------------------------------------------------------------- route table


def _compile(path: str) -> Pattern[str]:
    """``/api/scheduler/jobs/{job_id}/run`` → a regex (path parameters match one segment)."""
    parts: list[str] = []
    for chunk in re.split(r"(\{[^}]*\})", path):
        if chunk.startswith("{") and chunk.endswith("}"):
            parts.append("[^/]+")
        else:
            parts.append(re.escape(chunk))
    return re.compile("^" + "".join(parts) + "/?$")


#: plugin id → [(METHOD, compiled path)]
_SCOPES: dict[str, list[tuple[str, Pattern[str]]]] = {}


def refresh(metas: Iterable[dict[str, Any]]) -> None:
    """Rebuild the table from the adapter registry (same pass that registers routes)."""
    scopes: dict[str, list[tuple[str, Pattern[str]]]] = {}
    for meta in metas:
        plugin_id = str(meta.get("id") or "")
        if not plugin_id:
            continue
        routes: list[tuple[str, Pattern[str]]] = []
        for route in (meta.get("faces") or {}).get("routes") or []:
            method = str(route.get("method") or "").upper()
            path = str(route.get("path") or "")
            if method and path:
                routes.append((method, _compile(path)))
        scopes[plugin_id] = routes
    _SCOPES.clear()
    _SCOPES.update(scopes)


def permits(plugin_id: str, method: str, path: str) -> bool:
    """May a panel of ``plugin_id`` make this request on its own host?"""
    verb = (method or "").upper()
    if verb == "HEAD":
        verb = "GET"
    if verb == "GET":
        if path in SHARED_GET or path == panel_path(plugin_id):
            return True
    for declared, pattern in _SCOPES.get(plugin_id, ()):
        if declared == verb and pattern.match(path):
            return True
    return False


def scopes() -> dict[str, int]:
    """Read-only view for tests/diagnostics: plugin id → number of permitted routes."""
    return {plugin_id: len(routes) for plugin_id, routes in _SCOPES.items()}

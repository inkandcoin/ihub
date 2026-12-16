"""ihub local GUI server.

Start everything with `uv run ihub gui`:
  * backend: FastAPI exposing /api/*
  * frontend: the React app in web/, served directly once built
  * dev mode: `ihub gui --dev` starts only the API; run the frontend with
    `npm run dev` (Vite proxies /api)

Tools register themselves: modules under ihub/server/adapters/ that export
TOOL_META (one tool) or TOOL_METAS (several) are discovered automatically.
Adding a tool does not require touching this file.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
import logging
import os
import threading
import time
import webbrowser
from pathlib import Path
from urllib.parse import urlsplit

import ihub.cli.env  # noqa: F401

from fastapi import APIRouter, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .adapters import ToolError, discover_adapters, discover_routes, on_registry_change
from .adapters import _panel_scope as panel_scope
from .adapters import _tool_status
from .adapters.params import apply_route_params
from ihub.i18n import tr_at

from ihub import __version__
from ihub._data import frontend_dist
from ihub.i18n import tr

ROOT = Path(__file__).resolve().parent.parent  # = ihub/ (same layout in source tree and wheel)
DIST = frontend_dist() or (ROOT / "web" / "dist")
VERSION = __version__
LOG = logging.getLogger("ihub.server")

@asynccontextmanager
async def _lifespan(_app: FastAPI):
    """Host process lifecycle: start built-in background mechanisms (scheduler) with the server
    and stop them cleanly on shutdown."""
    from .adapters import _scheduler as sched

    try:
        sched.ensure_started()
    except Exception as exc:  # noqa: BLE001 — a broken schedule.json must not block the server
        LOG.warning("[cron] 后端启动时调度线程未拉起：%s", exc)
    try:
        yield
    finally:
        sched.stop()


app = FastAPI(
    title="ihub",
    version=VERSION,
    docs_url="/api/docs",
    openapi_url="/api/openapi.json",
    lifespan=_lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        # Tauri desktop native WebView origin
        "tauri://localhost",
        "http://tauri.localhost",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Security response headers for the main app. The CSP mirrors tauri/tauri.conf.json:
#   * script-src needs 'unsafe-inline': srcdoc iframes inherit the parent CSP, so
#     without it the editor/sample tools lose their inline scripts (run web/smoke.mjs
#     before changing this).
#   * connect-src is limited to the local machine so page scripts cannot call out.
SECURITY_CSP = (
    # `connect-src` carries the panel origins as well: before framing a panel the app probes its URL
    # with a `no-cors` GET (`mode: 'no-cors'`) to tell "cannot reach this origin" apart from "loaded a
    # blank page", which is the only way to notice a WebKit-only failure (see server/_loopback6.py).
    # `ipc:` / `http://ipc.localhost` are how the desktop shell's webview reaches Rust: the window
    # loads this page over http (see `tauri/capabilities/main-window.json`), so the page's own CSP has
    # to allow the IPC channel. Both are no-ops in a browser.
    "default-src 'self'; connect-src 'self' http://127.0.0.1:8790 http://*.localhost:* "
    "ipc: http://ipc.localhost; "
    # Isolated plugin panels live on their own origin (see adapters/_panel_scope.py); the app must be
    # allowed to frame them. Mirrored in tauri/tauri.conf.json.
    "frame-src 'self' http://*.localhost:* http://127.0.0.1:8790; "
    "img-src 'self' data: https:; script-src 'self' 'unsafe-inline'; "
    "style-src 'self' 'unsafe-inline'"
)


def _request_from_capsule(request) -> bool:
    """Whether the request came from a capsule in the library: the Referer is under
    /capsules/, or it is a same-origin browser request without a Referer.

    The second case covers Service Workers and `referrerPolicy: 'no-referrer'`:
    they still look same-origin in `Sec-Fetch-*` but send no Referer. The main
    app's own fetches always carry a Referer, and Tauri (cross-origin) plus
    curl/scripts (no `Sec-Fetch-*`) are unaffected.
    """
    raw = request.headers.get("referer", "")
    if raw:
        try:
            return urlsplit(raw).path.startswith("/capsules/")
        except ValueError:
            return False
    site = (request.headers.get("sec-fetch-site") or "").lower()
    mode = (request.headers.get("sec-fetch-mode") or "").lower()
    return site == "same-origin" and mode in ("cors", "no-cors", "same-origin")


_LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1", "tauri.localhost"}
#: Serving behind a reverse proxy means the Host header is the public name, which the DNS-rebinding
#: gate below would (correctly) reject. A deployment therefore declares the names it answers on:
#: ``IHUB_ALLOWED_HOSTS=hub.example.com,hub2.example.com`` (comma separated, ports are ignored).
#: Empty by default, so a plain `ihub gui` keeps the loopback-only rule.
ENV_ALLOWED_HOSTS = "IHUB_ALLOWED_HOSTS"
_TAURI_ORIGINS = {"tauri://localhost", "http://tauri.localhost"}
_WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


def _extra_hosts() -> set[str]:
    raw = os.environ.get(ENV_ALLOWED_HOSTS, "")
    return {part.strip().lower() for part in raw.split(",") if part.strip()}


def _host_allowed(host: str) -> bool:
    """Accept loopback / ``*.localhost`` (capsule subdomains) / names declared in ``IHUB_ALLOWED_HOSTS``.

    The last group is what a reverse-proxied deployment needs; it is read from the environment every
    request, so a container can change its public name without a code change.
    """
    host = (host or "").lower()
    if host in _LOCAL_HOSTS:
        return True
    if host in _extra_hosts():
        return True
    return host.endswith(".localhost") and len(host) > len(".localhost")


def _origin_allowed(origin: str | None, host: str) -> bool:
    """Origin allowlist for write methods: local http(s), capsule subdomains, native Tauri.

    - No Origin (curl, native Tauri requests, some same-origin requests) -> allow;
      Host/Sec-Fetch gate it instead.
    - If present it must be local; `Origin: https://evil.example` is always rejected.
    """
    if not origin:
        return True
    if origin in _TAURI_ORIGINS:
        return True
    from urllib.parse import urlsplit

    try:
        parts = urlsplit(origin)
    except ValueError:
        return False
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return False
    h = parts.hostname.lower()
    if h in _LOCAL_HOSTS or (h.endswith(".localhost") and len(h) > len(".localhost")):
        return True
    return h == host  # fallback: same Host (unreachable normally, unless custom hosts)


# ------------------------------------------- plugins installed while the GUI runs
#
# The adapter registry is built once per process. An install **through the settings page** calls
# `notify_registry_change()` and rebuilds it on the spot; an install from **outside** this process (a
# `ihub plugin install` in a terminal, another agent dropping a directory into `<config>/plugins/`, a
# `disabled` file toggled by hand) had no callback to call, so the sidebar and the wall kept serving the
# old tool list until the app restarted.
#
# Instead of a watcher thread, every `/api/` request asks one cheap question — "did the plugin directory
# change?" — as an `iterdir()` of directory mtimes (no file contents), at most once every couple of
# seconds. Editing a file inside a plugin directory bumps that directory's mtime, so declaration edits
# count as changes too. A rebuild that fails keeps the previous registry (see `refresh_adapters`).
_PLUGIN_SCAN_EVERY = 2.0
_plugin_scan: dict = {"at": 0.0, "fingerprint": None}


def _plugin_set_fingerprint() -> tuple[tuple[str, int], ...]:
    """(name, directory mtime) per external plugin — the cheapest signal that the set changed."""
    from .adapters._plugin_loader import plugins_dir  # lazy: config root is resolved per call

    try:
        entries = sorted(plugins_dir().iterdir())
    except OSError:
        return ()
    out: list[tuple[str, int]] = []
    for path in entries:
        if not path.is_dir() or path.name.startswith((".", "_")):
            continue
        try:
            out.append((path.name, path.stat().st_mtime_ns))
        except OSError:
            out.append((path.name, 0))
    return tuple(out)


def _reload_plugins_if_changed() -> None:
    now = time.monotonic()
    if now - float(_plugin_scan["at"]) < _PLUGIN_SCAN_EVERY:
        return
    _plugin_scan["at"] = now
    fingerprint = _plugin_set_fingerprint()
    previous = _plugin_scan["fingerprint"]
    _plugin_scan["fingerprint"] = fingerprint
    if previous is None or fingerprint == previous:
        return  # first scan only seeds the baseline
    if refresh_adapters():
        LOG.info("[adapters] 插件目录变了，已在不重启的情况下重建工具表：%s",
                 ", ".join(name for name, _ in fingerprint) or "（空）")
    else:
        LOG.error("[adapters] 插件目录变了，但新声明有问题；继续沿用上一份工具表")


@app.middleware("http")
async def _plugin_hot_reload(request, call_next):
    """Adopt a plugin set that changed outside this process (CLI / another agent / a copied directory).

    Defined **before** the security middleware on purpose: Starlette runs the most recently added
    middleware outermost, so this one sits inside it — a request the Host gate rejects never pays for the
    scan.
    """
    if request.url.path.startswith("/api/"):
        _reload_plugins_if_changed()
    return await call_next(request)


@app.middleware("http")
async def _security_headers(request, call_next):
    raw_host = request.headers.get("host", "")
    host = (request.url.hostname or "").lower()
    if not raw_host or not _host_allowed(host):
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": tr("server.host_not_allowed", host=repr(raw_host)),
                "hint": tr("server.host_not_allowed_hint"),
            },
        )

    # A plugin panel's own origin (``<plugin>.plugins.localhost``): only that plugin's routes exist here.
    # This is the boundary the same-origin panel never had — see adapters/_panel_scope.py.
    panel_id = panel_scope.plugin_of(host)
    if panel_id is not None:
        if not panel_scope.isolation_on():
            return JSONResponse(
                status_code=404,
                content={
                    "ok": False,
                    "error": tr("server.panel_host_disabled", id=panel_id),
                    "hint": tr("server.panel_host_disabled_hint"),
                },
            )
        if not panel_scope.permits(panel_id, request.method, request.url.path):
            return JSONResponse(
                status_code=403,
                content={
                    "ok": False,
                    "error": tr("server.panel_host_api_forbidden", path=request.url.path, id=panel_id),
                    "hint": tr("server.panel_host_api_forbidden_hint"),
                },
            )

    # Capsule subdomains are the sibling mechanism (``<scope>.localhost``); a panel host is not one.
    capsule_host = host.endswith(".localhost") and host != "localhost" and panel_id is None
    if capsule_host:
        # A subdomain origin may only reach its own /capsules/*; host API and main UI stay closed
        if request.url.path.startswith("/api/"):
            return JSONResponse(
                status_code=403,
                content={
                    "ok": False,
                    "error": tr("server.capsule_host_api_forbidden"),
                    "hint": tr("server.capsule_host_api_forbidden_hint"),
                },
            )
        if not request.url.path.startswith("/capsules/"):
            return JSONResponse(
                status_code=404,
                content={"ok": False, "error": tr("server.capsule_subdomain_only_capsules")},
            )

    if request.method in _WRITE_METHODS:
        origin = request.headers.get("origin")
        # Origin only: browsers send it for forms/POST/beacon; native Tauri requests may
        # omit it, so we must not blanket-reject on Sec-Fetch-Site (that would block the
        # desktop shell itself). DNS rebinding is stopped by the Host gate.
        if not _origin_allowed(origin, host):
            return JSONResponse(
                status_code=403,
                content={
                    "ok": False,
                    "error": tr("server.cross_origin_write_denied"),
                    "hint": tr("server.cross_origin_write_denied_hint"),
                },
            )
        # An isolated panel may write only to its own host. Without this a panel could POST a
        # "simple" cross-origin request at the main app (the response is unreadable, the side effect
        # is not) — the Origin header is what makes it attributable.
        if origin:
            try:
                origin_host = (urlsplit(origin).hostname or "").lower()
            except ValueError:
                origin_host = ""
            if panel_scope.plugin_of(origin_host) is not None and origin_host != host:
                return JSONResponse(
                    status_code=403,
                    content={
                        "ok": False,
                        "error": tr("server.panel_cross_host_write_denied"),
                        "hint": tr("server.panel_cross_host_write_denied_hint"),
                    },
                )

    # Capsule pages may only reach their own folder: the host /api/* is never open to a
    # capsule. The browser-side CSP connect-src already blocks one layer; this is the
    # server-side backstop (forged non-browser requests are not bound by CSP anyway, but
    # they carry no Referer and so do not conflict with this check).
    if request.url.path.startswith("/api/") and _request_from_capsule(request):
        return JSONResponse(
            status_code=403,
            content={
                "ok": False,
                "error": tr("server.capsule_host_api_forbidden"),
                "hint": tr("server.capsule_host_api_forbidden_hint_external"),
            },
        )
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    # Same-origin requests must carry a Referer: capsule isolation relies on it to tell
    # which capsule a request came from. Cross-origin still leaks nothing (`same-origin`
    # means the full URL is only sent same-origin).
    response.headers.setdefault("Referrer-Policy", "same-origin")
    # Keep API responses (including editor HTML) out of the HTTP cache: bodies never
    # cross the network, and tool code should not linger on disk either.
    if request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    if "text/html" in response.headers.get("content-type", ""):
        response.headers.setdefault("Content-Security-Policy", SECURITY_CSP)
    return response


@app.exception_handler(ToolError)
async def _tool_error(_request, exc: ToolError):
    return JSONResponse(
        status_code=400, content={"ok": False, "error": exc.message, "hint": exc.hint}
    )


_registered_adapters: list[dict] = []

def _invalidate_tool_status_cache() -> None:
    _tool_status.invalidate()

# Marks the endpoint functions a route was registered from. Adapter routes are **rebuilt** while the
# server runs (a plugin can be installed / removed / disabled from the settings page), so they have to
# be findable in `app.router.routes`; capability ROUTES and the hand-written API never carry the mark and
# are therefore left alone.
_ADAPTER_ROUTE_MARK = "__ihub_adapter_route__"

# Route method table, shared by adapters and capability-style modules (ROUTES).
# HEAD / OPTIONS / PUT exist for capsules in the library (/capsules/*): single-file apps
# (TiddlyWiki and friends) probe OPTIONS + DAV headers to decide the server can save,
# fetch an ETag with HEAD, and save the whole file back with PUT. DELETE backs deleting
# data files inside a capsule sandbox (a chat capsule removes its sessions through it).
# See ihub/server/adapters/capsules.py.
_HTTP_METHODS = {
    "GET": app.get,
    "POST": app.post,
    "PUT": app.put,
    "HEAD": app.head,
    "OPTIONS": app.options,
    "DELETE": app.delete,
}


def _build_adapter_routes(metas: list[dict]) -> list:
    """Register every adapter's ``faces.routes`` on a **scratch** router and return the routes.

    Building them aside keeps the splice in `_splice_adapter_routes` in charge of where the block
    goes, so a rebuild does not move adapter routes behind later-registered paths and change which
    route wins a matching contest.

    Routes live in ``meta["faces"]["routes"]`` (declarative params in ``adapters/params.py``): routes
    that declare ``params`` get their endpoint signature rewritten by ``apply_route_params`` so
    HTTP/MCP/CLI share one params spec; those that do not keep their own signature.
    """
    scratch = APIRouter()
    verbs = {
        "GET": scratch.get,
        "POST": scratch.post,
        "PUT": scratch.put,
        "HEAD": scratch.head,
        "OPTIONS": scratch.options,
        "DELETE": scratch.delete,
    }
    for meta in metas:
        faces = meta.get("faces") or {}
        for route in faces.get("routes", []):
            register = verbs.get(str(route["method"]).upper())
            if register is None:
                continue
            if route.get("params") is not None:
                where = f"{meta['id']}:{route['path']}"
                apply_route_params(route["endpoint"], route, where=where)
            endpoint = route["endpoint"]
            try:
                setattr(endpoint, _ADAPTER_ROUTE_MARK, True)
            except (AttributeError, TypeError):
                pass  # a builtin / slot wrapper: then the route simply cannot be rebuilt
            register(route["path"])(endpoint)
    return list(scratch.routes)


def _splice_adapter_routes(routes: list) -> None:
    """Swap the adapter route block in `app.router.routes`, **in place** (same match-order slot)."""
    kept = []
    start: int | None = None
    for route in app.router.routes:
        if getattr(getattr(route, "endpoint", None), _ADAPTER_ROUTE_MARK, False):
            if start is None:
                start = len(kept)
            continue
        kept.append(route)
    if start is None:
        start = len(kept)
    kept[start:start] = routes
    app.router.routes[:] = kept


def _register_adapters() -> None:
    """(Re)build the adapter registry: routes + the tool metadata behind ``/api/tools``.

    Called once at import and again by `refresh_adapters` whenever the plugin set changes, so this
    must stay **idempotent**: it replaces the previous adapter routes instead of adding a second copy.
    """
    metas = [entry["meta"] for entry in discover_adapters()]
    _splice_adapter_routes(_build_adapter_routes(metas))
    # Same pass, same truth: what each plugin's panel may call (adapters/_panel_scope.py)
    panel_scope.refresh(metas)
    _registered_adapters[:] = metas
    _invalidate_tool_status_cache()
    app.openapi_schema = None  # /api/docs must describe the routes that exist now


def refresh_adapters() -> bool:
    """Rebuild the registry after the plugin set changed (install / remove / enable / disable).

    Why it exists: the settings page can install and uninstall plugins **while the backend runs**. A
    removed plugin whose tool stayed in `/api/tools` showed up in the sidebar as "this tool has no
    panel yet", and a fresh install had no working routes at all — both are the same frozen snapshot.

    A bad declaration makes `discover_adapters` raise ValueError (red at startup, by design). Here it
    must not take a working server down: keep the previous registry, log loudly, and report failure to
    the caller (the plugin endpoints pass it on as `restart_required`).
    """
    try:
        _register_adapters()
    except ValueError as exc:
        LOG.error("[adapters] 插件声明有问题，沿用上一份工具表（下次启动会直接报错）：%s", exc)
        return False
    # This rebuild already saw whatever the directory holds now: seed the hot-reload baseline so the next
    # scan does not rebuild the same change a second time.
    _plugin_scan["fingerprint"] = _plugin_set_fingerprint()
    return True


on_registry_change(refresh_adapters)


def _register_capability_routes() -> None:
    """Capability-style modules (e.g. dashboard, scheduler, capsules, settings): routes
    only, no launcher tool entry. Registered once — they ship with the software and never change."""
    for route in discover_routes():
        if route.get("params") is not None:
            apply_route_params(route["endpoint"], route, where=f"capability:{route['path']}")
        _HTTP_METHODS[route["method"]](route["path"])(route["endpoint"])


_register_adapters()
_register_capability_routes()


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "version": VERSION, "service": "ihub GUI"}


#: Panels are trusted plugin code (a plugin already runs Python in this process), so this CSP is
#: hygiene rather than a sandbox: no cross-origin navigations, inline styles/scripts allowed because
#: the panel is one self-contained file.
PANEL_CSP = (
    "default-src 'self' https: data: blob:; "
    "script-src 'self' 'unsafe-inline' https:; "
    "style-src 'self' 'unsafe-inline' https:; "
    "img-src 'self' data: https:; "
    "connect-src 'self' https:; "
    "form-action 'none'; "
    "base-uri 'none'"
)

#: The isolated variant: the panel's origin is its own, so `'self'` already means "only this plugin".
#: No remote scripts and no outbound `connect-src` — a panel cannot exfiltrate what it can read, and it
#: cannot reach another plugin (the server enforces that as well: two layers, like capsules).
PANEL_CSP_ISOLATED = (
    "default-src 'none'; "
    "script-src 'self' 'unsafe-inline'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: https:; "
    "font-src 'self' data:; "
    "media-src 'self' data:; "
    "connect-src 'self'; "
    "form-action 'none'; "
    "base-uri 'none'"
)


def panel_csp() -> str:
    return PANEL_CSP_ISOLATED if panel_scope.isolation_on() else PANEL_CSP


@app.get("/api/plugins/{plugin_id}/panel")
def plugin_panel(plugin_id: str, request: Request):
    """Serve a plugin's own screen (`presentation.panel`) as one HTML file.

    The workbench shows it in an iframe, so a plugin ships its UI with no build step in this repo and
    no shared component tree. Every "there is no screen here" case — unknown id, plugin installed but
    not loaded (`disabled`), no declaration, file removed after install — is a 404 with a plain
    message, so a disabled plugin cannot keep serving its panel and scripts can tell "gone" (404)
    from "the host broke" (5xx).
    """
    from fastapi.responses import FileResponse, JSONResponse
    from .adapters import _plugin_loader as L

    def missing(message: str) -> JSONResponse:
        return JSONResponse(status_code=404, content={"ok": False, "error": message, "hint": ""})

    # Isolated panels are served on their own origin only. A request on another host is answered with
    # the address that would work, so a bookmarked old URL is a message and not a blank iframe.
    if panel_scope.isolation_on():
        wanted = panel_scope.plugin_of(request.url.hostname or "")
        if wanted != plugin_id:
            port = request.url.port or 8790
            scheme = request.url.scheme or "http"
            host = panel_scope.host_for(plugin_id)
            return JSONResponse(status_code=404, content={
                "ok": False,
                "error": tr("server.panel_host_only", id=plugin_id),
                "hint": f"{scheme}://{host}:{port}{panel_scope.panel_path(plugin_id)}",
            })

    # Serving is gated on the *loaded* adapter set, not on the directory: `disabled` leaves the files
    # in place, and a panel must disappear together with its tool. The registered meta is the single
    # source of the declaration (`plugin.json` is merged into it on discovery).
    meta = next((m for m in list(_registered_adapters) if m.get("id") == plugin_id), None)
    if meta is None:
        return missing(tr("plugins.err.unknown_id", id=plugin_id))
    entry = (meta.get("presentation") or {}).get("panel")
    if not entry:
        return missing(tr("plugins.err.panel_undeclared", id=plugin_id))
    target = _panel_target(plugin_id, str(entry))
    if target is None:
        return missing(tr("plugins.err.panel_missing", entry=repr(entry)))
    response = FileResponse(target, media_type="text/html")
    response.headers["Content-Security-Policy"] = panel_csp()
    response.headers["Cache-Control"] = "no-store"
    return response


def _panel_target(plugin_id: str, entry: str) -> Path | None:
    """The declared panel file, resolved against its two possible roots.

    A **built-in** tool ships its screen inside the package (`ihub/_data/panels/<id>/`), so a
    capability that graduates out of the marketplace keeps the screen it already had without a port
    to the React tree; a **third-party** plugin keeps it in its own directory (`<config>/plugins/`).
    Whichever root answers, the resolved path must stay inside it: a declaration escapes the
    directory (`../`) and the panel is refused rather than served.
    """
    from ihub._data import data_dir
    from .adapters import _plugin_loader as L

    roots: list[Path] = []
    bundled = data_dir("panels")
    if bundled is not None:
        roots.append(bundled / plugin_id)
    roots.append(L.plugins_dir() / plugin_id)
    for root in roots:
        try:
            target = (root / entry).resolve()
            root_resolved = root.resolve()
        except OSError:
            continue
        if root_resolved in target.parents and target.is_file():
            return target
    return None


@app.get("/api/tools")
def tools(request: Request) -> dict:
    """The tool list behind the sidebar / launcher (`_registered_adapters` is rebuilt live, so a
    plugin installed or removed while the server runs appears / disappears without a restart).

    Status probes run in parallel, cached for `_TOOLS_STATUS_TTL`; after the TTL the cached value is
    returned immediately and refreshed in the background. Translations and panel URLs are built on
    each request, so switching language or host never serves a stale response body.
    """
    metas = list(_registered_adapters)  # copy: a rebuild may replace the list from the event loop
    tool_list = []
    for meta in metas:
        owner = str(meta.get("id") or "")
        probe = _tool_status.status_for(owner, meta.get("ready"), meta.get("status"))
        ready = probe.get("ready")
        status_val = probe.get("status")
        cli = (meta.get("faces") or {}).get("cli") or {}
        tool_list.append({
            "id": meta["id"],
            "name": tr_at(meta["name"], owner=meta["id"]),
            "icon": meta["icon"],
            "description": tr_at(meta["description"], owner=meta["id"]),
            "ready": ready,
            "status": tr_at(status_val, owner=meta["id"]),
            # Optional: launcher search keywords declared by the adapter (omitted when absent)
            **({"keywords": meta["keywords"]} if meta.get("keywords") else {}),
            # Optional: a plugin that ships its own screen (`presentation.panel`) — the workbench
            # renders it in an iframe instead of the "no panel yet" placeholder.
            **({"panel": _panel_url(request, meta['id'])}
               if (meta.get("presentation") or {}).get("panel") else {}),
            # Optional: the tool declares a launcher-runnable command (`faces.cli.command`, see
            # adapters/commands.py) — the launcher hints "space for arguments" on that row.
            **({"command": cli["command"]}
               if isinstance(cli, dict) and cli.get("command") else {}),
        })
    return {"ok": True, "tools": tool_list}


def _panel_url(request: Request, plugin_id: str) -> str:
    """Where the workbench should point its iframe.

    Isolation on → the plugin's own origin (the only place the panel exists). Off → the relative path,
    i.e. the legacy same-origin panel.
    """
    if not panel_scope.isolation_on():
        return panel_scope.panel_path(plugin_id)
    port = request.url.port or 8790
    scheme = request.url.scheme or "http"
    return f"{scheme}://{panel_scope.host_for(plugin_id)}:{port}{panel_scope.panel_path(plugin_id)}"


def _mount_frontend() -> bool:
    # `ihub gui --dev` starts the API only: the frontend runs under Vite, dist is not served here.
    if os.environ.get("IHUB_GUI_NO_FRONTEND") == "1":
        return False
    if not DIST.is_dir():
        return False
    # SPA path-routing fallback: return index.html for /apps/{app_id}, /settings, etc.
    @app.get("/apps/{app_id:path}")
    @app.get("/settings")
    async def _spa_fallback():
        return FileResponse(DIST / "index.html")

    app.mount("/", StaticFiles(directory=str(DIST), html=True), name="web")
    return True


_mount_frontend()


def run_gui(port: int = 8790, open_browser: bool = True, dev: bool = False) -> int:
    import uvicorn

    # `IHUB_HOST=0.0.0.0` is for a container/reverse-proxy deployment; default stays loopback-only.
    host = (os.environ.get("IHUB_HOST") or "127.0.0.1").strip() or "127.0.0.1"
    url = f"http://127.0.0.1:{port}/"
    if not dev and not DIST.is_dir():
        print(tr("server.frontend_not_built"))
        print("    cd web && npm install && npm run build")
        print(tr("server.frontend_dev_mode_hint"))
    print(f"ihub GUI  →  {url}")

    if open_browser and not dev:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()

    # Plugin panels live on `<id>.plugins.localhost`, a name macOS resolves to **both** `::1` and
    # `127.0.0.1`; Chromium falls back to IPv4, WebKit (the desktop shell's WKWebView, Safari) does
    # not. With a loopback-only IPv4 listener the panel iframe therefore never reaches us there — it
    # was blank in the app while the same URL worked in Chrome. See `_loopback6.py` for why this is a
    # byte relay and not a second uvicorn.
    relay = None
    if host in ("127.0.0.1", "localhost"):
        from ._loopback6 import start as start_loopback6

        relay = start_loopback6(port)
    try:
        uvicorn.run(app, host=host, port=port, log_level="info")
    finally:
        if relay is not None:
            relay.stop()
    return 0

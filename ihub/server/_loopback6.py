"""IPv6 loopback relay: ``::1:<port>`` → ``127.0.0.1:<port>``, byte for byte.

Why this exists. A plugin panel is served from **its own origin**
(``http://<id>.plugins.localhost:<port>``, see ``adapters/_panel_scope.py``), and on macOS that name
resolves to **both** ``::1`` and ``127.0.0.1`` while the GUI listens on IPv4 loopback only. Chromium
(and curl) fall back to IPv4 silently, so the browser build always worked; WebKit — the desktop shell's
WKWebView, and Safari — does not, so the panel iframe never reached the server at all. Measured: the
backend log held no request for the panel while the same URL loaded fine in Chrome, which is what
"panels are blank in the app but fine in the browser" actually was. It was never CSP or ATS:
``tauri.conf.json`` already allows ``frame-src http://*.localhost:*``.

Why a relay instead of a second uvicorn: a second server would run the app's lifespan twice (scheduler,
probes, registry hook — all with side effects). This forwards bytes only, and it keeps the request's
``Host`` header intact, so the host gate and ``_panel_scope`` still authorise every request; the panel
origin gets exactly the routes it had over IPv4.

Scope: binds **``::1`` only** — never ``::`` — so the "listen on loopback, nothing else" rule that
``run_gui`` documents is unchanged. When IPv6 is unavailable, or the address is already taken, startup
logs one warning and continues: a panel is not worth refusing to boot over.
"""

from __future__ import annotations

import asyncio
import logging
import socket
import threading

LOG = logging.getLogger("ihub.server")

#: Connect/read buffer for the byte pump; a panel request is small, this only decides throughput.
CHUNK = 64 * 1024
#: How long `start()` waits for the listener to come up before reporting failure.
START_TIMEOUT = 3.0


class Loopback6Relay:
    """``::1:<port>`` accepted and forwarded to ``127.0.0.1:<port>`` on its own thread."""

    def __init__(self, port: int, target_host: str = "127.0.0.1") -> None:
        self.port = port
        self.target_host = target_host
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._server: asyncio.AbstractServer | None = None
        self._ready = threading.Event()
        self._failure: str | None = None

    # ------------------------------------------------------------------ lifecycle

    def start(self) -> bool:
        """Bring the listener up. Returns False (with one log line) when IPv6 is not usable."""
        if not socket.has_ipv6:
            self._failure = "this Python has no IPv6 support"
            return False
        self._thread = threading.Thread(target=self._run, name="ihub-loopback6", daemon=True)
        self._thread.start()
        self._ready.wait(timeout=START_TIMEOUT)
        if self._failure is not None or not self._thread.is_alive():
            LOG.warning(
                "[server] IPv6 loopback relay for port %s not started (%s) — plugin panels will only "
                "load in browsers that fall back from ::1 to 127.0.0.1",
                self.port,
                self._failure or "listener did not start",
            )
            return False
        LOG.info("[server] IPv6 loopback relay: [::1]:%s → %s:%s", self.port, self.target_host, self.port)
        return True

    def stop(self) -> None:
        loop, server = self._loop, self._server
        if loop is None or server is None:
            return
        try:
            loop.call_soon_threadsafe(server.close)
        except RuntimeError:  # loop already closed (process shutting down)
            pass

    # ------------------------------------------------------------------ internals

    def _run(self) -> None:
        try:
            asyncio.run(self._serve())
        except Exception as exc:  # noqa: BLE001 — startup must never take the GUI down
            self._failure = f"{type(exc).__name__}: {exc}"
            self._ready.set()

    async def _serve(self) -> None:
        self._loop = asyncio.get_running_loop()
        try:
            self._server = await asyncio.start_server(self._handle, "::1", self.port)
        except OSError as exc:
            self._failure = f"{type(exc).__name__}: {exc}"
            self._ready.set()
            return
        self._ready.set()
        async with self._server:
            try:
                await self._server.serve_forever()
            except asyncio.CancelledError:
                pass

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            up_reader, up_writer = await asyncio.open_connection(self.target_host, self.port)
        except OSError:
            writer.close()
            return
        await asyncio.gather(
            self._pipe(reader, up_writer),
            self._pipe(up_reader, writer),
        )

    @staticmethod
    async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while chunk := await reader.read(CHUNK):
                writer.write(chunk)
                await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            try:
                writer.close()
            except (ConnectionError, RuntimeError):
                pass


def start(port: int) -> Loopback6Relay | None:
    """Start the relay when the GUI is bound to IPv4 loopback (the default); None otherwise."""
    relay = Loopback6Relay(port)
    return relay if relay.start() else None

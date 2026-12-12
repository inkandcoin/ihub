"""Launcher command runner: run a declared ``faces.cli`` command from the launcher, in-process.

Capability-style module: it declares only ``ROUTES`` and takes no launcher tool entry.

In one line: typing ``zdic 汉`` in the launcher runs exactly what ``ihub zdic 汉`` runs — same
declaration, same ``argparse`` translation, same handler, same exit code. Not a shell, not a
subprocess, not a re-implementation of parameter parsing.

Contract

  * ``GET  /api/commands``      the catalog: every installed / enabled plugin's ``faces.cli``
    declaration, normalized into JSON-safe data (command, help, owning tool, ready state, panel,
    params, subcommands). Read-only, no side effects
  * ``POST /api/commands/run``  ``{command, sub?, argv: [...]}`` → ``{ok, exit, text, data?,
    error?, hint?, duration_ms, truncated}``. ``argv`` is an **argument vector**, never a shell
    string: the server hands it to the same ``argparse`` parser the CLI uses, so nargs / choices /
    defaults / types cannot drift between ``ihub x`` and the launcher

Why argv and not structured ``{param: value}``: the declaration's semantics *are* argparse's
semantics (``nargs: "*"`` gives ``[]``, a ``?`` positional gives ``None``, a switch defaults to
``False``). Re-deriving those in the launcher would be a second implementation that drifts. The
launcher already renders the argv line it is about to run, so it has nothing to compute.

Three execution facts this runner is built around (all real; none may be papered over):

  1. **stdout capture is process-global**, so two concurrent runs would interleave their output.
     A single process-wide lock serializes execution (commands are human-triggered: contention is
     nil, correctness is total).
  2. **Interactive commands cannot run here**: ``memos auth`` calls ``input()`` and ``zdic`` reads
     stdin when it has no words. stdin is replaced with an empty stream, so such a command gets EOF
     instead of hanging forever; EOF is translated into "run it in a terminal", never a silent hang.
  3. **Handlers signal two ways**: returning data (printed as JSON by ``generate.dispatch``) or
     printing and returning an exit code. Both converge here: captured stdout is parsed as JSON when
     possible and kept as plain text otherwise.

A failing run is **never** reported as success: ``ok`` is ``exit == 0`` and, when the command
emitted ``{"ok": false, "error", "hint"}``, those fields are lifted to the top level (the shape
``ToolError`` and the frontend already understand).
"""

from __future__ import annotations

import contextlib
import io
import json
import logging
import sys
import threading
import time
from typing import Any

from pydantic import BaseModel, Field

from ihub.i18n import tr, tr_at

from . import ToolError, on_registry_change
from .params import normalize_params

LOG = logging.getLogger("ihub.commands")

#: Serializes runs: stdout / stderr / stdin redirection is process-global (see module docstring).
_RUN_LOCK = threading.Lock()

#: Captured output cap (a runaway command cannot blow up the launcher or the JSON response).
MAX_OUTPUT = 256 * 1024
#: Sanity caps on the incoming argv (a declaration cannot sensibly exceed these).
MAX_ARGV_TOKENS = 64
MAX_ARGV_CHARS = 8_000
#: How long a second run waits for the first one before failing honestly.
LOCK_WAIT_SECONDS = 5.0

#: Resolved once, invalidated whenever the plugin set changes (install / remove / enable / disable).
_faces: dict[str, dict] | None = None


class RunIn(BaseModel):
    command: str
    sub: str = ""
    argv: list[str] = Field(default_factory=list)


def _invalidate() -> bool:
    """Registry-change hook: the command catalog follows the plugin set (see __init__.py)."""
    global _faces
    _faces = None
    return True


on_registry_change(_invalidate)


def _discover() -> dict[str, dict]:
    """``{command: resolved cli face}`` — one discovery pass, shared by the catalog and the runner."""
    global _faces
    if _faces is None:
        from ihub.cli.generate import discover_cli_faces

        faces: dict[str, dict] = {}
        for face in discover_cli_faces():
            command = str(face["command"])
            # Duplicate command names already fail at startup
            # (ihub/server/adapters/__init__.py::_check_face_clashes); defensive path only.
            if command in faces:
                LOG.warning("[commands] 命令 %s 被重复声明，忽略后一份", command)
                continue
            faces[command] = face
        _faces = faces
    return _faces


def _resolve(value: Any) -> Any:
    """Adapter ``ready`` / ``status`` hooks may be values or callables."""
    try:
        return value() if callable(value) else value
    except Exception as exc:  # noqa: BLE001 — a broken status hook must not break the catalog
        LOG.warning("[commands] ready/status 求值失败：%s", exc)
        return None


def _public_params(params: list[dict] | None, owner: str = "") -> list[dict]:
    """The declaration fields the launcher needs, JSON-safe (plus the resolved ``required``)."""
    out: list[dict] = []
    for param in normalize_params(list(params or []), where="commands"):
        item: dict[str, Any] = {"name": param["name"], "type": param.get("type", "str")}
        for key in ("positional", "nargs", "choices", "short", "default"):
            if key in param:
                item[key] = param[key]
        if param.get("help"):
            item["help"] = tr_at(param["help"], owner=owner or None)
        # Same rule as params.py: optional unless declared otherwise; a positional without a
        # default still needs a value (argparse would give it [] / None).
        item["required"] = bool(param.get("required", "default" not in param))
        out.append(item)
    return out


def catalog() -> list[dict]:
    """The command catalog behind ``GET /api/commands`` (sorted by command name)."""
    commands: list[dict] = []
    for command, face in _discover().items():
        tool = str(face.get("tool") or "")
        commands.append({
            "command": command,
            "tool": tool,
            "icon": str(face.get("icon") or ""),
            "name": tr_at(str(face.get("tool_name") or ""), owner=tool or None),
            "help": tr_at(str(face.get("help") or ""), owner=tool or None),
            "ready": bool(_resolve(face.get("ready"))),
            "status": tr_at(str(_resolve(face.get("status")) or ""), owner=tool or None),
            # The plugin's own screen (same value /api/tools reports); used by "open the tool".
            "panel": f"/api/plugins/{tool}/panel" if face.get("panel") else "",
            # A declaration may refuse launcher execution (interactive / terminal-only commands).
            "interactive": bool(face.get("interactive")),
            "params": _public_params(face.get("params"), tool),
            "subcommands": [
                {
                    "name": str(sub["name"]),
                    "help": tr_at(str(sub.get("help") or ""), owner=tool or None),
                    "interactive": bool(sub.get("interactive")),
                    # Omitted subcommand: `memos 今天` means `memos new 今天` (declared by the plugin)
                    "implicit": bool(sub.get("implicit")),
                    "params": _public_params(sub.get("params"), tool),
                }
                for sub in face.get("subcommands") or []
            ],
        })
    commands.sort(key=lambda item: item["command"])
    return commands


def _leaf(face: dict, sub: str) -> dict:
    """The leaf to run (the face itself, or one of its declared subcommands)."""
    subs = face.get("subcommands") or []
    if not subs:
        return face
    if not sub:
        raise ToolError(
            tr("commands.err.sub_required", command=face["command"]),
            hint=tr("commands.err.sub_required_hint",
                    names=", ".join(str(s["name"]) for s in subs)),
        )
    for item in subs:
        if str(item["name"]) == sub:
            return item
    raise ToolError(
        tr("commands.err.sub_unknown", command=face["command"], sub=sub),
        hint=tr("commands.err.sub_unknown_hint",
                names=", ".join(str(s["name"]) for s in subs)),
    )


def _prog(face: dict, sub: str) -> str:
    return f"ihub {face['command']}" + (f" {sub}" if (face.get("subcommands") and sub) else "")


def _clip(text: str) -> tuple[str, bool]:
    if len(text) <= MAX_OUTPUT:
        return text, False
    return text[:MAX_OUTPUT], True


def _run(face: dict, leaf: dict, sub: str, argv: list[str]) -> dict:
    """Parse ``argv`` with the leaf's declaration and run its handler, capturing output."""
    from ihub.cli import generate

    prog = _prog(face, sub)
    parser = generate.build_leaf_parser(leaf, prog=prog)
    parser.set_defaults(_cli_spec={
        "handler": leaf["handler"],
        "params": leaf.get("params") or [],
        "where": face["where"] + (f".{sub}" if sub else ""),
    })

    out, err = io.StringIO(), io.StringIO()
    saved_stdin = sys.stdin
    started = time.monotonic()
    exit_code = 0
    error = ""
    hint = ""

    if not _RUN_LOCK.acquire(timeout=LOCK_WAIT_SECONDS):
        # Honest "still busy": the other run is real, and serializing is the whole point
        raise ToolError(tr("commands.err.busy"), hint=tr("commands.err.busy_hint"))
    try:
        sys.stdin = io.StringIO("")  # an interactive command gets EOF instead of hanging
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            args = None
            try:
                args = parser.parse_args(list(argv))
            except SystemExit as exc:
                # argparse already rendered "usage: …" + the reason into stderr
                exit_code = int(exc.code or 2) or 2
                error = tr("commands.err.bad_args", command=prog)
                hint = err.getvalue().strip() or prog
            if args is not None:
                try:
                    exit_code = generate.dispatch(args)
                except EOFError:
                    exit_code = 1
                    error = tr("commands.err.needs_input", command=prog)
                    hint = tr("commands.err.needs_input_hint", command=prog)
                except Exception as exc:  # noqa: BLE001 — reported, never swallowed
                    LOG.exception("[commands] %s 执行失败", prog)
                    exit_code = 1
                    error = tr("commands.err.failed", command=prog, reason=exc)
                    hint = tr("commands.err.failed_hint", command=prog)
    finally:
        sys.stdin = saved_stdin
        _RUN_LOCK.release()

    text, truncated = _clip(out.getvalue())
    stderr_text, stderr_truncated = _clip(err.getvalue())

    payload = None
    stripped = text.strip()
    if stripped.startswith(("{", "[")):
        try:
            payload = json.loads(stripped)
        except ValueError:
            payload = None
    if isinstance(payload, dict) and payload.get("ok") is False:
        error = str(payload.get("error") or "") or error
        hint = str(payload.get("hint") or "") or hint
    elif exit_code != 0 and not error:
        first = stderr_text.strip() or (stripped.splitlines()[0] if stripped else "")
        error = first or tr("commands.err.exit_nonzero", command=prog, code=exit_code)
        hint = tr("commands.err.exit_nonzero_hint", command=prog)

    return {
        "ok": exit_code == 0 and not error,
        "exit": exit_code,
        "command": face["command"],
        "sub": sub,
        "argv": list(argv),
        "text": text,
        "stderr": stderr_text,
        "data": payload,
        "error": error,
        "hint": hint,
        "truncated": truncated or stderr_truncated,
        "duration_ms": int((time.monotonic() - started) * 1000),
    }


def run_command(payload: RunIn) -> dict:
    """``POST /api/commands/run`` — validate, then run one declared command."""
    command = (payload.command or "").strip()
    if not command:
        raise ToolError(tr("commands.err.command_required"))
    face = _discover().get(command)
    if face is None:
        raise ToolError(
            tr("commands.err.command_unknown", command=command),
            hint=tr("commands.err.command_unknown_hint"),
        )
    sub = (payload.sub or "").strip()
    leaf = _leaf(face, sub)
    if face.get("interactive") or leaf.get("interactive"):
        prog = _prog(face, sub)
        raise ToolError(
            tr("commands.err.interactive", command=prog),
            hint=tr("commands.err.interactive_hint", command=prog),
        )

    raw_argv = payload.argv if isinstance(payload.argv, list) else []
    if len(raw_argv) > MAX_ARGV_TOKENS or sum(len(str(tok)) + 1 for tok in raw_argv) > MAX_ARGV_CHARS:
        raise ToolError(tr("commands.err.argv_too_long"))
    argv = [str(tok) for tok in raw_argv]

    if not _RUN_LOCK.acquire(timeout=LOCK_WAIT_SECONDS):
        raise ToolError(tr("commands.err.busy"), hint=tr("commands.err.busy_hint"))
    _RUN_LOCK.release()  # _run takes the lock itself; this is only a fast "busy" probe
    return _run(face, leaf, sub, argv)


def _route_list() -> dict:
    return {"ok": True, "commands": catalog()}


def _route_run(payload: RunIn) -> dict:
    # The API call itself succeeded even when the command did not: the outcome (ok / exit / output /
    # error) lives in `result`, so the frontend can render a failed command instead of losing its
    # captured output to a transport-level error. Invalid requests still raise ToolError (400).
    return {"ok": True, "result": run_command(payload)}


ROUTES = [
    {"method": "GET", "path": "/api/commands", "endpoint": _route_list},
    {"method": "POST", "path": "/api/commands/run", "endpoint": _route_run},
]

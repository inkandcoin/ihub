"""Vitals core adapter: local machine metrics, listening ports, and safe process control.

This is the core control-capable plugin:
* **Wall tiles** (``presentation.tiles``): 9 cells (``cpu``, ``memory``, ``disk``, ``network``,
  ``battery``, ``system``, ``processes``, ``ports``, ``docker``), one cached collection per batch.
* **Three faces**:
  - ``faces.routes``: snapshot, config, listening ports, and guarded process termination.
  - ``faces.cli``: ``ihub vitals [show] [section] | ports | kill <pid>``.
  - ``faces.mcp``: **read-only** ``vitals_snapshot`` and ``vitals_ports`` (process termination is
    intentionally excluded from MCP so an agent cannot kill local processes unsupervised).
"""

from __future__ import annotations

import json

from ihub.i18n import tr

from . import ToolError
from . import _vitals as W
from ._cell_fetch import clip, err, ok

METRICS = ("cpu", "memory", "disk", "network", "battery", "system", "processes", "ports", "docker")

REFRESH = {
    "cpu": 15, "memory": 15, "disk": 60, "network": 15,
    "battery": 120, "system": 60, "processes": 15, "ports": 15, "docker": 120,
}


def _field(payload: object, key: str):
    if isinstance(payload, dict):
        return payload.get(key)
    return getattr(payload, key, None)


# ---------------------------------------------------------------- formatting shared by cells and CLI


def _battery_state(raw: str, ac: bool) -> str:
    text = (raw or "").lower()
    if "discharg" in text:
        return tr("vitals.state.discharging")
    if "finish" in text:
        return tr("vitals.state.finishing")
    if "not charging" in text:
        return tr("vitals.state.idle")
    if "charged" in text:
        return tr("vitals.state.charged")
    if "charging" in text:
        return tr("vitals.state.charging")
    return tr("vitals.state.ac") if ac else tr("vitals.state.unknown")


def _load_text(sample: dict) -> str:
    load = sample.get("load") or []
    return f"{load[0]:.2f}" if load else "—"


def _render(metric: str, sample: dict, cfg: dict) -> dict:
    """``{summary, blocks, detail}`` for one card. Every number is already in the sample."""
    blocks: list[dict] = []
    detail: list[str] = []
    summary = "—"

    if metric == "cpu":
        cpu = sample.get("cpu") or {}
        detail = [tr("vitals.detail.cpu", user=cpu.get("user", 0), sys=cpu.get("sys", 0),
                     idle=cpu.get("idle", 0))]
        blocks = [
            {"label": tr("vitals.label.cpu"), "value": f"{cpu.get('percent', '—')}%"},
            {"label": tr("vitals.label.load"), "value": _load_text(sample)},
            {"label": tr("vitals.label.cores"), "value": str(sample.get("cores") or "—")},
            {"label": tr("vitals.label.user"), "value": f"{cpu.get('user', 0)}%"},
            {"label": tr("vitals.label.sys"), "value": f"{cpu.get('sys', 0)}%"},
            {"label": tr("vitals.label.idle"), "value": f"{cpu.get('idle', 0)}%"},
        ]
        summary = tr("vitals.cell.cpu", percent=cpu.get("percent", "—"), load=_load_text(sample))

    elif metric == "memory":
        mem = sample.get("mem") or {}
        total, used = mem.get("total"), mem.get("used")
        percent = round(used / total * 100) if total and used is not None else None
        swap = mem.get("swap") or {}
        blocks = [
            {"label": tr("vitals.label.used"), "value": W.human_bytes(used)},
            {"label": tr("vitals.label.free"), "value": W.human_bytes(mem.get("free"))},
            {"label": tr("vitals.label.compressed"), "value": W.human_bytes(mem.get("compressed"))},
            {"label": tr("vitals.label.wired"), "value": W.human_bytes(mem.get("wired"))},
            {"label": tr("vitals.label.swap"), "value": W.human_bytes(swap.get("used"))},
        ]
        if swap.get("total"):
            detail.append(tr("vitals.detail.swap", used=W.human_bytes(swap.get("used")),
                             total=W.human_bytes(swap.get("total"))))
        detail.append(tr("vitals.detail.wired", wired=W.human_bytes(mem.get("wired"))))
        summary = tr("vitals.cell.memory", used=W.human_bytes(used), total=W.human_bytes(total),
                     percent=percent if percent is not None else "—")

    elif metric == "disk":
        disk = sample.get("disk") or {}
        blocks = [
            {"label": tr("vitals.label.used"), "value": W.human_bytes(disk.get("used"))},
            {"label": tr("vitals.label.free"), "value": W.human_bytes(disk.get("free"))},
            {"label": tr("vitals.label.percent"), "value": f"{disk.get('percent', '—')}%"},
        ]
        detail = [tr("vitals.detail.disk", total=W.human_bytes(disk.get("total")))]
        summary = tr("vitals.cell.disk", path=disk.get("path") or cfg["disk_path"],
                     percent=disk.get("percent", "—"))

    elif metric == "network":
        net = sample.get("net") or {}
        blocks = [
            {"label": tr("vitals.label.down"), "value": W.rate_text(net.get("rx"))},
            {"label": tr("vitals.label.up"), "value": W.rate_text(net.get("tx"))},
            {"label": tr("vitals.label.received"), "value": W.human_bytes(net.get("rx_total"))},
            {"label": tr("vitals.label.sent"), "value": W.human_bytes(net.get("tx_total"))},
        ]
        detail = [tr("vitals.detail.net", iface=net.get("iface") or "—",
                     sent=W.human_bytes(net.get("tx_total")))]
        summary = tr("vitals.cell.net", down=W.rate_text(net.get("rx")), up=W.rate_text(net.get("tx")))

    elif metric == "battery":
        battery = sample.get("battery") or {}
        if not battery.get("present"):
            summary = tr("vitals.cell.battery_none")
            detail = [tr("vitals.detail.battery_none")]
        else:
            state = _battery_state(battery.get("state", ""), bool(battery.get("ac")))
            blocks = [
                {"label": tr("vitals.label.battery"), "value": f"{battery.get('percent', '—')}%"},
                {"label": tr("vitals.label.state"), "value": state},
                {"label": tr("vitals.label.cycles"), "value": str(battery.get("cycles") or "—")},
            ]
            if battery.get("remaining"):
                detail.append(tr("vitals.detail.remaining", time=battery["remaining"]))
            if battery.get("health"):
                detail.append(tr("vitals.detail.health", percent=battery["health"]))
            summary = tr("vitals.cell.battery", percent=battery.get("percent", "—"), state=state)

    elif metric == "system":
        swap = (sample.get("mem") or {}).get("swap") or {}
        blocks = [
            {"label": tr("vitals.label.uptime"), "value": W.duration_text(sample.get("uptime"))},
            {"label": tr("vitals.label.processes"), "value": str(sample.get("processes") or "—")},
            {"label": tr("vitals.label.swap"), "value": W.human_bytes(swap.get("used"))},
        ]
        load = sample.get("load") or []
        if len(load) == 3:
            detail.append(tr("vitals.detail.load", one=f"{load[0]:.2f}", five=f"{load[1]:.2f}",
                             fifteen=f"{load[2]:.2f}"))
        summary = tr("vitals.cell.system", uptime=W.duration_text(sample.get("uptime")))

    elif metric == "processes":
        rows = sample.get("top") or []
        for row in rows[:6]:
            blocks.append({"label": clip(row["name"], 18), "value": f"{row['cpu']:.0f}%"})
        for row in rows:
            detail.append(tr("vitals.detail.process", name=clip(row["name"], 24),
                             cpu=f"{row['cpu']:.1f}", mem=f"{row['mem']:.1f}"))
        summary = tr("vitals.cell.processes", name=clip(rows[0]["name"], 18), cpu=f"{rows[0]['cpu']:.0f}") \
            if rows else tr("vitals.cell.processes_none")

    elif metric == "ports":
        ports = sample.get("ports") or []
        for row in ports[:6]:
            blocks.append({"label": f":{row['port']}", "value": clip(row["process"], 14)})
        for row in ports[:5]:
            detail.append(tr("vitals.detail.port", port=row["port"],
                             process=clip(row["process"], 20), pid=row["pid"]))
        summary = tr("vitals.cell.ports", count=len(ports)) if ports else tr("vitals.cell.ports_none")

    elif metric == "docker":
        docker = sample.get("docker")
        if docker is None:
            summary = tr("vitals.cell.docker_missing")
            detail = [tr("vitals.detail.docker_missing")]
        else:
            blocks = [
                {"label": tr("vitals.label.running"), "value": str(docker["running"])},
                {"label": tr("vitals.label.stopped"), "value": str(docker["stopped"])},
                {"label": tr("vitals.label.images"), "value": str(docker["images"])},
            ]
            if docker.get("paused"):
                detail.append(tr("vitals.detail.paused", count=docker["paused"]))
            summary = tr("vitals.cell.docker", running=docker["running"], stopped=docker["stopped"])

    return {"summary": summary,
            "blocks": [b for b in blocks if b["value"] not in ("", None)],
            "detail": [{"text": line} for line in detail if line]}


def _explain(exc: W.VitalsError) -> tuple[str, str]:
    if exc.code == "missing":
        return tr("vitals.err.missing", command=exc.detail), tr("vitals.err.missing_hint")
    if exc.code == "timeout":
        return tr("vitals.err.timeout", command=exc.detail), tr("vitals.err.timeout_hint")
    if exc.code == "disk":
        return tr("vitals.err.disk", path=exc.detail), tr("vitals.err.disk_hint")
    if exc.code in ("protected", "self_pid"):
        return tr("vitals.err.protected", pid=exc.detail), tr("vitals.err.protected_hint")
    if exc.code == "self_port":
        return tr("vitals.err.self_port", port=exc.detail), tr("vitals.err.self_port_hint")
    if exc.code == "no_process":
        return tr("vitals.err.no_process", pid=exc.detail), tr("vitals.err.no_process_hint")
    if exc.code == "perm":
        return tr("vitals.err.perm", pid=exc.detail), tr("vitals.err.perm_hint")
    return tr("vitals.err.exec", command=exc.detail), tr("vitals.err.exec_hint")


# ---------------------------------------------------------------- declarations


def _status() -> str:
    if not W.supported():
        return tr("vitals.status.unsupported")
    return tr("vitals.status.ready", count=len(METRICS))


def _title(metric: str) -> str:
    return tr(f"vitals.metric.{metric}")


def _tiles() -> list[dict]:
    if not W.supported():
        return []
    widgets = []
    for index, metric in enumerate(METRICS):
        refresh = REFRESH[metric]
        widgets.append({
            "id": f"vitals.{metric}",
            "zone": "status",
            "order": 90 + index,
            "title": _title(metric),
            "source": f"vitals:{metric}",
            "stale_after": refresh * 4,
            "refresh": refresh,
            "href": "/?tool=vitals",
            "group": "vitals",
            "critical": False,
            "enabled": True,
            "params": {"metric": metric},
            "fetch": _fetch_tiles,
            "span": "md",
            "page": 1,
        })
    return widgets


def _fetch_tiles(specs: list[dict]) -> dict:
    out: dict[str, dict] = {}
    if not W.supported():
        for spec in specs:
            out[spec["id"]] = err(tr("vitals.err.unsupported"), tr("vitals.err.unsupported_hint"))
        return out
    try:
        sample = W.sample()
    except W.VitalsError as exc:
        message, hint = _explain(exc)
        for spec in specs:
            out[spec["id"]] = err(message, hint)
        return out
    cfg = W.load_config()
    for spec in specs:
        metric = str((spec.get("params") or {}).get("metric") or "")
        if metric not in METRICS:
            out[spec["id"]] = err(tr("vitals.err.unknown_metric", metric=metric),
                                  tr("vitals.err.unknown_metric_hint"))
            continue
        try:
            rendered = _render(metric, sample, cfg)
        except Exception:  # noqa: BLE001
            out[spec["id"]] = err(tr("vitals.err.exec", command=metric), tr("vitals.err.exec_hint"))
            continue
        out[spec["id"]] = ok(clip(rendered["summary"], 80),
                            detail=rendered["detail"], blocks=rendered["blocks"] or None,
                            updated_at=None)
    return out


# ---------------------------------------------------------------- routes & handlers


def _snapshot() -> dict:
    if not W.supported():
        raise ToolError(tr("vitals.err.unsupported"), hint=tr("vitals.err.unsupported_hint"))
    try:
        sample = W.sample()
    except W.VitalsError as exc:
        message, hint = _explain(exc)
        raise ToolError(message, hint=hint)
    cfg = W.load_config()
    rendered = {m: _render(m, sample, cfg) for m in METRICS}
    return {"ok": True, "supported": True, "config": cfg, "path": str(W.config_path()),
            "sample": sample, "cards": rendered}


def _ports_list() -> dict:
    if not W.supported():
        raise ToolError(tr("vitals.err.unsupported"), hint=tr("vitals.err.unsupported_hint"))
    ports = W.list_ports()
    return {"ok": True, "ports": ports, "count": len(ports)}


def _process_kill(payload: dict | None = None) -> dict:
    if not W.supported():
        raise ToolError(tr("vitals.err.unsupported"), hint=tr("vitals.err.unsupported_hint"))
    raw_pid = _field(payload, "pid")
    force = bool(_field(payload, "force"))
    try:
        pid = int(raw_pid)
    except (TypeError, ValueError):
        raise ToolError(tr("vitals.err.protected", pid=str(raw_pid)),
                        hint=tr("vitals.err.protected_hint"))
    try:
        result = W.kill_process(pid, force=force)
    except W.VitalsError as exc:
        message, hint = _explain(exc)
        raise ToolError(message, hint=hint)
    return {"ok": True, **result}


def _config_get() -> dict:
    return {"ok": True, "config": W.load_config(), "path": str(W.config_path()),
            "supported": W.supported()}


def _config_save(payload: dict | None = None) -> dict:
    raw = {key: _field(payload, key) for key in ("interval", "disk_path", "iface", "docker", "processes")}
    raw = {key: value for key, value in raw.items() if value is not None}
    saved = W.save_config({**W.load_config(), **raw})
    W.invalidate()
    return {"ok": True, "config": saved, "path": str(W.config_path())}


# ---------------------------------------------------------------- CLI


def _cli_show(section: str = "", json_out: bool = False) -> int:
    section = str(section or "").strip().lower()
    if section and section not in METRICS:
        raise ToolError(tr("vitals.err.unknown_metric", metric=section),
                        hint=tr("vitals.err.unknown_metric_hint"))
    if not W.supported():
        raise ToolError(tr("vitals.err.unsupported"), hint=tr("vitals.err.unsupported_hint"))
    try:
        sample = W.sample()
    except W.VitalsError as exc:
        message, hint = _explain(exc)
        raise ToolError(message, hint=hint)
    cfg = W.load_config()
    wanted = (section,) if section else METRICS
    cards = {metric: _render(metric, sample, cfg) for metric in wanted}
    if json_out:
        print(json.dumps({"ok": True, "cards": cards, "sample": sample}, ensure_ascii=False,
                         indent=2, default=str))
        return 0
    for metric in wanted:
        card = cards[metric]
        print(tr("vitals.cli.line", title=_title(metric), summary=card["summary"]))
        for block in card["blocks"]:
            print(tr("vitals.cli.block", label=block["label"], value=block["value"]))
        for note in card["detail"]:
            print(tr("vitals.cli.detail", text=note["text"]))
    return 0


def _cli_ports(json_out: bool = False) -> int:
    data = _ports_list()
    if json_out:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    for row in data["ports"]:
        mark = " [protected]" if row["protected"] else ""
        print(f"  :{row['port']:<6} {row['process']:<20} pid={row['pid']} ({row['address']}){mark}")
    if not data["ports"]:
        print(tr("vitals.cell.ports_none"))
    return 0


def _cli_kill(pid: int = 0, force: bool = False, json_out: bool = False) -> int:
    data = _process_kill({"pid": pid, "force": force})
    if json_out:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    print(tr("vitals.cli.killed", pid=data["pid"], signal=data["signal"]))
    return 0


# ---------------------------------------------------------------- meta


TOOL_META = {
    "id": "vitals",
    "name": "@tools.vitals.name",
    "icon": "activity",
    "description": "@tools.vitals.description",
    "keywords": "vitals system monitor cpu memory disk battery network ports process kill 系统 体检 端口 进程",
    "presentation": {"tiles": _tiles},
    "ready": lambda: W.supported(),
    "status": _status,
    "faces": {
        "routes": [
            {"method": "GET", "path": "/api/vitals", "endpoint": _snapshot, "params": []},
            {"method": "GET", "path": "/api/vitals/ports", "endpoint": _ports_list, "params": []},
            {
                "method": "POST",
                "path": "/api/vitals/process/kill",
                "endpoint": _process_kill,
                "params": [
                    {
                        "name": "payload",
                        "in": "body",
                        "fields": [
                            {"name": "pid", "type": "int", "help": "@tools.vitals.param.pid"},
                            {"name": "force", "type": "bool", "required": False, "default": False,
                             "help": "@tools.vitals.param.force"},
                        ],
                    }
                ],
            },
            {"method": "GET", "path": "/api/vitals/config", "endpoint": _config_get, "params": []},
            {
                "method": "POST",
                "path": "/api/vitals/config",
                "endpoint": _config_save,
                "params": [
                    {
                        "name": "payload",
                        "in": "body",
                        "fields": [
                            {"name": "interval", "type": "int", "required": False, "default": 3,
                             "help": "@tools.vitals.param.interval"},
                            {"name": "disk_path", "type": "str", "required": False, "default": "/",
                             "help": "@tools.vitals.param.disk_path"},
                            {"name": "iface", "type": "str", "required": False, "default": "",
                             "help": "@tools.vitals.param.iface"},
                            {"name": "docker", "type": "bool", "required": False, "default": True,
                             "help": "@tools.vitals.param.docker"},
                            {"name": "processes", "type": "int", "required": False, "default": 5,
                             "help": "@tools.vitals.param.processes"},
                        ],
                    }
                ],
            },
        ],
        # MCP exposes read-only inspection only; terminating local processes is restricted to
        # the panel and CLI.
        "mcp": [
            {
                "name": "vitals_snapshot",
                "description": "@tools.vitals.mcp.snapshot.description",
                "params": [],
                "handler": _snapshot,
            },
            {
                "name": "vitals_ports",
                "description": "@tools.vitals.mcp.ports.description",
                "params": [],
                "handler": _ports_list,
            },
        ],
        "cli": {
            "command": "vitals",
            "help": "@tools.vitals.cli.help",
            "subcommands": [
                {
                    "name": "show",
                    "implicit": True,
                    "help": "@tools.vitals.cli.show",
                    "handler": _cli_show,
                    "params": [
                        {"name": "section", "type": "str", "required": False, "default": "",
                         "positional": True, "nargs": "?", "help": "@tools.vitals.param.section"},
                    ],
                },
                {
                    "name": "ports",
                    "help": "@tools.vitals.cli.ports",
                    "handler": _cli_ports,
                    "params": [],
                },
                {
                    "name": "kill",
                    "help": "@tools.vitals.cli.kill",
                    "handler": _cli_kill,
                    "params": [
                        {"name": "pid", "type": "int", "positional": True, "help": "@tools.vitals.param.pid"},
                        {"name": "force", "type": "bool", "default": False, "short": "f",
                         "help": "@tools.vitals.param.force"},
                    ],
                },
            ],
        },
    },
}

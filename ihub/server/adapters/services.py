"""Services: user-declared cards for "things I run" — a link, a probe, or a JSON metric, one cell each.

This is the homepage-replacement plugin: an entry says **where** a service lives and **what to read**
there, and the wall shows a card with a status dot, the numbers, and a deep link.

Placement follows the repository rules (AGENTS.md):
  * only add this file + ``_cards.py``, never touch ``ihub/server/main.py`` — ``TOOL_META['faces']``
    registers automatically;
  * a card is **config, not code**: ``~/.ihub/services.yaml``. The panel, the CLI and hand edits write
    the same file (tmp + ``os.replace``), so they never fight.

```yaml
version: 1
groups:
  - name: 基础设施
    services:
      - id: proxmox
        title: Proxmox
        href: https://192.168.1.140:8006
        description: Proxmox 管理
        probe: https://192.168.1.140:8006
      - id: traefik
        title: Traefik
        href: https://traefik.example.com
        probe: https://traefik.example.com
        widget:
          url: https://traefik.example.com/api/overview
          fields: {HTTP 路由: http.routers, TCP 路由: tcp.routers}
          status:
            - {field: HTTP 路由, when: gt, value: 200, status: warn}
```

`${NAME}` in a url/header/auth value is expanded at request time from the process env or the config
root's ``.env`` — the file never has to hold the secret itself and a response never carries one.
"""

from __future__ import annotations

import functools
import logging
from typing import Any

from fastapi.responses import JSONResponse

from ihub.i18n import tr

from . import ToolError
from . import _cards as cards

LOG = logging.getLogger("ihub.services")

_KIND = cards.SERVICES


def _guard(fn):
    """A 500 still answers with the standard error body (contract §2.2), never a traceback (R7)."""

    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except ToolError:
            raise
        except Exception:
            LOG.exception("[services] %s 出了未预期的异常", fn.__name__)
            return JSONResponse(
                status_code=500,
                content={"ok": False, "error": tr("entries.err.internal"),
                         "hint": tr("entries.err.internal_hint")},
            )

    return wrapper


def _as_dict(payload: Any) -> dict[str, Any]:
    """The body arrives as a pydantic model on the HTTP face and as a plain dict from the CLI/MCP
    faces; normalise both, and treat an empty id as "derive it from the title" (what the panel sends
    when that field is left blank) so the file never gets `id: ""`."""
    if isinstance(payload, dict):
        body = dict(payload)
    elif hasattr(payload, "model_dump"):
        body = payload.model_dump()
    else:
        body = {}
    if body.get("id") in ("", None):
        body.pop("id", None)
    return body


# -------------------------------------------------------------------- routes


@_guard
def _route_index():
    """Declared services, grouped, plus the file path and any hand-edit warnings."""
    config = cards.load(_KIND)
    return {
        "ok": True,
        "groups": config["groups"],
        "total": len(cards.flat_entries(config)),
        "warnings": config["warnings"],
        "config_path": config["path"],
    }


@_guard
def _route_save(payload: dict | None = None):
    """The body is the entry itself (`{title, href, group, widget, …}`), **not** a declared schema:
    a declared field list silently drops every key it does not name — the panel's `widget` block and
    `enabled` were being thrown away on every save."""
    """Add a service, or **overwrite the one with the same id** (this upsert is also how you edit it).

    Its wall cell keeps its place across an edit (the cell id is ``svc.<id>``, so the id is the
    identity — change the id and you get a new cell).
    """
    return cards.save(_KIND, _as_dict(payload))


@_guard
def _route_remove(card_id: str):
    """Remove a service; its cell disappears on the next cell fetch."""
    return cards.remove(_KIND, card_id)


@_guard
def _route_probe(card_id: str):
    """Read one declared service's current state without waiting for the wall's TTL (troubleshooting)."""
    config = cards.load(_KIND)
    for card in cards.flat_entries(config):
        if card["id"] == card_id:
            spec = {"id": f"{_KIND.prefix}.{card_id}", "params": {"card_id": card_id},
                    "group": _KIND.key}
            result = cards.fetch_cards([spec]).get(spec["id"], {})
            return {"ok": True, "id": card_id, "card": card, "result": result}
    raise ToolError(tr("entries.err.no_such", id=card_id),
                    hint=tr("entries.err.no_such_hint", kind="services"))


# ----------------------------------------------------------------------- CLI


def _cli_list(json_out: bool = False) -> int:
    config = cards.load(_KIND)
    if json_out:
        import json

        print(json.dumps({"ok": True, "groups": config["groups"],
                          "config_path": config["path"], "warnings": config["warnings"]},
                         ensure_ascii=False, indent=2))
        return 0
    count = len(cards.flat_entries(config))
    print(tr("entries.cli.header", count=count, path=config["path"]))
    for group in config["groups"]:
        print(f"\n[{group['name'] or tr('entries.cli.no_group')}]")
        for card in group["entries"]:
            marks = []
            if card["probe"]:
                marks.append("probe")
            if card["widget"]:
                marks.append("widget")
            if not card["enabled"]:
                marks.append("off")
            print(f"  {card['title']:<20} {card['href'] or '—'}  {', '.join(marks)}")
    for warning in config["warnings"]:
        print(f"! {warning}")
    return 0


def _cli_add(title: str = None, href: str = None, id: str = None, group: str = None,
             probe: str = None, description: str = None, json_out: bool = False) -> int:
    payload = {
        "id": id or (title or "").strip().lower().replace(" ", "-"),
        "title": title, "href": href, "group": group, "probe": probe,
        "description": description,
    }
    result = cards.save(_KIND, {k: v for k, v in payload.items() if v})
    if json_out:
        import json

        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(tr("entries.cli.saved", id=result["id"], path=result["path"]))
    return 0


def _cli_remove(card_id: str = None, json_out: bool = False) -> int:
    result = cards.remove(_KIND, card_id or "")
    if json_out:
        import json

        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(tr("entries.cli.removed" if result["removed"] else "entries.cli.not_found",
                 id=result["id"]))
    return 0


# ---------------------------------------------------------------------- meta


TOOL_META = {
    "id": "services",
    "name": "@tools.services.name",
    "icon": "server",
    "description": "@tools.services.description",
    "keywords": "services 服务 监控 probe 状态 http json widget 组件",
    # Dynamic producer: one cell per declared service (follows services.yaml, no restart)
    "presentation": {"tiles": lambda: cards.tiles(_KIND)},
    "ready": lambda: True,
    "status": lambda: cards.status_text(_KIND),
    "faces": {
        "routes": [
            {"method": "GET", "path": "/api/services", "endpoint": _route_index, "params": []},
            {
                "method": "POST",
                "path": "/api/services",
                "endpoint": _route_save,
            },
            {"method": "DELETE", "path": "/api/services/{card_id}", "endpoint": _route_remove,
             "params": []},
            {"method": "GET", "path": "/api/services/{card_id}/probe", "endpoint": _route_probe,
             "params": []},
        ],
        "cli": {
            "command": "services",
            "help": "@tools.services.cli.help",
            "subcommands": [
                {"name": "list", "help": "@tools.services.cli.list", "params": [],
                 "handler": _cli_list},
                {"name": "add", "help": "@tools.services.cli.add",
                 "params": [
                     {"name": "title", "type": "str", "positional": True, "help": "@tools.services.cli.param.title"},
                     {"name": "href", "type": "str", "default": "", "short": "u",
                      "help": "@tools.services.cli.param.href"},
                     {"name": "id", "type": "str", "default": "", "short": "i",
                      "help": "@tools.services.cli.param.guess_id"},
                     {"name": "group", "type": "str", "default": "", "short": "g",
                      "help": "@tools.services.cli.param.group"},
                     {"name": "probe", "type": "str", "default": "", "short": "p",
                      "help": "@tools.services.cli.param.probe"},
                     {"name": "description", "type": "str", "default": "", "short": "d",
                      "help": "@tools.services.cli.param.description"},
                 ],
                 "handler": _cli_add},
                {"name": "remove", "help": "@tools.services.cli.remove",
                 "params": [{"name": "card_id", "type": "str", "positional": True, "help": "@tools.services.cli.param.id"}],
                 "handler": _cli_remove},
            ],
        },
    },
}

"""Links: bookmarks on the wall — a name, an address, an optional icon, one cell each.

The homepage `bookmarks.yaml` equivalent, and deliberately the **same engine** as `services`
(``_cards.py``): the only difference is intent, not mechanism. A link never has a widget; it may still
declare a ``probe`` if you want to know whether it is up, which is why both plugins can produce a
status dot.

`~/.ihub/links.yaml`:

```yaml
version: 1
groups:
  - name: 开发文档
    links:
      - {id: github, title: GitHub, href: https://github.com/, abbr: GH}
      - {id: dockerhub, title: Docker Hub, href: https://hub.docker.com/}
```
"""

from __future__ import annotations

import functools
import logging
from typing import Any

from fastapi import Response
from fastapi.responses import JSONResponse

from ihub.i18n import tr

from . import ToolError
from . import _cards as cards

LOG = logging.getLogger("ihub.links")

_KIND = cards.LINKS


def _guard(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except ToolError:
            raise
        except Exception:
            LOG.exception("[links] %s 出了未预期的异常", fn.__name__)
            return JSONResponse(
                status_code=500,
                content={"ok": False, "error": tr("entries.err.internal"),
                         "hint": tr("entries.err.internal_hint")},
            )

    return wrapper


def _as_dict(payload: Any) -> dict[str, Any]:
    """The body arrives as a pydantic model on the HTTP face and as a plain dict from the CLI/MCP
    faces; normalise both, and treat an empty id as "derive it from the title"."""
    if isinstance(payload, dict):
        body = dict(payload)
    elif hasattr(payload, "model_dump"):
        body = payload.model_dump()
    else:
        body = {}
    if body.get("id") in ("", None):
        body.pop("id", None)
    return body


@_guard
def _route_index():
    """Declared links, grouped, plus the file path and any hand-edit warnings."""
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
    """Add a bookmark, or overwrite the one with the same id."""
    return cards.save(_KIND, _as_dict(payload))


@_guard
def _route_remove(card_id: str):
    return cards.remove(_KIND, card_id)


@_guard
def _route_favicon(card_id: str):
    """Serve cached website favicon for a single bookmark (404 when unavailable)."""
    found = cards.favicon_for_card(card_id)
    if found is None:
        return Response(status_code=404)
    raw, mime = found
    return Response(content=raw, media_type=mime, headers={"Cache-Control": "public, max-age=86400"})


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
            print(f"  {card['title']:<20} {card['href'] or '—'}")
    for warning in config["warnings"]:
        print(f"! {warning}")
    return 0


def _cli_add(title: str = None, href: str = None, id: str = None, group: str = None,
             description: str = None, json_out: bool = False) -> int:
    payload = {
        "id": id or (title or "").strip().lower().replace(" ", "-"),
        "title": title, "href": href, "group": group, "description": description,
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


TOOL_META = {
    "id": "links",
    "name": "@tools.links.name",
    "icon": "bookmark",
    "description": "@tools.links.description",
    "keywords": "links bookmarks 书签 链接 收藏 导航",
    "presentation": {"tiles": lambda: cards.tiles(_KIND)},
    "ready": lambda: True,
    "status": lambda: cards.status_text(_KIND),
    "faces": {
        "routes": [
            {"method": "GET", "path": "/api/links", "endpoint": _route_index, "params": []},
            {
                "method": "POST",
                "path": "/api/links",
                "endpoint": _route_save,
            },
            {"method": "DELETE", "path": "/api/links/{card_id}", "endpoint": _route_remove,
             "params": []},
            {"method": "GET", "path": "/api/links/favicon/{card_id}", "endpoint": _route_favicon,
             "params": []},
        ],
        "cli": {
            "command": "links",
            "help": "@tools.links.cli.help",
            "subcommands": [
                {"name": "list", "help": "@tools.links.cli.list", "params": [], "handler": _cli_list},
                {"name": "add", "help": "@tools.links.cli.add",
                 "params": [
                     {"name": "title", "type": "str", "positional": True, "help": "@tools.links.cli.param.title"},
                     {"name": "href", "type": "str", "default": "", "short": "u",
                      "help": "@tools.links.cli.param.href"},
                     {"name": "id", "type": "str", "default": "", "short": "i", "help": "@tools.links.cli.param.id"},
                     {"name": "group", "type": "str", "default": "", "short": "g",
                      "help": "@tools.links.cli.param.group"},
                     {"name": "description", "type": "str", "default": "", "short": "d",
                      "help": "@tools.links.cli.param.description"},
                 ],
                 "handler": _cli_add},
                {"name": "remove", "help": "@tools.links.cli.remove",
                 "params": [{"name": "card_id", "type": "str", "positional": True,
                             "help": "@tools.links.cli.param.id"}],
                 "handler": _cli_remove},
            ],
        },
    },
}

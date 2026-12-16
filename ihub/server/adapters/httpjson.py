"""JSON cards (built-in): any JSON endpoint → one wall card, declared with no code.

Absorbed from the ``httpjson`` marketplace plugin, so a JSON source is a first-class capability of
the software instead of an install:

* ``faces.routes`` — ``/api/httpjson/config`` (read/save), ``/api/httpjson/env`` (variable names,
  never values) and ``/api/httpjson/preview`` (the panel's live preview: fetch + render, unsaved)
* ``faces.cli``    — ``ihub httpjson list | env | add | test | preview | remove``
* ``presentation.tiles`` — **one cell per card**, produced from ``httpjson.json`` on every discovery

A card is a URL, a JSON path and three templates (``value`` / ``blocks`` / ``detail``); the syntax
and the field browser live in ``_httpjson.py``, the file it edits in ``docs/config.md``. The card's own
title is user data, so it is never translated — every message around it is.
"""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor

from fastapi import Request

from ihub.i18n import tr

from . import ToolError
from . import _httpjson as W
from ._cell_fetch import clip, err, ok


def _field(payload: object, key: str):
    """One field of a route body: FastAPI hands over a model, a direct MCP/CLI call a dict."""
    if isinstance(payload, dict):
        return payload.get(key)
    return getattr(payload, key, None)


def _explain(exc: W.CardError) -> tuple[str, str]:
    """A CardError code → the two lines a cell (or the panel) shows. Codes are stable, text is not."""
    if exc.code == "path":
        return tr("httpjson.err.path", path=exc.detail), tr("httpjson.err.path_hint")
    if exc.code == "template":
        return tr("httpjson.err.template", template=clip(exc.detail, 40)), tr("httpjson.err.template_hint")
    if exc.code == "json":
        return tr("httpjson.err.json", url=exc.detail), tr("httpjson.err.json_hint")
    if exc.code == "large":
        return tr("httpjson.err.large", size=exc.detail), tr("httpjson.err.large_hint")
    if exc.code == "empty":
        return tr("httpjson.err.empty"), tr("httpjson.err.empty_hint")
    if exc.code == "env_name":
        return tr("httpjson.err.env_name", name=clip(exc.detail, 40)), tr("httpjson.err.env_name_hint")
    if exc.code == "env_value":
        return tr("httpjson.err.env_value"), tr("httpjson.err.env_value_hint")
    if exc.code == "dup":
        return tr("httpjson.err.dup", id=exc.detail), tr("httpjson.err.dup_hint")
    if exc.code == "card_gone":
        return tr("httpjson.err.card_gone", id=clip(exc.detail, 60)), tr("httpjson.err.card_gone_hint")
    if exc.code == "url":
        return tr("httpjson.err.url", url=clip(exc.detail, 60)), tr("httpjson.err.url_hint")
    return tr("httpjson.err.fetch", url=clip(exc.detail, 60)), tr("httpjson.err.fetch_hint")


def _fail(exc: W.CardError) -> ToolError:
    """A CardError as the ToolError the three faces render (message + hint)."""
    message, hint = _explain(exc)
    return ToolError(message, hint=hint)


# ---------------------------------------------------------------- declarations


def _status() -> str:
    cards = W.load()["cards"]
    if not cards:
        return tr("httpjson.status.none")
    return tr("httpjson.status.ready", count=len(cards))


def _tiles() -> list[dict]:
    """One cell per card: the producer the host calls on every discovery pass."""
    tiles = []
    for card in W.load()["cards"]:
        tiles.append({
            "id": f"httpjson.{card['id']}",
            "zone": card["zone"],
            "order": 80 + card["order"],
            "title": card["title"],          # the card's own name: user data, never translated
            "source": f"httpjson:{card['id']}",
            "stale_after": card["stale_after"],
            "refresh": card["refresh"],
            "href": "/?tool=httpjson",
            "group": "httpjson",
            "critical": False,
            "enabled": True,
            "params": {"card": card["id"]},
            "fetch": _fetch_tiles,
            "span": card["span"],
            "page": 1,
        })
    return tiles


# ---------------------------------------------------------------- cells


#: One bounded pool for the JSON cards' HTTP fetch (same idea as `_cards._CARD_POOL`): a wall with
#: a dozen endpoints waits for the slowest one, not their sum.
_HTTPJSON_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="ihub-httpjson")


def _fetch_tiles(specs: list[dict]) -> dict:
    """`{cell_id: outcome}` for the whole batch; one broken card is that card's problem."""
    by_id = {card["id"]: card for card in W.load()["cards"]}
    out: dict[str, dict] = {}
    jobs: list[tuple[dict, dict, object]] = []
    for spec in specs:
        card_id = str((spec.get("params") or {}).get("card") or "")
        card = by_id.get(card_id)
        if card is None:
            out[spec["id"]] = err(tr("httpjson.err.card_gone", id=card_id), tr("httpjson.err.card_gone_hint"))
            continue
        jobs.append((spec, card, _HTTPJSON_POOL.submit(W.render_card, card)))
    for spec, card, future in jobs:
        try:
            rendered = future.result()
        except W.CardError as exc:
            out[spec["id"]] = err(*_explain(exc))
            continue
        except Exception:  # noqa: BLE001 — an unexpected failure is this cell's status, not an exception
            out[spec["id"]] = err(tr("httpjson.err.fetch", url=clip(card["url"], 60)), tr("httpjson.err.fetch_hint"))
            continue
        # The host requires a non-empty summary even on a compact card (it is the tooltip/search
        # text), so a block-only card falls back to its own metrics instead of showing nothing.
        summary = rendered["summary"] or " · ".join(
            f"{b['label']} {b['value']}".strip() for b in rendered["blocks"]
        ) or card["title"]
        outcome = {"detail": rendered["detail"], "updated_at": None}
        if rendered["blocks"]:
            # `blocks` present = the host's compact metric card (the summary is not drawn there)
            outcome["blocks"] = rendered["blocks"]
        out[spec["id"]] = ok(clip(summary, 80), **outcome)
    return out


# ---------------------------------------------------------------- routes


def _route_config_get() -> dict:
    return {"ok": True, "config": W.load(), "path": str(W.config_path())}


def _route_config_save(payload: dict | None = None) -> dict:
    """Accept `{cards: [...]}`; every card is validated here so a bad one never reaches the wall."""
    raw = _field(payload, "cards")
    if not isinstance(raw, list):
        raise ToolError(tr("httpjson.err.config"), hint=tr("httpjson.err.config_hint"))
    try:
        cards, _ = W.clean_cards(raw, strict=True)
    except W.CardError as exc:
        raise _fail(exc)
    saved = W.save({"cards": cards})
    return {"ok": True, "config": saved, "path": str(W.config_path())}


async def _route_preview(request: Request):
    """Fetch and render one unsaved card — the panel's preview and field browser.

    Declared without ``params`` on purpose: the body is a whole card (nested objects), which the
    shared parameter schema cannot express, and nothing outside the panel needs this route.
    """
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 — an unparseable body is a bad request, not a crash
        raise ToolError(tr("httpjson.err.config"), hint=tr("httpjson.err.config_hint"))
    raw = body.get("card") if isinstance(body, dict) else None
    if not isinstance(raw, dict):
        raise ToolError(tr("httpjson.err.config"), hint=tr("httpjson.err.config_hint"))
    try:
        card = W.make_card(raw)
    except W.CardError as exc:
        raise _fail(exc)
    try:
        return {"ok": True, **W.preview(card)}
    except W.CardError as exc:
        raise _fail(exc)
    except Exception:  # noqa: BLE001
        raise ToolError(tr("httpjson.err.fetch", url=clip(str(raw.get("url") or ""), 60)),
                        hint=tr("httpjson.err.fetch_hint"))


def _route_env_get() -> dict:
    """The variable names, never the values: the panel only needs to know what exists."""
    return {"ok": True, "path": str(W.env_path()), "vars": W.env_names()}


def _route_env_set(payload: dict | None = None) -> dict:
    name = _field(payload, "name")
    value = _field(payload, "value")
    try:
        created = W.env_set(name, value)
    except W.CardError as exc:
        raise _fail(exc)
    return {"ok": True, "name": str(name or "").strip(), "created": created,
            "vars": W.env_names(), "path": str(W.env_path())}


def _route_env_unset(name: str) -> dict:
    try:
        removed = W.env_unset(name)
    except W.CardError as exc:
        raise _fail(exc)
    if not removed:
        raise ToolError(tr("httpjson.err.env_missing", name=str(name or "").strip()),
                        hint=tr("httpjson.err.env_missing_hint"))
    return {"ok": True, "removed": str(name or "").strip(), "vars": W.env_names(),
            "path": str(W.env_path())}


# ---------------------------------------------------------------- CLI


def _cli_env(json_out: bool = False) -> int:
    """List the variable **names** (never values): what a card's `${NAME}` can resolve to."""
    names = W.env_names()
    if json_out:
        print(json.dumps({"ok": True, "path": str(W.env_path()), "vars": names},
                         ensure_ascii=False, indent=2))
        return 0
    if not names:
        print(tr("httpjson.cli.env_none", path=str(W.env_path())))
        return 0
    print(tr("httpjson.cli.env_head", path=str(W.env_path()), count=len(names)))
    for name in names:
        print(tr("httpjson.cli.env_line", name=name))
    return 0


def _cli_list(json_out: bool = False) -> int:
    cards = W.load()["cards"]
    if json_out:
        print(json.dumps({"ok": True, "cards": cards, "path": str(W.config_path())},
                         ensure_ascii=False, indent=2))
        return 0
    if not cards:
        print(tr("httpjson.status.none"))
        return 0
    for card in cards:
        print(tr("httpjson.cli.list_line", id=card["id"].ljust(16), title=card["title"].ljust(10),
                url=clip(card["url"], 60)))
    return 0


def _cli_add(title: str = "", url: str = "", path: str = "", value: str = "",
             json_out: bool = False) -> int:
    title, url = str(title or "").strip(), str(url or "").strip()
    if not title or not url:
        raise ToolError(tr("httpjson.cli.add_usage"))
    raw = {"title": title, "url": url}
    if path:
        raw["path"] = path
    if value:
        raw["value"] = value
    try:
        card = W.make_card(raw)
    except W.CardError as exc:
        raise _fail(exc)
    cfg = W.load()
    cards = [x for x in cfg["cards"] if x["id"] != card["id"]] + [card]
    W.save({"cards": cards})
    if json_out:
        print(json.dumps({"ok": True, "card": card}, ensure_ascii=False, indent=2))
        return 0
    print(tr("httpjson.cli.added", title=card["title"], id=card["id"]))
    return 0


def _cli_remove(card: str = "", json_out: bool = False) -> int:
    card_id = str(card or "").strip()
    cfg = W.load()
    kept = [x for x in cfg["cards"] if card_id not in (x["id"], x["title"])]
    if len(kept) == len(cfg["cards"]):
        raise ToolError(tr("httpjson.err.card_gone", id=card_id), hint=tr("httpjson.err.card_gone_hint"))
    W.save({"cards": kept})
    if json_out:
        print(json.dumps({"ok": True, "removed": card_id}, ensure_ascii=False, indent=2))
        return 0
    print(tr("httpjson.cli.removed", id=card_id))
    return 0


def _find(card: str) -> dict:
    key = str(card or "").strip()
    for item in W.load()["cards"]:
        if key in (item["id"], item["title"]):
            return item
    raise ToolError(tr("httpjson.err.card_gone", id=key), hint=tr("httpjson.err.card_gone_hint"))


def _cli_test(card: str = "", json_out: bool = False) -> int:
    item = _find(card)
    try:
        rendered = W.render_card(item)
    except W.CardError as exc:
        raise _fail(exc)
    if json_out:
        print(json.dumps({"ok": True, "card": item["id"], **rendered}, ensure_ascii=False, indent=2))
        return 0
    if rendered["summary"]:
        print(rendered["summary"])
    for block in rendered["blocks"]:
        print(tr("httpjson.cli.block_line", label=block["label"], value=block["value"]))
    for note in rendered["detail"]:
        print(tr("httpjson.cli.detail_line", text=note["text"]))
    if rendered["missing"]:
        print(tr("httpjson.cli.missing", fields=", ".join(rendered["missing"])))
    return 0


def _cli_preview(url: str = "", path: str = "", json_out: bool = False) -> int:
    url = str(url or "").strip()
    if not url:
        raise ToolError(tr("httpjson.cli.preview_usage"))
    try:
        card = W.make_card({"url": url, "title": "preview", "path": path, "value": "{.}"})
    except W.CardError as exc:
        raise _fail(exc)
    try:
        data = W.fetch(card)
    except W.CardError as exc:
        raise _fail(exc)
    node = W.resolve(data, path) if path else data
    if path and node is None:
        raise ToolError(tr("httpjson.err.path", path=path), hint=tr("httpjson.err.path_hint"))
    found = W.fields(node if path else data)
    if json_out:
        print(json.dumps({"ok": True, "path": path, "fields": found}, ensure_ascii=False, indent=2))
        return 0
    print(tr("httpjson.cli.preview_head", path=path or "$", count=len(found)))
    for item in found[:40]:
        print(tr("httpjson.cli.field_line", path=item["path"], sample=item["sample"]))
    if len(found) > 40:
        print(tr("httpjson.cli.preview_more", count=len(found) - 40))
    return 0


# ---------------------------------------------------------------- declaration


TOOL_META = {
    "id": "httpjson",
    "name": "@tools.httpjson.name",
    "icon": "globe",
    "description": "@tools.httpjson.description",
    "keywords": "http json api 卡片 接口 数据 行情 监控 webhook rest",
    # `panel` ships with the package (`ihub/_data/panels/httpjson/index.html`, served by the
    # host at /api/plugins/httpjson/panel on its own isolated origin): the screen this tool
    # had as a marketplace plugin, kept as one self-contained file instead of a React port.
    "presentation": {"tiles": _tiles, "panel": "index.html"},
    "ready": lambda: True,
    "status": _status,
    "faces": {
        "routes": [
            {"method": "GET", "path": "/api/httpjson/config",
             "endpoint": _route_config_get, "params": []},
            {"method": "POST", "path": "/api/httpjson/config",
             "endpoint": _route_config_save,
             "params": [
                 {"name": "payload", "in": "body", "fields": [
                     {"name": "cards", "type": "list[str]",
                      "help": "@tools.httpjson.param.cards"},
                 ]},
             ]},
            {"method": "GET", "path": "/api/httpjson/env",
             "endpoint": _route_env_get, "params": []},
            {"method": "POST", "path": "/api/httpjson/env",
             "endpoint": _route_env_set,
             "params": [
                 {"name": "payload", "in": "body", "fields": [
                     {"name": "name", "type": "str",
                      "help": "@tools.httpjson.param.env_name"},
                     {"name": "value", "type": "str",
                      "help": "@tools.httpjson.param.env_value"},
                 ]},
             ]},
            {"method": "DELETE", "path": "/api/httpjson/env",
             "endpoint": _route_env_unset,
             "params": [
                 {"name": "name", "type": "str",
                  "help": "@tools.httpjson.param.env_name"},
             ]},
            # No `params`: the body is a whole card (nested objects), which the shared parameter
            # schema cannot express; the panel is the only caller.
            {"method": "POST", "path": "/api/httpjson/preview",
             "endpoint": _route_preview},
        ],
        "cli": {
            "command": "httpjson",
            "help": "@tools.httpjson.cli.help",
            "subcommands": [
                {"name": "list", "help": "@tools.httpjson.cli.list", "params": [],
                 "handler": _cli_list},
                {"name": "env", "help": "@tools.httpjson.cli.env", "params": [],
                 "handler": _cli_env},
                {"name": "add", "help": "@tools.httpjson.cli.add",
                 "params": [
                     {"name": "title", "type": "str", "positional": True,
                      "help": "@tools.httpjson.param.title"},
                     {"name": "url", "type": "str", "positional": True,
                      "help": "@tools.httpjson.param.url"},
                     {"name": "path", "type": "str", "default": "",
                      "help": "@tools.httpjson.param.path"},
                     {"name": "value", "type": "str", "default": "",
                      "help": "@tools.httpjson.param.value"},
                 ],
                 "handler": _cli_add},
                {"name": "test", "help": "@tools.httpjson.cli.test",
                 "params": [
                     {"name": "card", "type": "str", "positional": True,
                      "help": "@tools.httpjson.param.card"},
                 ],
                 "handler": _cli_test},
                {"name": "preview", "help": "@tools.httpjson.cli.preview",
                 "params": [
                     {"name": "url", "type": "str", "positional": True,
                      "help": "@tools.httpjson.param.url"},
                     {"name": "path", "type": "str", "default": "",
                      "help": "@tools.httpjson.param.path"},
                 ],
                 "handler": _cli_preview},
                {"name": "remove", "help": "@tools.httpjson.cli.remove",
                 "params": [
                     {"name": "card", "type": "str", "positional": True,
                      "help": "@tools.httpjson.param.card"},
                 ],
                 "handler": _cli_remove},
            ],
        },
    },
}

"""Wall presentation config: ``~/.ihub/wall.yaml`` (people + agents) and ``~/.ihub/wall.layout.json``
(the app's own coordinates).

Why two files instead of one (read before merging them):

  * ``wall.yaml`` is **owned by people and agents**: appearance, page names, which items are on the
    wall and in what order, size tiers, hidden ids. It ships with a commented template, hand edits are
    re-read on the next request (hot reload, no restart), and comments survive the app's own writes
    because they go through ``ruamel.yaml`` round-trip mode.
  * ``wall.layout.json`` is **owned by the app**: the ``page/x/y/w/h`` coordinates a drag or a resize
    produced, plus icon folders. Coordinates are machine state — nobody hand-edits them, and writing
    them back into YAML on every drag would shred its formatting.

The split is also what makes concurrent editing safe: the two files carry **disjoint fields**, so a
drag (layout.json) and a hand edit of the theme (wall.yaml) can never overwrite each other. ``PUT``
only refuses the YAML-owned fields when the caller's ``base_version`` is stale, and even then the
layout/folders half is still applied.

This module holds the implementation only (leading underscore -> ``discover_adapters()`` skips it, so
the launcher gains no tool); ``dashboard.py`` owns the two routes and parameter validation, and the
cells envelope carries ``wall_version`` so the open page notices an external edit on its next poll.

Cell *semantics* (title / zone / order / enabled / params) are **not** here: those live in
``dashboard.json`` (``_dashboard_sources.load_config``). This file is presentation only.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import uuid
from io import StringIO
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq
from ruamel.yaml.error import YAMLError

from ihub.i18n import tr

LOG = logging.getLogger("ihub.wall")

#: File names under the config root
YAML_NAME = "wall.yaml"
LAYOUT_NAME = "wall.layout.json"

THEMES = ("dark", "light")
#: Colour skin on top of the theme: it only swaps the palette (``web/src/theme-skins.css``), so an
#: unknown value is a warning, never an error — the wall keeps the factory green and stays readable.
SKINS = ("ihub", "moss", "cyber", "sublucis", "vermilion")
#: `compact` = items float up, `free` = they stay where they were dropped
PACKINGS = ("compact", "free")
#: Page behaviour: `fixed` = one page holds `pageRows` rows (phone home screen: pages are explicit,
#: a full page spills into the next one); `free` = a page has no height limit at all (it grows with its
#: content and the content area scrolls).
PAGE_MODES = ("fixed", "free")
#: Where the page navigation sits. It stays reachable either way: a fixed page keeps the switcher in its
#: own box, a long page sticks it to the edge of the scrolling area.
PAGE_NAVS = ("top", "bottom")
#: Horizontal alignment of the page switcher (`center` or `left`).
PAGE_NAV_ALIGNS = ("center", "left")
#: Page tab label mode: `number` (1, 2, 3) or `name` (page name, falling back to "Page N").
PAGE_LABELS = ("number", "name")
#: Rows per page. 0 = "as many as the window fits" (the browser's job); 4–12 = a pinned capacity that
#: survives resizing.
PAGE_ROWS = (0, 4, 5, 6, 7, 8, 9, 10, 11, 12)
SIZES = ("sm", "md", "lg", "full")

#: Page cap: one page is one screen; a wall with dozens of pages is a bug, not a dashboard.
MAX_PAGES = 24
#: `cells:` cap — same spirit; the wall is a dashboard, not a file browser.
MAX_CELLS = 200
#: `regions:` cap — a page with twenty frames is a diagram, not a desktop.
MAX_REGIONS = 24
#: The page grid is 12 columns wide (same ruler as the frontend's PAGE_COLS)
PAGE_COLS = 12
#: Trim limits for human strings that reach the screen
NAME_LIMIT = 24

#: Serializes read-modify-write of the two files (the cells poll, a PUT and a hand edit can overlap)
_LOCK = threading.Lock()

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:\-/]{0,127}$")

#: The starting file. Written when the app is the first to create it, and the source of the comments
#: a hand edit keeps. Keep the example ids generic (a plugin that is not installed must not be
#: suggested):
TEMPLATE = """\
# ihub wall config — edit this file by hand or from an agent; it is re-read on the next poll
# (no restart needed). Coordinates produced by dragging live in wall.layout.json, not here.
#
# appearance.theme    dark | light
# appearance.skin     ihub | moss | cyber | sublucis | vermilion — the palette on top of the mode
#                     (each one has a day and a night variant; see web/src/theme-skins.css)
# appearance.packing  compact = items float up, no empty rows | free = stay where dropped
# appearance.pageMode fixed = one page holds `pageRows` rows, a full page spills into the next page
#                     (phone home screen: pages are explicit, empty ones are fine)
#                     free  = no height limit: the page grows with its content (the content area scrolls)
# appearance.pageNav  top | bottom — where the page switcher sits (a long page keeps it at that edge)
# appearance.pageRows 0 = as many rows as the window fits | 4–12 = a capacity that survives resizing
# pages               page names. The list length is the minimum page count; the name is the
#                     tooltip on that page's dot ("Page 2 · Maintenance").
# regions             titled frames that group cards on a page: the name lives here, the box lives in
#                     wall.layout.json (drag it on the wall). The box **is** the cards' area — the title
#                     is drawn in the grid gap above it, so a group costs no grid row. A card joins a
#                     frame by dragging it in, or by writing `group:` on its `cells` entry.
# cells               what the wall shows and in what order (listed ids come first; anything not
#                     listed follows in registry order, so a newly installed plugin still appears).
#                     Each entry is an id, or a mapping with an optional size tier and group:
#                       sm   1×1   (icon)
#                       md   6×2   (default)
#                       lg   6×4
#                       full 12×2
# hidden              ids that stay installed but are not drawn
#
# Example:
#   cells:
#     - tool:rss
#     - id: rss.example-com
#       size: lg
#       group: tools        # the frame it belongs to (drag it in, or write it here)
#     - rss.example-com
#   hidden: [svc.example]
#   regions:
#     - id: tools
#       name: Tools
#
# Cell semantics (title / zone / order / enabled / params) are dashboard.json's job, not this file.

version: 1
appearance:
  theme: dark
  skin: ihub
  packing: compact
pages: []
cells: []
hidden: []
regions: []
"""


# --------------------------------------------------------------- paths


def base_dir() -> Path:
    """Config root: ``IHUB_WALL_DIR`` (tests) → the shared root from ``settings.config_dir()``.

    The shared root is what ``IHUB_CONFIG_DIR`` / ``IHUB_SETTINGS_FILE`` control; falling back to
    ``~/.ihub`` here would read the developer's real wall during acceptance runs.
    """
    raw = os.environ.get("IHUB_WALL_DIR", "").strip()
    if raw:
        return Path(raw).expanduser()
    from .settings import config_dir

    return config_dir()


def yaml_file() -> Path:
    return base_dir() / YAML_NAME


def layout_file() -> Path:
    return base_dir() / LAYOUT_NAME


# --------------------------------------------------------------- yaml plumbing


def _yaml() -> YAML:
    """Round-trip YAML: comments and quoting survive a read-modify-write (that is the whole point)."""
    parser = YAML(typ="rt")
    parser.preserve_quotes = True
    parser.indent(mapping=2, sequence=4, offset=2)
    parser.width = 100
    parser.allow_duplicate_keys = False
    return parser


def _new_doc() -> CommentedMap:
    """The commented template as a live document (dumping it back reproduces the comments)."""
    doc = _yaml().load(TEMPLATE)
    return doc if isinstance(doc, CommentedMap) else CommentedMap()


def _dump(doc: Any) -> str:
    buf = StringIO()
    _yaml().dump(doc, buf)
    return buf.getvalue()


def _write_atomic(path: Path, text: str) -> None:
    """Temp file in the same directory + ``os.replace``: a reader never sees half a file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def _read_text(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except OSError as exc:  # a permission problem must not blank the wall
        LOG.warning("[wall] %s 读不了：%s", path, exc)
        return None


def _read_doc() -> tuple[CommentedMap, str, list[str]]:
    """``(document, text, warnings)``. Anything wrong degrades to the template — the wall still opens."""
    path = yaml_file()
    text = _read_text(path)
    if text is None:
        return _new_doc(), "", []
    if not text.strip():
        return _new_doc(), text, []
    try:
        doc = _yaml().load(text)
    except YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        line = getattr(mark, "line", None)
        detail = f"{tr('wall.line', line=line + 1)}: " if isinstance(line, int) else ""
        problem = str(getattr(exc, "problem", None) or exc).strip().splitlines()[0]
        LOG.warning("[wall] %s 解析失败：%s", path, exc)
        return _new_doc(), text, [tr("wall.warn.yaml_invalid", detail=detail, error=problem)]
    if doc is None:
        return _new_doc(), text, []
    if not isinstance(doc, CommentedMap):
        return _new_doc(), text, [tr("wall.warn.yaml_not_map")]
    return doc, text, []


def _read_layout() -> tuple[dict[str, Any], str, list[str]]:
    """``(data, text, warnings)`` — a hand-broken layout file falls back to "no coordinates"."""
    path = layout_file()
    text = _read_text(path)
    if text is None or not text.strip():
        return {}, text or "", []
    try:
        data = json.loads(text)
    except ValueError as exc:
        LOG.warning("[wall] %s 解析失败：%s", path, exc)
        return {}, text, [tr("wall.warn.layout_invalid", error=str(exc))]
    return (data if isinstance(data, dict) else {}), text, []


# --------------------------------------------------------------- normalization


def _text(raw: Any, limit: int = NAME_LIMIT) -> str:
    return raw.strip()[:limit] if isinstance(raw, str) else ""


def _cell_entry(raw: Any) -> tuple[str, str | None, str | None, dict[str, Any] | None] | None:
    """One ``cells:`` entry → ``(id, size|None, group|None, node)``; ``node`` is the mapping form.

    ``group`` is the id of the region (frame) the entry belongs to. Membership is **declared**, never
    derived from coordinates: a hand edit can say "this card is in that group" without pinning where it
    sits, and a drag writes it here when it drops the card into a frame.
    """
    if isinstance(raw, str):
        cid = raw.strip()
        return (cid, None, None, None) if _ID_RE.match(cid) else None
    if isinstance(raw, CommentedMap) or isinstance(raw, dict):
        cid = _text(raw.get("id"), 128)
        if not _ID_RE.match(cid):
            return None
        size = raw.get("size")
        tier = size if isinstance(size, str) and size in SIZES else None
        group = _text(raw.get("group"), 64)
        return cid, tier, (group if _ID_RE.match(group) else None), (
            raw if isinstance(raw, CommentedMap) else None
        )
    return None


def _entries(seq: Any) -> list[tuple[str, str | None, CommentedMap | None, str | None, str | None]]:
    """``cells:`` sequence → ``[(id, tier, mapping-node, bad-size, group)]`` in file order."""
    out: list[tuple[str, str | None, CommentedMap | None, str | None, str | None]] = []
    if not isinstance(seq, list):
        return out
    for raw in seq[:MAX_CELLS]:
        parsed = _cell_entry(raw)
        if parsed is None:
            continue
        cid, tier, group, node = parsed
        bad = None
        if isinstance(raw, dict):
            size = raw.get("size")
            if size is not None and tier is None:
                bad = str(size)
        out.append((cid, tier, node, bad, group))
    return out


def _layout_entries(raw: Any) -> dict[str, dict[str, int]]:
    """``layout`` map → validated entries (same rules as the frontend's ``panelPrefs.sanitize``)."""
    out: dict[str, dict[str, int]] = {}
    if not isinstance(raw, dict):
        return out
    for cid, entry in raw.items():
        if not isinstance(cid, str) or not isinstance(entry, dict):
            continue
        nums = []
        for key in ("page", "x", "y", "w", "h"):
            value = entry.get(key)
            nums.append(value if isinstance(value, int) and not isinstance(value, bool) else None)
        if any(n is None or n < 0 for n in nums):
            continue
        page, x, y, w, h = nums  # type: ignore[misc]
        out[cid] = {
            "page": min(page, MAX_PAGES - 1),
            "x": min(x, 11),
            "y": min(y, 200),
            "w": max(1, min(w, 12)),
            "h": max(1, min(h, 48)),
        }
    return out


def _folder_entries(raw: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not isinstance(raw, list):
        return out
    for item in raw[:64]:
        if not isinstance(item, dict):
            continue
        fid = _text(item.get("id"), 64)
        name = _text(item.get("name"))
        members = item.get("memberIds")
        if not fid or not isinstance(members, list):
            continue
        member_ids = [m for m in members if isinstance(m, str) and m][:64]
        if not member_ids:  # an empty folder is meaningless
            continue
        out.append({"id": fid, "name": name, "memberIds": member_ids})
    return out


def _region_names(raw: Any) -> list[tuple[str, str]]:
    """``regions:`` in wall.yaml → ``[(id, name)]`` in file order.

    Accepts ``- tools`` (id only, the frame shows as unnamed) and ``- {id: tools, name: Tools}``.
    The **name** is the human half: it is what a hand edit changes. Boxes are machine state and live
    in ``wall.layout.json`` (same split as ``pages:`` names vs page coordinates).
    """
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    if not isinstance(raw, list):
        return out
    for item in raw[:MAX_REGIONS]:
        if isinstance(item, str):
            rid, name = _text(item, 64), ""
        elif isinstance(item, dict):
            rid, name = _text(item.get("id"), 64), _text(item.get("name"))
        else:
            continue
        if not _ID_RE.match(rid) or rid in seen:
            continue
        seen.add(rid)
        out.append((rid, name))
    return out


def _region_boxes(raw: Any) -> list[dict[str, Any]]:
    """``regions`` in wall.layout.json → validated blocks.

    A group is a **container**: it has no coordinates of its own beyond how many of the page's 12
    columns it spans. Its height is whatever its cards need and its place on the page is document order,
    so there is nothing left here to drag — which is the point. The old shape (``x/y/w/h``) is still
    accepted and reduced to ``span: w``: a box that was hand-edited or written by an older build keeps
    working, it just stops claiming a position.

    ``collapsed`` travels with the block because it is view state (a folded group shows only its title),
    not a hand-edited declaration.
    """
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    if not isinstance(raw, list):
        return out
    for item in raw[:MAX_REGIONS]:
        if not isinstance(item, dict):
            continue
        rid = _text(item.get("id"), 64)
        if not _ID_RE.match(rid) or rid in seen:
            continue
        span = item.get("span")
        if not (isinstance(span, int) and not isinstance(span, bool)):
            # Legacy box: the width was the block's column count, the rest is recomputed from contents
            span = item.get("w")
        span = span if isinstance(span, int) and not isinstance(span, bool) else PAGE_COLS
        page = item.get("page")
        page = page if isinstance(page, int) and not isinstance(page, bool) and page >= 0 else 0
        seen.add(rid)
        out.append({
            "id": rid,
            "page": min(page, MAX_PAGES - 1),
            "span": max(1, min(span, PAGE_COLS)),
            "collapsed": bool(item.get("collapsed")),
        })
    return out


def _is_legacy_layout(layout: dict[str, Any]) -> bool:
    """True when ``wall.layout.json`` predates route 1 (a group was a box, not a container).

    The old file described a group with ``x/y/w/h`` and stored **page** coordinates for its cards. The
    new one gives a group only a ``span`` and stores **group-local** coordinates. Both shapes are
    readable, but only one of them can be interpreted for a given file, so the choice has to be made
    once, from the file itself.
    """
    regions = layout.get("regions")
    if not isinstance(regions, list):
        return False
    return any(isinstance(r, dict) and "x" in r for r in regions)


def _migrate_to_local(
    layout_entries: dict[str, dict[str, int]],
    raw_regions: Any,
    groups: dict[str, str],
) -> tuple[dict[str, dict[str, int]], bool]:
    """Translate page coordinates into **group-local** coordinates, once.

    Route 1 made a group a container: a card's ``x/y`` now mean "column/row inside my group", not
    "column/row on the page". Reading an old file as if it were already local would scatter every card
    inside its group (a card at ``x: 6`` of a 12-column page would become column 6 of a 3-column group).

    The translation preserves the only thing that matters — *which card sits next to which*:

        local.x = clamp(card.x - group.x, 0, span - w)      local.y = card.y - group.y

    ``groups`` (the declaration in ``wall.yaml``) is the authority, not geometry: a card whose
    coordinates drifted outside its frame — three on the live wall sat at ``y: 35..37`` under a frame
    ending at ``y: 35`` — still belongs to that frame, because that is what the file says. Its local row
    is simply the (large) offset, which the packer then floats up.

    Returns the translated entries and whether anything moved, so the caller can skip the write on an
    already-migrated file.
    """
    if not _is_legacy_layout({"regions": raw_regions}):
        return layout_entries, False
    by_id: dict[str, dict[str, Any]] = {}
    for item in raw_regions if isinstance(raw_regions, list) else []:
        if not isinstance(item, dict):
            continue
        rid = _text(item.get("id"), 64)
        if not rid:
            continue
        nums = {k: item.get(k) for k in ("page", "x", "y", "w", "h")}
        if any(not isinstance(v, int) or isinstance(v, bool) for v in nums.values()):
            continue
        by_id[rid] = nums
    out: dict[str, dict[str, int]] = {}
    moved = False
    for cid, entry in layout_entries.items():
        rid = groups.get(cid)
        frame = by_id.get(rid) if rid else None
        if frame is None or frame["page"] != entry["page"]:
            out[cid] = entry
            continue
        span = max(1, min(frame["w"], PAGE_COLS))
        w = max(1, min(entry["w"], span))
        x = max(0, min(entry["x"] - frame["x"], span - w))
        y = max(0, entry["y"] - frame["y"])
        if x != entry["x"] or y != entry["y"] or w != entry["w"]:
            moved = True
        out[cid] = {**entry, "x": x, "y": y, "w": w}
    return out, moved


def _hidden_ids(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    seen: list[str] = []
    for item in raw:
        if isinstance(item, str) and item and item not in seen:
            seen.append(item)
    return seen


def _sizes(raw: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    if isinstance(raw, dict):
        for cid, size in raw.items():
            if isinstance(cid, str) and isinstance(size, str) and size in SIZES:
                out[cid] = size
    return out


def _groups_map(raw: Any) -> dict[str, str]:
    """``groups`` (card id → region id) → validated map; junk values are dropped, not guessed."""
    out: dict[str, str] = {}
    if isinstance(raw, dict):
        for cid, rid in raw.items():
            if not isinstance(cid, str) or not isinstance(rid, str):
                continue
            if not _ID_RE.match(cid) or not _ID_RE.match(rid):
                continue
            out[cid] = rid
    return out


def _pages(raw: Any) -> list[str]:
    """``pages:`` accepts names (``- Main``) or mappings (``- name: Main``); empty names are allowed."""
    out: list[str] = []
    if not isinstance(raw, list):
        return out
    for item in raw[:MAX_PAGES]:
        if isinstance(item, str):
            out.append(_text(item))
        elif isinstance(item, dict) and "name" in item:
            out.append(_text(item.get("name")))
    return out[:MAX_PAGES]


# --------------------------------------------------------------- read side


def _config_of(doc: CommentedMap, layout: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """The merged, validated config in the shape the frontend's ``PanelPrefs`` already uses."""
    warnings: list[str] = []

    appearance = doc.get("appearance")
    appearance = appearance if isinstance(appearance, dict) else {}
    theme = appearance.get("theme")
    skin = appearance.get("skin")
    packing = appearance.get("packing")
    page_mode = appearance.get("pageMode")
    page_nav = appearance.get("pageNav")
    page_nav_align = appearance.get("pageNavAlign")
    page_label = appearance.get("pageLabel")
    page_rows = appearance.get("pageRows")
    if theme is not None and theme not in THEMES:
        warnings.append(tr("wall.warn.bad_theme", value=theme))
    if skin is not None and skin not in SKINS:
        warnings.append(tr("wall.warn.bad_skin", value=skin))
    if packing is not None and packing not in PACKINGS:
        warnings.append(tr("wall.warn.bad_packing", value=packing))
    if page_mode is not None and page_mode not in PAGE_MODES:
        warnings.append(tr("wall.warn.bad_page_mode", value=page_mode))
    if page_nav is not None and page_nav not in PAGE_NAVS:
        warnings.append(tr("wall.warn.bad_page_nav", value=page_nav))
    rows = page_rows if isinstance(page_rows, int) and not isinstance(page_rows, bool) \
        and page_rows in PAGE_ROWS else 0
    if page_rows is not None and rows == 0 and page_rows != 0:
        warnings.append(tr("wall.warn.bad_page_rows", value=page_rows))

    entries = _entries(doc.get("cells"))
    sizes: dict[str, str] = {}
    order: list[str] = []
    declared_groups: dict[str, str] = {}
    for cid, tier, _node, bad, group in entries:
        if cid in order:  # duplicate id in a hand edit: first one wins, order stays stable
            continue
        order.append(cid)
        if bad is not None:
            warnings.append(tr("wall.warn.bad_size", id=cid, value=bad))
        elif tier is not None:
            sizes[cid] = tier
        if group is not None:
            declared_groups[cid] = group

    # NB: a page beyond the `pages:` list is **not** junk — the wall creates a numbered page when a full
    # page spills over (phone-like), and pages are deletable from the UI, which remaps the coordinates.
    # Dropping such entries here made the wall fight the packer: drop → re-place → save → drop …
    pages = _pages(doc.get("pages"))
    layout_entries = _layout_entries(layout.get("layout"))
    # Regions are split across the two files on purpose: names are hand-edited (wall.yaml), span and
    # folded state are the app's (wall.layout.json). A block without a name is a group that was just
    # created — it renders unnamed until the user renames it; a name without a block is a prepared label
    # and stays invisible.
    names = _region_names(doc.get("regions"))
    boxes = {b["id"]: b for b in _region_boxes(layout.get("regions"))}
    regions = [
        {"id": rid, "name": name, **{k: v for k, v in boxes[rid].items() if k != "id"}}
        for rid, name in names if rid in boxes
    ]
    regions += [
        {"id": rid, "name": "", **{k: v for k, v in box.items() if k != "id"}}
        for rid, box in boxes.items() if rid not in dict(names)
    ]
    # Membership points at a region that must actually exist (a group can be deleted while a hand edit
    # still names it) — an orphan is dropped with a warning instead of rendering a group nobody can see.
    known = {r["id"] for r in regions}
    groups: dict[str, str] = {}
    for cid, rid in declared_groups.items():
        if rid in known:
            groups[cid] = rid
        else:
            warnings.append(tr("wall.warn.bad_group", id=cid, value=rid))

    # Route 1: a group is a container, so a card's coordinates are **local to it**. Files written before
    # that store page coordinates and are translated here, once. `groups` must already be resolved (it
    # is the authority on membership, not the geometry).
    layout_entries, _migrated = _migrate_to_local(
        layout_entries, layout.get("regions"), groups,
    )

    # A size set from the UI (so: written by ``save_wall``) also lives on the mapping node; the two
    # sources are the same list, so nothing else can disagree.
    config = {
        "theme": theme if theme in THEMES else "dark",
        "skin": skin if skin in SKINS else "ihub",
        "packing": packing if packing in PACKINGS else "compact",
        "pageMode": page_mode if page_mode in PAGE_MODES else "fixed",
        "pageNav": page_nav if page_nav in PAGE_NAVS else "bottom",
        "pageNavAlign": page_nav_align if page_nav_align in PAGE_NAV_ALIGNS else "center",
        "pageLabel": page_label if page_label in PAGE_LABELS else "number",
        "pageRows": rows,
        "sizes": sizes,
        "hidden": _hidden_ids(doc.get("hidden")),
        "layout": layout_entries,
        "folders": _folder_entries(layout.get("folders")),
        "regions": regions,
        "groups": groups,
        "pages": pages,
        "order": order,
    }
    return config, warnings


def _payload(doc: CommentedMap, text: str, layout: dict[str, Any], layout_text: str,
             warnings: list[str]) -> dict[str, Any]:
    config, more = _config_of(doc, layout)
    return {
        "ok": True,
        "version": _hash(text, layout_text),
        "config": config,
        "warnings": warnings + more,
        "paths": {"yaml": str(yaml_file()), "layout": str(layout_file())},
    }


def _hash(*parts: str) -> str:
    digest = hashlib.sha1()
    for part in parts:
        digest.update(part.encode("utf-8"))
        digest.update(b"\x00")
    return digest.hexdigest()[:12]


def wall_payload() -> dict[str, Any]:
    """The whole wall config: what the frontend needs at boot and after every external edit."""
    with _LOCK:
        doc, text, warnings = _read_doc()
        layout, layout_text, more = _read_layout()
    return _payload(doc, text, layout, layout_text, warnings + more)


# --------------------------------------------------------------- write side


def _apply_yaml(doc: CommentedMap, incoming: dict[str, Any], disk: dict[str, Any]) -> bool:
    """Write the YAML-owned fields (theme / packing / size tiers / hidden) in place.

    Returns True when anything changed. Entries are only ever nudged or appended — the list is never
    rebuilt or reordered, so hand-written comments stay attached to their entry.
    """
    changed = False

    theme = incoming.get("theme")
    skin = incoming.get("skin")
    packing = incoming.get("packing")
    appearance = doc.get("appearance")
    if (theme is not None or skin is not None or packing is not None) and not isinstance(appearance, CommentedMap):
        appearance = CommentedMap()
        doc["appearance"] = appearance
    if isinstance(theme, str) and theme in THEMES and appearance.get("theme") != theme:
        appearance["theme"] = theme
        changed = True
    if isinstance(skin, str) and skin in SKINS and appearance.get("skin") != skin:
        appearance["skin"] = skin
        changed = True
    if isinstance(packing, str) and packing in PACKINGS and appearance.get("packing") != packing:
        appearance["packing"] = packing
        changed = True
    for key, allowed in (
        ("pageMode", PAGE_MODES),
        ("pageNav", PAGE_NAVS),
        ("pageNavAlign", PAGE_NAV_ALIGNS),
        ("pageLabel", PAGE_LABELS),
    ):
        value = incoming.get(key)
        if isinstance(value, str) and value in allowed and appearance.get(key) != value:
            appearance[key] = value
            changed = True
    rows_in = incoming.get("pageRows")
    if isinstance(rows_in, int) and not isinstance(rows_in, bool) and rows_in in PAGE_ROWS:
        if appearance.get("pageRows") != rows_in:
            appearance["pageRows"] = rows_in
            changed = True

    # Size tiers: set on the existing entry (converting a shorthand string into a mapping), remove it
    # when the UI cleared the preference (back to "height follows content"), append a mapping for an id
    # that is not listed yet. Only touched when the caller actually sent a ``sizes`` map — a partial
    # write from a script must not wipe tiers it never mentioned.
    if "sizes" in incoming:
        sizes = _sizes(incoming.get("sizes"))
        seq = doc.get("cells")
        if not isinstance(seq, list):
            seq = CommentedSeq()
            doc["cells"] = seq
        if len(seq) > MAX_CELLS:
            del seq[MAX_CELLS:]
        listed: dict[str, int] = {}
        for index, raw in enumerate(seq):
            parsed = _cell_entry(raw)
            if parsed is not None and parsed[0] not in listed:
                listed[parsed[0]] = index
        for cid, tier in sizes.items():
            if cid in listed:
                raw = seq[listed[cid]]
                if isinstance(raw, str):  # shorthand entry gains a tier
                    node = CommentedMap()
                    node["id"] = cid
                    node["size"] = tier
                    seq[listed[cid]] = node
                    changed = True
                elif raw.get("size") != tier:
                    raw["size"] = tier
                    changed = True
            elif len(seq) < MAX_CELLS:
                node = CommentedMap()
                node["id"] = cid
                node["size"] = tier
                seq.append(node)
                listed[cid] = len(seq) - 1
                changed = True
        for index, raw in enumerate(seq):
            parsed = _cell_entry(raw)
            if parsed is None or isinstance(raw, str):
                continue
            if parsed[0] not in sizes and raw.get("size") is not None:
                del raw["size"]
                changed = True

    # Membership (`cells[].group`) is the human half: "this card is in that frame" belongs next to the
    # frame's name, not in the coordinates file. Same lifecycle as `sizes` — only touched when the
    # caller actually sent a map, so a partial write cannot wipe groups it never mentioned.
    if "groups" in incoming:
        groups = _groups_map(incoming.get("groups"))
        seq = doc.get("cells")
        if not isinstance(seq, list):
            seq = CommentedSeq()
            doc["cells"] = seq
        if len(seq) > MAX_CELLS:
            del seq[MAX_CELLS:]
        listed: dict[str, int] = {}
        for index, raw in enumerate(seq):
            parsed = _cell_entry(raw)
            if parsed is not None and parsed[0] not in listed:
                listed[parsed[0]] = index
        for cid, rid in groups.items():
            if cid in listed:
                raw = seq[listed[cid]]
                if isinstance(raw, str):  # shorthand entry becomes a mapping
                    node = CommentedMap()
                    node["id"] = raw.strip()
                    node["group"] = rid
                    seq[listed[cid]] = node
                    changed = True
                elif raw.get("group") != rid:
                    raw["group"] = rid
                    changed = True
            elif len(seq) < MAX_CELLS:
                node = CommentedMap()
                node["id"] = cid
                node["group"] = rid
                seq.append(node)
                listed[cid] = len(seq) - 1
                changed = True
        for raw in seq:
            parsed = _cell_entry(raw)
            if parsed is None or isinstance(raw, str):
                continue
            if parsed[0] not in groups and raw.get("group") is not None:
                del raw["group"]
                changed = True

    if "pages" in incoming and isinstance(incoming.get("pages"), list):
        names = _pages(incoming.get("pages"))
        if names != _pages(doc.get("pages")):
            doc["pages"] = CommentedSeq(names)
            changed = True

    if "regions" in incoming and isinstance(incoming.get("regions"), list):
        # Only the human half is written here: ids and names, in the caller's order.
        wanted = _region_names(incoming.get("regions"))
        if wanted != _region_names(doc.get("regions")):
            seq = CommentedSeq()
            for rid, name in wanted:
                node = CommentedMap()
                node["id"] = rid
                if name:
                    node["name"] = name
                seq.append(node)
            doc["regions"] = seq
            changed = True

    if "hidden" in incoming:
        hidden = _hidden_ids(incoming.get("hidden"))
        if hidden != disk["hidden"]:
            doc["hidden"] = CommentedSeq(hidden)
            changed = True
    return changed


def _apply_layout(incoming: dict[str, Any]) -> dict[str, Any]:
    """The app-owned half: coordinates, icon folders and group spans, always taken from the caller.

    ``version: 2`` marks the group-as-container shape (a group has a ``span``, a card's coordinates are
    local to its group). It is written here so a file the app touched is never mistaken for a legacy one
    and re-translated on the next read.
    """
    layout = _layout_entries(incoming.get("layout"))
    folders = _folder_entries(incoming.get("folders"))
    regions = _region_boxes(incoming.get("regions"))
    return {"version": 2, "layout": layout, "folders": folders, "regions": regions}


def save_wall(body: dict[str, Any]) -> dict[str, Any]:
    """Apply one full config snapshot. Raises ToolError for a body that is not a config at all.

    ``base_version`` (optional) makes the YAML half conditional: when it is set and stale, the file
    wins for theme / packing / tiers / hidden while the layout half is still applied — the two halves
    are disjoint, so nothing the user just did on screen is lost and nothing they just typed is
    clobbered.
    """
    incoming = body.get("config") if isinstance(body.get("config"), dict) else body
    if not isinstance(incoming, dict):
        from . import ToolError

        raise ToolError(tr("wall.err.body"), hint=tr("wall.err.body_hint"))
    base = body.get("base_version")
    base = base if isinstance(base, str) else None

    with _LOCK:
        doc, text, warnings = _read_doc()
        layout, layout_text, more = _read_layout()
        warnings += more
        # Normalized view of what is on disk (the write compares against it). Its warnings are
        # recomputed by ``_payload`` from the *final* document below — a value the write just healed
        # must not be reported as still broken.
        disk, _before = _config_of(doc, layout)
        version = _hash(text, layout_text)

        # A caller that is behind on the version only gets the layout half through; a caller that
        # sends no version is trusted (curl / a script / the first write of a fresh install).
        yaml_half = base is None or base == version
        if base is not None and base != version:
            warnings.append(tr("wall.warn.stale_base"))

        changed = _apply_yaml(doc, incoming, disk) if yaml_half else False
        if changed:
            text = _dump(doc)
            _write_atomic(yaml_file(), text)

        # The layout half is always taken from the caller (it is the app's own state); the write is
        # skipped when nothing moved, so a drag that ended where it started does not touch the disk.
        new_layout = _apply_layout(incoming)
        if (new_layout.get("layout") != layout.get("layout")
                or new_layout.get("folders") != layout.get("folders")
                or new_layout.get("regions") != layout.get("regions")
                or not layout_file().exists()):
            layout_text = json.dumps(new_layout, ensure_ascii=False, indent=2) + "\n"
            _write_atomic(layout_file(), layout_text)
            layout = new_layout
    return _payload(doc, text, layout, layout_text, warnings)


def ensure_files() -> None:
    """Create the pair on first use: the commented template plus an empty layout document.

    Both files exist from the first read, so "there is a file to edit" is true before anyone drags
    anything (and an agent looking at the config root sees the complete pair, not half of it).
    """
    yaml_path, layout_path = yaml_file(), layout_file()
    if yaml_path.exists() and layout_path.exists():
        return
    with _LOCK:
        try:
            if not yaml_path.exists():
                _write_atomic(yaml_path, TEMPLATE)
            if not layout_path.exists():
                _write_atomic(layout_path, json.dumps(
                    {"version": 2, "layout": {}, "folders": [], "regions": []},
                    ensure_ascii=False,
                    indent=2,
                ) + "\n")
        except OSError as exc:
            LOG.warning("[wall] 建不了配置文件（%s / %s）：%s", yaml_path, layout_path, exc)


__all__ = [
    "LAYOUT_NAME",
    "MAX_CELLS",
    "MAX_PAGES",
    "MAX_REGIONS",
    "PACKINGS",
    "SIZES",
    "SKINS",
    "TEMPLATE",
    "THEMES",
    "YAML_NAME",
    "base_dir",
    "ensure_files",
    "layout_file",
    "save_wall",
    "wall_payload",
    "yaml_file",
]

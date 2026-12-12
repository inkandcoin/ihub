"""Small YAML file helpers shared by the user-declared plugins (``services`` / ``links``).

Round-trip YAML (``ruamel.yaml``) so a hand-written file keeps its comments when the panel writes it
back — the same discipline as ``_wall_config``; this module is only the plumbing both plugins need.

Writes are atomic (temp + ``os.replace``) and reads are **lenient**: a broken file degrades to
"nothing declared" plus a warning, never to a 500 (the wall must still open, contract R2).
"""

from __future__ import annotations

import logging
import os
import uuid
from io import StringIO
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq
from ruamel.yaml.error import YAMLError

from ihub.i18n import tr

LOG = logging.getLogger("ihub.cards")


def parser() -> YAML:
    """Round-trip parser: comments and quoting survive a read-modify-write."""
    y = YAML(typ="rt")
    y.preserve_quotes = True
    y.indent(mapping=2, sequence=4, offset=2)
    y.width = 100
    y.allow_duplicate_keys = False
    return y


def dump(doc: Any) -> str:
    buf = StringIO()
    parser().dump(doc, buf)
    return buf.getvalue()


def _drop_header_marker(text: str) -> str:
    """Remove the first `---` line when it sits in the comment header (before any content)."""
    for index, line in enumerate(text.splitlines(keepends=True)):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped == "---":
            rest = text.splitlines(keepends=True)
            del rest[index]
            return "".join(rest)
        return text
    return text


def _align_root_items(text: str) -> tuple[str, int]:
    """Re-indent column-0 `- ` lines to the file's own root indentation.

    A hand edit appends a group at the end of the file; if the file's own root sequence is indented
    (homepage's `services.yaml` is often written with two leading spaces), a column-0 append is not a
    second document, it is a **syntax error** — and the author watches every card disappear. The root
    indent is unambiguous (the first content line), so aligning the appended lines is safe; returns the
    text untouched when there is nothing to align.
    """
    lines = text.splitlines(keepends=True)
    root_indent = 0
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        root_indent = len(line) - len(line.lstrip(" "))
        break
    if root_indent == 0:
        return text, 0
    out, changed = [], 0
    for line in lines:
        if line.startswith("- ") or line.rstrip("\n") == "-":
            out.append(" " * root_indent + line)
            changed += 1
        else:
            out.append(line)
    return "".join(out), changed


def read_documents(path: Path) -> tuple[list[Any], list[str]]:
    """All documents in the file, merged by the caller.

    A hand edit naturally **appends** a group at the end of a file that starts with `---`, which makes
    it a second YAML document. Strict single-document loading rejected the whole file (and the author
    watched every card disappear), so the reader tolerates multiple documents and the plugin merges
    them — homepage's own files start with `---` too.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return [], []
    except OSError as exc:
        LOG.warning("[cards] %s 读不了：%s", path, exc)
        return [], [tr("entries.warn.unreadable", path=path, error=exc)]
    if not text.strip():
        return [], []
    # A file copied from homepage starts with a comment header and then `---`. Appending a group at the
    # end then makes a second document *without* a marker, which YAML rejects — the single most likely
    # hand edit there is, and it used to take the whole wall with it. Drop that **leading** marker (in
    # the header region only) so the common append stays inside one document; explicit `---` markers
    # further down still work, `load_all` merges those.
    text = _drop_header_marker(text)
    try:
        docs = [doc for doc in parser().load_all(text) if doc is not None]
        return docs, []
    except YAMLError:
        repaired, aligned = _align_root_items(text)
        if aligned:
            try:
                docs = [doc for doc in parser().load_all(repaired) if doc is not None]
                return docs, [tr("entries.warn.aligned", count=aligned)]
            except YAMLError:
                pass
    except YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        line = getattr(mark, "line", None)
        where = f"{tr('entries.line', line=line + 1)}: " if isinstance(line, int) else ""
        problem = str(getattr(exc, "problem", None) or exc).strip().splitlines()[0]
        LOG.warning("[cards] %s 解析失败：%s", path, exc)
        return [], [tr("entries.warn.invalid", path=path, detail=where, error=problem)]


def write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def read_doc(path: Path) -> tuple[Any, list[str]]:
    """``(document, warnings)``; ``None`` means "no file yet" (defaults), not an error.

    Both shapes are valid: homepage's ``services.yaml`` is a **top-level list** of groups, a config
    of our own may be a mapping. Deciding which one a plugin accepts is the plugin's job.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, []
    except OSError as exc:
        LOG.warning("[cards] %s 读不了：%s", path, exc)
        return None, [tr("entries.warn.unreadable", path=path, error=exc)]
    if not text.strip():
        return CommentedMap(), []
    try:
        doc = parser().load(text)
    except YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        line = getattr(mark, "line", None)
        where = f"{tr('entries.line', line=line + 1)}: " if isinstance(line, int) else ""
        problem = str(getattr(exc, "problem", None) or exc).strip().splitlines()[0]
        LOG.warning("[cards] %s 解析失败：%s", path, exc)
        return None, [tr("entries.warn.invalid", path=path, detail=where, error=problem)]
    if doc is None:
        return CommentedMap(), []
    if not isinstance(doc, (CommentedMap, CommentedSeq)):
        return None, [tr("entries.warn.not_map", path=path)]
    return doc, []


def read_env(config_dir: Path) -> dict[str, str]:
    """``${NAME}`` values from the config root's ``.env`` (the host's secret store).

    Values are **never** logged or echoed: this mapping is only used while building one HTTP request,
    and unresolved names stay literal so the panel shows ``${NAME}`` instead of a broken request.
    """
    path = config_dir / ".env"
    out: dict[str, str] = {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return out
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key:
            out[key] = value
    return out


def seq(items: list[Any]) -> CommentedSeq:
    out = CommentedSeq()
    for item in items:
        out.append(item)
    return out

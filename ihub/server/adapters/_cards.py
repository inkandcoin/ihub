"""The engine behind the two user-declared plugins: ``services`` (checked things) and ``links``
(bookmarks).

**The config format is homepage's**, not ours. A ``services.yaml`` written for
gethomepage/homepage is read as-is:

```yaml
- 基础设施:                                  # a group
    - Proxmox:                              # a service: the name is the identity
        icon: proxmox.png
        href: https://192.168.1.140:8006
        description: Proxmox 管理
        ping: https://192.168.1.140:8006             # homepage's probe key
        siteMonitor: https://192.168.1.140:8006      # …and its newer alias
        widget:                                      # one widget…
          type: traefik
          url: https://traefik.example.com
        widgets:                                     # …or several
          - {type: customapi, url: http://x/metrics, mappings: [{field: up, label: 在线}]}
```

```yaml
# bookmarks.yaml
- 开发文档:
    - GitHub:
        - abbr: GH
          href: https://github.com/
```

Why copy the shape instead of inventing a tidier one: the model *is* the feature. Anyone with a
homepage install can point these plugins at their existing files and get the same cards back, and
every widget type that exists there has an obvious place to land here (`widget.type`).

What is deliberately **not** reimplemented (each would be a whole subsystem, and none of them is
"one card"):
  * typed fetchers for the whole widget catalogue — a type is a **preset row** (URL template + JSON
    paths + threshold rules) handled by one generic HTTP client, not a file per product;
  * docker / kubernetes autodiscovery, custom.css/js, PWA and proxy settings.

Unknown widget types, unknown keys and broken entries never break the wall: the card still renders
(with a warning), because a dashboard that refuses to load because of one typo is worse than none.
"""

from __future__ import annotations

import logging
import re
import warnings as _warnings
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ihub.i18n import tr, tr_at

from . import ToolError
from ._cell_fetch import (
    DETAIL_LIMIT,
    clip,
    err,
    http_probe,
    ok,
    safe_url,
    session,
    strip_userinfo,
)
from ._yaml_io import dump, read_doc, read_documents, read_env, seq, write_atomic

LOG = logging.getLogger("ihub.cards")

#: Cell ids are built from the service name, so they have to be boring (contract: `<id>.<entry>`).
SLUG_RE = re.compile(r"[^a-z0-9]+")
SLUG_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,47}$")
#: homepage customapi mapping path: dotted keys with optional list indexes (`data.loadavg.0`)
PATH_RE = re.compile(r"^[A-Za-z0-9_\-]+(\.[A-Za-z0-9_\-]+)*$")

#: homepage ships its own icon set; we do not (thousands of files), so a bare `name.png` is resolved
#: through the same public collection homepage draws from. A URL/data icon always wins; anything we
#: cannot resolve renders as a monogram, which is also what homepage does for `abbr`.
ICON_CDN = "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons"
ICON_EXT = ("png", "svg", "webp")

MAX_ENTRIES = 160
MAX_GROUPS = 24
MAX_MAPPINGS = 8
MAX_WIDGETS = 4
MAX_RULES = 8
MAX_HEADERS = 8
TITLE_LIMIT = 40
DESC_LIMIT = 120
GROUP_LIMIT = 24
DEFAULT_REFRESH = {"services": 300, "links": 3600}
SEVERITY = {"ok": 0, "warn": 1, "alert": 2}
#: One bounded pool for all card HTTP/TCP work: cards refresh in parallel instead of one after another
#: (a wall with ~30 services used to wait 30 × timeout when a few hosts were down). Reusing the pool
#: keeps worker threads — and their thread-local requests sessions — alive across refreshes.
_CARD_POOL = ThreadPoolExecutor(max_workers=24, thread_name_prefix="ihub-cards")
LEVELS = {"good": "ok", "ok": "ok", "warn": "warn", "warning": "warn", "danger": "alert",
          "alert": "alert", "bad": "alert"}
NUMERIC_OPS = ("gt", "gte", "lt", "lte", "eq", "ne", "between", "outside")
STRING_OPS = ("equals", "includes", "startsWith", "endsWith", "regex")

#: homepage `widget.type` → how to read it. A row is data, not code: URL template (`{url}`, `{key}`,
#: `{node}`…), where the credential goes, and which JSON paths become the card's numbers. Adding a
#: type is adding a row; a type that needs a *conversation* with the API (OAuth, tickets, logins)
#: does not belong here and becomes a plugin of its own.
TYPES: dict[str, dict[str, Any]] = {
    "customapi": {"url": "{url}"},              # fully declared by the entry: url + mappings
    "http": {"url": "{url}"},                   # alias, friendlier name
    "proxmox": {
        # PVE 有两种认证：ticket（用户名 + 密码去 `POST /access/ticket` 换一张票）和 API Token（一个
        # 固定的请求头）。取数器只做**单次 GET**，所以走 token：
        #     Authorization: PVEAPIToken=<用户@realm!tokenid>=<密钥>
        # `username` 是 token 的完整 id（`root@pam!homepage`），`password`（或 `key`）是它的密钥 ——
        # 与 homepage 的 proxmox 配置同一套写法。
        #
        # 一次 `/cluster/resources` 就够：节点（cpu / mem / maxmem）、虚拟机、容器全在这一个响应里。
        # 「有几台在跑」「内存占了多少」是一个 JSON 路径表达不了的算术，所以交给 `transform`
        # 汇总成 `agg.*`，mappings 只负责排版 —— 与 homepage 的 proxmox 卡同样的四个数。
        "url": "{url}/api2/json/cluster/resources",
        "key_header": "Authorization:PVEAPIToken={username}={key}",
        "token_from_password": True,
        # PVE 装完就是一张自签证书（8006 端口），不跳过校验这张卡永远是 SSLError。homepage 对它也是
        # 关掉校验的；这里显式写在预设上，用户仍可用 `insecureTLS: false` 覆盖。
        "tls_self_signed": True,
        "transform": "proxmox",
        "mappings": [
            {"field": "agg.vms", "label": "@labels.vms"},
            {"field": "agg.cts", "label": "@labels.containers"},
            {"field": "agg.cpu", "label": "CPU", "format": "percent"},
            {"field": "agg.mem", "label": "@labels.memory", "format": "percent"},
        ],
    },
    "traefik": {
        # homepage 的三项：路由 / 服务 / 中间件。`errors` 只在出问题时才有数，卡片上不占一格
        # （真出了问题，状态点会变色）。
        "url": "{url}/api/overview",
        "mappings": [{"field": "http.routers.total", "label": "@labels.routers"},
                     {"field": "http.services.total", "label": "@labels.services"},
                     {"field": "http.middlewares.total", "label": "@labels.middlewares"}],
    },
    "adguard": {
        "url": "{url}/control/stats",
        "auth": "basic",
        # 「已过滤」在 API 里是三个字段（安全浏览 / 家长控制 / 安全搜索），卡片上合成一格；
        # 延迟在 API 里是**秒**，卡片按毫秒显示 —— 都是 JSON 路径写不出的算术，交给 transform。
        "transform": "adguard",
        "mappings": [{"field": "num_dns_queries", "label": "@labels.queries"},
                     {"field": "num_blocked_filtering", "label": "@labels.blocked"},
                     {"field": "agg.filtered", "label": "@labels.filtered"},
                     {"field": "agg.latency_ms", "label": "@labels.latency", "format": "ms"}],
    },
    "pihole": {
        "url": "{url}/admin/api.php?summaryRaw",
        "mappings": [{"field": "dns_queries_today", "label": "@labels.queries"},
                     {"field": "ads_blocked_today", "label": "@labels.blocked"},
                     {"field": "ads_percentage_today", "label": "@labels.ratio", "unit": "%"}],
    },
    "uptimekuma": {
        "url": "{url}/api/status-page/{slug}",
        "mappings": [{"field": "config.title", "label": "@labels.site"}],
    },
    "jellyfin": {
        "url": "{url}/Items/Counts",
        "key_header": "X-Emby-Token",
        "mappings": [{"field": "MovieCount", "label": "@labels.movies"},
                     {"field": "SeriesCount", "label": "@labels.series"},
                     {"field": "EpisodeCount", "label": "@labels.episodes"}],
    },
    "plex": {
        "url": "{url}/library/sections?X-Plex-Token={key}",
        "mappings": [{"field": "MediaContainer.size", "label": "@labels.libraries"}],
    },
    "sonarr": {
        "url": "{url}/api/v3/queue",
        "key_header": "X-Api-Key",
        "mappings": [{"field": "totalRecords", "label": "@labels.queue"}],
    },
    "radarr": {
        "url": "{url}/api/v3/queue",
        "key_header": "X-Api-Key",
        "mappings": [{"field": "totalRecords", "label": "@labels.queue"}],
    },
    "portainer": {
        "url": "{url}/api/status",
        "mappings": [{"field": "Version", "label": "@labels.version"}],
    },
    "homeassistant": {
        "url": "{url}/api/",
        "key_header": "Authorization: Bearer {key}",
        "mappings": [{"field": "message", "label": "@labels.interfaces"}],
    },
    "miniflux": {
        "url": "{url}/v1/feeds/counters",
        "key_header": "X-Auth-Token",
        "mappings": [{"field": "unread", "label": "@labels.unread"},
                     {"field": "read", "label": "@labels.read"}],
    },
    "grafana": {
        "url": "{url}/api/health",
        "mappings": [{"field": "database", "label": "@labels.libraries"},
                     {"field": "version", "label": "@labels.version"}],
    },
    "syncthing": {
        "url": "{url}/rest/system/status",
        "key_header": "X-API-Key",
        "mappings": [{"field": "myID", "label": "@labels.local"}],
    },
    "navidrome": {
        "url": "{url}/api/keepalive",
        "mappings": [{"field": "response", "label": "@labels.services"}],
    },
    "paperless": {
        "url": "{url}/api/documents/?page_size=1",
        "key_header": "Authorization: Token {key}",
        "mappings": [{"field": "count", "label": "@labels.documents"}],
    },
    "vaultwarden": {
        "url": "{url}/api/config",
        "mappings": [{"field": "version", "label": "@labels.version"}],
    },
    "gitea": {
        "url": "{url}/api/v1/version",
        "mappings": [{"field": "version", "label": "@labels.version"}],
    },
    "forgejo": {
        "url": "{url}/api/v1/version",
        "mappings": [{"field": "version", "label": "@labels.version"}],
    },
    "netdata": {
        "url": "{url}/api/v1/info",
        "mappings": [{"field": "version", "label": "@labels.version"}],
    },
    "uprostor": {
        "url": "{url}/api/system/info",
        "key_header": "Authorization: Bearer {key}",
        "mappings": [{"field": "version", "label": "@labels.version"}],
    },
    "freshrss": {
        "url": "{url}/api/greader.php/accounts/ClientLogin?Email={username}&Passwd={key}",
        "mappings": [{"field": "Auth", "label": "@labels.auth"}],
    },
    "deluge": {
        "url": "{url}/json",
        "mappings": [{"field": "result", "label": "@labels.results"}],
    },
    "qbittorrent": {
        "url": "{url}/api/v2/app/version",
        "mappings": [{"field": "text", "label": "@labels.version"}],
    },
    "nzbget": {
        "url": "{url}/jsonrpc/version",
        "mappings": [{"field": "result", "label": "@labels.version"}],
    },
    "prometheus": {
        "url": "{url}/api/v1/status/runtimeinfo",
        "mappings": [{"field": "data.GOMAXPROCS", "label": "GOMAX"}],
    },
    "speedtest": {
        "url": "{url}/api/v1/results/latest",
        "mappings": [{"field": "download", "label": "@labels.download"},
                     {"field": "upload", "label": "@labels.upload"}],
    },
    "stocks": {
        # Yahoo 的 quote 接口：免 key，`symbol` 直接给代码（`AAPL`、`600519.SS`、`0788.HK`）。
        # 以前的预设只留了 `{url}` 和一条 `regularMarketPrice` 的顶层路径，而那和 Yahoo 的返回
        # 结构对不上（真路径在 `chart.result.0.meta`），等于必须自己写 mappings 才能用。
        "url": "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?interval=1d&range=1d",
        # Yahoo 会拒掉默认的 requests UA；这是**预设自带的固定头**，条目可以覆盖
        "headers": {"User-Agent": "Mozilla/5.0"},
        "mappings": [
            {"field": "chart.result.0.meta.regularMarketPrice", "label": "@labels.price"},
            # 这个接口给的就是百分数（-0.283 表示 -0.283%），所以不能走 `percent`（它会再乘 100）
            {"field": "chart.result.0.meta.regularMarketChangePercent",
             "label": "@labels.change", "unit": "%"},
        ],
    },
    "openmeteo": {
        # 免费、免 key：一个经纬度就够（`lat` / `lon`，`lng` 也认）。时区交给接口按坐标推断，
        # 否则「今日高/低」会按服务器时区算，跨时区就差一天。
        "url": (
            "https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}"
            "&current=temperature_2m,relative_humidity_2m"
            "&daily=temperature_2m_max,temperature_2m_min"
            "&timezone=auto&forecast_days=1"
        ),
        "mappings": [
            {"field": "current.temperature_2m", "label": "@labels.temperature", "unit": "°C"},
            {"field": "daily.temperature_2m_max.0", "label": "@labels.high", "unit": "°C"},
            {"field": "daily.temperature_2m_min.0", "label": "@labels.low", "unit": "°C"},
            {"field": "current.relative_humidity_2m", "label": "@labels.humidity", "unit": "%"},
        ],
    },
    "immich": {
        "url": "{url}/api/server/about",
        "key_header": "x-api-key",
        "mappings": [{"field": "version", "label": "@labels.version"}],
    },
}


@dataclass(frozen=True)
class Kind:
    """One plugin's slice of the engine."""

    key: str           # config stem, api path, tile group ("services" / "links")
    prefix: str        # cell id prefix ("svc" / "link")
    file_name: str     # config file under the config root
    widgets: bool      # services read `widget`/`widgets`; bookmarks do not
    icon: str


SERVICES = Kind(key="services", prefix="svc", file_name="services.yaml", widgets=True, icon="server")
LINKS = Kind(key="links", prefix="link", file_name="links.yaml", widgets=False, icon="bookmark")
KINDS = {k.key: k for k in (SERVICES, LINKS)}


# --------------------------------------------------------------- paths


def base_dir() -> Path:
    """Config root: the shared one (`IHUB_CONFIG_DIR` / `IHUB_SETTINGS_FILE` control it)."""
    from .settings import config_dir

    return config_dir()


def config_file(kind: Kind) -> Path:
    return base_dir() / kind.file_name


# --------------------------------------------------------------- value helpers


def _str(raw: Any, limit: int) -> str:
    return raw.strip()[:limit] if isinstance(raw, str) else ""


def _http_url(raw: Any) -> str:
    text = _str(raw, 500)
    return text if text.lower().startswith(("http://", "https://")) else ""


def slugify(name: str) -> str:
    """Display name → cell id. ASCII names slugify; a name with no ASCII at all (中文服务名) gets a
    stable short hash instead of collapsing every such card onto the same id."""
    raw = name.strip().lower()
    slug = SLUG_RE.sub("-", raw).strip("-")[:40]
    if slug:
        return slug
    import hashlib

    return "x-" + hashlib.sha1(raw.encode("utf-8")).hexdigest()[:8]


def _pick(data: Any, path: str) -> Any:
    """Dotted lookup into decoded JSON: ``data.loadavg.0`` walks dicts and list indexes."""
    node = data
    for part in path.split("."):
        if isinstance(node, dict):
            node = node.get(part)
        elif isinstance(node, list) and part.isdigit() and int(part) < len(node):
            node = node[int(part)]
        else:
            return None
        if node is None:
            return None
    return node


def resolve_icon(raw: str) -> str:
    """`raw` → an image URL the card can draw, or "" (= the frontend shows a monogram)."""
    text = (raw or "").strip()
    if text[:7].lower().startswith(("http://", "https:/")) or text[:5] == "data:":
        return text
    if "." in text:
        stem, _, ext = text.rpartition(".")
        ext = ext.lower()
        if ext in ICON_EXT and stem and "/" not in stem:
            return f"{ICON_CDN}/{ext}/{stem}.{ext}"
    return ""


def _display(value: Any) -> str:
    if isinstance(value, bool):
        return "✓" if value else "✗"
    if isinstance(value, float):
        return f"{value:.2f}".rstrip("0").rstrip(".")
    if isinstance(value, (int, str)):
        return str(value).strip()[:24]
    return ""


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value.strip().rstrip("%"))
        except ValueError:
            return None
    return None


_ENV_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


def expand(value: str, env: dict[str, str]) -> str:
    """``${NAME}`` → process env, then the config root's ``.env``; unknown names stay literal."""
    import os

    def one(match: re.Match) -> str:
        name = match.group(1)
        return os.environ.get(name) or env.get(name) or match.group(0)

    return _ENV_RE.sub(one, value)


# --------------------------------------------------------------- read side


FORMATS = ("text", "percent", "bytes", "ms", "date", "duration")


#: 一个 JSON 路径表达不了的算术（对列表计数、两个字段相除）。预设用 `transform` 点一个名字，
#: 取数器把它的返回值并进响应体的 `agg`，预设的 mappings 再读 `agg.*`。
#: 只写**纯函数**：不联网、不读文件 —— 它拿到的是已经解析好的 JSON。
def _proxmox_agg(payload: Any, widget: dict[str, Any]) -> dict[str, Any]:
    """PVE ``/cluster/resources`` → 虚拟机 / 容器（运行数 / 总数）、节点 CPU、节点内存占比。"""
    rows = payload.get("data") if isinstance(payload, dict) else None
    rows = [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []

    def running(kind: str) -> str:
        group = [r for r in rows if r.get("type") == kind]
        up = sum(1 for r in group if r.get("status") == "running")
        return f"{up} / {len(group)}"

    nodes = [r for r in rows if r.get("type") == "node"]
    wanted = str(widget.get("node") or "")
    node = next((n for n in nodes if n.get("node") == wanted), nodes[0] if nodes else {})
    mem, maxmem = node.get("mem"), node.get("maxmem")
    ratio = mem / maxmem if isinstance(mem, (int, float)) and isinstance(maxmem, (int, float)) and maxmem else None
    return {"vms": running("qemu"), "cts": running("lxc"), "cpu": node.get("cpu"), "mem": ratio}


def _adguard_agg(payload: Any, widget: dict[str, Any]) -> dict[str, Any]:
    """AdGuard ``/control/stats`` → 「已过滤」总和 + 毫秒延迟。"""
    if not isinstance(payload, dict):
        return {"filtered": None, "latency_ms": None}
    parts = [payload.get(k) for k in (
        "num_replaced_safebrowsing", "num_replaced_parental", "num_replaced_safesearch")]
    numbers = [p for p in parts if isinstance(p, (int, float))]
    latency = payload.get("avg_processing_time")
    return {
        "filtered": sum(numbers) if numbers else None,
        "latency_ms": latency * 1000 if isinstance(latency, (int, float)) else None,
    }


TRANSFORMS: dict[str, Any] = {"proxmox": _proxmox_agg, "adguard": _adguard_agg}


def _format(value: Any, fmt: str, unit: str) -> str:
    """homepage customapi's `format`: a raw value → the text the card shows."""
    number = _number(value)
    if fmt == "percent":
        if number is None:
            return _display(value)
        shown = f"{number * 100:.0f}%" if abs(number) <= 1 else f"{number:.0f}%"
        return shown
    if fmt == "bytes" and number is not None:
        for cut, suffix in ((1 << 30, "GiB"), (1 << 20, "MiB"), (1 << 10, "KiB")):
            if abs(number) >= cut:
                return f"{number / cut:.1f}{suffix}"
        return f"{number:.0f}B"
    if fmt == "ms" and number is not None:
        return f"{number:.1f}ms" if abs(number) < 10 else f"{number:.0f}ms"
    if fmt == "duration" and number is not None:
        minutes, seconds = divmod(int(number), 60)
        hours, minutes = divmod(minutes, 60)
        return f"{hours}h{minutes:02d}m" if hours else f"{minutes}m{seconds:02d}s"
    if fmt == "date" and number is not None:
        import datetime

        try:
            return datetime.datetime.fromtimestamp(number).strftime("%m-%d %H:%M")
        except (OverflowError, OSError, ValueError):
            return _display(value)
    return f"{_display(value)}{unit}"


def _mappings(raw: Any) -> list[dict[str, Any]]:
    """homepage customapi's ``mappings: [{field, label, unit}]`` (a label→path map is accepted too)."""
    out: list[dict[str, Any]] = []
    if isinstance(raw, list):
        for item in raw[:MAX_MAPPINGS]:
            if not isinstance(item, dict):
                continue
            path = _str(item.get("field"), 200)
            if not PATH_RE.match(path):
                continue
            fmt = _str(item.get("format"), 12).lower()
            out.append({"field": path, "label": _str(item.get("label"), 16) or path.split(".")[-1],
                        "unit": _str(item.get("unit"), 6), "format": fmt if fmt in FORMATS else "text"})
    elif isinstance(raw, dict):
        for label, path in list(raw.items())[:MAX_MAPPINGS]:
            if isinstance(label, str) and isinstance(path, str) and PATH_RE.match(path.strip()):
                out.append({"field": path.strip(), "label": label.strip()[:16], "unit": "",
                            "format": "text"})
    return out


def _rules(raw: Any) -> list[dict[str, Any]]:
    """homepage's ``highlight``: ``{field: {numeric: [{level, when, value}], string: [...]}}``."""
    out: list[dict[str, Any]] = []
    if not isinstance(raw, dict):
        return out
    for name, spec in list(raw.items())[:MAX_MAPPINGS]:
        if not isinstance(spec, dict):
            continue
        for kind, ops in (("numeric", NUMERIC_OPS), ("string", STRING_OPS)):
            for rule in (spec.get(kind) or [])[:MAX_RULES] if isinstance(spec.get(kind), list) else []:
                if not isinstance(rule, dict):
                    continue
                level = LEVELS.get(_str(rule.get("level"), 8).lower())
                when = _str(rule.get("when"), 16)
                if level and when in ops:
                    out.append({"field": str(name), "when": when, "value": rule.get("value"),
                                "status": level, "key": kind,
                                # homepage: tint only the value, leave the label alone
                                "value_only": bool(spec.get("valueOnly"))})
    return out


def _filter(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [item.strip() for item in raw if isinstance(item, str) and item.strip()][:MAX_MAPPINGS]
    return []


def _widget(raw: Any, warnings: list[str], label: str) -> dict[str, Any] | None:
    """One ``widget:`` block → a resolved preset (type + url + credentials + mappings + rules)."""
    if not isinstance(raw, dict):
        return None
    wtype = _str(raw.get("type"), 32).lower()
    if not wtype:
        warnings.append(tr("entries.warn.widget_no_type", id=label))
        return None
    preset = TYPES.get(wtype)
    if preset is None:
        warnings.append(tr("entries.warn.widget_unknown", id=label, type=wtype))
        return None
    url = expand(_str(raw.get("url"), 500), {})
    username = _str(raw.get("username"), 120)
    password = _str(raw.get("password"), 300)
    key = _str(raw.get("key"), 300) or _str(raw.get("apiKey"), 300)
    # Token presets spell the secret as `password` (homepage does) as well as `key`.
    if not key and preset.get("token_from_password"):
        key = password
    slug = _str(raw.get("slug"), 80)
    symbol = _str(raw.get("symbol") or raw.get("ticker"), 40)
    node = _str(raw.get("node"), 80)
    base = url.rstrip("/")
    lat = _str(raw.get("lat"), 20)
    lon = _str(raw.get("lon") or raw.get("lng"), 20)
    # A preset may read one node (`/nodes/{node}/status`) or, when no node was named, the node list —
    # different URL **and** different field paths, so the preset carries both variants.
    no_node = bool(preset.get("url_no_node")) and not node
    if no_node:
        preset_mappings = preset.get("mappings_no_node") or preset.get("mappings")
    else:
        preset_mappings = preset.get("mappings")
    template = preset.get("url_no_node") if no_node else preset.get("url")
    target = (template or "{url}").format(
        url=base, key=key, slug=slug, node=node, lat=lat, lon=lon, symbol=symbol)
    headers: dict[str, str] = {}
    for k, v in (preset.get("headers") or {}).items():
        if isinstance(k, str) and isinstance(v, str):
            headers[k] = v
    if isinstance(raw.get("headers"), dict):
        for k, v in list(raw["headers"].items())[:MAX_HEADERS]:
            if isinstance(k, str) and isinstance(v, str):
                headers[k.strip()] = v.strip()
    key_header = preset.get("key_header")
    if key and isinstance(key_header, str):
        header, sep, body = key_header.partition(":")
        if sep:
            # `{key}` / `{username}` let a preset put **both** halves of a token in one header
            # (`PVEAPIToken=root@pam!homepage=<secret>`), which a plain "value = key" could not.
            headers.setdefault(
                header.strip(),
                body.strip().replace("{key}", key).replace("{username}", username),
            )
        else:
            headers.setdefault(header.strip(), key)
    auth = None
    if preset.get("auth") == "basic" and username:
        auth = {"username": username, "password": password}
    # A token id looks like `user@realm!tokenid`; a bare username here is a password, not a token, and
    # PVE answers it with 401 — say so instead of letting the card go red with an unexplained "401".
    # `${VAR}` is expanded later, at request time (keeping the file free of secrets), so a placeholder
    # here says nothing about the eventual value — measuring it would warn on a perfectly good config
    # (measured: `SERVICES_PROXMOX_USERNAME` holds `root@pam!homepage` in `.env`).
    if (
        preset.get("token_from_password")
        and username
        and "!" not in username
        and "${" not in username
    ):
        warnings.append(tr("entries.warn.widget_token_id", id=label, value=username))
    # mappings: the entry's own if it has them (customapi), else the preset's, filtered by `fields`
    mappings = _mappings(raw.get("mappings")) or _mappings(raw.get("fields")) or list(
        preset_mappings or [])
    only = _filter(raw.get("fields")) if isinstance(raw.get("fields"), list) else []
    if only and preset_mappings:
        wanted = {item.lower() for item in only}
        mappings = [m for m in mappings if m["label"].lower() in wanted or m["field"].lower() in wanted]
    # Preset labels are `@key` (the text lives in the catalogs); an entry's own label is kept exactly as
    # written — user content is never translated. The raw key is kept beside it so a `highlight` rule can
    # address a metric without depending on the UI language.
    mappings = [
        {**m, "i18n": m["label"] if str(m["label"]).startswith("@") else "",
         "label": tr_at(str(m["label"]))}
        for m in mappings
    ]
    return {
        "type": wtype,
        "url": target,
        # `node` 只给 transform 用（PVE 的 cluster/resources 里要挑一台节点）
        "node": node,
        "transform": _str(preset.get("transform"), 32),
        "headers": headers,
        "auth": auth,
        "mappings": mappings,
        "rules": _rules(raw.get("highlight")),
        "refresh": raw.get("refresh") if isinstance(raw.get("refresh"), int) else 0,
        "timeout": raw.get("timeout") if isinstance(raw.get("timeout"), int) else 6,
        "hide_errors": bool(raw.get("hideErrors")),
        # TLS verification: an entry can ask (`insecureTLS: true`), and a preset can declare that the
        # product always ships a self-signed certificate (PVE). An explicit `false` always wins, so the
        # choice stays visible in the config instead of being buried in a preset.
        "insecure": (
            raw.get("insecureTLS")
            if isinstance(raw.get("insecureTLS"), bool)
            else bool(preset.get("tls_self_signed"))
        ),
    }


def _entry(name: str, props: Any, kind: Kind, warnings: list[str]) -> dict[str, Any] | None:
    """One service/bookmark → a normalized entry. Unknown keys are ignored (warning only)."""
    if isinstance(props, list):
        # homepage's bookmarks spell an entry as a list of link objects (`- GitHub: - {abbr, href}`);
        # one card per entry, so the first one wins and the rest is a warning.
        head = next((item for item in props if isinstance(item, dict)), None)
        if head is None:
            return None
        if len(props) > 1:
            warnings.append(tr("entries.warn.multi_link", id=name, count=len(props)))
        props = head
    if not isinstance(props, dict):
        return None
    if isinstance(props.get("groups"), list):
        # homepage's nested groups: a sub-group is its own grouping, not a card. Say so instead of
        # rendering the group name as a broken service.
        warnings.append(tr("entries.warn.nested_group", id=name))
        return None
    cid = _str(props.get("id"), 48).lower() or slugify(name)
    if not SLUG_ID_RE.match(cid):
        warnings.append(tr("entries.warn.bad_id", index=name, id=repr(cid)))
        return None
    title = _str(name, TITLE_LIMIT) or cid
    entry: dict[str, Any] = {
        "id": cid,
        "title": title,
        "href": strip_userinfo(_str(props.get("href"), 500)),
        "description": _str(props.get("description"), DESC_LIMIT),
        "icon": _str(props.get("icon"), 200),
        "abbr": _str(props.get("abbr"), 4),
        "enabled": props.get("enabled") is not False,
        # homepage semantics: `siteMonitor` checks a URL (HTTP status + latency), `ping` checks that
        # the host answers at all (TCP connect — it must not care about a self-signed cert or an
        # http→https redirect, which is exactly why homepage uses ICMP for it).
        "monitor": _http_url(props.get("siteMonitor")),
        "ping": _target(props.get("ping")) or _target(props.get("href")),
        "widgets": [],
        # homepage's `statusStyle`: "dot" (its global setting) means the card shows a dot and nothing
        # else — the latency is a tooltip-level detail, not a line of the card.
        "status_style": _str(props.get("statusStyle"), 8).lower() or "dot",
        "proxmox_node": _str(props.get("proxmoxNode"), 64),
        "proxmox_vmid": (
            _str(str(props.get("proxmoxVMID")), 32)
            if isinstance(props.get("proxmoxVMID"), (int, str)) and not isinstance(props.get("proxmoxVMID"), bool)
            else ""
        ),
        "proxmox_type": _str(props.get("proxmoxType"), 16).lower(),
        "warnings": [],
    }
    if kind.widgets:
        notes: list[str] = []
        raw_widgets: list[Any] = []
        if isinstance(props.get("widget"), dict):
            raw_widgets.append(props["widget"])
        if isinstance(props.get("widgets"), list):
            raw_widgets.extend([w for w in props["widgets"][:MAX_WIDGETS] if isinstance(w, dict)])
        entry["widgets"] = [
            resolved for resolved in (_widget(raw, notes, title) for raw in raw_widgets) if resolved
        ]
        entry["warnings"] = notes
    return entry


def load(kind: Kind) -> dict[str, Any]:
    """Read the config file into ``{groups: [{name, entries: [...]}], warnings: [...]}``.

    Lenient by design: a broken entry is dropped with a warning, the rest of the wall renders.
    """
    path = config_file(kind)
    docs, warnings = read_documents(path)
    groups: list[dict[str, Any]] = []
    seen: set[str] = set()
    total = 0

    def add_group(name: str, raw_items: Any, only_icons: bool = False) -> None:
        nonlocal total
        entries: list[dict[str, Any]] = []
        for item in raw_items if isinstance(raw_items, list) else []:
            if total >= MAX_ENTRIES:
                warnings.append(tr("entries.warn.too_many", limit=MAX_ENTRIES))
                break
            if not isinstance(item, dict):
                warnings.append(tr("entries.warn.entry_not_map", group=name or "?"))
                continue
            for label, props in item.items():  # homepage: one key per entry = the display name
                entry = _entry(_str(label, TITLE_LIMIT), props, kind, warnings)
                if entry is None:
                    continue
                if entry["id"] in seen:
                    warnings.append(tr("entries.warn.duplicate", id=entry["id"]))
                    continue
                seen.add(entry["id"])
                entry["group"] = name
                entry["icons_only"] = only_icons
                warnings.extend(entry.pop("warnings", []))
                entries.append(entry)
                total += 1
        if entries:
            groups.append({"name": name, "entries": entries})

    for doc in docs:
        icons_only = bool(doc.get("iconsOnly")) if isinstance(doc, dict) else False
        if isinstance(doc, list):
            # homepage's exact shape: a list of single-key maps, each one group
            for group in doc[:MAX_GROUPS]:
                if not isinstance(group, dict):
                    warnings.append(tr("entries.warn.group_not_map", index=1))
                    continue
                for name, items in group.items():
                    add_group(_str(name, GROUP_LIMIT), items)
        elif isinstance(doc, dict):
            raw_groups = doc.get("groups")
            if isinstance(raw_groups, list):
                for group in raw_groups[:MAX_GROUPS]:
                    if isinstance(group, dict):
                        add_group(_str(group.get("name"), GROUP_LIMIT), group.get(kind.key),
                                  bool(group.get("iconsOnly")))
            elif isinstance(doc.get("entries"), list):
                add_group(_str(doc.get("name"), GROUP_LIMIT), doc["entries"])
        if icons_only:
            for group in groups:
                for entry in group["entries"]:
                    entry["icons_only"] = True
    # Homepage `proxmoxNode` + `proxmoxVMID` on a service entry inherits connection settings
    # from the configured `proxmox` widget in the same file.
    if kind.widgets:
        pve_widget = next(
            (w for g in groups for e in g["entries"] for w in e.get("widgets", []) if w.get("type") == "proxmox"),
            None,
        )
        if pve_widget and isinstance(pve_widget.get("url"), str):
            pve_base = pve_widget["url"].split("/api2/json", 1)[0].rstrip("/")
            for g in groups:
                for e in g["entries"]:
                    pnode = e.get("proxmox_node") or ""
                    pvmid = e.get("proxmox_vmid") or ""
                    if not (pnode and pvmid) or any(w.get("type") == "proxmox_vm" for w in e.get("widgets", [])):
                        continue
                    ptype = e.get("proxmox_type") or ""
                    vm_kind = ptype if ptype in ("qemu", "lxc") else "qemu"
                    e["widgets"].append({
                        "type": "proxmox_vm",
                        "url": f"{pve_base}/api2/json/nodes/{pnode}/{vm_kind}/{pvmid}/status/current",
                        "fallback_url": (
                            "" if ptype in ("qemu", "lxc")
                            else f"{pve_base}/api2/json/nodes/{pnode}/lxc/{pvmid}/status/current"
                        ),
                        "headers": dict(pve_widget.get("headers") or {}),
                        "auth": pve_widget.get("auth"),
                        # 一台虚拟机的卡：homepage 只给 CPU 和内存两个数（跑没跑看状态点，
                        # 停机时下面那两条规则会把它标黄）
                        "mappings": [
                            {"field": "data.cpu", "label": "CPU", "format": "percent", "i18n": ""},
                            {"field": "data.mem", "label": tr_at("@labels.memory"), "format": "bytes", "i18n": "@labels.memory"},
                        ],
                        "rules": [
                            {"field": "data.status", "when": "equals", "value": "stopped", "status": "warn", "key": "string", "value_only": False, "silent": True},
                            {"field": "data.status", "when": "equals", "value": "running", "status": "ok", "key": "string", "value_only": False, "silent": True},
                        ],
                        "refresh": pve_widget.get("refresh", 0),
                        "timeout": pve_widget.get("timeout", 6),
                        "hide_errors": pve_widget.get("hide_errors", False),
                        "insecure": pve_widget.get("insecure", True),
                    })
    return {"groups": groups, "warnings": warnings, "path": str(path)}


def flat_entries(config: dict[str, Any]) -> list[dict[str, Any]]:
    return [entry for group in config["groups"] for entry in group["entries"]]


def entry(kind: Kind, card_id: str) -> dict[str, Any] | None:
    return next((e for e in flat_entries(load(kind)) if e["id"] == card_id), None)


# --------------------------------------------------------------- producer (tiles)


def tiles(kind: Kind) -> list[dict]:
    """**Dynamic producer**: services emit one cell per entry; links emit one list cell per group."""
    config = load(kind)
    default_refresh = DEFAULT_REFRESH.get(kind.key, 300)
    if kind.key == "links":
        out: list[dict] = []
        seen: set[str] = set()
        for idx, group in enumerate(config["groups"]):
            gname = group.get("name") or ""
            base_gid = slugify(gname or "default")
            gid = base_gid
            n = 2
            while gid in seen:
                gid = f"{base_gid}-{n}"
                n += 1
            seen.add(gid)
            title = (gname or tr("entries.cli.no_group"))[:16]
            out.append({
                "id": f"link.group.{gid}",
                "zone": "status",
                "order": 100 + idx,
                "title": title,
                "source": f"links:group:{gid}",
                "stale_after": max(600, int(default_refresh) * 2),
                "refresh": int(default_refresh),
                "href": "/?tool=links",
                "group": "links",
                "critical": False,
                "enabled": True,
                "params": {"group_index": idx},
                "fetch": fetch_link_groups,
            })
        return out
    out = []
    for order, card in enumerate(flat_entries(config)):
        refresh = (card.get("widget") or {}).get("refresh") or default_refresh
        out.append({
            "id": f"{kind.prefix}.{card['id']}",
            "zone": "status",
            "order": 100 + order,
            "title": card["title"],
            "source": f"{kind.key}:{safe_url(card['href'] or card['monitor'] or card['ping'] or card['id'])}",
            "stale_after": max(600, int(refresh) * 2),
            "refresh": int(refresh),
            # The tile contract requires an href, but a service may be status-only (a VM you cannot
            # open). Fall back to the probe target, then to this plugin's own panel — a card that
            # clicks through to "where I would edit it" beats one that cannot be clicked at all.
            "href": card["href"] or card["monitor"] or f"/?tool={kind.key}",
            "group": kind.key,
            "critical": False,
            "enabled": card["enabled"],
            "params": {"card_id": card["id"]},
            "fetch": fetch_cards,
        })
    return out


# --------------------------------------------------------------- fetch side


def _apply_rules(rules: list[dict[str, Any]], data: Any) -> tuple[str, list[str], dict[str, dict]]:
    """Threshold rules → worst status, the lines that fired, and a per-field tone for the blocks."""
    worst = "ok"
    hits: list[str] = []
    tones: dict[str, dict] = {}
    for rule in rules:
        value = _pick(data, rule["field"])
        if value is None:
            continue
        matched = False
        want = rule["value"]
        when = rule["when"]
        if rule["key"] == "numeric":
            left = _number(value)
            if when in ("between", "outside") and isinstance(want, list) and len(want) == 2:
                low, high = _number(want[0]), _number(want[1])
                if left is not None and low is not None and high is not None:
                    inside = low <= left <= high
                    matched = inside if when == "between" else not inside
            else:
                right = _number(want)
                if left is not None and right is not None:
                    matched = {"gt": left > right, "gte": left >= right, "lt": left < right,
                               "lte": left <= right, "eq": left == right,
                               "ne": left != right}[when]
        else:
            text = str(value)
            expected = "" if want is None else str(want)
            if when == "equals":
                matched = text == expected
            elif when == "includes":
                matched = expected in text
            elif when == "startsWith":
                matched = text.startswith(expected)
            elif when == "endsWith":
                matched = text.endswith(expected)
            elif when == "regex":
                try:
                    matched = re.search(expected, text) is not None
                except re.error:
                    matched = False
        if matched:
            if SEVERITY[rule["status"]] > SEVERITY[worst]:
                worst = rule["status"]
            current = tones.get(rule["field"])
            if current is None or SEVERITY[rule["status"]] > SEVERITY[current["tone"]]:
                tones[rule["field"]] = {"tone": rule["status"],
                                        "value_only": bool(rule.get("value_only"))}
            if not rule.get("silent") and rule["status"] != "ok":
                hits.append(tr("entries.detail.rule", field=rule["field"],
                               value=_display(value) or "—", status=rule["status"]))
    return worst, hits, tones


def _target(raw: Any) -> str:
    """`ping` accepts `host`, `host:port`, or a URL — homepage's examples use both."""
    text = _str(raw, 500)
    return text if text.lower().startswith(("http://", "https://")) or text else ""


def _tcp_line(target: str) -> tuple[str, str]:
    """TCP connect + latency for `ping` (reachability, not HTTP semantics)."""
    import socket
    import time
    from urllib.parse import urlsplit

    url = urlsplit(target if "//" in target else f"//{target}")
    host = url.hostname or target
    port = url.port or (443 if url.scheme == "https" else 80)
    started = time.monotonic()
    try:
        with socket.create_connection((host, port), timeout=3.0):
            ms = int((time.monotonic() - started) * 1000)
        return "ok", tr("entries.probe.ok", code="TCP", ms=ms)
    except OSError as exc:
        return "alert", tr("entries.probe.failed", error=type(exc).__name__)


def _probe_line(target: str, timeout: float) -> tuple[str, str]:
    code, ms, failure = http_probe(target, timeout=timeout)
    if code is None:
        return "alert", tr("entries.probe.failed", error=failure or "?")
    if code < 400:
        return "ok", tr("entries.probe.ok", code=code, ms=ms)
    if code < 500:
        return "warn", tr("entries.probe.warn", code=code, ms=ms)
    return "alert", tr("entries.probe.alert", code=code, ms=ms)


def _widget_read(widget: dict[str, Any], env: dict[str, str]) -> tuple[str, str, list[str], str | None, list[dict]]:
    """``(status, metrics text, rule lines, error, blocks)`` for one widget block."""
    headers = {k: expand(v, env) for k, v in widget["headers"].items()}
    auth = widget["auth"]
    # `verify=False` makes urllib3 warn on **every** refresh; the preset already says why it is off, so
    # the log stays quiet (one card refreshed every 30s would otherwise own the log).
    if widget.get("insecure"):
        from urllib3.exceptions import InsecureRequestWarning

        _warnings.simplefilter("ignore", InsecureRequestWarning)
    try:
        req_auth = (expand(auth["username"], env), expand(auth["password"], env)) if auth else None
        req_timeout = float(widget["timeout"] or 6)
        req_verify = not widget.get("insecure")
        resp = session().get(
            expand(widget["url"], env),
            headers=headers or None,
            auth=req_auth,
            timeout=req_timeout,
            # A widget that declared a self-signed endpoint (PVE) skips verification; `urllib3` would
            # otherwise print one InsecureRequestWarning per refresh into the server log.
            verify=req_verify,
        )
        if resp.status_code >= 400 and widget.get("fallback_url"):
            resp = session().get(
                expand(widget["fallback_url"], env),
                headers=headers or None,
                auth=req_auth,
                timeout=req_timeout,
                verify=req_verify,
            )
    except Exception as exc:  # noqa: BLE001 — one endpoint's failure is one card's problem
        LOG.warning("[cards] %s 取数失败：%s", widget["type"], exc)
        return "alert", "", [], tr("entries.err.request", error=type(exc).__name__), []
    if resp.status_code >= 400:
        return "alert", "", [], tr("entries.err.http", code=resp.status_code), []
    try:
        data = resp.json()
    except ValueError:
        return "warn", "", [], tr("entries.err.not_json"), []
    transform = TRANSFORMS.get(str(widget.get("transform") or ""))
    if transform is not None and isinstance(data, dict):
        # 只读、纯函数：算出来的字段并进 `agg`，响应体本身不动（mappings 可能同时读原始字段）
        try:
            data = {**data, "agg": transform(data, widget)}
        except Exception as exc:  # noqa: BLE001 — 算不出来就是这张卡读不出来，不是服务崩了
            LOG.warning("[cards] %s 汇总失败：%s", widget["type"], exc)
            return "warn", "", [], tr("entries.err.no_fields", id=str(widget.get("type"))), []
    parts: list[tuple[str, str]] = []
    blocks: list[dict] = []
    status, hits, tones = _apply_rules(widget["rules"], data)
    for mapping in widget["mappings"]:
        text = _format(_pick(data, mapping["field"]), mapping.get("format") or "text",
                       mapping.get("unit") or "")
        if text:
            parts.append((mapping["label"], text))
            block: dict[str, Any] = {"label": mapping["label"], "value": text}
            names = {mapping["label"], mapping["label"].lower(), mapping["field"], mapping["field"].lower()}
            raw_i18n = mapping.get("i18n") or ""
            if raw_i18n:
                names |= {raw_i18n, raw_i18n[1:], raw_i18n.rsplit(".", 1)[-1]}
            for key, tone in tones.items():
                if key in names or key.lower() in names:
                    block.update({"tone": tone["tone"], "valueOnly": bool(tone.get("value_only"))})
                    break
            blocks.append(block)
    return (status, " · ".join(f"{label} {text}" for label, text in parts),
            hits, None, blocks)


def _assemble_card(card: dict[str, Any], widget_results: list[tuple[str, str, list[str], str | None, list[dict]]],
                   probe: tuple[str, str] | None) -> dict:
    """Fold one card's already-fetched widget/probe results into the cell fetch contract."""
    status = "ok"
    detail: list[str] = []
    problem: str | None = None

    blocks: list[dict] = []
    metrics = ""
    for w_status, w_metrics, hits, w_problem, w_blocks in widget_results:
        blocks.extend(w_blocks)
        if SEVERITY[w_status] > SEVERITY[status]:
            status = w_status
        metrics = f"{metrics} · {w_metrics}" if metrics and w_metrics else (metrics or w_metrics)
        detail.extend(hits)
        if w_problem and not problem:
            problem = w_problem
    blocks = blocks[:8]

    # The homepage rule this keeps: a card that cannot be read is never green, and the reason is
    # visible (unless the entry asked for `hideErrors`).
    # Probe: the status dot is the card's whole report (homepage's `statusStyle: dot`). Only an entry
    # that explicitly asks for `statusStyle: basic` gets the latency line.
    lines: list[str] = []
    probe_text = ""
    if probe is not None:
        p_status, probe_text = probe
        if SEVERITY[p_status] > SEVERITY[status]:
            status = p_status
    if card["status_style"] in ("basic", "ms") and probe_text:
        # homepage's three status styles: dot = the dot only, basic = UP/DOWN, unset = the latency text
        lines.append(probe_text)
    if (card.get("widgets") or []) and not metrics and problem is None:
        # The endpoint answered but none of the declared fields were there — say so instead of
        # showing a green card that silently reads nothing.
        if SEVERITY["warn"] > SEVERITY[status]:
            status = "warn"
        problem = tr("entries.err.no_fields", id=card["title"])

    if problem and not metrics:
        if any(w.get("hide_errors") for w in card.get("widgets") or []):
            return ok(clip(card["description"] or tr("entries.summary.link")), status="alert", detail=[])
        return err(problem, tr("entries.err.hint", id=card["title"]))
    detail = lines + detail
    if problem:
        detail.append(problem)

    # What the card says: the description is the card's subtitle, the metrics are its blocks, and
    # `summary` carries whichever of the two exists (a card with neither still shows its link).
    summary = card["description"] or metrics or card["abbr"] or card["href"] or tr("entries.summary.link")
    variant = "icon" if card.get("icons_only") else ""
    return ok(clip(summary), status=status,
              detail=[{"text": text} for text in detail[:DETAIL_LIMIT]],
              blocks=blocks, icon=resolve_icon(card["icon"]), variant=variant,
              abbr=card["abbr"])


def fetch_cards(specs: list[dict]) -> dict:
    """Batch fetch for one group (the host calls this once per group per TTL).

    Every card's independent I/O (each widget + its probe) is submitted to the shared pool first and
    only then collected, so a refresh costs the slowest request instead of the sum of all cards.
    """
    if not specs:
        return {}
    kind = KINDS.get(specs[0].get("group") or "", SERVICES)
    env = read_env(base_dir())
    cards_by_id = {card["id"]: card for card in flat_entries(load(kind))}
    out: dict[str, dict] = {}
    jobs: list[tuple[dict, dict, list, object | None]] = []
    for spec in specs:
        card_id = (spec.get("params") or {}).get("card_id")
        card = cards_by_id.get(card_id) if isinstance(card_id, str) else None
        if card is None:
            out[spec["id"]] = err(tr("entries.err.missing"), tr("entries.err.missing_hint"))
            continue
        widget_futures = [
            _CARD_POOL.submit(_widget_read, widget, env)
            for widget in card.get("widgets") or []
        ]
        probe_future = None
        if card["monitor"]:
            probe_future = _CARD_POOL.submit(_probe_line, card["monitor"], 6.0)
        elif card["ping"] and not (card.get("widgets") or []):
            # a widget already proves reachability, so a card with both is not probed twice
            probe_future = _CARD_POOL.submit(_tcp_line, card["ping"])
        jobs.append((spec, card, widget_futures, probe_future))

    for spec, card, widget_futures, probe_future in jobs:
        try:
            widget_results = [future.result() for future in widget_futures]
            probe = probe_future.result() if probe_future is not None else None
            out[spec["id"]] = _assemble_card(card, widget_results, probe)
        except Exception:  # noqa: BLE001 — never let one card take the batch down
            LOG.exception("[cards] %s 出了未预期的异常", spec.get("id"))
            out[spec["id"]] = err(tr("entries.err.internal"), tr("entries.err.internal_hint"))
    return out


def fetch_link_groups(specs: list[dict]) -> dict:
    """Batch fetch for bookmark group-list cards (`link.group.<slug>`)."""
    config = load(LINKS)
    groups = config["groups"]
    out: dict[str, dict] = {}
    for spec in specs:
        idx = (spec.get("params") or {}).get("group_index")
        if not isinstance(idx, int) or idx < 0 or idx >= len(groups):
            out[spec["id"]] = err(tr("entries.err.no_such", id=spec["id"]),
                                  tr("entries.err.no_such_hint", kind="links"))
            continue
        entries = groups[idx].get("entries") or []
        detail: list[dict[str, str]] = []
        for entry in entries[:DETAIL_LIMIT]:
            row: dict[str, str] = {"text": entry["title"]}
            if entry.get("href"):
                row["href"] = entry["href"]
            icon = (entry.get("icon") or "").strip()
            if icon.startswith(("data:", "http://", "https://")):
                row["icon"] = icon
            elif entry.get("href"):
                row["icon"] = f"/api/links/favicon/{entry['id']}"
            detail.append(row)
        out[spec["id"]] = ok(tr("links.group.count", count=len(entries)),
                            status="ok", detail=detail)
    return out


_FAVICON_LINK_RE = re.compile(
    r"<link\b[^>]*?\brel=[\"'][^\"']*\bicon\b[^\"']*[\"'][^>]*?>",
    re.IGNORECASE,
)
_FAVICON_HREF_RE = re.compile(r"\bhref=[\"']([^\"']+)[\"']", re.IGNORECASE)
_FAVICON_MAX_BYTES = 256 * 1024
_FAVICON_TTL = 7 * 86400


def _guess_favicon_mime(url: str, raw_ctype: str) -> str:
    ctype = (raw_ctype or "").split(";")[0].strip().lower()
    if ctype.startswith("image/"):
        return ctype
    low = url.lower().split("?", 1)[0]
    if low.endswith(".svg"):
        return "image/svg+xml"
    if low.endswith(".png"):
        return "image/png"
    if low.endswith(".webp"):
        return "image/webp"
    if low.endswith(".gif"):
        return "image/gif"
    if low.endswith(".jpg") or low.endswith(".jpeg"):
        return "image/jpeg"
    if low.endswith(".ico"):
        return "image/x-icon"
    return "image/x-icon"


def _fetch_image_bytes(url: str) -> tuple[bytes, str] | None:
    try:
        resp = session().get(url, timeout=4.0, allow_redirects=True)
    except Exception:  # noqa: BLE001
        return None
    if resp.status_code != 200 or not resp.content or len(resp.content) > _FAVICON_MAX_BYTES:
        return None
    ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
    if ctype.startswith(("text/html", "application/json", "text/plain")):
        return None
    return resp.content, _guess_favicon_mime(resp.url or url, ctype)


def favicon_for_card(card_id: str) -> tuple[bytes, str] | None:
    """Fetch and cache the favicon for a single bookmark entry (`(bytes, mime)` or `None`)."""
    import base64
    import hashlib
    import json
    import time
    from urllib.parse import urljoin, urlsplit

    config = load(LINKS)
    card = next((c for c in flat_entries(config) if c["id"] == card_id), None)
    if card is None:
        return None
    icon = (card.get("icon") or "").strip()
    if icon.startswith("data:"):
        try:
            header, b64 = icon.split(",", 1)
            mime = header.split(":", 1)[1].split(";", 1)[0] or "image/png"
            return base64.b64decode(b64), mime
        except Exception:  # noqa: BLE001
            return None

    direct_url = icon if icon.startswith(("http://", "https://")) else ""
    href = (card.get("href") or "").strip()
    cache_key = direct_url or href
    if not cache_key.startswith(("http://", "https://")):
        return None

    cache_dir = base_dir() / "favicons"
    digest = hashlib.sha1(cache_key.encode("utf-8")).hexdigest()
    cache_file = cache_dir / f"{digest}.json"
    now = time.time()
    try:
        if cache_file.exists():
            cached = json.loads(cache_file.read_text(encoding="utf-8"))
            if now - float(cached.get("ts", 0)) < _FAVICON_TTL and cached.get("b64"):
                return base64.b64decode(cached["b64"]), str(cached.get("mime") or "image/x-icon")
    except Exception:  # noqa: BLE001
        pass

    found: tuple[bytes, str] | None = None
    if direct_url:
        found = _fetch_image_bytes(direct_url)
    else:
        candidates: list[str] = []
        try:
            page = session().get(href, timeout=4.0, allow_redirects=True)
            if page.status_code == 200 and "html" in (page.headers.get("content-type") or "").lower():
                head_html = page.text[:65536]
                for tag in _FAVICON_LINK_RE.findall(head_html):
                    m = _FAVICON_HREF_RE.search(tag)
                    if m:
                        candidates.append(urljoin(page.url or href, m.group(1).strip()))
        except Exception:  # noqa: BLE001
            pass
        parts = urlsplit(href)
        if parts.scheme and parts.netloc:
            candidates.append(f"{parts.scheme}://{parts.netloc}/favicon.ico")
        for cand in candidates:
            found = _fetch_image_bytes(cand)
            if found is not None:
                break

    if found is not None:
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            payload = {
                "ts": now,
                "mime": found[1],
                "b64": base64.b64encode(found[0]).decode("ascii"),
            }
            cache_file.write_text(json.dumps(payload), encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    return found


# --------------------------------------------------------------- write side


def _group_node(doc: Any, group: str, kind: Kind) -> Any:
    from ruamel.yaml.comments import CommentedMap

    if not isinstance(doc, list):
        raise ToolError(tr("entries.err.file_shape"),
                        hint=tr("entries.err.file_shape_hint", file=kind.file_name))
    for item in doc:
        if isinstance(item, dict) and group in item:
            return item
    node = CommentedMap()
    node[group or tr("entries.warn.unnamed_group")] = seq([])
    doc.append(node)
    return node


def save(kind: Kind, body: dict[str, Any]) -> dict[str, Any]:
    """Upsert one entry by id, writing homepage's shape back (comments preserved)."""
    raw = dict(body or {})
    title = _str(raw.get("title"), TITLE_LIMIT) or _str(raw.get("id"), TITLE_LIMIT)
    if not title:
        raise ToolError(tr("entries.err.invalid"), hint=tr("entries.err.invalid_hint", kind=kind.key))
    cid = _str(raw.get("id"), 48).lower() or slugify(title)
    if not SLUG_ID_RE.match(cid):
        raise ToolError(tr("entries.err.bad_id", id=repr(cid)),
                        hint=tr("entries.err.bad_id_hint"))
    props: dict[str, Any] = {"id": cid}
    for key, limit in (("href", 500), ("description", DESC_LIMIT), ("icon", 200),
                       ("abbr", 4), ("ping", 500), ("siteMonitor", 500)):
        value = _str(raw.get(key), limit)
        if value:
            props[key] = value
    if isinstance(raw.get("widget"), dict):
        props["widget"] = raw["widget"]
    if raw.get("enabled") is False:
        props["enabled"] = False
    group = _str(raw.get("group"), GROUP_LIMIT)

    path = config_file(kind)
    doc, _warnings = read_doc(path)
    from ruamel.yaml.comments import CommentedMap

    if doc is None:
        from ._yaml_io import seq as new_seq

        doc = new_seq([])
    target = _group_node(doc, group, kind)
    entries = target.get(group or tr("entries.warn.unnamed_group"))
    if not isinstance(entries, list):
        entries = seq([])
        target[group or tr("entries.warn.unnamed_group")] = entries

    # **Merge, never replace.** An entry carries more than this function understands (a widget's
    # `highlight` rules, `hideErrors`, `node`, …); writing a fresh node from the payload wiped all of
    # that — and a partial API call (`{id, title, enabled}`) wiped the whole entry.
    fields = ("href", "description", "icon", "abbr", "ping", "siteMonitor")
    replaced = False
    for index, existing in enumerate(list(entries)):
        if not isinstance(existing, dict):
            continue
        for label, props in existing.items():
            existing_id = _str(props.get("id"), 48) if isinstance(props, dict) else ""
            if not (existing_id == cid or (not existing_id and slugify(str(label)) == cid)):
                continue
            node = props if isinstance(props, CommentedMap) else CommentedMap(props or {})
            node["id"] = cid
            for key in fields:
                value = _str(raw.get(key), 500)
                if value:
                    node[key] = value
                elif key in raw:  # an explicit empty string clears the field
                    node.pop(key, None)
            if isinstance(raw.get("widget"), dict):
                node["widget"] = raw["widget"]
            elif "widget" in raw and not raw["widget"]:
                node.pop("widget", None)
            if raw.get("enabled") is False:
                node["enabled"] = False
            elif "enabled" in raw:
                node.pop("enabled", None)
            entries[index] = CommentedMap({title: node})
            replaced = True
            break
        if replaced:
            break
    if not replaced:
        entries.append(CommentedMap({title: CommentedMap(props)}))
    write_atomic(path, dump(doc))
    return {"ok": True, "id": cid, "title": title, "group": group, "replaced": replaced,
            "path": str(path)}


def remove(kind: Kind, card_id: str) -> dict[str, Any]:
    if not SLUG_ID_RE.match(card_id or ""):
        raise ToolError(tr("entries.err.bad_id", id=repr(card_id)), hint=tr("entries.err.bad_id_hint"))
    path = config_file(kind)
    doc, _warnings = read_doc(path)
    removed = False
    if isinstance(doc, list):
        for group in doc:
            if not isinstance(group, dict):
                continue
            for name, entries in list(group.items()):
                if not isinstance(entries, list):
                    continue
                for index, existing in enumerate(list(entries)):
                    if not isinstance(existing, dict):
                        continue
                    for label, props in existing.items():
                        existing_id = _str(props.get("id"), 48) if isinstance(props, dict) else ""
                        if existing_id == card_id or slugify(str(label)) == card_id:
                            del entries[index]
                            removed = True
                            break
                    if removed:
                        break
        if removed:
            write_atomic(path, dump(doc))
    return {"ok": True, "id": card_id, "removed": removed}


def status_text(kind: Kind) -> str:
    config = load(kind)
    return tr("entries.status", count=len(flat_entries(config)), groups=len(config["groups"]))

#!/usr/bin/env bash
#
# 验收 Python 后端：起它、打真实接口、核对「工具没被静默丢掉」，并量启动耗时。
#
#   ./packaging/verify-backend.sh                 # 用源码树（uv run ihub）
#   ./packaging/verify-backend.sh /path/to/ihub   # 用指定 ihub 可执行文件（例如 uv tool 装的）
#   IHUB_BACKEND_CMD="ihub" ./packaging/verify-backend.sh   # 自定义启动命令
#
# 这个脚本是**必须**的：白屏/空工具清单这类故障，进程照常起、/api/health 照常 200，
# 只有 /api/tools 会静默变成空数组、所有适配器路由 404 —— 不主动断言就发现不了。
#
# 端口用随机空闲端口，不会碰开发机上常驻的 8790 后端。
set -euo pipefail
export IHUB_LANG="${IHUB_LANG:-zh-CN}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
REPORT="$REPO_ROOT/build/backend-verify.json"
RUN_LOG="$REPO_ROOT/build/backend-verify-run.log"
PID_FILE="$REPO_ROOT/build/backend-verify.pid"
# 验收用的临时配置根：后端读的 `settings.json` 就是 shell 那份（同一个 IHUB_CONFIG_DIR），
# 这里造一份只属于验收的配置，绝不碰用户真实的 ~/.ihub。
VERIFY_CONFIG="$REPO_ROOT/build/verify-config"
# 「库里的胶囊」（capsules_dir 扫目录）验收用的临时目录 + 一个「目录外」文件（symlink 逃逸对照）
VERIFY_APPS="$REPO_ROOT/build/verify-apps"
VERIFY_OUTSIDE="$REPO_ROOT/build/verify-apps-outside"
VERIFY_ENV="$VERIFY_CONFIG/.env"

# 启动命令：显式参数 > IHUB_BACKEND_CMD > 源码树的 `uv run ihub`。
# 注意这里是数组，`ihub gui ...` 与 `uv run ihub gui ...` 都能用。
if [ $# -ge 1 ]; then
  BACKEND_CMD=("$1")
elif [ -n "${IHUB_BACKEND_CMD:-}" ]; then
  read -r -a BACKEND_CMD <<< "$IHUB_BACKEND_CMD"
else
  BACKEND_CMD=(uv run ihub)
fi

cleanup_all() {
  [ -n "$STARTED_PID" ] && kill "$STARTED_PID" 2>/dev/null || true
  return 0
}

trap cleanup_all EXIT

PY="$REPO_ROOT/build/venv/bin/python"
[ -x "$PY" ] || PY="$(command -v python3)"
[ -n "$PY" ] || { echo "找不到 python3" >&2; exit 1; }

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m %s\n' "$*" >&2; exit 1; }

# 缺外部依赖而跳过的段落：结尾必须报出来，不能假装全绿
SKIPPED=0
skip_section() { printf '\033[33mSKIP\033[0m %s\n' "$*"; SKIPPED=$((SKIPPED + 1)); }

mkdir -p "$REPO_ROOT/build"

say "后端自检"
command -v "${BACKEND_CMD[0]}" >/dev/null 2>&1 || fail "找不到启动命令 ${BACKEND_CMD[*]}"
"${BACKEND_CMD[@]}" --version >/dev/null 2>&1 || fail "启动命令不可用：${BACKEND_CMD[*]}（先 uv sync 或 uv tool install .）"
echo "命令：${BACKEND_CMD[*]}"
echo "版本：$("${BACKEND_CMD[@]}" --version 2>/dev/null || echo unknown)"

PORT=$("$PY" -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')

# 起后端 → 等 /api/health 200 → 把耗时写进全局 READY_SECONDS。
# 注意：**不能**用 $(...) 捕获本函数，那样 STARTED_PID 会留在子 shell 里，
# 上一轮进程就永远关不掉，第二轮会「0.02s 就绪」（其实在量第一个进程）。
READY_SECONDS=""
STARTED_PID=""
# 默认关掉系统胶囊层（本脚本的胶囊断言用自己造的临时目录，结果才确定）；
# 「内置胶囊层」那一相会把它切空 → 退回仓库/包自带的 capsules。
SYSTEM_CAPS_DIR="/nonexistent"

start_and_wait() {
  local label="$1" pid t0 t1
  if curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    echo "端口 ${PORT} 上已有服务应答（${label}）—— 上一轮进程没清干净" >&2
    return 1
  fi
  : > "$RUN_LOG"
  # 在子 shell 里起进程（不是主 shell 的 job），这样 kill 它时不会往 stderr 喷
  # "Terminated: 15" 这种 job control 噪音；pid 经文件回传。
  # 信息墙会往 <配置根>/dashboard/snapshots.jsonl 落快照：验收跑一次性测试，
  # 换成 build/ 下的临时根，别动用户真实的 ~/.ihub（同 scripts/smoke_dashboard.py）。
  ( IHUB_PORT="$PORT" IHUB_DASHBOARD_DIR="$REPO_ROOT/build/verify-dashboard" \
      IHUB_CONFIG_DIR="$VERIFY_CONFIG" IHUB_SYSTEM_CAPSULES_DIR="${SYSTEM_CAPS_DIR}" \
      "${BACKEND_CMD[@]}" gui --no-open --port "$PORT" >>"$RUN_LOG" 2>&1 & echo $! > "$PID_FILE" )
  pid="$(cat "$PID_FILE")"
  STARTED_PID="$pid"
  t0=$(date +%s.%N)
  for _ in $(seq 1 200); do
    if curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
      t1=$(date +%s.%N)
      READY_SECONDS=$(awk -v a="$t0" -v b="$t1" 'BEGIN{printf "%.2f", b-a}')
      return 0
    fi
    kill -0 "$pid" 2>/dev/null || { echo "后端进程在就绪前退出（${label}），日志：" >&2; cat "$RUN_LOG" >&2; return 1; }
    sleep 0.1
  done
  echo "等待 /api/health 超时（20s，${label}），日志：" >&2; cat "$RUN_LOG" >&2; return 1
}

stop_backend() {
  [ -n "$STARTED_PID" ] || return 0
  kill "$STARTED_PID" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$STARTED_PID" 2>/dev/null || break; sleep 0.1; done
  kill -9 "$STARTED_PID" 2>/dev/null || true
  STARTED_PID=""
  # 等端口真的安静下来，否则下一轮量到的是别人
  for _ in $(seq 1 50); do
    curl -sf "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 || return 0
    sleep 0.1
  done
  echo "端口 ${PORT} 上的后端没停下来" >&2; return 1
}

say "0/5 造临时配置：库里的应用"
rm -rf "$VERIFY_CONFIG" "$VERIFY_APPS" "$VERIFY_OUTSIDE"
mkdir -p "$VERIFY_CONFIG" "$VERIFY_APPS/子目录" "$VERIFY_APPS/看板" "$VERIFY_APPS/拼音" "$VERIFY_OUTSIDE"

# 「库里的应用」：只要文件在目录里就算一个应用（没有导入、没有清单）。
# 顺带放一条 symlink 指到目录外 —— 它**不该**被列出来、也不该被写（列出来等于开后门）。
# 四种布局各造一个 —— 它们对应后端那套「后缀补全 + 目录首页识别」：
#   顶层单文件 panel.html / 目录首页 看板/index.html / 目录名同名文件 拼音/拼音.html / 深一层 子目录/nested.html
# 书签式元数据（title / icon / description）：像浏览器收藏夹那样从 <head> 抠名字和图标。
# panel.html 带全套；看板/index.html 故意什么都不写 —— 该如实给空串，显示层自己回落文件名。
printf '<!doctype html>\n<html><head><title>验收面板</title><meta name="description" content="验收用面板描述"><link rel="icon" href="data:image/png;base64,iVBORw0KGgo="></head><body><h1>面板验收</h1></body></html>\n' > "$VERIFY_APPS/panel.html"
printf '<!doctype html>\n<html><body><h1>目录首页</h1></body></html>\n' > "$VERIFY_APPS/看板/index.html"
printf '<!doctype html>\n<html><body><h1>拼音注音</h1></body></html>\n' > "$VERIFY_APPS/拼音/拼音.html"
printf '<!doctype html>\n<html><body><h1>子目录</h1></body></html>\n' > "$VERIFY_APPS/子目录/nested.html"
printf '<!doctype html>\n<html><body><h1>不该被看到的</h1></body></html>\n' > "$VERIFY_OUTSIDE/secret.html"
ln -sf "$VERIFY_OUTSIDE/secret.html" "$VERIFY_APPS/escape.html"

printf 'IHUB_TOKEN=test-token\n' > "$VERIFY_ENV"
"$PY" - "$VERIFY_CONFIG" "$VERIFY_APPS" <<'PY'
import json, sys
cfg, apps = sys.argv[1], sys.argv[2]
with open(f"{cfg}/settings.json", "w", encoding="utf-8") as fh:
    json.dump({
        "capsules_dir": apps,
    }, fh, ensure_ascii=False, indent=2)
PY
echo "临时应用目录：${VERIFY_APPS}（顶层单文件 + 目录首页 + 目录名同名文件 + 深一层 + 一条 symlink 逃逸对照）"

say "1/5 首次启动（新进程第一次跑）"
start_and_wait cold || { stop_backend || true; fail "首次启动失败"; }
COLD="$READY_SECONDS"
echo "就绪耗时：${COLD}s（端口 ${PORT}）"

say "2/5 接口断言（工具数 + 真实数据）"
export REQ_TIMES="$REPO_ROOT/build/backend-req-times.json"
# widget 预设：Proxmox 走 API Token（用户名 + 密钥合成一个 Authorization 头），`node` 可省略。
# 纯函数、不联网 —— 钉住的是**配置脱糖**，不是 PVE 本身。用 `uv run` 跑：这段要 import
# `_cards`，它依赖 ruamel（验收脚本的 $PY 是精简 venv，没有这个依赖）。
say "widget 预设（Proxmox 的 token 头）"
uv run python - <<'PY' || { stop_backend; fail "widget 预设断言未通过"; }
from ihub.server.adapters import _cards as _cards

_w: list[str] = []
_px = _cards._widget(
    {"type": "proxmox", "url": "https://192.168.1.140:8006",
     "username": "root@pam!homepage", "password": "SECRET", "node": "beelink"}, _w, "Proxmox")
assert _px is not None, "proxmox 仍是未知 widget 类型"
assert not _w, f"proxmox 不该有警告：{_w}"
assert _px["url"] == "https://192.168.1.140:8006/api2/json/cluster/resources", _px["url"]
assert _px["headers"]["Authorization"] == "PVEAPIToken=root@pam!homepage=SECRET", _px["headers"]
assert _px["auth"] is None, "token 认证不该再送 basic auth"
assert _px["node"] == "beelink" and _px["transform"] == "proxmox", _px
assert [m["field"] for m in _px["mappings"]] == ["agg.vms", "agg.cts", "agg.cpu", "agg.mem"], \
    [m["field"] for m in _px["mappings"]]
assert _px["insecure"] is True, "PVE 默认自签证书：预设应当跳过 TLS 校验"
assert _cards._widget({"type": "proxmox", "url": "https://h:8006", "username": "u!t",
                       "password": "p", "insecureTLS": False}, [], "P")["insecure"] is False, \
    "insecureTLS: false 应当覆盖预设"
# 汇总：cluster/resources 一份就够，四个数由纯函数算（虚拟机/容器各是「运行 / 总数」，节点取内存占比）
_agg = _cards._proxmox_agg({"data": [
    {"type": "node", "node": "beelink", "cpu": 0.02, "mem": 100, "maxmem": 400},
    {"type": "qemu", "status": "running"}, {"type": "qemu", "status": "running"},
    {"type": "qemu", "status": "stopped"}, {"type": "lxc", "status": "running"},
]}, {"node": "beelink"})
assert _agg == {"vms": "2 / 3", "cts": "1 / 1", "cpu": 0.02, "mem": 0.25}, _agg
# 没写 node → 取响应里第一台节点；一台都没有时不能抛，只给空数（卡片照常画）
assert _cards._proxmox_agg({"data": [{"type": "node", "node": "other", "cpu": 0}]}, {})["cpu"] == 0
assert _cards._proxmox_agg({"data": []}, {"node": "beelink"}) == {
    "vms": "0 / 0", "cts": "0 / 0", "cpu": None, "mem": None}
assert _cards._proxmox_agg({"error": "nope"}, {})["vms"] == "0 / 0", "非预期响应也不能炸"
# `${VAR}` 是**取数时**才展开的占位符，解析阶段不能据此报「这不是 token id」
_w3: list[str] = []
_cards._widget({"type": "proxmox", "url": "https://h:8006",
                "username": "${SERVICES_PROXMOX_USERNAME}", "password": "p"}, _w3, "Proxmox")
assert not _w3, f"占位符不该告警：{_w3}"
# 直接写用户名（没有 !tokenid）→ 明确告警，而不是让卡片红着报 401
_w4: list[str] = []
_cards._widget({"type": "proxmox", "url": "https://h:8006",
                "username": "root@pam", "password": "p"}, _w4, "Proxmox")
assert any("token" in w.lower() for w in _w4), f"裸用户名应当告警：{_w4}"

# 趋势只属于「本身就是一个时间序列」的卡：homepage 那种服务/书签卡（svc.* / link.*）不进序列，
# 哪怕它的第一个数字能解析（虚拟机 3/4、查询量、毫秒延迟是读数，不是曲线）。
# 自己造一份快照文件（并只在这一段里替换取文件的方式），不碰正在跑的后端的快照。
import json as _json, tempfile as _tempfile
from pathlib import Path as _P
from ihub.server.adapters import _dashboard_sources as _ds
_snap = _P(_tempfile.mkdtemp(prefix="ihub-hist-")) / "snapshots.jsonl"
_records = [
    {"id": f"sn_2026010{i + 1}T000000", "captured_at": f"2026-01-0{i + 1}T00:00:00+00:00",
     "cells": [
         {"id": "vitals.cpu", "blocks": [{"label": "CPU", "value": f"{cpu}%"}]},
         {"id": "svc.proxmox", "blocks": [{"label": "CPU", "value": f"{cpu}%"}]},
         {"id": "link.github", "summary": str(cpu)},
     ]}
    for i, cpu in enumerate((10, 20, 30))
]
_snap.write_text("\n".join(_json.dumps(r) for r in _records) + "\n", encoding="utf-8")
_orig_snapshot_file = _ds.snapshot_file
_ds.snapshot_file = lambda: _snap
try:
    _series = _ds.history_series(48)
finally:
    _ds.snapshot_file = _orig_snapshot_file
assert "vitals.cpu" in _series, f"普通格该有曲线：{list(_series)}"
assert "svc.proxmox" not in _series and "link.github" not in _series, \
    f"服务/书签卡不该画曲线：{list(_series)}"

# Traefik / AdGuard：homepage 那几张卡的数字口径（路由/服务/中间件；查询/拦截/已过滤/毫秒延迟）
_tj = _cards._widget({"type": "traefik", "url": "https://t"}, [], "Traefik")
assert [m["field"] for m in _tj["mappings"]] == [
    "http.routers.total", "http.services.total", "http.middlewares.total"], \
    [m["field"] for m in _tj["mappings"]]
_ad = _cards._widget({"type": "adguard", "url": "https://a"}, [], "AdGuard")
assert _ad["transform"] == "adguard", _ad
assert [m["field"] for m in _ad["mappings"]][-2:] == ["agg.filtered", "agg.latency_ms"], \
    [m["field"] for m in _ad["mappings"]]
_agg = _cards._adguard_agg({
    "num_replaced_safebrowsing": 2, "num_replaced_parental": 3, "num_replaced_safesearch": 4,
    "avg_processing_time": 0.0008}, {})
assert _agg["filtered"] == 9 and abs(_agg["latency_ms"] - 0.8) < 1e-9, _agg
assert _cards._adguard_agg({"avg_processing_time": None}, {}) == {
    "filtered": None, "latency_ms": None}, "缺字段时不能抛"

# 天气与股价：两个**开箱可用**的预设（免 key），字段路径必须对得上真实接口的结构
# 插件也能动态出卡：plugin.py 的 TOOL_META 可以给一个 `tiles` 生产函数（和核心适配器的
# `cron.<job>` / `rss.<feed>` 同一种写法），`plugin.json` 是 JSON，只能给静态列表。
import types as _types
from pathlib import Path as _Path
from ihub.server.adapters import _plugin_loader as _pl
_manifest = {"id": "demo", "name": "@name", "icon": "x", "description": "@description",
             "trust": "full"}
_producer = lambda: []
_mod = _types.SimpleNamespace()
_merged = _pl._merge(_manifest, _mod, _Path("/tmp/demo"), {"tiles": _producer})
assert _merged["presentation"]["tiles"] is _producer, "plugin.py 的 tiles 生产函数应当被采纳"
_static = _pl._merge({**_manifest, "presentation": {"tiles": [{"id": "a"}]}}, _mod,
                     _Path("/tmp/demo"), {})
assert isinstance(_static["presentation"]["tiles"], list), "没有生产函数时保留 manifest 的静态列表"

from ihub.i18n import set_lang as _set_lang
_set_lang("zh-CN")  # 下面按中文断言 label，先把语言钉住（不依赖脚本的 IHUB_LANG）
_wx = _cards._widget({"type": "openmeteo", "lat": "31.23", "lon": "121.47"}, [], "Weather")
assert _wx["url"].startswith("https://api.open-meteo.com/v1/forecast"), _wx["url"]
assert "timezone=auto" in _wx["url"], "天气必须按坐标推断时区，否则「今日高/低」跨时区差一天"
assert [m["label"] for m in _wx["mappings"]] == ["温度", "最高", "最低", "湿度"], \
    [m["label"] for m in _wx["mappings"]]
assert "daily.temperature_2m_max.0" in [m["field"] for m in _wx["mappings"]], "今日最高取自 daily 数组第 0 项"
_st = _cards._widget({"type": "stocks", "symbol": "600519.SS"}, [], "Moutai")
assert _st["url"].endswith("/v8/finance/chart/600519.SS?interval=1d&range=1d"), _st["url"]
assert _st["headers"].get("User-Agent", "").startswith("Mozilla"), "Yahoo 会拒默认 UA"
assert _st["mappings"][0]["field"] == "chart.result.0.meta.regularMarketPrice", \
    _st["mappings"][0]["field"]
# customapi：条目自己的 mappings 覆盖预设（这就是「任意 JSON GET」的入口）
_cu = _cards._widget({"type": "customapi", "url": "https://x/api",
                      "headers": {"Authorization": "Bearer t"},
                      "mappings": [{"field": "a.b", "label": "自定义", "format": "bytes"}]}, [], "Custom")
assert _cu["mappings"][0]["label"] == "自定义", "用户自己的 label 不该被改写"
assert _cu["headers"]["Authorization"] == "Bearer t", _cu["headers"]
# 预设 label 现在是 `@labels.*` 键：英文界面解析成英文，中文界面解析成中文。
# 钉的是**预设在用的键**（proxmox 的 memory/vms/containers、traefik 的 routers）——
# 早先这里还断言了一个 `@labels.uptime`，那个键任何预设都不用、目录里也不存在，于是
# tr_at 原样把 `labels.uptime` 吐回来，这一条一直红。
from ihub.i18n import set_lang, tr_at
set_lang("en")
assert tr_at("@labels.memory") == "Memory" and tr_at("@labels.routers") == "Routers", \
    [tr_at("@labels.memory"), tr_at("@labels.routers")]
assert tr_at("@labels.vms") == "VMs" and tr_at("@labels.containers") == "Containers", \
    [tr_at("@labels.vms"), tr_at("@labels.containers")]
set_lang("zh-CN")
assert tr_at("@labels.memory") == "内存", "中文下应当解析成中文"
# 用户自己写的 label 不是 `@key`，必须原样返回（用户内容不翻译）
assert tr_at("服务") == "服务", "非 @key 的文本不该被改写"
print("PASS widget 预设：proxmox 解析成 token 头 + cluster/resources 的四个汇总字段、"
      "traefik 的路由/服务/中间件、adguard 的过滤合计与毫秒延迟、"
      "自签证书默认跳过校验且可被 insecureTLS 覆盖、占位符不误报、"
      "天气/股价两个免 key 预设的 URL 与字段路径、customapi 覆盖、插件也能动态出卡、"
      "预设 label 在英文下翻译（中文原样）")

PY

# 插件面板的源是 `<id>.plugins.localhost`，macOS 把它解析成 ::1 与 127.0.0.1 **两个**地址；Chromium
# 会从 ::1 回落到 IPv4，WebKit（桌面壳的 WKWebView、Safari）不会。GUI 必须在 IPv6 回环上也有人应答
# （`ihub/server/_loopback6.py` 的字节转发），否则桌面端的面板 iframe 连请求都发不出来。
if curl -6 -s -m 3 -o /dev/null "http://[::1]:$PORT/api/health"; then
  echo "PASS /api/health 在 IPv6 回环 [::1]:$PORT 也应答（面板子域在 WebKit 上靠它）"
else
  echo "SKIP IPv6 回环不可用（本机不支持 ::1）——面板子域在 WKWebView 里会加载不出来"
fi

# `IHUB_CONFIG_DIR` 必须指到临时根：这一段里有几条断言**在进程内**调适配器函数（胶囊的
# MCP 面 `_mcp_write` 等），不设的话它们按真实 `~/.ihub` 解析，文件会写到用户库里、断言抓不到
# （实测：每次跑完 ~/.ihub/capsules/ 里多一个 mcp-face.html，而临时目录里什么都没有）。
IHUB_CONFIG_DIR="$VERIFY_CONFIG" "$PY" - "$PORT" "$VERIFY_APPS" "$VERIFY_OUTSIDE" "$VERIFY_CONFIG" <<'PY' || { stop_backend; fail "接口断言未通过"; }
import json, os, pathlib, sys, time, urllib.error, urllib.request

port = int(sys.argv[1])
base = f"http://127.0.0.1:{port}"
capsules_dir = sys.argv[2]
outside_dir = sys.argv[3]
cfg_root = sys.argv[4]
# 内置（= 核心插件）工具清单：随 wheel 分发（dashboard / scheduler / settings / capsules / commands 是内建能力型底座，不占工具条目）。
# 核心插件（随 wheel 分发）：httpjson, links, rss, services, vitals。rclone 已外置成插件，
# 它的接口/挂载/密码卫生由插件自己的验收覆盖（ihub-plugins 的 scripts/verify-host-load.py）。
EXPECTED = ["httpjson", "links", "rss", "services", "vitals"]
request_seconds = {}

def get(path):
    t0 = time.perf_counter()
    with urllib.request.urlopen(base + path, timeout=30) as resp:
        body = resp.read()
        request_seconds[path] = time.perf_counter() - t0
        return resp.status, body

def get_json(path):
    status, body = get(path)
    assert status == 200, f"{path} -> HTTP {status}"
    return json.loads(body)

tools = get_json("/api/tools")["tools"]
ids = [t["id"] for t in tools]
assert len(ids) == len(EXPECTED), f"/api/tools 只有 {len(ids)} 个工具：{ids}（期望 {EXPECTED}）—— 多半是 wheel 里漏了 ihub/server/adapters 或配置根混进了插件"
assert sorted(ids) == EXPECTED, f"工具清单不符：{ids} != {EXPECTED}"
print(f"PASS /api/tools：{len(ids)} 个工具 {ids}")

# 非核心插件的路由不该出现在基线里：隔离配置根一个外置插件都没装。
for path in ("/api/zdic?q=%E4%BD%A0", "/api/gemini/status", "/api/chrome-doctor/report", "/api/memos/config"):
    try:
        get_json(path)
    except urllib.error.HTTPError as exc:
        assert exc.code == 404, f"{path} -> HTTP {exc.code}（应当 404：它是非核心插件提供的路由）"
        print(f"PASS {path.split('?')[0]}：404（非核心插件未装，符合预期）")
    else:
        raise AssertionError(f"{path} 竟然可用 —— 基线里混进了非核心插件")

sched = get_json("/api/scheduler/jobs")
assert sched["ok"] is True and isinstance(sched["jobs"], list), f"/api/scheduler/jobs 信封不对：{list(sched)}"
assert sched.get("started") is True, f"后端启动后调度线程应当已自动拉起：{sched}"
print(f"PASS /api/scheduler/jobs：内建调度机制可用且已自动拉起 jobs={len(sched['jobs'])}")

# 设置 → 插件页吃的是这份清单：核心条目的名字/说明是宿主自己的 `@key`
# （`@tools.links.name`），接口必须已解析——曾经原样返回，页面上就是那串字符。
inv = get_json("/api/plugin-inventory")
assert inv["ok"] is True and inv["plugins"], f"/api/plugin-inventory 信封不对：{list(inv)}"
unresolved = [(p["id"], field, p[field]) for p in inv["plugins"] for field in ("name", "description")
              if isinstance(p.get(field), str) and p[field].startswith("@")]
assert not unresolved, f"插件清单里有没解析的 @key（设置页会原样显示）：{unresolved}"
core_ids = {p["id"] for p in inv["plugins"] if p.get("kind") == "core"}
assert {"links", "vitals"} <= core_ids, f"核心插件不全：{sorted(core_ids)}"
assert "scheduler" not in core_ids, f"scheduler 已升级为内建机制，不该出现在核心插件清单：{sorted(core_ids)}"
print(f"PASS /api/plugin-inventory：{len(inv['plugins'])} 个插件（核心 {len(core_ids)}），"
      f"名字与说明都已解析（没有裸 @key）")

# 信息墙（dashboard 适配器）：后端必须带上它的 4 条只读路由与真实取数
wall = get_json("/api/dashboard/cells")
GATE = ("id", "title", "status", "summary", "updated_at", "href",
        "zone", "order", "enabled", "stale_after", "source")
assert wall["ok"] is True, f"/api/dashboard/cells 信封不对：{list(wall)}"
# 核心现在只有一个产格子的适配器：vitals，而它**只在 macOS 上支持**（`_vitals.supported()`，
# 下面每条读数都是 macOS 命令 / Mach 调用）。所以 Linux runner 上「零格」是正确结果，
# 不能拿「空格」当失败——那会让 CI（ubuntu）永远红，而 macOS 上这条断言才有意义。
import platform
ids = [c["id"] for c in wall["cells"]]
if platform.system() == "Darwin":
    assert ids, "/api/dashboard/cells 一个格子都没有 —— 适配器或配置没进来"
    # 非核心插件的格子**不在这里**：隔离配置根一个外置插件都没装。
    assert "vitals.cpu" in ids, f"核心插件 vitals.cpu 没在基线里：{ids}"
else:
    print(f"SKIP 格子清单：vitals 只在 macOS 上产格，本机 {platform.system()} 上零格是预期")
missing = [c.get("id") for c in wall["cells"] if any(k not in c for k in GATE)]
assert not missing, f"格子缺进屏字段：{missing}"
assert all(c["status"] in ("ok", "warn", "alert") for c in wall["cells"]), "三态枚举越界"
for cid in ("tasks.today", "projects.due"):
    assert cid not in ids, f"非核心插件的格子 {cid} 不应在基线里：{ids}"
# svc.* 现在是核心插件 services 产出的（services.yaml 为空时它一格都不产）；
# sync.* 仍然属于已移除的非核心插件，留着这条护栏。
stray = sorted(i for i in ids if i.startswith("sync."))
assert not stray, f"基线不该自带 sync.*（已移除的非核心插件）：{stray}"
print(f"PASS /api/dashboard/cells：{wall['total']} 格（top {wall['count']}），"
      f"11 个进屏字段口径一致、不含非核心插件产的格子，"
      f"next_refresh_in={wall.get('next_refresh_in')}s")

# ---- 运行期新增的格子必须**立刻**有数据，不能等它那个取数组的 TTL。
# 症状（实测 2026-12-09）：在 RSS 面板里加了一条订阅，面板立刻有 21 条，信息墙上的卡却写着
# 「还没拿到 xxx 的数据」——因为 rss 取数组刚在 11 秒前刷过（TTL 900s），新格子不在 last_attempt 里，
# 只能等那一轮结束（最多 15 分钟）。订阅 / JSON 卡片 / 服务条目都是这类动态产出的格子，
# 用户的心智是「我刚加了它，墙该显示它」。这里用本地 RSS 源复现，不碰外网。
import http.server as _http
import threading as _threading

_feed_xml = (b'<?xml version="1.0" encoding="UTF-8"?>'
             b'<rss version="2.0"><channel><title>verify feed</title>'
             b'<link>http://127.0.0.1/</link>'
             b'<item><title>first item</title><link>http://127.0.0.1/a</link></item>'
             b'<item><title>second item</title><link>http://127.0.0.1/b</link></item>'
             b'</channel></rss>')


class _FeedHandler(_http.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802 — http.server 的命名
        self.send_response(200)
        self.send_header("Content-Type", "application/rss+xml")
        self.end_headers()
        self.wfile.write(_feed_xml)

    def log_message(self, *args):
        pass


_feed_server = _http.HTTPServer(("127.0.0.1", 0), _FeedHandler)
_feed_url = f"http://127.0.0.1:{_feed_server.server_address[1]}/feed.xml"
_threading.Thread(target=_feed_server.serve_forever, daemon=True).start()


def _post(path, payload):
    req = urllib.request.Request(base + path, data=json.dumps(payload).encode(),
                                 method="POST", headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read())


def _rss_cell(feed_id):
    cells = {c["id"]: c for c in get_json("/api/dashboard/cells")["cells"]}
    return cells.get(f"rss.{feed_id}")


try:
    # ① 订阅先加进来：这一轮墙请求会替它取一次数（取数组刚刷过也不影响）
    _post("/api/rss/feeds", {"id": "verify-a", "url": _feed_url, "title": "verify-a", "limit": 4})
    cell_a = _rss_cell("verify-a") or {}
    assert cell_a.get("status") == "ok", (
        "新加的订阅该在下一轮墙请求里就有数据（不是等取数组 TTL 到期）："
        f"{cell_a.get('status')} / {cell_a.get('source_error')}")
    assert cell_a.get("summary", "").strip(), "新格子的 summary 不该是空的"
    # ② 再在运行期加一条：同样立刻有数据。PENDING_REFRESH_GAP 只拦「每次请求都换 id」的病态产出者，
    #    两条订阅之间睡过去，避免测到那条护栏本身。
    time.sleep(11)
    _post("/api/rss/feeds", {"id": "verify-b", "url": f"{_feed_url}?b=1", "title": "verify-b",
                             "limit": 4})
    cell_b = _rss_cell("verify-b") or {}
    assert cell_b.get("status") == "ok", (
        f"运行期新增的订阅也该立刻有数据：{cell_b.get('status')} / {cell_b.get('source_error')}")
    print("PASS /api/dashboard/cells：运行期新增的格子立刻有数据（不等取数组 TTL）")
finally:
    # 收摊：这两条订阅是测试造出来的，后面的断言还在比对「格子清单没变」
    for _fid in ("verify-a", "verify-b"):
        try:
            urllib.request.urlopen(urllib.request.Request(
                f"{base}/api/rss/feeds/{_fid}", method="DELETE"), timeout=30).close()
        except Exception:
            pass
    assert not [c["id"] for c in get_json("/api/dashboard/cells")["cells"]
                if c["id"].startswith("rss.")], "测试订阅该已删干净（格子清单要回到基线）"
    _feed_server.shutdown()

# 信息墙的呈现配置是**文件**（wall.yaml + wall.layout.json，File over app），不是接口里的状态：
# 读一次就把带注释的模板建出来；写回去要真落进两个文件；陈旧 base_version 时 YAML 那半留给文件；
# 坏 YAML 只降级 + 给警告，不能让墙打不开。
def post_wall(payload):
    """`call()` 在这个脚本里定义得晚，这里用一次自包含的 POST。"""
    req = urllib.request.Request(
        base + "/api/dashboard/wall", data=json.dumps(payload).encode(),
        method="POST", headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.status, json.loads(resp.read())

wall_cfg = get_json("/api/dashboard/wall")
assert wall_cfg["ok"] is True and wall_cfg["version"], f"/api/dashboard/wall 信封不对：{list(wall_cfg)}"
yaml_path = pathlib.Path(wall_cfg["paths"]["yaml"])
layout_path = pathlib.Path(wall_cfg["paths"]["layout"])
assert yaml_path.exists(), f"读一次就该把 wall.yaml 建出来：{yaml_path}"
assert "# ihub wall config" in yaml_path.read_text(encoding="utf-8"), "wall.yaml 该带注释模板"
assert wall_cfg["config"]["theme"] in ("dark", "light"), wall_cfg["config"]
assert wall_cfg["config"]["skin"] == "ihub", f"出厂配色该是苔绿：{wall_cfg['config'].get('skin')}"
saved_body = {
    "base_version": wall_cfg["version"],
    "config": {
        **wall_cfg["config"], "theme": "light", "skin": "cyber", "packing": "free",
        "sizes": {"vitals.cpu": "lg"}, "hidden": ["vitals.cpu"],
        "layout": {"vitals.cpu": {"page": 0, "x": 6, "y": 0, "w": 6, "h": 4}},
    },
}
status, saved = post_wall(saved_body)
assert status == 200, f"POST /api/dashboard/wall -> HTTP {status}"
yaml_text = yaml_path.read_text(encoding="utf-8")
assert "theme: light" in yaml_text and "packing: free" in yaml_text, yaml_text
assert "skin: cyber" in yaml_text, f"配色该和明暗一起写进 wall.yaml：{yaml_text}"
assert saved["config"]["skin"] == "cyber", saved["config"].get("skin")
assert saved["config"]["sizes"] == {"vitals.cpu": "lg"}, saved["config"]["sizes"]
assert saved["config"]["hidden"] == ["vitals.cpu"], saved["config"]["hidden"]
assert layout_path.exists(), f"拖拽坐标该写进 wall.layout.json：{layout_path}"
assert json.loads(layout_path.read_text(encoding="utf-8"))["layout"]["vitals.cpu"]["x"] == 6
assert saved["version"] != wall_cfg["version"], "写回后 version 应当变（页面靠它热重载）"
assert get_json("/api/dashboard/wall")["config"] == saved["config"], "写进去的值该原样读回来"
# 陈旧 base_version：YAML 那半留给文件（手改优先），布局那半照写
status, kept = post_wall({
    "base_version": "stale",
    "config": {**saved["config"], "theme": "dark", "skin": "sublucis"},
})
assert status == 200, f"陈旧 base_version 不该报错：HTTP {status}"
assert kept["config"]["theme"] == "light", f"陈旧 base_version 时文件该赢：{kept['config']['theme']}"
assert kept["config"]["skin"] == "cyber", f"陈旧 base_version 时配色也该由文件赢：{kept['config']['skin']}"
assert kept["warnings"], "陈旧 base_version 该带一条说明"
# 坏 YAML：降级 + 警告（墙要还能开）
broken_yaml = yaml_path.read_text(encoding="utf-8")
yaml_path.write_text("appearance: [oops\n", encoding="utf-8")
broken = get_json("/api/dashboard/wall")
assert broken["warnings"], "坏 wall.yaml 该给 warnings"
assert broken["config"]["theme"] == "dark", f"坏文件该回默认值：{broken['config']['theme']}"
# 这里钉的是「墙的呈现配置坏了，取数接口照常」——所以比的是**同一批格子**（和写坏之前一致），
# 不是「非空」：Linux 上核心本来就不产格（vitals 是 macOS-only）。
assert sorted(c["id"] for c in get_json("/api/dashboard/cells")["cells"]) == sorted(ids), \
    "坏 wall.yaml 不该影响格子接口（格子清单变了）"
yaml_path.write_text(broken_yaml, encoding="utf-8")
# 未知 skin 只警告、不炸墙：配色挑错是手改文件里最容易犯的错，墙本身不该因此打不开
clean_yaml = yaml_path.read_text(encoding="utf-8")
yaml_path.write_text(clean_yaml.replace("skin: cyber", "skin: nope"), encoding="utf-8")
bad_skin = get_json("/api/dashboard/wall")
assert bad_skin["config"]["skin"] == "ihub", f"未知配色该回苔绿：{bad_skin['config'].get('skin')}"
assert any("appearance.skin" in w for w in bad_skin["warnings"]), bad_skin["warnings"]
yaml_path.write_text(clean_yaml, encoding="utf-8")
print(f"PASS /api/dashboard/wall：读一次建模板、写回落两个文件（yaml 存 theme/skin/packing/sizes/hidden，"
      f"json 存坐标）、陈旧 base_version 让文件赢、坏 YAML 只降级、未知 skin 只警告")

# 信息墙网页要能被浏览器直接打开：桌面端托盘菜单与面板墙头的「打开信息墙网页」入口
# 打开的就是 http://127.0.0.1:<port>/?view=wall（信息墙独立页），所以产物必须带 web/dist
# （随包分发在 ihub/web/dist）。静态托管只看路径，query 不影响 —— 两条入口 URL 一起断言，
# 将来谁改了入口忘了这里，先在这里红。
status, html = get("/")
assert status == 200, f"/ -> HTTP {status}：后端应当能直接服务信息墙网页（wheel 里缺 ihub/web/dist？）"
low = html.lower()
assert b"<!doctype html" in low, f"/ 返回的不是 HTML 页面：{html[:120]!r}"
assert b'id="root"' in html, f"/ 返回的不是 ihub 前端（缺 #root 挂载点）：{html[:120]!r}"
print(f"PASS /：信息墙网页可从浏览器打开（{len(html)} 字节）")

status, _ = get("/?view=wall")
assert status == 200, f"/?view=wall -> HTTP {status}"
print("PASS /?view=wall：信息墙独立页入口 200")

status, _ = get("/?tool=dashboard")
assert status == 200, f"/?tool=dashboard -> HTTP {status}"
print("PASS /?tool=dashboard：工作台深链 200")

status, _ = get("/settings")
assert status == 200, f"/settings -> HTTP {status}"
status, _ = get("/apps/vitals")
assert status == 200, f"/apps/vitals -> HTTP {status}"
print("PASS /settings & /apps/vitals：SPA 路径路由直达 200")

# 页面在 /capsules/*（人打开），JSON 列表在 /api/capsules（机器读）——两套命名空间刻意分开：
# 这批地址是给浏览器渲染的页面，不是接口。TiddlyWiki 那类单文件应用靠 OPTIONS 探到 DAV 头
# 才认为「服务器收 PUT」（否则退回「下载一份新文件」），靠 HEAD 取 ETag，PUT 认 If-Match。
import urllib.error
from urllib.parse import quote


def call(path, method="GET", data=None, headers=None):
    req = urllib.request.Request(base + path, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), exc.headers


# ---------------------------------------------------------------------------
# 「库里的胶囊」（/api/capsules 列表 + /capsules/* 页面，capsules_dir 扫目录）：文件放进去就出现，
# 不需要导入或清单。重点不是「能读到」，而是**地址规则**与**边界**：
# 后缀自动补全 / 目录首页识别 / 短地址可用；symlink 逃逸不算胶囊；只有 .html/.htm
# 与非点开头的路径可取；跨源写 403、过期 If-Match 412 —— 它写的是库里的文件。
listing = get_json("/api/capsules")
assert listing["ok"] is True, f"列表信封不对：{listing}"
assert listing["max_capsules"] == 200 and listing["max_bytes"] == 32 * 1024 * 1024, \
    f"上限要如实报出：{listing.get('max_capsules')} / {listing.get('max_bytes')}"
assert listing["capsules_dir"] == capsules_dir, f"列表该报出 capsules_dir：{listing.get('capsules_dir')!r}"
rel_paths = sorted(t["relpath"] for t in listing["capsules"])
assert rel_paths == ["panel.html", "子目录/nested.html", "拼音/拼音.html", "看板/index.html"], \
    f"capsules_dir 扫到的清单不对：{rel_paths}"
short = {t["relpath"]: t["url_path"] for t in listing["capsules"]}
assert short == {
    "panel.html": "panel",
    "看板/index.html": "看板/",   # 目录型应用的短地址带尾斜杠（相对 ./data/ 才不漂出文件夹）
    "拼音/拼音.html": "拼音",
    "子目录/nested.html": "子目录/nested",
}, f"短地址规则不对：{short}"
for entry in listing["capsules"]:
    assert entry["url"] == f"{base}/capsules/{quote(entry['url_path'])}", f"胶囊地址不对：{entry['url']}"
print(f"PASS /api/capsules 列表：{len(listing['capsules'])} 个 {rel_paths}；短地址 {list(short.values())}")

# 引导三态 + 一键创建（2026-11）：列表要如实报出用户层状态与推荐位置；
# ensure 负责「建目录 + 写配置」，界面据此做「使用推荐位置 / 创建这个目录」。
for field in ("configured", "problem", "problem_detail", "configured_path", "recommended_dir",
              "capsules_enabled", "capsules_dir_exists", "using_default", "default_capsules_dir"):
    assert field in listing, f"/api/capsules 缺引导字段 {field}：{list(listing)}"
assert listing["configured"] is True and listing["problem"] is None, \
    f"配好的临时目录该是正常态：configured={listing['configured']} problem={listing['problem']}"
assert listing["capsules_enabled"] is True and listing["using_default"] is False, \
    f"显式配了路径就不该报默认位置：{listing.get('capsules_enabled')} {listing.get('using_default')}"
_default_dir = os.path.abspath(os.path.expanduser(listing["recommended_dir"]))
assert _default_dir == os.path.join(cfg_root, "capsules"), \
    f"默认位置该是配置根下的 capsules：{listing['recommended_dir']!r}"
print(f"PASS 胶囊引导三态：configured=True problem=None enabled=True default={listing['recommended_dir']}")

# 指向一个不存在的路径 → problem=missing；ensure 建好之后 → problem 消失
# （先删干净：上一轮 ensure 建出来的目录会留在 build/ 里，不删就不是「不存在」了）
import shutil
_absent_dir = os.path.join(os.path.dirname(capsules_dir), "absent-capsules")
shutil.rmtree(_absent_dir, ignore_errors=True)
put_body = json.dumps({"key": "capsules_dir", "value": _absent_dir}).encode()
status, body, _headers = call("/api/settings", method="PUT", data=put_body, headers={"Content-Type": "application/json"})
assert status == 200, f"PUT /api/settings -> HTTP {status}"
absent = get_json("/api/capsules")
assert absent["problem"] == "missing" and absent["configured"] is False, \
    f"不存在的目录该报 missing：{absent.get('problem')!r}"
ensure_body = json.dumps({"path": absent["configured_path"]}).encode()
status, body, _headers = call("/api/capsules/ensure", method="POST", data=ensure_body, headers={"Content-Type": "application/json"})
assert status == 200, f"POST /api/capsules/ensure -> HTTP {status} {body[:120]!r}"
fixed = get_json("/api/capsules")
assert fixed["problem"] is None and fixed["configured"] is True, \
    f"ensure 之后该恢复正常：{fixed.get('problem')!r}"
print("PASS /api/capsules/ensure：missing → 一键创建 → 正常（写配置同一入口）")
# 还原成验收用的胶囊目录（后面的文件/沙盒断言都按这个目录跑）
restore = json.dumps({"key": "capsules_dir", "value": capsules_dir}).encode()
status, body, _headers = call("/api/settings", method="PUT", data=restore, headers={"Content-Type": "application/json"})
assert status == 200, f"还原 capsules_dir -> HTTP {status}"
assert get_json("/api/capsules")["problem"] is None, "还原后该恢复正常态"
shutil.rmtree(_absent_dir, ignore_errors=True)  # 不留脏目录给下一轮

# ---- 零配置（2026-11）：默认位置 = <配置根>/capsules，首次导入/保存时自动创建；
# 「关掉用户层」是 capsules_enabled 这个开关，不是把 capsules_dir 写成空串（空串 = 用默认位置，
# 因为空串是每一份历史配置的默认值，不能同时表示「关闭」）。
_cfg_file = os.path.join(cfg_root, "settings.json")
for pair in ({"capsules_enabled": False}, {"capsules_dir": ""}):
    status, body, _h = call("/api/settings", method="PUT",
                            data=json.dumps({"keys": pair}).encode(),
                            headers={"Content-Type": "application/json"})
    assert status == 200, f"写胶囊库开关失败 {pair}: HTTP {status} {body[:120]!r}"
off = get_json("/api/capsules")
assert off["problem"] == "disabled" and off["configured"] is False and off["capsules_enabled"] is False, \
    f"关掉的用户层该报 disabled：{off.get('problem')!r}"
assert off["capsules_dir"] == "" and off["using_default"] is True, \
    f"空串 = 默认位置（不是关闭）：{off.get('capsules_dir')!r} / using_default={off.get('using_default')}"
assert off["default_capsules_dir"].endswith("/capsules"), f"默认位置字段不对：{off.get('default_capsules_dir')!r}"
status, body, _h = call("/api/capsules/import", method="POST",
                        data=json.dumps({"filename": "while-off.html", "content": "<html></html>"}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 400, f"库关着的时候导入该 400（不许偷偷建库）：HTTP {status} {body[:120]!r}"
print("PASS 胶囊库开关：关掉 → problem=disabled、导入 400（不会偷偷建库、也不会把空串当关闭）")

# 打开（路径留空 = 默认位置）→ 目录还不存在也不算问题；首次导入才把它建出来
status, body, _h = call("/api/settings", method="PUT",
                        data=json.dumps({"keys": {"capsules_enabled": True, "capsules_dir": ""}}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 200, f"打开胶囊库失败：HTTP {status}"
fresh = get_json("/api/capsules")
_default_lib = os.path.join(cfg_root, "capsules")
assert fresh["problem"] is None and fresh["configured"] is True, \
    f"默认位置还没建出来也不算问题（首次写入时创建）：{fresh.get('problem')!r}"
assert fresh["using_default"] is True and fresh["capsules_dir_exists"] == os.path.isdir(_default_lib), \
    f"using_default / exists 该如实报出：{fresh.get('using_default')} {fresh.get('capsules_dir_exists')}"
status, body, _h = call("/api/capsules/import", method="POST",
                        data=json.dumps({"filename": "zero-config.html",
                                         "content": "<!doctype html><html><body>zero</body></html>"}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 200, f"零配置导入失败：HTTP {status} {body[:160]!r}"
assert os.path.isfile(os.path.join(_default_lib, "zero-config.html")), "导入没落到默认位置"
after = get_json("/api/capsules")
assert "zero-config.html" in [t["relpath"] for t in after["capsules"]], "默认位置里的胶囊该出现在列表里"
assert after["using_default"] is True and after["capsules_dir_exists"] is True, \
    f"首次导入该把默认位置建出来：{after.get('using_default')} {after.get('capsules_dir_exists')}"
with open(_cfg_file, encoding="utf-8") as fh:
    stored_cfg = json.load(fh)
assert stored_cfg.get("capsules_dir") == "", \
    f"用默认位置时**不能**把绝对路径写进配置（否则数据根搬家会把库落下）：{stored_cfg.get('capsules_dir')!r}"
print("PASS 零配置：默认位置 <配置根>/capsules 首次导入自动创建，且不把绝对路径钉进 settings.json")

# 还原验收现场：显式路径 + 删掉默认库里这一轮建出来的东西
status, body, _h = call("/api/settings", method="PUT",
                        data=json.dumps({"key": "capsules_dir", "value": capsules_dir}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 200, f"还原 capsules_dir -> HTTP {status}"
assert get_json("/api/capsules")["problem"] is None, "还原后该恢复正常态"
shutil.rmtree(_default_lib, ignore_errors=True)

# ---- 书签式三件套：有就给真的，没有就给空串（绝不编、绝不回落成文件名——回落是显示层的事）
by_rel = {t["relpath"]: t for t in listing["capsules"]}
panel = by_rel["panel.html"]
assert panel.get("title") == "验收面板", f"书签名该取 <title>：{panel.get('title')!r}"
assert str(panel.get("description", "")).startswith("验收用"), f"描述该取 meta description：{panel.get('description')!r}"
assert str(panel.get("icon", "")).startswith("data:image/png"), \
    f"图标该是内联 data: 串：{str(panel.get('icon'))[:40]!r}"
bare = by_rel["看板/index.html"]
assert bare.get("title") == "" and bare.get("icon") == "" and bare.get("description") == "", \
    f"没写的字段该是空串（显示层自己回落文件名）：title={bare.get('title')!r} icon={bare.get('icon')!r}"
print("PASS /api/capsules 书签式三件套：title/description/icon 真的给真的、缺的给空串")

# ---- 地址解析：后缀补全 / 目录首页 / 目录名同名文件 / 显式路径 ----
status, body, headers = call("/capsules/panel")
assert status == 200 and "面板验收" in body.decode("utf-8"), f"/capsules/panel 该补成 panel.html：HTTP {status}"
assert "text/html" in headers.get("Content-Type", ""), f"Content-Type 不对：{headers.get('Content-Type')!r}"
assert headers.get("Cache-Control") == "no-store", "页面必须自己发 no-store（/capsules 不在 /api 前缀里）"
assert "unsafe-eval" in headers.get("Content-Security-Policy", ""), \
    "页面 CSP 必须放开 'unsafe-eval'：否则 TiddlyWiki 这类用 eval 起内核的应用会半死"
csp_script = headers.get("Content-Security-Policy", "").split("script-src")[1].split(";")[0] \
    if "script-src" in headers.get("Content-Security-Policy", "") else ""
assert "https:" in csp_script, \
    f"script-src 必须带 https:（托管页等价 file://，CDN 脚本（如 marked）要能加载）：{csp_script!r}"
csp_frame = headers.get("Content-Security-Policy", "").split("frame-src")[1].split(";")[0] \
    if "frame-src" in headers.get("Content-Security-Policy", "") else ""
assert "https:" in csp_frame, (
    "frame-src 必须带 https:（TiddlyWiki 的官方插件库是一个跨源 iframe；拦了它只会静默失败："
    f"iframe 仍报 loaded，插件列表永远空白）：{csp_frame!r}")
assert "/capsules/panel" in csp_frame, \
    f"frame-src 仍要收口到本胶囊自己的前缀（不能给整个 'self'）：{csp_frame!r}"
assert "http:" not in csp_frame.split(), \
    f"frame-src 不许放 http:（会把无鉴权的 loopback 服务框进用户窗口）：{csp_frame!r}"
app_etag = headers.get("ETag")
assert app_etag, "GET 胶囊必须给 ETag（单文件应用靠它做冲突检测）"

# ---- 胶囊隔离：浏览器请求只能访问自己的文件夹（服务端 Referer 校验 + CSP 收口）----
# 自测口径：有 Sec-Fetch-* 才算浏览器；curl/脚本（本脚本）不带这些头，仍可运维读写。
def browser_headers(referer=None, mode="cors", site="same-origin", dest=None):
    h = {"Sec-Fetch-Site": site, "Sec-Fetch-Mode": mode}
    if dest:
        h["Sec-Fetch-Dest"] = dest
    if referer:
        # Referer 是 HTTP 头：非 ASCII 必须百分号编码（浏览器也这么做）
        h["Referer"] = base + quote(referer, safe="/")
    return h

status, _, _ = call("/capsules/panel.html", headers=browser_headers("/capsules/panel"))
assert status == 200, f"胶囊读自己应当 200，实际 {status}"
status, _, _ = call("/capsules/" + quote("看板") + "/index.html",
                    headers=browser_headers("/capsules/panel"))
assert status == 403, f"胶囊读别人的入口应当 403，实际 {status}"
status, _, _ = call("/capsules/panel.html", headers=browser_headers())
assert status == 403, f"没有 Referer 的同源 fetch 应当 403（防 no-referrer 绕过），实际 {status}"
status, _, _ = call("/capsules/panel.html", headers=browser_headers(mode="navigate", site="none"))
assert status == 200, f"地址栏打开胶囊应当放行，实际 {status}"
# 启动器用 window.open(url, '_blank', 'noopener,noreferrer') 开胶囊：没有 Referer，但 Chrome 仍按发起方
# 算出 sec-fetch-site: same-origin（它不看 Referer 头）。这是**用户点开胶囊**的主路径，必须放行。
status, _, _ = call("/capsules/panel.html",
                    headers=browser_headers(mode="navigate", site="same-origin", dest="document"))
assert status == 200, f"启动器无 Referer 地打开胶囊（same-origin 导航）应当放行，实际 {status}"
# 主界面 / 设置页的普通链接：Referer 存在但不在 /capsules/ 下 → 正常导航，放行
status, _, _ = call("/capsules/panel.html",
                    headers={**browser_headers(mode="navigate", site="same-origin", dest="document"),
                             "Referer": base + "/"})
assert status == 200, f"从主界面打开胶囊应当放行，实际 {status}"
# 无 Referer 的 iframe 导航（referrerPolicy=no-referrer）必须仍然 403：父页面能读它的 DOM
status, _, _ = call("/capsules/panel.html",
                    headers=browser_headers(mode="navigate", site="same-origin", dest="iframe"))
assert status == 403, f"无 Referer 的 iframe 导航应当 403（否则可绕开隔离读 DOM），实际 {status}"
status, _, _ = call("/api/capsules", headers=browser_headers("/capsules/panel"))
assert status == 403, f"胶囊调宿主 /api 应当 403，实际 {status}"
status, _, _ = call("/api/capsules", headers={"Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors"})
assert status == 403, f"没有 Referer 的同源浏览器请求也不能调 /api（Service Worker 绕过），实际 {status}"
status, _, _ = call("/capsules/" + quote("看板/data/isolation.json"), method="PUT", data=b"x",
                    headers={**browser_headers("/capsules/panel"), "Content-Type": "application/json"})
assert status == 403, f"胶囊写别人文件夹应当 403，实际 {status}"
status, _, _ = call("/capsules/" + quote("看板/data/isolation.json"), method="PUT", data=b"x",
                    headers={**browser_headers("/capsules/看板/"), "Content-Type": "application/json"})
assert status == 204, f"胶囊写自己文件夹应当 204，实际 {status}"
csp_own = headers.get("Content-Security-Policy", "")
assert "/capsules/panel" in csp_own and "default-src 'none'" in csp_own, \
    f"CSP 该收口到胶囊自己的 URL 前缀：{csp_own!r}"
assert "connect-src 'self'" not in csp_own, f"CSP 不该再给整个 'self'：{csp_own!r}"
csp_connect = csp_own.split("connect-src")[1].split(";")[0]
# `host:port` 白名单（capsules_connect_hosts）：默认带 Ollama 的环回端口，但绝不允许整个环回或整段内网。
assert "http://127.0.0.1:11434" in csp_connect, (
    "connect-src 必须带 capsules_connect_hosts 的默认项（Ollama 的 http://127.0.0.1:11434）："
    f"纯 http 环回的本地模型服务就靠它：{csp_connect!r}")
assert ":*" not in csp_connect, (
    "connect-src 不能出现通配端口的源（http://127.0.0.1:* 等于把整台机器的所有环回端口交给任意胶囊）："
    f"{csp_connect!r}")
assert "192.168.1.73" not in csp_connect, \
    f"没登记的局域网主机不该出现在 CSP 里：{csp_connect!r}"
# 沙盒里写出来的 .html 也是「页面」：必须同样套页面 CSP，否则 iframe 过去就绕开隔离
status, _, _ = call("/capsules/" + quote("看板/data/page.html"), method="PUT",
                    data=b"<!doctype html><p>x</p>",
                    headers={**browser_headers("/capsules/看板/"), "Content-Type": "text/html"})
assert status == 204, f"写沙盒 HTML 失败：HTTP {status}"
status, _, page_headers = call("/capsules/" + quote("看板/data/page.html"),
                              headers=browser_headers("/capsules/看板/"))
assert status == 200, f"读沙盒 HTML 失败：HTTP {status}"
csp_page = page_headers.get("Content-Security-Policy", "")
assert "/capsules/" + quote("看板") in csp_page and "default-src 'none'" in csp_page, \
    f"沙盒 HTML 也要有按胶囊收口的 CSP：{csp_page!r}"
print("PASS 胶囊隔离：自己的文件夹可读写、别人的 403、无 Referer 的 fetch/iframe 403、启动器与地址栏打开放行、宿主 /api 403、CSP 只放本胶囊")

# ---- connect-src 白名单：登记了就出现，没登记就不出现，写坏了一律拒绝 ----

def set_key(key, value):
    return call("/api/settings", method="PUT",
                data=json.dumps({"key": key, "value": value}).encode(),
                headers={"Content-Type": "application/json"})


status, _, csp_before = call("/capsules/panel")
assert status == 200, f"读胶囊失败：{status}"
status, body, _ = set_key("capsules_connect_hosts", ["192.168.1.73:8080", "http://127.0.0.1:11434/v1"])
assert status == 200, f"写 capsules_connect_hosts 失败：{status} {body.decode()[:200]}"
try:
    status, _, csp_after = call("/capsules/panel")
    connect = csp_after.get("Content-Security-Policy", "").split("connect-src")[1].split(";")[0]
    assert "http://192.168.1.73:8080" in connect and "ws://192.168.1.73:8080" in connect, (
        f"登记过的局域网 host:port 必须进 connect-src（http + ws）：{connect!r}")
    assert "http://127.0.0.1:11434" in connect, f"粘整条 URL 也该被归一成 host:port：{connect!r}"
    # 归一化：端点里带的 /v1 不能原样进 CSP
    assert "/v1" not in connect, f"CSP 里不该出现路径：{connect!r}"
    status, body, _ = set_key("capsules_connect_hosts", ["192.168.1.73"])
    assert status == 400, f"不带端口的条目必须拒绝（等于放开该主机所有端口），实际 {status}"
    status, body, _ = set_key("capsules_connect_hosts", ["not a host"])
    assert status == 400, f"非法条目必须拒绝，实际 {status}"
    status, body, _ = set_key("capsules_connect_hosts", [1, 2])
    assert status == 400, f"非字符串条目必须拒绝，实际 {status}"
finally:
    status, _, _ = set_key("capsules_connect_hosts", None)
    assert status == 200, f"恢复默认失败：{status}"
status, _, csp_restored = call("/capsules/panel")
connect_restored = csp_restored.get("Content-Security-Policy", "").split("connect-src")[1].split(";")[0]
assert "192.168.1.73:8080" not in connect_restored, \
    f"恢复默认后不该再带局域网目标：{connect_restored!r}"
assert "http://127.0.0.1:11434" in connect_restored, f"恢复默认要回到 Ollama：{connect_restored!r}"
print("PASS connect-src 白名单：只放登记过的 host:port（http+ws）、粘 URL 会归一、无端口/非法/非字符串一律 400、恢复默认")

# ---- 子域开关（配置默认关闭；开启后胶囊走 <slug>.localhost，Host 即身份）----
call("/api/settings", method="PUT", data=json.dumps({"key": "capsules_subdomains", "value": True}).encode(),
     headers={"Content-Type": "application/json"})
try:
    sub = get_json("/api/capsules")
    assert sub.get("capsules_subdomains") is True, f"开关没生效：{sub.get('capsules_subdomains')}"
    panel_item = next(c for c in sub["capsules"] if c["relpath"] == "panel.html")
    assert ".localhost:" in panel_item["url"], f"开启后 url 该是子域：{panel_item['url']}"
    from urllib.parse import urlsplit
    sub_host = urlsplit(panel_item["url"]).netloc
    status, _, _ = call("/api/capsules", headers={"Host": sub_host})
    assert status == 403, f"胶囊子域不能调宿主 /api：{status}"
    status, _, _ = call("/capsules/panel.html", headers={"Host": sub_host})
    assert status == 200, f"胶囊子域访问自己该 200：{status}"
    status, _, _ = call("/capsules/panel.html")
    assert status == 200, f"主地址仍有 302 → 跟随到自己的子域后应为 200：{status}"
finally:
    call("/api/settings", method="PUT", data=json.dumps({"key": "capsules_subdomains", "value": False}).encode(),
         headers={"Content-Type": "application/json"})
print("PASS 胶囊子域开关：URL 用 <slug>.localhost、子域禁 /api、子域只能读自己、主地址 302")

# ---- 逐胶囊覆盖：全局关，只让 panel.html 走子域 ----
call("/api/settings", method="PUT",
     data=json.dumps({"key": "capsules_subdomains_overrides", "value": {"panel.html": True}}).encode(),
     headers={"Content-Type": "application/json"})
try:
    mixed = get_json("/api/capsules")
    panel_mixed = next(c for c in mixed["capsules"] if c["relpath"] == "panel.html")
    board_mixed = next(c for c in mixed["capsules"] if c["relpath"] == "看板/index.html")
    assert panel_mixed["subdomains"] is True and ".localhost:" in panel_mixed["url"], panel_mixed
    assert board_mixed["subdomains"] is False and "127.0.0.1" in board_mixed["url"], board_mixed
    panel_host = urlsplit(panel_mixed["url"]).netloc
    status, _, _ = call("/capsules/panel.html", headers={"Host": panel_host})
    assert status == 200, f"独立胶囊在子域该 200：{status}"
    status, _, _ = call("/capsules/" + quote("看板") + "/index.html", headers={"Host": panel_host})
    assert status == 403, f"同源胶囊不能被独立胶囊的子域读到：{status}"
    print("PASS 逐胶囊 origin：只让 panel.html 走子域，其余留在 127.0.0.1，跨胶囊仍 403")
finally:
    call("/api/settings", method="PUT",
         data=json.dumps({"key": "capsules_subdomains_overrides", "value": {}}).encode(),
         headers={"Content-Type": "application/json"})
status, body, _ = call("/capsules/" + quote("看板"))
assert status == 200 and "目录首页" in body.decode("utf-8"), f"/capsules/看板 该命中 看板/index.html：HTTP {status}"
status, body, _ = call("/capsules/" + quote("拼音"))
assert status == 200 and "拼音注音" in body.decode("utf-8"), f"/capsules/拼音 该命中 拼音/拼音.html：HTTP {status}"
status, body, _ = call("/capsules/panel.html")
assert status == 200 and "面板验收" in body.decode("utf-8"), f"显式路径永远有效：HTTP {status}"
status, body, _ = call("/capsules/" + quote("子目录/nested"))
assert status == 200 and "子目录" in body.decode("utf-8"), f"深一层的短地址要能用：HTTP {status}"
status, _, _ = call("/capsules/panel/")
assert status == 404, f"带斜杠 = 只认该目录的 index.html，panel/ 里没有：HTTP {status}"
print("PASS /capsules/<路径>：后缀补全 / 目录首页 / 目录名同名文件 / 显式路径 / 深一层都对")

status, _, headers = call("/capsules/panel.html", method="OPTIONS")
assert status == 200 and headers.get("DAV"), f"OPTIONS 必须 200 + DAV 头：HTTP {status}"
status, _, headers = call("/capsules/panel.html", method="HEAD")
assert status == 200 and headers.get("ETag"), f"HEAD 必须给 ETag：HTTP {status}"

new_app = b'<!doctype html>\n<html><body><h1>\xe9\x9d\xa2\xe6\x9d\xbf\xe9\xaa\x8c\xe6\x94\xb6 v2</h1></body></html>\n'
status, _, headers = call("/capsules/panel", method="PUT", data=new_app,
                          headers={"If-Match": app_etag, "Content-Type": "text/html;charset=UTF-8"})
assert status == 204, f"PUT 胶囊失败：HTTP {status}"
with open(os.path.join(capsules_dir, "panel.html"), "rb") as fh:
    assert fh.read() == new_app, "PUT 之后库里的文件内容不对"
status, _, _ = call("/capsules/panel.html", method="PUT", data=b"x", headers={"If-Match": app_etag})
assert status == 412, f"过期 If-Match 应当 412，实际 HTTP {status}"
status, _, _ = call("/capsules/panel.html", method="PUT", data=b"x", headers={"Origin": "https://evil.example"})
assert status == 403, f"跨源 PUT 胶囊应当 403，实际 HTTP {status}"
status, _, _ = call("/capsules/panel.html", method="PUT", data=b"a" * (32 * 1024 * 1024 + 1))
assert status == 413, f"超过 32 MiB 应当 413，实际 HTTP {status}"
with open(os.path.join(capsules_dir, "panel.html"), "rb") as fh:
    assert fh.read() == new_app, "被拒的超大 PUT 不该动文件"
print("PASS PUT /capsules：短地址与显式地址同一文件（204 磁盘已变）/ 过期 412 / 跨源 403 / 超限 413")

# 边界：symlink 指到目录外、点开头的路径、非 .html 后缀 —— 一律取不到，更写不进
status, _, _ = call("/capsules/escape.html")
assert status == 404, f"symlink 逃逸应当 404，实际 HTTP {status}"
with open(os.path.join(outside_dir, "secret.html"), "r", encoding="utf-8") as fh:
    assert "不该被看到的" in fh.read(), "目录外的文件被改动了"
status, _, _ = call("/capsules/escape.html", method="PUT", data=b"x")
assert status == 404, f"往 symlink 逃逸写应当 404，实际 HTTP {status}"
status, _, _ = call("/capsules/.git/config.html")
assert status == 404, f"点开头的路径应当 404（防 .git 之类被端出去），实际 HTTP {status}"
status, _, _ = call("/capsules/nope.txt")
assert status == 404, f"非 .html/.htm 不该被托管，实际 HTTP {status}"
status, _, _ = call("/capsules/../verify-apps-outside/secret.html")
assert status in (400, 403, 404), f"用 .. 穿越应当被拒，实际 HTTP {status}"
status, _, _ = call("/capsules/panel/../../verify-apps-outside/secret.html")
assert status in (400, 403, 404), f"带 .. 的地址一律拒：HTTP {status}"
print("PASS /capsules 边界：symlink 逃逸 404（库外未动）/ 点开头 404 / 非 html 404 / .. 被拒")

# ---- 胶囊沙盒：给每个小应用一个文件夹，它在自己文件夹里建/读/删数据文件 ----
# 多文件应用（如 data/chat/*.json）的数据层。判定：解析不到入口的路径落在
# **第一个含入口 html 的目录**内；顶层散文件应用没有沙盒；入口 html 本身仍不可新建/删除。
payload = json.dumps({"hello": "沙盒"}, ensure_ascii=False).encode("utf-8")
status, _, headers = call("/capsules/" + quote("看板/data/index.json"), method="PUT", data=payload,
                          headers={"Content-Type": "application/json"})
assert status == 204, f"沙盒 PUT 新建失败：HTTP {status}"
assert headers.get("ETag"), "沙盒 PUT 该回 ETag"
status, _, _ = call("/capsules/" + quote("看板/data/chat/new1.json"), method="PUT", data=b'{"n":1}',
                    headers={"Content-Type": "application/json"})
assert status == 204, f"沙盒 PUT 自动建父目录失败（多文件胶囊合同要求预建 data/chat/，我们该建得更快）：HTTP {status}"
status, body, headers = call("/capsules/" + quote("看板/data/index.json"))
assert status == 200 and body == payload, f"沙盒 GET 读回不对：HTTP {status} {body[:80]!r}"
assert "application/json" in headers.get("Content-Type", ""), \
    f"沙盒文件该按后缀给类型：{headers.get('Content-Type')!r}"
assert headers.get("Cache-Control") == "no-store" and headers.get("ETag"), "沙盒 GET 该带 no-store + ETag"
assert not headers.get("Content-Security-Policy"), "沙盒数据文件不是页面，不该带页面 CSP"
status, _, _ = call("/capsules/" + quote("看板/data/index.json"), method="PUT", data=b"x",
                    headers={"If-Match": '"stale"'})
assert status == 412, f"沙盒过期 If-Match 该 412：HTTP {status}"
status, _, _ = call("/capsules/" + quote("看板/data/x.json"), method="PUT", data=b"x",
                    headers={"Origin": "https://evil.example"})
assert status == 403, f"跨源写沙盒该 403：HTTP {status}"
# 沙盒内点开头放行（.appdata 这类隐藏目录归应用自己管），顶层点开头仍拒
status, _, _ = call("/capsules/" + quote("看板/.appdata/index.json"), method="PUT", data=b"{}",
                    headers={"Content-Type": "application/json"})
assert status == 204, f"沙盒内点开头目录该放行（用户选的 B 方案）：HTTP {status}"
status, _, _ = call("/capsules/" + quote(".appdata/x.json"), method="PUT", data=b"x")
assert status == 404, f"顶层点开头仍该拒：HTTP {status}"
status, _, _ = call("/capsules/" + quote("看板/data/../../../verify-apps-outside/x.json"), method="PUT", data=b"x")
assert status in (400, 403, 404), f"带 .. 的沙盒路径一律拒：HTTP {status}"
status, _, _ = call("/capsules/panel/data/x.json", method="PUT", data=b"x")
assert status == 404, f"顶层散文件应用没有沙盒（它的目录就是 apps 根）：HTTP {status}"
status, _, _ = call("/capsules/panel", method="DELETE")
assert status == 405, f"应用本体不可 DELETE：HTTP {status}"
status, _, _ = call("/capsules/" + quote("看板/data/chat/new1.json"), method="DELETE")
assert status == 204, f"沙盒 DELETE 失败：HTTP {status}"
status, _, _ = call("/capsules/" + quote("看板/data/chat/new1.json"))
assert status == 404, f"删掉的沙盒文件还在：HTTP {status}"
still = sorted(t["relpath"] for t in get_json("/api/capsules")["capsules"])
assert "看板/data/index.json" not in still and "看板/index.html" in still, \
    f"沙盒数据不该进胶囊列表（列表 = 胶囊，不是数据）：{still}"
print("PASS 胶囊沙盒：新建+自动建父目录 / 读回无 CSP / 412 / 403 / 顶层点段拒·盒内点段放行 / .. 拒 / 散文件无沙盒 / 本体不可删 / 数据不进列表")

# 文件放进去就出现、删掉就消失（这套机制的全部好处就在这一条上）
fresh = os.path.join(capsules_dir, "子目录", "fresh.html")
with open(fresh, "w", encoding="utf-8") as fh:
    fh.write("<!doctype html><html><body>fresh</body></html>")
got = sorted(t["relpath"] for t in get_json("/api/capsules")["capsules"])
assert "子目录/fresh.html" in got, f"新放进目录的文件没自动出现：{got}"
os.unlink(fresh)
got = sorted(t["relpath"] for t in get_json("/api/capsules")["capsules"])
assert "子目录/fresh.html" not in got, f"删掉的文件还留在列表里：{got}"
print("PASS 生命周期：放进去就出现、删掉就消失（无导入、无清单）")

# ---------------------------------------------------------------------------
# 导入 / 声明式元数据 / 库内删除（2026-11）：扫描仍是「什么是胶囊」的唯一真相 ——
# 导入只是把文件写进同一棵树，capsules.json 只是给扫到的胶囊**加装饰**。
# 验的是三件事：文件名的清洗（一段到底）、覆盖层只装饰不遮蔽、删胶囊只删用户层。
import base64

_import_body = json.dumps({
    "filename": "../evil/imported.html",
    "content_base64": base64.b64encode(
        '<!doctype html><html><head><title>Scraped Title</title></head><body>imported</body></html>'.encode()
    ).decode(),
}).encode()
status, body, _h = call("/api/capsules/import", method="POST", data=_import_body,
                        headers={"Content-Type": "application/json"})
assert status == 200, f"POST /api/capsules/import -> HTTP {status} {body[:160]!r}"
imp = json.loads(body)
assert imp["relpath"] == "imported.html", f"文件名该被压成一段、路径段该被丢掉：{imp['relpath']!r}"
assert imp["replaced"] is False and imp["capsule"]["url_path"] == "imported", f"导入回执不对：{imp}"
assert os.path.isfile(os.path.join(capsules_dir, "imported.html")), "文件没真的落进用户库"
print("PASS 胶囊导入：../evil/imported.html 被压成 imported.html，写进用户库后立刻出现在列表里")

# 再导一次同名 → 不覆盖，改成 imported-2.html（除非显式 replace）
status, body, _h = call("/api/capsules/import", method="POST", data=_import_body,
                        headers={"Content-Type": "application/json"})
dup = json.loads(body)
assert status == 200 and dup["relpath"] == "imported-2.html", f"同名导入该改名而不是覆盖：{dup}"
# 已经躺在库里的文件不算导入：只记元数据，不复制出 name-2.html
status, body, _h = call("/api/capsules/import", method="POST",
                        data=json.dumps({"path": os.path.join(capsules_dir, "panel.html")}).encode(),
                        headers={"Content-Type": "application/json"})
same = json.loads(body)
assert status == 200 and same.get("unchanged") is True and same["relpath"] == "panel.html", \
    f"库内文件该原地登记、不复制：{same}"
# 非 html / 空文件 → 明确拒绝
for bad in ({"filename": "notes.txt", "content": "x"}, {"filename": "empty.html", "content": ""}):
    status, body, _h = call("/api/capsules/import", method="POST", data=json.dumps(bad).encode(),
                            headers={"Content-Type": "application/json"})
    assert status == 400 and json.loads(body)["error"], f"该拒的导入被放行：{bad} -> HTTP {status}"
# 元数据在导入时就一并带上：字段非法要先校验再落盘，不能留下半个导入
status, body, _h = call("/api/capsules/import", method="POST",
                        data=json.dumps({"filename": "badmeta.html", "content": "<html></html>",
                                         "meta": {"icon": "javascript:alert(1)"}}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 400, f"非法元数据该让整次导入失败：HTTP {status}"
assert not os.path.exists(os.path.join(capsules_dir, "badmeta.html")), \
    "元数据没通过校验时文件也不该落盘（不能留半个导入）"
print("PASS 胶囊导入边界：同名 → name-2；库内文件原地登记；非 .html / 空文件 / 非法元数据一律拒绝（且不落盘）")

# 声明式元数据：名字/图标/排序覆盖抓取值，文件本身不动；留空即回落
status, body, _h = call("/api/capsules/meta", method="POST",
                        data=json.dumps({"relpath": "imported.html", "title": "声明名",
                                         "icon": "📄", "description": "声明描述", "order": 1}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 200, f"POST /api/capsules/meta -> HTTP {status} {body[:160]!r}"
meta_file = os.path.join(cfg_root, "capsules.json")
assert os.path.isfile(meta_file), "元数据该落到配置根的 capsules.json"
with open(meta_file, encoding="utf-8") as fh:
    stored = json.load(fh)["capsules"]
assert stored["imported.html"]["title"] == "声明名", f"capsules.json 内容不对：{stored}"
decorated = {t["relpath"]: t for t in get_json("/api/capsules")["capsules"]}
first = decorated["imported.html"]
assert first["title"] == "声明名" and first["icon"] == "📄" and first["meta"]["order"] == 1, \
    f"覆盖层没生效：{first}"
assert [t["relpath"] for t in get_json("/api/capsules")["capsules"]][0] == "imported.html", \
    "order=1 该把这一格排到最前面"
with open(os.path.join(capsules_dir, "imported.html"), encoding="utf-8") as fh:
    assert "<title>Scraped Title</title>" in fh.read(), "元数据是覆盖层：绝不能改页面文件"
# 非法值 → 400，且 capsules.json 一个字都不写
before_meta = open(meta_file, "rb").read()
for bad_meta in ({"relpath": "imported.html", "order": "abc"},
                 {"relpath": "imported.html", "icon": "javascript:alert(1)"},
                 {"relpath": "nope.html", "title": "x"}):
    status, body, _h = call("/api/capsules/meta", method="POST", data=json.dumps(bad_meta).encode(),
                            headers={"Content-Type": "application/json"})
    assert status == 400 and json.loads(body)["error"], f"该拒的元数据被放行：{bad_meta} -> HTTP {status}"
assert open(meta_file, "rb").read() == before_meta, "被拒的元数据写入落盘了（必须一个字都不写）"
# 清空一个字段 → 回落到页面自己的值
status, body, _h = call("/api/capsules/meta", method="POST",
                        data=json.dumps({"relpath": "imported.html", "title": None}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 200, f"清空字段失败：HTTP {status}"
back = {t["relpath"]: t for t in get_json("/api/capsules")["capsules"]}["imported.html"]
assert back["title"] == "Scraped Title" and back["meta"].get("icon") == "📄", \
    f"清空 title 该回落到 <title>、别的字段不受影响：{back}"
print("PASS 胶囊元数据：覆盖 title/icon/order（页面文件不动）· 非法值不落盘 · 清空即回落")

# ---- MCP 面：agent 写胶囊。capsule_write / capsule_list / capsule_read 是**能力型模块**声明的工具
#      （没有启动器条目），这里直接调同一批函数：落盘、元数据、读回、覆盖留版本一起验。
from ihub.server.adapters import capsules as _cap
_w = _cap._mcp_write("mcp-face", "<!doctype html><title>MCP</title><h1>hello</h1>",
                     title="MCP 验收", description="一行说明", order=7)
assert _w["name"] == "mcp-face.html" and _w["url"] == "/capsules/mcp-face", _w
assert os.path.isfile(os.path.join(capsules_dir, "mcp-face.html")), "胶囊没落盘"
_listed = {c["name"]: c for c in _cap._mcp_list()["capsules"]}
assert "mcp-face.html" in _listed and _listed["mcp-face.html"]["title"] == "MCP 验收", \
    _listed.get("mcp-face.html")
_back = _cap._mcp_read("mcp-face")
assert "hello" in _back["html"] and _back["title"] == "MCP 验收" and _back["url"] == "/capsules/mcp-face", _back
_again = _cap._mcp_write("mcp-face", "<!doctype html><title>MCP v2</title>", title="MCP v2", replace=True)
assert _again["replaced"] is True and _again["previous"], _again
assert os.path.isfile(os.path.join(capsules_dir, _again["previous"])), \
    f"覆盖前该把上一版留在 .history：{_again['previous']}"
assert ".history" not in [t["relpath"] for t in get_json("/api/capsules")["capsules"]], \
    "历史版本不该出现在胶囊列表里"
shutil.rmtree(os.path.join(capsules_dir, ".history"), ignore_errors=True)
os.remove(os.path.join(capsules_dir, "mcp-face.html"))
print("PASS 胶囊 MCP 面：写 → 列表 → 读回 → 覆盖留版本（.history 不进列表）；URL 与元数据都对")

# 清单跟着文件走：文件被手动删掉 → 覆盖层条目变成 stale，下一次元数据写入顺手清理
os.unlink(os.path.join(capsules_dir, "imported-2.html"))
status, body, _h = call("/api/capsules/meta", method="POST",
                        data=json.dumps({"relpath": "imported-2.html", "title": "幽灵"}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 400, f"对不存在的胶囊声明元数据该 400：HTTP {status}"
os.unlink(os.path.join(capsules_dir, "imported.html"))
stale = get_json("/api/capsules")
assert stale["stale_metadata"] >= 1, f"文件没了该报 stale：{stale.get('stale_metadata')}"
assert "imported.html" not in [t["relpath"] for t in stale["capsules"]], "文件没了不该还在列表里"
call("/api/capsules/meta", method="POST",
     data=json.dumps({"relpath": "panel.html", "title": "临时"}).encode(),
     headers={"Content-Type": "application/json"})
with open(meta_file, encoding="utf-8") as fh:
    pruned = json.load(fh)["capsules"]
assert "imported.html" not in pruned, f"下一次元数据写入该清掉幽灵条目：{pruned}"
print("PASS 胶囊清单跟着文件走：手动删文件 → stale，下一次写入顺手清理，绝不出现幽灵磁贴")

# 库内删除：只删用户层（内置胶囊退回「禁用」），目录胶囊默认保留数据
status, body, _h = call("/api/capsules/delete", method="POST",
                        data=json.dumps({"relpath": "tiddlywiki.html"}).encode(),
                        headers={"Content-Type": "application/json"})
assert status == 400, f"内置胶囊该拒删（改用禁用）：HTTP {status}"
sys_path = os.path.join(capsules_dir, "看板", "index.html")
assert os.path.isfile(sys_path), "前置条件：目录胶囊 看板/index.html 该在"
status, body, _h = call("/api/capsules/delete", method="POST",
                        data=json.dumps({"relpath": "看板/index.html"}).encode(),
                        headers={"Content-Type": "application/json"})
removed = json.loads(body)
assert status == 200 and removed["kept_data"] is True, f"目录胶囊默认该保留数据：{removed}"
assert not os.path.isfile(sys_path) and os.path.isdir(os.path.join(capsules_dir, "看板")), \
    "只该删入口文件，数据目录要留着"
assert "看板/index.html" not in [t["relpath"] for t in get_json("/api/capsules")["capsules"]], \
    "删掉的胶囊还在列表里"
# 还原验收现场（后面的生命周期断言按这套文件跑）
with open(sys_path, "w", encoding="utf-8") as fh:
    fh.write('<!doctype html>\n<html><body><h1>目录首页</h1></body></html>\n')
print("PASS 库内删除：内置胶囊拒删（改用禁用）· 目录胶囊默认保留数据 · 入口文件消失即从列表消失")
# 还原验收现场：panel.html 的声明清掉，后面的阶段看到的就是纯扫描结果
call("/api/capsules/meta", method="POST",
     data=json.dumps({"relpath": "panel.html", "reset": True}).encode(),
     headers={"Content-Type": "application/json"})

# ---------------------------------------------------------------------------
# 配置读写（/api/settings）：写入口不再只有桌面壳 —— CLI 与网页端共用同一套语义与校验。
# 这里刻意验「被拒时一个字都不落盘」：半截配置比没改更糟，是这套接口最容易写坏的地方。
cfg_file = os.path.join(cfg_root, "settings.json")
view = get_json("/api/settings")
assert view["path"] == cfg_file, f"该报出配置文件路径：{view['path']!r} != {cfg_file!r}"
assert view["settings"]["capsules_dir"] == capsules_dir, f"读回的 capsules_dir 不对：{view['settings']['capsules_dir']!r}"
assert "capsules_dir" in view["schema"]["keys"], "schema 该带上 capsules_dir（界面不硬编码键名）"
with open(cfg_file, "rb") as fh:
    before = fh.read()

status, err, _ = call("/api/settings", method="PUT",
                      data=json.dumps({"key": "capsules_dir", "value": "相对路径"}).encode(),
                      headers={"Content-Type": "application/json"})
assert status == 400 and "绝对路径" in err.decode("utf-8"), f"相对路径该被拒：HTTP {status} {err[:120]!r}"
with open(cfg_file, "rb") as fh:
    assert fh.read() == before, "被拒的写入不该动配置文件（不留半截）"
status, err, _ = call("/api/settings", method="PUT",
                      data=json.dumps({"key": "hotkeys.show_panel", "value": "Option+Space"}).encode(),
                      headers={"Content-Type": "application/json"})
assert status == 400 and "已经绑定给" in err.decode("utf-8"), f"热键撞车该被拒：HTTP {status} {err[:120]!r}"
status, err, _ = call("/api/settings", method="PUT",
                      data=json.dumps({"key": "nope", "value": 1}).encode(),
                      headers={"Content-Type": "application/json"})
assert status == 400 and "capsules_dir" in err.decode("utf-8"), f"未知键该被拒并列出可用路径：{err[:160]!r}"
print("PASS /api/settings 校验：相对路径 / 热键撞车 / 未知键都 400，且配置一字未动")

status, ok, _ = call("/api/settings", method="PUT",
                     data=json.dumps({"key": "tray.show_notifications", "value": True}).encode(),
                     headers={"Content-Type": "application/json"})
assert status == 200, f"合法写入该成功：HTTP {status} {ok[:120]!r}"
with open(cfg_file, encoding="utf-8") as fh:
    on_disk = json.load(fh)
assert on_disk["tray"]["show_notifications"] is True, f"值没落到文件里：{on_disk.get('tray')}"
assert on_disk["capsules_dir"] == capsules_dir, "改一项不该把别的键碰掉"
status, ok, _ = call("/api/settings", method="PUT",
                     data=json.dumps({"key": "tray.show_notifications", "value": None}).encode(),
                     headers={"Content-Type": "application/json"})
assert status == 200 and json.loads(ok)["settings"]["tray"]["show_notifications"] is False, \
    f"null 该恢复默认：{ok[:120]!r}"
print("PASS /api/settings 写入：落盘 + 只动目标键；null = 恢复默认")

# ---- 应用名称（app_name）：一个显示名，但三条路都要一致 —— 写入口拒非法值、读入口宽容、空串 = 内置名。
# 为什么单独验：它是**唯一一个会出现在浏览器标签页上**的设置项，读到半个名字/一句报错最难自己发现。
status, ok, _ = call("/api/settings", method="PUT",
                     data=json.dumps({"key": "app_name", "value": "  My   Hub  "}).encode(),
                     headers={"Content-Type": "application/json"})
assert status == 200, f"写 app_name 该成功：HTTP {status} {ok[:120]!r}"
assert json.loads(ok)["settings"]["app_name"] == "My Hub", f"空白该被归一化：{ok[:160]!r}"
with open(cfg_file, encoding="utf-8") as fh:
    assert json.load(fh)["app_name"] == "My Hub", "app_name 没落到文件里"
with open(cfg_file, "rb") as fh:
    before_name = fh.read()
for bad, why in (("x" * 40, "超长"), (42, "不是字符串")):
    status, err, _ = call("/api/settings", method="PUT",
                          data=json.dumps({"key": "app_name", "value": bad}).encode(),
                          headers={"Content-Type": "application/json"})
    assert status == 400, f"app_name {why}该被拒：HTTP {status} {err[:120]!r}"
    with open(cfg_file, "rb") as fh:
        assert fh.read() == before_name, f"app_name {why}被拒时不该动配置文件"
status, ok, _ = call("/api/settings", method="PUT",
                     data=json.dumps({"key": "app_name", "value": ""}).encode(),
                     headers={"Content-Type": "application/json"})
assert status == 200 and json.loads(ok)["settings"]["app_name"] == "", \
    f"空串 = 用内置名，该是合法值：{ok[:160]!r}"
print("PASS /api/settings app_name：空白归一化 / 超长与非字符串 400 且不落盘 / 空串 = 内置名")

# ---- 本机写接口的 Host / Origin 闸门（挡 DNS rebinding 与跨源表单写）----
status, _, _ = call("/api/health", headers={"Host": "evil.example"})
assert status == 400, f"非本机 Host 应当 400（DNS rebinding），实际 {status}"
status, _, _ = call("/api/settings", method="PUT", data=b'{"key":"tray.show_notifications","value":false}',
                    headers={"Origin": "https://evil.example", "Content-Type": "application/json"})
assert status == 403, f"跨源写 /api/settings 应当 403，实际 {status}"
print("PASS 写接口闸门：非本机 Host 400、跨源 Origin 403")

print("请求耗时（秒）：" + json.dumps({k: round(v, 3) for k, v in request_seconds.items()}, ensure_ascii=False))
with open(os.environ["REQ_TIMES"], "w") as fh:
    json.dump({k: round(v, 3) for k, v in request_seconds.items()}, fh, indent=2)
PY

say "2.5/5 MCP 面清单（声明层，源码全量）"
# 配置根钉死成验收用的临时目录：用户机器上装了外置插件（~/.ihub/plugins/）时，
# 这条「内置 MCP 工具清单」的源码层断言也不该被外置清单污染（见 docs/plugins.md）。
IHUB_CONFIG_DIR="$VERIFY_CONFIG" uv run python - <<'PY' || { echo "FAIL MCP 面清单变了（要改文档：AGENTS.md + api-contract.md）"; exit 1; }
from ihub.server.adapters import discover_adapters
names = sorted(
    t["name"]
    for e in discover_adapters()
    for t in (e["meta"].get("faces") or {}).get("mcp", [])
)
# 只数**适配器（= 插件）**声明的 MCP 面：rss 4 个 + vitals 2 个。
# 胶囊那三个（capsule_write/list/read）是**能力型模块**胶囊适配器给的，它没有 TOOL_META、
# 不进 discover_adapters()，所以在别处验（下面「胶囊 MCP 面」那一段直接调函数）。
expected = [
    "rss_add", "rss_items", "rss_list", "rss_remove",
    "vitals_ports", "vitals_snapshot",
]
assert names == expected, f"MCP 面清单变了：{names}"
print(f"PASS MCP 面 {len(names)} 个（与 AGENTS.md/verify-cli.mjs 声明一致）")
PY

say "2.7/5 cells 产地注册表（声明层，源码全量）"
# 中心只做「注册表 + 聚合」：每个格子的产地都必须是某个插件的 presentation.tiles，
# 且每个产地都自带可调用的 fetch（没 fetch = 没人取数）。
# 配置根同样钉死成验收临时目录，外置插件不参与这条「内置产地」断言。
IHUB_CONFIG_DIR="$VERIFY_CONFIG" uv run python - <<'PY' || { echo "FAIL cells 产地注册表变了（中心零产地）"; exit 1; }
from ihub.server.adapters import plugin_tiles
from ihub.server.adapters._dashboard_sources import resolve_specs

specs = resolve_specs()
ids = sorted(s["id"] for s in specs)
tile_ids = sorted(t["id"] for _pid, t in plugin_tiles())
assert ids == tile_ids, (
    f"中心清单与插件 tiles 对不上：只在中心={sorted(set(ids) - set(tile_ids))} "
    f"只在插件={sorted(set(tile_ids) - set(ids))}")
missing_fetch = [s["id"] for s in specs if not callable(s.get("fetch"))]
assert not missing_fetch, f"这些格子没有产地 fetch：{missing_fetch}"
# 非核心插件的格子不该出现在基线里（sync.* 属于已移除的插件，这条留作护栏）
stray_tiles = sorted(t for t in tile_ids if t.startswith("sync."))
assert not stray_tiles, f"基线声明了非核心插件的格子：{stray_tiles}"
print(f"PASS cells 注册表：{len(ids)} 格全部来自插件产地，中心零产地、产地都带 fetch")
PY

say "3.8/5 内置胶囊层：随包分发（含 TiddlyWiki）+ 页面可取 + 首次保存落用户副本"
stop_backend || fail "上一轮后端没停下来"
SYSTEM_CAPS_DIR=""
# 内置层临时 fixture：一个「目录型 + 自带出厂数据」的胶囊，用来验 copy-on-write 之后
# 「没写过的出厂数据还能不能读到」以及「写入/删除只碰用户层」。跑完删掉（capsules/ 本来就是构建产物）。
SYSTEM_FIXTURE="$REPO_ROOT/capsules/verify-system"
rm -rf "$SYSTEM_FIXTURE"
mkdir -p "$SYSTEM_FIXTURE/app/data"
printf '<!doctype html>\n<html><body>system fixture</body></html>\n' > "$SYSTEM_FIXTURE/app/index.html"
printf '{"seed":true}\n' > "$SYSTEM_FIXTURE/app/data/seed.json"
start_and_wait builtin-capsules || { stop_backend || true; fail "带内置胶囊层启动失败"; }
"$PY" - "$PORT" <<'CAPASSERT' || { stop_backend; fail "内置胶囊层断言未通过"; }
import json, os, sys, urllib.error, urllib.parse, urllib.request

base = f"http://127.0.0.1:{int(sys.argv[1])}"


def call(path, method="GET", data=None, headers=None):
    req = urllib.request.Request(base + path, data=data, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), exc.headers


listing = json.loads(call("/api/capsules")[1])
sysdir = listing.get("system_capsules_dir") or ""
assert sysdir, "系统层目录没定位到（仓库 capsules/ 为空？先 make capsules）"
sys_caps = [c for c in listing["capsules"] if c.get("source") == "system"]
assert len(sys_caps) >= 1, f"一个内置胶囊都没有：{[c.get('relpath') for c in sys_caps]}"
assert all(c.get("writable") is False for c in sys_caps), "内置层不该是可写"
# 随包自带的 TiddlyWiki：打包时从官网下载的单文件 HTML（make capsules 也会取）
tw = next((c for c in sys_caps if c["relpath"] == "tiddlywiki.html"), None)
assert tw is not None, f"随包胶囊里缺 tiddlywiki.html：{[c['relpath'] for c in sys_caps]}"
sys_file = os.path.join(sysdir, "tiddlywiki.html")
before = open(sys_file, "rb").read()
assert len(before) > 1_000_000 and b"tiddlywiki" in before.lower(), \
    f"tiddlywiki.html 不像官方单文件产物（{len(before)} 字节）：重新 make capsules"

# 1) 内置胶囊能打开，且带「单文件应用能活」的页面头（eval / https: / no-store / ETag）
page = "/capsules/" + urllib.parse.quote(tw["url_path"])
status, body, headers = call(page)
assert status == 200 and body == before, f"内置胶囊页面打不开或内容不对：{page} HTTP {status}"
assert headers.get("Cache-Control") == "no-store" and headers.get("ETag"), "内置胶囊页面缺 no-store / ETag"
csp = headers.get("Content-Security-Policy", "")
assert "unsafe-eval" in csp and "https:" in csp.split("script-src")[-1].split(";")[0], \
    f"内置胶囊页面 CSP 不完整：{csp!r}"
assert "https:" in csp.split("frame-src")[-1].split(";")[0], \
    f"内置胶囊的 frame-src 缺 https:：官方插件库（tiddlywiki.com 的跨源 iframe）会静默加载失败：{csp!r}"
status, _, headers = call(page, method="OPTIONS")
assert status == 200 and headers.get("DAV"), f"内置胶囊 OPTIONS 必须 200 + DAV：HTTP {status}"
status, _, headers = call(page, method="HEAD")
etag = headers.get("ETag")
assert status == 200 and etag, f"内置胶囊 HEAD 必须给 ETag：HTTP {status}"
print(f"PASS 内置胶囊层：{len(sys_caps)} 个（{', '.join(c['relpath'] for c in sys_caps)}），"
      f"tiddlywiki 页面 / DAV / ETag 都对")

# 2) 保存：内置层只读，但**第一次保存要落成用户层副本**（copy-on-write）——
#    这正是「装完自带 TiddlyWiki，改完能存」的关键：随包文件只升级、不被用户编辑污染。
#    TiddlyWiki 的 put.js 就是这样：OPTIONS 探到 DAV → HEAD 取 ETag → PUT 带 If-Match。
user_dir = listing.get("capsules_dir") or ""
assert user_dir, "这一相 capsules_dir 该已配置（保存需要可写用户层）"
user_file = os.path.join(user_dir, "tiddlywiki.html")
assert not os.path.exists(user_file), "内置胶囊的保存断言要求用户层还没有同名副本"

saved = b"<!doctype html>\n<html><body><h1>TiddlyWiki \xe9\xaa\x8c\xe6\x94\xb6</h1></body></html>\n"
status, _, headers = call(page, method="PUT", data=saved,
                          headers={"If-Match": etag, "Content-Type": "text/html;charset=UTF-8"})
assert status == 204, f"内置胶囊第一次保存该 204（落成用户副本），实际 HTTP {status}：{headers}"
assert open(user_file, "rb").read() == saved, f"保存没落到用户层副本：{user_file}"
assert open(sys_file, "rb").read() == before, "内置文件被写坏了（升级不该覆盖/被用户编辑污染）"
status, body, headers = call(page)
assert status == 200 and body == saved and headers.get("ETag") not in (None, etag), \
    "保存后 GET 该命中用户副本并给新 ETag"
after = json.loads(call("/api/capsules")[1])
tw_after = [c for c in after["capsules"] if c["relpath"] == "tiddlywiki.html"]
assert len(tw_after) == 1 and tw_after[0]["source"] == "user" and tw_after[0]["writable"] is True, \
    f"保存后列表该只留用户层那一份（用户层遮蔽内置层）：{tw_after}"
status, _, _ = call(page, method="PUT", data=b"x", headers={"If-Match": etag})
assert status == 412, f"过期 If-Match 应该 412（TiddlyWiki 据此报编辑冲突），实际 HTTP {status}"
print("PASS 内置胶囊保存：第一次 PUT 落成用户层副本（204 + 新 ETag）、随包文件未动、过期 If-Match 412")

# 3) 这条规则对**任何**内置胶囊都成立（不是给 tiddlywiki 特判）：目录型胶囊（hello/index.html）
#    同样首存落成用户副本，随包原件不动。产品代码里没有任何按名字分支。
hello = next((c for c in sys_caps if c["relpath"] == "hello/index.html"), None)
if hello is not None:
    hello_page = "/capsules/" + urllib.parse.quote(hello["url_path"])
    hello_sys = os.path.join(sysdir, "hello", "index.html")
    hello_before = open(hello_sys, "rb").read()
    _, _, h = call(hello_page, method="HEAD")
    saved2 = b"<!doctype html>\n<html><body>hello user copy</body></html>\n"
    status, _, _ = call(hello_page, method="PUT", data=saved2,
                        headers={"If-Match": h.get("ETag"), "Content-Type": "text/html;charset=UTF-8"})
    assert status == 204, f"目录型内置胶囊首次保存该 204，实际 HTTP {status}"
    hello_user = os.path.join(user_dir, "hello", "index.html")
    assert open(hello_user, "rb").read() == saved2, "目录型胶囊的保存没落到用户层副本"
    assert open(hello_sys, "rb").read() == hello_before, "目录型胶囊的随包原件被写坏了"
    print("PASS 内置胶囊保存对目录型胶囊同样生效（copy-on-write 与文件形态、名字无关）")

# 4) 内置层自带的**出厂数据**：入口被复制到用户层后，没写过的数据文件仍从内置层读；
#    写入 / 删除只碰用户层，出厂数据永远不动。
fx_entry = "/capsules/verify-system/app/index.html"
fx_data = "/capsules/verify-system/app/data/seed.json"
fx_sys_entry = os.path.join(sysdir, "verify-system", "app", "index.html")
fx_sys_data = os.path.join(sysdir, "verify-system", "app", "data", "seed.json")
fx_before = open(fx_sys_data, "rb").read()
_, _, h = call(fx_entry, method="HEAD")
status, _, _ = call(fx_entry, method="PUT", data=b"<!doctype html>\n<html><body>saved</body></html>\n",
                    headers={"If-Match": h.get("ETag"), "Content-Type": "text/html;charset=UTF-8"})
assert status == 204, f"内置目录型胶囊保存该 204，实际 HTTP {status}"
assert os.path.isfile(os.path.join(user_dir, "verify-system", "app", "index.html")), \
    "保存后用户层该出现该胶囊的目录（父目录要自动建出来）"
status, body, _ = call(fx_data)
assert status == 200 and body == fx_before, \
    f"没写过的出厂数据该继续从内置层读到：HTTP {status} {body[:60]!r}"
status, _, _ = call(fx_data, method="PUT", data=b'{"user":1}\n', headers={"Content-Type": "application/json"})
assert status == 204, f"沙盒写入内置胶囊的数据该落用户层：HTTP {status}"
status, body, _ = call(fx_data)
assert status == 200 and body == b'{"user":1}\n', f"写入后该读用户层：HTTP {status} {body[:60]!r}"
status, _, _ = call(fx_data, method="DELETE")
assert status == 204, f"删除用户层数据该 204：HTTP {status}"
assert open(fx_sys_data, "rb").read() == fx_before, "出厂数据被删/被改了（删除只该动用户层）"
status, body, _ = call(fx_data)
assert status == 200 and body == fx_before, \
    f"删掉用户副本后该回落到出厂数据：HTTP {status} {body[:60]!r}"
print("PASS 内置胶囊出厂数据：入口复制后仍可读、写入/删除只动用户层、出厂文件始终不变")
CAPASSERT
stop_backend || fail "内置胶囊层后端没停下来"
rm -rf "$SYSTEM_FIXTURE"
SYSTEM_CAPS_DIR="/nonexistent"

say "4/4 热启动（同一份代码第二次跑，进程刚退出）"
stop_backend || fail "上一轮后端没停下来"
start_and_wait warm || { stop_backend || true; fail "热启动失败"; }
WARM="$READY_SECONDS"
echo "就绪耗时：${WARM}s"
stop_backend || fail "后端没停下来"

"$PY" - "$REPORT" "$COLD" "$WARM" "$REQ_TIMES" <<'PY'
import json, sys
report, cold, warm, req_times = (
    sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4])
with open(req_times) as fh:
    request_seconds = json.load(fh)
out = {
    "mode": "python",
    "cold_start_seconds": cold,
    "warm_start_seconds": warm,
    "request_seconds": request_seconds,
    "note": "cold = 后端在本机第一次启动（页缓存冷热程度取决于系统，非严格冷启动）；warm = 紧接着第二次启动",
}
with open(report, "w") as fh:
    json.dump(out, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY

if [ "$SKIPPED" -gt 0 ]; then
  say "全绿（${SKIPPED} 段跳过：缺外部依赖，见上面的 SKIP 行）"
else
  say "全绿"
fi
cat <<EOF
  启动命令      ${BACKEND_CMD[*]}
  首次启动      ${COLD}s
  热启动        ${WARM}s
  报告          build/backend-verify.json
EOF

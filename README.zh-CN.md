[English](README.md) | 简体中文

# ihub

极轻、极快、低内存的本地优先个人桌面启动器、信息墙、单文件 HTML 胶囊容器与语言无关插件网关 —— 基于 **Go + Wails v3** 单核打造。

## 核心特性

- **单一 Go 底座，兼顾桌面端与无桌面服务端**：一套代码即可无 cgo（`-tags purego`）构建 macOS / Windows / Linux 原生桌面应用，并直接通过官方 Server Build（`-tags server`）编出约 **11 MB** 静态 Linux 二进制部署到 Docker / 家庭服务器提供 Web 版。
- **低内存双策略 WebView 生命周期（日常静默 ~26–36 MiB）**：
  - **常驻层（零 WebView）**：系统托盘、全局快捷键、本地 HTTP 服务，平时 0 插件进程。
  - **启动器轻窗（`NSPanel` WebView）**：非激活跨全屏浮窗，完整支持中文拼音 IME 与富预览；关闭先隐藏实现高频连用 0 ms 瞬开，连续空闲超过阈值后自动销毁释放。搜索支持拼音首字母（`hd`）、全拼（`handian`）与首字母全拼混输（`hdian`）。
  - **信息墙重窗（按需 WebView）**：关闭即刻销毁、打开再创建，配合 `localStorage` 首屏缓存。
- **语言无关的按需插件网关**：
  - 目录即插件：`~/.ihub/plugins/<id>/` 包含 `manifest.json`、任意语言的可执行后端、可选静态前端 `panel/`。
  - 跨平台统一 **HTTP/1.1 (+ SSE)** + 一次性随机 `X-IHub-Token`：Unix 优先 UDS（`0600`），Windows 或不支持 UDS 的插件走 `127.0.0.1:0` + stdout JSON 握手。
  - **按需拉起 + 空闲回收 + SWR 缓存**：平时 0 进程；支持 `cache_ttl` 本地缓存秒出后异步刷新，以及极少数后台任务声明 `background_interval` 到点短暂拉起后退出。
  - **纵深安全边界**：插件面板托管于独立源 `<id>.ihub.localhost` 并施加严格 CSP；插件安装/卸载与设置写入均需管理令牌 + 同源校验，并在界面确认后执行。
- **内置轻量剪贴板**：本地索引与图片存储、智能分类去重、置顶检索，以及带密码管理器隐私过滤的 macOS 剪贴板监听。
- **File-over-App 目录收敛（`~/.ihub/`）**：手写配置（保注释 `ihub.yaml`）与运行态数据分离，插件数据隔离在 `data/<id>/`，写入采用 ETag 冲突保护。
- **原生中英双语（`zh-CN` / `en`）**：CLI、HTTP 接口、Web/桌面界面与插件清单全面原生支持双语。

## 架构总览

```text
internal/
├── config/      ~/.ihub 路径契约、保注释 ihub.yaml、.env
├── i18n/        中英双语文案库
├── wall/        信息墙布局存储与 ETag 冲突校验
├── capsule/     胶囊托管与原子数据读写
├── cards/       书签/服务等内置卡片存储与抓取
├── clipboard/   剪贴板存储与 macOS 监听
├── plugin/      插件管理器：发现、代理、SWR 缓存、空闲/忙碌回收、双模式与 Release 安装
├── plugkit/     独立插件启动库（鉴权、UDS/TCP、优雅退出）
├── launcher/    桌面运行器（Wails v3 / purego）与系统托盘
└── server/      桌面端与无头服务端共用的 net/http 路由
web/             内嵌 React 前端（信息墙、启动器、工具面板、设置）
examples/        极简纯 Go 参考插件
```

## 快速开始

```bash
# 运行全部单元测试
make test

# 构建服务端 / CLI 单二进制
make build-server
./bin/ihub health
./bin/ihub serve --port 8790

# 通过 CLI 管理内置剪贴板历史
./bin/ihub clipboard add "https://wails.io"
./bin/ihub clipboard list --json

# 编译并链接纯 Go 参考示例插件
CGO_ENABLED=0 go build -o examples/plugins/hello-world/hello-world ./examples/plugins/hello-world
./bin/ihub plugin link ./examples/plugins/hello-world
./bin/ihub plugin list
./bin/ihub hello 小明            # 插件命令（manifest.json 的 `cli`），启动器中输入同样可用

# 打包 macOS 零 cgo 桌面应用
make package-macos
open bin/ihub.app

# 交叉编译 Linux amd64 静态服务端二进制（用于 Docker / 家庭服务器）
make build-linux
```

## 启动器快捷面板（`manifest.json` → `launcher`）

适合在启动器浮窗里“用完即走”的轻量工具，可以声明启动器快捷面板而不打开浏览器页面：

```json
"panel": "panel",
"launcher": { "quick_panel": "panel/quick.html" }
```

- `quick_panel` 解析后必须位于 `panel` 目录内（支持插件根相对路径 `"panel/quick.html"`、`panel` 目录内相对路径 `"quick.html"`、包含 `index.html` 的子目录，或写 `"."` / `"panel/index.html"` 直接复用主面板）。越界路径与 `.` 隐藏段会在 manifest 加载时被拒绝；该字段可选，不声明的插件行为完全不变。
- 启动器在固定 680×460 窗口内以 `?surface=launcher`（有初始查询时附 `&q=…`）加载它，顶部由宿主提供统一的返回（`Esc`）和打开完整面板（`⌘O` 或右上角按钮，浏览器直达 `panel_url`）。退出或启动器隐藏时 iframe 直接卸载，底层搜索框文字保留。
- **命令栏舞台模式**：外部 `quick_panel` 插件挂载在启动器**常驻顶栏下方**的舞台区（搜索文字、chip 与输入法保护均保留）。对带快捷面板的插件敲 `命令名 + Space` 或对其工具行按 Enter 即可进入舞台。面板应在 `?surface=launcher` 下隐藏自带搜索框，由顶部命令栏统一驱动。
- **宿主侧栏子导航桥（窄图标轨 + 子侧栏）**：宿主处于窄图标轨模式时向当前插件 iframe 发送 `{type: "ihb:subnav-attach"}`（退出窄轨时发送 `{type: "ihb:subnav-detach"}`）。插件收到后隐藏自身内置侧栏，并上报 `{type: "ihb:subnav-model", title, settingsId?, groups: [{label?, items: [{id, label, badge?, active?}]}]}`（变更时持续同步）。用户点击宿主侧栏项时宿主回传 `{type: "ihb:subnav-select", id}`，插件用自身业务逻辑执行点击。独立页根 URL（`http://<id>.ihub.localhost:<port>/`）直接返回插件 HTML，不再使用 iframe 外壳。
- **宿主 → 面板 `postMessage`**：`{type: "ihub:theme", theme}`、`{type: "ihub:init", theme, query, lang}`、`{type: "ihub:focus-input"}`、`{type: "ihub:query-change", query, sub, slots, flags, argv, ready}`（防抖发送，输入法组词期间暂停）、`{type: "ihub:command-submit", ...同结构}`（舞台激活时顶栏 Enter 只发给舞台，不再同时跑 CLI 文本输出）以及 `{type: "ihub:nav", dir}`。
- **面板 → 宿主 `postMessage`**（同时校验 `event.source` 与精确 `event.origin`，仅接受白名单动作）：`ihub:ready`、`ihub:back`（舞台模式下把焦点交还顶栏，舞台保留）、`ihub:close`（隐藏启动器）、`ihub:open-full`（只打开该插件自身的完整面板 URL，不接受 iframe 传入任意网址）、`ihub:copy` `{text}`、`ihub:paste` `{text, auto_paste?}`（由宿主经同源 `/api/clipboard/write-and-paste` 写入剪贴板；macOS 桌面版有辅助功能权限时先隐藏启动器再模拟 ⌘V，并回发 `{type: "ihub:paste-result", ok, pasted, code}`）。
- **Esc 归属**：启动器已关闭原生 `HideOnEscape`，避免 AppKit 在 DOM/iframe 处理前截获 Esc；层级化 Esc 统一由启动器 JS 处理（面板内 Esc → 焦点回顶栏；顶栏 Esc → 清空参数 → 退出舞台 → 清空搜索词 → 隐藏启动器）。

## 插件命令行（`manifest.json` → `cli`）

插件在 `manifest.json` 里声明 `cli` 即可同时拥有终端命令（`ihub <命令> ...`）和启动器命令行模式，无需改宿主代码。每个叶子节点映射到**该插件自身的一个 HTTP 路由**，因此终端与启动器（`POST /api/commands/run`）共用同一个 argv 解析器和后端处理逻辑：

```json
{
  "cli": {
    "command": "zdic",
    "help": { "en": "Look up on Zdic", "zh-CN": "在汉典查字词" },
    "method": "GET",
    "path": "/api/zdic",
    "params": [
      { "name": "words", "key": "q", "positional": true, "nargs": "*", "join": " ", "help": "要查询的字或词" },
      { "name": "traditional", "short": "t", "type": "bool", "default": false, "help": "繁体字形" }
    ]
  }
}
```

- **单命令或子命令**：可直接声明 `method`/`path`/`params`，或声明 `subcommands: [{"name", "help", "method", "path", "params", "implicit", "interactive", "format", "render", "timeout_seconds"}]`。某个子命令设 `implicit: true` 时，`ihub memos 今天` 会自动执行 `memos new 今天`。`interactive: true` 的命令在启动器中被拒绝执行。可选 `render: "list"`（可声明在顶层或子命令上）会把 `result.data.items`（或顶层数组）在启动器中渲染为原生列表（字段 `{title, subtitle, badge, copy, url}`；Enter 复制 `copy` 或打开 `url`，`⌘O` 打开 `item.url` 或插件完整面板），无合法 `items` 时自动降级回纯文本；终端的 `text` 与 `--json` 输出完全不变。
- **参数（params）**：`type`（默认 `str`，另有 `int`/`float`/`bool` 开关）、`positional`、`nargs`（`?`/`*`/`+`）、`choices`、`short`、`default`、`required`（默认规则：非 `?` 的位置参数未写 `default` 即视为必填；`nargs: "*"` 若可留空需写 `"default": []` 或 `"required": false`）、`help`（字符串或 `{en, zh-CN}`）、`in`（`query`/`body`/`path`）、`key`（映射到 HTTP 的字段名）、`join`（把多值位置参数用指定分隔符拼成一个字符串）。路径中的 `{name}` 占位符自动绑定同名参数；其余参数在 GET/HEAD/DELETE 默认走 `query`，在 POST/PUT/PATCH 默认走 JSON `body`。
- **输出约定**（终端和启动器共用同一份 `result.text`；`--json` 始终等于 HTTP 响应体）：人类可读文本按优先级选取 ① 插件响应 JSON 中附带的 `text` 字段（`text_field` 可改字段路径，`"-"` 表示禁用）→ ② `format` 模板（支持简单 `{{字段}}`/`{{a.b}}` 占位符以及 Go `text/template` 的 `range`/`if`，内置 `get`、`join`、`trunc`、`default`、`json`、`bytesH`、`first` 函数）→ ③ 内置通用智能排版（键值对齐、字符串数组编号、列表摘要、自动过滤噪音字段）。参数错误退出码为 `2`；插件执行失败退出码为 `1` 并提取 `error`/`hint`。启动器结果卡片支持原始 JSON 切换、一键复制、打开链接，以及（插件有面板时）`⌘O` 一键直达完整面板（浏览器直接打开 `panel_url`，不加载工作台 SPA）。主列表中同一插件的工具行与命令行合并为一行：Enter 打开工具，Tab（或精确命令名 + 空格）进入命令参数模式，空格保留为普通多词搜索字符。
- **复用运行中的宿主**：`ihub`/`serve` 运行时写入 `run/host.json`（`0600`）。终端执行插件命令时，若发现本机已有同一配置目录的宿主在运行（通过 `/api/health` 的 PID 与 `config_root` 双重校验），命令会在该宿主进程内执行——像 `rclone` 这类有状态插件因此留在原进程中，不会另起临时子进程；无宿主运行时则回退到本地按需拉起的插件 Manager（使用按 PID 隔离的独立 socket）。
- **HTTP 接口**：`GET /api/commands` 返回本地化命令目录；`POST /api/commands/run` 需要管理令牌并通过同源校验，执行成功返回 HTTP 200 `{ok: true, result}`（即使命令退出码非 0），未知命令/交互式命令/非法请求返回 400 `{ok: false, error, hint}`。
- **内置插件命令**：自带 `links`、`services`（`list`/`probe`）、`rss`（`list`/`items`/`refresh`）和 `vitals`。`cli.command` 不得与宿主保留命令（如 `plugin`、`serve`）重名。

## 配置与数据目录（`~/.ihub/`）

```text
~/.ihub/
├── ihub.yaml          # 唯一人类主配置（保留 YAML 注释）
├── .env               # 机密文件（0600 权限，不入 Git）
├── state/             # 程序高频状态（layout.json 等）
├── data/<plugin-id>/  # 插件持久化数据（IHUB_DATA_DIR）
├── cache/             # 可随时清理的缓存（SWR、图标、日志）
├── plugins/           # 插件包或软链接目录
├── capsules/          # 单文件 HTML 胶囊（目录扫描即真源）
└── run/               # 运行期 UDS socket 与宿主发现文件（0600）
```

## 文档

- [English README](README.md)
- [工程规范 (`AGENTS.md`)](AGENTS.md)
- [参与贡献 (`CONTRIBUTING.md`)](CONTRIBUTING.md)
- [安全说明 (`SECURITY.md`)](SECURITY.md)

## 许可

[MIT](LICENSE)

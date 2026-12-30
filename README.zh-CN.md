[English](README.md) | 简体中文

# ihub

极轻、极快、低内存的本地优先个人桌面启动器、信息墙、单文件 HTML 胶囊容器与语言无关插件网关 —— 基于 **Go + Wails v3** 单核打造。

## 核心特性

- **单一 Go 底座，兼顾桌面端与无桌面服务端**：一套代码即可无 cgo（`-tags purego`）构建 macOS / Windows / Linux 原生桌面应用，并直接通过官方 Server Build（`-tags server`）编出约 **11 MB** 静态 Linux 二进制部署到 Docker / 家庭服务器提供 Web 版。
- **低内存双策略 WebView 生命周期（日常静默 ~26–36 MiB）**：
  - **常驻层（零 WebView）**：系统托盘、全局快捷键、本地 HTTP 服务，平时 0 插件进程。
  - **启动器轻窗（`NSPanel` WebView）**：非激活跨全屏浮窗，完整支持中文拼音 IME 与富预览；关闭先隐藏实现高频连用 0 ms 瞬开，连续空闲超过阈值后自动销毁释放。
  - **信息墙重窗（按需 WebView）**：关闭即刻销毁、打开再创建，配合 `localStorage` 首屏缓存。
- **语言无关的按需插件网关**：
  - 目录即插件：`~/.ihub/plugins/<id>/` 包含 `manifest.json`、任意语言的可执行后端、可选静态前端 `panel/`。
  - 跨平台统一 **HTTP/1.1 (+ SSE)** + 一次性随机 `X-IHub-Token`：Unix 优先 UDS（`0600`），Windows 或不支持 UDS 的插件走 `127.0.0.1:0` + stdout JSON 握手。
  - **按需拉起 + 空闲回收 + SWR 缓存**：平时 0 进程；支持 `cache_ttl` 本地缓存秒出后异步刷新，以及极少数后台任务声明 `background_interval` 到点短暂拉起后退出。
  - **纵深安全边界**：插件面板托管于独立源 `<id>.plugins.localhost` 并施加严格 CSP；插件安装/卸载与设置写入均需管理令牌 + 同源校验，并在界面确认后执行。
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

# 打包 macOS 零 cgo 桌面应用
make package-macos
open bin/ihub.app

# 交叉编译 Linux amd64 静态服务端二进制（用于 Docker / 家庭服务器）
make build-linux
```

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
└── run/               # 运行期 UDS socket（0600）
```

## 文档

- [English README](README.md)
- [工程规范 (`AGENTS.md`)](AGENTS.md)
- [参与贡献 (`CONTRIBUTING.md`)](CONTRIBUTING.md)
- [安全说明 (`SECURITY.md`)](SECURITY.md)

## 许可

[MIT](LICENSE)

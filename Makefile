# ihub 构建入口（薄壳，真正逻辑都在 packaging/ 与 web/ 里）
#
#   make install-backend  把当前代码装成 `ihub` 命令（uv tool install，PyPI 同款 wheel）
#   make verify-versions  版本一致性（Python / 前端 / Tauri / Cargo 同一版本号）
#   make wheel            构建可发布的 wheel（前端 + 胶囊一起打进包）
#   make publish          只上传 wheel 到 PyPI（需要 UV_PUBLISH_TOKEN）
#   make verify-backend   起 Python 后端、断言核心工具 + cells 产地注册表 + 真实数据（rss/scheduler）+ /api/settings、/api/capsules、量启动耗时
#   make verify-settings  Rust 与 Python 两侧的设置契约（加配置键必跑；不需要 Rust 工具链）
#   make verify-icons     图标接线：声明处的图标名都必须画得出来（静默回落成通用插件图是这里拦的）
#   make web              构建前端 → web/dist/
#   make app              完整装机包：前端 + 胶囊 + tauri build（**不再内嵌 Python 运行时**）
#   make install          一条命令装机：按需构建 → 退 App → 归档旧包 → 装 /Applications → 复核 → 重启
#                         （已是最新则秒过；--force / --no-build / --no-restart 见脚本头）
#   make install-hooks    装 git post-commit hook：main 上每次提交后台自动 make install（可 uninstall-hooks 卸）
#   make verify-app       装机版端到端验收：装到干净路径 → 起真 App → 见 docs/packaging.md
#   make smoke            真实 Chrome 端到端冒烟（需要先 make web）
#   make verify-cli       三面对账：MCP tools/list + CLI --json ≡ HTTP body（需后端在跑）
#   make verify-api-origin 前端地址纪律：不许出现相对 /api 调用（桌面壳 origin ≠ 后端，会变成 HTTP 200）
#   make verify-plugins   外置插件机制：示例插件装入 → 三面 + 格子桥自动出现、disabled 全消失（自起测试后端）
#   make verify-tiddlywiki 随包 TiddlyWiki 自动保存：真 Chrome 新建 tiddler → 自动 PUT → 用户层副本（自起测试后端）
#   make dashboard        一条命令起完整信息墙（构建前端 → uv run ihub gui）
#
# 目标平台目前只有 macOS（Tauri 壳）。Windows/Linux 见 docs/packaging.md。

.PHONY: open-app dev-plugin capsules verify-versions wheel publish install-backend verify-backend verify-cli verify-api-origin verify-i18n verify-plugins verify-tiddlywiki verify-settings verify-icons verify-edit-mode verify-plugin-hotload web app install install-hooks uninstall-hooks verify-app smoke dashboard plugin-list help

help:
	@sed -n '2,20p' Makefile | sed 's/^# \{0,1\}//'

capsules:
	./scripts/build-capsules.sh

verify-versions:
	./scripts/check-versions.sh

# 发布用的 wheel：三个产物必须先就位，否则 hatch 的 force-include 会直接报错。
wheel: verify-versions web capsules
	rm -rf dist
	uv build --wheel

# 只传 wheel：sdist 需要用户本机有 npm/node 先构建前端，不适合作为默认安装路径。
publish: wheel
	uv publish dist/*.whl

# 打开装机版 App，并摘掉当前 shell 里可能残留的隔离变量。
# 直接用 `open -a` 时，App 会继承不管哪来的 IHUB_CONFIG_DIR，于是后端读临时配置根——
# 症状是 /api/tools 只剩几个工具、设置页里的路径在 /var/folders。
open-app:
	@env -u IHUB_CONFIG_DIR -u IHUB_LANG -u IHUB_SETTINGS_FILE -u IHUB_PORT open -a /Applications/ihub.app
	@echo "已拉起 /Applications/ihub.app（不继承 IHUB_* 隔离变量）"

# 本地开发插件：把插件目录软链进 build/dev-config，起一个 --reload 后端（改 plugin.py / locales 自动重起）。
#   make dev-plugin PLUGIN=~/Projects/ihub-plugins/zdic [PORT=8790]
dev-plugin:
	./scripts/dev-plugin.sh "$(PLUGIN)" $(if $(PORT),--port $(PORT),)

# 本机把当前代码装成 `ihub` 命令（PyPI 同款路径）。
# 坑：`uv tool install . --force` 会静默复用缓存 wheel（版本号没变时），
# 所以先 uv cache clean ihub-app；装完用 `ihub --version` 与 web/dist 的哈希核对。
install-backend:
	# 发行名换过两次（`ihub` → `ihub-app`，中间短暂用过 `inkandcoin-ihub`）：旧工具都提供同一个
	# `ihub` 命令，不清掉就会留着上一版后端在 PATH 上。
	@for old in ihub inkandcoin-ihub; do uv tool uninstall $$old >/dev/null 2>&1 || true; done
	uv cache clean ihub-app --force
	# 按 uv.lock 里的版本装：`uv tool install` 会**重新解析**依赖，`fastapi>=0.141.1` 会挑到
	# 0.165.1，而那个版本的 telemetry 中间件在 /api/health 上直接 500（实测）。
	uv export --frozen --no-dev --no-hashes --format requirements-txt \
		| grep -v '^-e ' | grep -v '^#' | grep -v '^    ' | grep -v '^$$' > /tmp/ihub-pins.txt
	uv tool install . --force --constraints /tmp/ihub-pins.txt
	@echo "已安装 → $$(command -v ihub)"
	@ihub --version

verify-backend:
	./packaging/verify-backend.sh

# 三面验收（MCP stdio 握手 + CLI --json 与 HTTP 同 body；先起后端：uv run ihub gui --no-open）
verify-cli:
	cd web && node verify-cli.mjs

# 前端地址纪律（静态，不需要后端）：桌面壳里页面 origin 是 tauri://localhost，相对 /api 会被壳
# 回成 index.html + 200（症状就是「卸载失败：HTTP 200」）
verify-api-origin:
	cd web && node verify-api-origin.mjs

# 插件验收：自己拉测试后端（空闲口，不碰 8790），装入→断言→disabled→清理→仓库零改动
verify-i18n:
	cd web && node ../scripts/verify-i18n.mjs

verify-plugins:
	uv run python scripts/verify-plugin-install.py
	cd web && node verify-plugins.mjs

# 插件热加载：GUI 运行期间在文件系统上装入 / 停用 / 删除插件，后端工具表与侧栏自己跟上（自起测试后端，不碰 8790）
verify-plugin-hotload:
	cd web && node verify-plugin-hotload.mjs

# 随包 TiddlyWiki 的自动保存（真 Chrome + 真 PUT）：自己拉临时配置的测试后端
verify-tiddlywiki:
	cd web && node verify-tiddlywiki-save.mjs

verify-settings:
	./tauri/scripts/verify-settings-parity.sh

# 图标接线（静态，不需要后端）：所有声明处的图标名都必须在 Icon.tsx 里画出来
verify-icons:
	node scripts/verify-icons.mjs

# 桌面编辑态（需后端在跑）：进/出编辑态、组件库加回、移除、拖放到指定位置
verify-edit-mode:
	cd web && node verify-edit-mode.mjs

web:
	cd web && npm run build

# 一次把 .app 打出来：beforeBuildCommand 会自己再跑一遍前端 + 胶囊（幂等）。
# 后端**不在包里**：壳启动时用已安装的 ihub（见 tauri/src/backend.rs）。
app:
	cd tauri && tauri build --bundles app

# 装机到 /Applications（本机自用）。脚本自带输入指纹：没改构建输入就秒过，不会白构建。
# 额外参数：make install ARGS="--force" / "--no-build" / "--no-restart"
install:
	./packaging/install-app.sh $(ARGS)

# 可选：main 上的每次提交按需自动装机（分钟级，会退出并重启 App）。
# 卸掉：make uninstall-hooks
install-hooks:
	@mkdir -p .git/hooks
	@chmod +x packaging/git-hooks/post-commit
	@ln -sf "$(CURDIR)/packaging/git-hooks/post-commit" .git/hooks/post-commit
	@echo "已装 post-commit hook → .git/hooks/post-commit"
	@echo "  它按需自动装机（IHUB_AUTOINSTALL=0 可关）；插件在独立仓库，不随核心提交同步"

uninstall-hooks:
	@rm -f .git/hooks/post-commit
	@echo "已卸 hook（手动装机仍是：make install；插件请用 ihub plugin install）"

# 插件清单：核心（随包分发）/ 第三方（可装卸）+ 各自启用状态
plugin-list:
	uv run ihub plugin list

# 装机版端到端验收（默认验 release 包；换包：make verify-app ARGS="<.app 路径>"）
verify-app:
	./tauri/scripts/verify-packed-app.sh $(ARGS)

smoke:
	cd web && npm run smoke

# 一条命令起「完整信息墙」：先确保 web/dist 在（force-include 的硬要求），再起服务。
# 已经构建过前端的话，这一步是幂等的秒过。
dashboard: web
	uv run ihub gui

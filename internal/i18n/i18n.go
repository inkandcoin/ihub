// Package i18n provides lightweight English (en) and Simplified Chinese (zh-CN)
// localization for CLI output, HTTP API responses, and plugin manifests.
package i18n

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"gopkg.in/yaml.v3"
)

const (
	LocaleEN   = "en"
	LocaleZhCN = "zh-CN"
)

// NormalizeLocale canonicalizes a locale string to "en" or "zh-CN", or "" for "auto".
func NormalizeLocale(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || strings.EqualFold(s, "auto") {
		return ""
	}
	lower := strings.ToLower(strings.ReplaceAll(s, "_", "-"))
	switch {
	case strings.HasPrefix(lower, "zh"):
		return LocaleZhCN
	case strings.HasPrefix(lower, "en"):
		return LocaleEN
	default:
		return s
	}
}

// DetectSystemLocale inspects IHUB_LOCALE, LC_ALL, and LANG.
func DetectSystemLocale() string {
	for _, key := range []string{"IHUB_LOCALE", "LC_ALL", "LANG"} {
		val := strings.TrimSpace(os.Getenv(key))
		if val == "" || strings.EqualFold(val, "c") || strings.EqualFold(val, "posix") {
			continue
		}
		base := strings.Split(val, ".")[0]
		if norm := NormalizeLocale(base); norm != "" {
			return norm
		}
	}
	return LocaleEN
}

// ResolveLocale resolves: explicit override > configured setting > system locale.
func ResolveLocale(override, configured string) string {
	if norm := NormalizeLocale(override); norm != "" {
		return norm
	}
	if norm := NormalizeLocale(configured); norm != "" {
		return norm
	}
	return DetectSystemLocale()
}

// LocalizedText accepts either a plain string or a locale map (`{"en": "...", "zh-CN": "..."}`).
type LocalizedText struct {
	Plain string
	Map   map[string]string
}

// Resolve picks the best translation for locale, falling back cleanly.
func (lt LocalizedText) Resolve(locale, fallback string) string {
	if len(lt.Map) > 0 {
		if v, ok := lt.Map[locale]; ok && strings.TrimSpace(v) != "" {
			return v
		}
		lang := strings.ToLower(strings.Split(locale, "-")[0])
		for k, v := range lt.Map {
			if strings.HasPrefix(strings.ToLower(k), lang) && strings.TrimSpace(v) != "" {
				return v
			}
		}
		if v, ok := lt.Map[LocaleEN]; ok && strings.TrimSpace(v) != "" {
			return v
		}
		if v, ok := lt.Map[LocaleZhCN]; ok && strings.TrimSpace(v) != "" {
			return v
		}
		for _, v := range lt.Map {
			if strings.TrimSpace(v) != "" {
				return v
			}
		}
	}
	if strings.TrimSpace(lt.Plain) != "" {
		return lt.Plain
	}
	return fallback
}

func (lt *LocalizedText) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err == nil {
		lt.Plain = s
		lt.Map = nil
		return nil
	}
	var m map[string]string
	if err := json.Unmarshal(data, &m); err != nil {
		return err
	}
	lt.Plain = ""
	lt.Map = m
	return nil
}

func (lt LocalizedText) MarshalJSON() ([]byte, error) {
	if len(lt.Map) > 0 {
		return json.Marshal(lt.Map)
	}
	return json.Marshal(lt.Plain)
}

func (lt *LocalizedText) UnmarshalYAML(value *yaml.Node) error {
	if value.Kind == yaml.ScalarNode {
		lt.Plain = value.Value
		lt.Map = nil
		return nil
	}
	var m map[string]string
	if err := value.Decode(&m); err != nil {
		return err
	}
	lt.Plain = ""
	lt.Map = m
	return nil
}

var catalogs = map[string]map[string]string{
	LocaleEN: {
		"err.origin_denied":                   "isolated HTML origin cannot access host /api/* endpoints",
		"err.conflict":                        "resource modified concurrently (ETag mismatch)",
		"err.not_found":                       "resource not found",
		"err.mgmt_auth_required":              "management token required: send X-IHub-Management-Token (get it via `ihub auth token`)",
		"err.mgmt_bootstrap_denied":           "management token bootstrap is only allowed from this machine's loopback origin",
		"err.confirm_required":                "explicit confirmation (confirmed: true) is required for this action",
		"err.source_required":                 "plugin source (owner/repo, git URL, or local directory) is required",
		"err.id_required":                     "plugin id is required",
		"err.bad_json":                        "invalid JSON request body",
		"err.capsule_library_disabled":        "capsule library is disabled in settings",
		"err.capsule_invalid_name":            "invalid capsule filename",
		"err.capsule_too_large":               "capsule file exceeds the 32 MiB size limit",
		"err.capsule_empty":                   "capsule file is empty",
		"err.capsule_invalid_icon":            "icon must be an emoji/short label, https:// URL, or data:image/ URI",
		"err.capsule_bad_order":               "order must be an integer",
		"err.capsule_bad_host":                "connect host must be an exact host:port (no scheme, wildcard, or spaces)",
		"err.capsule_bad_url":                 "source URL must use https:// or loopback http://",
		"err.capsule_no_backup":               "no recovery backup exists for this capsule",
		"err.capsule_self_contained_locked":   "this capsule embeds user data inside its HTML file and is locked against direct overwrite; export your data or use its built-in upgrader instead",
		"err.capsule_html_put_forbidden":      "standard capsules cannot overwrite their own HTML; save state under ./data/ (or declare ihub-capsule-storage=self-contained)",
		"plugin.installed.release_verified":   "Installed plugin %q (%s) from prebuilt bundle %s (SHA256 verified)",
		"plugin.installed.release_unverified": "Installed plugin %q (%s) from prebuilt bundle %s (no checksum file provided)",
		"plugin.installed.git_clone":          "Installed plugin %q (%s) from source repository %s",
		"err.plugin_not_installed_external":   "plugin %q is not an externally installed plugin (cannot uninstall it here)",
		"cli.health.line":                     "ihub %s · locale=%s · config=%s",
		"cli.plugin.none":                     "No plugins installed. Link one with `ihub plugin link <dir>` or install with `ihub plugin install <source>`.",
		"cli.plugin.linked":                   "Linked plugin %q (%s) -> %s",
		"cli.plugin.removed":                  "Removed plugin %q",
		"cli.plugin.enabled":                  "Enabled plugin %q",
		"cli.plugin.disabled":                 "Disabled plugin %q",
		"cli.capsules.none":                   "No capsules found in %s",
		"tray.toggle_launcher":                "Toggle Launcher (%s)",
		"tray.open_wall":                      "Open Information Wall",
		"tray.open_wall_browser":              "Open Information Wall in Browser",
		"tray.open_widget_wall":               "Pinned Floating Wall",
		"tray.always_on_top":                  "Always on Top",
		"tray.quit":                           "Quit ihub",
		"status.host_vitals":                  "Host Vitals",
		"status.capsules":                     "Capsules",
		"status.plugins":                      "Plugins",
		"status.plugins_summary":              "%d installed (%d running)",
		"status.capsules_summary":             "%d single-file apps",
		"status.clipboard":                    "Clipboard",
		"status.clipboard_summary":            "%d saved (%d pinned)",
		"cli.clipboard.none":                  "No clipboard items yet.",
		"cli.clipboard.added":                 "Saved clipboard #%d [%s]: %s",
		"cli.clipboard.pinned":                "Pinned clipboard #%d",
		"cli.clipboard.unpinned":              "Unpinned clipboard #%d",
		"cli.clipboard.deleted":               "Deleted clipboard #%d",
		"cli.clipboard.cleared":               "Cleared %d unpinned clipboard items",
		"cli.clipboard.not_found":             "Clipboard item #%d not found",
		"commands.err.command_required":       "plugin command is required",
		"commands.err.command_unknown":        "unknown plugin command %q",
		"commands.err.command_unknown_hint":   "plugin commands only exist while their plugin is installed and enabled; check `ihub plugin list`",
		"commands.err.sub_required":           "command %s requires a subcommand",
		"commands.err.sub_required_hint":      "available subcommands: %s",
		"commands.err.sub_unknown":            "unknown subcommand %q for %s",
		"commands.err.sub_unknown_hint":       "available subcommands: %s",
		"commands.err.sub_not_allowed":        "command %s does not take a subcommand (%q)",
		"commands.err.interactive":            "%s is interactive and cannot run from the launcher",
		"commands.err.interactive_hint":       "run %s in a terminal instead",
		"commands.err.argv_too_long":          "too many or oversized arguments (limit: 64 tokens / 8000 characters)",
		"commands.err.bad_args":               "invalid arguments for %s",
		"commands.err.bad_args_hint":          "run %s --help for usage",
		"commands.err.http_status":            "plugin returned HTTP %d",
		"commands.err.request_failed":         "plugin command request failed: %v",
		"commands.usage.title":                "Usage:",
		"commands.usage.args":                 "Arguments:",
		"commands.usage.opts":                 "Options:",
		"commands.usage.json_help":            "Output JSON (same body as the HTTP API)",
		"commands.usage.help_help":            "Show this help message and exit",
		"commands.no_commands":                "no plugin CLI commands declared",
		"commands.available":                  "Available plugin commands:",
		"commands.subcommands":                "Subcommands:",
		"cli.output.empty":                    "(empty)",
	},
	LocaleZhCN: {
		"err.origin_denied":                   "隔离的 HTML 来源禁止访问宿主 /api/* 接口",
		"err.conflict":                        "文件已被并发修改（ETag 冲突）",
		"err.not_found":                       "未找到请求的资源",
		"err.mgmt_auth_required":              "需要管理令牌：请携带 X-IHub-Management-Token 请求头（可通过 ihub auth token 查看）",
		"err.mgmt_bootstrap_denied":           "仅允许本机回环地址的受信页面自动获取管理令牌，请在终端运行 ihub auth token 获取",
		"err.confirm_required":                "该操作需要显式确认（confirmed: true）",
		"err.source_required":                 "请提供插件来源（owner/repo、git 地址或本机目录）",
		"err.id_required":                     "缺少插件 ID",
		"err.bad_json":                        "请求体 JSON 格式无效",
		"err.capsule_library_disabled":        "胶囊库已停用，请先在设置中启用",
		"err.capsule_invalid_name":            "胶囊文件名无效",
		"err.capsule_too_large":               "胶囊文件超过 32 MiB 大小限制",
		"err.capsule_empty":                   "胶囊文件为空",
		"err.capsule_invalid_icon":            "图标需为 emoji/短文字、https:// 图片链接或 data:image/ 地址",
		"err.capsule_bad_order":               "排序值必须为整数",
		"err.capsule_bad_host":                "连接白名单需为精确 host:port（不含协议、通配符或空格）",
		"err.capsule_bad_url":                 "来源地址仅支持 https:// 或本机回环 http://",
		"err.capsule_no_backup":               "该胶囊还没有自动恢复备份",
		"err.capsule_self_contained_locked":   "此胶囊将数据保存在 HTML 本体中，已锁定禁止直接覆盖升级（避免丢失数据）；请先在应用内导出数据，或使用其自带升级器",
		"err.capsule_html_put_forbidden":      "标准胶囊禁止回写程序 HTML 本体，请将数据保存到 ./data/ 目录（或显式声明 ihub-capsule-storage=self-contained）",
		"plugin.installed.release_verified":   "已安装插件 %q（%s），预编译包：%s（SHA256 校验通过）",
		"plugin.installed.release_unverified": "已安装插件 %q（%s），预编译包：%s（未附 SHA256 校验文件）",
		"plugin.installed.git_clone":          "已安装插件 %q（%s），来源：克隆源码仓库 %s",
		"err.plugin_not_installed_external":   "插件 %q 不是外部安装的插件，无法在此卸载",
		"cli.health.line":                     "ihub %s · 语言=%s · 配置根目录=%s",
		"cli.plugin.none":                     "尚未安装任何插件。可使用 `ihub plugin link <目录>` 或 `ihub plugin install <来源>` 添加。",
		"cli.plugin.linked":                   "已链接插件 %q（%s）-> %s",
		"cli.plugin.removed":                  "已卸载插件 %q",
		"cli.plugin.enabled":                  "已启用插件 %q",
		"cli.plugin.disabled":                 "已停用插件 %q",
		"cli.capsules.none":                   "%s 中暂无胶囊文件",
		"tray.toggle_launcher":                "唤起/隐藏启动器（%s）",
		"tray.open_wall":                      "打开信息墙",
		"tray.open_wall_browser":              "在浏览器中打开信息桌面",
		"tray.open_widget_wall":               "置顶浮窗信息墙",
		"tray.always_on_top":                  "总在最前",
		"tray.quit":                           "退出 ihub",
		"status.host_vitals":                  "本机状态",
		"status.capsules":                     "胶囊库",
		"status.plugins":                      "插件网关",
		"status.plugins_summary":              "已装 %d 个（运行中 %d）",
		"status.capsules_summary":             "%d 个单文件应用",
		"status.clipboard":                    "剪贴板",
		"status.clipboard_summary":            "已存 %d 条（置顶 %d）",
		"cli.clipboard.none":                  "暂无剪贴板记录。",
		"cli.clipboard.added":                 "已保存剪贴板 #%d [%s]：%s",
		"cli.clipboard.pinned":                "已置顶剪贴板 #%d",
		"cli.clipboard.unpinned":              "已取消置顶剪贴板 #%d",
		"cli.clipboard.deleted":               "已删除剪贴板 #%d",
		"cli.clipboard.cleared":               "已清空 %d 条未置顶剪贴板记录",
		"cli.clipboard.not_found":             "未找到剪贴板记录 #%d",
		"commands.err.command_required":       "缺少插件命令名",
		"commands.err.command_unknown":        "未知的插件命令 %q",
		"commands.err.command_unknown_hint":   "插件需已安装并启用才会提供命令；可先运行 ihub plugin list 查看",
		"commands.err.sub_required":           "命令 %s 需要指定子命令",
		"commands.err.sub_required_hint":      "可用子命令：%s",
		"commands.err.sub_unknown":            "命令 %s 不认识子命令 %q",
		"commands.err.sub_unknown_hint":       "可用子命令：%s",
		"commands.err.sub_not_allowed":        "命令 %s 不支持子命令（%q）",
		"commands.err.interactive":            "%s 是交互式命令，无法在启动器中运行",
		"commands.err.interactive_hint":       "请在终端中运行：%s",
		"commands.err.argv_too_long":          "参数过多或过长（上限：64 个参数 / 8000 字符）",
		"commands.err.bad_args":               "参数无效：%s",
		"commands.err.bad_args_hint":          "运行 %s --help 查看用法",
		"commands.err.http_status":            "插件返回 HTTP %d",
		"commands.err.request_failed":         "插件命令请求失败：%v",
		"commands.usage.title":                "用法：",
		"commands.usage.args":                 "位置参数：",
		"commands.usage.opts":                 "选项：",
		"commands.usage.json_help":            "输出 JSON（与 HTTP 接口响应一致）",
		"commands.usage.help_help":            "显示此帮助信息并退出",
		"commands.no_commands":                "暂无已声明的插件命令",
		"commands.available":                  "可用的插件命令：",
		"commands.subcommands":                "子命令：",
		"cli.output.empty":                    "(空)",
	},
}

// T translates key for locale with optional fmt.Sprintf arguments.
func T(locale, key string, args ...any) string {
	loc := NormalizeLocale(locale)
	if loc == "" {
		loc = LocaleEN
	}
	cat, ok := catalogs[loc]
	if !ok {
		cat = catalogs[LocaleEN]
	}
	tpl, ok := cat[key]
	if !ok {
		tpl = catalogs[LocaleEN][key]
		if tpl == "" {
			tpl = key
		}
	}
	if len(args) == 0 {
		return tpl
	}
	return fmt.Sprintf(tpl, args...)
}

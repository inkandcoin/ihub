package cards

import (
	"strings"
)

var cardsText = map[string]map[string]string{
	"zh-CN": {
		"labels.vms":              "虚拟机",
		"labels.containers":       "容器",
		"labels.memory":           "内存",
		"labels.routers":          "路由器",
		"labels.services":         "服务",
		"labels.middlewares":      "中间件",
		"labels.queries":          "查询",
		"labels.blocked":          "拦截",
		"labels.filtered":         "已过滤",
		"labels.latency":          "耗时",
		"probe.ok":                "{code} · {ms} ms",
		"probe.failed":            "连不上：{error}",
		"probe.warn":              "{code} · {ms} ms（降级响应）",
		"probe.alert":             "{code} · {ms} ms（服务端错误）",
		"summary.link":            "打开",
		"err.request":             "请求失败（{error}）",
		"err.http":                "HTTP {code}",
		"err.not_json":            "这个接口没返回 JSON",
		"err.no_fields":           "返回里没有声明的那几个字段（{id}）",
		"err.missing":             "这张卡已经不在配置里了",
		"err.missing_hint":        "配置里删掉了它；把墙上这个格子也移除即可",
		"err.hint":                "看配置里 {id} 的 url / headers",
		"detail.rule":             "{field} {value} → {status}",
		"links.group.count":       "{count} 个书签",
		"no_group":                "（未分组）",
		"probe.timeout":           "超时",
		"probe.tls":               "TLS 握手失败",
		"probe.connection":        "连接失败",
		"probe.request":           "请求失败",
		"warn.widget_no_type":     "缺少 widget.type",
		"warn.widget_unknown":     "暂不支持的 widget 类型",
		"warn.duplicate":          "重复的卡片 id",
		"warn.bad_id":             "非法的卡片 id",
		"warn.too_many":           "卡片数量超出上限，已截断",
	},
	"en": {
		"labels.vms":              "VMs",
		"labels.containers":       "Containers",
		"labels.memory":           "Memory",
		"labels.routers":          "Routers",
		"labels.services":         "Services",
		"labels.middlewares":      "Middlewares",
		"labels.queries":          "Queries",
		"labels.blocked":          "Blocked",
		"labels.filtered":         "Filtered",
		"labels.latency":          "Latency",
		"probe.ok":                "{code} · {ms} ms",
		"probe.failed":            "unreachable: {error}",
		"probe.warn":              "{code} · {ms} ms (degraded)",
		"probe.alert":             "{code} · {ms} ms (failing)",
		"summary.link":            "open",
		"err.request":             "request failed ({error})",
		"err.http":                "HTTP {code}",
		"err.not_json":            "the endpoint did not return JSON",
		"err.no_fields":           "the response has none of the declared fields ({id})",
		"err.missing":             "this card is no longer declared",
		"err.missing_hint":        "it was removed from the config file; remove its cell from the wall",
		"err.hint":                "check {id}'s url / headers in the config file",
		"detail.rule":             "{field} {value} → {status}",
		"links.group.count":       "{count} bookmarks",
		"no_group":                "(no group)",
		"probe.timeout":           "timeout",
		"probe.tls":               "TLS handshake failed",
		"probe.connection":        "connection failed",
		"probe.request":           "request failed",
		"warn.widget_no_type":     "widget has no type",
		"warn.widget_unknown":     "unsupported widget type",
		"warn.duplicate":          "duplicate card id",
		"warn.bad_id":             "invalid card id",
		"warn.too_many":           "too many entries, truncated",
	},
}

func isZh(locale string) bool {
	return strings.HasPrefix(strings.ToLower(locale), "zh")
}

func ct(locale, key string, vars map[string]any) string {
	loc := "en"
	if isZh(locale) {
		loc = "zh-CN"
	}
	tpl := cardsText[loc][key]
	if tpl == "" {
		tpl = cardsText["en"][key]
	}
	return formatTpl(tpl, vars)
}

func formatTpl(tpl string, vars map[string]any) string {
	for k, v := range vars {
		tpl = strings.ReplaceAll(tpl, "{"+k+"}", toStr(v))
	}
	return tpl
}

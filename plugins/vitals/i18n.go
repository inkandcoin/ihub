package vitals

import (
	"strings"

	kit "github.com/inkandcoin/ihub/internal/plugkit"
)

var vitalsCatalog = map[string]map[string]string{
	"zh-CN": {
		"metric.cpu": "CPU", "metric.memory": "内存", "metric.disk": "磁盘", "metric.network": "网络",
		"metric.battery": "电池", "metric.system": "系统", "metric.processes": "进程", "metric.ports": "端口", "metric.docker": "Docker",
		"state.discharging": "用电池", "state.finishing": "收尾充电", "state.idle": "未充电", "state.charged": "已充满",
		"state.charging": "充电中", "state.ac": "接着电源", "state.unknown": "—",
		"label.cpu": "占用", "label.load": "负载", "label.cores": "核心", "label.user": "用户", "label.sys": "系统", "label.idle": "空闲",
		"label.used": "已用", "label.free": "空闲", "label.compressed": "压缩", "label.wired": "联动", "label.swap": "交换",
		"label.percent": "占比", "label.down": "下行", "label.up": "上行", "label.received": "已收", "label.sent": "已发",
		"label.battery": "电量", "label.state": "状态", "label.cycles": "循环", "label.uptime": "已运行", "label.processes": "进程",
		"label.running": "运行中", "label.stopped": "已停止", "label.images": "镜像",
		"detail.cpu": "用户 {user}% · 系统 {sys}% · 空闲 {idle}%",
		"detail.swap": "交换 {used} / {total}",
		"detail.wired": "wired {wired}",
		"detail.disk": "{total} 可用",
		"detail.net": "{iface} · 累计发送 {sent}",
		"detail.remaining": "剩余 {time}",
		"detail.health": "健康度 {percent}%",
		"detail.load": "负载 {one} / {five} / {fifteen}",
		"detail.process": "{name} · {cpu}% CPU · {mem}% 内存",
		"detail.port": ":{port} · {process}（pid {pid}）",
		"detail.docker_missing": "统计容器和镜像需要 docker 命令，且守护进程在运行",
		"detail.battery_none": "这台机器没有内置电池",
		"detail.paused": "{count} 个已暂停",
		"cell.cpu": "{percent}% · 负载 {load}",
		"cell.memory": "{used} / {total}（{percent}%）",
		"cell.disk": "{path} 已用 {percent}%",
		"cell.net": "↓ {down} · ↑ {up}",
		"cell.battery_none": "没有电池",
		"cell.battery": "{percent}% · {state}",
		"cell.system": "已运行 {uptime}",
		"cell.processes": "{name} {cpu}%",
		"cell.processes_none": "没有在跑的进程",
		"cell.ports": "{count} 个端口监听中",
		"cell.ports_none": "没有监听中的 TCP 端口",
		"cell.docker_missing": "Docker 没有响应",
		"cell.docker": "{running} 个运行 · {stopped} 个停止",
	},
	"en": {
		"metric.cpu": "CPU", "metric.memory": "Memory", "metric.disk": "Disk", "metric.network": "Network",
		"metric.battery": "Battery", "metric.system": "System", "metric.processes": "Processes", "metric.ports": "Ports", "metric.docker": "Docker",
		"state.discharging": "on battery", "state.finishing": "finishing", "state.idle": "not charging", "state.charged": "full",
		"state.charging": "charging", "state.ac": "AC power", "state.unknown": "—",
		"label.cpu": "CPU", "label.load": "Load", "label.cores": "Cores", "label.user": "User", "label.sys": "System", "label.idle": "Idle",
		"label.used": "Used", "label.free": "Free", "label.compressed": "Compressed", "label.wired": "Wired", "label.swap": "Swap",
		"label.percent": "Used", "label.down": "Down", "label.up": "Up", "label.received": "Received", "label.sent": "Sent",
		"label.battery": "Charge", "label.state": "State", "label.cycles": "Cycles", "label.uptime": "Uptime", "label.processes": "Processes",
		"label.running": "Running", "label.stopped": "Stopped", "label.images": "Images",
		"detail.cpu": "user {user}% · sys {sys}% · idle {idle}%",
		"detail.swap": "swap {used} / {total}",
		"detail.wired": "wired {wired}",
		"detail.disk": "{total} usable on this volume",
		"detail.net": "{iface} · sent {sent} in total",
		"detail.remaining": "{time} remaining",
		"detail.health": "health {percent}%",
		"detail.load": "load {one} / {five} / {fifteen}",
		"detail.process": "{name} · {cpu}% cpu · {mem}% mem",
		"detail.port": ":{port} · {process} (pid {pid})",
		"detail.docker_missing": "Container and image counts need the docker CLI and a running daemon",
		"detail.battery_none": "This machine reports no internal battery",
		"detail.paused": "{count} paused",
		"cell.cpu": "{percent}% · load {load}",
		"cell.memory": "{used} / {total} ({percent}%)",
		"cell.disk": "{path} {percent}% used",
		"cell.net": "↓ {down} · ↑ {up}",
		"cell.battery_none": "No battery",
		"cell.battery": "{percent}% · {state}",
		"cell.system": "up {uptime}",
		"cell.processes": "{name} {cpu}%",
		"cell.processes_none": "Nothing running",
		"cell.ports": "{count} listening",
		"cell.ports_none": "No listening TCP ports",
		"cell.docker_missing": "Docker is not answering",
		"cell.docker": "{running} running · {stopped} stopped",
	},
}

func vt(locale, key string, vars map[string]any) string {
	loc := "en"
	if kit.IsZh(locale) {
		loc = "zh-CN"
	}
	tpl := vitalsCatalog[loc][key]
	if tpl == "" {
		tpl = vitalsCatalog["en"][key]
	}
	for k, v := range vars {
		tpl = strings.ReplaceAll(tpl, "{"+k+"}", toStr(v))
	}
	return tpl
}

// Tool panels: RSS panel, Scheduler panel.
export const en = {

























































  // RSS
  'rss.count': '{count} feeds · one wall cell per feed',
  'rss.refreshAll': 'Refresh all',
  'rss.refreshAllTooltip': 'Re-read every feed (online)',
  'rss.configTooltip': 'Config file: {path} (hand edits take effect too)',
  'rss.urlPlaceholder': 'Feed URL, e.g. https://news.ycombinator.com/rss',
  'rss.urlLabel': 'Feed URL',
  'rss.titlePlaceholder': 'Display name (optional)',
  'rss.titleLabel': 'Display name',
  'rss.reading': 'Reading…',
  'rss.add': 'Add',
  'rss.addHelp':
    'RSS or Atom both work. A wrong URL is still saved — the wall will say clearly why it cannot be read.',
  'rss.empty': 'No feeds yet. Paste an RSS URL and a new cell appears on the wall.',
  'rss.readError': 'Cannot read: {message}',
  'rss.itemsMeta': '{count} items · {when}',
  'rss.neverFetched': 'Never fetched',
  'rss.collapse': 'Collapse',
  'rss.preview': 'Preview',
  'rss.previewTooltip': 'Show the latest items from this feed',
  'rss.refreshTooltip': 'Fetch this feed again now',
  'rss.refreshAria': 'Refresh {title}',
  'rss.takeOffWallTooltip': 'Take off the wall (keeps the feed)',
  'rss.putOnWallTooltip': 'Put back on the wall',
  'rss.onWall': 'On wall',
  'rss.offWall': 'Off wall',
  'rss.editTooltip': 'Change URL / display name',
  'rss.editAria': 'Edit {title}',
  'rss.removeTooltip': 'Delete this feed (its cell goes too)',
  'rss.removeAria': 'Delete {title}',
  'rss.saving': 'Saving…',
  'rss.previewEmpty': 'This feed has no items this time',
  'rss.added': 'Added “{title}” · {count} items',
  'rss.savedUnreadable': '“{title}” was saved but cannot be read: {message}',
  'rss.updated': 'Updated “{title}” · {count} items',
  'rss.saveUnreadable': 'Saved, but cannot be read: {message}',
  'rss.toggledOn': '“{title}” is on the wall',
  'rss.toggledOff': '“{title}” was taken off the wall',
  'rss.refreshError': '“{title}” cannot be read: {message}',
  'rss.refreshed': '“{title}” · {count} items',
  'rss.removed': 'Deleted “{title}”',

  // Scheduler

  // Vitals
  'vitals.loading': 'Reading machine vitals…',
  'vitals.metric.cpu': 'CPU',
  'vitals.metric.memory': 'Memory',
  'vitals.metric.disk': 'Disk',
  'vitals.metric.network': 'Network',
  'vitals.metric.battery': 'Battery',
  'vitals.metric.system': 'System',
  'vitals.metric.processes': 'Processes',
  'vitals.metric.ports': 'Ports',
  'vitals.metric.docker': 'Docker',
  'vitals.refresh': 'Refresh',
  'vitals.settings': 'Settings',
  'vitals.save': 'Save',
  'vitals.saving': 'Saving…',
  'vitals.intervalLabel': 'Poll interval (s)',
  'vitals.diskLabel': 'Disk mount',
  'vitals.ifaceLabel': 'Network interface',
  'vitals.processesLabel': 'Top processes',
  'vitals.dockerLabel': 'Count Docker containers',
  'vitals.portsTitle': 'Listening TCP ports ({count})',
  'vitals.portsFilter': 'Filter by port, process, or PID…',
  'vitals.portsEmpty': 'No matching listening ports.',
  'vitals.topProcessesTitle': 'Top processes by CPU',
  'vitals.protected': 'Protected',
  'vitals.stop': 'Stop',
  'vitals.forceKill': 'Force',
  'vitals.confirmStop': 'Send SIGTERM to {name} (PID {pid})?',
  'vitals.confirmForce': 'Force kill (SIGKILL) {name} (PID {pid})? Unsaved data may be lost.',
  'vitals.killedNote': 'Sent {signal} to PID {pid}',
  'vitals.colPort': 'Port',
  'vitals.colProcess': 'Process',
  'vitals.colPid': 'PID',
  'vitals.colAddress': 'Address',
  'vitals.colAction': 'Control',
  'vitals.colCpu': 'CPU',
  'vitals.colMem': 'Memory',
  'vitals.refreshNote': 'Metrics refresh automatically; protected system processes and the ihub port cannot be terminated here.',
}

export const zhCN = {

























































  // RSS
  'rss.count': '{count} 个源 · 一个源一个信息墙格子',
  'rss.refreshAll': '全部刷新',
  'rss.refreshAllTooltip': '重新读一遍所有源（联网）',
  'rss.configTooltip': '配置文件：{path}（手改也能生效）',
  'rss.urlPlaceholder': '订阅地址，例如 https://news.ycombinator.com/rss',
  'rss.urlLabel': '订阅地址',
  'rss.titlePlaceholder': '显示名（可选）',
  'rss.titleLabel': '显示名',
  'rss.reading': '读取中…',
  'rss.add': '添加',
  'rss.addHelp': 'RSS / Atom 都行。加错的地址也照样存下来 —— 墙上会把「读不到」的原因说清楚。',
  'rss.empty': '还没有订阅。贴一个 RSS 地址上去，墙上就会多一格。',
  'rss.readError': '读不到：{message}',
  'rss.itemsMeta': '{count} 条 · {when}',
  'rss.neverFetched': '还没抓过',
  'rss.collapse': '收起',
  'rss.preview': '预览',
  'rss.previewTooltip': '看这个源最新的几条',
  'rss.refreshTooltip': '立刻重抓这一条',
  'rss.refreshAria': '刷新 {title}',
  'rss.takeOffWallTooltip': '从信息墙上取下（不删订阅）',
  'rss.putOnWallTooltip': '放回信息墙',
  'rss.onWall': '已上墙',
  'rss.offWall': '未上墙',
  'rss.editTooltip': '改地址 / 显示名',
  'rss.editAria': '编辑 {title}',
  'rss.removeTooltip': '删除这条订阅（格子一起消失）',
  'rss.removeAria': '删除 {title}',
  'rss.saving': '保存中…',
  'rss.previewEmpty': '这个源这次没有条目',
  'rss.added': '已添加「{title}」· {count} 条',
  'rss.savedUnreadable': '{title} 已保存，但读不到：{message}',
  'rss.updated': '已更新「{title}」· {count} 条',
  'rss.saveUnreadable': '已保存，但读不到：{message}',
  'rss.toggledOn': '「{title}」已上墙',
  'rss.toggledOff': '「{title}」已从墙上取下',
  'rss.refreshError': '「{title}」读不到：{message}',
  'rss.refreshed': '「{title}」· {count} 条',
  'rss.removed': '已删除「{title}」',

  // Scheduler

  // Vitals
  'vitals.loading': '正在读取本机状态…',
  'vitals.metric.cpu': 'CPU',
  'vitals.metric.memory': '内存',
  'vitals.metric.disk': '磁盘',
  'vitals.metric.network': '网络',
  'vitals.metric.battery': '电池',
  'vitals.metric.system': '系统',
  'vitals.metric.processes': '进程',
  'vitals.metric.ports': '端口',
  'vitals.metric.docker': 'Docker',
  'vitals.refresh': '刷新',
  'vitals.settings': '采样设置',
  'vitals.save': '保存',
  'vitals.saving': '保存中…',
  'vitals.intervalLabel': '采样间隔（秒）',
  'vitals.diskLabel': '监视磁盘路径',
  'vitals.ifaceLabel': '指定网卡（留空自动）',
  'vitals.processesLabel': 'Top 进程数',
  'vitals.dockerLabel': '统计 Docker 容器',
  'vitals.portsTitle': '监听中的 TCP 端口（{count}）',
  'vitals.portsFilter': '按端口、进程名或 PID 筛选…',
  'vitals.portsEmpty': '没有匹配的监听端口。',
  'vitals.topProcessesTitle': '高 CPU 进程',
  'vitals.protected': '受保护',
  'vitals.stop': '结束',
  'vitals.forceKill': '强杀',
  'vitals.confirmStop': '确定向 {name}（PID {pid}）发送 SIGTERM 吗？',
  'vitals.confirmForce': '确定向 {name}（PID {pid}）发送 SIGKILL 强制结束吗？未保存的数据可能会丢失。',
  'vitals.killedNote': '已向 PID {pid} 发送 {signal}',
  'vitals.colPort': '端口',
  'vitals.colProcess': '进程',
  'vitals.colPid': 'PID',
  'vitals.colAddress': '监听地址',
  'vitals.colAction': '控制',
  'vitals.colCpu': 'CPU',
  'vitals.colMem': '内存',
  'vitals.refreshNote': '指标自动刷新；结束进程仅在此面板开放，系统关键进程与 ihub 端口受保护。',
}

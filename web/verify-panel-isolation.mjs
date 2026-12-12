// 插件面板隔离的端到端检查（需要一个已经在跑的后端）：
//   IHUB_GUI_URL=http://127.0.0.1:8790 node verify-panel-isolation.mjs
//
// 守的是什么：面板是插件提供的 JS。同源时它的 fetch('/api/...') 能读别的插件的数据、设置和插件管理器
// （后者一条路通到任意代码执行）。边界只能是「源」，所以隔离模式下每个面板有自己的源，宿主在那个源上
// 只回答**该插件自己的**路由 + 只读共享白名单。这里把那条边界和它的回退开关都跑一遍。
//
// 断言只用 HTTP：不需要浏览器（浏览器的部分在 smoke.mjs 里，面板能加载那一条）。

import net from 'node:net'

const BASE = (process.env.IHUB_GUI_URL ?? 'http://127.0.0.1:8790').replace(/\/$/, '')
const port = new URL(BASE).port || '8790'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
}

/** 带自定义 Host 的请求：子域隔离靠 Host 区分，fetch 不能改 Host，所以走原始 socket。 */
function raw(hostHeader, path, { method = 'GET', headers = {}, body = '' } = {}) {
  return rawTo(null, hostHeader, path, { method, headers, body })
}

/**
 * `connectHost` 给了就连那个地址（用于 `::1`），Host 头仍是面板的源。
 * 为什么需要：`<id>.plugins.localhost` 在 macOS 上解析成 **`::1` 和 `127.0.0.1`**，Chromium 会从 ::1
 * 回落到 IPv4，WebKit（桌面壳的 WKWebView、Safari）不会——面板源必须也在 IPv6 回环上应答，
 * 否则桌面端里 iframe 的请求根本发不出来（见 `ihub/server/_loopback6.py`）。
 */
function rawTo(connectHost, hostHeader, path, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const { hostname, port: p } = new URL(BASE)
    const socket = net.connect(
      { port: Number(p || 80), host: connectHost ?? hostname, family: connectHost ? 6 : 0 },
      () => {
      const lines = [
        `${method} ${path} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Connection: close',
        'Content-Length: ' + Buffer.byteLength(body),
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      ]
      socket.write(lines.join('\r\n') + '\r\n\r\n' + body)
    })
    const chunks = []
    socket.on('data', (c) => chunks.push(c))
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const statusLine = text.split('\r\n')[0] || ''
      const status = Number((statusLine.match(/ (\d{3}) /) || [])[1] || 0)
      resolve({ status, text })
    })
    socket.on('error', reject)
  })
}

async function main() {
  const settings = await fetch(`${BASE}/api/settings`).then((r) => r.json())
  const mode = settings?.settings?.panel_isolation
  check('后端报告 panel_isolation', mode === 'subdomain' || mode === 'off', String(mode))
  if (mode !== 'subdomain') {
    console.log('\n隔离没开（panel_isolation=off）——先把它设成 subdomain 再跑本检查')
    process.exit(1)
  }

  const tools = await fetch(`${BASE}/api/tools`).then((r) => r.json())
  const panelTool = (tools.tools || []).find((t) => t.panel)
  if (!panelTool) {
    console.log('\n没有带面板的插件，无法检查（装一个带 panel 的插件再跑）')
    process.exit(1)
  }
  const id = panelTool.id
  const panelPath = `/api/plugins/${id}/panel`
  const sub = `${id}.plugins.localhost:${port}`

  check('面板地址在它自己的源上', panelTool.panel.startsWith(`http://${id}.plugins.localhost:`), panelTool.panel)

  const own = await raw(sub, panelPath)
  check('面板在自己的源上可取', own.status === 200, String(own.status))

  // 桌面壳（WKWebView）只走 ::1，不会回落到 IPv4：这条就是「面板在 App 里一片空白」的根因守卫
  let v6
  try {
    v6 = await rawTo('::1', sub, panelPath)
  } catch (exc) {
    v6 = { status: 0, error: String(exc?.code ?? exc) }
  }
  if (v6.error === 'EADDRNOTAVAIL' || v6.error === 'EAFNOSUPPORT' || v6.error === 'ENETUNREACH') {
    console.log(`SKIP  面板源在 IPv6 回环上可取（本机没有 ::1：${v6.error}）`)
  } else {
    check(
      '面板源在 IPv6 回环上也应答（WebKit 只连 ::1，不会回落到 127.0.0.1）',
      v6.status === 200,
      `status=${v6.status}${v6.error ? ' ' + v6.error : ''}`,
    )
  }
  check(
    '面板 CSP 不给外网、不给跨源',
    own.text.includes("connect-src 'self';") && !own.text.includes('connect-src \'self\' https:'),
  )

  const hostOrigin = await fetch(`${BASE}${panelPath}`)
  check('面板在主源上不在了', hostOrigin.status === 404, String(hostOrigin.status))

  const foreign = await raw(sub, '/api/memos')
  check('面板读别的插件被拒', foreign.status === 403, String(foreign.status))

  const manager = await raw(sub, '/api/plugins')
  check('面板打插件管理器被拒', manager.status === 403, String(manager.status))

  const shared = await raw(sub, '/api/settings')
  check('共享只读（UI 语言）仍可用', shared.status === 200, String(shared.status))

  const foreignPanel = await raw(sub, '/api/plugins/__not-this-plugin__/panel')
  check('别的插件的面板文件被拒', foreignPanel.status === 403, String(foreignPanel.status))

  const crossWrite = await raw('127.0.0.1:' + port, '/api/plugin-install', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: `http://${sub}` },
    body: JSON.stringify({ id: 'nope' }),
  })
  check('面板的 Origin 写别的源被拒', crossWrite.status === 403, String(crossWrite.status))

  console.log('\nRESULT:', results.every((r) => r.ok) ? 'PASS' : 'FAIL')
  process.exit(results.every((r) => r.ok) ? 0 : 1)
}

await main()

/**
 * 插件在 GUI 运行期间被「外部」装进来 → 侧栏、工具表、墙面格子必须自己跟上，不需要重启 App。
 *
 * 为什么单独一个脚本：`verify-plugins.mjs` 装插件是**在同一个进程里**通过 `plugin_manager` 做的，
 * 那条路径调用 `notify_registry_change()`，本来就热生效。真正没人管过的是另一条路径 ——
 * 终端里 `ihub plugin install`、别的 agent 往 `<config>/plugins/` 里丢目录、手工放 `disabled`。
 * 那时改变插件集的是**另一个进程**，运行中的后端没有任何回调可打。
 *
 * 这个脚本走的就是那条路径：自己拉一个测试后端（临时配置根 + 空闲口，绝不碰 8790 装机版），
 * 打开 GUI，然后**在文件系统上**装入 / 停用 / 删除示例插件，断言：
 *   1) 后端自己重建适配器表（/api/tools 出现新工具，格子表出现新格子）；
 *   2) 浏览器里侧栏**不刷新页面**就多出这一项（前端 15s 轮询）；
 *   3) 放一个 `disabled` 文件（同样是外部改动）→ 两项都消失；
 *   4) 删掉目录 → 回落干净；全程页面无报错。
 *
 * 用法：cd web && node verify-plugin-hotload.mjs
 */
import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURE = join(REPO, 'web', 'fixtures', 'example-plugin')
const PLUGIN_ID = 'example-plugin'
// 侧栏显示的是插件声明的**名字**（不是 id）——断言「用户看得见的那一行」就得用这个名字，
// 从 manifest 现读，别在脚本里手写第二份。
const PLUGIN_NAME = JSON.parse(readFileSync(join(FIXTURE, 'plugin.json'), 'utf8')).name
const CHROME = process.env.IHUB_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
/** 后端扫描节流 2s、前端轮询 15s：留够余量再断言「没刷新页面也出现了」 */
const ADOPT_MS = 30_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
    console.log(`PASS  ${name}${detail ? `  → ${detail}` : ''}`)
  } else {
    fails.push(name)
    console.log(`FAIL  ${name}${detail ? `  → ${detail}` : ''}`)
  }
}

function freePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer()
    srv.on('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => res(port))
    })
  })
}

// ---- 临时配置根：插件目录、settings.json 都在里面，收尾整棵删 ----
const root = mkdtempSync(join(tmpdir(), 'ihub-hotload-'))
const pluginsDir = join(root, 'plugins')
mkdirSync(pluginsDir, { recursive: true })
writeFileSync(join(root, 'settings.json'), '{"ui_language": "zh-CN"}\n')

let backend = null
let browser = null
let page = null

async function startBackend(port) {
  const child = spawn('uv', ['run', 'ihub', 'gui', '--no-open', '--port', String(port)], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      IHUB_CONFIG_DIR: root,
      IHUB_SETTINGS_FILE: join(root, 'settings.json'),
      IHUB_LANG: 'zh-CN',
    },
  })
  let log = ''
  child.stdout.on('data', (d) => { log += d })
  child.stderr.on('data', (d) => { log += d })
  const base = `http://127.0.0.1:${port}`
  const t0 = Date.now()
  while (Date.now() - t0 < 40_000) {
    if (child.exitCode !== null) throw new Error(`测试后端先退出（exit ${child.exitCode}）：${log.slice(-800)}`)
    try {
      if ((await fetch(`${base}/api/health`)).ok) return { child, base, log: () => log }
    } catch { /* 还没起来 */ }
    await sleep(200)
  }
  throw new Error(`等 /api/health 超时：${log.slice(-800)}`)
}

const toolIds = async (base) =>
  (await (await fetch(`${base}/api/tools`)).json()).tools.map((t) => t.id)
const cellIds = async (base) =>
  (await (await fetch(`${base}/api/dashboard/cells`)).json()).cells.map((c) => c.id)

/** 侧栏里有没有这一项（读 DOM 文本，不看接口 —— 断言的是「用户看得见」） */
const sidebarText = () => page.evaluate(() => [...document.querySelectorAll('aside button')].map((b) => b.innerText).join(' | '))

async function waitSidebar(has, timeout = ADOPT_MS) {
  const t0 = Date.now()
  let text = ''
  while (Date.now() - t0 < timeout) {
    text = await sidebarText()
    if (has === text.includes(PLUGIN_NAME)) return text
    await sleep(500)
  }
  return `${text}  (超时：期望 ${has ? '出现' : '消失'})`
}

try {
  const port = await freePort()
  backend = await startBackend(port)
  const { base } = backend
  const baseline = await toolIds(base)
  check('基线：还没装这个插件', !baseline.includes(PLUGIN_ID), baseline.join(','))

  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-gpu'] })
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon|status of 404/.test(m.text())) errors.push(m.text())
  })
  await page.goto(`${base}/`, { waitUntil: 'networkidle' })
  await page.waitForSelector('main', { timeout: 20_000 })
  check('GUI 打开了（侧栏有工具）', (await sidebarText()).includes('RSS') || (await sidebarText()).includes('bookmarks') || (await sidebarText()).length > 0)

  // ---- 1) 外部装插件：直接往 plugins/ 里拷目录（等于 CLI 安装 / 别的 agent 丢进来）----
  cpSync(FIXTURE, join(pluginsDir, PLUGIN_ID), { recursive: true })
  const t0 = Date.now()
  let sawTool = false
  while (Date.now() - t0 < 15_000) {
    if ((await toolIds(base)).includes(PLUGIN_ID)) { sawTool = true; break }
    await sleep(500)
  }
  check('后端自己重建了工具表（无需重启）', sawTool, `用了 ${Date.now() - t0}ms`)

  const cells = await cellIds(base)
  check(
    '同一轮里格子也进了 /api/dashboard/cells',
    ['example.ok', 'example.down'].every((id) => cells.includes(id)),
    cells.filter((c) => c.startsWith('example.')).join(',') || '没有 example.* 格子',
  )

  const sidebarAfter = await waitSidebar(true)
  check('浏览器里侧栏跟着多出一项（没有刷新页面）', sidebarAfter.includes(PLUGIN_NAME), sidebarAfter.replace(/\n/g, ' ').slice(0, 160))

  // ---- 2) 外部停用：放一个 disabled 文件（同样是「另一个进程改的目录」）----
  writeFileSync(join(pluginsDir, PLUGIN_ID, 'disabled'), '')
  const t1 = Date.now()
  let gone = false
  while (Date.now() - t1 < 15_000) {
    if (!(await toolIds(base)).includes(PLUGIN_ID)) { gone = true; break }
    await sleep(500)
  }
  check('disabled 文件生效：工具表里消失', gone, `用了 ${Date.now() - t1}ms`)
  const sidebarGone = await waitSidebar(false)
  check('侧栏也跟着消失', !sidebarGone.includes(PLUGIN_NAME), sidebarGone.replace(/\n/g, ' ').slice(0, 160))

  // ---- 3) 外部删除目录 → 回落到基线 ----
  rmSync(join(pluginsDir, PLUGIN_ID), { recursive: true, force: true })
  await sleep(2500)
  const back = await toolIds(base)
  check('删掉目录后工具表回到基线', JSON.stringify(back) === JSON.stringify(baseline), back.join(','))

  check('全程页面无 JS 报错', errors.length === 0, errors.slice(0, 3).join(' | '))
} catch (e) {
  fails.push('脚本异常')
  console.log(`FAIL  脚本异常  → ${e instanceof Error ? e.message : String(e)}`)
} finally {
  if (browser) await browser.close().catch(() => {})
  if (backend) {
    backend.child.kill('SIGTERM')
    await sleep(1500)
    if (backend.child.exitCode === null) backend.child.kill('SIGKILL')
  }
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${pass}/${pass + fails.length} 项通过`)
if (fails.length) {
  console.log('未通过：')
  for (const f of fails) console.log(`  - ${f}`)
  process.exit(1)
}

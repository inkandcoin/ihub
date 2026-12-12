// 端到端冒烟测试：用本机已装的 Chrome（无头）驱动真实界面。
// 运行前先起后端：  uv run ihub gui --no-open
// 然后：            node smoke.mjs
//
// 断言一律只读 <main>（侧栏描述里也有「部首笔画」这类词，读 body 会假阳性）。

import { chromium } from 'playwright-core'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

const URL = (process.env.IHUB_GUI_URL ?? 'http://127.0.0.1:8790').replace(/\/$/, '') + '/'
const CHROME =
  process.env.IHUB_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu'],
})
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
// 语言必须**确定**：界面文案现在跟随后端的 `settings.ui_language`（0.1.7 起，见 commit 0203286），
// 工具名/状态文案也由后端渲染。这套断言的中文选择器因此要求后端就是 zh-CN —— 先探一下，
// 不是就立刻说清楚怎么跑，而不是让后面十几条断言莫名其妙地超时。localStorage 那一手保留着，
// 供仍在按 localStorage 取语言的老版本界面使用。
const backendLang = await fetch(`${URL}api/settings`)
  .then((r) => r.json())
  .then((d) => d?.settings?.ui_language)
  .catch(() => null)
if (backendLang !== 'zh-CN') {
  console.log(
    `FAIL  冒烟需要一个 zh-CN 的后端（当前 ui_language=${backendLang}）。用临时配置根起一个再跑，例如：\n` +
      '  mkdir -p /tmp/yh-smoke && echo \'{"ui_language": "zh-CN"}\' > /tmp/yh-smoke/settings.json\n' +
      '  IHUB_CONFIG_DIR=/tmp/yh-smoke IHUB_SETTINGS_FILE=/tmp/yh-smoke/settings.json uv run ihub gui --no-open --port 8797 &\n' +
      '  cd web && IHUB_GUI_URL=http://127.0.0.1:8797 npm run smoke',
  )
  await browser.close()
  process.exit(1)
}
await page.addInitScript(() => {
  // 每个 frame 都会跑这段：插件卡的 embed iframe 是 sandbox（无同源），那里读 localStorage 会抛
  // SecurityError 并被记成页面报错（实测：墙上出现 embed 卡后冒烟红在「无 JS 运行时报错」）。
  try {
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 frame（嵌入卡）：这里没有可设的存储 */
  }
})
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => {
  // 「status of 404」是**网络日志**不是页面 JS 报错：老那套 HTML 工具存档的「查不到就是空」语义
  // 会留下 404（机制已下线），浏览器必然把它记成一条 error 级网络消息。
  // 已知噪声豁免：favicon / CSP frame-ancestors / 已下线接口的 404 / 第三方插件上游的 4xx
  // （插件面板把上游故障如实说成错误是预期行为，不该让冒烟红）。
  // `net::ERR_CONNECTION_CLOSED` 一类是**网络层**日志（某个面板/嵌入卡的上游在这一次连接里关掉了，
  // 实测偶发一次），不是页面 JS 异常；Host 自己的接口挂了会以 `status of 5xx` 出现，仍然照红。
  if (
    m.type() === 'error' &&
    !/favicon|frame-ancestors|status of 404|status of 400|Failed to load resource: net::ERR_/.test(
      m.text(),
    )
  )
    errors.push(m.text())
})

const main = () => page.locator('main')
const mainText = () => main().innerText()

/** 等 <main> 里出现某个模式（正则），返回最终文本 */
async function waitMain(pattern, timeout = 20000) {
  const deadline = Date.now() + timeout
  let text = ''
  while (Date.now() < deadline) {
    text = await mainText()
    if (pattern.test(text)) return text
    await page.waitForTimeout(250)
  }
  throw new Error(`等待 ${pattern} 超时；当前 main 文本：${text.slice(0, 200).replace(/\n/g, ' ')}`)
}

async function clickTool(name) {
  await page.locator('aside button', { hasText: name }).first().click({ timeout: 10000 })
}

// 墙配置文件的原文（在 try 里快照，finally 里原样放回）：块作用域的 const 在 finally 里看不到，
// 所以这两个变量提到 try 外面声明。
let wallYamlPath = ''
let wallYamlSaved = ''
let wallSnapshotConfig = null
let wallLayoutPath = ''
let wallLayoutSaved = null

try {
  await page.goto(URL, { waitUntil: 'networkidle' })
  await page.evaluate(() => window.localStorage.setItem('ihub.lang', 'zh-CN'))
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('aside button', { timeout: 10000 })

  // 墙的配置现在是一对**文件**（~/.ihub/wall.yaml + wall.layout.json，File over app）：冒烟会写它们，
  // 所以开头把原文存下来并压回默认 —— 后面的格子/图标/偏好断言需要一个确定起点，也不该被上一轮的
  // 残留或开发者手改的文件左右；结束时（finally）原文照旧放回去。
  const wallMeta = await fetch(`${URL}api/dashboard/wall`).then((r) => r.json()).catch(() => null)
  wallYamlPath = wallMeta?.paths?.yaml ?? ''
  wallYamlSaved = wallYamlPath && existsSync(wallYamlPath) ? readFileSync(wallYamlPath, 'utf8') : ''
  // 坐标/图标文件夹也要还原：这一段会拖拽（C5 可能把两个图标并成文件夹），
  // 留在一个真实配置根里就是给下一次跑（和用户）埋雷。
  wallLayoutPath = wallMeta?.paths?.layout ?? ''
  wallLayoutSaved =
    wallLayoutPath && existsSync(wallLayoutPath) ? readFileSync(wallLayoutPath, 'utf8') : null
  wallSnapshotConfig = wallMeta?.config ?? null
  const wallYaml = () =>
    wallYamlPath && existsSync(wallYamlPath) ? readFileSync(wallYamlPath, 'utf8') : ''
  check(
    '墙的配置是一份带注释的 wall.yaml（文件是真相，不是 localStorage 的私有副本）',
    /^#/m.test(wallYaml()) && Array.isArray(wallMeta?.warnings),
    wallYamlPath,
  )
  await fetch(`${URL}api/dashboard/wall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      config: { theme: 'dark', skin: 'ihub', packing: 'compact', sizes: {}, hidden: [], layout: {}, folders: [] },
    }),
  })

  // 墙上的迷你趋势：一次请求给全墙（不是每张卡一个请求），点数受 `points` 约束
  const history = await fetch(`${URL}api/dashboard/history?points=12`).then((r) => r.json()).catch(() => null)
  const series = history?.series ?? {}
  const seriesOk = Object.values(series).every(
    (s) => typeof s?.u === 'string' && Array.isArray(s.v) && s.v.length >= 3 && s.v.length <= 12
      && s.v.every((n) => typeof n === 'number'),
  )
  check(
    '趋势接口：一次请求给全墙，点数是数字且不超过 points',
    history?.ok === true && history?.points === 12 && seriesOk,
    `cells=${Object.keys(series).length}`,
  )

  // 1) 侧栏工具列表来自后端 /api/tools：期望清单现取，装了什么就比什么
  //    （写死名单会在装了插件时假红，也会在后端裁掉工具后假绿）
  const toolsResp = await fetch(`${URL}api/tools`).then((r) => r.json()).catch(() => null)
  const expectedTools = (toolsResp?.tools ?? [])
    .filter((t) => t.id !== 'dashboard')
    .map((t) => t.name)
  const nav = (await page.locator('aside button').allInnerTexts()).join(' | ')
  check(
    '侧栏加载后端给的工具（与 /api/tools 逐项对账）',
    expectedTools.length > 0 && expectedTools.every((n) => nav.includes(n)),
    `expected=${JSON.stringify(expectedTools)} nav=${nav.replace(/\n/g, ' ')}`,
  )
  // 反向也要对：**多出来的条目就是幽灵**（卸载/禁用插件后残留的「这个工具还没有面板」）。
  // 只比工具分组（aside nav），搜索/设置/桌面是固定入口，不参与对账。
  const navTools = (await page.locator('aside nav button').allInnerTexts()).map((s) => s.trim())
  check(
    '侧栏工具条目与 /api/tools 完全一致（多一条幽灵也算失败）',
    navTools.length === expectedTools.length && navTools.every((n, i) => n === expectedTools[i]),
    `nav=${JSON.stringify(navTools)} expected=${JSON.stringify(expectedTools)}`,
  )
  // 设置现在是侧栏顶部的固定入口（配置工具已退役进设置中心），不再占工具清单的一条
  check('侧栏顶部有设置入口', /设置/.test(nav), nav.replace(/\n/g, ' '))

  // 1a-bis) 图标接线：每个工具条目都得画出**自己**的图标。
  //     `ToolIcon` 对认不出来的名字会静默回落成通用插件图（一个插头），那在界面上与「这个工具没配
  //     图标」完全一样 —— 实测书签/JSON 卡片/网络地球仪/行情/算力账本五条全画成插头，名字却都写对了。
  //     这里只看两件事：没有条目画成插头，且同一组里的内置工具不共用同一个图形。
  const iconSig = await page.evaluate(() => {
    const items = [...document.querySelectorAll('aside nav button')]
    return items.map((button) => ({
      label: (button.querySelector('.ui-nav__label')?.textContent ?? '').trim(),
      paths: [...button.querySelectorAll('svg path')].map((p) => p.getAttribute('d')).join(''),
      // 通用插件图 = `plugin`：`M6 7h12v5a6 6 0 0 1-12 0z`（插头机身）
      plug: [...button.querySelectorAll('svg path')].some((p) =>
        (p.getAttribute('d') ?? '').includes('M6 7h12v5a6 6 0 0 1-12 0z'),
      ),
    }))
  })
  check(
    '侧栏工具图标都画成了自己的（没有回落成通用插头）',
    iconSig.length > 0 && iconSig.every((it) => !it.plug),
    iconSig.filter((it) => it.plug).map((it) => it.label).join(',') || '全部自带图标',
  )
  const builtinIcons = ['书签', '服务', '本机体检'].map(
    (label) => iconSig.find((it) => it.label === label)?.paths ?? '',
  )
  check(
    '内置工具不再共用同一个图标（书签 / 服务 / 本机体检 三张不同的图）',
    builtinIcons.every((p) => p.length > 0) && new Set(builtinIcons).size === builtinIcons.length,
    builtinIcons.map((p) => (p ? p.slice(0, 18) : '(无)')).join(' | '),
  )

  // 1b) 信息墙的便当网格：一个格子一张卡、桌面断点 4 列、页面不横向溢出
  //     （便当布局现在只属于信息墙模块；其它工具页没有网格，见 1d）
  await page.goto(`${URL}?tool=dashboard`, { waitUntil: 'networkidle' })
  await page.waitForSelector('main .bento-grid .bento-card', { timeout: 15000 })
  const gridInfo = await page.evaluate(() => {
    const grids = [...document.querySelectorAll('main .bento-grid')]
    if (!grids.length) return null
    return {
      grids: grids.length,
      cols: getComputedStyle(grids[0]).gridTemplateColumns.split(' ').filter(Boolean).length,
      cards: document.querySelectorAll('main .bento-card').length,
      cells: document.querySelectorAll('main [data-cell]').length,
      cellTitles: document.querySelectorAll('main [data-cell] .bento-card__title').length,
      icons: document.querySelectorAll('main [data-icon-tile]').length,
      iconLabels: document.querySelectorAll('main [data-icon-label]').length,
      // 图标格的实测宽度（P1 的核心断言：它不该再是一大块）
      iconW: Math.round(
        document.querySelector('main [data-icon-tile]')?.getBoundingClientRect().width ?? 0,
      ),
      hOverflow: document.documentElement.scrollWidth > window.innerWidth,
    }
  })
  check(
    // 阶段 C 口径：只渲染当前页 —— 断言当页不变量（格子有标题、图标有标签、卡数齐平）
    '便当格：格子有标题、图标有标签，卡数 = 格子 + 图标',
    !!gridInfo &&
      gridInfo.cells >= 1 &&
      gridInfo.cellTitles === gridInfo.cells &&
      gridInfo.iconLabels === gridInfo.icons &&
      gridInfo.cards === gridInfo.cells + gridInfo.icons,
    JSON.stringify(gridInfo),
  )
  // 列数按**几何**量。分组是容器之后，一张卡所在的网格是**它自己那一块**的网格，不是整页 ——
  // 用整页宽度去反解会算出一个荒唐的列数（实测 19 列）。所以先找到卡片自己的 `.react-grid-layout`。
  const colsInfo = await page.evaluate(() => {
    const el = document.querySelector('[data-wall-item]')
    const grid = el?.closest('.react-grid-layout')
    if (!grid || !el) return null
    const gw = grid.getBoundingClientRect().width
    const gap = Number(document.querySelector('[data-wall-pager]')?.getAttribute('data-grid-gap') ?? 0)
    const w = Number((el.getAttribute('data-entry') ?? '').split(',')[3] ?? 0)
    const pw = el.getBoundingClientRect().width
    const colW = w ? (pw - (w - 1) * gap) / w : 0
    const colsReal = colW ? Math.round((gw + gap) / (colW + gap)) : 0
    // 块本身也要对得上：块宽 ≈ 它跨的列数占整页的比例
    const block = el.closest('[data-wall-block], [data-wall-block-loose], [data-wall-region]')
    const pageW = document.querySelector('[data-wall-grid]')?.getBoundingClientRect().width ?? 0
    const blockW = block?.getBoundingClientRect().width ?? 0
    const pageColW = (pageW - 11 * gap) / 12
    return {
      gw: Math.round(gw), w, pw: Math.round(pw), gap, colsReal,
      blockW: Math.round(blockW),
      blockCols: pageColW > 0 ? Math.round((blockW + gap) / (pageColW + gap)) : 0,
    }
  })
  check(
    '便当格：卡片在**自己那一块**的网格里按 12 列排（间距从 data-grid-gap 读）',
    colsInfo?.colsReal === 12,
    JSON.stringify(colsInfo),
  )
  check(
    '便当格：块的宽度 ≈ 它跨的列数占整页的比例（分组是页面网格里的一格）',
    !!colsInfo && colsInfo.blockCols >= 1 && colsInfo.blockCols <= 12,
    JSON.stringify({ blockW: colsInfo?.blockW, blockCols: colsInfo?.blockCols }),
  )
  // P1：图标坐在 1/12 宽的格里（≈82px），不再占满 268×182 的大块
  check(
    '便当格：图标格 ≈ 1/12 宽（不再是『好大一块』）',
    !!gridInfo && gridInfo.iconW > 40 && gridInfo.iconW < 120,
    `iconW=${gridInfo?.iconW}`,
  )
  check('便当格：页面不横向溢出', gridInfo?.hOverflow === false, JSON.stringify(gridInfo))

  // 有趋势数据的格子必须真的画出线（一条都没有 = 前端没接上，不是「没数据」）
  // 墙自己取的是 48 个点（Dashboard 的 load）；用同一个窗口对账，否则「12 点里没有、48 点里有」会假红
  const trendInfo = await page.evaluate(async () => {
    const res = await fetch('/api/dashboard/history?points=48').then((r) => r.json()).catch(() => null)
    const ids = new Set(Object.keys(res?.series ?? {}))
    const cards = [...document.querySelectorAll('[data-cell]')]
    const drawn = cards.filter((el) => el.querySelector('svg path[vector-effect="non-scaling-stroke"]'))
    const visible = cards.map((el) => el.getAttribute('data-cell')).filter((id) => ids.has(id))
    return { series: ids.size, drawn: drawn.length, visible: visible.length }
  })
  check(
    '趋势：本页有数据的格子都画了曲线（有多少画多少）',
    trendInfo.drawn === trendInfo.visible,
    JSON.stringify(trendInfo),
  )

  // 1c) 卡片化：状态点 / 卡内滚动上限 / 尺寸登记（每格默认 6×2）
  const cardInfo = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('main .bento-card')]
    if (!cards.length) return null
    const grid = document.querySelector('main .bento-grid')
    return {
      cards: cards.length,
      cells: cards.filter((c) => c.dataset.cell !== undefined).length,
      statused: cards.filter((c) => c.querySelector('.bento-card__status')).length,
      scrolling: [...document.querySelectorAll('main .bento-card__body')].filter(
        (b) => getComputedStyle(b).overflowY === 'auto',
      ).length,
      spans: Object.fromEntries(
        cards.filter((c) => c.dataset.cell !== undefined).map((c) => [c.dataset.bentoCard, c.dataset.bentoSpan]),
      ),
      zones: document.querySelectorAll('main section[aria-label]').length,
      clipped: [...document.querySelectorAll('main .bento-card__body')].filter(
        (b) => b.scrollHeight - b.clientHeight > 4,
      ).length,
      hinted: cards.filter((c) => c.classList.contains('has-more')).length,
    }
  })
  check(
    // 状态点/卡内滚动是**格子**的契约（图标块没有卡头和正文，见 Dashboard 的 IconTile）
    '便当格：每个格子都带状态点，正文走卡内滚动（不撑高整行）',
    !!cardInfo && cardInfo.statused === cardInfo.cells && cardInfo.scrolling === cardInfo.cells,
    JSON.stringify(cardInfo),
  )
  check(
    '便当格：内容装得下的格子不给假的底部渐隐提示',
    !!cardInfo && cardInfo.clipped === cardInfo.hinted,
    `clipped=${cardInfo?.clipped} hinted=${cardInfo?.hinted}`,
  )
  // 阶段 C（C5）：分区断言退役（D7），换成「分页」断言 ——
  // 页点数 = 页数，点页点翻得动（页码与卡集合跟着换）。
  const pagerBefore = await page.evaluate(() => {
    const pager = document.querySelector('[data-wall-pager]')
    return {
      pages: Number(pager?.getAttribute('data-pages') ?? 0),
      page: Number(pager?.getAttribute('data-page') ?? 0),
      dots: document.querySelectorAll('[data-page-dot]').length,
      firstItem: document.querySelector('[data-wall-item]')?.getAttribute('data-wall-item') ?? '',
    }
  })
  let pagerAfter = pagerBefore
  if (pagerBefore.pages > 1) {
    await page.click('[data-page-dot="1"]')
    await page.waitForTimeout(350)
    pagerAfter = await page.evaluate(() => {
      const pager = document.querySelector('[data-wall-pager]')
      return {
        pages: Number(pager?.getAttribute('data-pages') ?? 0),
        page: Number(pager?.getAttribute('data-page') ?? 0),
        dots: document.querySelectorAll('[data-page-dot]').length,
        firstItem: document.querySelector('[data-wall-item]')?.getAttribute('data-wall-item') ?? '',
      }
    })
    await page.click('[data-page-dot="0"]')
    await page.waitForTimeout(350)
  }
  // 页数取决于装的插件和库里的胶囊：干净安装只有一页，翻页那半段就不能硬要求
  const pagingOk =
    pagerBefore.pages <= 1 ||
    (pagerBefore.dots === pagerBefore.pages &&
      pagerAfter.page === 1 &&
      pagerAfter.firstItem !== pagerBefore.firstItem)
  check(
    '便当格：尺寸登记（每格默认 md）+ 分页（页点数 = 页数；有第二页时才验翻页）',
    !!cardInfo &&
      Object.values(cardInfo.spans).every((s) => ['md', 'lg', 'full'].includes(s)) &&
      pagerBefore.pages >= 1 &&
      pagingOk,
    JSON.stringify({ ...cardInfo, pagerBefore, pagerAfter }),
  )

  // 1d) 默认形态 = 工具页：侧栏是页签，切工具就换页（上一页整个卸载），不是在一张长页面上
  //     滚到别的位置。信息墙的网格跟着深链 ?tool=dashboard，刷新后还在。
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('main .bento-grid', { timeout: 10000 })
  check(
    '信息墙工具页刷新后仍是网格（深链 tool 参数留在地址上，没有 ?view= 总览）',
    (await page.locator('main .bento-grid').count()) >= 1 &&
      // 注意：本文件顶部把常量名占用了 URL，全局的 URL 构造器要走 globalThis
      new globalThis.URL(page.url()).searchParams.get('tool') === 'dashboard' &&
      !new globalThis.URL(page.url()).searchParams.has('view'),
    page.url(),
  )

  await page.goto(URL, { waitUntil: 'networkidle' })
  await page.waitForSelector('main [data-tool-page]', { timeout: 10000 })
  const pageShape = await page.evaluate(() => ({
    toolPage: document.querySelector('main [data-tool-page]')?.getAttribute('data-tool-page') ?? '',
    grid: document.querySelectorAll('main .bento-grid').length,
    cards: document.querySelectorAll('main .bento-card').length,
    icons: document.querySelectorAll('main [data-icon-tile]').length,
    hOverflow: document.documentElement.scrollWidth > window.innerWidth,
  }))
  check(
    // §9-1：无深链的默认落点 = 桌面
    '工作台默认 = 桌面（信息墙网格 + 应用图标）',
    pageShape.toolPage === 'dashboard' &&
      pageShape.grid >= 1 &&
      pageShape.cards >= 5 &&
      pageShape.icons >= 1 &&
      pageShape.hOverflow === false,
    JSON.stringify(pageShape),
  )

  // 1e) 阶段 B：桌面图标与清单对账 + 点击达面板 + 侧栏「信息墙」退役（B2/B4）
  // 图标现在是分页网格里的 1×1 项 —— 对账要**逐页累加唯一 id**，且不应再有 Dock 岛。
  const iconReconcile = await (async () => {
    const parse = async (res) => {
      try {
        return await res.json()
      } catch {
        return null
      }
    }
    const tools = (await parse(await fetch(`${URL}api/tools`)))?.tools ?? []
    const appsList = await parse(await fetch(`${URL}api/apps`))
    // 桌面图标 = 工具（去 dashboard）+ Mac 应用 + 库里的 HTML 胶囊（Dashboard 的 iconTiles 三源合一）
    const capsList = await parse(await fetch(`${URL}api/capsules`))
    const expected =
      tools.filter((t) => t.id !== 'dashboard').length +
      (appsList?.apps ?? []).length +
      (capsList?.capsules ?? []).length
    await page.waitForSelector('[data-wall-pager]', { timeout: 10000 })
    const pages = Number(await page.getAttribute('[data-wall-pager]', 'data-pages')) || 1
    const seen = new Set()
    let toolIcons = 0
    let appIcons = 0
    let capsuleIcons = 0
    let docks = 0
    for (let i = 0; i < pages; i += 1) {
      if (i > 0) {
        const dot = page.locator(`[data-page-dot="${i}"]`)
        if ((await dot.count()) === 0) break
        await dot.click()
        await page.waitForTimeout(250)
      }
      const per = await page.evaluate(() => {
        const icons = [...document.querySelectorAll('main [data-icon-tile]')]
        return {
          ids: icons.map((x) => x.dataset.iconTile),
          tools: icons.filter((x) => x.dataset.iconKind === 'tool').length,
          apps: icons.filter((x) => x.dataset.iconKind === 'app').length,
          capsules: icons.filter((x) => x.dataset.iconKind === 'capsule').length,
          docks: document.querySelectorAll('[data-wall-dock],[data-dock-tile]').length,
          inGrid: icons.every((x) => !!x.closest('[data-wall-item]')),
        }
      })
      per.ids.forEach((id) => id && seen.add(id))
      toolIcons += per.tools
      appIcons += per.apps
      capsuleIcons += per.capsules
      docks = Math.max(docks, per.docks)
    }
    if (pages > 1 && (await page.locator('[data-page-dot="0"]').count()) > 0) {
      await page.locator('[data-page-dot="0"]').click()
      await page.waitForTimeout(250)
    }
    // 桌子上**看得到**的图标必须来自清单：工具图标的 id 是 `tool:<id>`，认不出来就是幽灵。
    // 早先这里断言 `expected === actual`（墙上图标数 == 全部工具 + 应用 + 胶囊数）—— 那只在
    // 「出厂墙、什么都没藏」时成立：这张桌子可以藏图标、可以只挑几个放上去（这就是产品本身），
    // 于是这台机器上它一直红（21 vs 2）。现在断言的是**不造假**：可见的都能在清单里找到、
    // 而且不超过清单（多了就是幽灵），不再要求「全都在墙上」。
    const knownTools = new Set(tools.filter((it) => it.id !== 'dashboard').map((it) => `tool:${it.id}`))
    const ghostTools = [...seen].filter((id) => id.startsWith('tool:') && !knownTools.has(id))
    return {
      expected,
      actual: seen.size,
      ghostTools,
      toolIcons,
      appIcons,
      capsuleIcons,
      docks,
      pages,
    }
  })()
  check(
    '桌面图标与清单对账（可见图标都在清单里、没有幽灵工具图标、数量不超过清单）',
    iconReconcile.actual >= 1 &&
      iconReconcile.actual <= iconReconcile.expected &&
      iconReconcile.ghostTools.length === 0 &&
      iconReconcile.docks === 0,
    JSON.stringify(iconReconcile),
  )

  // 点工具图标 = 拉起主页面（§4.2）：工作台原地换页，不整页重载。
  // 工具图标的 kind 是 `app`、id 是 `tool:<工具 id>`（Dashboard 的 iconTiles 约定）；
  // 它们可能分布在不同页，所以逐页找第一个，别用 `data-icon-kind="tool"` 这种不存在的取值。
  const toolIcon = await (async () => {
    const pages = Number(await page.getAttribute('[data-wall-pager]', 'data-pages')) || 1
    for (let i = 0; i < pages; i += 1) {
      if (i > 0) {
        const dot = page.locator(`[data-page-dot="${i}"]`)
        if ((await dot.count()) === 0) break
        await dot.click()
        await page.waitForTimeout(250)
      }
      const count = await page.locator('main [data-icon-tile][data-icon-tile^="tool:"]').count()
      if (count > 0) return { count, page: i }
    }
    return { count: 0, page: -1 }
  })()
  check('桌面上有工具图标（可以点进工具主页面）', toolIcon.count > 0, JSON.stringify(toolIcon))
  await page.click('main [data-icon-tile][data-icon-tile^="tool:"]', { timeout: 10000 })
  const afterIconClick = await page.getAttribute('main [data-tool-page]', 'data-tool-page', {
    timeout: 10000,
  })
  check(
    '点工具图标 → 工作台拉起该工具主页面（不是桌面）',
    !!afterIconClick && afterIconClick !== 'dashboard',
    `toolPage=${afterIconClick}`,
  )

  const retireInfo = await page.evaluate(() => ({
    desktopEntry: !!document.querySelector('aside [data-nav-desktop]'),
    // 工具清单（nav）里不该再有 dashboard 的「信息墙」条目（D2 可见清单退役）。
    // 判据按按钮 title 的「名字 · 状态」前缀，别用 textContent 子串：新工具的状态文案里
    // 出现「信息墙」三个字就会假阳性（AGENTS.md「读侧栏描述会假阳性」同款教训）。
    navWall: [...document.querySelectorAll('aside nav button')].some((b) =>
      (b.getAttribute('title') ?? '').startsWith('信息墙 ·'),
    ),
  }))
  check(
    '侧栏顶部有「桌面」入口且工具清单里没有信息墙条目（D2 退役）',
    retireInfo.desktopEntry && !retireInfo.navWall,
    JSON.stringify(retireInfo),
  )

  // 侧栏切页 = 真换页：上一页整个卸载，不是在一张长页面上滚到别的位置
  await clickTool('RSS')
  await waitMain(/RSS/i)
  const switched = await page.evaluate(() => ({
    toolPage: document.querySelector('main [data-tool-page]')?.getAttribute('data-tool-page') ?? '',
    title: document.querySelector('main h1')?.innerText.trim() ?? '',
  }))
  check(
    '切侧栏 = 真换页（RSS 页挂上、页面标题跟着换）',
    switched.toolPage === 'rss' && /RSS/i.test(switched.title),
    JSON.stringify(switched),
  )

  // 6) Vitals 本机体检 + 端口控制面板
  await clickTool('本机体检')
  let t = await waitMain(/监听中的 TCP 端口|Listening TCP ports/)
  check('Vitals 面板渲染（指标卡片 + 监听端口列表）', /CPU|cpu/.test(t) && /监听中的 TCP 端口|Listening TCP ports/.test(t), t.split('\n').slice(0, 2).join(' '))
  check('Vitals 显示受保护的 8790 端口或受保护标识', /8790|受保护|Protected/.test(t))

  // 私密编辑器面板已整体下线（§3.31）。

  // 7b) 单文件 HTML 工具（/api/htmltool + ihubStore 存档）已下线：那是「导入清单」那套机制，
  //     现在库里一个目录里的每个 .html 由后端按 /apps/<路径> 托管，契约由
  //     packaging/verify-backend.sh 在临时目录里全量断言（这里不再重复测后端）。
  const base = URL.replace(/\/?$/, '/')

  // 7d) RSS 订阅：面板 = 一源一行；没订阅时给空态引导（这一段**只读**，真实配置一个字不写）
  await clickTool('RSS')
  // 等"加载中…"换成"N 个源"（或空态）再数行：只匹配介绍文案会读到还没加载完的 0 行。
  t = await waitMain(/个源 · 一个源一个信息墙格子|还没有订阅/)
  const rssPanel = await page.evaluate(() => ({
    panel: document.querySelectorAll('main [data-testid="rss-panel"]').length,
    addForm: document.querySelectorAll('main [data-rss-add] input[data-rss-new-url]').length,
    feeds: document.querySelectorAll('main [data-rss-feed]').length,
    empty: /还没有订阅/.test(document.querySelector('main')?.innerText ?? ''),
    // 每行都必须能改地址（编辑按钮），这是「每一个都可以设置 rss 地址」的落点
    editButtons: document.querySelectorAll('main [data-rss-edit]').length,
  }))
  check(
    'RSS 面板：有新增表单，每个源一行且都能改地址',
    rssPanel.panel === 1 && rssPanel.addForm === 1
      && (rssPanel.feeds === 0 ? rssPanel.empty : rssPanel.editButtons === rssPanel.feeds),
    JSON.stringify(rssPanel),
  )
  check(
    'RSS 面板：地址输入框可编辑（不写配置，只验控件在）',
    await page.locator('main [data-rss-new-url]').isEditable(),
  )

  // 7e) 设置界面：入口 / 分类导航 / 分区内容 / ESC 返回
  //     这一组只断言"与运行环境无关"的行为（浏览器态 isTauri()=false，写操作被拒绝并如实提示）
  const workbenchNav = (await page.locator('aside button').allInnerTexts()).join(' | ')
  check('工作台侧栏有设置入口', /设置/.test(workbenchNav), workbenchNav.replace(/\n/g, ' '))

  await clickTool('设置')
  let s = await waitMain(/当前配置速览/)
  const settingsNav = (await page.locator('aside button').allInnerTexts()).join(' | ')
  check(
    '设置界面：左侧分类导航',
    ['通用', '热键', '托盘'].every((name) => settingsNav.includes(name)),
    settingsNav.replace(/\n/g, ' '),
  )
  check('通用分区渲染配置信息', /设置版本/.test(s) && /配置文件/.test(s), s.split('\n')[0])
  // 浏览器里**本来就能写**（保存走 PUT /api/settings，后端按 Host/Origin 放行）。所以这里断言的是
  // 「文案说真话 + 写入口真的可用」，而不是早先那句「只能看、不能存」。
  // 提示也不再是一条盖在整张卡片上的通用横幅（太宽泛）：桌面壳专属的项就在自己那一行里说明原因。
  check(
    '浏览器态：桌面壳专属项就地说明，不再有整卡通用横幅',
    !/这份配置在这里同样能改/.test(s) && /桌面壳/.test(s) && !/只能看|只读/.test(s),
    s.replace(/\s+/g, ' ').slice(0, 140),
  )
  check(
    '浏览器态：日志按钮锁着，且这一行写明要桌面壳',
    (await page.locator('main button', { hasText: '查看日志' }).first().isDisabled()) &&
      /读日志要桌面壳/.test(s),
  )
  check(
    '浏览器态：保存入口可用（应用名称输入框可编辑 + 全部恢复默认按钮可点）',
    (await page.locator('main [data-app-name-input]').isEditable()) &&
      !(await page.locator('main button', { hasText: '全部恢复默认' }).first().isDisabled()),
  )

  await page.locator('aside button', { hasText: '托盘' }).first().click()
  s = await waitMain(/窗口与菜单栏/)
  check(
    '分类切换：托盘分区显示已实现的三张卡片',
    /窗口与菜单栏/.test(s) && /图标点击行为/.test(s) && /托盘菜单入口/.test(s),
    s.split('\n').slice(0, 2).join(' '),
  )
  check(
    '托盘分区不再显示占位（控件已实现）',
    !/本节控件尚未实现/.test(s),
    s.split('\n').slice(0, 2).join(' '),
  )
  check(
    '托盘分区说明关窗 / 点击行为与托盘菜单入口',
    /关窗行为/.test(s) &&
      /右键始终弹出菜单/.test(s) &&
      /显示面板/.test(s) &&
      // 菜单项就写「设置」，不带省略号（macOS 的省略号意思是"还要再开一层"，这里只是切视图）
      !/设置…/.test(s) &&
      // 托盘菜单的退出项就是「退出」两个字（不带产品名）
      /退出/.test(s) && !/退出 ihub/.test(s),
    s.split('\n').slice(0, 2).join(' '),
  )
  check(
    '托盘分区：浏览器里控件可用（写进配置，效果在桌面端看）',
    !(await page.locator('select[aria-label="左键单击"]').isDisabled()) &&
      /菜单栏图标/.test(s) && /桌面端/.test(s),
    s.replace(/\s+/g, ' ').slice(0, 140),
  )
  check(
    '托盘菜单入口列出「打开桌面网页」（托盘形态的网页入口）',
    /打开桌面网页/.test(s) && /127\.0\.0\.1:8790/.test(s),
    s.replace(/\s+/g, ' ').slice(0, 200),
  )

  // ESC 返回上一个界面（与左上角「返回」按钮同一条路径）
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  const backNav = (await page.locator('aside button').allInnerTexts()).join(' | ')
  check('ESC 从设置返回工作台', /RSS|Scheduler/.test(backNav) && /设置/.test(backNav), backNav.replace(/\n/g, ' '))

  // 深链：?view=settings&section=hotkeys 直接打开指定分区
  await page.goto(`${URL}?view=settings&section=hotkeys`, { waitUntil: 'networkidle' })
  // 等动作行（分区正文是按需加载的块）：外壳先画出页头，只等页头会跑在块到货之前
  s = await waitMain(/呼出 \/ 收起面板/)
  check(
    '设置深链直达热键分区',
    /全局快捷键/.test(s) && /组合键/.test(s),
    s.split('\n')[0],
  )
  // 浏览器态现在也能读到动作表（走 /api/settings 的 schema）：可以看、不能存 ——
  // 判据是「动作表真渲染出来 + 保存被拒的说明在场」，不再是「读不到」。
  check(
    '热键分区在浏览器态展示动作表，并写明录制要在桌面端',
    /呼出 \/ 收起面板|Show \/ hide panel/i.test(s) &&
      (await page.locator('main [data-hotkeys-browser-note]').count()) > 0 &&
      (await page.locator('main button[disabled]', { hasText: '重录' }).count()) > 0,
    s.replace(/\s+/g, ' ').slice(0, 120),
  )

  await page.goto(URL, { waitUntil: 'networkidle' })
  await page.waitForSelector('aside button', { timeout: 10000 })

  // 8) 深链：/apps/<工具 id> 直达工具页（给热键 / 脚本用）
  await page.goto(`${URL}apps/vitals`, { waitUntil: 'networkidle' })
  t = await waitMain(/CPU|监听中的 TCP 端口/)
  const deepTool = await page.getAttribute('main [data-tool-page]', 'data-tool-page')
  check('深链直达工具页', deepTool === 'vitals' && /CPU|监听中的 TCP 端口/.test(t), `toolPage=${deepTool}`)

  // 9) 信息墙（M1~M6 面板）—— 这是**工作台形态**：/?tool=dashboard 是
  //    信息墙工具页，格子铺成便当网格（便当布局现在只属于这个模块）。
  //    走深链直达：侧栏有没有「桌面」取决于后端适配器是否已注册，这里不作依赖。
  //    标题随 D7 改名为「桌面」（原「信息墙」），断言跟界面走。
  await page.goto(`${URL}?tool=dashboard`, { waitUntil: 'networkidle' })
  t = await waitMain(/桌面/)
  check(
    '桌面面板渲染（标题 + 手动刷新入口）',
    // 手动刷新现在是图标按钮（aria-label + title 仍是「手动刷新」），正文里不会再出现这四个字
    /桌面/.test(t) &&
      (await page.locator('main [title="手动刷新"]').count()) > 0,
    t.split('\n').slice(0, 3).join(' '),
  )

  // 9a) 「浏览器打开」只在 Tauri 桌面壳里出现（浏览器里已经在浏览器了，见 Dashboard.tsx 的 isTauri() 门）；
  //     真开新标签页由壳的 AX 验收覆盖，这里只断言浏览器态不画这个多余的入口。
  check('浏览器态墙头不画「浏览器打开」（仅 Tauri 壳里有）', !/浏览器打开/.test(t), t.replace(/\s+/g, ' ').slice(0, 160))

  // 9b) 信息墙独立页（/?view=wall）：**只放信息墙** —— 副屏全屏看的就是这一页。
  //     这一组是回归线：入口以前开的是工作台，屏幕上跟着一整排小工具卡。
  await page.goto(`${URL}?view=wall`, { waitUntil: 'networkidle' })
  t = await waitMain(/桌面/)
  check(
    '独立页渲染桌面（可见标题 + 手动刷新）',
    // 手动刷新现在是图标按钮（aria-label + title 仍是「手动刷新」），正文里不会再出现这四个字
    /桌面/.test(t) &&
      (await page.locator('main [title="手动刷新"]').count()) > 0,
    t.replace(/\s+/g, ' ').slice(0, 140),
  )
  const wallInfo = await page.evaluate(() => {
    const m = document.querySelector('main')
    // 阶段 C：独立页 = 桌面全屏（分页墙 + 图标，分区头已删）。图标标签里合法出现工具名，
    // 扫「有没有漏进工作台入口」时逐块剔掉图标文本再比。
    // 逐块剔除图标文本：`innerText` 对不可见元素可能返回空串，用 split 去不掉，改成克隆后删节点
    const clone = m?.cloneNode(true)
    clone?.querySelectorAll('[data-icon-tile]').forEach((el) => el.remove())
    const text = clone?.innerText ?? ''
    return {
      wallRoot: !!document.querySelector('main[data-wall-page]'),
      aside: !!document.querySelector('aside'),
      bentoGrid: !!document.querySelector('.bento-grid'),
      cards: document.querySelectorAll('.bento-card').length,
      otherTools: ['RSS', 'Scheduler', '工作台', '设置'].filter((n) =>
        text.includes(n),
      ),
      webOpenBtn: [...document.querySelectorAll('main button')].some((b) =>
        (b.textContent ?? '').includes('浏览器打开'),
      ),
      hOverflow: document.documentElement.scrollWidth > window.innerWidth,
    }
  })
  check(
    '独立页没有侧栏、没有工具卡，格子铺成便当网格（整页只有墙）',
    wallInfo.wallRoot && !wallInfo.aside && wallInfo.bentoGrid && wallInfo.cards >= 3,
    JSON.stringify(wallInfo),
  )
  check(
    '独立页正文里不出现其它小工具 / 工作台入口（应用图标除外）',
    wallInfo.otherTools.length === 0,
    wallInfo.otherTools.join(' '),
  )
  // `?view=wall` 是侧边栏折叠的桌面视图；浏览器态同样没有「浏览器打开」。
  check(
    '桌面视图（?view=wall）是折叠侧栏的工作台页，浏览器态无「浏览器打开」',
    wallInfo.wallRoot && wallInfo.webOpenBtn === false,
    JSON.stringify({ wallRoot: wallInfo.wallRoot, webOpenBtn: wallInfo.webOpenBtn }),
  )
  check('独立页不横向溢出', wallInfo.hOverflow === false, JSON.stringify(wallInfo))

  // 接口就绪 → 断言真实数据；接口未就绪 → 断言如实报错（不白屏、不编数据）
  const cellsRes = await fetch(`${base}api/dashboard/cells`)
  let cellsBody = null
  try {
    cellsBody = await cellsRes.json()
  } catch {
    cellsBody = null
  }
  if (cellsRes.status === 200 && Array.isArray(cellsBody?.cells)) {
    const shown = cellsBody.cells.filter((c) => c.enabled)

    // 阶段 F7：**按插件对账**（plan §5 F7）——格子不再按「中心 15 格」数，而是跟
    // /api/plugins 里的 tiles 声明逐一对账：每个声明的格子在墙上恰好一次、墙上没有「野生格子」。
    {
      const pluginsRes = await fetch(`${base}api/plugins`)
      let pluginsBody = null
      try { pluginsBody = await pluginsRes.json() } catch { pluginsBody = null }
      const declared = [
        ...(pluginsBody?.plugins ?? []),
        ...(pluginsBody?.capabilities ?? []),
      ].flatMap((p) => p.tiles ?? [])
      const cellIds = cellsBody.cells.map((c) => c.id)
      const dupIds = cellIds.filter((id, i) => cellIds.indexOf(id) !== i)
      const undeclared = cellIds.filter((id) => !declared.includes(id))
      const missing = declared.filter((id) => !cellIds.includes(id))
      check(
        '按插件对账：每格都有产地声明、每个声明的格恰好一次',
        dupIds.length === 0 && undeclared.length === 0 && missing.length === 0,
        JSON.stringify({ cells: cellIds.length, declared: declared.length, dupIds, undeclared, missing }),
      )
    }
    if (shown.length > 0) {
      // 取**第 1 页上真实存在**的一格：`cells` 的顺序是插件声明顺序，第一格可能被用户放到第 2 页，
      // 那时它根本不在 DOM 里，断言就会拿「格子不在本页」当成「墙没渲染」。
      const onPage0 = new Set(
        await page
          .locator('main [data-cell]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-cell'))),
      )
      const first = shown.find((c) => onPage0.has(c.id)) ?? shown[0]
      const esc = String(first.title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      t = await waitMain(new RegExp(esc))
      check('信息墙渲染真实格子（格子标题出现在 <main>）', t.includes(first.title), `${first.id} · ${first.title}`)
      const hrefs = await page
        .locator('main [data-cell] a[href]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('href')))
      check(
        '格子可点 = 深链（<a href> 存在，不是按钮假链接）',
        hrefs.some((h) => h && h !== '#'),
        hrefs.slice(0, 3).join(' | '),
      )
      // 墙头计数用「非 ok 或非 fresh」算异常格。页面 DOM 与下面那次 smoke 自己发的 fetch
      // 是两份快照（冷启动后头几十秒会撞上刷新），所以只在单页（= 全部格子都在 DOM 里）时
      // 与 DOM 自己的 data-status/data-staleness 对账，避免把跨快照差异误报成产品缺陷。
      const dom = await page.evaluate(() => ({
        flagged: [...document.querySelectorAll('main [data-cell]')].filter(
          (el) => el.dataset.status !== 'ok' || el.dataset.staleness !== 'fresh',
        ).length,
        pages: Number(document.querySelector('[data-wall-pager]')?.getAttribute('data-pages') ?? 0),
      }))
      const headN = /·\s*(\d+)\s*格异常/.exec(t)?.[1]
      if (dom.pages <= 1) {
        check(
          '墙头异常计数 == 当前页异常格数（单页时即全部）',
          headN === undefined ? dom.flagged === 0 : Number(headN) === dom.flagged,
          `head=${headN} dom=${dom.flagged}`,
        )
      } else {
        check('多页时墙头仍给出异常计数或「全部正常」', headN !== undefined || /全部正常/.test(t), t.replace(/\s+/g, ' ').slice(0, 120))
      }
    } else {
      // 200 + total: 0 = 空态（不是错误、不是加载态）
      t = await waitMain(/还没有格子/)
      check('信息墙空态（total: 0 → 明确提示而非报错）', /还没有格子/.test(t), t.replace(/\s+/g, ' ').slice(0, 120))
    }
  } else {
    // 后端还没提供 /api/dashboard/*（后端卡尚未合并）：面板必须自己灰一块并给出怎么办
    check(
      '信息墙接口未就绪时如实进入错误态（不白屏、不编数据）',
      /HTTP 404|HTTP \d{3}|连不上|失败/.test(t),
      t.replace(/\s+/g, ' ').slice(0, 160),
    )
  }

  // 9c) 定时任务（cron 式调度）：调度状态正常展示
  await page.goto(`${URL}?tool=scheduler`, { waitUntil: 'networkidle' })
  // 等面板正文（调度状态）而不是「定时任务」四个字：标题和侧栏先出现，面板是按需加载的块
  t = await waitMain(/调度中|调度已关闭/)
  check(
    '定时任务面板渲染（调度状态正常展示）',
    /定时任务/.test(t) && /调度中|调度已关闭/.test(t),
    t.replace(/\s+/g, ' ').slice(0, 160),
  )

  const jobCell = await page.evaluate(() => {
    const el = document.querySelector('main [data-testid="scheduler-job"]')
    if (!el) return null
    return {
      id: el.getAttribute('data-job') ?? '',
      text: (el.innerText ?? '').replace(/\s+/g, ' ').slice(0, 220),
    }
  })
  if (jobCell) {
    check(
      '任务卡带任务 id + 上次运行 + 下次时间（信息墙格子的同一份状态）',
      jobCell.id.length > 0 && /上次运行：/.test(jobCell.text) && /下次：/.test(jobCell.text),
      JSON.stringify(jobCell),
    )
    const runBtn = page.locator('main [data-testid="scheduler-job"] button', { hasText: '立即运行' }).first()
    let ranNow = '按钮不可用（任务没就绪）'
    if (await runBtn.isEnabled().catch(() => false)) {
      await runBtn.click()
      try {
        t = await waitMain(/跑完了|没跑成/, 120000)
        ranNow = (t.match(/[^\n]*(跑完了|没跑成)[^\n]*/) ?? [''])[0].slice(0, 160)
      } catch (e) {
        ranNow = String(e).slice(0, 160)
      }
    }
    check('点「立即运行」真跑一次并在面板留痕', /跑完了|没跑成/.test(ranNow), ranNow)
  }

  await page.goto(`${URL}?view=wall`, { waitUntil: 'networkidle' })
  await waitMain(/桌面/)

  // 10) 桌面偏好：外观 / 排布（「自定义」弹层）+ 尺寸 / 显隐（编辑态）—— 写进墙的**配置文件**
  //     （~/.ihub/wall.yaml + wall.layout.json），刷新后还在；localStorage 只是首屏缓存。
  //     分工是刻意收过的：「自定义」只留全局项，逐格清单已删（与组件库、尺寸磁贴三处重复）。
  //     改动最后会「恢复默认」，不给无 JS 报错那条断言留脏状态。
  //     控件挂在**信息墙墙头**的弹层上（data-pref-*，便当布局只服务这面墙），所以这一段走 ?tool=dashboard。
  await page.goto(`${URL}?tool=dashboard`, { waitUntil: 'networkidle' })
  // 「自定义」弹层挂在**编辑态抽屉**里（ComponentLibrary 的第二个页签）：先进编辑态，它才在。
  // 抽屉之前的版本里它是墙头的一个按钮，所以下面几处「刷新后弹层还在不在」都要走这个入口。
  const enterEdit = async () => {
    if ((await page.locator('[data-pref-trigger]').count()) === 0) {
      await page.locator('main [data-edit-trigger]').click()
      await page.waitForSelector('[data-pref-trigger]', { timeout: 10000 })
      await page.waitForTimeout(400)
    }
  }
  await enterEdit()
  await page.waitForSelector('main [data-bento-card]', { timeout: 15000 })
  const themeOf = () => page.evaluate(() => document.documentElement.dataset.theme || 'dark')
  const cardBgLum = async () =>
    page.evaluate(() => {
      const el = document.querySelector('main')
      const parts = (el ? getComputedStyle(el).backgroundColor : 'rgb(0,0,0)').match(/\d+/g) ?? ['0', '0', '0']
      const [r, g, b] = parts.map(Number)
      return Math.round((r + g + b) / 3)
    })
  // 随便挑一个格子做尺寸/显隐实验：格子清单是配置驱动的（cron.<任务> 这类动态格），
  // 写死某个 id 会在换机器 / 改 dashboard.json 后变成假红。
  const targetId = await page.evaluate(() => {
    // 只挑**格子**（带 data-cell）：图标固定 1×1，不参与尺寸/显隐实验
    const cards = [...document.querySelectorAll('main [data-bento-card]')]
    const c = cards.find((el) => el.dataset.cell !== undefined) ?? cards[0]
    return c?.dataset.bentoCard ?? ''
  })
  // 默认尺寸分两类：图标 1×1 / 格子 md（挑到图标是常态：页 1 先是图标流）
  const targetDefault = targetId.includes(':') ? 'sm' : 'md'
  const cellSpan = () => page.getAttribute(`main [data-bento-card="${targetId}"]`, 'data-bento-span')
  const cellCount = () => page.locator('main [data-bento-card]').count()
  const openCustomize = async () => {
    await page.locator('[data-pref-trigger]').click()
    await page.waitForSelector('[data-pref-panel]', { timeout: 5000 })
  }

  check(
    '自定义入口默认收起 + 无偏好 = 深色基线（html[data-theme]）',
    (await themeOf()) === 'dark' && (await page.locator('[data-pref-panel]').count()) === 0,
    await themeOf(),
  )

  await openCustomize()
  const prefCount = await page.locator('[data-pref-panel]').evaluate((el) => ({
    themes: el.querySelectorAll('[data-pref-theme]').length,
    packing: el.querySelectorAll('[data-pref-packing]').length,
    // 逐格清单必须**不存在**：显隐归组件库、尺寸归 ⤢ 磁贴，弹层再列一份就是三处重复
    sizes: el.querySelectorAll('[data-pref-size]').length,
    hides: el.querySelectorAll('[data-pref-hide]').length,
  }))
  check(
    '自定义弹层：只有全局项（外观两档 + 排布两档），不再列逐格清单',
    prefCount.themes === 2 && prefCount.packing === 2 && prefCount.sizes === 0 && prefCount.hides === 0,
    JSON.stringify(prefCount),
  )

  // 外观深 → 浅：html 属性翻转、内容区底色变浅、被桥接的侧栏文字同步变深
  const lumBefore = await cardBgLum()
  const navDark = () =>
    page.evaluate(() => {
      // 侧栏「设置」入口在顶部分组里，不在 <nav> 内：取侧栏里第一个导航项即可
      const el = document.querySelector('aside .ui-nav__item')
      if (!el) return false
      const parts = getComputedStyle(el).color.match(/\d+/g) ?? ['255', '255', '255']
      const [r, g, b] = parts.map(Number)
      return r + g + b < 400 // 深字（#3f3f46 这一档）才算桥接成功
    })
  await page.locator('[data-pref-theme="light"]').click()
  await page.waitForTimeout(200)
  // 编辑态会自动收起侧栏（全宽给墙），抽屉又占掉了 aside —— 量「浅色下侧栏文字变深」之前，
  // 先退出编辑态（ESC，只退编辑态 / 关弹层，主题落在 <html> 上不会变回去，侧栏随之放回）。
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  // 退出编辑态现在会自己把侧栏放回来；只在侧栏仍收着时才 ⌘\\ 切一下（否则会把它又收起）
  if ((await page.locator('aside .ui-nav__item').count()) === 0) {
    await page.evaluate(() =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '\\', metaKey: true, bubbles: true, cancelable: true }),
      ),
    )
    await page.waitForTimeout(400)
  }
  const lumAfter = await cardBgLum()
  check(
    '切「浅色」：html[data-theme=light]，内容区变浅 + 侧栏文字变深（工具类桥接生效）',
    (await themeOf()) === 'light' &&
      lumBefore < 80 &&
      lumAfter > 200 &&
      (await navDark()),
    `bg ${lumBefore} → ${lumAfter}`,
  )

  // ESC 只关弹层（不把工作台退回启动器、不离开信息墙页），刷新后主题还在
  check(
    'ESC 只关自定义弹层，信息墙工具页原样留着',
    (await page.locator('[data-pref-panel]').count()) === 0 &&
      (await page.locator('main [data-tool-page="dashboard"]').count()) === 1,
  )
  await page.reload({ waitUntil: 'networkidle' })
  await enterEdit()
  check('浅色主题刷新后保留（文件里的 theme 读回）', (await themeOf()) === 'light', await themeOf())

  // 10b) 双向：UI 的改动落进 wall.yaml，手改文件又能热重载回界面（3s 轮询，不刷新）。
  check('弹层切浅色写进了 wall.yaml（theme: light）', /theme: light/.test(wallYaml()))
  // 手改 packing 两趟：free → 界面跟着变，再 compact → 又跟着变回来（同一份状态，两个入口）。
  // 编辑态**故意**挡住外部改动（拖到一半被重排会很糟），所以先退出编辑态，读墙上的 data-packing
  // 而不是弹层里的 aria-pressed —— 弹层现在只活在编辑态抽屉里，开着它反而验不到热重载。
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  const packingNow = () => page.getAttribute('[data-wall-pager]', 'data-packing')
  writeFileSync(wallYamlPath, wallYaml().replace(/packing: (compact|free)/, 'packing: free'))
  await page.waitForTimeout(4200)
  const hotFree = (await packingNow()) === 'free'
  writeFileSync(wallYamlPath, wallYaml().replace(/packing: (compact|free)/, 'packing: compact'))
  await page.waitForTimeout(4200)
  const hotBack = (await packingNow()) === 'compact'
  check(
    '手改 wall.yaml 后热重载（free → 界面跟着变 → 改回 compact 又跟着变，全程不刷新）',
    hotFree && hotBack,
    `free=${hotFree} back=${hotBack}`,
  )
  // 10c) 分页方式与页码位置：切到「长页 + 上方」要落盘并生效，再切回固定 + 下方
  await enterEdit()
  if ((await page.locator('[data-pref-panel]').count()) === 0) await openCustomize()
  await page.locator('[data-pref-page-mode="free"]').click()
  await page.locator('[data-pref-page-nav="top"]').click()
  await page.waitForTimeout(1000)
  const freeMode = await page.getAttribute('[data-wall-pager]', 'data-page-mode')
  const freeNav = await page.getAttribute('[data-wall-pager]', 'data-page-nav')
  check(
    '分页方式：切「长页 + 页码在上」→ 墙标记切换并写进 wall.yaml',
    freeMode === 'free' && freeNav === 'top' &&
      /pageMode: free/.test(wallYaml()) && /pageNav: top/.test(wallYaml()),
    `mode=${freeMode} nav=${freeNav}`,
  )
  // 长页 = 高度不设上限：pager 没有 max-height、也不自己滚（滚动交给内容区，一层滚动条），
  // 之前是「max-height + overflow:auto」—— 固定高度里再滚一层，跟固定分页只差一个滚动条
  const freeBox = await page.evaluate(() => {
    const pager = document.querySelector('[data-wall-pager]')
    if (!pager) return null
    const st = getComputedStyle(pager)
    const inner = [...pager.children].find((el) => !el.classList.contains('page-dots'))
    const ist = inner ? getComputedStyle(inner) : null
    return {
      maxHeight: st.maxHeight,
      overflowY: st.overflowY,
      inlineStyle: pager.getAttribute('style') ?? '',
      innerOverflowY: ist?.overflowY ?? '',
      innerScrolls: inner ? inner.scrollHeight - inner.clientHeight > 4 : false,
    }
  })
  check(
    '长页模式：墙不设 max-height，内层也不再自己滚（整页随内容长）',
    !!freeBox &&
      freeBox.maxHeight === 'none' &&
      freeBox.overflowY === 'visible' &&
      !freeBox.inlineStyle.includes('max-height') &&
      freeBox.innerOverflowY === 'visible' &&
      !freeBox.innerScrolls,
    JSON.stringify(freeBox),
  )
  await page.locator('[data-pref-page-mode="fixed"]').click()
  await page.locator('[data-pref-page-nav="bottom"]').click()
  await page.waitForTimeout(1000)
  check(
    '分页方式：切回「固定 + 页码在下」',
    (await page.getAttribute('[data-wall-pager]', 'data-page-mode')) === 'fixed' &&
      (await page.getAttribute('[data-wall-pager]', 'data-page-nav')) === 'bottom' &&
      /pageMode: fixed/.test(wallYaml()),
  )
  // 10d) 分组与**声明归属**：名字 + 归属在 wall.yaml，span + 折叠状态在 wall.layout.json。
  //      分组是**容器**：卡片在组自己的网格里排，坐标是组内的；组的高度是它的内容，位置是文档顺序。
  //      所以「框装不下卡片」「框和卡片互相压住」这一类 bug 在结构上不可能发生。
  //      卡片属于哪个组是**写出来的**（cells[].group）；声明了组却没有坐标的卡片会被放进组里。
  {
    const before = await fetch(`${URL}api/dashboard/wall`).then((r) => r.json())
    const base = before.config
    const layout = {
      ...base.layout,
      'tool:vitals': { page: 0, x: 0, y: 0, w: 3, h: 1 }, // 组员（组内坐标）
      'tool:rss': { page: 0, x: 0, y: 6, w: 1, h: 1 }, // 散卡（不在任何组里）
    }
    delete layout['tool:scheduler'] // 故意不给坐标：声明了组就该落进组里
    const put = (regions) =>
      fetch(`${URL}api/dashboard/wall`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            ...base,
            regions,
            groups: { 'tool:vitals': 'tools', 'tool:scheduler': 'tools' },
            layout,
          },
        }),
      })
    // 外部写入 + 热重载：编辑态会挡住外部改动，先退出（分组折叠在两种模式下都能点）
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    await put([{ id: 'tools', name: '工具', page: 0, span: 6 }])
    await page.waitForTimeout(4200)
    const region = await page.evaluate(() => {
      const block = document.querySelector('[data-wall-region="tools"]')
      const pager = document.querySelector('[data-wall-pager]')
      const gap = Number(pager?.getAttribute('data-grid-gap') ?? 12)
      const rowH = Number(pager?.getAttribute('data-row-height') ?? 80)
      const label = block?.querySelector('[data-region-label]')
      const head = block?.querySelector('[data-region-head]')
      const read = (id) => {
        const el = document.querySelector(`[data-wall-item="${id}"]`)
        if (!el) return { member: '', inside: false, box: null }
        // 卡片是否在**组自己的框**里：这是容器模型的核心断言
        const r = el.getBoundingClientRect()
        const b = block?.getBoundingClientRect()
        const inside = !!b && r.top >= b.top - 2 && r.bottom <= b.bottom + 2 &&
          r.left >= b.left - 2 && r.right <= b.right + 2
        return { member: el.getAttribute('data-region') ?? '', inside, box: [Math.round(r.width), Math.round(r.height)] }
      }
      const vitals = read('tool:vitals')
      const scheduler = read('tool:scheduler')
      const rss = read('tool:rss')
      return {
        blocks: document.querySelectorAll('[data-wall-region]').length,
        name: label?.textContent ?? '',
        // 标题在组**内部**（容器模型）：它的下沿不超过组内网格的上沿
        headInsideBlock: head && block
          ? Math.round(head.getBoundingClientRect().top) >= Math.round(block.getBoundingClientRect().top) - 1
          : false,
        span: (block?.getAttribute('data-region-box') ?? '').split(',')[1] ?? '',
        declared: vitals,
        unplaced: scheduler,
        outside: rss,
        items: document.querySelectorAll('main [data-wall-item]').length,
        blockH: Math.round(block?.getBoundingClientRect().height ?? 0),
        rowH,
        gap,
      }
    })
    check(
      '分组：名字 + 归属写进 wall.yaml、span 写进 wall.layout.json，组员带 data-region 且在组内',
      region.blocks === 1 && region.name === '工具' && region.span === '6' &&
        region.declared.member === 'tools' && region.unplaced.member === 'tools' &&
        region.outside.member === '',
      JSON.stringify(region),
    )
    check(
      '分组：组员的矩形真的落在组的框里（容器模型，不是画在卡片下面的图层）',
      region.declared.inside && region.unplaced.inside && !region.outside.inside,
      JSON.stringify({ declared: region.declared.inside, unplaced: region.unplaced.inside, outside: region.outside.inside }),
    )
    check(
      '分组：标题在组内部（不占网格行，也不画在卡片上方那条带里）',
      region.headInsideBlock === true,
      `headInsideBlock=${region.headInsideBlock}`,
    )
    check(
      '分组：归属写在 wall.yaml 的 cells 条目里（坐标文件里没有归属）',
      // 注释里也有 `group: tools` 的示例，所以只认非注释的键
      /^\s+group: tools$/m.test(wallYaml()) && !/group/.test(readFileSync(wallLayoutPath, 'utf8')),
      wallYaml().split(/^cells:/m)[1]?.slice(0, 80).replace(/\n/g, ' '),
    )

    // 折叠：只剩标题栏、卡片不渲染；展开后全部回来
    await page.locator('[data-region-toggle="tools"]').click()
    await page.waitForTimeout(900)
    const folded = await page.evaluate(() => ({
      collapsed: document.querySelector('[data-wall-region="tools"]')?.getAttribute('data-region-collapsed'),
      frameH: Math.round(document.querySelector('[data-wall-region="tools"]').getBoundingClientRect().height),
      // 折叠的组员必须**从 DOM 里消失**：总数会被「空出来的行让下一页的卡补位上来」影响，
      // 所以按 id 数，不按总数数
      members: ['tool:vitals', 'tool:scheduler'].filter((id) =>
        document.querySelector(`[data-wall-item="${id}"]`),
      ).length,
      stored: null,
    }))
    const apiAfter = await fetch(`${URL}api/dashboard/wall`).then((r) => r.json())
    folded.stored = apiAfter.config.regions.find((r) => r.id === 'tools')?.collapsed
    check(
      '分组：点箭头折叠 → 只剩 40px 标题条、卡片不渲染、折叠状态落盘',
      folded.collapsed === '1' && folded.frameH <= 44 && folded.frameH < region.rowH &&
        folded.members === 0 && folded.stored === true,
      JSON.stringify({ ...folded, before: region.items }),
    )
    await page.locator('[data-region-toggle="tools"]').click()
    await page.waitForTimeout(900)
    const unfolded = await page.evaluate(() => ({
      collapsed: document.querySelector('[data-wall-region="tools"]')?.getAttribute('data-region-collapsed'),
      members: ['tool:vitals', 'tool:scheduler'].filter((id) =>
        document.querySelector(`[data-wall-item="${id}"]`),
      ).length,
      region: [...document.querySelectorAll('main [data-wall-item]')]
        .map((el) => el.getAttribute('data-region'))
        .filter((r) => r === 'tools').length,
    }))
    check(
      '分组：再点一次展开 → 组员全部回来',
      unfolded.collapsed === '0' && unfolded.members === 2 && unfolded.region === 2,
      JSON.stringify(unfolded),
    )
    // 折叠→展开必须回到**同一份几何**：折叠不写文件、不改坐标，也不让组互相压住
    const geometry = () =>
      page.evaluate(() => {
        const grid = document.querySelector('[data-wall-blocks]')?.getBoundingClientRect()
        return [...document.querySelectorAll('[data-wall-region]')].map((el) => {
          const r = el.getBoundingClientRect()
          return [el.getAttribute('data-wall-region'), el.getAttribute('data-region-collapsed'), Math.round(r.top - (grid?.top ?? 0)), Math.round(r.height)]
        })
      })
    const geometryBefore = await geometry()
    await page.locator('[data-region-toggle="tools"]').click()
    await page.waitForTimeout(900)
    await page.locator('[data-region-toggle="tools"]').click()
    await page.waitForTimeout(1200)
    const geometryAfter = await geometry()
    const overlaps = geometryAfter.some(([, , top, h], i) =>
      geometryAfter.some(([, , t2, h2], j) => i < j && top < t2 + h2 - 2 && t2 < top + h - 2),
    )
    check(
      '分组：折叠再展开回到同一份几何（没有叠在一起，坐标也没被改写）',
      !overlaps && JSON.stringify(geometryAfter) === JSON.stringify(geometryBefore),
      `before=${JSON.stringify(geometryBefore)} after=${JSON.stringify(geometryAfter)}`,
    )

    // 还原：后面的断言（尺寸、隐藏、拖拽）不该被这个框影响
    await fetch(`${URL}api/dashboard/wall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: base }),
    })
    await page.waitForTimeout(4200)
  }

  // 弹层若还开着就关掉：区域那一段会让配置热重载，App 可能已经把弹层收起——
  // 那时再按 ESC 会退到启动器，后面的编辑态步骤就找不到墙了
  if ((await page.locator('[data-pref-panel]').count()) > 0) {
    await page.keyboard.press('Escape')
  }

  /** 编辑态是开关式的：按需进/出，别跟后面的步骤抢状态 */
  const setEdit = async (on) => {
    const now = (await page.getAttribute('[data-wall-pager]', 'data-edit-mode')) === '1'
    if (now !== on) {
      await page.locator('main [data-edit-trigger]').click()
      await page.waitForTimeout(400)
    }
  }

  // 每格尺寸（唯一入口 = 编辑态的 ⤢ 尺寸磁贴，P2）：targetId 改成「通栏」→ 网格即时换占位，刷新后还在。
  // （格子没有 1×1 档：12 列下 1/12 宽 ≈ 82px，卡头和正文一起挤爆；图标固定 1×1，没有尺寸菜单）
  // 前面的图标/拖拽步骤会把图标写进 wall.yaml 的 cells（order，UI 不能改）：墙不再「干净」后只显示白名单里的格子，
  // targetId（vitals.cpu 这类默认格）就不在墙上了。把它显式放进 layout 白名单，尺寸/显隐实验才有格子可选。
  {
    const cur = await (await fetch(`${URL}api/dashboard/wall`)).json()
    await fetch(`${URL}api/dashboard/wall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: { ...cur.config, layout: { [targetId]: { page: 0, x: 0, y: 0, w: 6, h: 2 } }, hidden: [], folders: [] } }),
    })
    await page.waitForTimeout(500)
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForSelector('main [data-wall-item]', { timeout: 15000 })
  }
  const sizeTarget = targetId
  const sizeSpan = () => page.getAttribute(`main [data-bento-card="${sizeTarget}"]`, 'data-bento-span')
  check('尺寸实验有格子可选', !!sizeTarget, String(sizeTarget))
  await setEdit(true)
  // 进编辑态会并进组件库抽屉（墙变窄 → 可能重新分页）：目标格不在当前页就先回第 1 页，
  // 否则后面的 hover / 点击会等一个根本不渲染的元素
  // 墙配置刚热重载过，格子数据是异步回来的：先等它出现，等不到才当成「在别的页」去翻页
  const sizeCard = page.locator(`main [data-bento-card="${sizeTarget}"]`)
  await sizeCard.waitFor({ timeout: 10000 }).catch(() => {})
  if ((await sizeCard.count()) === 0) {
    await page.locator('[data-page-dot="0"]').click()
    await page.waitForTimeout(600)
  }
  // ⤢ 磁贴在**悬停**那一格时才出现（opacity 0 / pointer-events: none 时点不到），先 hover 再点
  await page.locator(`main [data-bento-card="${sizeTarget}"]`).hover()
  await page.waitForTimeout(200)
  await page.locator(`main [data-size-menu="${sizeTarget}"]`).click()
  await page.waitForSelector(`main [data-size-popup="${sizeTarget}"]`, { timeout: 5000 })
  await page.locator(`main [data-size-popup="${sizeTarget}"] [data-size-preset="full"]`).click()
  await page.waitForTimeout(400)
  check(`改尺寸即时生效（${sizeTarget} → 通栏）`, (await sizeSpan()) === 'full', await sizeSpan())
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('main [data-wall-item]', { timeout: 15000 })
  check('尺寸偏好刷新后保留', (await sizeSpan()) === 'full', await sizeSpan())

  // 显隐（唯一入口 = 编辑态的 × 移除，P3）：藏掉一个格子 → 墙上少一张卡；
  // 侧栏是**工具**清单，跟格子显隐无关，一个都不能少
  await setEdit(true)
  const navBefore = await page.locator('aside .ui-nav__item').count()
  const cellsBefore = await cellCount()
  // × 同样只在悬停那一格时浮现（opacity 0 / pointer-events: none），先 hover 再点
  await page.locator(`main [data-bento-card="${targetId}"]`).hover()
  await page.waitForTimeout(200)
  await page.locator(`main [data-remove-handle="${targetId}"]`).click()
  await page.waitForTimeout(500)
  check(
    '隐藏格子：墙上少一张卡，侧栏工具一个不少',
    (await cellCount()) === cellsBefore - 1 &&
      (await page.locator(`main [data-bento-card="${targetId}"]`).count()) === 0 &&
      (await page.locator('aside .ui-nav__item').count()) === navBefore,
    `cells ${cellsBefore} → ${await cellCount()} / nav ${navBefore} → ${await page.locator('aside .ui-nav__item').count()}`,
  )
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('main [data-wall-item]', { timeout: 15000 })
  check(
    '隐藏偏好刷新后保留',
    (await page.locator(`main [data-bento-card="${targetId}"]`).count()) === 0,
  )

  // C5：拖完刷新还在 —— **编辑态**（独立的桌面编辑模式）拖手柄换位 → panelPrefs.layout 落盘
  // → 刷新后坐标不变。挑页内一个 x=0 的小格（图标或信息格）往右拖，避开 targetId。
  //
  // 注意：编辑态与「自定义」弹层是**两件事**（弹层会盖住墙、挡掉手柄的点击，所以拖拽归编辑态管）。
  // 这里要进编辑态，而不是开弹层。
  await page.locator('main [data-edit-trigger]').click()
  await page.waitForSelector('main [data-wall-pager][data-edit-mode="1"]', { timeout: 5000 })
  // P3 起整块可拖（没有单独的 ⠿ 手柄）——从格子**中心**按下去拖，跟真实用户一样
  const dragSpec = await page.evaluate((skip) => {
    const els = [...document.querySelectorAll('[data-wall-item]')].filter((el) => {
      const id = el.getAttribute('data-wall-item') ?? ''
      const [px, x] = (el.getAttribute('data-entry') ?? '').split(',')
      const w = Number((el.getAttribute('data-entry') ?? '').split(',')[3] ?? 0)
      // 通栏项（w = 12）横向拖不动，选它等于「拖了没反应」
      return id !== skip && px === '0' && w <= 6 && el.classList.contains('react-draggable')
    })
    const el = els[0]
    if (!el) return null
    const r = el.getBoundingClientRect()
    const ex = Number((el.getAttribute('data-entry') ?? '').split(',')[1] ?? 0)
    return {
      id: el.getAttribute('data-wall-item'),
      before: el.getAttribute('data-entry'),
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      // 在左半边就往右拖，在右半边就往左拖（往空位走，且不碰视口边缘的翻页热区）
      dx: ex === 0 ? 220 : -220,
    }
  }, targetId)
  if (dragSpec) {
    await page.mouse.move(dragSpec.x, dragSpec.y)
    await page.mouse.down()
    await page.mouse.move(dragSpec.x + (dragSpec.dx ?? 200), dragSpec.y + 30, { steps: 12 })
    await page.mouse.up()
    await page.waitForTimeout(500)
  }
  // 合并后成员当场让位给文件夹块 —— 读属性不能用会等待选择器的 getAttribute，用 evaluate
  const dragAfter = dragSpec
    ? await page.evaluate(
        (id) =>
          document.querySelector(`[data-wall-item="${id}"]`)?.getAttribute('data-entry') ?? null,
        dragSpec.id,
      )
    : null
  // 落点可能是空位（改坐标）也可能是另一个图标（合并成文件夹）——两者都是合法持久态
  const store1 = await page.evaluate(() => {
    const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
    return { layout: p.layout ?? {}, folders: p.folders ?? [] }
  })
  await page.keyboard.press('Escape') // 退出编辑态，别打断后面的恢复默认流程
  await page.waitForTimeout(150)
  await page.reload({ waitUntil: 'networkidle' })
  await enterEdit()
  const store2 = await page.evaluate(() => {
    const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
    return { layout: p.layout ?? {}, folders: p.folders ?? [] }
  })
  const merged =
    !!dragSpec && store1.folders.some((f) => f.memberIds?.includes(dragSpec.id))
  // 合并分支：成员被收进文件夹 = 拖拽已发生（它的渲染让位给了文件夹块）；普通分支看坐标变化
  let moved = false
  if (dragSpec && merged) {
    moved = true
  } else if (dragSpec && dragAfter && dragAfter !== dragSpec.before) {
    // 刷新后的墙可能还没画到这一项，直接读会拿到 null（实测：这里判成「没保住」，而一秒后再读
    // 位置明明是对的）。等它出现再读。
    await page
      .waitForSelector(`main [data-wall-item="${dragSpec.id}"]`, { timeout: 10000 })
      .catch(() => null)
    const reloadedEntry = await page.evaluate(
      (id) =>
        document.querySelector(`[data-wall-item="${id}"]`)?.getAttribute('data-entry') ?? null,
      dragSpec.id,
    )
    moved = reloadedEntry === dragAfter
  }
  // 比较要与**键顺序无关**：`store1` 来自 localStorage，`store2` 来自后端文件，同一个对象两边
  // 的键顺序可能不同（实测两者内容完全一致、`JSON.stringify` 却不等）。
  const canon = (v) =>
    JSON.stringify(
      Object.entries(v ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, e]) => [k, e]),
    )
  check(
    'C5 拖完刷新还在（编辑态拖手柄 → layout/folders 落盘 → 刷新后状态一致）',
    !!dragSpec &&
      moved &&
      // 只比对**被拖的这一项**：整份 layout 会在拖完之后继续被自适应高度改写（另一件正确的事），
      // 拿快照去比会把它误判成「没保住」。
      canon({ [dragSpec.id]: store1.layout[dragSpec.id] }) ===
        canon({ [dragSpec.id]: store2.layout[dragSpec.id] }) &&
      JSON.stringify(store1.folders) === JSON.stringify(store2.folders),
    JSON.stringify({ dragSpec: dragSpec?.id, before: dragSpec?.before, dragAfter, merged,
      s1: store1.layout[dragSpec.id], s2: store2.layout[dragSpec.id] }),
  )

  // 11b) 配色（skin）：与明暗**正交**的一套调色板。切换必须真的换色（不是只翻一个属性），
  //      写进 wall.yaml 的 appearance.skin，刷新后还在；未知值后端只警告、不炸墙。
  await enterEdit()
  await openCustomize()
  const skinOf = () => page.evaluate(() => document.documentElement.dataset.skin || 'ihub')
  // 调色板真的换了：读两个计算后的令牌（强调色 + 内容区底色），而不是量某块背景 ——
  // 内容区的底色画在更外层，单量 .bento-main 会读到透明。
  const palette = () =>
    page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement)
      return {
        accent: cs.getPropertyValue('--ink-accent').trim(),
        stage: cs.getPropertyValue('--ink-1').trim(),
      }
    })
  const skinCount = await page.locator('[data-pref-skin]').count()
  const skinBefore = { skin: await skinOf(), ...(await palette()) }
  await page.locator('[data-pref-skin="cyber"]').click()
  await page.waitForTimeout(300)
  const skinAfter = { skin: await skinOf(), ...(await palette()) }
  check(
    '自定义弹层：4 套配色，切「赛博朋克」= html[data-skin] 换掉 + 整套调色板真的跟着换',
    skinCount === 4 &&
      skinAfter.skin === 'cyber' &&
      skinAfter.accent !== skinBefore.accent &&
      skinAfter.stage !== skinBefore.stage,
    `${JSON.stringify(skinBefore)} → ${JSON.stringify(skinAfter)}`,
  )
  await page.reload({ waitUntil: 'networkidle' })
  await enterEdit()
  check(
    '配色刷新后保留（文件里的 skin 读回）+ 写进了 wall.yaml（skin: cyber）',
    (await skinOf()) === 'cyber' && /skin: cyber/.test(wallYaml()),
    `${await skinOf()} / ${/skin: cyber/.test(wallYaml())}`,
  )
  // 刷新会退出编辑态（弹层挂在编辑态抽屉里）：后面还要用弹层，重新进去
  await setEdit(true)

  // 恢复默认 = 基线：深色 + 苔绿配色 + 登记尺寸清掉 + 格子全回来 + 存储里没残留（layout/folders 一并清）。
  // 「恢复默认」按钮在抽屉改版后已经不在弹层里了，所以基线就是出厂 config：直接落回后端，
  // 让 3s 轮询自己 adoption（跟手点一次等价）。先退出编辑态，否则编辑态会挡住外部改动。
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await fetch(`${URL}api/dashboard/wall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      config: {
        theme: 'dark', skin: 'ihub', packing: 'compact',
        sizes: {}, hidden: [], layout: {}, folders: [],
      },
    }),
  })
  await page.waitForTimeout(3600)
  const storedPrefs = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? 'null')
    } catch {
      return null
    }
  })
  check(
    `恢复默认：深色 + 苔绿配色 + ${targetId} 回登记尺寸 + 被藏的格子回来`,
    (await themeOf()) === 'dark' &&
      (await skinOf()) === 'ihub' &&
      (await cellSpan()) === targetDefault &&
      (await page.locator(`main [data-bento-card="${targetId}"]`).count()) === 1,
    JSON.stringify(storedPrefs),
  )
  check(
    '恢复默认后存储里没有残留偏好',
    storedPrefs?.theme === 'dark' &&
      (storedPrefs?.skin ?? 'ihub') === 'ihub' &&
      Object.keys(storedPrefs?.sizes ?? {}).length === 0 &&
      (storedPrefs?.hidden ?? []).length === 0,
    JSON.stringify(storedPrefs),
  )
  // 12) 设置面板：网页端也能进入 /settings 读写 settings.json（Obsidian 式统一设置中心）
  //     这一段**只读**：冒烟连的是真实配置，一个字都不写。
  await page.goto(`${URL}settings?section=capsules`, { waitUntil: 'networkidle' })
  const cfgText = await waitMain(/胶囊库|已索引胶囊/)
  check(
    '设置面板：深链 /settings?section=capsules 直接进入胶囊设置分区',
    (await page.locator('main [data-section="capsules"]').count()) === 1,
  )
  // 胶囊库按三态给引导：未配置 → 使用推荐位置；配错 → 创建/重新选择；正常 → 已启用。
  // 冒烟跑在真实配置上，三种都可能出现，所以断言「至少一种引导在场」而不是写死某一种。
  const guide = await page.evaluate(() => {
    const el = document.querySelector('main [data-section="capsules"]')
    const t = el?.innerText ?? ''
    return {
      disabled: /已关闭|打开（默认位置）/.test(t),
      broken: /创建这个目录|重新选择/.test(t),
      ok: /已启用/.test(t),
      manual: /手动填写/.test(t),
    }
  })
  check(
    '设置面板：胶囊库按状态给出引导（已关闭 / 配错 / 正常 至少一种）',
    guide.disabled || guide.broken || guide.ok,
    JSON.stringify(guide),
  )
  // 手动填写是逃生舱：点开后才有输入框，且未改动时「保存」是灰的（draft 逻辑在起作用）
  if (guide.manual) {
    await page
      .locator('main [data-section="capsules"] button', { hasText: '手动填写' })
      .first()
      .click()
      .catch(() => {})
  }
  const saveBtn = page
    .locator('main [data-section="capsules"] button', { hasText: '保存' })
    .first()
  check(
    '设置面板：手动填写可编辑，未改动时「保存」是灰的',
    (await page.locator('main [data-section="capsules"] input[aria-label="胶囊目录路径"]').count()) === 1 &&
      (await saveBtn.count()) > 0 &&
      (await saveBtn.isDisabled()),
  )
  const openButtons = await page
    .locator('main [data-section="capsules"] button', { hasText: '在浏览器打开' })
    .count()
  check(
    '设置面板：胶囊列表正常渲染（有胶囊时有打开按钮，无胶囊时有提示）',
    openButtons > 0 ? true : /还没有胶囊|暂未扫描/.test(cfgText),
    cfgText.replace(/\s+/g, ' ').slice(0, 200),
  )

  // 12b) 导入入口 + 声明式元数据：导入是可选的正门（拖文件进目录照样有效），编辑只写胶囊库不动页面
  const section = page.locator('main [data-section="capsules"]')
  check(
    '设置面板：胶囊库有导入入口（文件选择器只收 .html/.htm）',
    (await section.locator('input[type="file"][accept*=".html"]').count()) === 1,
  )
  if (openButtons > 0) {
    const declared = `冒烟声明名-${Date.now()}`
    await section.locator('button', { hasText: '信息' }).first().click()
    const editor = section.locator('[data-capsule-editor]').first()
    await editor.waitFor({ state: 'visible', timeout: 5000 })
    await editor.locator('input[type="text"]').first().fill(declared)
    await editor.locator('button', { hasText: '保存' }).first().click()
    let afterText = ''
    for (let i = 0; i < 40; i++) {
      afterText = await section.innerText()
      if (afterText.includes(declared)) break
      await page.waitForTimeout(200)
    }
    check(
      '设置面板：编辑胶囊信息 → 覆盖显示名并标为「已自定义」（只进胶囊库，不改页面）',
      afterText.includes(declared) && afterText.includes('已自定义'),
      afterText.replace(/\s+/g, ' ').slice(0, 200),
    )
    // 还原：恢复成页面自己声明的值，列表里不该再出现这个名字
    await section.locator('button', { hasText: '信息' }).first().click()
    const editor2 = section.locator('[data-capsule-editor]').first()
    await editor2.waitFor({ state: 'visible', timeout: 5000 })
    const resetBtn = editor2.locator('button', { hasText: '恢复成页面值' })
    if ((await resetBtn.count()) > 0) {
      await resetBtn.first().click()
    } else {
      // 编辑面板没展开成「有覆盖」形态时直接走接口，避免脏数据留在真实胶囊库里
      await page.evaluate(
        (name) =>
          fetch('/api/capsules/meta', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ relpath: name, reset: true }),
          }),
        (vaultCapsules && vaultCapsules[0] && vaultCapsules[0].relpath) || '',
      )
    }
    let revertedText = ''
    for (let i = 0; i < 40; i++) {
      revertedText = await section.innerText()
      if (!revertedText.includes(declared)) break
      await page.waitForTimeout(200)
    }
    check(
      '设置面板：恢复成页面值 → 声明名消失（胶囊清单永远跟着文件走）',
      !revertedText.includes(declared),
      revertedText.replace(/\s+/g, ' ').slice(0, 200),
    )
  }

  // 13) 启动器：capsules_dir 扫出来的 HTML 胶囊自动进搜索列表，搜得到、可跳转到 web 页面
  //     这一态没有 <main>（整页就是启动器），断言读 [data-launcher]；整段**只读**：
  //     不按回车执行，免得冒烟把页面真开出去。先在页面里取 /api/capsules 的清单，再对账。
  const vaultCapsules = await page.evaluate(async () => {
    try {
      const res = await fetch('/api/capsules', { cache: 'no-store' })
      const data = await res.json()
      return Array.isArray(data.capsules)
        ? data.capsules.map((a) => ({
            relpath: a.relpath,
            url_path: a.url_path,
            title: a.title ?? '',
            icon: a.icon ?? '',
            description: a.description ?? '',
          }))
        : null
    } catch {
      return null
    }
  })
  // 上一段停在设置界面：ESC 先「设置 → 工作台」，再按一次才是「工作台 → 启动器」
  // （ESC 的优先级链见 docs/gui-development.md §1.2 / App.tsx 的 handleKeyDown）
  await page.waitForSelector('[data-settings-view]', { timeout: 10000 })
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-settings-view]', { state: 'detached', timeout: 10000 })
  // 浏览器态（!isTauri）下 ESC 在工作台里不打开启动器，需用 ⌘K 唤起搜索浮层
  await page.evaluate(() =>
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
    ),
  )
  await page.waitForSelector('[data-launcher]', { timeout: 10000 })
  let launcherText = ''
  // 等底栏计数**与接口一致**再断言（首帧 footer 是 0，抢跑会读到旧值）
  const wantFooter = Array.isArray(vaultCapsules) ? `胶囊 ${vaultCapsules.length}` : null
  for (let i = 0; i < 40; i++) {
    launcherText = await page.locator('[data-launcher]').innerText()
    if (wantFooter ? launcherText.includes(wantFooter) : /胶囊 \d+/.test(launcherText)) break
    await page.waitForTimeout(250) // 等启动器把 /api/capsules 拉回来
  }
  const vaultRows = await page.locator('[data-item-type="vault_capsule"]').count()
  check(
    '启动器：HTML 胶囊混进搜索列表（条数与 /api/capsules 一致）',
    Array.isArray(vaultCapsules) && vaultRows === vaultCapsules.length,
    `界面 ${vaultRows} 条 / 接口 ${Array.isArray(vaultCapsules) ? vaultCapsules.length : '取不到'}`,
  )
  check(
    '启动器：底栏如实报「胶囊 N」（放进去就出现的那条计数）',
    Array.isArray(vaultCapsules) && launcherText.includes(`胶囊 ${vaultCapsules.length}`),
    launcherText.replace(/\s+/g, ' ').slice(-140),
  )

  // 阶段 B（§9-2）：dashboard 从可见清单退役后，搜「桌面」要有直达项
  await page.locator('[data-launcher] input').fill('桌面')
  await page.waitForTimeout(300)
  const desktopRows = await page.locator('[data-item-type="quick_action"]').allInnerTexts()
  check(
    '启动器：搜「桌面」出直达项（打开桌面 —— dashboard 退役后的搜索入口）',
    desktopRows.some((t) => t.includes('打开桌面')),
    desktopRows.join(' | ').replace(/\n/g, ' ').slice(0, 200),
  )

  // JSON 卡片已从市场插件吸收为内置工具：启动器要能直达，接口要读配置根（不是插件目录）
  await page.locator('[data-launcher] input').fill('JSON')
  await page.waitForTimeout(300)
  const jsonToolRows = await page.locator('[data-item-type="builtin_tool"]').allInnerTexts()
  check(
    '启动器：搜「JSON」命中内置 httpjson 工具',
    jsonToolRows.some((t) => /json/i.test(t)),
    jsonToolRows.join(' | ').replace(/\n/g, ' ').slice(0, 200),
  )
  await page.locator('[data-launcher] input').fill('')
  await page.waitForTimeout(200)

  const hjConfig = await fetch(`${URL}api/httpjson/config`).then((r) => r.json()).catch(() => null)
  check(
    '接口：/api/httpjson/config 可用且 path 落在配置根',
    hjConfig?.ok === true && typeof hjConfig?.path === 'string' && hjConfig.path.endsWith('httpjson.json'),
    JSON.stringify(hjConfig).slice(0, 140),
  )
  await page.locator('[data-launcher] input').fill('')
  await page.waitForTimeout(200)

  // 多词搜索（AND、词序无关）：空格在普通搜索里是普通字符，不会被当成命令激活
  const multiWord = Array.isArray(vaultCapsules)
    ? vaultCapsules.find((c) => (c.title || '').split(/\s+/).filter((w) => w.length > 2).length >= 2)
    : undefined
  if (multiWord) {
    const words = (multiWord.title || '').split(/\s+/).filter((w) => w.length > 2).slice(0, 2)
    await page.locator('[data-launcher] input').fill(words[1])
    await page.waitForTimeout(250)
    await page.keyboard.type(` ${words[0]}`) // 空格经由键盘输入，必须是普通字符
    await page.waitForTimeout(400)
    const typed = await page.locator('[data-launcher] input').inputValue()
    const hits = await page.locator('[data-item-type="vault_capsule"]').allInnerTexts()
    check(
      '启动器：多词搜索（AND、词序无关），空格在普通搜索里是普通字符',
      typed === `${words[1]} ${words[0]}` && hits.some((h) => h.includes(multiWord.relpath)),
      JSON.stringify({ typed, want: `${words[1]} ${words[0]}`, hits: hits.length }),
    )
    await page.locator('[data-launcher] input').fill('')
    await page.waitForTimeout(200)
  }

  if (Array.isArray(vaultCapsules) && vaultCapsules.length > 0) {
    const first = vaultCapsules[0]
    const keyword = first.url_path.split('/').filter(Boolean).pop() // 短地址最后一段（如 pinyin；目录型是 chat/ 要滤掉空段）
    await page.locator('[data-launcher] input').fill(keyword)
    await page.waitForTimeout(300)
    const hitTexts = await page.locator('[data-item-type="vault_capsule"]').allInnerTexts()
    const hit = hitTexts.find((t) => t.includes(first.relpath)) ?? ''
    check(
      '启动器：搜名字命中 HTML 胶囊（胶囊 徽标 + 副标题是库内路径）',
      hitTexts.length > 0 && /胶囊/.test(hit) && hit.includes(first.relpath),
      hitTexts.join(' | ').replace(/\n/g, ' ').slice(0, 200),
    )
    // 书签式三件套：接口每条都带 title / icon / description（文件里没写就是空串）
    const metaOk = vaultCapsules.every(
      (a) => typeof a.title === 'string' && typeof a.icon === 'string' && typeof a.description === 'string',
    )
    check(
      '接口：HTML 胶囊有书签式三件套（title/icon/description，缺了也如实给空串）',
      metaOk,
      JSON.stringify(vaultCapsules[0]).slice(0, 180),
    )
    if (first.title) {
      check(
        '启动器：书签名当显示名（<title> 出现在命中行里，不再只显示文件名）',
        hit.includes(first.title),
        hit.replace(/\n/g, ' ').slice(0, 160),
      )
    }
    if (first.icon) {
      const imgCount = await page.locator('[data-item-type="vault_capsule"] img').count()
      check(
        '启动器：书签图标画成 <img>（data:/https 的 src；画不出才退 💊）',
        imgCount > 0,
        `${imgCount} 张图标`,
      )
    }
  } else {
    check(
      '启动器：搜名字命中 HTML 胶囊',
      Array.isArray(vaultCapsules),
      'capsules_dir 为空 / 未配置，本条只验清单取数成功',
    )
  }

  // 13) 插件自带面板：装了带 panel 的插件就必须**真的渲染**出来（不是 iframe 空壳）
  //     没装这类插件时只验「不该出现的占位」不出现——CI 里没有第三方插件，跳过要如实说出来。
  const panelTools = (await fetch(`${URL}api/tools`).then((r) => r.json()).catch(() => null))
    ?.tools?.filter((t) => t.panel) ?? []
  if (!panelTools.length) {
    check('插件面板：未安装带面板的插件（跳过渲染断言）', true, 'no tool declares presentation.panel')
  } else {
    const target = panelTools[0]
    await page.goto(`${URL}?tool=${target.id}`, { waitUntil: 'networkidle' })
    const frame = page.locator('iframe.tool-panel-frame')
    await frame.waitFor({ state: 'visible', timeout: 15000 })
    const src = await frame.getAttribute('src')
    check(
      `插件面板：${target.id} 的 iframe 指向插件自己的 URL`,
      src === target.panel,
      `src=${src} expected=${target.panel}`,
    )
    // 面板内容是插件自己的 HTML：等它把控件或文本画出来，别只验 iframe 存在
    const inner = page.frameLocator('iframe.tool-panel-frame')
    const probe = await inner.locator('body').evaluate((body) => ({
      text: (body.innerText ?? '').trim(),
      controls: body.querySelectorAll('input, textarea, button, select').length,
    }))
    check(
      '插件面板：面板内部真的画出了内容（文本或控件）',
      probe.controls > 0 || probe.text.length > 0,
      `controls=${probe.controls} text=${probe.text.slice(0, 80).replace(/\n/g, ' ')}`,
    )
    check(
      '插件面板：不再显示「这个工具还没有面板」占位',
      !/还没有面板|no panel yet/i.test(await mainText()),
      (await mainText()).slice(0, 120).replace(/\n/g, ' '),
    )
  }

  // 14) 启动器命令：目录接口 + 空格进入参数模式 + 子命令候选 + 只读命令真跑一遍
  //     命令模式是**文本**驱动的（空格只是字符，见 web/src/commandPalette.ts），所以这里只输入
  //     文本，不模拟任何特殊按键；执行只挑无副作用的 `schedule list`。
  await page.goto(URL, { waitUntil: 'networkidle' })
  // 浏览器态（!isTauri）下 ESC 在工作台里不打开启动器，需用 ⌘K 唤起搜索浮层
  await page.evaluate(() =>
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
    ),
  )
  await page.waitForSelector('[data-launcher]', { timeout: 10000 })

  const commandCatalog = await page.evaluate(async () => {
    try {
      const res = await fetch('/api/commands', { cache: 'no-store' })
      const data = await res.json()
      return Array.isArray(data.commands) ? data.commands : null
    } catch {
      return null
    }
  })
  check(
    '接口：/api/commands 列出声明式命令（faces.cli）',
    Array.isArray(commandCatalog) && commandCatalog.length > 0,
    Array.isArray(commandCatalog)
      ? commandCatalog.map((c) => c.command).join(', ')
      : '取不到',
  )

  const toolsWithCommand = await page.evaluate(async () => {
    try {
      const res = await fetch('/api/tools', { cache: 'no-store' })
      const data = await res.json()
      return Array.isArray(data.tools)
        ? data.tools.filter((t) => typeof t.command === 'string' && t.command)
        : null
    } catch {
      return null
    }
  })
  const catalogNames = new Set((commandCatalog ?? []).map((c) => c.command))
  check(
    '接口：/api/tools 上的 command 与命令目录一致（工具行才能提示「␣ 参数」）',
    Array.isArray(toolsWithCommand) &&
      toolsWithCommand.length > 0 &&
      toolsWithCommand.every((t) => catalogNames.has(t.command)),
    Array.isArray(toolsWithCommand)
      ? toolsWithCommand.map((t) => `${t.id}:${t.command}`).join(', ')
      : '取不到',
  )

  const schedule = (commandCatalog ?? []).find((c) => c.command === 'schedule')
  if (!schedule) {
    check('启动器命令：core 命令 schedule 在目录里', false, '缺少 schedule')
  } else {
    const input = page.locator('[data-launcher] input')
    await input.fill('schedule')
    await page.waitForTimeout(300)
    const commandRows = await page.locator('[data-item-type="command"]').allInnerTexts()
    check(
      '启动器：输入命令名出现「命令」行（副标题是即将执行的 ihub 命令行）',
      commandRows.some((row) => row.includes('ihub schedule')),
      commandRows.join(' | ').replace(/\n/g, ' ').slice(0, 180),
    )

    await input.fill('schedule ')
    await page.waitForTimeout(300)
    const subRows = await page.locator('[data-item-type="command_sub"]').count()
    const noise = await page
      .locator('[data-item-type="builtin_tool"], [data-item-type="vault_capsule"]')
      .count()
    check(
      '启动器：空格后进入参数模式，列出全部子命令且不混入普通搜索结果',
      subRows === schedule.subcommands.length && noise === 0,
      `子命令 ${subRows}/${schedule.subcommands.length} · 其它结果 ${noise}`,
    )

    // 重新从空搜索框开始（命令模式下换命令：先退出）
    const fresh = async () => {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(200)
    }

    await fresh()
    await input.fill('Schedule ')
    await page.waitForTimeout(300)
    const caseRows = await page.locator('[data-item-type="command"]').allInnerTexts()
    check(
      '启动器：命令名大小写不敏感（输入框被自动大写时仍进命令模式，且预览用规范名）',
      caseRows.some((row) => row.includes('ihub schedule')),
      caseRows.join(' | ').replace(/\n/g, ' ').slice(0, 160),
    )

    // 空格补全（shell 惯例）+ 命令段渲染成 chip + 回车不吞掉已输入的文本
    const chips = async () =>
      (await page.locator('[data-command-chip]').allInnerTexts()).map((t) => t.trim())

    // 普通搜索里空格与回车一致：选中命令行时激活它（搜索是单 token，空格没有别的语义）
    await fresh()
    await input.fill('sched')
    await page.waitForTimeout(300)
    await page.keyboard.press('Space')
    await page.waitForTimeout(300)
    check(
      '启动器：普通搜索里选中命令行时，空格与回车一样激活命令（sched → schedule）',
      JSON.stringify(await chips()) === JSON.stringify(['schedule']) && (await input.inputValue()) === '',
      JSON.stringify({ chips: await chips(), input: await input.inputValue() }),
    )

    await fresh()
    await input.fill('schedule d')
    await page.waitForTimeout(300)
    await page.keyboard.press('Space')
    await page.waitForTimeout(300)
    const afterComplete = await chips()
    check(
      '启动器：唯一前缀 + 空格补全成完整子命令，且已确定的命令段渲染为 chip',
      JSON.stringify(afterComplete) === JSON.stringify(['schedule', 'daemon']) &&
        (await input.inputValue()) === '',
      JSON.stringify({ chips: afterComplete, input: await input.inputValue() }),
    )

    // 参数框为空时 Backspace 整体删除最后一个命令段（不是逐字符删）
    await fresh()
    await input.fill('schedule list')
    await page.waitForTimeout(300)
    const chipsBefore = await chips()
    await page.keyboard.press('Backspace')
    await page.waitForTimeout(300)
    const chipsAfter = await chips()
    check(
      '启动器：参数框为空时 Backspace 整体删掉最后一个命令段',
      JSON.stringify(chipsBefore) === JSON.stringify(['schedule', 'list']) &&
        JSON.stringify(chipsAfter) === JSON.stringify(['schedule']),
      JSON.stringify({ before: chipsBefore, after: chipsAfter }),
    )

    await fresh()
    await input.fill('schedule d')
    await page.waitForTimeout(250)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(250)
    const kept = await input.inputValue()
    check(
      '启动器：命令还不可执行时，回车不清掉已输入的子命令',
      kept === 'd' && JSON.stringify(await chips()) === JSON.stringify(['schedule']),
      JSON.stringify({ input: kept, chips: await chips() }),
    )

    await input.fill('schedule list ')
    await page.waitForTimeout(300)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-command-result]', { timeout: 15000 })
    const resultText = await page.locator('[data-command-result]').innerText()
    check(
      '启动器：回车执行只读命令 schedule list，结果面板如实给出退出码与输出',
      resultText.includes('ihub schedule list') &&
        (resultText.includes('成功') || /退出码 0/.test(resultText)),
      resultText.replace(/\s+/g, ' ').slice(0, 200),
    )

    // 结果面板的退出：Esc 就能关（不只有鼠标点 ×），且窗口不会被一起收掉
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    check(
      '启动器：Esc 关闭输出面板（不必用鼠标点 ×），启动器仍在',
      (await page.locator('[data-command-result]').count()) === 0 &&
        (await page.locator('[data-launcher]').count()) === 1,
      `result=${await page.locator('[data-command-result]').count()}`,
    )

    // WKWebView 会误报 `isComposing=true`（没有组合的开始/结束事件，普通英文输入也会）：
    // 这种情况回车必须照常执行 —— 这是 App 里「任何输入法都按不了回车」的根因回归测试
    const misreported = await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      })
      document.querySelector('[data-launcher] input').dispatchEvent(ev)
      return ev.isComposing
    })
    await page.waitForSelector('[data-command-result]', { timeout: 15000 })
    check(
      '启动器：isComposing 误报（没有组合事件）时回车仍执行（WKWebView 的坑）',
      (await page.locator('[data-command-result]').count()) === 1,
      `ev.isComposing=${misreported}`,
    )
    await page.keyboard.press('Escape')
    await page.waitForTimeout(250)

    // 输入法组合态：回车只上屏，不能触发执行；组合结束后回车必须正常执行
    // （判定只信 composition 事件 + ref，不信 nativeEvent.isComposing）
    await page.evaluate(() => {
      const el = document.querySelector('[data-launcher] input')
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }),
      )
    })
    await page.waitForTimeout(600)
    const duringComposition = await page.locator('[data-command-result]').count()
    check(
      '启动器：输入法组合中的回车不触发执行（只上屏）',
      duringComposition === 0,
      `result=${duringComposition}`,
    )
    await page.evaluate(() => {
      const el = document.querySelector('[data-launcher] input')
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-command-result]', { timeout: 15000 })
    check(
      '启动器：输入法组合结束后回车正常执行（不会一直吞掉回车）',
      (await page.locator('[data-command-result]').count()) === 1,
      'result 面板已出现',
    )

    // 开始修改命令行 → 旧输出自动收起
    await page.keyboard.type('x')
    await page.waitForTimeout(300)
    check(
      '启动器：开始修改命令行时旧输出自动收起',
      (await page.locator('[data-command-result]').count()) === 0,
      `input=${JSON.stringify(await input.inputValue())}`,
    )

    // 用完即走：重新唤出（⌘K）回到空白搜索框，不恢复上次的命令行/输出
    // （浏览器态 ⌘K 是切换开关：已开着时按一次收起，再按一次重新打开）
    await page.evaluate(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
      )
    })
    await page.waitForTimeout(200)
    if ((await page.locator('[data-launcher]').count()) === 0) {
      await page.evaluate(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
        )
      })
      await page.waitForTimeout(400)
    }
    check(
      '启动器：重新唤出（⌘K）回到空白搜索框（用完即走）',
      (await input.inputValue()) === '' && (await page.locator('[data-command-chip]').count()) === 0,
      JSON.stringify({ input: await input.inputValue(), result: await page.locator('[data-command-result]').count() }),
    )

    await page.keyboard.press('Escape') // 清理
    await page.waitForTimeout(200)
  }

  check('无 JS 运行时报错', errors.length === 0, errors.slice(0, 2).join(' / '))
} catch (e) {
  check('冒烟测试跑完', false, String(e).slice(0, 240))
} finally {
  // 还原顺序有讲究：**先在页面里** POST 快照配置并 reload（让 App 的内存先等于快照），再关页面，
  // 最后写回文件原文（保留注释）。只在 node 侧 POST、或者先关页面都不行：App 的防抖保存和
  // `pagehide` 的 keepalive 保存都会把「重置态」再发一遍，落在还原之后（实测 layout 每次变空）。
  if (wallSnapshotConfig) {
    await page
      .evaluate(async (config) => {
        await fetch('/api/dashboard/wall', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ config }),
        })
      }, wallSnapshotConfig)
      .catch(() => null)
    await page.reload({ waitUntil: 'networkidle' }).catch(() => null)
  }
  await browser.close()
  try {
    if (wallYamlPath && wallYamlSaved) writeFileSync(wallYamlPath, wallYamlSaved)
    if (wallLayoutPath) {
      if (wallLayoutSaved === null) rmSync(wallLayoutPath, { force: true })
      else writeFileSync(wallLayoutPath, wallLayoutSaved)
    }
  } catch {
    /* 配置根不可写（后端在别的机器上）：不因为还原失败再抛一次 */
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
process.exit(failed.length ? 1 : 0)

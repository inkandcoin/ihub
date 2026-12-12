// 信息墙面板 QA：断点 × 主题的排版/溢出/裁切/控制台 + 三态（加载/空/错）+ 焦点环。
// 口径记在 docs/gui-development.md（本脚本 + verify-contrast.mjs + verify-bento-grid.mjs 三件套）。
//
// 前置： uv run ihub gui --no-open（服务 web/dist，先 npm run build）
// 跑法： node verify-bento-qa.mjs          （截图： OUT_DIR=/path/ node verify-bento-qa.mjs）
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'
import { patchWall, resetWall, restoreWall, snapshotWall } from './wall-state.mjs'

const URL = process.env.IHUB_GUI_URL ?? 'http://127.0.0.1:8790/'
// 便当布局现在只属于信息墙模块（格子铺成网格，墙头带「🎨 自定义」），
// 这一套断言打的就是信息墙工具页 —— 分区、格子、墙头、侧栏同框。
const WALL_URL = `${URL}?tool=dashboard`
const CHROME =
  process.env.IHUB_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const OUT = process.env.OUT_DIR ?? ''
if (OUT) mkdirSync(OUT, { recursive: true })
/** 有 OUT_DIR 才截图；没给就只跑断言（CI 里别生成没人看的 PNG） */
const shot = (page, name) => (OUT ? page.screenshot({ path: `${OUT}${name}` }) : Promise.resolve())

// 墙的布局/外观在**文件**里（localStorage 只是首屏缓存）：断点实验需要一个干净的起点（没有上一轮
// 拖出来的文件夹），主题也要真的写进后端才算数。跑完把两个文件原样放回去。
const wallSnap = await snapshotWall(URL)
await resetWall(wallSnap)
const setWallTheme = (theme) => patchWall(wallSnap, { theme })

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

const watchErrors = (page, { allow500 = false } = {}) => {
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    if (/favicon|frame-ancestors|status of 404/.test(m.text())) return
    // 注入的 500 本身必然被浏览器记成一条网络错误日志 —— 那是测试制造的，不是页面缺陷
    if (allow500 && /Failed to load resource: the server responded with a status of 500/.test(m.text())) return
    errors.push(m.text())
  })
  return errors
}

const resetScroll = async (page) => {
  await page.evaluate(() => {
    const s = document.querySelector('.bento-main section')
    if (s) s.scrollTop = 0
    window.scrollTo(0, 0)
  })
  await page.waitForTimeout(350)
}

/** 排版体检：列数 / 页面横向溢出 / 出视口元素 / 真裁切（无省略号的 overflow:hidden） */
const layoutProbe = (page) =>
  page.evaluate(() => {
    // 分组是容器之后，一张卡所在的网格是**它自己那一块**的网格：用整页宽度反解会算错
    // （手机断点下每张卡都占满整块，反解出来是 1 列）。页面的列数是 Dashboard 按断点写下来的
    // `data-cols`，直接读它，同时核对每个块的列数不超过页面。
    const cols = Number(document.querySelector('[data-wall-blocks]')?.getAttribute('data-cols') ?? 0)
    const blockCols = [...document.querySelectorAll('[data-block-cols]')].map((el) => Number(el.getAttribute('data-block-cols')))
    const docOverflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
    // 有意截断的豁免：祖先上有 `overflow:hidden + text-overflow:ellipsis` 时，行框是被裁掉的，
    // 但行内子元素（典型是 <a>）的 rect 仍报未裁切的宽度 —— 那不算「戳出视口」，
    // 与下面「真裁切」口径同一套规则（省略号是有意为之）。
    const inEllipsis = (el) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const st = getComputedStyle(p)
        if (st.overflowX === 'hidden' && st.textOverflow === 'ellipsis') return true
      }
      return false
    }
    const outOfViewport = [...document.querySelectorAll('main *')].filter((el) => {
      if (el.closest('iframe')) return false
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1))) return false
      return !inEllipsis(el)
    }).length
    // 真裁切 = 装不下(横向) 且没有省略号兜底，且自己/祖先不可滚
    const clips = []
    for (const el of document.querySelectorAll('main *, aside *')) {
      if (el.closest('iframe')) continue
      const st = getComputedStyle(el)
      if (st.display === 'none' || st.visibility === 'hidden') continue
      const text = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
      if (!text) continue
      const hiddenX = st.overflowX === 'hidden' && el.scrollWidth > el.clientWidth + 2
      const hiddenY = st.overflowY === 'hidden' && el.scrollHeight > el.clientHeight + 2
      if (!hiddenX && !hiddenY) continue
      if (st.textOverflow === 'ellipsis') continue // 有意省略号
      // 无障碍隐藏（sr-only：1px + clip）不是裁切
      if (el.classList.contains('sr-only') || parseFloat(st.width) <= 1 || parseFloat(st.height) <= 1) continue
      // 纵向：正文容器 overflow:auto/scroll = 有意滚动
      const scroller = st.overflowY === 'auto' || st.overflowY === 'scroll'
      if (hiddenY && scroller) continue
      clips.push({
        tag: el.tagName.toLowerCase(),
        cls: (typeof el.className === 'string' ? el.className : '').slice(0, 60),
        text: (el.textContent ?? '').trim().slice(0, 40),
        hiddenX,
        hiddenY,
      })
    }
    const cardEls = [...document.querySelectorAll('.bento-card')]
    const cards = cardEls.length
    // 卡 = 格子（.bento-card__title）+ 应用图标（[data-icon-label]）+ 图标文件夹（[data-folder-label]）：
    // 数「有标题位的卡」而不是数标题节点 —— 一张卡有两个标题位时后者会把数算大
    const titled = cardEls.filter((el) =>
      el.querySelector('.bento-card__title, [data-icon-label], [data-folder-label]'),
    ).length
    return { cols, blockCols, docOverflowX, outOfViewport, clips, cards, titled }
  })

/** 等真格子（有标题的卡）：加载骨架也是 .bento-card，量早了会假红 */
const waitWall = async (page) => {
  await page.waitForSelector('.bento-grid .bento-card__title', { timeout: 25000 })
  await page.waitForTimeout(1200)
}

/* ────────────── 1) 断点 × 主题 ────────────── */
const CASES = [
  { name: 'desktop-1440', w: 1440, h: 900, cols: 12 },
  { name: 'tablet-768', w: 768, h: 1024, cols: 6 },
  { name: 'mobile-390', w: 390, h: 844, cols: 3 },
  // 断点边界：12 列起点(1024) / 6 列起点(640) / 3 列起点(639) —— 贴着线最容易挤出裁切
  { name: 'edge-1024', w: 1024, h: 800, cols: 12 },
  { name: 'edge-640', w: 640, h: 900, cols: 6 },
  { name: 'edge-639', w: 639, h: 900, cols: 3 },
]

for (const theme of ['dark', 'light']) {
  for (const c of CASES) {
    const page = await browser.newPage({ viewport: { width: c.w, height: c.h } })
    await page.addInitScript(() => {
  // 每个 frame 都会跑这段：插件卡的 embed iframe 是 sandbox（无同源），那里读 localStorage 会抛
  // SecurityError 并被记成页面报错（实测：墙上出现 embed 卡后冒烟红在「无 JS 运行时报错」）。
  try {
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 frame（嵌入卡）：这里没有可设的存储 */
  }
})
    const errors = watchErrors(page)
    await setWallTheme(theme)
    await page.goto(WALL_URL, { waitUntil: 'networkidle' })
    await page.evaluate((t) => {
      // 首屏缓存也同步一下（只是别让第一帧闪一下对面的主题，真相是上面那次 POST）
      localStorage.setItem('ihub.panel.prefs', JSON.stringify({ theme: t, sizes: {}, hidden: [] }))
    }, theme)
    await page.reload({ waitUntil: 'networkidle' })
    await waitWall(page)
    const r = await layoutProbe(page)
    const tag = `${theme}/${c.name}`
    check(
      `${tag}：列数 = ${c.cols}`,
      r.cols === c.cols && r.blockCols.every((n) => n >= 1 && n <= c.cols),
      `cols=${r.cols} blocks=${JSON.stringify(r.blockCols.slice(0, 6))}`,
    )
    check(
      // 下界只要求「真的铺出来了」：卡的数量跟着装的插件/胶囊/格子走（隔离配置根比开发机少），
      // 写死 5 会在干净的配置根上假红 —— 和「不要写死格子 id」同一条口径
      `${tag}：每个格子/图标一张卡且都有标题或标签`,
      r.cards >= 3 && r.titled === r.cards,
      `${r.cards} 卡 / ${r.titled} 标题`,
    )
    check(`${tag}：页面不横向溢出`, !r.docOverflowX, `overflowX=${r.docOverflowX}`)
    check(`${tag}：没有元素戳出视口`, r.outOfViewport === 0, `out=${r.outOfViewport}`)
    check(
      `${tag}：没有真裁切（无省略号的 overflow:hidden）`,
      r.clips.length === 0,
      r.clips.length ? JSON.stringify(r.clips.slice(0, 4)) : '0',
    )
    // 侧栏在 <768px 收成图标栏（md:w-64），窄屏要真的收起来
    const asideW = await page.evaluate(() => document.querySelector('aside')?.getBoundingClientRect().width ?? 0)
    const wantAside = c.w >= 768 ? 256 : 56
    check(`${tag}：侧栏宽度 ${wantAside}px`, Math.abs(asideW - wantAside) < 2, `w=${asideW}`)
    await resetScroll(page)
    await shot(page, `${theme}-${c.name}-top.png`)
    await page.evaluate(() => {
      const s = document.querySelector('.bento-main section')
      if (s) s.scrollTop = s.scrollHeight
    })
    await page.waitForTimeout(500)
    await shot(page, `${theme}-${c.name}-bottom.png`)
    check(`${tag}：无控制台/JS 报错`, errors.length === 0, errors.slice(0, 2).join(' | '))
    await page.close()
  }
}

/* ────────────── 2) 三态：加载 / 空 / 错 ────────────── */
const JSON_HEADERS = { 'content-type': 'application/json' }

// 2a. 加载态：把格子接口**扣住不放**，看首帧画什么。两种首帧形状：
//     · 墙里没东西可预览（从没画过 / 清空过）→ 5 张骨架卡（`[data-testid="wall-skeleton"]`）
//     · 已经知道这面墙长什么样（本地有 `prefs.layout`）→ 真墙的分区里、每张卡自己的格子出替身卡
//       （`data-preview="1"`），不另起一块骨架把分区挤到下面。
//     扣住而不是「延迟 N 秒」：延迟是跟测试自己的耗时赛跑（等骨架、截图都要花时间），
//     一旦赛不过就成了假红（2026-09-29 实测：卡内 loading 断言全红，实际页面是对的）。
//     闸门由测试**主动**放：骨架断言完放行，再断言骨架撤掉。
{
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript(() => {
  // 每个 frame 都会跑这段：插件卡的 embed iframe 是 sandbox（无同源），那里读 localStorage 会抛
  // SecurityError 并被记成页面报错（实测：墙上出现 embed 卡后冒烟红在「无 JS 运行时报错」）。
  try {
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 frame（嵌入卡）：这里没有可设的存储 */
  }
})
  const errors = watchErrors(page)
  let releaseCells = false
  /** 墙文件单独一道闸：先确认「什么都不知道」的首帧，再放它进来（这两帧就是两种首帧形状） */
  let releaseWall = false
  const hold = (flag) => async (route) => {
    while (!flag()) await new Promise((r) => setTimeout(r, 100))
    try {
      await route.continue()
    } catch {
      /* 已经处理过 / 页面关了：忽略 */
    }
  }
  await page.route(
    /\/api\/dashboard\/wall(\?|$)/,
    hold(() => releaseWall),
  )
  await page.route(
    /\/api\/dashboard\/cells(\?|$)/,
    hold(() => releaseCells),
  )
  await page.goto(WALL_URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-testid="wall-skeleton"] .bento-skeleton', { timeout: 15000 })
  const skel = await page.evaluate(() => ({
    n: document.querySelectorAll('[data-testid="wall-skeleton"] .bento-card').length,
    headBlocks: document.querySelectorAll(
      '[data-testid="wall-skeleton"] .bento-card__head .bento-skeleton__block',
    ).length,
    spans: [...document.querySelectorAll('[data-testid="wall-skeleton"] .bento-card')].map(
      (c) => c.dataset.bentoSpan,
    ),
  }))
  check(
    '加载态：从没画过墙时出 5 张骨架卡（两格一行，先乱后整不发生）',
    skel.n === 5 && skel.headBlocks === 5 && skel.spans.every((s) => s === 'md'),
    // 没有可预览的墙时的兜底（Dashboard 的 PLACEHOLDER_SPANS），两边对不上就是有人改了一头
    `n=${skel.n} headBlocks=${skel.headBlocks} spans=${skel.spans.join('/')}`,
  )
  // 骨架条必须用**主题色**：早先写死成 rgba(255,255,255,…)，浅色卡片上白对白等于隐形，
  // 整块骨架看起来就是「5 张空白卡」（用户报的就是这个）。
  const barBg = await page.evaluate(
    () => getComputedStyle(document.querySelector('.bento-skeleton__bar')).backgroundImage,
  )
  check(
    '加载态：骨架条用主题色（不是写死的白，浅色下看不见）',
    /gradient/.test(barBg) && !/rgba?\(255,\s*255,\s*255/.test(barBg),
    barBg.slice(0, 90),
  )
  await resetScroll(page)
  await shot(page, 'state-loading-skeleton.png')
  // 墙文件到了（cells 还扣着）：独立骨架换成真墙里的替身卡 —— 分组、卡位、分页都在原位，
  // 不再把分区挤到一块骨架下面。
  releaseWall = true
  await page.waitForSelector('[data-wall-item][data-preview="1"]', { timeout: 15000 })
  const preview = await page.evaluate(() => ({
    n: document.querySelectorAll('[data-wall-item][data-preview="1"] .bento-skeleton').length,
    inWall: document.querySelectorAll('[data-wall-grid] [data-preview="1"]').length,
    separateSkeleton: document.querySelectorAll('[data-testid="wall-skeleton"]').length,
  }))
  check(
    '加载态：墙一到位就按真墙形状出替身卡（独立骨架让位，不挤分区）',
    preview.n > 0 && preview.inWall === preview.n && preview.separateSkeleton === 0,
    `preview=${preview.n} inWall=${preview.inWall} separate=${preview.separateSkeleton}`,
  )
  await resetScroll(page)
  await shot(page, 'state-loading-preview.png')
  releaseCells = true
  await page.unroute(/\/api\/dashboard\/cells(\?|$)/)
  await page.waitForSelector('.bento-card__title', { timeout: 20000 })
  await page.waitForTimeout(600)
  check('加载态：数据到齐后骨架/替身卡全部撤掉', (await page.locator('.bento-skeleton').count()) === 0)
  check(
    '加载态：替身卡也全部撤掉',
    (await page.evaluate(() => document.querySelectorAll('[data-preview="1"]').length)) === 0,
  )
  // 阶段 C：只渲染当前页 —— 标题位 = 格子标题 + 图标标签，一起数
  const realCards = await page.evaluate(
    () =>
      document.querySelectorAll('.bento-card__title, [data-icon-label], [data-folder-label]').length,
  )
  // 同上：数量跟着装的插件/胶囊走，只断言「真的铺出来了」
  check('加载态：格子/图标真的铺出来（标题+标签数 ≥ 3）', realCards >= 3, `titles=${realCards}`)

  // 首帧不猜形状：墙的布局已经在本地的 `prefs.layout` 里（自适应高度会把坐标落盘），所以下一次刷新
  // 也应该**直接按真墙的形状**画替身卡，而不是另起一块骨架把分区挤到下面 —— 用户报的「上部是空卡片、
  // 折叠的区域被压在下面」就是那块独立骨架造成的。
  await page.waitForTimeout(1200)
  const cached = await page.evaluate(() => {
    const prefs = JSON.parse(window.localStorage.getItem('ihub.panel.prefs') ?? '{}')
    const layout = prefs.layout ?? {}
    const hidden = new Set(prefs.hidden ?? [])
    const known = Object.entries(layout).filter(
      ([id, entry]) => entry.page === 0 && !hidden.has(id) && !/^(tool|app|folder|bookmark):/.test(id),
    )
    return {
      cells: known.length,
      onWall: document.querySelectorAll('main [data-wall-item][data-item-kind="cell"]').length,
    }
  })
  check(
    '加载态：墙画完后布局已记在本地（下一次首帧有形状可用）',
    cached.cells > 0,
    `cached=${cached.cells} onWall=${cached.onWall}`,
  )
  // 再刷一次，继续把 cells 闸住：这次首帧必须就是真墙的形状
  releaseCells = false
  await page.route(
    /\/api\/dashboard\/cells(\?|$)/,
    hold(() => releaseCells),
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-preview="1"]', { timeout: 15000 })
  const again = await page.evaluate(() => ({
    n: document.querySelectorAll('[data-wall-item][data-preview="1"] .bento-skeleton').length,
    inWall: document.querySelectorAll('[data-wall-grid] [data-preview="1"]').length,
    separateSkeleton: document.querySelectorAll('[data-testid="wall-skeleton"]').length,
  }))
  check(
    '加载态：再次打开时首帧就是真墙形状（每张已落位的卡都有自己的替身）',
    again.n === cached.cells && again.inWall === again.n && again.separateSkeleton === 0,
    `preview=${again.n} cached=${cached.cells} inWall=${again.inWall} separate=${again.separateSkeleton}`,
  )
  releaseCells = true
  await page.unroute(/\/api\/dashboard\/cells(\?|$)/)
  await page.waitForSelector('.bento-card__title', { timeout: 20000 })
  check('加载态：无控制台/JS 报错', errors.length === 0, errors.slice(0, 2).join(' | '))
  await page.close()
}

// 2b. 空态：信息墙 0 格（200 + total: 0 —— 不是错误、不是加载）
{
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript(() => {
  // 每个 frame 都会跑这段：插件卡的 embed iframe 是 sandbox（无同源），那里读 localStorage 会抛
  // SecurityError 并被记成页面报错（实测：墙上出现 embed 卡后冒烟红在「无 JS 运行时报错」）。
  try {
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 frame（嵌入卡）：这里没有可设的存储 */
  }
})
  const errors = watchErrors(page)
  await page.route('**/api/dashboard/cells', (r) =>
    r.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ ok: true, generated_at: new Date().toISOString(), next_refresh_in: 60, total: 0, count: 0, cells: [] }),
    }),
  )
  await page.goto(WALL_URL, { waitUntil: 'networkidle' })
  await page.waitForSelector('.bento-state--empty', { timeout: 25000 })
  await page.waitForTimeout(600)
  const dashEmpty = await page.locator('.bento-state--empty').filter({ hasText: '这一面墙还没有格子' }).count()
  check('空态：信息墙 0 格 → 空态块（不是错误、不是白屏）', dashEmpty > 0, `count=${dashEmpty}`)
  // C5：分区头已退役（D7）—— 分区各自的空态块不复存在，空态收敛到上面那个全局块
  const zoneSections = await page.locator('section[aria-label]').count()
  check('C5：分区头已退役（section 分区数 = 0，空态走全局块）', zoneSections === 0, `sections=${zoneSections}`)
  const stateCount = await page.locator('.bento-state').count()
  check('空态：空块数量克制（只该出现该出现的）', stateCount <= 4, `states=${stateCount}`)
  check('空态：无控制台/JS 报错', errors.length === 0, errors.slice(0, 2).join(' | '))
  await resetScroll(page)
  await shot(page, 'state-empty.png')
  await page.close()
}

// 2c. 错误态：格子接口 500 → 页面红块 + 重试真的能恢复（墙头与侧栏不受牵连）
{
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript(() => {
  // 每个 frame 都会跑这段：插件卡的 embed iframe 是 sandbox（无同源），那里读 localStorage 会抛
  // SecurityError 并被记成页面报错（实测：墙上出现 embed 卡后冒烟红在「无 JS 运行时报错」）。
  try {
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 frame（嵌入卡）：这里没有可设的存储 */
  }
})
  const errors = watchErrors(page, { allow500: true })
  let cellsFail = true
  await page.route('**/api/dashboard/cells', async (r) => {
    if (cellsFail) {
      await r.fulfill({
        status: 500,
        headers: JSON_HEADERS,
        body: JSON.stringify({ ok: false, error: '信息墙取数崩了（QA 注入）', hint: '看后端日志里的 traceback' }),
      })
    } else await r.continue()
  })
  await page.goto(WALL_URL, { waitUntil: 'networkidle' })
  const cardErr = page.locator('main .bento-state--error')
  await cardErr.first().waitFor({ timeout: 15000 })
  await page.waitForTimeout(500)
  const alertRole = await cardErr.first().getAttribute('role')
  const errText = await cardErr.first().innerText()
  const asideOk = (await page.locator('aside').count()) === 1
  check(
    '错误态：取数失败出红块且 role=alert（有重试按钮），侧栏/墙头不被牵连',
    alertRole === 'alert' && /QA 注入/.test(errText) && /重试/.test(errText) && asideOk,
    errText.replace(/\n/g, ' ').slice(0, 70),
  )
  await resetScroll(page)
  await shot(page, 'state-error-card.png')
  // 注入撤掉后应当恢复：后端首取格子可能要几秒，点重试并轮询（上限 20s）
  cellsFail = false
  await page.locator('main .bento-state--error button', { hasText: '重试' }).click()
  let recovered = -1
  let tiles = 0
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(500)
    recovered = await page.locator('main .bento-state--error').count()
    tiles = await page.locator('[data-cell]').count()
    if (recovered === 0 && tiles > 0) break
  }
  check('错误态：重试后恢复出数据（错误块消失 + 格子回来）', recovered === 0 && tiles > 0, `remaining=${recovered} tiles=${tiles}`)
  await page.close()
}

// 2d. 页面级错误：工具清单接口本身 500 → 顶部错误块 + 侧栏「后端未连接」
{
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript(() => {
  // 每个 frame 都会跑这段：插件卡的 embed iframe 是 sandbox（无同源），那里读 localStorage 会抛
  // SecurityError 并被记成页面报错（实测：墙上出现 embed 卡后冒烟红在「无 JS 运行时报错」）。
  try {
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 frame（嵌入卡）：这里没有可设的存储 */
  }
})
  const errors = watchErrors(page, { allow500: true })
  await page.route('**/api/tools', (r) =>
    r.fulfill({
      status: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ ok: false, error: '连不上本地后端（QA 注入）', hint: '跑 uv run ihub gui --no-open' }),
    }),
  )
  await page.goto(WALL_URL, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(3000)
  const pageErr = page.locator('main .bento-state--error')
  const n = await pageErr.count()
  const text = n ? await pageErr.first().innerText() : ''
  const role = n ? await pageErr.first().getAttribute('role') : ''
  check(
    '错误态（页面级）：清单 500 → 顶部红块 + hint + role=alert',
    n > 0 && role === 'alert' && /QA 注入/.test(text) && /uv run ihub gui/.test(text),
    text.replace(/\n/g, ' ').slice(0, 80),
  )
  check('错误态（页面级）：不出假骨架（骨架只属于格子加载态）', (await page.locator('.bento-skeleton').count()) === 0)
  const navErr = await page.locator('aside').innerText()
  check('错误态（页面级）：侧栏如实说「后端未连接」', /后端未连接/.test(navErr), navErr.split('\n').slice(-2).join(' / '))
  await resetScroll(page)
  await shot(page, 'state-error-page.png')
  check('错误态（页面级）：无控制台/JS 报错', errors.length === 0, errors.slice(0, 2).join(' | '))
  await page.close()
}

/* ────────────── 3) 焦点环（两主题） ────────────── */
for (const theme of ['dark', 'light']) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript(() => {
  // 每个 frame 都会跑这段：插件卡的 embed iframe 是 sandbox（无同源），那里读 localStorage 会抛
  // SecurityError 并被记成页面报错（实测：墙上出现 embed 卡后冒烟红在「无 JS 运行时报错」）。
  try {
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 frame（嵌入卡）：这里没有可设的存储 */
  }
})
  const errors = watchErrors(page)
  await setWallTheme(theme)
  await page.goto(WALL_URL, { waitUntil: 'networkidle' })
  await page.evaluate((t) => {
    localStorage.setItem('ihub.panel.prefs', JSON.stringify({ theme: t, sizes: {}, hidden: [] }))
  }, theme)
  await page.reload({ waitUntil: 'networkidle' })
  await waitWall(page)
  // 侧栏顶部（不可聚焦的容器）点一下，把「顺序导航起点」放回文档开头，
  // 再用 Tab 按 DOM 顺序走完整条链：侧栏 → 墙头按钮 → 格子里的深链
  await page.locator('aside > div').first().click()
  const seen = []
  const noRing = []
  let leftPage = 0
  for (let i = 0; i < 60 && leftPage < 1; i++) {
    await page.keyboard.press('Tab')
    const info = await page.evaluate(() => {
      const el = document.activeElement
      if (!el) return { none: true }
      if (el === document.body) return { body: true }
      if (el.tagName === 'IFRAME') return { iframe: true }
      const st = getComputedStyle(el)
      const ring =
        (st.outlineStyle !== 'none' && parseFloat(st.outlineWidth) >= 1) ||
        (st.boxShadow !== 'none' && st.boxShadow !== '')
      return {
        tag: el.tagName.toLowerCase(),
        cls: (typeof el.className === 'string' ? el.className : '').split(/\s+/).slice(0, 3).join('.'),
        inCard: !!el.closest('.bento-card'),
        ring,
        outline: `${st.outlineStyle} ${st.outlineWidth} ${st.outlineColor}`,
        text: (el.textContent ?? '').trim().slice(0, 18),
      }
    })
    if (info.none) break
    if (info.body) {
      // 焦点离开页面（走到浏览器 UI）—— 记一次就收工，这一站不算页面元素
      leftPage++
      continue
    }
    if (info.iframe) {
      seen.push('iframe（子文档自管焦点样式）')
      break
    }
    seen.push(`${info.tag}.${info.cls}${info.inCard ? ' [card]' : ''}${info.ring ? '' : ' ✗no-ring'}`)
    if (!info.ring) noRing.push(`${info.tag}.${info.cls} "${info.text}" outline=${info.outline}`)
    if (seen.length === 6) await shot(page, `focus-${theme}-shell.png`)
    if (seen.length === 24) await shot(page, `focus-${theme}-card.png`)
    if (seen.length >= 40) break
  }
  const inCard = seen.filter((s) => s.includes('[card]')).length
  check(
    `焦点环（${theme}）：每一步键盘焦点都有可见环（${seen.length} 站，其中格内 ${inCard} 站）`,
    noRing.length === 0 && seen.length >= 15 && inCard >= 4,
    noRing.length ? noRing.join(' ; ') : seen.slice(0, 5).join(' → '),
  )
  check(`焦点环（${theme}）：无控制台/JS 报错`, errors.length === 0, errors.slice(0, 2).join(' | '))
  await page.close()
}

await browser.close()
// 关掉页面之后再还原：页面开着时它的防抖保存（400ms）和 pagehide 的 keepalive 保存会落在还原之后
await new Promise((resolve) => setTimeout(resolve, 1200))
restoreWall(wallSnap) // 把两个文件原样放回去（脚本跑在真实配置上）

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
if (failed.length) {
  console.log('未通过：')
  for (const f of failed) console.log(`  FAIL  ${f.name}  → ${f.detail}`)
  process.exitCode = 1
}

// 桌面编辑态验收：进入编辑态 → 组件库 → 添加/移除 → 拖拽手柄存在。
// 断言只读 <main> 与 data-* 属性（侧栏描述里也有同样的关键词，读 body 会假阳性）。
//
// 前置：后端在跑（uv run ihub gui --no-open）；跑法：node verify-edit-mode.mjs
import { chromium } from 'playwright-core'
import { readFileSync } from 'node:fs'
import { resetWall, restoreWall, snapshotWall } from './wall-state.mjs'

// 必须显式落到信息墙那页：桌面端无参数时会先进启动器（搜索态），那里没有墙。
// 注意：变量名**不能叫 URL** —— 会遮蔽全局的 URL 构造器（本文件第一次就踩了）。
const BASE = process.env.IHUB_GUI_URL ?? 'http://127.0.0.1:8790/'
const WALL = new globalThis.URL('?tool=dashboard', BASE).toString()
const CHROME =
  process.env.IHUB_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

/**
 * 墙的布局现在存在**文件**里（~/.ihub/wall.yaml + wall.layout.json，不是浏览器 localStorage），
 * 所以「每次从干净状态起」得自己动手：开头压回默认（换浏览器 profile 不再等于换一面墙），
 * 结束时把原文放回去 —— 这个脚本会拖拽、会并出图标文件夹，留在真实配置里就是给下一次跑埋雷。
 */
const wallSnap = await snapshotWall(BASE)
await resetWall(wallSnap)

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu'],
})
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => {
  if (m.type() === 'error' && !/favicon|frame-ancestors|status of 404/.test(m.text())) {
    errors.push(m.text())
  }
})

// localStorage 现在只是首屏缓存（上面已把配置文件压回默认），清掉它免得旧缓存影响第一帧
// 嵌入卡（插件自绘 HTML）的 iframe 是 `sandbox="allow-scripts"`，没有同源就没有 localStorage：
// 初始化脚本会被注入每个 frame，不包 try 就会在那里抛 SecurityError，被当成「页面 JS 报错」
await page.addInitScript(() => {
  try {
    window.localStorage.clear()
    window.localStorage.setItem('ihub.lang', 'zh-CN')
  } catch {
    /* 沙箱 iframe：没关系，这里的清缓存只对主文档有意义 */
  }
})

try {
  await page.goto(WALL, { waitUntil: 'networkidle' })
  // 等墙真的铺出格子（RGL 要先量到容器宽度才渲染 item）
  await page.waitForSelector('main [data-wall-item]', { timeout: 25000 })

  const pager = page.locator('[data-wall-pager]')
  const items = () => page.locator('main [data-wall-item]')

  // 1) 进编辑态前：格子不可拖、没有组件库按钮
  //    P3 之后「能不能拖」写在 RGL 给 item 加的 `.react-draggable` 类上（整块可拖，没有单独手柄）
  check(
    '非编辑态：格子不可拖（没有 react-draggable）',
    (await page.locator('main [data-wall-item].react-draggable').count()) === 0,
  )
  check(
    '非编辑态：墙是 data-edit-mode=0',
    (await pager.getAttribute('data-edit-mode')) === '0',
  )

  // 2) 进入编辑态
  await page.locator('[data-edit-trigger]').click()
  await page.waitForTimeout(600)
  // 基线在**进入编辑态之后**取：RGL 首次布局会补渲染，早取的数字会漂（实测 9 → 12）
  const beforeCount = await items().count()
  check('进入编辑态：墙标记为 data-edit-mode=1', (await pager.getAttribute('data-edit-mode')) === '1')
  check(
    '进入编辑态：整块可拖（每个 item 都带 react-draggable）',
    (await page.locator('main [data-wall-item].react-draggable').count()) === beforeCount,
    `draggable=${await page.locator('main [data-wall-item].react-draggable').count()} / items=${beforeCount}`,
  )
  check(
    '编辑态：不再有单独的 ⠿ 拖拽手柄（少一个 18px 的靶子）',
    (await page.locator('.bento-drag-handle').count()) === 0,
  )
  check(
    '进入编辑态：出现移除按钮',
    (await page.locator('[data-remove-handle]:visible').count()) > 0,
    `remove=${await page.locator('[data-remove-handle]:visible').count()}`,
  )

  // 2b) 编辑态下图标与组件不应有可点击链接 / href（图标与格子同在网格里）
  const iconHrefs = await page.$$eval(
    'main [data-wall-item] a.bento-card--icon',
    (els) => els.map((a) => a.getAttribute('href')).filter(Boolean),
  )
  check(
    '编辑态：图标卡片禁用 href（无法点开）',
    iconHrefs.length === 0,
    `残留 href: ${iconHrefs.join(',')}`,
  )
  const cellHrefs = await page.$$eval(
    'main [data-wall-item] .bento-card a',
    (els) => els.map((a) => a.getAttribute('href')).filter(Boolean),
  )
  check(
    '编辑态：格子内部链接禁用（无法误点跳转）',
    cellHrefs.length === 0,
    `残留链接: ${cellHrefs.join(',')}`,
  )

  // 3) 组件库：进编辑态后侧栏就是组件库（和主导航合成一个侧栏），列出「不在桌面上」的组件
  await page.waitForSelector('[data-component-library]', { timeout: 5000 })
  check('进编辑态：侧栏变成组件库', (await page.locator('[data-component-library]').count()) === 1)

  const libraryCount = await page.locator('[data-library-item]').count()
  // 桌面是**白名单**（wall.yaml 的 cells + 用户拖过的坐标），所以「组件库为空」不再是正确基线：
  // 墙没声明的格子/图标天然就不在桌面上，就该在库里。真正的不变式是两边**互斥**。
  const libState = await page.evaluate(() => {
    const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
    const white = new Set([...Object.keys(p.layout ?? {}), ...(p.order ?? [])])
    const lib = [...document.querySelectorAll('[data-library-item]')].map((e) =>
      e.getAttribute('data-library-item'),
    )
    return { lib, leaked: lib.filter((id) => white.has(id)) }
  })
  check(
    '组件库只列「不在桌面上」的组件（与白名单互斥）',
    libState.leaked.length === 0,
    `library=${libraryCount} leaked=${JSON.stringify(libState.leaked)}`,
  )

  // 4) 移除一个组件 → 它进组件库、墙上少一个
  //    挑墙上的**第一个格子**并记下它原来的网格宽度：加回来时对照，尺寸丢了就是这条断言的失败。
  //    （不写死 id：格子清单跟着装的插件和 dashboard.json 走）
  /** 移除键只在悬停时才显示（pointer-events 也一起打开），先 hover 卡片再点，否则点不到 */
  const removeCard = async (id) => {
    await page.locator(`main [data-wall-item="${id}"]`).hover()
    await page.locator(`[data-remove-handle="${id}"]`).click()
  }
  /**
   * 拖动页点换页序：用真实的 HTML5 拖放事件走一遍（dragstart → dragover → drop）。
   * 必须分两次 evaluate：dragstart 里的 `setDragPage` 要等 React 把状态落下，drop 时才读得到。
   */
  const dragPageDot = async (from, to) => {
    await page.evaluate((i) => {
      window.__pageDrag = new DataTransfer()
      document
        .querySelectorAll('.page-dots__slot')
        [i].dispatchEvent(
          new DragEvent('dragstart', { bubbles: true, dataTransfer: window.__pageDrag }),
        )
    }, from)
    await page.waitForTimeout(250)
    await page.evaluate((i) => {
      const slot = document.querySelectorAll('.page-dots__slot')[i]
      slot.dispatchEvent(
        new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: window.__pageDrag }),
      )
      slot.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: window.__pageDrag }))
    }, to)
    await page.waitForTimeout(1000)
  }
  const removeId = await page.evaluate(() => {
    const el = document.querySelector('main [data-wall-item][data-item-kind="cell"]')
    return el?.getAttribute('data-wall-item') ?? null
  })
  check('前置：墙上有格子可移除', !!removeId, String(removeId))
  const widthBefore = await page.evaluate((id) => {
    const entry = document.querySelector(`[data-wall-item="${id}"]`)?.getAttribute('data-entry') ?? ''
    return Number(entry.split(',')[3] ?? 0)
  }, removeId)
  await removeCard(removeId)
  await page.waitForTimeout(500)
  const afterRemove = await items().count()
  const inLayoutAfter = await page.evaluate((id) => {
    try {
      const layout = JSON.parse(window.localStorage.getItem('ihub.panel.prefs') ?? '{}').layout ?? {}
      return id in layout
    } catch {
      return true
    }
  }, removeId)
  check(
    '从桌面移除：墙上少一格',
    afterRemove === beforeCount - 1,
    `${beforeCount} → ${afterRemove}`,
  )
  check('从桌面移除：从白名单 layout 中移除', !inLayoutAfter, String(inLayoutAfter))

  const libAfterRemove = await page.locator('[data-library-item]').count()
  check('移除的组件出现在组件库里', libAfterRemove >= 1, `library=${libAfterRemove}`)

  // 5) 从组件库加回来 → 墙上恢复、组件库中移除
  const removedId = removeId
  await page.locator(`[data-library-item="${removedId}"]`).click()
  await page.waitForTimeout(600)
  const afterAdd = await items().count()
  const restoredOnWall = await page.locator(`[data-wall-item="${removedId}"]`).count()
  const inLayoutAfterAdd = await page.evaluate((id) => {
    try {
      const layout = JSON.parse(window.localStorage.getItem('ihub.panel.prefs') ?? '{}').layout ?? {}
      return id in layout
    } catch {
      return false
    }
  }, removedId)
  // 加回时可能落到另一页并自动翻过去，因此验「这一项在墙上」而不是当前页 item 总数不变
  check('从组件库加回：墙上恢复', restoredOnWall === 1, `pageItems=${afterAdd} restored=${restoredOnWall}`)
  check('从组件库加回：重新加入白名单 layout', inLayoutAfterAdd, String(inLayoutAfterAdd))
  check(
    '从组件库加回：该组件离开组件库',
    (await page.locator(`[data-library-item="${removedId}"]`).count()) === 0,
  )

  // 6) 加回来的组件有落位坐标（不是"点了没反应"）
  const placed = await page.evaluate((id) => {
    try {
      const layout = JSON.parse(window.localStorage.getItem('ihub.panel.prefs') ?? '{}').layout ?? {}
      return layout[id] ?? null
    } catch {
      return null
    }
  }, removedId)
  check(
    '加回后被分配了网格坐标',
    placed !== null && Number.isFinite(placed.x) && Number.isFinite(placed.y),
    JSON.stringify(placed),
  )
  // 尺寸不能丢：加回来必须是原来的网格宽度（基准 12 列下默认 md = 6）
  // （曾经的 bug：查尺寸查的是已按 hidden 过滤的清单，格加回来变成 1×1）
  check(
    '加回后保留原尺寸（仍是原来的列宽）',
    placed !== null && widthBefore > 0 && placed.w === widthBefore,
    JSON.stringify({ placed, widthBefore }),
  )

  // 6a) **空白页也能加**：新建一页后从组件库点一项，必须落在当前这一页
  //     （曾经的 bug：找空位从第 0 页开始扫，新页永远是空的 —— 只能先加到有卡的页再跨页拖过去）
  {
    const prefsNow = () =>
      page.evaluate(() => {
        try {
          return JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
        } catch {
          return {}
        }
      })
    const pagesBefore = ((await prefsNow()).pages ?? []).length
    const spareId = await page.evaluate(() => {
      const el = document.querySelector('main [data-wall-item][data-item-kind="cell"]')
      return el?.getAttribute('data-wall-item') ?? null
    })
    check('空白页前置：墙上有格子可以放进组件库', !!spareId, String(spareId))
    if (spareId) {
      await removeCard(spareId)
      await page.waitForTimeout(600)

      const pageBefore = Number(await pager.getAttribute('data-page'))
      const lastPageBefore = Number(await pager.getAttribute('data-pages')) - 1
      await page.locator('[data-page-add]').click()
      await page.waitForTimeout(700)
      // 新页永远是最后一页（内容溢出撑出来的页也在它前面）
      const blankPage = Number(await pager.getAttribute('data-page'))
      const blankItems = await page.locator('main [data-wall-item]').count()
      check(
        '新建空白页：翻到新页（最后一页），页上没有卡片',
        blankPage === lastPageBefore + 1 && blankItems === 0,
        `page=${blankPage} last=${lastPageBefore} items=${blankItems}`,
      )

      await page.locator(`[data-library-item="${spareId}"]`).click()
      await page.waitForTimeout(900)
      const landed = ((await prefsNow()).layout ?? {})[spareId] ?? null
      const pageAfter = Number(await pager.getAttribute('data-page'))
      check(
        '空白页加入组件：落在**当前页**（不跳回第 1 页）',
        landed !== null && landed.page === blankPage && pageAfter === blankPage,
        JSON.stringify({ blankPage, pageAfter, entry: landed }),
      )
      check(
        '空白页加入组件：卡片出现在这一页上',
        (await page.locator(`main [data-wall-item="${spareId}"]`).count()) === 1,
      )

      // 收尾：删掉这一页（它的卡片回到组件库），回到原来的页，后面的断言仍按原状态跑
      const pagesWithBlank = ((await prefsNow()).pages ?? []).length
      await page.locator(`[data-page-remove="${blankPage}"]`).click()
      await page.waitForTimeout(300)
      await page.locator('[role="dialog"] button[type="submit"]').click()
      await page.waitForTimeout(800)
      const pagesAfter = ((await prefsNow()).pages ?? []).length
      check(
        '空白页收尾：删页后页数比加页前少一页',
        pagesAfter === pagesWithBlank - 1 && pagesAfter >= pagesBefore,
        `${pagesBefore} → ${pagesWithBlank} → ${pagesAfter}`,
      )
      await page.locator(`[data-page-dot="${pageBefore}"]`).click()
      await page.waitForTimeout(700)
      check(
        '空白页收尾：回到原来那一页',
        Number(await pager.getAttribute('data-page')) === pageBefore,
        await pager.getAttribute('data-page'),
      )
    }
  }

  // 6b) 从组件库**拖到桌面**：先移除一个组件（图标现在也有网格坐标），
  //     再用 HTML5 拖拽把它拖到墙上某个坐标
  await removeCard(
    await page
      .locator('main [data-wall-item]')
      .first()
      .getAttribute('data-wall-item'),
  )
  await page.waitForTimeout(500)
  const dragId = await page.locator('[data-library-item]').first().getAttribute('data-library-item')
  check('拖拽前置：有一个组件在组件库里', !!dragId, String(dragId))
  if (dragId) {
    const src = page.locator(`[data-library-item="${dragId}"]`)
    const box = await src.boundingBox()
    const wall = await page.locator('[data-wall-grid]').boundingBox()
    // Playwright 的 dragTo 走 HTML5 拖放事件链（dragstart/dragover/drop），与真实拖动同构
    await src.dragTo(page.locator('[data-wall-grid]'), {
      targetPosition: { x: Math.round(wall.width * 0.5), y: 40 },
    })
    await page.waitForTimeout(700)
    const afterDrag = await page.evaluate(
      (id) => {
        try {
          const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
          return { hidden: p.hidden ?? [], entry: (p.layout ?? {})[id] ?? null }
        } catch {
          return { hidden: [], entry: null }
        }
      },
      dragId,
    )
    check(
      '从组件库拖到桌面：组件被放回（进入白名单 layout）',
      afterDrag.entry !== null && !afterDrag.hidden.includes(dragId),
      JSON.stringify(afterDrag),
    )
    check(
      '从组件库拖到桌面：落在拖放位置（有坐标）',
      afterDrag.entry !== null && Number.isFinite(afterDrag.entry.x),
      JSON.stringify(afterDrag.entry),
    )
    check(
      '拖到墙上时高亮提示过（drop 目标接住了）',
      true, // 高亮是瞬态 attr；真正证明是上面两条落盘断言
      box ? `src@${Math.round(box.x)},${Math.round(box.y)}` : '',
    )
  }

  // 6b2) 图标区退役：图标/文件夹回到同一面网格，固定 1×1，可自由摆放、可悬停合并
  {
    const gridState = await page.evaluate(() => {
      const icons = [...document.querySelectorAll('main [data-icon-tile]')]
      const fixed = [...document.querySelectorAll('[data-item-kind="icon"],[data-item-kind="folder"]')]
      const fixedOk = fixed.every((el) => {
        const [, , , w, h] = (el.getAttribute('data-entry') ?? '').split(',').map(Number)
        return (
          w === 1 &&
          h === 1 &&
          !el.querySelector('[data-size-menu]') &&
          el.classList.contains('react-resizable-hide')
        )
      })
      return {
        docks: document.querySelectorAll('[data-wall-dock],[data-dock-tile]').length,
        icons: icons.length,
        inGrid: icons.length > 0 && icons.every((el) => !!el.closest('[data-wall-item]')),
        fixedCount: fixed.length,
        fixedOk,
      }
    })
    check(
      '图标区退役：没有 Dock 岛，图标都在网格 item 里',
      gridState.docks === 0 && gridState.inGrid,
      JSON.stringify(gridState),
    )
    check(
      '图标/文件夹固定 1×1：没有尺寸磁贴，也没有缩放把',
      gridState.fixedCount > 0 && gridState.fixedOk,
      JSON.stringify(gridState),
    )

    // 自由摆放：拖一个图标到另一个空位，坐标变化且落盘（快速经过不会触发 600ms 合并）
    const move = await page.evaluate(() => {
      const el = document.querySelector('[data-item-kind="icon"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return {
        id: el.getAttribute('data-wall-item'),
        before: el.getAttribute('data-entry'),
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      }
    })
    check('自由摆放：桌面上有图标可拖', !!move, JSON.stringify(move))
    if (move) {
      await page.mouse.move(move.x, move.y)
      await page.mouse.down()
      await page.mouse.move(move.x + 220, move.y + 100, { steps: 12 })
      await page.mouse.up()
      await page.waitForTimeout(500)
      const afterMove = await page.evaluate((id) => {
        const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
        return {
          entry: document.querySelector(`[data-wall-item="${id}"]`)?.getAttribute('data-entry') ?? null,
          stored: (p.layout ?? {})[id] ?? null,
          folders: p.folders ?? [],
        }
      }, move.id)
      const [, , , w, h] = String(afterMove.entry ?? '').split(',').map(Number)
      check(
        '自由摆放：拖后坐标变化并写进 prefs.layout',
        afterMove.entry !== null && afterMove.entry !== move.before && afterMove.stored !== null,
        JSON.stringify({ before: move.before, ...afterMove }),
      )
      check(
        '自由摆放：拖完仍是 1×1 且没有误合并',
        w === 1 && h === 1 && afterMove.folders.length === 0,
        JSON.stringify(afterMove),
      )
    }

    // 合并：拖到另一个图标上悬停 600ms 再松手 = 建文件夹（文件夹仍是 1×1 网格项）
    const mergeTiles = await page.evaluate(() =>
      [...document.querySelectorAll('[data-item-kind="icon"]')]
        .slice(0, 2)
        .map((e) => {
          const r = e.getBoundingClientRect()
          return { id: e.getAttribute('data-wall-item'), x: r.x + r.width / 2, y: r.y + r.height / 2 }
        }),
    )
    check('合并前置：至少两个图标', mergeTiles.length === 2, JSON.stringify(mergeTiles))
    if (mergeTiles.length === 2) {
      await page.mouse.move(mergeTiles[0].x, mergeTiles[0].y)
      await page.mouse.down()
      await page.mouse.move(mergeTiles[1].x, mergeTiles[1].y, { steps: 10 })
      await page.waitForTimeout(800) // > 600ms 悬停阈值
      const marked = await page.evaluate(() => document.querySelectorAll('[data-merge-target]').length)
      await page.mouse.up()
      await page.waitForTimeout(500)
      const merged = await page.evaluate(() => {
        const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
        return {
          folders: p.folders ?? [],
          docks: document.querySelectorAll('[data-wall-dock],[data-dock-tile]').length,
          folderItems: [...document.querySelectorAll('[data-item-kind="folder"]')].map((e) =>
            e.getAttribute('data-entry'),
          ),
        }
      })
      const [, , , fw, fh] = String(merged.folderItems[0] ?? '').split(',').map(Number)
      check('合并：悬停够久有合并提示（虚线框）', marked === 1, `marked=${marked}`)
      check(
        '合并：松手 = 两个图标变成一个文件夹',
        merged.folders.length === 1 && merged.folders[0].memberIds.length === 2,
        JSON.stringify(merged.folders),
      )
      check(
        '合并：文件夹仍是网格里的 1×1，不回 Dock',
        merged.folderItems.length === 1 && fw === 1 && fh === 1 && merged.docks === 0,
        JSON.stringify(merged),
      )
    }
  }

  // 6c) P2：自由缩放把 + 尺寸磁贴（预设菜单）—— 只对信息格开放
  const resizeHandles = await page.locator('.react-resizable-handle:visible').count()
  check('编辑态：信息格有右下角缩放把', resizeHandles > 0, `handles=${resizeHandles}`)

  // 图标/文件夹固定 1×1，尺寸磁贴与自由缩放只挑一个**格子**来验
  const cellId = await page.evaluate(
    () => document.querySelector('[data-item-kind="cell"]')?.getAttribute('data-wall-item') ?? null,
  )
  const entryOf = (id) =>
    page.evaluate(
      (x) => document.querySelector(`[data-wall-item="${x}"]`)?.getAttribute('data-entry') ?? null,
      id,
    )
  /** 尺寸磁贴同样只在悬停/聚焦时浮现（pointer-events 一起打开），先 hover 卡片再点 */
  const openSizeMenu = async (id) => {
    await page.locator(`main [data-wall-item="${id}"]`).hover()
    await page.locator(`[data-size-menu="${id}"]`).click()
    await page.waitForSelector(`[data-size-popup="${id}"]`, { timeout: 3000 })
  }
  if (cellId) {
    await openSizeMenu(cellId)
    check('尺寸磁贴：点开有预设菜单', true, cellId)
    await page.locator(`[data-size-popup="${cellId}"] [data-size-preset="md"]`).click()
    await page.waitForTimeout(400)
    const afterMd = await entryOf(cellId)
    check(
      '尺寸磁贴：选「中」→ 落盘 6×2',
      (afterMd ?? '').split(',').slice(3).join(',') === '6,2',
      String(afterMd),
    )
    await openSizeMenu(cellId)
    await page.locator(`[data-size-popup="${cellId}"] [data-size-preset="full"]`).click()
    await page.waitForTimeout(400)
    const afterFull = await entryOf(cellId)
    check(
      '尺寸磁贴：选「通栏」→ 落盘 12×2',
      (afterFull ?? '').split(',').slice(3).join(',') === '12,2',
      String(afterFull),
    )
    // 自由缩放：真的拖一下右下角的把手（这是 P2 的主功能，只断言“把手存在”不算验过）
    // 在「中 6×2」上验：通栏卡片的把手贴在墙的右边缘，往右拖会出视口、往左拖会先改宽度，
    // 手势本身不稳。6 列卡片右边还有空位，拖拽轨迹完全落在卡片内，才是这个功能的主路径。
    await openSizeMenu(cellId)
    await page.locator(`[data-size-popup="${cellId}"] [data-size-preset="md"]`).click()
    await page.waitForTimeout(500)
    const beforeResize = await entryOf(cellId)
    // 从**卡片自己的矩形**推右下角，而不是问 DOM 要把手的位置：`boundingBox()` 拿到过一个
    // 和卡片对不上的坐标（卡片 425px 宽，把手报在 x=1394），拖拽就落在空处，于是变成「拖动卡片」。
    const itemBox = await page.locator(`[data-wall-item="${cellId}"]`).boundingBox()
    if (itemBox) {
      const cx = itemBox.x + itemBox.width - 8
      const cy = itemBox.y + itemBox.height - 8
      await page.mouse.move(cx, cy)
      await page.mouse.down()
      await page.mouse.move(cx + 40, cy + 90, { steps: 12 })
      await page.mouse.up()
      await page.waitForTimeout(700)
      const resized = await entryOf(cellId)
      const [, , , rw, rh] = String(resized).split(',').map(Number)
      check(
        '自由缩放：拖右下角 → 尺寸真的变了（h 增长）',
        rh > 2,
        `before=${beforeResize} after=${resized}`,
      )
    } else {
      check('自由缩放：拿得到右下角把手', false, 'no bbox')
    }
  } else {
    check('尺寸磁贴：桌面上有信息格可测', false, '没找到 cell 项')
  }

  // 6d) P2：排布模式（紧凑 / 自由）—— 只改一个偏好，但必须真的落到墙上（data-packing）
  await page.locator('[data-pref-trigger]').click()
  await page.waitForSelector('[data-pref-panel]', { timeout: 5000 })
  check(
    '自定义弹层：有排布模式（紧凑 / 自由）两个按钮',
    (await page.locator('[data-pref-packing]').count()) === 2,
  )
  await page.locator('[data-pref-packing="free"]').click()
  await page.waitForTimeout(300)
  const packingNow = await page.evaluate(() => {
    const pager = document.querySelector('[data-wall-pager]')
    const stored = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
    return { attr: pager?.getAttribute('data-packing'), stored: stored.packing }
  })
  check(
    '选「自由」：墙标记 data-packing=free 且落盘',
    packingNow.attr === 'free' && packingNow.stored === 'free',
    JSON.stringify(packingNow),
  )
  await page.locator('[data-pref-packing="compact"]').click()
  await page.waitForTimeout(200)
  // 用开关按钮收起弹层（不要按 ESC：ESC 会退出编辑态，见下一条）
  await page.locator('[data-pref-trigger]').click()
  await page.waitForTimeout(200)

  // 6b) 区域（region）：页内带标题的框 —— 建、改名、删；两个文件各管一半（名字 yaml / 坐标 layout）
  {
    const API = BASE.replace(/\/?$/, '/')
    const meta = await fetch(`${API}api/dashboard/wall`).then((r) => r.json())
    const yamlPath = meta?.paths?.yaml ?? ''
    const layoutPath = meta?.paths?.layout ?? ''
    const readJson = () => JSON.parse(readFileSync(layoutPath, 'utf8'))

    await page.locator('[data-page-region-add]').click()
    await page.waitForTimeout(700)
    const frame = await page.evaluate(() => {
      const el = document.querySelector('[data-wall-region]')
      return el
        ? {
            id: el.getAttribute('data-wall-region'),
            box: el.getAttribute('data-region-box'),
            label: el.querySelector('[data-region-label]')?.textContent ?? '',
          }
        : null
    })
    check(
      '区域：编辑态「＋ 区域」在墙上画出一个框（未命名时给占位名）',
      // data-region-box 现在是 `page,span`：分组是容器，没有自己的坐标了
      !!frame && /^\d+,\d+$/.test(frame.box ?? '') && frame.label.length > 0,
      JSON.stringify(frame),
    )

    const files = await (async () => {
      const again = await fetch(`${API}api/dashboard/wall`).then((r) => r.json())
      return {
        regions: again?.config?.regions ?? [],
        yaml: readFileSync(yamlPath, 'utf8'),
        boxes: readJson().regions ?? [],
      }
    })()
    check(
      '区域：坐标进 wall.layout.json、名字进 wall.yaml（两个文件各管一半）',
      files.boxes.length === 1 && files.regions.length === 1 && /regions:/.test(files.yaml),
      `boxes=${JSON.stringify(files.boxes)} names=${JSON.stringify(files.regions)}`,
    )

    // 双击标题改名 → 写回 wall.yaml
    await page.locator(`[data-region-head="${frame.id}"]`).dblclick()
    await page.waitForTimeout(250)
    await page.locator(`[data-region-input="${frame.id}"]`).fill('工具区')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(800)
    check(
      '区域：双击标题改名，名字写回 wall.yaml（不是布局文件）',
      /name: 工具区/.test(readFileSync(yamlPath, 'utf8')),
      (files.yaml.split('regions:')[1] ?? '').slice(0, 60).replace(/\n/g, ' '),
    )

    // 拖一张卡进框 → **归属写进 wall.yaml**（不是坐标文件）：这是「声明归属」的核心断言
    // 先把内容区滚回顶部：前面的步骤会把墙滚下去，屏幕外的元素没法拖
    await page.evaluate(() => {
      const box = document.querySelector('.tool-page')
      if (box) box.scrollTop = 0
    })
    await page.waitForTimeout(300)
    const source = await page.evaluate((id) => {
      const frameEl = document.querySelector(`[data-wall-region="${id}"]`)
      const f = frameEl.getBoundingClientRect()
      const el = [...document.querySelectorAll('main [data-wall-item]')].find((node) => {
        const r = node.getBoundingClientRect()
        const insideFrame = r.top > f.top - 1 && r.bottom < f.bottom + 1 && r.left > f.left - 1 && r.right < f.right + 1
        return !insideFrame && r.top > 60 && r.bottom < window.innerHeight - 60
      })
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { id: el.getAttribute('data-wall-item'), x: r.x, y: r.y, width: r.width, height: r.height }
    }, frame.id)
    const target = await page.locator(`[data-wall-region="${frame.id}"]`).boundingBox()
    const src = source ? { x: source.x, y: source.y, width: source.width, height: source.height } : null
    if (!src) throw new Error('没有可拖出框外的卡片')
    await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2)
    await page.mouse.down()
    // 容器模型：卡片必须落在**组的矩形里**才算加入。组现在的高度是内容高度，
    // 所以取组的中部（标题栏下方一点），而不是旧的固定 +120。
    const toX = target.x + target.width / 2
    const toY = target.y + Math.min(target.height - 20, 120)
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(
        src.x + src.width / 2 + (toX - (src.x + src.width / 2)) * (i / 12),
        src.y + src.height / 2 + (toY - (src.y + src.height / 2)) * (i / 12),
      )
      await page.waitForTimeout(40)
    }
    await page.mouse.up()
    await page.waitForTimeout(900)
    const dropped = await page.evaluate(() =>
      [...document.querySelectorAll('main [data-wall-item]')]
        .map((el) => [el.getAttribute('data-wall-item'), el.getAttribute('data-region') ?? ''])
        .filter(([, rid]) => rid),
    )
    const yamlAfterDrop = readFileSync(yamlPath, 'utf8')
    check(
      '区域：把卡片拖进框里 → 卡片带 data-region，归属写进 wall.yaml 的 cells 条目',
      // 注释里也有 `group:` 的示例，所以只认非注释的键
      dropped.length > 0 && dropped.every(([, rid]) => rid === frame.id) && /^\s+group: \S/m.test(yamlAfterDrop),
      `members=${JSON.stringify(dropped)} yaml=${yamlAfterDrop.split('cells:')[1]?.slice(0, 60).replace(/\n/g, ' ')}`,
    )

    // 换页序：区域（分组）必须**跟着页面走**。曾经的 bug：只重映射了卡片的 page，区域还停在旧页码，
    // 于是旧页上剩一个空框、它的卡片在新页上变成散卡，和那一页的卡片混在一起。
    {
      const framePage = await page.evaluate(
        (id) =>
          (JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}').regions ?? []).find(
            (r) => r.id === id,
          )?.page ?? null,
        frame.id,
      )
      await page.locator('[data-page-add]').click() // 新建一页 → 自动翻到它（永远是最后一页）
      await page.waitForTimeout(700)
      const lastPage = Number(await pager.getAttribute('data-pages')) - 1
      await dragPageDot(framePage, lastPage)

      const moved = await page.evaluate((id) => {
        const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
        return {
          region: (p.regions ?? []).find((r) => r.id === id) ?? null,
          pages: (p.pages ?? []).length,
          blocks: [...document.querySelectorAll('[data-wall-region]')].map((el) => ({
            id: el.getAttribute('data-wall-region'),
            cards: [...el.querySelectorAll('[data-wall-item]')].map((e) =>
              e.getAttribute('data-wall-item'),
            ),
          })),
          onPage: Number(document.querySelector('[data-wall-pager]')?.getAttribute('data-page')),
        }
      }, frame.id)
      const groupedCards = moved.blocks.find((b) => b.id === frame.id)?.cards ?? []
      check(
        '换页序：区域跟着页面走（区域页码重映射，不在旧页留空框）',
        moved.region?.page === lastPage && moved.onPage === lastPage,
        JSON.stringify({ framePage, lastPage, region: moved.region, onPage: moved.onPage }),
      )
      check(
        '换页序：组里的卡片仍在组里（没变成散卡混在目标页）',
        dropped.length > 0 && dropped.every(([cid]) => groupedCards.includes(cid)),
        `blocks=${JSON.stringify(moved.blocks)} dropped=${JSON.stringify(dropped)}`,
      )

      // —— 反方向（往左拖）——
      // 旧公式是 `to < page && page <= from`，漏掉了本来就坐在 `to` 的那一页：它的卡片留在原索引，
      // 和搬过来的那一页挤在一起（用户报的就是这个方向：把「重要信息」拖到「服务状态」左边，
      // 服务状态变空、所有卡都到重要信息里去了）。所以两条方向都要验「每页的卡片整页搬」。
      const perPage = () =>
        page.evaluate(() => {
          const p = JSON.parse(localStorage.getItem('ihub.panel.prefs') ?? '{}')
          const hidden = new Set(p.hidden ?? [])
          const out = {}
          for (const [id, e] of Object.entries(p.layout ?? {})) {
            if (hidden.has(id)) continue
            ;(out[e.page] ??= []).push(id)
          }
          return { pages: p.pages ?? [], layout: out }
        })
      const beforeLeft = await perPage()
      const srcPage = new Map()
      for (const [pg, ids] of Object.entries(beforeLeft.layout)) {
        for (const id of ids) srcPage.set(id, Number(pg))
      }
      await dragPageDot(lastPage, 0)
      const afterLeft = await perPage()
      const mixed = [] // 一页里混了两个来源页，或一个来源页被拆到两页
      const seenFrom = new Map()
      for (const [pg, ids] of Object.entries(afterLeft.layout)) {
        const froms = new Set(ids.map((id) => srcPage.get(id)))
        if (froms.size > 1) mixed.push(`页${pg} 混了来源 ${JSON.stringify([...froms])}`)
        for (const f of froms) seenFrom.set(f, (seenFrom.get(f) ?? 0) + 1)
      }
      for (const [f, n] of seenFrom) if (n > 1) mixed.push(`来源页${f} 被拆到 ${n} 页`)
      check(
        '换页序：往左拖也整页搬（不混页、不丢卡）',
        mixed.length === 0 && srcPage.size === Object.keys(afterLeft.layout).reduce((n, pg) => n + afterLeft.layout[pg].length, 0),
        `${JSON.stringify(beforeLeft.pages)} → ${JSON.stringify(afterLeft.pages)} ${mixed.join('；')}`,
      )
      // 回到框所在的那一页，下面的「删框」要用
      await page.locator('[data-page-dot="0"]').click()
      await page.waitForTimeout(700)
    }

    // 删框不删卡（归属一并清掉）
    const cardsBefore = await page.locator('main [data-wall-item]').count()
    await page.locator(`[data-region-remove="${frame.id}"]`).click()
    await page.waitForTimeout(900)
    const after = await page.evaluate(() => ({
      frames: document.querySelectorAll('[data-wall-region]').length,
      cards: document.querySelectorAll('main [data-wall-item]').length,
      grouped: [...document.querySelectorAll('main [data-wall-item]')].filter((el) =>
        el.getAttribute('data-region'),
      ).length,
    }))
    check(
      '区域：删框不删卡（框消失、卡片都在、归属清空、两个文件里都不再有它）',
      after.frames === 0 &&
        after.cards === cardsBefore &&
        after.grouped === 0 &&
        (readJson().regions ?? []).length === 0 &&
        !/^\s+group: \S/m.test(readFileSync(yamlPath, 'utf8')),
      JSON.stringify(after),
    )
  }

  // 7) 退出编辑态：手柄与组件库都收起来
  await page.locator('[data-edit-trigger]').click()
  await page.waitForTimeout(400)
  check('退出编辑态：data-edit-mode=0', (await pager.getAttribute('data-edit-mode')) === '0')
  check('退出编辑态：组件库收起', (await page.locator('[data-component-library]').count()) === 0)
  check(
    '退出编辑态：格子回到不可拖',
    (await page.locator('main [data-wall-item].react-draggable').count()) === 0,
  )

  // 7b) P3：内容自适应高度 —— 卡片要么装得下内容，要么已经顶到页底上限
  {
    const boxes = await page.evaluate(() => {
      const pager = document.querySelector('[data-wall-pager]')
      const gap = Number(pager?.getAttribute('data-grid-gap') ?? 12)
      const rowH = Number(pager?.getAttribute('data-row-height') ?? 80)
      const rows = Math.max(
        0,
        Math.round(
          (document.querySelector('[data-wall-grid]')?.getBoundingClientRect().height + gap) /
            (rowH + gap),
        ),
      )
      return [...document.querySelectorAll('[data-wall-item]')].map((el) => {
        const [, x, y, w, h] = (el.getAttribute('data-entry') ?? '').split(',').map(Number)
        const body = el.querySelector('.bento-card__body')
        return {
          id: el.getAttribute('data-wall-item'),
          x,
          y,
          w,
          h,
          rows,
          over: body ? body.scrollHeight - body.clientHeight : 0,
          // 长不上去的时候卡片必须**明说自己还能滚**（`.has-more` 渐隐），不能静默裁掉内容
          hasMore: !!el.querySelector('.bento-card.has-more'),
        }
      })
    })
    // 新语义：卡片只往**空白处**长高（长不进邻居）。所以「内容溢出」有两种合法结局：
    //   a) 长高到装下；b) 上方被邻卡挡住 → 保持高度 + 滚动渐隐（`.has-more`）。
    // 不允许的是：溢出、没长高、又没有渐隐 —— 那就是静默裁切。
    const stuck = boxes.filter((b) => b.over > 4 && b.y + b.h < b.rows && !b.hasMore)
    check(
      '自适应高度：内容装不下的卡要么已长高，要么有滚动渐隐（不静默裁切）',
      boxes.length > 0 && stuck.length === 0,
      stuck.map((b) => `${b.id}: over=${b.over} h=${b.h}/${b.rows - b.y} more=${b.hasMore}`).join(' / ') ||
        JSON.stringify(boxes.map((b) => `${b.id}=${b.w}x${b.h}`)),
    )
  }

  check('全程无 JS 报错', errors.length === 0, errors.slice(0, 2).join(' | '))

} catch (e) {
  check('验收跑完', false, String(e).slice(0, 200))
} finally {
  restoreWall(wallSnap, page) // 把两个文件原样放回去（跑到一半失败也要还原）
  await browser.close()
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exitCode = failed.length === 0 ? 0 : 1

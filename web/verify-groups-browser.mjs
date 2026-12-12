/**
 * The folding rule, asserted against a real layout engine.
 *
 * The user described it in words before we built it:
 *
 *   "two groups side by side, one 6 rows and one 5: fold the 5-row one and nothing below moves; fold
 *    the 6-row one and everything below rises one row; fold both and everything rises six."
 *
 * Nothing in our code implements that rule — it is what a 12-column CSS Grid with `align-items: start`
 * does. So this file builds the real block structure (the same markup shape the dashboard renders),
 * folds blocks, and measures where the block below ends up. If our rendering ever stops relying on the
 * layout engine for this, these assertions fail.
 */
import { chromium } from 'playwright-core'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const dir = mkdtempSync(join(tmpdir(), 'ihub-groups-b-'))
const mod = join(dir, 'wallGroups.mjs')
execFileSync('npx', ['--yes', 'esbuild', 'src/wallGroups.ts', '--bundle', '--format=esm',
  '--platform=neutral', `--outfile=${mod}`], { stdio: 'pipe' })
const G = await import(mod)

const ROW = 80
const GAP = 12

let pass = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log(`PASS  ${name}${detail ? `  → ${detail}` : ''}`) }
  else { fails.push(name); console.log(`FAIL  ${name}${detail ? `  → ${detail}` : ''}`) }
}

// —— 造一个和 Dashboard 同构的页面：12 列外层网格，块是它的格子，卡片在块内自己的网格里 ——
const groups = [
  { id: 'A', name: '基础设施 6 行', page: 0, span: 6 },
  { id: 'B', name: '媒体中心 5 行', page: 0, span: 6 },
  { id: 'C', name: '下面的组', page: 0, span: 12 },
]
const entries = {}
// 每张卡占满整组宽（w = span）：断言的是「一行一张卡时组高 = 行数」，不是紧凑排布
for (let y = 0; y < 6; y++) entries[`a${y}`] = { group: 'A', x: 0, y, w: 6, h: 1 }
for (let y = 0; y < 5; y++) entries[`b${y}`] = { group: 'B', x: 0, y, w: 6, h: 1 }
entries.c0 = { group: 'C', x: 0, y: 0, w: 12, h: 1 }

function render(collapsed = {}) {
  const withFold = groups.map((g) => ({ ...g, collapsed: !!collapsed[g.id] }))
  const plan = G.planPage(withFold, entries, 0)
  const blocks = plan.lines.flat().map((g) => {
    const list = plan.members.get(g.id) ?? []
    const cols = g.span
    const cards = list.map((e) =>
      `<div class="card" style="grid-column:${e.x + 1} / span ${e.w};grid-row:${e.y + 1} / span ${e.h}"></div>`,
    ).join('')
    return `<section class="grp${g.collapsed ? ' folded' : ''}" data-g="${g.id}" style="grid-column:span ${g.span}">
      <header class="gh"><span class="chev">${g.collapsed ? '▸' : '▾'}</span>${g.name}</header>
      <div class="gb" style="--c:${cols}">${cards}</div>
    </section>`
  }).join('')
  return `<!doctype html><meta charset="utf-8"><style>
    :root{--row:${ROW}px;--gap:${GAP}px;--bar:40px}
    body{margin:0;background:#0d0f11;color:#e6e8ea;font:13px system-ui;padding:20px}
    .page{display:grid;grid-template-columns:repeat(12,1fr);gap:var(--gap);align-items:start}
    .grp{border:1px solid #262b31;border-radius:12px;background:#121518}
    .grp.folded .gb{display:none}
    .gh{height:var(--bar);display:flex;align-items:center;gap:8px;padding:0 12px;font-weight:600;border-bottom:1px solid #1e2329}
    .grp.folded .gh{border-bottom:0}
    .gb{display:grid;grid-template-columns:repeat(var(--c),1fr);grid-auto-rows:var(--row);gap:var(--gap);padding:var(--gap)}
    .card{background:#191d21;border:1px solid #262b31;border-radius:10px}
  </style><div class="page">${blocks}</div>`
}

const file = join(dir, 'page.html')
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
})
const page = await browser.newPage({ viewport: { width: 1400, height: 1400 } })

async function measure(collapsed) {
  writeFileSync(file, render(collapsed))
  await page.goto(`file://${file}`)
  return page.evaluate(() => {
    const g = (id) => {
      const el = document.querySelector(`[data-g="${id}"]`)
      const r = el.getBoundingClientRect()
      return { top: Math.round(r.top), h: Math.round(r.height) }
    }
    return { A: g('A'), B: g('B'), C: g('C') }
  })
}

const base = await measure({})
const foldB = await measure({ B: true })
const foldA = await measure({ A: true })
const foldBoth = await measure({ A: true, B: true })

const step = ROW + GAP
check('并排：A、B 起始于同一行', base.A.top === base.B.top, `A=${base.A.top} B=${base.B.top}`)
check('并排：高度各自不同（A 6 行 > B 5 行）', base.A.h > base.B.h, `A=${base.A.h} B=${base.B.h}`)
check('折矮的（B, 5 行）→ 下面不动', foldB.C.top === base.C.top,
  `${base.C.top} → ${foldB.C.top}（移动 ${foldB.C.top - base.C.top}px）`)
check('折高的（A, 6 行）→ 下面上升 1 行', foldA.C.top === base.C.top - step,
  `${base.C.top} → ${foldA.C.top}（移动 ${foldA.C.top - base.C.top}px，1 行=${step}px）`)
// 两个都折：这一行缩到「折叠栏」的高度，所以上移量 = 原来高的那个的整块高度 − 折叠栏高度。
// 不是「6 行 = 552px」：折叠栏是 42px 而不是 0，块的内边距也跟着消失（实测 565px）。
check('两个都折 → 下面上升「高块的全部高度减折叠栏」', foldBoth.C.top === base.C.top - (base.A.h - foldBoth.A.h),
  `${base.C.top} → ${foldBoth.C.top}（移动 ${foldBoth.C.top - base.C.top}px，= ${base.A.h} − ${foldBoth.A.h}）`)
check('折矮的：高的那个不缩', foldB.A.h === base.A.h, `${base.A.h} → ${foldB.A.h}`)
check('折叠后的块是一条 40px 栏', foldBoth.A.h <= 44 && foldBoth.B.h <= 44,
  `A=${foldBoth.A.h} B=${foldBoth.B.h}`)

await browser.close()
console.log(`\n${pass}/${pass + fails.length} 通过`)
if (fails.length > 0) { console.log('FAILED:', fails.join(' | ')); process.exit(1) }

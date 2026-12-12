/**
 * Model tests for `wallGroups.ts` — the group-as-container model.
 *
 * Run with `node verify-groups.mjs` from `web/`. It bundles the module with esbuild and asserts the
 * behaviour the wall depends on, including the folding rule the user described in words:
 *
 *   "two groups side by side, one 6 rows and one 5: fold the 5-row one and nothing below moves; fold
 *    the 6-row one and everything below rises one row; fold both and everything rises six."
 *
 * That rule is not implemented anywhere — it is what a 12-column grid with `align-items: start` does.
 * The tests below assert the *model* (lines, block heights, no overlaps); `verify-groups-browser.mjs`
 * asserts the same rule against a real layout engine.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'ihub-groups-'))
const out = join(dir, 'wallGroups.mjs')
execFileSync('npx', ['--yes', 'esbuild', 'src/wallGroups.ts', '--bundle', '--format=esm',
  '--platform=neutral', `--outfile=${out}`], { stdio: 'pipe' })
const G = await import(out)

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

// —— 1. 并排：两个 span 6 的组落在同一行 ——
{
  const groups = [
    { id: 'a', name: 'A', page: 0, span: 6 },
    { id: 'b', name: 'B', page: 0, span: 6 },
    { id: 'c', name: 'C', page: 0, span: 12 },
  ]
  const lines = G.pageLines(groups, 0)
  check('并排：两个 span6 同行，span12 换行', lines.length === 2 &&
    lines[0].map((g) => g.id).join(',') === 'a,b' && lines[1].map((g) => g.id).join(',') === 'c',
    JSON.stringify(lines.map((l) => l.map((g) => g.id))))
}

// —— 2. 装不下就换行（span 7 + span 7）——
{
  const lines = G.pageLines([
    { id: 'a', name: 'A', page: 0, span: 7 },
    { id: 'b', name: 'B', page: 0, span: 7 },
  ], 0)
  check('装不下换行：7+7 → 两行', lines.length === 2, `${lines.length} 行`)
}

// —— 3. 块高由自己的卡片决定，不受并排邻居影响 ——
{
  const entries = {}
  // A: 6 行（每行一张 1 行卡）
  for (let y = 0; y < 6; y++) entries[`a${y}`] = { group: 'a', x: 0, y, w: 6, h: 1 }
  // B: 5 行
  for (let y = 0; y < 5; y++) entries[`b${y}`] = { group: 'b', x: 0, y, w: 6, h: 1 }
  const plan = G.planPage([
    { id: 'a', name: 'A', page: 0, span: 6 },
    { id: 'b', name: 'B', page: 0, span: 6 },
  ], entries, 0)
  check('块高：A 6 行、B 5 行（互不影响）',
    plan.rows.get('a') === 6 && plan.rows.get('b') === 5,
    `A=${plan.rows.get('a')} B=${plan.rows.get('b')}`)
}

// —— 4. 折叠不改变块的行数（渲染层隐藏卡片，模型不撒谎）——
{
  const entries = {}
  for (let y = 0; y < 6; y++) entries[`a${y}`] = { group: 'a', x: 0, y, w: 6, h: 1 }
  const plan = G.planPage([{ id: 'a', name: 'A', page: 0, span: 6, collapsed: true }], entries, 0)
  check('折叠：块仍报 6 行（隐藏是渲染层的事）', plan.rows.get('a') === 6, `rows=${plan.rows.get('a')}`)
}

// —— 5. 同一格的两张卡必须被分开（就是那个线上 bug）——
{
  const entries = {
    x: { group: 'g', x: 0, y: 1, w: 6, h: 2 },
    y: { group: 'g', x: 0, y: 1, w: 6, h: 2 },
    z: { group: 'g', x: 0, y: 1, w: 6, h: 2 },
  }
  const plan = G.planPage([{ id: 'g', name: 'G', page: 0, span: 12 }], entries, 0)
  const list = plan.members.get('g')
  const bad = []
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j]
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) bad.push([i, j])
    }
  }
  check('同格三卡被分开（0 重叠）', bad.length === 0 && list.length === 3,
    JSON.stringify(list.map((e) => [e.x, e.y, e.w, e.h])))
}

// —— 6. compact 会把卡片上浮，free 不会 ——
{
  const entries = {
    a: { group: 'g', x: 0, y: 5, w: 3, h: 1 },
  }
  const compacted = G.planPage([{ id: 'g', name: 'G', page: 0, span: 12 }], entries, 0, { compact: true })
  const free = G.planPage([{ id: 'g', name: 'G', page: 0, span: 12 }], entries, 0, { compact: false })
  check('compact 上浮到第 0 行、free 留在第 5 行',
    compacted.members.get('g')[0].y === 0 && free.members.get('g')[0].y === 5,
    `compact=${compacted.members.get('g')[0].y} free=${free.members.get('g')[0].y}`)
}

// —— 7. 宽度被夹进块内（12 列卡放进 6 列组）——
{
  const entries = { a: { group: 'g', x: 0, y: 0, w: 12, h: 1 } }
  const plan = G.planPage([{ id: 'g', name: 'G', page: 0, span: 6 }], entries, 0)
  const e = plan.members.get('g')[0]
  check('12 列卡放进 6 列组 → w=6', e.w === 6, `w=${e.w}`)
}

// —— 8. 跨块换基准：12 列组的第 6 列 → 6 列组的第 3 列 ——
{
  const moved = G.rebaseEntry({ group: null, x: 6, y: 0, w: 3, h: 1 }, 12, 6)
  check('换基准：12 列组的 x=6 → 6 列组的 x=3', moved.x === 3, `x=${moved.x}`)
}

// —— 9. 声明了不存在的组 → 画成散卡，不消失 ——
{
  const entries = { a: { group: 'ghost', x: 0, y: 0, w: 3, h: 1 } }
  const plan = G.planPage([{ id: 'g', name: 'G', page: 0, span: 12 }], entries, 0)
  check('声明了不存在的组 → 落到散卡块（卡片不会消失）',
    plan.members.has(G.LOOSE_GROUP) && plan.members.get(G.LOOSE_GROUP).length === 1,
    [...plan.members.keys()].join(','))
}

// —— 10. 真实配置：今天这台机器的第 0 页 ——
{
  const groups = [
    { id: 'grp-infra', name: '基础设施', page: 0, span: 12 },
    { id: 'grp-dev', name: '开发工具', page: 0, span: 9 },
    { id: 'grp-ai', name: 'AI 服务', page: 0, span: 9 },
    { id: 'grp-media', name: '媒体中心', page: 0, span: 12 },
    { id: 'grp-prod', name: '生产力工具', page: 0, span: 12 },
    { id: 'grp-net', name: '下载 & 网络', page: 0, span: 3 },
  ]
  // 旧模型里这些卡是页面坐标；这里按组内局部坐标重建（就是迁移后的样子）
  const entries = {
    'svc.adguard-home': { group: 'grp-infra', x: 0, y: 0, w: 6, h: 2 },
    'svc.metacubex': { group: 'grp-infra', x: 6, y: 0, w: 3, h: 1 },
    'svc.dockge': { group: 'grp-infra', x: 9, y: 0, w: 3, h: 1 },
    'svc.helix': { group: 'grp-infra', x: 6, y: 1, w: 6, h: 2 },
    'svc.proxmox': { group: 'grp-infra', x: 0, y: 2, w: 6, h: 2 },
    'svc.forgejo': { group: 'grp-dev', x: 0, y: 0, w: 3, h: 1 },
    'svc.jupyterlab': { group: 'grp-dev', x: 3, y: 0, w: 3, h: 1 },
    'svc.n8n': { group: 'grp-dev', x: 6, y: 0, w: 3, h: 1 },
    'svc.comfyui': { group: 'grp-ai', x: 0, y: 0, w: 3, h: 1 },
    'svc.magpie': { group: 'grp-ai', x: 3, y: 0, w: 3, h: 1 },
    'svc.mem0': { group: 'grp-ai', x: 6, y: 0, w: 3, h: 1 },
  }
  const plan = G.planPage(groups, entries, 0)
  const all = [...plan.members.values()].flat()
  const bad = []
  for (const [block, list] of plan.members) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j]
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) bad.push([block, i, j])
      }
    }
  }
  check('真实配置：11 张卡全部落位、0 重叠', all.length === 11 && bad.length === 0,
    `${all.length} 张, ${bad.length} 重叠`)
}

console.log(`\n${pass}/${pass + fails.length} 通过`)
if (fails.length > 0) {
  console.log('FAILED:', fails.join(' | '))
  process.exit(1)
}

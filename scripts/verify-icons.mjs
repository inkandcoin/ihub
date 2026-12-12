// Icon wiring: every icon name this repo *declares* must be an icon the renderer actually draws.
//
// Why this exists: `ToolIcon` resolves a declared name against the drawn set and falls back to the
// generic plug otherwise. That fallback is silent — a typo, a name that was never added, or a
// hand-kept whitelist drifting from the art all look identical in the UI ("the tool has no icon"),
// and it is exactly what happened: 书签 (`link`), JSON 卡片 / 网络地球仪 (`globe`),
// 行情 / 算力账本 (`arrowUpRight`) and Agent 办公室 (`bot`) all drew the same plug while five of
// them were spelled perfectly. One static pass over the declarations makes the whole class loud.
//
//   node scripts/verify-icons.mjs          (no backend, no browser: reads source files only)
//
// Checked declarations:
//   · `ihub/server/adapters/*.py`   — TOOL_META `"icon": "…"` and the wall kinds in `_cards.py`
//   · `web/src/components/cardRegistry.ts` — per-tool card header icons
//   · `examples/**/plugin.json` and `web/fixtures/**/plugin.json` — shipped sample plugins
// Also asserted: every name appears exactly once in the art table (a duplicate key silently wins),
// and the resolved set is not empty (a broken parse must not pass as "all good").
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ICONS = join(ROOT, 'web', 'src', 'components', 'icons', 'Icon.tsx')
const ADAPTERS = join(ROOT, 'ihub', 'server', 'adapters')
const CARD_REGISTRY = join(ROOT, 'web', 'src', 'components', 'cardRegistry.ts')

let failed = 0
const fail = (msg) => {
  console.log(`FAIL  ${msg}`)
  failed++
}
const ok = (msg) => console.log(`PASS  ${msg}`)

// ---------------------------------------------------------------- the art table
const iconSource = readFileSync(ICONS, 'utf8')
const pathsStart = iconSource.indexOf('const PATHS:')
const pathsEnd = iconSource.indexOf('export const ICON_NAMES')
if (pathsStart < 0 || pathsEnd < 0) {
  fail('Icon.tsx: 找不到 PATHS 表或 ICON_NAMES 导出（解析口径变了，请同步本脚本）')
}
const pathsBody = pathsStart >= 0 && pathsEnd > pathsStart ? iconSource.slice(pathsStart, pathsEnd) : ''
// top-level keys of the table: `  name: [` (two spaces, identifier, colon)
const drawn = [...pathsBody.matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*): \[/gm)].map((m) => m[1])
const drawnSet = new Set(drawn)

const duplicates = drawn.filter((name, i) => drawn.indexOf(name) !== i)
if (duplicates.length > 0) fail(`Icon.tsx: 图标重复定义 ${[...new Set(duplicates)].join(', ')}`)
if (drawn.length < 20) fail(`Icon.tsx: 只解析出 ${drawn.length} 个图标（解析口径可能失效）`)
else ok(`Icon.tsx: 画了 ${drawn.length} 个图标`)

/** UI 侧的图标名必须真的能画出来；声明处（文件:行）一并报出来，改的时候不用再找 */
function checkName(name, where) {
  if (!drawnSet.has(name)) {
    fail(`${where}: 图标 "${name}" 不在 Icon.tsx 里（会静默回落成通用插件图）`)
    return false
  }
  return true
}

// ---------------------------------------------------------------- backend adapters
/**
 * Python with docstrings and `#` comments removed: this file's own examples write `"icon": "…"`
 * (a capsule manifest snippet in `_capsules_import.py`), which is prose, not a declaration.
 */
const stripPython = (text) =>
  text.replace(/"""[\s\S]*?"""/g, '""').replace(/'''[\s\S]*?'''/g, '""').replace(/#.*$/gm, '')

let declared = 0
for (const file of readdirSync(ADAPTERS).filter((f) => f.endsWith('.py')).sort()) {
  const text = stripPython(readFileSync(join(ADAPTERS, file), 'utf8'))
  text.split('\n').forEach((line, index) => {
    // `"icon": "name",` inside TOOL_META / Kind(...) — an `@key` for the name is not an icon
    const match = line.match(/"icon":\s*"([^"@][^"]*)"/)
    if (!match) return
    declared++
    checkName(match[1], `ihub/server/adapters/${file}:${index + 1}`)
  })
  // Kind(key="…", …, icon="…") on one line
  for (const match of text.matchAll(/Kind\((?:[^()\n]*?)icon="([^"]+)"/g)) {
    declared++
    checkName(match[1], `ihub/server/adapters/${file} (Kind)`)
  }
}
ok(`后端声明：${declared} 处图标名`)

// ---------------------------------------------------------------- frontend card headers
{
  const text = readFileSync(CARD_REGISTRY, 'utf8')
  const specs = [...text.matchAll(/icon:\s*'([^']+)'/g)].map((m) => m[1])
  for (const name of specs) checkName(name, 'web/src/components/cardRegistry.ts')
  ok(`cardRegistry：${specs.length} 处图标名`)
}

// ---------------------------------------------------------------- shipped sample plugins
const pluginDirs = [
  join(ROOT, 'examples'),
  join(ROOT, 'web', 'fixtures'),
].filter((dir) => existsSync(dir))
let manifests = 0
const walk = (dir, depth = 0) => {
  if (depth > 3) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(path, depth + 1)
      continue
    }
    if (entry.name !== 'plugin.json') continue
    manifests++
    let manifest = {}
    try {
      manifest = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      fail(`${path}: 不是合法 JSON`)
      continue
    }
    // A sample plugin may declare a name, an emoji or an image URL; only names are checked here.
    const icon = typeof manifest.icon === 'string' ? manifest.icon.trim() : ''
    if (icon && !/^(data:|https?:)/.test(icon) && !/[^\x00-\x7f]/.test(icon)) {
      checkName(icon, path)
    }
  }
}
for (const dir of pluginDirs) walk(dir)
ok(`随包示例插件：${manifests} 个 plugin.json`)

if (failed > 0) {
  console.log(`\n${failed} 处图标名画不出来：要么改声明，要么在 Icon.tsx 里补上这个图形`)
  process.exit(1)
}
console.log('\n图标接线一致：所有声明的名字都画得出来')

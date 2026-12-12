// i18n parity, per layer. Three catalogs feed the product and each one had its own blind spot:
//
//   1. web/src/i18n/catalogs/*.ts  — flat `en` / `zhCN` maps
//   2. ihub/locales/*.py           — backend/CLI `EN` / `ZH` maps
//   3. tauri/src/i18n.rs           — shell tray/notification strings (match arms)
//
// "aligned" is not "complete": a missing key falls back to the source language. The declaration
// layer is covered here as well — every display string an adapter declares must be an `@key`
// (resolved from these catalogs), and a Chinese literal or an un-keyed prose string fails the run.
// That replaces the old `verify-i18n-display.py` + `TEXT_EN` map, which no longer exists.
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIR = join(ROOT, 'web', 'src', 'i18n', 'catalogs')
const PY_DIR = join(ROOT, 'ihub', 'locales')
const RUST = join(ROOT, 'tauri', 'src', 'i18n.rs')

let failed = 0
const fail = (msg) => {
  console.log(`FAIL  ${msg}`)
  failed++
}

// ---------------------------------------------------------------- web catalogs
{
  const KEY = /'([^']+)'\s*:/g
  const seen = new Map()
  globalThis.__backendKeys = seen
  for (const file of readdirSync(WEB_DIR).filter((f) => f.endsWith('.ts')).sort()) {
    const text = readFileSync(join(WEB_DIR, file), 'utf8')
    const enStart = text.indexOf('export const en')
    const zhStart = text.indexOf('export const zhCN')
    if (enStart < 0 || zhStart < 0) {
      fail(`${file}: missing en or zhCN export`)
      continue
    }
    const enKeys = new Set([...text.slice(enStart, zhStart).matchAll(KEY)].map((m) => m[1]))
    const zhKeys = new Set([...text.slice(zhStart).matchAll(KEY)].map((m) => m[1]))
    const missingZh = [...enKeys].filter((k) => !zhKeys.has(k))
    const missingEn = [...zhKeys].filter((k) => !enKeys.has(k))
    if (missingZh.length || missingEn.length) {
      fail(`${file}: en-only=${missingZh.slice(0, 5)} zh-only=${missingEn.slice(0, 5)}`)
    }
    for (const key of enKeys) {
      if (seen.has(key)) fail(`duplicate web key ${key} in ${file} and ${seen.get(key)}`)
      else seen.set(key, file)
    }
  }
  console.log(`PASS  web catalogs: ${seen.size} keys, en/zh parity, no duplicates`)
}

// ---------------------------------------------------------------- backend catalogs
{
  const PY_KEY = /^ {4}"([^"]+)":/gm
  const block = (text, marker, nextMarkers) => {
    const start = text.indexOf(marker)
    if (start < 0) return null
    const body = text.slice(start + marker.length)
    let end = body.length
    for (const m of nextMarkers) {
      const at = body.indexOf(m)
      if (at >= 0 && at < end) end = at
    }
    return [...body.slice(0, end).matchAll(PY_KEY)].map((m) => m[1])
  }
  const seen = new Map()
  globalThis.__backendKeys = seen
  for (const file of readdirSync(PY_DIR).filter((f) => f.endsWith('.py')).sort()) {
    if (file === '__init__.py') continue
    const text = readFileSync(join(PY_DIR, file), 'utf8')
    const en = block(text, 'EN = {', ['\nZH = {'])
    const zh = block(text, 'ZH = {', [])
    if (!en || !zh) {
      fail(`ihub/locales/${file}: missing EN or ZH map`)
      continue
    }
    const enSet = new Set(en)
    const zhSet = new Set(zh)
    const missingZh = [...enSet].filter((k) => !zhSet.has(k))
    const missingEn = [...zhSet].filter((k) => !enSet.has(k))
    if (missingZh.length || missingEn.length) {
      fail(`ihub/locales/${file}: en-only=${missingZh.slice(0, 5)} zh-only=${missingEn.slice(0, 5)}`)
    }
    for (const key of enSet) {
      if (seen.has(key)) fail(`duplicate backend key ${key} in ${file} and ${seen.get(key)}`)
      else seen.set(key, file)
    }
  }
  console.log(`PASS  backend catalogs: ${seen.size} keys, EN/ZH parity, no duplicate keys`)
}

// ---------------------------------------------------------------- shell (Rust) catalog
{
  const text = readFileSync(RUST, 'utf8')
  const en = new Set()
  const fallback = new Set()
  for (const m of text.matchAll(/\((Lang::En|_),\s*"([^"]+)"\)\s*=>/g)) {
    ;(m[1] === 'Lang::En' ? en : fallback).add(m[2])
  }
  const missingFallback = [...en].filter((k) => !fallback.has(k))
  const missingEn = [...fallback].filter((k) => !en.has(k))
  if (missingFallback.length || missingEn.length) {
    fail(`tauri/src/i18n.rs: en-only=${missingFallback.slice(0, 5)} zh-only=${missingEn.slice(0, 5)}`)
  } else {
    console.log(`PASS  shell catalog: ${en.size} keys, en/zh parity`)
  }
}

// ------------------------------------------------ declarations (adapters) vs catalogs
// The rule the plugin repository already enforces for plugins, applied to the core: a declaration that
// reaches the screen carries **a key**, never a literal. That is what keeps the catalogs honest —
// rewording a description cannot leave a stale translation behind, and a key nobody references is a
// dead entry that gets deleted here instead of rotting quietly.
{
  const FIELD = /"(?:name|title|description|status|help|label|tool_name)"\s*:\s*"([^"]*[\u4e00-\u9fff][^"]*)"/g
  const AT = /"@([\w.-]+)"/g
  const referenced = new Set()
  let literals = 0
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== '__pycache__') walk(full)
        continue
      }
      if (!entry.name.endsWith('.py')) continue
      if (full.startsWith(join(ROOT, 'ihub', 'locales'))) continue // catalogs hold text, not declarations
      const text = readFileSync(full, 'utf8')
      // docstrings carry examples; strip them so an illustration is not reported as a declaration
      const code = text
        .replace(/("""|\'\'\')(?:[\s\S]*?)\1/g, '')
        .replace(/^\s*#.*$/gm, '')
      for (const m of code.matchAll(AT)) referenced.add(m[1])
      for (const m of code.matchAll(FIELD)) {
        literals += 1
        if (literals <= 5) fail(`${full.replace(ROOT + '/', '')}: declaration still in Chinese: ${m[1].slice(0, 30)}`)
      }
    }
  }
  walk(join(ROOT, 'ihub'))

  // keys that only declarations use: every one must be referenced by an `@key` somewhere
  const shared = [...referenced]
  const missing = []
  for (const file of readdirSync(PY_DIR).filter((f) => f.endsWith('.py')).sort()) {
    const text = readFileSync(join(PY_DIR, file), 'utf8')
    for (const m of text.matchAll(/^ {4}"(tools\.[\w.-]+|labels\.[\w.-]+|settings\.hotkey\.[\w.-]+)":/gm)) {
      if (!shared.includes(m[1])) missing.push(`${file}:${m[1]}`)
    }
  }
  if (missing.length) fail(`catalog keys nothing references: ${missing.slice(0, 5).join(', ')}`)
  const defined = globalThis.__backendKeys ?? new Map()
  const undefinedKeys = [...referenced].filter((k) => !defined.has(k))
  if (undefinedKeys.length) {
    fail(`@key with no catalog entry: ${undefinedKeys.slice(0, 5).join(', ')}`)
  }
  // English prose counts too: a Chinese user reading English CLI help is the same bug as untranslated
  // Chinese, just in the other direction. Anything that is prose (contains a space) must be a key.
  const PROSE = /"(?:name|title|description|status|help|label|tool_name)"\s*:\s*"([^"@][^"]*)"/g
  let prose = 0
  const proseFiles = new Set()
  const walk2 = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== '__pycache__' && entry.name !== 'locales') walk2(full)
        continue
      }
      if (!entry.name.endsWith('.py')) continue
      const text = readFileSync(full, 'utf8').replace(/("""|\'\'\')(?:[\s\S]*?)\1/g, '')
      for (const m of text.matchAll(PROSE)) {
        if (m[1].includes(' ')) {
          prose += 1
          proseFiles.add(entry.name)
        }
      }
    }
  }
  walk2(join(ROOT, 'ihub'))
  if (prose > 0) {
    fail(`${prose} English prose literal(s) still un-keyed in ${[...proseFiles].sort().join(', ')}`)
  }
  console.log(
    `PASS  declarations: ${referenced.size} @keys referenced, ${literals} Chinese literal(s) left, ` +
      `${prose} prose literal(s) un-keyed`,
  )
}

console.log(failed === 0 ? 'PASS  i18n: all layers aligned' : `FAIL  ${failed} issue(s)`)
process.exit(failed === 0 ? 0 : 1)

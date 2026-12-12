// 前端调后端的「地址纪律」静态检查（不需要后端、不需要浏览器）：
//   cd web && node verify-api-origin.mjs
//
// 为什么需要它：桌面包里的窗口加载的是打进 App 的前端（`frontendDist`），页面 origin 是
// `tauri://localhost`，后端在固定的 8790 口。此时相对的 `fetch('/api/...')` 打不到后端——
// 更糟的是壳的 asset 协议不返回 404，而是回退到 `index.html` 且**状态码 200**，于是调用方解析
// JSON 失败，界面把失败报成「HTTP 200」（真实事故：设置页点「卸载」装着的插件，插件纹丝不动，
// 后端日志里连一个 POST 都没有）。浏览器模式（后端同源）看不出这个问题，所以只能静态守。
//
// 规则：所有后端路径必须经 `getBaseUrl()` / `apiUrl()`（见 src/backendUrl.ts）拼成绝对地址，
// 也就是走 `api.ts` 的 `request()`；直接写相对路径的 fetch / EventSource / WebSocket / iframe src 都算违规。

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), 'src')
// <iframe src> 允许程序内变量，但字面量必须是绝对路径（apiUrl(...)）或外部地址
const PATTERNS = [
  { re: /\bfetch\(\s*[`'"]\/api/, what: 'fetch 用了相对 /api 路径' },
  { re: /\bfetch\(\s*[`'"]\/capsules/, what: 'fetch 用了相对 /capsules 路径' },
  { re: /new\s+EventSource\(\s*[`'"]\//, what: 'EventSource 用了相对路径' },
  { re: /new\s+WebSocket\(\s*[`'"]\//, what: 'WebSocket 用了相对路径' },
  { re: /src=\{?[`'"]\/api/, what: 'iframe/img src 用了相对 /api 路径' },
  { re: /window\.open\(\s*[`'"]\/api/, what: 'window.open 用了相对 /api 路径' },
]

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...walk(path))
    else if (/\.(ts|tsx)$/.test(name)) out.push(path)
  }
  return out
}

const hits = []
for (const file of walk(ROOT)) {
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.forEach((line, i) => {
    const trimmed = line.trim()
    // 注释里写着「相对 /api 会被壳回成 200」也要能过关，所以跳过纯注释行
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
    for (const { re, what } of PATTERNS) {
      if (re.test(line)) hits.push(`${relative(process.cwd(), file)}:${i + 1}  ${what}`)
    }
  })
}

if (hits.length) {
  console.error('FAIL 前端存在相对的后端地址（桌面壳里会变成 index.html + HTTP 200）：')
  for (const hit of hits) console.error('  ' + hit)
  console.error('改成 api.ts 里的 request()，或用 backendUrl.ts 的 apiUrl()/getBaseUrl() 拼绝对地址。')
  process.exit(1)
}
console.log('PASS 前端所有后端调用都是绝对地址（桌面壳 origin ≠ 后端 origin）')

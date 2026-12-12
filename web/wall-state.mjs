// 墙配置的「快照 / 压回默认 / 还原」——给验收脚本用的小工具。
//
// 背景：墙的布局与外观现在存在**文件**里（~/.ihub/wall.yaml + wall.layout.json，见
// docs/config.md 的 Wall 一节），所以「每次跑都是一个新浏览器 profile，所以墙是干净的」这条老前提
// 不成立了：上一轮拖出来的图标文件夹、改大的格子都会跟着下一轮跑。要确定的起点就自己压回默认，
// 跑完再把手改过的原文放回去（脚本常跑在真实配置根上）。
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

/**
 * 出厂基线（`DEFAULT_PREFS` 的线上写法）。
 *
 * `pageRows: 12` 是给验收用的：断言基本都建立在「一页就是一个分组」上（一个分组里拖卡、数卡、
 * 找卡）。保持 `auto`（按窗口算，手机上只有 5 行）会让分组被拆到好几页，那些断言就变成在测
 * 分页策略而不是在测墙本身。
 */
export const DEFAULT_WALL = {
  theme: 'dark',
  skin: 'ihub',
  packing: 'compact',
  pageMode: 'fixed',
  pageNav: 'bottom',
  pageRows: 12,
  sizes: {},
  hidden: [],
  layout: {},
  folders: [],
  regions: [],
}

const apiBase = (url) => url.replace(/\/?$/, '/')

/**
 * 记下当前配置（两个文件的原文 + 合并后的 config）。
 * `config` 为 null 表示后端连不上 —— 此时所有写操作都会安静跳过。
 */
export async function snapshotWall(url) {
  const api = apiBase(url)
  const meta = await fetch(`${api}api/dashboard/wall`)
    .then((r) => r.json())
    .catch(() => null)
  const yaml = meta?.paths?.yaml ?? ''
  const layout = meta?.paths?.layout ?? ''
  return {
    api,
    yaml,
    layout,
    yamlText: yaml && existsSync(yaml) ? readFileSync(yaml, 'utf8') : '',
    layoutText: layout && existsSync(layout) ? readFileSync(layout, 'utf8') : null,
    config: meta?.config ?? null,
  }
}

/** 在快照里记下的那份配置上覆盖若干字段（只改传进来的键） */
export async function patchWall(snap, patch) {
  if (!snap.config) return
  await fetch(`${snap.api}api/dashboard/wall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config: { ...snap.config, ...patch } }),
  }).catch(() => null)
}

/** 压回出厂基线：断言需要一个确定的起点（没有上一轮的文件夹、没有改大的格子） */
export async function resetWall(snap) {
  await patchWall(snap, DEFAULT_WALL)
}

/**
 * 把快照里的两个文件原样放回去（跑到一半失败也要调用）。
 *
 * 顺序很关键：**先**把快照里的配置 POST 回后端，**再**写文件。只写文件是不够的 —— 跑验收时墙本身
 * 是开着的，它的 3 秒轮询会读到「重置后」的配置，然后被自适应高度之类的写入再落盘一次，把刚写回去的
 * 文件又覆盖掉（实测：恢复完 layout 又变成空的）。
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Restore, then **verify** it stuck: the acceptance scripts run next to a live app, whose poller adopts
 * whatever the test wrote (the reset) and whose own save can land after ours. One POST is therefore not
 * enough — retry until the backend reports the snapshot's shape back (bounded, so a genuinely broken
 * restore still terminates).
 */
async function restoreUntilStable(snap) {
  // Compare the **whole** shape, coordinates included. The first version only compared the number of
  // layout entries plus the page list, so a restore that left 21 coordinates and a group width changed
  // still counted as "stable" — the suite reported success and the user's wall kept the test's edits.
  const shape = (config) =>
    JSON.stringify({
      pages: config?.pages ?? [],
      pageMode: config?.pageMode ?? '',
      pageRows: config?.pageRows ?? 0,
      packing: config?.packing ?? '',
      sizes: config?.sizes ?? {},
      hidden: config?.hidden ?? [],
      folders: config?.folders ?? [],
      regions: config?.regions ?? [],
      groups: config?.groups ?? {},
      layout: Object.entries(config?.layout ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    })
  const want = snap.config ? shape(snap.config) : null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (snap.config) {
      await fetch(`${snap.api}api/dashboard/wall`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: snap.config }),
      }).catch(() => null)
    }
    await sleep(700)
    if (!want) return
    const now = await fetch(`${snap.api}api/dashboard/wall`)
      .then((r) => r.json())
      .then((d) => d?.config)
      .catch(() => null)
    if (now && shape(now) === want) return
  }
}


export async function restoreWall(snap, page = null) {
  if (snap.config && page) {
    // 还原必须从**页面里**做，并且让页面先跟上：App 在 `pagehide` 时会把当前 prefs 用 keepalive 再发
    // 一次（那是给真用户关窗口用的），只在 node 侧 POST 的话，紧接着关页面就会把「重置态」盖回来
    // （实测：每次 smoke 跑完 layout 都变成空的）。
    await page
      .evaluate(async (config) => {
        await fetch('/api/dashboard/wall', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ config }),
        })
      }, snap.config)
      .catch(() => null)
    await page.reload({ waitUntil: 'networkidle' }).catch(() => null)
  }
  try {
    if (snap.yaml && snap.yamlText) writeFileSync(snap.yaml, snap.yamlText)
    if (snap.layout) {
      if (snap.layoutText === null) rmSync(snap.layout, { force: true })
      else writeFileSync(snap.layout, snap.layoutText)
    }
  } catch {
    /* 配置根不可写（后端在别的机器上）：不因为还原失败再抛一次 */
  }
  await restoreUntilStable(snap)
}

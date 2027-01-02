// Hand-drawn icons (Lucide style: 24 grid / 1.75 stroke / round caps and joins). No icon library, no CDN.
//
// Why not emoji: an emoji is a color bitmap glyph, so size, optical weight and baseline come from
// the font — 📖 and 🗄️ in one row can differ 2× visually and look dirty on light backgrounds;
// screen readers also read them literally ("book", "floppy") and glyphs change per platform.
// Every UI icon goes through here and is colored with currentColor.
//
// Usage: <Icon name="zdic" /> (size comes from CSS 1em / font-size, 1em by default).
import type { SVGProps } from 'react'

export type IconName =
  // view / navigation
  | 'search'
  | 'settings'
  | 'home'
  | 'grid'
  | 'chevronLeft'
  | 'chevronRight'
  | 'close'
  | 'check'
  | 'pin'
  | 'pinOff'
  | 'star'
  | 'refresh'
  | 'edit'
  | 'palette'
  | 'library'
  | 'drag'
  | 'resize'
  | 'trash'
  | 'external'
  | 'warning'
  | 'info'
  | 'plus'
  | 'keyboard'
  | 'plugin'
  | 'capsule'
  | 'tray'
  | 'folder'
  | 'link'
  | 'more'
  | 'arrowUpRight'
  | 'globe'
  | 'eyeOff'
  | 'shield'
  | 'terminal'
  | 'sidebar'
  | 'sun'
  | 'moon'
  // tools (one-to-one with each adapter's TOOL_META.icon, see web/src/icons.ts)
  | 'dashboard'
  | 'clipboard'
  | 'copy'
  | 'zdic'
  | 'memos'
  // rclone 是 marketplace 插件（不是核心工具），但插件的 plugin.json 仍声明 icon: "rclone"：
  // 图形从表里删掉就会静默回落成通用插件图（实测：装上 rclone 后侧栏是插头）。名字是契约。
  | 'rclone'
  | 'gemini'

  | 'checkList'
  | 'stethoscope'
  | 'activity'
  | 'server'
  | 'bookmark'
  | 'bot'
  | 'sync'
  | 'broom'
  | 'rss'
  | 'chevron'
  | 'music'
  | 'file'
  | 'stickyNote'
  | 'image'
  | 'chartLine'
  | 'network'
  | 'gitBranch'
  | 'topology'
  | 'coins'
  | 'braces'

type Paths = readonly string[]

const PATHS: Record<IconName, Paths> = {
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4.2-4.2'],
  settings: [
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6h.09A1.65 1.65 0 0 0 10 3.09V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ],
  home: ['M4 10.5 12 4l8 6.5', 'M6.5 9v10a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9', 'M10 20v-5h4v5'],
  grid: [
    'M4 4h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
    'M14 4h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
    'M4 14h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z',
    'M14 14h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z',
  ],
  sidebar: ['M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M9 4v16'],
  sun: [
    'M12 3v2',
    'M12 19v2',
    'M4.22 4.22l1.42 1.42',
    'M18.36 18.36l1.42 1.42',
    'M3 12h2',
    'M19 12h2',
    'M4.22 19.78l1.42-1.42',
    'M18.36 5.64l1.42-1.42',
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  ],
  moon: ['M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z'],
  chevronLeft: ['M14.5 5.5 8 12l6.5 6.5'],
  chevronRight: ['M9.5 5.5 16 12l-6.5 6.5'],
  close: ['M6 6l12 12', 'M18 6 6 18'],
  check: ['M4.5 12.5 9.5 17.5 19.5 7'],
  pin: ['M9 3h6', 'M12 3v8', 'M7 20h10', 'M12 11c-2.5 0-4 1.6-4 3.6 0 1.5.8 2.6 2 3.4V20h4v-2c1.2-.8 2-1.9 2-3.4 0-2-1.5-3.6-4-3.6z'],
  star: ['M12 3.4l2.6 5.4 5.9.9-4.3 4.2 1 5.9L12 17l-5.2 2.8 1-5.9-4.3-4.2 5.9-.9L12 3.4z'],
  pinOff: ['M9 3h6', 'M12 3v8', 'M7 20h10', 'M4 4l16 16'],
  refresh: ['M20 11a8 8 0 1 0-2.3 6.2', 'M20 5v6h-6'],
  edit: ['M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17v3z', 'M14.5 6.5l3 3'],
  palette: [
    'M12 3a9 9 0 0 0 0 18c1.1 0 1.8-.7 1.8-1.7 0-.6-.2-1-.6-1.4-.4-.4-.6-.8-.6-1.3 0-1 .8-1.8 1.8-1.8H16a5 5 0 0 0 5-5C21 6 17 3 12 3z',
    'M7.5 11.5h.01',
    'M10 8h.01',
    'M14 7.5h.01',
  ],
  library: ['M4 6h3v14H4z', 'M10 6h3v14h-3z', 'M16.2 6.7l2.9-.6 2.1 13.2-2.9.6z'],
  drag: ['M9 6h.01', 'M15 6h.01', 'M9 12h.01', 'M15 12h.01', 'M9 18h.01', 'M15 18h.01'],
  // RSS: fan of arcs plus a dot (Lucide rss geometry; the dot is drawn with a round linecap)
  rss: ['M4 11a9 9 0 0 1 9 9', 'M4 4a16 16 0 0 1 16 16', 'M5 19h.01'],
  // 折叠/展开用同一个箭头，靠 CSS 旋转 90°（组收起时朝右）
  chevron: ['M6 9l6 6 6-6'],
  // Free resize: two outward arrows at the bottom-right corner (Lucide maximize-2 geometry)
  resize: ['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'],
  trash: ['M4 7h16', 'M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2', 'M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12', 'M10 11v5', 'M14 11v5'],
  external: ['M14 4h6v6', 'M20 4l-8 8', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  warning: ['M12 4 3 19h18L12 4z', 'M12 10v4', 'M12 17h.01'],
  info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
  plus: ['M12 5v14', 'M5 12h14'],
  keyboard: ['M3 7.5A1.5 1.5 0 0 1 4.5 6h15A1.5 1.5 0 0 1 21 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 16.5z', 'M7 10h.01', 'M11 10h.01', 'M15 10h.01', 'M8 14h8'],
  plugin: ['M9 3v4', 'M15 3v4', 'M6 7h12v5a6 6 0 0 1-12 0z', 'M12 18v3'],
  capsule: ['M10.5 3.5 3.5 10.5a3.5 3.5 0 0 0 5 5l7-7a3.5 3.5 0 0 0-5-5z', 'M7 7l7 7'],
  tray: ['M4 13h4l1.5 3h5L16 13h4', 'M4 13 6.5 5h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z'],
  folder: ['M3 7a1 1 0 0 1 1-1h5l2 2.5h8a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z'],
  link: ['M10 13.5a3.5 3.5 0 0 0 5 0l2.5-2.5a3.5 3.5 0 0 0-5-5L11 7.5', 'M14 10.5a3.5 3.5 0 0 0-5 0L6.5 13a3.5 3.5 0 0 0 5 5l1.5-1.5'],
  more: ['M6 12h.01', 'M12 12h.01', 'M18 12h.01'],
  arrowUpRight: ['M7 17 17 7', 'M9 7h8v8'],
  globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3.5 12h17', 'M12 3c2.5 2.6 3.8 5.6 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z'],
  eyeOff: ['M4 4l16 16', 'M10.6 5.2A9.6 9.6 0 0 1 12 5c5 0 9 7 9 7a17 17 0 0 1-3.2 3.9', 'M6.6 7.4A17.6 17.6 0 0 0 3 12s4 7 9 7a9.5 9.5 0 0 0 4.2-1', 'M9.8 9.9a3 3 0 0 0 4.2 4.2'],
  shield: ['M12 3l7 3v5.5c0 4-3 7.4-7 9.5-4-2.1-7-5.5-7-9.5V6z', 'M9 12l2 2 4-4'],
  terminal: ['M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z', 'M7.5 10.5 10 13l-2.5 2.5', 'M13 15.5h4'],
  dashboard: ['M4 4h7v6H4z', 'M4 14h7v6H4z', 'M15 4h5v10h-5z', 'M15 18h5v2h-5z'],
  clipboard: [
    'M9 4h6a1 1 0 0 1 1 1v2H8V5a1 1 0 0 1 1-1z',
    'M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2',
    'M9 12h6',
    'M9 16h4',
  ],
  copy: [
    'M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1z',
    'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
  ],
  zdic: ['M4 5.5A1.5 1.5 0 0 1 5.5 4H11v16H5.5A1.5 1.5 0 0 1 4 18.5z', 'M20 5.5A1.5 1.5 0 0 0 18.5 4H13v16h5.5a1.5 1.5 0 0 0 1.5-1.5z', 'M7 8h1.5', 'M7 11h1.5'],
  memos: ['M5 4h10l4 4v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M14 4v4h4', 'M8 12h8', 'M8 16h5'],
  // rclone（磁盘 / 挂载）: a drive body with a light and a slot — kept for the marketplace plugin
  rclone: ['M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z', 'M4 10h16', 'M7.5 13h.01', 'M7.5 16h.01'],
  gemini: ['M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z'],
  checkList: ['M4 6.5 6 8.5 9.5 5', 'M4 17.5l2 2 3.5-3.5', 'M13 7h7', 'M13 18h7'],
  stethoscope: ['M6 4v6a4 4 0 0 0 8 0V4', 'M10 14v3a4 4 0 0 0 8 0v-1.2', 'M18 8.5h.01'],
  // Machine health: one heartbeat polyline (the vitals panel and its cards). Deliberately not a second
  // stethoscope — it sat next to 服务 with the same glyph, which read as the same tool twice.
  activity: ['M3.5 12h3.2l2.3-6 3.4 12 2.4-6h5.7'],
  // Services: two rack units with a status light each (the 服务 panel, its cards and the `svc.` cells)
  server: [
    'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v3A1.5 1.5 0 0 1 18.5 10h-13A1.5 1.5 0 0 1 4 8.5z',
    'M4 15.5A1.5 1.5 0 0 1 5.5 14h13a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z',
    'M7.5 7h.01',
    'M7.5 17h.01',
  ],
  // Bookmarks: a ribbon with the classic notch (书签 — saved links, not a chain)
  bookmark: ['M18.5 21 12 16.5 5.5 21V5.5A1.5 1.5 0 0 1 7 4h10a1.5 1.5 0 0 1 1.5 1.5z'],
  // Agents / assistants: a robot head with an antenna
  bot: [
    'M12 6V3.5',
    'M4.5 8.5A2.5 2.5 0 0 1 7 6h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 18H7a2.5 2.5 0 0 1-2.5-2.5z',
    'M9.5 11h.01',
    'M14.5 11h.01',
    'M9.5 14.5h5',
  ],
  sync: ['M20 12a8 8 0 0 1-13.7 5.6', 'M4 12a8 8 0 0 1 13.7-5.6', 'M4 19v-4h4', 'M20 5v4h-4'],
  broom: ['M14 4l6 6', 'M9.5 12.5l2 2', 'M12 10.5 13.5 9l4 4-6.5 6.5-3-3z', 'M8 14l-4 6 6-4'],
  music: ['M9 18V5l12-2v13', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z', 'M21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'],
  file: ['M6 4h8l4 4v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M14 4v4h4'],
  stickyNote: ['M5 4h14a1 1 0 0 1 1 1v10l-5 5H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'M15 20v-4a1 1 0 0 1 1-1h4'],
  image: [
    'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z',
    'M9 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z',
    'M20 15.5l-4.5-4.5L7 19.5',
  ],
  chartLine: ['M4 4v16h16', 'M7.5 15l4-4 3 3 5-6'],
  network: [
    'M12 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    'M6 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    'M18 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    'M12 6v5',
    'M12 11l-4.8 5.2',
    'M12 11l4.8 5.2',
  ],
  gitBranch: [
    'M7 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    'M17 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    'M7 22a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    'M7 6v12',
    'M17 8c0 5-3 6-10 6',
  ],
  topology: [
    'M9 4h6v5H9z',
    'M3.5 15h6v5h-6z',
    'M14.5 15h6v5h-6z',
    'M12 9v3',
    'M6.5 15v-3h11v3',
  ],
  coins: [
    'M9 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10z',
    'M15 22a5 5 0 1 0 0-10 5 5 0 0 0 0 10z',
    'M9 5.5v3',
    'M15 15.5v3',
  ],
  braces: [
    'M8.5 5C6.8 5 6 5.9 6 7.5v2.2C6 11 5.2 12 4 12c1.2 0 2 1 2 2.3v2.2C6 18.1 6.8 19 8.5 19',
    'M15.5 5c1.7 0 2.5.9 2.5 2.5v2.2c0 1.3.8 2.3 2 2.3-1.2 0-2 1-2 2.3v2.2c0 1.6-.8 2.5-2.5 2.5',
  ],
}

/**
 * Every drawn icon name, **derived from the paths** — the single source of truth.
 *
 * This exists because the alternative (a hand-kept whitelist next to the renderer) silently rots: a
 * name that is drawn but missing from the list falls back to the generic plug, so a plugin declaring
 * `globe` or `arrowUpRight` showed the same glyph as one declaring nothing at all. `ToolIcon` resolves
 * declared names against this set, and `scripts/verify-icons.mjs` asserts every icon this repo declares
 * is in it.
 */
export const ICON_NAMES = Object.keys(PATHS) as IconName[]

/** Membership test for a declared name (`resolveIcon`); built once, not per render */
export const ICON_NAME_SET: ReadonlySet<string> = new Set<string>(ICON_NAMES)

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {  name: IconName
  /** Visual size (px); defaults to 1em so it follows the font size */
  size?: number | string
  /** Stroke weight: on a 24 grid, 1.75 is the step that matches 13px text in weight */
  strokeWidth?: number
  /** Accessible name; without one the icon is treated as decorative (aria-hidden) */
  label?: string
}

export function Icon({ name, size = '1em', strokeWidth = 1.75, label, ...rest }: IconProps) {
  const paths = PATHS[name] ?? PATHS.info
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      {...rest}
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

export default Icon

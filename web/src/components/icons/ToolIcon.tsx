// Renders a tool/plugin/capsule icon: a known drawn-icon name, an image (data: / https: / relative /plugins/... URL),
// or a short text label (an emoji such as 📄, or a couple of CJK characters).
//
// Why the text kind exists: a capsule's **declared** icon (the `capsules.json` overlay, Settings →
// capsules) is cheapest as an emoji, while a scraped `<link rel=icon>` or plugin `app_icon` is an image.
// Rendering the emoji as `<img src="📄">` fails silently, so the value is classified once here and every
// surface (launcher, wall, settings list) draws the same thing.
import { useState } from 'react'
import { apiUrl } from '../../backendUrl'
import { Icon, ICON_NAME_SET, type IconName } from './Icon'

/**
 * Known drawn names, taken from the icon registry itself — never a second hand-kept list.
 */
const NAMES = ICON_NAME_SET

export type ResolvedIcon =
  | { kind: 'name'; name: IconName }
  | { kind: 'image'; src: string }
  | { kind: 'text'; text: string }

const IMAGE_URL_RE = /^(data:|https?:|\/|\.\/)/

/** Non-ASCII + short = a label/emoji. ASCII stays a name (so an unknown ASCII name still falls back). */
function isTextLabel(value: string): boolean {
  return value.length <= 16 && /[^\x00-\x7f]/.test(value) && !IMAGE_URL_RE.test(value)
}

export function resolveIcon(raw: string | undefined | null, fallback: IconName = 'info'): ResolvedIcon {
  const value = (raw ?? '').trim()
  if (!value) return { kind: 'name', name: fallback }
  if (NAMES.has(value)) return { kind: 'name', name: value as IconName }
  if (IMAGE_URL_RE.test(value)) {
    const src = value.startsWith('/plugins/') || value.startsWith('/api/') ? apiUrl(value) : value
    return { kind: 'image', src }
  }
  if (isTextLabel(value)) return { kind: 'text', text: value }
  return { kind: 'name', name: fallback }
}

/** True when `raw` resolves to a full-bleed image asset (e.g. plugin `app_icon` or capsule favicon). */
export function isImageIcon(raw: string | undefined | null): boolean {
  return resolveIcon(raw).kind === 'image'
}

export function ToolIcon({
  icon,
  fallback = 'info',
  size = '1em',
  className,
}: {
  icon?: string | null
  fallback?: IconName
  size?: number | string
  className?: string
}) {
  // A broken image URL (a stale https: icon, a truncated data: string) falls back to the glyph
  // instead of leaving the browser's broken-image box behind.
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const resolved = resolveIcon(icon, fallback)
  if (resolved.kind === 'image') {
    if (failedSrc === resolved.src) return <Icon name={fallback} size={size} className={className} />
    return (
      <img
        src={resolved.src}
        alt=""
        aria-hidden="true"
        className={className ?? 'tool-icon-img'}
        onError={() => setFailedSrc(resolved.src)}
      />
    )
  }
  if (resolved.kind === 'text') {
    return (
      <span
        className={className ?? 'tool-icon-text'}
        aria-hidden="true"
        style={{ fontSize: typeof size === 'number' ? `${size}px` : size, lineHeight: 1 }}
      >
        {resolved.text}
      </span>
    )
  }
  return <Icon name={resolved.name} size={size} className={className} />
}

export default ToolIcon

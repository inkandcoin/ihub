// Shared host -> plugin theme token bridge.
// Plugins live in cross-origin iframes so host CSS custom properties do not cascade into them.
// Sending computed `--ink-*` values lets opt-in plugin panels share the active skin's palette.

export const THEME_TOKEN_NAMES = [
  '--ink-0',
  '--ink-1',
  '--ink-2',
  '--ink-3',
  '--ink-4',
  '--ink-line',
  '--ink-line-strong',
  '--ink-text',
  '--ink-text-2',
  '--ink-text-3',
  '--ink-accent',
  '--ink-accent-strong',
  '--ink-accent-solid',
  '--ink-accent-quiet',
  '--ink-accent-text',
  '--ink-accent-on',
  '--ink-ok-text',
  '--ink-warn-text',
  '--ink-warn-quiet',
  '--ink-danger-text',
  '--ink-danger-quiet',
] as const

export function pickThemeTokens(getVar: (name: string) => string): Record<string, string> {
  const tokens: Record<string, string> = {}
  for (const name of THEME_TOKEN_NAMES) {
    const v = getVar(name).trim()
    if (v) tokens[name] = v
  }
  return tokens
}

export function buildThemeMessage(theme: string, skin?: string) {
  const docTheme = typeof document !== 'undefined' ? document.documentElement.dataset.theme : ''
  const docSkin = typeof document !== 'undefined' ? document.documentElement.dataset.skin : ''
  const effectiveTheme = theme === 'light' || theme === 'dark' ? theme : docTheme === 'light' ? 'light' : 'dark'
  const effectiveSkin = skin || docSkin || ''
  const tokens =
    typeof window !== 'undefined' && typeof getComputedStyle === 'function'
      ? pickThemeTokens((name) => getComputedStyle(document.documentElement).getPropertyValue(name))
      : {}
  return {
    type: 'ihub:theme' as const,
    theme: effectiveTheme,
    ...(effectiveSkin ? { skin: effectiveSkin } : {}),
    tokens,
  }
}

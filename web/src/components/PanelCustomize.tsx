import { useEffect, useRef, type CSSProperties } from 'react'
import { useI18n } from '../i18n'
import { Icon } from './icons/Icon'
import { SKINS } from '../panelPrefs'
import type {
  PackingMode,
  PageLabelMode,
  PageMode,
  PageNav,
  PageNavAlign,
  PanelPrefs,
  ThemeMode,
  ThemeSkin,
} from '../panelPrefs'

/**
 * Wall-header "Customize" popover: global items only — light/dark, palette, packing mode, paging.
 *
 * Deliberately no per-cell list. Whether a widget is on the desktop and how big a cell is both
 * already have a direct entry point (edit mode), and duplicating them here gave the same state
 * three different controls — users could not tell which one to trust. What to use instead:
 *
 * | Capability | Only entry point | Why not here |
 * | --- | --- | --- |
 * | on/off the desktop | edit mode: × on the wall / click in the component library | that is an action on the visible thing, not a setting |
 * | cell size | edit mode: ⤢ size tile / drag the corner | scale is judged on the wall; picking "md 6×2" from a list is abstract |
 * | light/dark, palette, compact/free | here | affects the whole look, no second entry point |
 *
 * Prefs are the wall's **config files** (`~/.ihub/wall.yaml` + `wall.layout.json`, see
 * `_wall_config.py`): App.tsx owns the state (the theme goes on html[data-theme]) and mirrors it there,
 * so a hand edit of the file and a click in this popover edit the same thing.
 */

const THEME_OPTIONS: { value: ThemeMode; labelKey: string }[] = [
  { value: 'dark', labelKey: 'dashboard.customize.theme.dark' },
  { value: 'light', labelKey: 'dashboard.customize.theme.light' },
]

/** Palette order + i18n keys; the colours themselves live in theme-skins.css (`data-skin-swatch`) */
const SKIN_LABEL_KEYS: Record<ThemeSkin, string> = {
  ihub: 'dashboard.customize.skin.ihub',
  moss: 'dashboard.customize.skin.moss',
  cyber: 'dashboard.customize.skin.cyber',
  sublucis: 'dashboard.customize.skin.sublucis',
  vermilion: 'dashboard.customize.skin.vermilion',
}

const PACKING_OPTIONS: { value: PackingMode; labelKey: string; hintKey: string }[] = [
  {
    value: 'compact',
    labelKey: 'dashboard.customize.packing.compact',
    hintKey: 'dashboard.customize.packing.compactHint',
  },
  {
    value: 'free',
    labelKey: 'dashboard.customize.packing.free',
    hintKey: 'dashboard.customize.packing.freeHint',
  },
]

export interface PanelCustomizeProps {
  prefs: PanelPrefs
  onTheme: (theme: ThemeMode) => void
  /** Palette on top of the mode: 苔绿 / 赛博朋克 / 潜影 / 朱砂 */
  onSkin: (skin: ThemeSkin) => void
  /** Packing mode (compact / free) */
  onPacking: (packing: PackingMode) => void
  /** Paging: phone home screen (fixed capacity) or long scrollable pages */
  onPageMode: (mode: PageMode) => void
  onPageNav: (nav: PageNav) => void
  onPageNavAlign: (align: PageNavAlign) => void
  onPageLabel: (label: PageLabelMode) => void
  /** Rows per page when fixed; 0 = as many as the window fits */
  onPageRows: (rows: number) => void
  onReset?: () => void
  onClose?: () => void
  /** Render inline inside the edit drawer instead of as a floating popover */
  embedded?: boolean
  /** Absolute path of the YAML half (`~/.ihub/wall.yaml`) */
  configPath?: string
}

const PAGE_MODE_OPTIONS: { value: PageMode; labelKey: string; hintKey: string }[] = [
  { value: 'fixed', labelKey: 'dashboard.customize.pageMode.fixed',
    hintKey: 'dashboard.customize.pageMode.fixedHint' },
  { value: 'free', labelKey: 'dashboard.customize.pageMode.free',
    hintKey: 'dashboard.customize.pageMode.freeHint' },
]

const PAGE_NAV_OPTIONS: { value: PageNav; labelKey: string }[] = [
  { value: 'top', labelKey: 'dashboard.customize.pageNav.top' },
  { value: 'bottom', labelKey: 'dashboard.customize.pageNav.bottom' },
]

const PAGE_NAV_ALIGN_OPTIONS: { value: PageNavAlign; labelKey: string }[] = [
  { value: 'center', labelKey: 'dashboard.customize.pageNavAlign.center' },
  { value: 'left', labelKey: 'dashboard.customize.pageNavAlign.left' },
]

const PAGE_LABEL_OPTIONS: { value: PageLabelMode; labelKey: string }[] = [
  { value: 'number', labelKey: 'dashboard.customize.pageLabel.number' },
  { value: 'name', labelKey: 'dashboard.customize.pageLabel.name' },
]

/** Page capacity choices: `auto` plus the useful pinned values (a page that fits 4 rows is the floor) */
const PAGE_ROW_OPTIONS = [0, 4, 5, 6, 7, 8, 9, 10, 11, 12]

export default function PanelCustomize({
  prefs,
  onTheme,
  onSkin,
  onPacking,
  onPageMode,
  onPageNav,
  onPageNavAlign,
  onPageLabel,
  onPageRows,
  onClose,
  embedded = false,
}: PanelCustomizeProps) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)

  // Close floating popover when clicking outside; embedded mode stays open for the duration of edit mode.
  useEffect(() => {
    if (embedded || !onClose) return
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null
      if (
        ref.current?.contains(el) ||
        el?.closest?.(
          '[data-pref-trigger],[data-edit-trigger],[data-library-trigger],[data-remove-handle],[data-size-menu]',
        )
      ) {
        return
      }
      onClose()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [embedded, onClose])

  // Shared row surface: background/border/text all use bento tokens — light theme overrides the tokens in theme-light.css, so it follows automatically
  const surface: CSSProperties = {
    background: 'var(--ink-2)',
    borderColor: 'var(--ink-line-strong)',
    color: 'var(--ink-text)',
    boxShadow: 'var(--shadow-2)',
  }

  const seg = (active: boolean): CSSProperties => ({
    background: active ? 'var(--ink-accent-quiet)' : 'transparent',
    borderColor: active ? 'var(--ink-accent)' : 'var(--ink-line)',
    color: active ? 'var(--ink-accent-text)' : 'var(--ink-text-2)',
    fontWeight: active ? 600 : 400,
  })

  return (
    <div
      ref={ref}
      data-pref-panel
      role={embedded ? undefined : 'dialog'}
      aria-label={t('dashboard.customize.aria')}
      className={
        embedded
          ? 'min-h-0 flex-1 overflow-auto p-3'
          : 'absolute right-0 top-full mt-2 w-[300px] rounded-[var(--radius-lg)] border p-3 z-50'
      }
      style={embedded ? undefined : surface}
    >
      {!embedded && (
        <div className="flex items-center justify-between mb-2.5">
          <span className="text-[13px] font-semibold">{t('dashboard.customize.title')}</span>
          {onClose && (
            <button
              onClick={onClose}
              className="ui-btn ui-btn--ghost ui-btn--icon ui-btn--sm"
              title={t('dashboard.customize.closeTooltip')}
              aria-label={t('common.close')}
            >
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      )}

      {/* Appearance: two steps, dark/light, written immediately */}
      <div className="flex items-center gap-2 mb-3">
        <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
          {t('dashboard.customize.appearance')}
        </span>
        {THEME_OPTIONS.map((opt) => {
          const active = prefs.theme === opt.value
          return (
            <button
              key={opt.value}
              data-pref-theme={opt.value}
              aria-pressed={active}
              onClick={() => onTheme(opt.value)}
              className="px-2.5 py-1 rounded-[var(--radius)] text-xs border transition-colors"
              style={seg(active)}
            >
              {t(opt.labelKey)}
            </button>
          )
        })}
      </div>

      {/* Palette on top of the mode: a chip per skin, the colour of each chip comes from
          theme-skins.css so a new skin never means editing this file's styles. */}
      <div className="flex items-center gap-2 mb-3" data-pref-skins>
        <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
          {t('dashboard.customize.skin')}
        </span>
        <div className="flex items-center gap-1.5">
          {SKINS.map((id) => {
            const active = (prefs.skin ?? 'ihub') === id
            return (
              <button
                key={id}
                type="button"
                data-pref-skin={id}
                aria-pressed={active}
                title={t(SKIN_LABEL_KEYS[id])}
                aria-label={t(SKIN_LABEL_KEYS[id])}
                onClick={() => onSkin(id)}
                /* inline-flex + items-center：色片是固定 18px 的方框，行内基线对齐会把它顶偏 */
                className="inline-flex items-center justify-center rounded-full transition-colors"
                style={{
                  padding: 2,
                  border: `1px solid ${active ? 'var(--ink-accent)' : 'transparent'}`,
                  background: active ? 'var(--ink-accent-quiet)' : 'transparent',
                }}
              >
                <span data-skin-swatch={id} aria-hidden="true" />
              </button>
            )
          })}
        </div>
      </div>

      {/* Packing: compact (RGL packs vertically) / free (no packing) */}
      <div className="flex items-center gap-2 mb-3">
        <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
          {t('dashboard.customize.packing')}
        </span>
        {PACKING_OPTIONS.map((opt) => {
          const active = (prefs.packing ?? 'compact') === opt.value
          return (
            <button
              key={opt.value}
              data-pref-packing={opt.value}
              aria-pressed={active}
              title={t(opt.hintKey)}
              onClick={() => onPacking(opt.value)}
              className="px-2.5 py-1 rounded-[var(--radius)] text-xs border transition-colors"
              style={seg(active)}
            >
              {t(opt.labelKey)}
            </button>
          )
        })}
      </div>

      {/* Paging: a page is the user's. `fixed` = a phone home screen (capacity, spills into the next
          page), `free` = the page grows and scrolls. The switcher keeps its place either way. */}
      <div className="flex items-center gap-2 mb-3">
        <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
          {t('dashboard.customize.pageMode')}
        </span>
        {PAGE_MODE_OPTIONS.map((opt) => {
          const active = (prefs.pageMode ?? 'fixed') === opt.value
          return (
            <button
              key={opt.value}
              data-pref-page-mode={opt.value}
              aria-pressed={active}
              title={t(opt.hintKey)}
              onClick={() => onPageMode(opt.value)}
              className="px-2.5 py-1 rounded-[var(--radius)] text-xs border transition-colors"
              style={seg(active)}
            >
              {t(opt.labelKey)}
            </button>
          )
        })}
      </div>

      {/* Rows per page (fixed mode only): `auto` follows the window, a number survives resizing */}
      {(prefs.pageMode ?? 'fixed') === 'fixed' && (
        <div className="flex items-center gap-2 mb-3">
          <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
            {t('dashboard.customize.pageRows')}
          </span>
          <select
            data-pref-page-rows
            value={String(prefs.pageRows ?? 0)}
            onChange={(e) => onPageRows(Number(e.target.value))}
            className="px-2 py-1 rounded-[var(--radius)] text-xs border bg-transparent"
            style={seg(false)}
            title={t('dashboard.customize.pageRowsHint')}
          >
            {PAGE_ROW_OPTIONS.map((rows) => (
              <option key={rows} value={rows}>
                {rows === 0 ? t('dashboard.customize.pageRowsAuto') : rows}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="flex items-center gap-2 mb-3">
        <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
          {t('dashboard.customize.pageNav')}
        </span>
        {PAGE_NAV_OPTIONS.map((opt) => {
          const active = (prefs.pageNav ?? 'bottom') === opt.value
          return (
            <button
              key={opt.value}
              data-pref-page-nav={opt.value}
              aria-pressed={active}
              onClick={() => onPageNav(opt.value)}
              className="px-2.5 py-1 rounded-[var(--radius)] text-xs border transition-colors"
              style={seg(active)}
            >
              {t(opt.labelKey)}
            </button>
          )
        })}
      </div>

      <div className="flex items-center gap-2 mb-3">
        <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
          {t('dashboard.customize.pageNavAlign')}
        </span>
        {PAGE_NAV_ALIGN_OPTIONS.map((opt) => {
          const active = (prefs.pageNavAlign ?? 'center') === opt.value
          return (
            <button
              key={opt.value}
              data-pref-page-nav-align={opt.value}
              aria-pressed={active}
              onClick={() => onPageNavAlign(opt.value)}
              className="px-2.5 py-1 rounded-[var(--radius)] text-xs border transition-colors"
              style={seg(active)}
            >
              {t(opt.labelKey)}
            </button>
          )
        })}
      </div>

      <div className="flex items-center gap-2 mb-3">
        <span className="text-[11px] text-[var(--ink-text-3)] w-14 shrink-0">
          {t('dashboard.customize.pageLabel')}
        </span>
        {PAGE_LABEL_OPTIONS.map((opt) => {
          const active = (prefs.pageLabel ?? 'number') === opt.value
          return (
            <button
              key={opt.value}
              data-pref-page-label={opt.value}
              aria-pressed={active}
              onClick={() => onPageLabel(opt.value)}
              className="px-2.5 py-1 rounded-[var(--radius)] text-xs border transition-colors"
              style={seg(active)}
            >
              {t(opt.labelKey)}
            </button>
          )
        })}
      </div>

      {/* Point the duplicate entries elsewhere, so users stop looking for hide/resize in this layer */}
      <div className="ui-meta leading-relaxed border-t border-[var(--ink-line)] pt-2.5">
        {t('dashboard.customize.hintPrefix')}
        <b className="font-normal text-[var(--ink-text-2)]">{t('dashboard.customize.hintBold')}</b>
        {t('dashboard.customize.hintSuffix')}
      </div>
    </div>
  )
}

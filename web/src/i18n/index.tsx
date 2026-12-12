import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'

import { apiUrl } from '../backendUrl'

export type Lang = 'en' | 'zh-CN'
type Catalog = Record<string, string>

type CatalogModule = {
  en?: Catalog
  zhCN?: Catalog
}

// Catalogs are split by feature so contributors can add keys without touching a giant file.
// Each file exports `en` (source language) and `zhCN` (translation).
//
// **Two tiers** (0.1.9): the copy the first paint needs (app chrome, launcher, wall, tool strings) is
// bundled eagerly; the settings screens carry more than half of all catalog text and only ever render
// behind `?view=settings`, so `settings.ts` / `settings-panels.ts` load on demand through
// `loadCatalogs()`. The settings view's `lazy()` loader in `App.tsx` awaits that **before mounting**, so
// no settings component can render a raw key; a late load also bumps a version the provider re-renders
// on, which keeps any other on-demand caller honest.
//
// Adding a feature: a new catalog file is eager by default (still one file, no registration). Only when
// its screen becomes a `lazy()` chunk does it move to `ON_DEMAND` and get an entry in the exclusion glob.
const EAGER_CATALOGS = import.meta.glob<CatalogModule>(
  ['./catalogs/*.ts', '!./catalogs/settings*.ts'],
  { eager: true },
)

/** Catalogs that are not in the first paint (name → loader); the screen pages call `loadCatalogs` */
const ON_DEMAND_CATALOGS: Record<string, () => Promise<CatalogModule>> = {
  settings: () => import('./catalogs/settings'),
  'settings-panels': () => import('./catalogs/settings-panels'),
}

const en: Catalog = {}
const zhCN: Catalog = {}

function absorb(mod: CatalogModule) {
  Object.assign(en, mod.en ?? {})
  Object.assign(zhCN, mod.zhCN ?? {})
}

for (const mod of Object.values(EAGER_CATALOGS)) absorb(mod)

const loadedCatalogs = new Set<string>()
const inFlight = new Map<string, Promise<void>>()
const catalogListeners = new Set<() => void>()

/** Subscribe to on-demand catalog loads; the provider uses it to re-render once a chunk arrives */
export function subscribeCatalogs(listener: () => void): () => void {
  catalogListeners.add(listener)
  return () => {
    catalogListeners.delete(listener)
  }
}

/**
 * Load on-demand catalogs by name. Idempotent and concurrent-safe: parallel callers share one import,
 * and a name that is not registered resolves as a no-op (a typo must not take a screen down).
 */
export async function loadCatalogs(...names: string[]): Promise<void> {
  const todo = names.filter((name) => !loadedCatalogs.has(name))
  if (todo.length === 0) return
  await Promise.all(
    todo.map(async (name) => {
      const load = ON_DEMAND_CATALOGS[name]
      if (!load) return
      let pending = inFlight.get(name)
      if (!pending) {
        pending = load().then((mod) => {
          absorb(mod)
          loadedCatalogs.add(name)
          inFlight.delete(name)
          for (const listener of catalogListeners) listener()
        })
        inFlight.set(name, pending)
      }
      return pending
    }),
  )
}

export const LANGUAGES: { id: Lang; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'zh-CN', label: '简体中文' },
]

// English is the default; Chinese is available from Settings.
export const DEFAULT_LANG: Lang = 'en'
const STORAGE_KEY = 'ihub.lang'

let activeLang: Lang = DEFAULT_LANG

function isLang(value: unknown): value is Lang {
  return value === 'en' || value === 'zh-CN'
}

export function detectLang(): Lang {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    if (isLang(stored)) return stored
  } catch {
    /* localStorage may be unavailable */
  }
  return DEFAULT_LANG
}

function interpolate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    params[key] === undefined || params[key] === null ? `{${key}}` : String(params[key]),
  )
}

/** Translate a key in the active language. Safe to call outside React (api.ts, helpers). */
export function t(key: string, params?: Record<string, unknown>): string {
  const catalog = activeLang === 'en' ? en : zhCN
  const fallback = en[key] ?? key
  const template = catalog[key] ?? fallback
  return interpolate(template, params)
}

export function getLang(): Lang {
  return activeLang
}

export function setLangGlobal(lang: Lang): void {
  activeLang = lang
  try {
    document.documentElement.lang = lang
    document.documentElement.dataset.lang = lang
    window.localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    /* non-browser/test environments */
  }
}

type I18nValue = {
  lang: Lang
  setLang: (lang: Lang) => void
  t: (key: string, params?: Record<string, unknown>) => string
}

const I18nContext = createContext<I18nValue | null>(null)

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => {
    const initial = detectLang()
    activeLang = initial
    return initial
  })
  // Bumped when an on-demand catalog arrives, so anything already on screen re-renders with real copy
  const [catalogVersion, setCatalogVersion] = useState(0)

  useEffect(() => subscribeCatalogs(() => setCatalogVersion((v) => v + 1)), [])

  const setLang = useCallback((next: Lang) => {
    setLangGlobal(next)
    setLangState(next)
  }, [])

  useEffect(() => {
    setLangGlobal(lang)
  }, [lang])

  // `ui_language` in the config is the durable language choice (the backend renders its own strings
  // and the tray with it); localStorage is only a fast path that this effect itself fills in on the
  // first commit — so it can never be used as the "has the user chosen?" signal. That mistake made
  // every fresh profile render in English while the backend answered in Chinese. The config wins
  // whenever it carries a language; localStorage is the fallback when it does not.
  useEffect(() => {
    let active = true
    void fetch(apiUrl('/api/settings'))
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        const next = payload?.settings?.ui_language ?? payload?.ui_language
        if (active && isLang(next)) {
          setLangGlobal(next)
          setLangState(next)
        }
      })
      .catch(() => {
        /* no backend (static preview / tests): keep the default */
      })
    return () => {
      active = false
    }
  }, [])

  const value = useMemo<I18nValue>(
    () => ({
      lang,
      setLang,
      t: (key, params) => {
        const catalog = lang === 'en' ? en : zhCN
        const template = catalog[key] ?? en[key] ?? key
        return interpolate(template, params)
      },
    }),
    [lang, setLang, catalogVersion],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nValue {
  const ctx = useContext(I18nContext)
  if (!ctx) throw new Error('useI18n must be used inside <I18nProvider>')
  return ctx
}

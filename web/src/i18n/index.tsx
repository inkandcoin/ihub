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

// Feature catalogs are bundled at startup; each exports `en` and `zhCN`.
const EAGER_CATALOGS = import.meta.glob<CatalogModule>('./catalogs/*.ts', { eager: true })

const en: Catalog = {}
const zhCN: Catalog = {}

function absorb(mod: CatalogModule) {
  Object.assign(en, mod.en ?? {})
  Object.assign(zhCN, mod.zhCN ?? {})
}

for (const mod of Object.values(EAGER_CATALOGS)) absorb(mod)

export const LANGUAGES: { id: Lang; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'zh-CN', label: '简体中文' },
]

// English is the default; Chinese is available from Settings.
export const DEFAULT_LANG: Lang = 'en'
const STORAGE_KEY = 'ihub.lang'

function isLang(value: unknown): value is Lang {
  return value === 'en' || value === 'zh-CN'
}

function langFromServerDocument(): Lang | null {
  try {
    const attr = typeof document !== 'undefined' ? document.documentElement.lang : ''
    if (isLang(attr)) return attr
  } catch {
    /* non-browser environment */
  }
  return null
}

let activeLang: Lang = langFromServerDocument() ?? DEFAULT_LANG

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
    const initial = langFromServerDocument() ?? detectLang()
    activeLang = initial
    return initial
  })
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
    [lang, setLang],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nValue {
  const ctx = useContext(I18nContext)
  if (!ctx) throw new Error('useI18n must be used inside <I18nProvider>')
  return ctx
}

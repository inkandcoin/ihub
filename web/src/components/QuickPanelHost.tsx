import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, requestQuickPaste } from '../api'
import { apiUrl } from '../backendUrl'
import { isNativeLauncherView } from '../desktopBridge'
import {
  buildQuickPanelUrl,
  parseQuickPanelMessage,
  resolvePluginPopoutUrl,
  type QuickPanelHostMessage,
  type StagePayload,
} from '../quickPanelBridge'
import { useI18n } from '../i18n'
import { buildThemeMessage } from '../themeBridge'
import { Icon } from './icons/Icon'
import { ToolIcon } from './icons/ToolIcon'

export interface PluginQuickView {
  kind: 'plugin'
  id: string
  name: string
  icon: string
  appIcon?: string
  quickPanel: string
  panel?: string
  initialQuery?: string
}

interface QuickPanelHostProps {
  view: PluginQuickView
  theme: string
  pinned?: boolean
  onBack: () => void
  onClose: () => void
  /** Bare stage mode: no host header bar, focus stays in the top command bar. */
  bare?: boolean
  /** Current top-bar argument payload for `ihub:query-change` / `ihub:command-submit`. */
  stagePayload?: StagePayload
  /** Increment to trigger an `ihub:command-submit` to the stage iframe. */
  submitNonce?: number
  /** True while the top-bar input is composing via IME: suppress live query-change. */
  composing?: boolean
  /** Navigation signal forwarded as `ihub:nav` from the top bar. */
  navSignal?: { nonce: number; dir: 1 | -1 }
  /** Unmount stage without hiding the launcher (e.g. window hidden). */
  onDismissStage?: () => void
}

/** Cross-origin iframe bridge for an external plugin's quick panel (overlay or command-bar stage). */
export default function QuickPanelHost({
  view,
  theme,
  pinned = false,
  onBack,
  onClose,
  bare = false,
  stagePayload,
  submitNonce = 0,
  composing = false,
  navSignal,
  onDismissStage,
}: QuickPanelHostProps) {
  const { t } = useI18n()
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [pasteNotice, setPasteNotice] = useState('')
  const noticeTimer = useRef<number | null>(null)
  const payloadRef = useRef<StagePayload | undefined>(stagePayload)
  payloadRef.current = stagePayload
  const onDismissStageRef = useRef(onDismissStage)
  onDismissStageRef.current = onDismissStage
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack

  const frameSrc = useMemo(
    () => buildQuickPanelUrl(apiUrl(view.quickPanel), window.location.origin, view.initialQuery),
    [view.quickPanel, view.initialQuery],
  )
  const frameOrigin = useMemo(() => new URL(frameSrc).origin, [frameSrc])

  const postToFrame = useCallback((msg: QuickPanelHostMessage) => {
    frameRef.current?.contentWindow?.postMessage(msg, frameOrigin)
  }, [frameOrigin])

  const postTheme = useCallback(() => {
    postToFrame(buildThemeMessage(theme))
  }, [theme, postToFrame])

  const sendInit = useCallback(() => {
    postTheme()
    postToFrame({
      type: 'ihub:init',
      theme,
      query: view.initialQuery ?? '',
      lang: document.documentElement.lang || undefined,
    })
    if (payloadRef.current) {
      postToFrame({ type: 'ihub:query-change', ...payloadRef.current })
    }
  }, [theme, view.initialQuery, postToFrame, postTheme])

  const focusTimerRef = useRef<number | null>(null)
  const enterFocus = useCallback(() => {
    sendInit()
    if (bare) return // In stage mode focus stays in the persistent top command bar.
    const apply = () => {
      const frame = frameRef.current
      if (!frame) return
      try {
        frame.focus()
        frame.contentWindow?.focus()
      } catch {
        /* ignore */
      }
      frame.contentWindow?.postMessage({ type: 'ihub:focus-input' }, frameOrigin)
    }
    apply()
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(apply, 90)
  }, [bare, sendInit, frameOrigin])

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current)
    }
  }, [])

  const openFullPanel = useCallback(() => {
    const raw = view.panel || view.quickPanel
    const resolved = apiUrl(raw)
    const href = resolved.startsWith('http') ? resolved : `${window.location.origin}${resolved}`
    void api.openExternalUrl(href, { reuse: true }).then(() => {
      if (isNativeLauncherView()) onClose()
    }).catch(() => {})
  }, [view.panel, view.quickPanel, onClose])

  useEffect(() => {
    sendInit()
  }, [sendInit])

  // Live query-change stream from the persistent top bar (debounced, paused during IME).
  const liveReadyRef = useRef(false)
  useEffect(() => {
    if (!bare || !stagePayload) return
    const frame = frameRef.current
    // Skip before iframe load: sendInit on load/ready already delivers the latest payload.
    if (!liveReadyRef.current) return
    if (composing) return
    const timer = window.setTimeout(() => {
      if (!composing && payloadRef.current) {
        postToFrame({ type: 'ihub:query-change', ...payloadRef.current })
      }
    }, 110)
    void frame
    return () => window.clearTimeout(timer)
  }, [bare, stagePayload, composing, postToFrame])

  // Explicit Enter submission — immediate, never debounced.
  const lastSubmitRef = useRef(submitNonce)
  useEffect(() => {
    if (!bare || submitNonce === lastSubmitRef.current) return
    lastSubmitRef.current = submitNonce
    if (payloadRef.current) postToFrame({ type: 'ihub:command-submit', ...payloadRef.current })
  }, [bare, submitNonce, postToFrame])

  // Optional arrow-key navigation forwarded to the stage.
  const lastNavRef = useRef(navSignal?.nonce ?? 0)
  useEffect(() => {
    if (!bare || !navSignal || navSignal.nonce === lastNavRef.current) return
    lastNavRef.current = navSignal.nonce
    postToFrame({ type: 'ihub:nav', dir: navSignal.dir })
  }, [bare, navSignal, postToFrame])

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      const win = frameRef.current?.contentWindow
      if (!win || event.source !== win || event.origin !== frameOrigin) return
      const msg = parseQuickPanelMessage(event.data)
      if (!msg) return

      if (msg.action === 'ready') {
        liveReadyRef.current = true
        enterFocus()
        return
      }
      if (msg.action === 'theme-ready') {
        postTheme()
        return
      }
      if (msg.action === 'back') {
        onBackRef.current()
        return
      }
      if (msg.action === 'close') {
        onClose()
        return
      }
      if (msg.action === 'open-full') {
        openFullPanel()
        return
      }
      if (msg.action === 'popout') {
        const target = resolvePluginPopoutUrl(view.panel || view.quickPanel, msg.popout.path, window.location.origin)
        if (!target) return
        void api
          .popoutWindow(target, msg.popout.title || view.name, {
            width: msg.popout.width,
            height: msg.popout.height,
            frameless: msg.popout.frameless,
            always_on_top: msg.popout.alwaysOnTop,
            state_key: msg.popout.stateKey,
          })
          .then((res) => {
            if (res.mode === 'browser' && res.url) {
              const w = msg.popout.width ?? 300
              const h = msg.popout.height ?? 320
              window.open(res.url, '_blank', `popup,width=${w},height=${h},noopener,noreferrer`)
            } else if (isNativeLauncherView()) {
              onClose()
            }
          })
          .catch(() => {})
        return
      }

      try {
        const res = await requestQuickPaste(msg.text, msg.action === 'paste' && msg.autoPaste)
        let ok = res.ok
        if (res.code === 'copied_web') {
          try {
            await navigator.clipboard.writeText(msg.text)
            ok = true
          } catch {
            ok = false
          }
        }
        postToFrame({ type: 'ihub:paste-result', ok, pasted: res.pasted, code: res.code })
        if (res.pasted) {
          onClose()
        } else if (msg.action === 'copy' || res.code === 'copied') {
          if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
          setPasteNotice(t('launcher.commandCopied'))
          noticeTimer.current = window.setTimeout(() => setPasteNotice(''), 1500)
        } else if (res.code === 'copied_need_ax') {
          setPasteNotice(t('quickPanel.copiedNeedAx'))
        }
      } catch {
        postToFrame({ type: 'ihub:paste-result', ok: false, pasted: false, code: 'failed' })
      }
    }

    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('message', onMessage)
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current)
    }
  }, [frameOrigin, postToFrame, enterFocus, postTheme, onClose, openFullPanel, t])

  // Overlay keyboard shortcuts only; in bare stage mode Launcher owns Esc / ⌘O.
  useEffect(() => {
    if (bare) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault()
        onBackRef.current()
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o' && !e.defaultPrevented) {
        e.preventDefault()
        openFullPanel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [bare, openFullPanel])

  // Unmount iframe on native launcher hide — never keep hidden quick iframes alive.
  useEffect(() => {
    if (!isNativeLauncherView()) return
    let timer: number | null = null
    const dismiss = () => {
      if (bare && onDismissStageRef.current) onDismissStageRef.current()
      else onClose()
    }
    const checkHidden = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (document.hidden || (!pinned && !document.hasFocus())) dismiss()
      }, 150)
    }
    const onVisibility = () => {
      if (document.hidden) dismiss()
    }
    window.addEventListener('blur', checkHidden)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      window.removeEventListener('blur', checkHidden)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [bare, onClose, pinned])

  const openPanelButton = view.panel ? (
    <button
      type="button"
      className="ui-quick-btn"
      onClick={openFullPanel}
      title={t('launcher.commandOpenPanel')}
      aria-label={t('launcher.commandOpenPanel')}
    >
      <Icon name="arrowUpRight" size={12} />
      <span>{t('launcher.quickFullPanel')}</span>
    </button>
  ) : null

  const iframe = (
    <iframe
      ref={frameRef}
      src={frameSrc}
      title={view.name}
      allow="clipboard-write"
      className="flex-1 min-h-0 w-full h-full border-0"
      onLoad={() => {
        liveReadyRef.current = true
        enterFocus()
      }}
    />
  )

  if (bare) {
    return (
      <div className="ui-stage-frame relative flex flex-col h-full w-full min-h-0 overflow-hidden" data-quick-panel={view.id}>
        {iframe}
        {pasteNotice && <div className="ui-stage-notice">{pasteNotice}</div>}
      </div>
    )
  }

  return (
    <div className="ui-quick-panel flex flex-col h-full w-full overflow-hidden" data-quick-panel={view.id}>
      <div className="ui-quick-bar">
        <button
          type="button"
          className="ui-quick-btn"
          onClick={onBack}
          title={t('quickPanel.back')}
          aria-label={t('quickPanel.back')}
        >
          <Icon name="chevronLeft" size={12} />
          <span>{t('quickPanel.backShort')}</span>
        </button>
        <ToolIcon icon={view.appIcon || view.icon} fallback="plugin" size={14} />
        <span className="ui-quick-title">{view.name}</span>
        {pasteNotice && <span className="ui-meta truncate text-[11px]">{pasteNotice}</span>}
        <div className="ml-auto flex items-center gap-2 shrink-0">
          {openPanelButton}
          <span className="ui-quick-esc">Esc</span>
        </div>
      </div>
      {iframe}
    </div>
  )
}

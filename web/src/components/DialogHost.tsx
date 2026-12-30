import { useEffect, useState } from 'react'
import { useI18n } from '../i18n'

type DialogRequest =
  | {
      kind: 'confirm'
      title?: string
      message: string
      confirmLabel?: string
      cancelLabel?: string
      danger?: boolean
      resolve: (ok: boolean) => void
    }
  | {
      kind: 'prompt'
      title?: string
      message: string
      defaultValue?: string
      placeholder?: string
      maxLength?: number
      confirmLabel?: string
      cancelLabel?: string
      resolve: (value: string | null) => void
    }
  | {
      kind: 'alert'
      title?: string
      message: string
      okLabel?: string
      resolve: () => void
    }

type Listener = (req: DialogRequest) => void
const queue: DialogRequest[] = []
let activeListener: Listener | null = null

function enqueue(req: DialogRequest) {
  queue.push(req)
  if (activeListener && queue.length === 1) {
    activeListener(queue[0])
  }
}

export function uiConfirm(opts: {
  title?: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}): Promise<boolean> {
  return new Promise((resolve) => {
    enqueue({ kind: 'confirm', ...opts, resolve })
  })
}

export function uiPrompt(opts: {
  title?: string
  message: string
  defaultValue?: string
  placeholder?: string
  maxLength?: number
  confirmLabel?: string
  cancelLabel?: string
}): Promise<string | null> {
  return new Promise((resolve) => {
    enqueue({ kind: 'prompt', ...opts, resolve })
  })
}

export function uiAlert(opts: {
  title?: string
  message: string
  okLabel?: string
}): Promise<void> {
  return new Promise((resolve) => {
    enqueue({ kind: 'alert', ...opts, resolve })
  })
}

/**
 * Styled modal host replacing native browser `window.confirm` / `window.prompt` / `window.alert`.
 * Mounted once at the root in `App.tsx`.
 */
export default function DialogHost() {
  const { t } = useI18n()
  const [req, setReq] = useState<DialogRequest | null>(null)
  const [inputValue, setInputValue] = useState('')

  useEffect(() => {
    const onReq: Listener = (next) => {
      setReq(next)
      setInputValue(next.kind === 'prompt' ? (next.defaultValue ?? '') : '')
    }
    activeListener = onReq
    if (queue.length > 0) onReq(queue[0])
    return () => {
      if (activeListener === onReq) activeListener = null
    }
  }, [])

  const finish = (apply: (r: DialogRequest) => void) => {
    if (!req) return
    const current = req
    if (queue[0] === current) queue.shift()
    const next = queue[0] ?? null
    setReq(next)
    setInputValue(next?.kind === 'prompt' ? (next.defaultValue ?? '') : '')
    apply(current)
  }

  const cancel = () => {
    finish((r) => {
      if (r.kind === 'confirm') r.resolve(false)
      else if (r.kind === 'prompt') r.resolve(null)
      else r.resolve()
    })
  }

  const submit = () => {
    finish((r) => {
      if (r.kind === 'confirm') r.resolve(true)
      else if (r.kind === 'prompt') r.resolve(inputValue)
      else r.resolve()
    })
  }

  useEffect(() => {
    if (!req) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        cancel()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  })

  if (!req) return null

  const confirmText =
    req.kind === 'alert'
      ? (req.okLabel ?? t('common.confirm'))
      : (req.confirmLabel ?? t('common.confirm'))

  const cancelText = req.kind === 'alert' ? null : (req.cancelLabel ?? t('common.cancel'))

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-[2px] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={req.title ?? req.message}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancel()
      }}
    >
      <form
        className="w-full max-w-[380px] rounded-[var(--radius-lg)] border border-[var(--ink-line-strong)] bg-[var(--ink-2)] p-4 text-[var(--ink-text)] shadow-2xl"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        {req.title && (
          <h2 className="mb-1.5 text-[14px] font-semibold text-[var(--ink-text)]">{req.title}</h2>
        )}
        <p className="whitespace-pre-line text-[13px] leading-relaxed text-[var(--ink-text-2)]">
          {req.message}
        </p>

        {req.kind === 'prompt' && (
          <input
            type="text"
            className="ui-input mt-3"
            value={inputValue}
            placeholder={req.placeholder}
            maxLength={req.maxLength}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setInputValue(e.target.value)}
          />
        )}

        <div className="mt-4 flex items-center justify-end gap-2">
          {cancelText && (
            <button type="button" onClick={cancel} className="ui-btn ui-btn--ghost">
              {cancelText}
            </button>
          )}
          <button
            type="submit"
            autoFocus={req.kind !== 'prompt'}
            className={
              req.kind === 'confirm' && req.danger
                ? 'ui-btn border-[color-mix(in_srgb,var(--ink-danger)_45%,transparent)] bg-[var(--ink-danger-quiet)] text-[var(--ink-danger-text)] hover:bg-[color-mix(in_srgb,var(--ink-danger)_24%,transparent)]'
                : 'ui-btn ui-btn--primary'
            }
          >
            {confirmText}
          </button>
        </div>
      </form>
    </div>
  )
}

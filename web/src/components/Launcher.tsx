import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { desktopBridge, formatHotkey, isNativeLauncherView, type MacApp } from '../desktopBridge'
import {
  capsules as vaultCapsulesApi,
  api,
  clipboardApi,
  requestQuickPaste,
  type CommandRunResult,
  type VaultCapsule,
} from '../api'
import { apiUrl } from '../backendUrl'
import {
  extractCommandListItems,
  isDeclarativeRenderMode,
  parseMarkdownBlocks,
  type CommandListItem,
} from '../commandResult'
import {
  activeSlot,
  commandCandidate,
  completeToken,
  completeUniquePrefix,
  parseCommandLine,
  previewLine,
  splitCommandLine,
  type LauncherCommand,
  type ParsedCommand,
} from '../commandPalette'
import { matchScore } from '../searchUtils'
import { evaluateInstantAnswer, type InstantAnswer } from '../instantAnswer'
import {
  buildContextSuggestions,
  detectClipboardKinds,
  type ContextSuggestion,
  type RecentClipboardSnapshot,
} from '../contextSuggest'
import {
  blendMatchWithFrecency,
  frecencyScore,
  type LauncherUsageState,
} from '../frecency'
import { Icon, type IconName } from './icons/Icon'
import { isImageIcon, ToolIcon } from './icons/ToolIcon'
import { t as translate, useI18n } from '../i18n'
import QuickPanelHost from './QuickPanelHost'
import { buildStagePayload } from '../quickPanelBridge'

export interface BuiltinToolItem {
  id: string
  name: string
  icon: string
  app_icon?: string
  description: string
  keywords: string
  ready?: boolean
  status?: string
  /** Launcher-runnable command declared by this tool (`faces.cli.command`), when it has one */
  command?: string
  /** Direct full-panel URL (plugin isolated origin or /plugins/<id>/panel/) */
  panel?: string
  /** Optional compact launcher quick-panel HTML URL */
  quick_panel?: string
  /** Optional clipboard/context kinds declared via `manifest.json -> launcher.accepts` */
  accepts?: string[]
}

interface LauncherProps {
  builtinTools: BuiltinToolItem[]
  onSelectTool: (toolId: string, initialQuery?: string) => void
  /** True while a built-in overlay covers the launcher: suspend global key/focus handlers */
  suspended?: boolean
  onClose?: () => void
  isPinned?: boolean
  onTogglePin?: () => void
  apiError?: string
  /** Current global hotkey, e.g. "Option+Space" */
  hotkey: string
  /** Clicking the hotkey hint starts rebinding */
  onEditHotkey: () => void
  /** Open settings (gear button / searching "settings" / Cmd+,) */
  onOpenSettings: () => void
  /** Bumped by the shell each time the launcher is brought up: reset to a blank session */
  resetNonce?: number
  /** Current light/dark appearance */
  theme?: string
  /** Toggle light/dark */
  onToggleTheme?: () => void
  /** Favorite tool ids (user order) — pinned to the top of the tool list */
  favoriteTools?: string[]
  /** Recently opened tool ids (most recent first) — ranked right after favorites */
  recentTools?: string[]
  /** Toggle a tool's favorite state (the launcher row's star button) */
  onToggleFavorite?: (toolId: string) => void
}

/** All of these jump straight to settings (Chinese, pinyin initials, English) */
const SETTINGS_QUERIES = ['设置', '设置面板', '偏好', '首选项', 'settings', 'preferences', 'shezhi', 'sz']

/** These jump to the desktop (dashboard is no longer in the tool list, so this row is its search entry) */
const DESKTOP_QUERIES = ['桌面', 'zhuomian', '主屏', 'desktop', 'home', '信息墙', 'wall']

/** Capsule library management queries (Chinese, pinyin initials, English) */
const CAPSULES_QUERIES = ['胶囊', '胶囊库', 'jiaonang', 'jiaonangku', 'jn', 'capsule', 'capsules']

type SearchItem =
  | {
      type: 'instant_answer'
      id: string
      title: string
      subtitle: string
      icon: IconName
      answer: InstantAnswer
    }
  | {
      type: 'context_suggestion'
      id: string
      title: string
      subtitle: string
      icon: string
      app_icon?: string
      swatch?: string
      suggestion: ContextSuggestion
    }
  | {
      type: 'quick_action'
      id: string
      title: string
      subtitle: string
      icon: string
      action: () => void
    }
  | {
      type: 'builtin_tool'
      id: string
      title: string
      subtitle: string
      icon: string
      app_icon?: string
      tool: BuiltinToolItem
      queryArg?: string
      /** Declared CLI command merged into this tool row (deduplicated main list) */
      commandEntry?: LauncherCommand
    }
  | {
      /** Library HTML capsule (.html found in capsules_dir; no manifest, see docs/vault-apps.md) */
      type: 'vault_capsule'
      id: string
      title: string
      subtitle: string
      /** Fallback icon name (capsule); draw `iconSrc` when available and fall back to this if it fails */
      icon: string
      /** Bookmark-style icon (data: / https: from the backend); nothing is drawn when absent */
      iconSrc?: string
      capsule: VaultCapsule
    }
  | {
      /** A declared CLI command (`faces.cli`) run from the launcher: `ihub zdic 汉` */
      type: 'command'
      id: string
      title: string
      subtitle: string
      icon: string
      command: LauncherCommand
      parsed: ParsedCommand
    }
  | {
      /** A declared subcommand, offered while the subcommand slot is still open */
      type: 'command_sub'
      id: string
      title: string
      subtitle: string
      icon: string
      name: string
    }
  | {
      /** A declared `choices` value for the parameter being typed */
      type: 'command_choice'
      id: string
      title: string
      subtitle: string
      icon: string
      name: string
    }
  | {
      type: 'mac_app'
      id: string
      title: string
      subtitle: string
      icon?: string | null
      app: MacApp
    }

/**
 * Display name of an HTML capsule, same rule as a bookmark: use the file's `<title>`
 * when present (that is what a browser bookmark shows), else the filename without its
 * extension; `index.html` (one directory per capsule) uses the directory name so the list
 * does not fill up with rows all called "index". Display only — URLs always come from `url`.
 */
export function vaultCapsuleDescription(capsule: VaultCapsule, fallback = ''): string {
  const desc = (capsule.description || '').trim()
  if (desc) return desc
  return fallback || translate('launcher.capsuleFallback')
}

export function vaultCapsuleTitle(capsule: VaultCapsule): string {
  const named = (capsule.title || '').trim()
  if (named) return named
  const stem = capsule.name.replace(/\.(html|htm)$/i, '')
  if (stem.toLowerCase() === 'index') {
    const dir = capsule.relpath.split('/').slice(0, -1).pop()
    if (dir) return dir
  }
  return stem
}

export default function Launcher({
  builtinTools,
  onSelectTool,
  suspended = false,
  onClose,
  isPinned,
  onTogglePin,
  apiError,
  hotkey,
  onEditHotkey,
  onOpenSettings,
  resetNonce,
  theme,
  onToggleTheme,
  favoriteTools,
  recentTools,
  onToggleFavorite,
}: LauncherProps) {
  const { t, lang } = useI18n()
  const [query, setQuery] = useState('')
  const [apps, setApps] = useState<MacApp[]>([])
  /** Library HTML capsules (`/api/capsules`, capsules_dir is auto-scanned: no manifest, just drop files in) */
  const [vaultCapsules, setVaultCapsules] = useState<VaultCapsule[]>([])
  const [selectedIndex, setSelectedIndex] = useState(0)
  /** Human-readable error when opening a capsule fails (shown in the footer, list is kept) */
  const [openError, setOpenError] = useState('')
  /** Declared CLI commands (`/api/commands`): typing one plus a space turns the box into a command line */
  const [commands, setCommands] = useState<LauncherCommand[]>([])
  /** The last command run: its captured output and exit code (null = no result panel) */
  const [result, setResult] = useState<CommandRunResult | null>(null)
  const [showRawJSON, setShowRawJSON] = useState(false)
  const [listIndex, setListIndex] = useState(0)
  const [copiedListIndex, setCopiedListIndex] = useState<number | null>(null)
  const [copiedOutput, setCopiedOutput] = useState(false)
  const [running, setRunning] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const suspendedRef = useRef(suspended)
  suspendedRef.current = suspended
  const listRef = useRef<HTMLDivElement>(null)
  const resultListRef = useRef<HTMLDivElement>(null)
  /** True while an IME is composing (see handleKeyDown: the native flag is unreliable in WKWebView) */
  const composingRef = useRef(false)
  /** Shown in the footer when Enter was swallowed because the IME still claims to be composing */
  const [imeBlocked, setImeBlocked] = useState(false)
  /** Unified command-bar stage: non-null mounts a plugin quick panel below the persistent bar. */
  const [stageTool, setStageTool] = useState<BuiltinToolItem | null>(null)
  const stageToolRef = useRef<BuiltinToolItem | null>(null)
  stageToolRef.current = stageTool
  const stageKindRef = useRef<'command' | 'free'>('command')
  const [submitNonce, setSubmitNonce] = useState(0)
  const [navSignal, setNavSignal] = useState<{ nonce: number; dir: 1 | -1 } | undefined>(undefined)
  const [imeComposing, setImeComposing] = useState(false)
  /** Latest clipboard entry (refreshed on mount/focus/reset) for zero-friction context suggestions */
  const [recentClip, setRecentClip] = useState<RecentClipboardSnapshot | null>(null)
  /** Persistent frecency & command history from ~/.ihub/state/launcher_usage.json */
  const [usageState, setUsageState] = useState<LauncherUsageState>({
    frecency: {},
    command_history: {},
  })
  /** Short-lived copy feedback shown in the footer */
  const [copiedToast, setCopiedToast] = useState('')
  const copyToastTimerRef = useRef<number | null>(null)
  /** Secondary Action Sheet (⌘K / → / right-click) for the currently selected row */
  const [actionSheetOpen, setActionSheetOpen] = useState(false)
  const [actionSheetIndex, setActionSheetIndex] = useState(0)
  /** Command-mode history navigation (-1 = draft, 0..N-1 = newest..oldest) */
  const [historyCursor, setHistoryCursor] = useState(-1)
  const historyDraftRef = useRef('')

  const flashCopiedToast = useCallback(
    (msg?: string) => {
      if (copyToastTimerRef.current) window.clearTimeout(copyToastTimerRef.current)
      setCopiedToast(msg || t('launcher.copiedToast'))
      copyToastTimerRef.current = window.setTimeout(() => {
        setCopiedToast('')
        copyToastTimerRef.current = null
      }, 1400)
    },
    [t],
  )

  useEffect(() => {
    return () => {
      if (copyToastTimerRef.current) window.clearTimeout(copyToastTimerRef.current)
    }
  }, [])

  const copyTextWithFeedback = useCallback(
    async (text: string, toastMsg?: string) => {
      try {
        await navigator.clipboard.writeText(text)
        flashCopiedToast(toastMsg)
      } catch {
        // Fallback via host clipboard endpoint when WebKit denies navigator.clipboard
        try {
          await requestQuickPaste(text, false)
          flashCopiedToast(toastMsg)
        } catch {
          // ignore
        }
      }
    },
    [flashCopiedToast],
  )

  const recordUsage = useCallback((key: string) => {
    if (!key) return
    const nowSec = Math.floor(Date.now() / 1000)
    setUsageState((prev) => ({
      ...prev,
      frecency: {
        ...prev.frecency,
        [key]: { count: (prev.frecency[key]?.count ?? 0) + 1, last_used: nowSec },
      },
    }))
    void api
      .recordLauncherHit(key)
      .then((res) => {
        setUsageState({ frecency: res.frecency ?? {}, command_history: res.command_history ?? {} })
      })
      .catch(() => {})
  }, [])

  // Editing the line makes the previous output stale: collapse it as soon as the text changes.
  useEffect(() => {
    setResult(null)
    setActionSheetOpen(false)
  }, [query])

  useEffect(() => {
    setListIndex(0)
    setCopiedListIndex(null)
  }, [result])

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const list = await desktopBridge.getApps()
        if (active) setApps(list)
      } catch (e) {
        console.warn('failed to load Mac apps', e)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [])

  // Library HTML capsules: fetched once on mount, and re-scanned whenever the window regains
  // focus (= the hotkey re-activates the panel), so newly dropped files are searchable without
  // a restart. On failure (backend down / no capsules_dir) show "none" honestly: never block
  // search and never spam errors; the next focus tries again.
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const res = await vaultCapsulesApi.list()
        if (alive) {
          const libOn = res.capsules_enabled !== false
          setVaultCapsules(libOn ? res.capsules.filter((c) => c.enabled !== false) : [])
        }
      } catch (e) {
        console.warn('failed to load library capsules', e)
      }
    }
    void load()
    window.addEventListener('focus', load)
    return () => {
      alive = false
      window.removeEventListener('focus', load)
    }
  }, [lang])

  // The output panel can take focus (clicking its text, a chip, a button), in which case the input's
  // keydown never fires. Catch Escape during the capture phase so it still closes the panel — and so
  // the shell's global handler (App.tsx) sees `defaultPrevented` and does not hide the window.
  useEffect(() => {
    if (!result) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (suspendedRef.current || e.key !== 'Escape' || e.defaultPrevented) return
      // The input has its own handler: it closes the panel and **keeps** the line (so the command can
      // be re-run). Handling it here too would clear the query as well — the panel would close and
      // the command line would vanish in one keystroke.
      if (e.target === inputRef.current) return
      e.preventDefault()
      setResult(null)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [result])

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  // Returning from a quick panel: input stayed mounted underneath — restore focus.
  useEffect(() => {
    if (!suspended) requestAnimationFrame(() => inputRef.current?.focus())
  }, [suspended])

  // Re-showing a hidden native launcher window should land the cursor back in the
  // search box even though React stays mounted and mount effects do not re-run.
  useEffect(() => {
    if (!isNativeLauncherView()) return
    const onFocus = () => {
      if (suspendedRef.current) return
      requestAnimationFrame(() => {
        if (!suspendedRef.current) inputRef.current?.focus()
      })
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // Native composition listeners (in addition to the React props): the ref must never get stuck on
  // "composing", or Enter would be ignored forever. Registering on the element directly survives
  // React's synthetic-event layer; blur clears the flag as a last resort.
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    const start = () => {
      composingRef.current = true
    }
    const end = () => {
      composingRef.current = false
      setImeBlocked(false)
    }
    const clear = () => {
      composingRef.current = false
      setImeBlocked(false)
    }
    el.addEventListener('compositionstart', start)
    el.addEventListener('compositionend', end)
    el.addEventListener('blur', clear)
    return () => {
      el.removeEventListener('compositionstart', start)
      el.removeEventListener('compositionend', end)
      el.removeEventListener('blur', clear)
    }
  }, [])

  // "Use it and go": every new launcher session starts empty — no leftover command line, no stale
  // output panel. The text stays the only state; this just resets it when the shell says so.
  useEffect(() => {
    setQuery('')
    setResult(null)
    setOpenError('')
    setStageTool(null)
    setActionSheetOpen(false)
    setHistoryCursor(-1)
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [resetNonce])

  // Refresh latest clipboard snapshot for smart context suggestions (mount, focus, new session).
  useEffect(() => {
    let alive = true
    const loadClip = async () => {
      try {
        const res = await clipboardApi.list({ limit: 1 })
        if (!alive) return
        const first = res.items?.[0]
        setRecentClip(
          first
            ? {
                id: first.id,
                kind: first.kind,
                content: first.content,
                preview: first.preview,
                updated_at: first.updated_at,
                source_app: first.source_app,
              }
            : null,
        )
      } catch {
        if (alive) setRecentClip(null)
      }
    }
    void loadClip()
    window.addEventListener('focus', loadClip)
    return () => {
      alive = false
      window.removeEventListener('focus', loadClip)
    }
  }, [resetNonce])

  // Load persistent frecency & command history from ~/.ihub/state/launcher_usage.json.
  useEffect(() => {
    let alive = true
    const loadUsage = async () => {
      try {
        const res = await api.launcherUsage()
        if (alive) {
          setUsageState({
            frecency: res.frecency ?? {},
            command_history: res.command_history ?? {},
          })
        }
      } catch {
        // non-fatal: ranking cleanly degrades to static order
      }
    }
    void loadUsage()
    window.addEventListener('focus', loadUsage)
    return () => {
      alive = false
      window.removeEventListener('focus', loadUsage)
    }
  }, [])

  // Command catalog: declared `faces.cli` commands of every installed/enabled tool. Read-only;
  // refreshed on focus like the capsule list, so installing a plugin makes its command searchable
  // without restarting the launcher.
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const res = await api.commands()
        if (alive) setCommands(res.commands ?? [])
      } catch (e) {
        console.warn('failed to load launcher commands', e)
      }
    }
    void load()
    window.addEventListener('focus', load)
    return () => {
      alive = false
      window.removeEventListener('focus', load)
    }
  }, [])

  // The command line parsed out of the text. `inCommandMode` is true once the text holds a space
  // after an exact command name (`zdic ` / `memos new 今天`), i.e. the user is passing arguments.
  const parsedCommand = useMemo(() => parseCommandLine(query, commands), [query, commands])
  const inCommandMode = parsedCommand !== null && /\s/.test(query)

  const toolForCommand = useCallback((cmd: LauncherCommand): BuiltinToolItem | null => {
    return (
      builtinTools.find((tl) => tl.id === cmd.tool && tl.quick_panel) ??
      builtinTools.find((tl) => tl.quick_panel && tl.command === cmd.command) ??
      null
    )
  }, [builtinTools])

  const closeStage = useCallback(() => {
    stageKindRef.current = 'command'
    setStageTool(null)
    setQuery('')
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [])

  const openStageForTool = useCallback((tool: BuiltinToolItem) => {
    const linked = commands.find((c) => c.tool === tool.id || (tool.command && c.command === tool.command))
    setResult(null)
    setOpenError('')
    if (linked) {
      stageKindRef.current = 'command'
      setStageTool(tool)
      setQuery(`${linked.command} `)
    } else {
      stageKindRef.current = 'free'
      setStageTool(tool)
      setQuery('')
    }
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [commands])

  // Typing `command + Space` for a quick-panel plugin activates its stage automatically.
  useEffect(() => {
    if (inCommandMode && parsedCommand && stageKindRef.current !== 'free') {
      const matchedTool = toolForCommand(parsedCommand.command)
      if (matchedTool) {
        stageKindRef.current = 'command'
        setStageTool((prev) => (prev?.id === matchedTool.id ? prev : matchedTool))
        setResult(null)
      }
    }
  }, [inCommandMode, parsedCommand, toolForCommand])

  // Deleting the chip / leaving command mode unmounts a command-driven stage.
  useEffect(() => {
    if (!inCommandMode && stageTool && stageKindRef.current === 'command') {
      setStageTool(null)
    }
  }, [inCommandMode, stageTool])

  const resultCommandEntry = result
    ? commands.find((entry) => entry.command === result.command)
    : undefined
  const resultRenderMode = result
    ? resultCommandEntry?.subcommands.find((s) => s.name === result.sub)?.render ||
      resultCommandEntry?.render ||
      ''
    : ''
  const resultPanelUrl = resultCommandEntry?.panel || parsedCommand?.command.panel || ''
  /** Non-null when `render: "list" | "list-detail" | "grid"` produced a valid payload. */
  const listResultItems = useMemo(() => {
    if (!result || !result.ok || showRawJSON || !isDeclarativeRenderMode(resultRenderMode)) return null
    return extractCommandListItems(result.data)
  }, [result, showRawJSON, resultRenderMode])
  const showListResult = listResultItems !== null

  /** Favorites first (user order), then frecency-ranked tools, then recentTools, then /api/tools order */
  const orderedBuiltinTools = useMemo(() => {
    const byId = new Map(builtinTools.map((tool) => [tool.id, tool]))
    const seen = new Set<string>()
    const out: BuiltinToolItem[] = []
    for (const id of favoriteTools ?? []) {
      const tool = byId.get(id)
      if (tool && !seen.has(id)) {
        seen.add(id)
        out.push(tool)
      }
    }
    const recentIdx = new Map<string, number>()
    ;(recentTools ?? []).forEach((id, i) => recentIdx.set(id, i))
    const rest = builtinTools
      .filter((tool) => !seen.has(tool.id))
      .map((tool, origIdx) => ({
        tool,
        origIdx,
        frec: frecencyScore(usageState.frecency[`tool:${tool.id}`]),
        recentPos: recentIdx.has(tool.id) ? (recentIdx.get(tool.id) as number) : Number.MAX_SAFE_INTEGER,
      }))
      .sort((a, b) => {
        if (b.frec !== a.frec) return b.frec - a.frec
        if (a.recentPos !== b.recentPos) return a.recentPos - b.recentPos
        return a.origIdx - b.origIdx
      })
    for (const r of rest) out.push(r.tool)
    return out
  }, [builtinTools, favoriteTools, recentTools, usageState.frecency])

  const favoriteSet = useMemo(() => new Set(favoriteTools ?? []), [favoriteTools])
  const favoriteCapsuleOrder = useMemo(() => {
    const order = new Map<string, number>()
    ;(favoriteTools ?? []).forEach((id, index) => {
      if (id.startsWith('capsule:')) order.set(id.slice('capsule:'.length), index)
    })
    return order
  }, [favoriteTools])

  // Build the result list from the query
  const { matchedItems } = useMemo(() => {
    const q = query.trim()
    const items: SearchItem[] = []

    const commandRow = (parsed: ParsedCommand): SearchItem => ({
      type: 'command',
      id: `command_${parsed.command.command}`,
      title:
        parsed.sub && parsed.command.subcommands.length
          ? `ihub ${parsed.command.command} ${parsed.sub.name ?? ''}`
          : `ihub ${parsed.command.command}`,
      subtitle: previewLine(parsed),
      icon: parsed.command.icon || 'terminal',
      command: parsed.command,
      parsed,
    })

    // Command mode is exclusive — no tool / app / capsule rows compete with the argument line —
    // except an **implicit** subcommand fallback (`memos 笔记`): that may really be a multi-word
    // search for the tool, so ordinary results stay below the command row.
    if (inCommandMode && parsedCommand) {
      items.push(commandRow(parsedCommand))
    }
    if (inCommandMode && parsedCommand && !parsedCommand.sub?.implicit) {
      for (const sub of parsedCommand.subCandidates) {
        items.push({
          type: 'command_sub',
          id: `command_sub_${parsedCommand.command.command}_${sub.name}`,
          title: sub.name ?? '',
          subtitle: sub.help || t('launcher.commandSubcommandHint'),
          icon: parsedCommand.command.icon || 'terminal',
          name: sub.name ?? '',
        })
      }
      const slot = activeSlot(parsedCommand)
      if (!parsedCommand.subCandidates.length && slot?.kind === 'choice') {
        for (const choice of slot.choices ?? []) {
          if (!slot.value || choice.startsWith(slot.value)) {
            items.push({
              type: 'command_choice',
              id: `command_choice_${slot.name}_${choice}`,
              title: choice,
              subtitle: slot.help || t('launcher.commandChoiceHint'),
              icon: 'check',
              name: choice,
            })
          }
        }
      }
      return { matchedItems: items }
    }

    // -1. Zero-latency inline instant answer (math, timestamp, color, radix, unit conversion).
    if (q && !inCommandMode) {
      const instant = evaluateInstantAnswer(q)
      if (instant) {
        const icon: IconName =
          instant.kind === 'color'
            ? 'palette'
            : instant.kind === 'timestamp'
              ? 'info'
              : instant.kind === 'radix'
                ? 'braces'
                : 'terminal'
        items.push({
          type: 'instant_answer',
          id: `instant_${instant.kind}`,
          title: instant.title,
          subtitle: instant.subtitle,
          icon,
          answer: instant,
        })
      }
    }

    // -0.5. Smart clipboard context suggestions on empty query (recent 2-minute window only).
    if (!q && !inCommandMode && !stageTool && recentClip) {
      const suggestions = buildContextSuggestions(recentClip, orderedBuiltinTools, {
        openCopiedUrl: t('launcher.contextOpenUrl'),
        formatCopiedJson: t('launcher.contextFormatJson'),
        convertCopiedColor: (value) => t('launcher.contextConvertColor', { value }),
        sendToTool: (name) => t('launcher.contextSendToTool', { name }),
        fromClipboard: t('launcher.contextFromClipboard'),
      })
      for (const suggestion of suggestions) {
        items.push({
          type: 'context_suggestion',
          id: suggestion.id,
          title: suggestion.title,
          subtitle: suggestion.subtitle,
          icon: suggestion.icon,
          app_icon: suggestion.app_icon,
          swatch: suggestion.swatch,
          suggestion,
        })
      }
    }

    // 0. Settings shortcut: settings / preferences / sz all hit it.
    if (q && SETTINGS_QUERIES.some((keyword) => keyword.includes(q.toLowerCase()))) {
      items.push({
        type: 'quick_action',
        id: 'action_settings',
        title: t('launcher.actionOpenSettings'),
        subtitle: t('launcher.actionOpenSettingsSubtitle'),
        icon: 'settings',
        action: () => onOpenSettings(),
      })
    }

    // 0.5 Desktop shortcut: dashboard left the visible tool list, so desktop is reached from here.
    if (q && DESKTOP_QUERIES.some((keyword) => keyword.includes(q.toLowerCase()))) {
      items.push({
        type: 'quick_action',
        id: 'action_desktop',
        title: t('launcher.actionOpenDesktop'),
        subtitle: t('launcher.actionOpenDesktopSubtitle'),
        icon: '/desktop.svg',
        action: () => onSelectTool('dashboard'),
      })
    }

    // 0.6 Capsule library settings shortcut: 胶囊 / jn / capsule all jump straight to the Capsules tab.
    if (q && CAPSULES_QUERIES.some((keyword) => keyword.includes(q.toLowerCase()))) {
      items.push({
        type: 'quick_action',
        id: 'action_capsules',
        title: t('launcher.actionOpenCapsules'),
        subtitle: t('launcher.actionOpenCapsulesSubtitle'),
        icon: 'capsule',
        action: () => onSelectTool('capsules'),
      })
    }

    const commandForTool = (tool: BuiltinToolItem) =>
      commands.find((entry) => entry.tool === tool.id) ??
      (tool.command ? commands.find((entry) => entry.command === tool.command) : undefined)

    const matchingTools = orderedBuiltinTools
      .map((tool, idx) => {
        const linked = commandForTool(tool)
        const base = matchScore(
          tool.name,
          q,
          `${tool.keywords} ${linked?.command ?? ''} ${tool.command ?? ''}`,
        )
        const score = q ? blendMatchWithFrecency(base, usageState.frecency[`tool:${tool.id}`]) : base
        return { tool, score, idx }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
      .map((x) => x.tool)

    // Command candidates: merged into their matching tool row below (one row per plugin).
    // Standalone command rows are only emitted when no matching tool row will carry the command.
    if (!inCommandMode) {
      const candidates: ParsedCommand[] = []
      if (parsedCommand) {
        candidates.push(parsedCommand)
      } else {
        for (const candidate of commandCandidate(q, commands)) {
          const parsed = parseCommandLine(candidate.command, commands)
          if (parsed) candidates.push(parsed)
        }
      }
      for (const parsed of candidates) {
        const merged = matchingTools.some(
          (tool) => commandForTool(tool)?.command === parsed.command.command,
        )
        if (!merged) items.push(commandRow(parsed))
      }
    }

    // Built-in tools: favorites / recent first, then the rest (both in search and on an empty query)
    for (const tool of matchingTools) {
      const linked = commandForTool(tool)
      items.push({
        type: 'builtin_tool',
        id: `tool_${tool.id}`,
        title: tool.name,
        subtitle: `${tool.description} · ${tool.status ?? t('launcher.ready')}${
          linked ? ` · Tab ${t('launcher.commandArguments')}` : ''
        }`,
        icon: tool.icon,
        app_icon: tool.app_icon,
        tool,
        ...(linked ? { commandEntry: linked } : {}),
      })
    }

    // 3. Library HTML capsules (capsules_dir is auto-scanned: dropped in = appears, deleted = gone)
    const scoredCapsules = vaultCapsules
      .map((capsule, idx) => {
        const title = vaultCapsuleTitle(capsule)
        const keywords = `${capsule.name} ${capsule.relpath} ${capsule.url_path} ${capsule.title ?? ''} ${capsule.description ?? ''} html htm 胶囊 capsule`
        const base = matchScore(title, q, keywords)
        const entry = usageState.frecency[`capsule:${capsule.relpath}`]
        const score = q ? blendMatchWithFrecency(base, entry) : base > 0 ? base + frecencyScore(entry) : 0
        const favPos = favoriteCapsuleOrder.get(capsule.relpath)
        return { capsule, score, idx, favPos: favPos ?? Number.MAX_SAFE_INTEGER }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => {
        if (a.favPos !== b.favPos) return a.favPos - b.favPos
        return b.score !== a.score ? b.score - a.score : a.idx - b.idx
      })
    for (const { capsule } of scoredCapsules) {
      const title = vaultCapsuleTitle(capsule)
      items.push({
        type: 'vault_capsule',
        id: `vault_${capsule.relpath}`,
        title,
        subtitle: vaultCapsuleDescription(capsule),
        icon: 'capsule',
        iconSrc: capsule.icon || undefined,
        capsule,
      })
    }

    // 4. Mac applications
    const scoredApps = apps
      .map((app, idx) => {
        const base = matchScore(app.display_name, q, `${app.name} ${app.bundle_id ?? ''}`)
        const entry = usageState.frecency[`app:${app.id}`]
        const score = q ? blendMatchWithFrecency(base, entry) : base > 0 ? base + frecencyScore(entry) : 0
        return { app, score, idx }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
    for (const { app } of scoredApps) {
      items.push({
        type: 'mac_app',
        id: `app_${app.id}`,
        title: app.display_name,
        subtitle: app.path,
        icon: app.icon,
        app,
      })
    }

    return { matchedItems: items }
  }, [query, orderedBuiltinTools, vaultCapsules, apps, onSelectTool, onOpenSettings, t, commands, parsedCommand, inCommandMode, stageTool, recentClip, usageState.frecency, favoriteCapsuleOrder])

  useEffect(() => {
    setSelectedIndex(0)
  }, [query])

  // Keep the highlighted row inside the visible area
  useEffect(() => {
    if (!listRef.current) return
    const activeEl = listRef.current.querySelector<HTMLElement>('[data-selected="true"]')
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [selectedIndex])

  useEffect(() => {
    if (!resultListRef.current) return
    const activeEl = resultListRef.current.querySelector<HTMLElement>('[data-selected="true"]')
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest' })
  }, [listIndex])

  // Settled command segments (command + fully spelled subcommand) become chips; the rest is one
  // argument field. Derived from `query` — the text stays the only source of truth.
  const cmdParts = useMemo(
    () => (inCommandMode && parsedCommand ? splitCommandLine(query, parsedCommand) : null),
    [inCommandMode, parsedCommand, query],
  )

  const hasCompletionRows = matchedItems.some((i) => i.type === 'command_sub' || i.type === 'command_choice')
  const activeCommandHistory = useMemo(() => {
    if (!inCommandMode || !parsedCommand) return []
    return usageState.command_history[parsedCommand.command.command] ?? []
  }, [inCommandMode, parsedCommand, usageState.command_history])
  const canBrowseCommandHistory =
    inCommandMode && !stageTool && !hasCompletionRows && activeCommandHistory.length > 0 && matchedItems.length <= 1
  const stageArg = stageTool ? (cmdParts ? cmdParts.arg : query) : ''
  const stagePayload = useMemo(() => {
    if (!stageTool) return undefined
    return buildStagePayload({
      query: stageArg,
      sub: parsedCommand?.sub?.name ?? '',
      slots: parsedCommand?.slots.map((sl) => ({ name: sl.name, value: sl.value })),
      flags: parsedCommand?.flags.map((f) => ({ name: f.name, value: f.value })),
      argv: parsedCommand?.argv ?? [],
      ready: cmdParts ? Boolean(parsedCommand?.ready) : true,
    })
  }, [stageTool, stageArg, parsedCommand, cmdParts])

  const commandPlaceholder = useMemo(() => {
    if (!parsedCommand) return ''
    if (parsedCommand.subCandidates.length) return t('launcher.commandSubcommandPlaceholder')
    if (parsedCommand.missing === 'too-many-arguments') return t('launcher.commandTooManyArgs')
    const slot = activeSlot(parsedCommand)
    return slot ? slot.name : t('launcher.commandArguments')
  }, [parsedCommand, t])

  /** Remove one settled segment (and everything after it) — the chip's × and Backspace both land here. */
  const removeChip = (index: number) => {
    if (!cmdParts) return
    const kept = cmdParts.chips.slice(0, index)
    setQuery(kept.length ? `${kept.join(' ')} ` : '')
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  /** The field only holds the unsettled text; every keystroke is mapped back onto the full line. */
  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setHistoryCursor(-1)
    const value = e.target.value
    if (!cmdParts) {
      setQuery(value)
      return
    }
    // A whole line typed/pasted into this field: it carries a second token AND parses as a command
    // line of its own. A single word is always an argument (looking up the word "memos" must stay a
    // lookup) — switching commands inside command mode is done by removing chips.
    const asLine = /\s\S/.test(value) ? parseCommandLine(value, commands) : null
    if (asLine) {
      setQuery(value)
      return
    }
    const prefix = cmdParts.chips.join(' ')
    setQuery(value ? `${prefix} ${value}` : `${prefix} `)
  }

  /** Step through previous successful invocations of the active command (Alt+↑↓ or ↑↓ when single row). */
  const stepCommandHistory = (dir: -1 | 1): boolean => {
    if (!activeCommandHistory.length) return false
    if (dir === -1) {
      // ArrowUp: go older (0 -> 1 -> ...)
      if (historyCursor === -1) {
        historyDraftRef.current = query
        setHistoryCursor(0)
        setQuery(activeCommandHistory[0].line)
        return true
      }
      const next = Math.min(activeCommandHistory.length - 1, historyCursor + 1)
      if (next !== historyCursor) {
        setHistoryCursor(next)
        setQuery(activeCommandHistory[next].line)
      }
      return true
    } else {
      // ArrowDown: go newer (... -> 0 -> draft)
      if (historyCursor === -1) return false
      const next = historyCursor - 1
      if (next < 0) {
        setHistoryCursor(-1)
        setQuery(historyDraftRef.current)
      } else {
        setHistoryCursor(next)
        setQuery(activeCommandHistory[next].line)
      }
      return true
    }
  }

  /** Pasting a whole command line (even a bare command name) replaces the line instead of appending. */
  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    if (!cmdParts) return // normal mode: the default paste already lands in the search box
    const text = e.clipboardData.getData('text')
    if (text && parseCommandLine(text, commands)) {
      e.preventDefault()
      setQuery(text)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Already handled by the window-level Enter fallback below (no double run).
    if (e.defaultPrevented) return
    // Composition state is decided **only** by the DOM composition events (the ref below).
    //
    // `KeyboardEvent.isComposing` was the bug: WKWebView reports `true` even for plain English
    // typing (no composition at all), so trusting it swallowed every Enter — "no input method can
    // press Enter". Chrome never reproduces it, which is why it only showed up in the App.
    if (composingRef.current && !e.nativeEvent.isComposing) {
      // The compositionend event was lost (some IMEs): let a "not composing" key self-heal it.
      composingRef.current = false
      setImeComposing(false)
    }
    const composing = composingRef.current
    const forceRun = e.key === 'Enter' && (e.metaKey || e.ctrlKey)
    if (composing && !forceRun) {
      if (e.key === 'Enter') setImeBlocked(true) // make the swallowed key visible instead of silent
      return
    }
    if (imeBlocked) setImeBlocked(false)
    if (actionSheetOpen) {
      if (e.key === 'Escape' || e.key === 'ArrowLeft' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) {
        e.preventDefault()
        setActionSheetOpen(false)
        requestAnimationFrame(() => inputRef.current?.focus())
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const count = selectedItemActionsRef.current.length
        if (count > 0) {
          const delta = e.key === 'ArrowDown' ? 1 : -1
          setActionSheetIndex((prev) => (prev + delta + count) % count)
        }
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        const act = selectedItemActionsRef.current[actionSheetIndex]
        setActionSheetOpen(false)
        if (act) void act.run()
        requestAnimationFrame(() => inputRef.current?.focus())
        return
      }
      return
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      if (!stageTool && !showListResult && selectedItemActionsRef.current.length > 0) {
        e.preventDefault()
        setActionSheetIndex(0)
        setActionSheetOpen(true)
        return
      }
    }
    if (e.key === 'ArrowRight' && !stageTool && !inCommandMode && !showListResult) {
      const el = inputRef.current
      const atEnd = !el || (el.selectionStart === el.value.length && el.selectionEnd === el.value.length)
      if (atEnd && selectedItemActionsRef.current.length > 0) {
        e.preventDefault()
        setActionSheetIndex(0)
        setActionSheetOpen(true)
        return
      }
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (stageTool && !hasCompletionRows) {
        e.preventDefault()
        setNavSignal((prev) => ({
          nonce: (prev?.nonce ?? 0) + 1,
          dir: e.key === 'ArrowDown' ? 1 : -1,
        }))
        return
      }
      if ((e.altKey && inCommandMode && activeCommandHistory.length > 0) || canBrowseCommandHistory) {
        if (stepCommandHistory(e.key === 'ArrowUp' ? -1 : 1)) {
          e.preventDefault()
          return
        }
      }
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((prev) => (matchedItems.length ? (prev + 1) % matchedItems.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((prev) =>
        matchedItems.length ? (prev - 1 + matchedItems.length) % matchedItems.length : 0,
      )
    } else if (e.key === 'Enter') {
      // Stage open: Enter submits to the stage (never also runs CLI text output).
      if (stageTool) {
        const item = matchedItems[selectedIndex]
        if (item?.type === 'command_sub' || item?.type === 'command_choice') {
          e.preventDefault()
          setQuery(completeToken(query, item.name))
          return
        }
        e.preventDefault()
        setSubmitNonce((n) => n + 1)
        return
      }
      if (showListResult) return // handled by the capture-phase list-result shortcut
      e.preventDefault()
      const item = matchedItems[selectedIndex]
      // A subcommand / choice row completes the text; a standalone command row runs the line.
      if (item?.type === 'command_sub' || item?.type === 'command_choice') {
        setQuery(completeToken(query, item.name))
        return
      }
      // Shift+Enter opens inside the sidebar workbench shell (explicit multi-tool shell escape hatch).
      if (e.shiftKey && item?.type === 'builtin_tool') {
        onSelectTool(item.tool.id, item.queryArg)
        return
      }
      if (parsedCommand?.ready && (!item || item.type === 'command')) {
        void runCommand(parsedCommand)
        return
      }
      if (item) {
        void executeItem(item)
      } else {
        // No match + Enter lands on the desktop
        onSelectTool('dashboard')
      }
    } else if (e.key === 'Tab') {
      const item = matchedItems[selectedIndex]
      if (item?.type === 'command_sub' || item?.type === 'command_choice') {
        e.preventDefault()
        setQuery(completeToken(query, item.name))
        return
      }
      const cmdName =
        item?.type === 'command'
          ? item.command.command
          : item?.type === 'builtin_tool'
            ? item.commandEntry?.command
            : undefined
      // Tab expands a row into command arguments; Space stays a plain character for multi-word search.
      if (!inCommandMode && cmdName) {
        e.preventDefault()
        setQuery(`${cmdName} `)
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      handleEscape()
    } else if (e.key === 'Backspace' && stageTool && (cmdParts ? cmdParts.arg === '' : !query)) {
      e.preventDefault()
      if (cmdParts && cmdParts.chips.length > 0) removeChip(cmdParts.chips.length - 1)
      else closeStage()
    } else if (e.key === 'Backspace' && cmdParts && cmdParts.arg === '') {
      // The argument field is empty: delete the last settled segment as a whole (a chip disappears)
      e.preventDefault()
      removeChip(cmdParts.chips.length - 1)
    } else if (e.key === ' ') {
      if (inCommandMode && parsedCommand) {
        // Command mode: a unique subcommand prefix is completed (`memos n` → `memos new `); every
        // other space is a plain character, because parameter values may contain spaces.
        const completed = completeUniquePrefix(query, parsedCommand)
        if (completed) {
          e.preventDefault()
          setQuery(completed)
        }
        return
      }
      // Ordinary search: Space is always a normal character (multi-word AND search, see searchUtils).
      // Typing it right after an exact command name already flips `inCommandMode` on the next render;
      // fuzzy-matched tool rows use Tab instead so spaces never interrupt English queries.
    } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'p') {
      if (stageTool && (stageTool.quick_panel || stageTool.panel)) {
        e.preventDefault()
        popoutPanel(stageTool.panel || stageTool.quick_panel || '', stageTool.name)
      }
    } else if (onTogglePin && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
      e.preventDefault()
      onTogglePin()
    }
  }

  /** Single source of truth for hierarchical Esc (native HideOnEscape is disabled). */
  const handleEscape = useCallback(() => {
    if (actionSheetOpen) {
      setActionSheetOpen(false)
      requestAnimationFrame(() => inputRef.current?.focus())
      return
    }
    if (stageTool) {
      const argText = cmdParts ? cmdParts.arg : query
      if (argText) {
        setQuery(cmdParts ? `${cmdParts.chips.join(' ')} ` : '')
      } else {
        closeStage()
      }
      return
    }
    if (result) {
      setResult(null)
      requestAnimationFrame(() => inputRef.current?.focus())
      return
    }
    if (query) {
      setQuery('')
      return
    }
    onClose?.()
  }, [actionSheetOpen, stageTool, cmdParts, query, result, closeStage, onClose])

  // Esc pressed on non-input launcher elements (buttons, chips, stage chrome): step down via handleEscape.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (suspendedRef.current || e.key !== 'Escape' || e.defaultPrevented) return
      if (e.target === inputRef.current) return
      const el = e.target instanceof Element ? e.target : null
      if (el && !el.closest('[data-launcher]')) return
      e.preventDefault()
      handleEscape()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [handleEscape])

  /** Run one parsed command and keep its output in the result panel (never fake success). */
  const runCommand = async (parsed: ParsedCommand) => {
    if (running) return
    setRunning(true)
    setOpenError('')
    setResult(null)
    setShowRawJSON(false)
    setCopiedOutput(false)
    try {
      const res = await api.runCommand({
        command: parsed.command.command,
        sub: parsed.sub?.name ?? '',
        argv: parsed.argv,
      })
      setResult(res.result)
      if (res.result.ok) {
        const line = query.trim()
        const cmd = parsed.command.command
        const nowSec = Math.floor(Date.now() / 1000)
        if (line) {
          setUsageState((prev) => {
            const prevList = prev.command_history[cmd] ?? []
            const nextList = [
              { command: cmd, line, used_at: nowSec },
              ...prevList.filter((it) => it.line !== line),
            ].slice(0, 20)
            return {
              ...prev,
              command_history: { ...prev.command_history, [cmd]: nextList },
            }
          })
        }
        if (parsed.command.tool) recordUsage(`tool:${parsed.command.tool}`)
      }
      setHistoryCursor(-1)
      requestAnimationFrame(() => inputRef.current?.focus())
    } catch (e) {
      const err = e as { message?: string; hint?: string }
      setResult({
        ok: false,
        exit: 1,
        command: parsed.command.command,
        sub: parsed.sub?.name ?? '',
        argv: parsed.argv,
        text: '',
        stderr: '',
        data: null,
        error: err?.message ?? String(e),
        hint: err?.hint ?? '',
        truncated: false,
        duration_ms: 0,
      })
    } finally {
      setRunning(false)
    }
  }

  // Window-level Enter fallback: some WebKit / IME / shell layers never deliver the key to the
  // input's React handler (the reported "nothing happens on Enter, any input method"). The capture
  // listener runs first and runs the same command; the input's handler then sees `defaultPrevented`
  // and skips, so the command never runs twice.
  useEffect(() => {
    const onEnter = (e: KeyboardEvent) => {
      if (suspendedRef.current || stageToolRef.current || actionSheetOpen || e.key !== 'Enter' || e.defaultPrevented) return
      // A synthetic event can target window/document (no `closest`): only element targets count.
      const el = e.target instanceof Element ? e.target : null
      if (!el?.closest('[data-launcher]')) return
      if (composingRef.current && !(e.metaKey || e.ctrlKey)) return
      if (showListResult || !parsedCommand?.ready) return
      const selected = matchedItems[selectedIndex]
      if (selected && selected.type !== 'command') return
      e.preventDefault()
      void runCommand(parsedCommand)
    }
    window.addEventListener('keydown', onEnter, true)
    return () => window.removeEventListener('keydown', onEnter, true)
  }, [parsedCommand, runCommand, showListResult, matchedItems, selectedIndex, actionSheetOpen])

  const openPanelInBrowser = useCallback(
    (rawPanel: string) => {
      if (!rawPanel) return
      const resolved = apiUrl(rawPanel)
      const href = resolved.startsWith('http') ? resolved : `${window.location.origin}${resolved}`
      void api
        .openExternalUrl(href, { reuse: true })
        .then(() => {
          if (isNativeLauncherView()) onClose?.()
        })
        .catch(() => {})
    },
    [onClose],
  )

  const popoutPanel = useCallback(
    (rawUrl: string, title?: string) => {
      if (!rawUrl) return
      const resolved = apiUrl(rawUrl)
      void api
        .popoutWindow(resolved, title)
        .then((res) => {
          if (res.mode === 'browser' && res.url) {
            window.open(res.url, '_blank', 'noopener,noreferrer')
          } else if (isNativeLauncherView()) {
            onClose?.()
          }
        })
        .catch(() => {
          openPanelInBrowser(rawUrl)
        })
    },
    [onClose, openPanelInBrowser],
  )

  const openInWorkbenchFrame = useCallback(
    (toolId: string) => {
      if (!toolId) return
      const href = toolId === 'dashboard' ? apiUrl('/') : apiUrl('/?tool=' + encodeURIComponent(toolId))
      void api
        .openExternalUrl(href, { reuse: true, reuseWorkbench: true })
        .then(() => {
          if (isNativeLauncherView()) onClose?.()
        })
        .catch(() => {})
    },
    [onClose],
  )

  const activateListItem = useCallback(
    async (item: CommandListItem, index: number) => {
      if (item.copy) {
        try {
          await navigator.clipboard.writeText(item.copy)
          setCopiedListIndex(index)
          window.setTimeout(() => {
            setCopiedListIndex((cur) => (cur === index ? null : cur))
          }, 1200)
        } catch {
          if (item.url) void api.openExternalUrl(item.url).catch(() => {})
        }
      } else if (item.url) {
        void api.openExternalUrl(item.url).catch(() => {})
      } else if (resultPanelUrl) {
        openPanelInBrowser(resultPanelUrl)
      }
    },
    [resultPanelUrl, openPanelInBrowser],
  )

  // ⌘O opens the tool in the workbench framework (reusing one workbench tab); Enter opens the
  // shell-less standalone panel (reusing that tool's single tab). When a `render: "list"` result is
  // open, ↑↓ / Enter / ⌘O drive that result list directly.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (suspendedRef.current || e.defaultPrevented) return
      const el = e.target instanceof Element ? e.target : null
      if (!el?.closest('[data-launcher]')) return

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        if (composingRef.current) return
        if (stageToolRef.current) {
          e.preventDefault()
          openInWorkbenchFrame(stageToolRef.current.id)
          return
        }
        if (listResultItems) {
          const item = listResultItems[listIndex]
          e.preventDefault()
          if (item?.url) void api.openExternalUrl(item.url).catch(() => {})
          else if (resultPanelUrl) openPanelInBrowser(resultPanelUrl)
          return
        }
        if (result) {
          if (resultPanelUrl) {
            e.preventDefault()
            const tid = commands.find((c) => resultPanelUrl.includes(c.tool))?.tool || ''
            if (tid) openInWorkbenchFrame(tid)
            else openPanelInBrowser(resultPanelUrl)
          }
          return
        }
        const item = matchedItems[selectedIndex]
        const toolId =
          item?.type === 'builtin_tool'
            ? item.tool.id
            : item?.type === 'command'
              ? item.command.tool
              : ''
        if (toolId) {
          e.preventDefault()
          openInWorkbenchFrame(toolId)
        }
        return
      }

      if (!listResultItems) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || (resultRenderMode === 'grid' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) {
        e.preventDefault()
        const step =
          resultRenderMode === 'grid'
            ? e.key === 'ArrowDown'
              ? 4
              : e.key === 'ArrowUp'
                ? -4
                : e.key === 'ArrowRight'
                  ? 1
                  : -1
            : e.key === 'ArrowDown'
              ? 1
              : -1
        setListIndex((prev) =>
          listResultItems.length
            ? (prev + step + listResultItems.length) % listResultItems.length
            : 0,
        )
      } else if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
        if (composingRef.current) return
        e.preventDefault()
        const item = listResultItems[listIndex]
        if (item) void activateListItem(item, listIndex)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    stageTool,
    result,
    listResultItems,
    listIndex,
    resultPanelUrl,
    matchedItems,
    selectedIndex,
    activateListItem,
    openPanelInBrowser,
    openInWorkbenchFrame,
    commands,
  ])

  /** Open a tool's full page on its own clean panel_url (never the sidebar workbench). */
  const openToolFullPage = useCallback((tool: BuiltinToolItem) => {
    const panel = tool.panel || commands.find((c) => c.tool === tool.id)?.panel || ''
    if (panel) openPanelInBrowser(panel)
    else onSelectTool(tool.id)
  }, [commands, openPanelInBrowser, onSelectTool])

  /** Route a text/URL/JSON payload to a plugin declaring `launcher.accepts`. */
  const sendPayloadToTool = useCallback(
    async (tool: BuiltinToolItem, payload: string) => {
      recordUsage(`tool:${tool.id}`)
      const singleLine = payload.replace(/\s+/g, ' ').trim()
      const linked = commands.find((c) => c.tool === tool.id || (tool.command && c.command === tool.command))
      if (tool.quick_panel) {
        setResult(null)
        setOpenError('')
        if (linked) {
          stageKindRef.current = 'command'
          setStageTool(tool)
          setQuery(singleLine ? `${linked.command} ${singleLine}` : `${linked.command} `)
        } else {
          stageKindRef.current = 'free'
          setStageTool(tool)
          setQuery(singleLine)
        }
        requestAnimationFrame(() => inputRef.current?.focus())
        return
      }
      if (linked && singleLine) {
        setQuery(`${linked.command} ${singleLine}`)
        requestAnimationFrame(() => inputRef.current?.focus())
        return
      }
      if (payload) {
        await copyTextWithFeedback(payload)
      }
      openToolFullPage(tool)
    },
    [commands, copyTextWithFeedback, openToolFullPage, recordUsage],
  )

  const executeItem = async (item: SearchItem) => {
    if (item.type === 'instant_answer') {
      await copyTextWithFeedback(item.answer.copyValue)
      return
    }
    if (item.type === 'context_suggestion') {
      const act = item.suggestion.action
      if (act.kind === 'open_url') {
        void api
          .openExternalUrl(act.url)
          .then(() => {
            if (isNativeLauncherView()) onClose?.()
          })
          .catch(() => {})
      } else if (act.kind === 'copy_text') {
        await copyTextWithFeedback(act.text)
      } else if (act.kind === 'send_to_tool') {
        const target = builtinTools.find((tl) => tl.id === act.toolId)
        if (target) await sendPayloadToTool(target, act.payload)
      }
      return
    }
    if (item.type === 'command') {
      // A command row is a door: fill in its arguments, or run it when the line is already complete
      if (item.parsed.ready) void runCommand(item.parsed)
      // In command mode the text already holds the subcommand/arguments: never rewrite it (doing so
      // would eat `memos n` back to `memos ` when the line is not runnable yet).
      else if (!inCommandMode) setQuery(`${item.command.command} `)
    } else if (item.type === 'command_sub' || item.type === 'command_choice') {
      setQuery(completeToken(query, item.name))
    } else if (item.type === 'quick_action') {
      item.action()
    } else if (item.type === 'builtin_tool') {
      recordUsage(`tool:${item.tool.id}`)
      if (item.tool.quick_panel) {
        openStageForTool(item.tool)
      } else {
        openToolFullPage(item.tool)
      }
    } else if (item.type === 'mac_app') {
      recordUsage(`app:${item.app.id}`)
      await desktopBridge.launchApp(item.app.path)
      if (isNativeLauncherView()) onClose?.()
    } else if (item.type === 'vault_capsule') {
      recordUsage(`capsule:${item.capsule.relpath}`)
      // On native launcher hand off to the system browser via backend `open`, then dismiss the panel.
      try {
        await desktopBridge.openCapsule(item.capsule.url)
        setOpenError('')
        if (isNativeLauncherView()) onClose?.()
      } catch (e) {
        setOpenError(e instanceof Error ? e.message : String(e))
      }
    }
  }

  type SheetAction = {
    id: string
    label: string
    hint?: string
    icon: IconName
    run: () => void | Promise<void>
  }

  const selectedItem = matchedItems[selectedIndex]
  const selectedItemActions = useMemo<SheetAction[]>(() => {
    if (!selectedItem || stageTool) return []
    const actions: SheetAction[] = []

    const appendPluginTransfers = (payload: string, kindHint?: string) => {
      if (!payload) return
      const detected = detectClipboardKinds({
        id: 0,
        kind: kindHint || 'text',
        content: payload,
        updated_at: Math.floor(Date.now() / 1000),
      })
      const specific = detected.filter((k) => k !== 'text')
      const matchKinds = specific.length ? specific : detected
      for (const tool of orderedBuiltinTools) {
        const accepts = (tool.accepts ?? []).map((a) => a.toLowerCase())
        if (!accepts.length) continue
        if (!matchKinds.some((k) => accepts.includes(k))) continue
        actions.push({
          id: `send_${tool.id}`,
          label: t('launcher.actionSendToPlugin', { name: tool.name }),
          icon: 'arrowUpRight',
          run: () => sendPayloadToTool(tool, payload),
        })
      }
    }

    if (selectedItem.type === 'instant_answer') {
      const ans = selectedItem.answer
      actions.push({
        id: 'copy_primary',
        label: t('launcher.copy'),
        hint: ans.copyValue,
        icon: 'copy',
        run: () => copyTextWithFeedback(ans.copyValue),
      })
      actions.push({
        id: 'copy_paste',
        label: t('launcher.actionCopyAndPaste'),
        icon: 'clipboard',
        run: async () => {
          const res = await requestQuickPaste(ans.copyValue, true).catch(() => null)
          if (res?.code === 'copied_need_ax') flashCopiedToast(t('quickPanel.copiedNeedAx'))
          else if (!res?.pasted) flashCopiedToast()
        },
      })
      for (const alt of ans.alts) {
        if (alt.value === ans.copyValue) continue
        actions.push({
          id: `alt_${alt.label}`,
          label: t('launcher.actionCopyValue', { label: alt.label }),
          hint: alt.value,
          icon: 'copy',
          run: () => copyTextWithFeedback(alt.value),
        })
      }
      appendPluginTransfers(ans.copyValue, ans.kind === 'color' ? 'color' : 'text')
    } else if (selectedItem.type === 'context_suggestion') {
      const s = selectedItem.suggestion
      actions.push({
        id: 'ctx_run',
        label: s.title,
        icon: 'arrowUpRight',
        run: () => executeItem(selectedItem),
      })
      if (s.rawContent) {
        actions.push({
          id: 'ctx_copy_raw',
          label: t('launcher.actionCopyRawClipboard'),
          icon: 'copy',
          run: () => copyTextWithFeedback(s.rawContent),
        })
      }
      if (builtinTools.some((tl) => tl.id === 'clipboard')) {
        actions.push({
          id: 'ctx_open_cb',
          label: t('launcher.actionOpenClipboardHistory'),
          icon: 'clipboard',
          run: () => onSelectTool('clipboard'),
        })
      }
      appendPluginTransfers(s.rawContent, s.detectedKind)
    } else if (selectedItem.type === 'builtin_tool') {
      const tl = selectedItem.tool
      actions.push({
        id: 'tool_open',
        label: tl.quick_panel ? t('launcher.open') : t('launcher.actionOpenStandalone'),
        icon: 'arrowUpRight',
        run: () => executeItem(selectedItem),
      })
      if (tl.panel && tl.quick_panel) {
        actions.push({
          id: 'tool_full',
          label: t('launcher.actionOpenStandalone'),
          icon: 'external',
          run: () => {
            recordUsage(`tool:${tl.id}`)
            openToolFullPage(tl)
          },
        })
      }
      actions.push({
        id: 'tool_workbench',
        label: t('launcher.actionOpenWorkbench'),
        hint: '⌘O',
        icon: 'home',
        run: () => {
          recordUsage(`tool:${tl.id}`)
          openInWorkbenchFrame(tl.id)
        },
      })
      if (selectedItem.commandEntry) {
        const cmdName = selectedItem.commandEntry.command
        actions.push({
          id: 'tool_cmd',
          label: t('launcher.actionEnterCommandMode'),
          icon: 'terminal',
          run: () => setQuery(`${cmdName} `),
        })
      }
      if (onToggleFavorite) {
        const isFav = favoriteSet.has(tl.id)
        actions.push({
          id: 'tool_fav',
          label: isFav ? t('launcher.actionToggleFavoriteRemove') : t('launcher.actionToggleFavoriteAdd'),
          icon: 'star',
          run: () => onToggleFavorite(tl.id),
        })
      }
      if (tl.panel || tl.quick_panel) {
        actions.push({
          id: 'tool_popout',
          label: t('launcher.actionPopoutWindow'),
          hint: '⌘⇧P',
          icon: 'pin',
          run: () => {
            recordUsage(`tool:${tl.id}`)
            popoutPanel(tl.panel || tl.quick_panel || '', tl.name)
          },
        })
      }
      if (tl.panel) {
        actions.push({
          id: 'tool_copy_url',
          label: t('launcher.actionCopyUrl'),
          icon: 'link',
          run: () => copyTextWithFeedback(tl.panel || ''),
        })
      }
    } else if (selectedItem.type === 'vault_capsule') {
      const cap = selectedItem.capsule
      if (onToggleFavorite) {
        const favId = `capsule:${cap.relpath}`
        const isFav = favoriteSet.has(favId)
        actions.push({
          id: 'cap_fav',
          label: isFav ? t('launcher.actionToggleFavoriteRemove') : t('launcher.actionToggleFavoriteAdd'),
          icon: 'star',
          run: () => onToggleFavorite(favId),
        })
      }
      actions.push({
        id: 'cap_open',
        label: t('launcher.open'),
        icon: 'external',
        run: () => executeItem(selectedItem),
      })
      actions.push({
        id: 'cap_popout',
        label: t('launcher.actionPopoutWindow'),
        icon: 'pin',
        run: () => {
          recordUsage(`capsule:${cap.relpath}`)
          popoutPanel(cap.url_path || cap.url, vaultCapsuleTitle(cap))
        },
      })
      actions.push({
        id: 'cap_copy_url',
        label: t('launcher.actionCopyUrl'),
        icon: 'link',
        run: () => copyTextWithFeedback(cap.url),
      })
      appendPluginTransfers(cap.url, 'url')
    } else if (selectedItem.type === 'mac_app') {
      const app = selectedItem.app
      actions.push({
        id: 'app_launch',
        label: t('launcher.launch'),
        icon: 'arrowUpRight',
        run: () => executeItem(selectedItem),
      })
      actions.push({
        id: 'app_copy_path',
        label: t('launcher.actionCopyPath'),
        icon: 'copy',
        run: () => copyTextWithFeedback(app.path),
      })
    } else if (selectedItem.type === 'command') {
      const cmd = selectedItem.command
      actions.push({
        id: 'cmd_run',
        label: selectedItem.parsed.ready ? t('launcher.run') : t('launcher.commandEnterArguments'),
        icon: 'terminal',
        run: () => executeItem(selectedItem),
      })
      if (cmd.tool) {
        actions.push({
          id: 'cmd_workbench',
          label: t('launcher.actionOpenWorkbench'),
          hint: '⌘O',
          icon: 'home',
          run: () => openInWorkbenchFrame(cmd.tool),
        })
      }
    }
    return actions
  }, [
    selectedItem,
    stageTool,
    orderedBuiltinTools,
    builtinTools,
    favoriteSet,
    onToggleFavorite,
    onSelectTool,
    openToolFullPage,
    openInWorkbenchFrame,
    popoutPanel,
    copyTextWithFeedback,
    flashCopiedToast,
    recordUsage,
    sendPayloadToTool,
    t,
  ])

  const selectedItemActionsRef = useRef<SheetAction[]>([])
  selectedItemActionsRef.current = selectedItemActions

  // Direct global shortcut handoff (`launcher.shortcuts` -> `ihub:open-tool` event or `?stage=<id>`).
  const activateDirectTool = useCallback(
    (toolId: string) => {
      const id = toolId.trim()
      if (!id) return
      if (id === 'clipboard') {
        onSelectTool('clipboard')
        return
      }
      if (id === 'dashboard' || id === 'settings' || id === 'capsules') {
        if (id === 'settings') onOpenSettings()
        else onSelectTool(id)
        return
      }
      const matched = builtinTools.find((tl) => tl.id === id)
      if (matched) {
        recordUsage(`tool:${matched.id}`)
        if (matched.quick_panel) {
          openStageForTool(matched)
          return
        }
        const linked = commands.find((c) => c.tool === matched.id || (matched.command && c.command === matched.command))
        if (linked) {
          setQuery(`${linked.command} `)
          requestAnimationFrame(() => inputRef.current?.focus())
          return
        }
        openToolFullPage(matched)
      }
    },
    [builtinTools, commands, onOpenSettings, onSelectTool, openStageForTool, openToolFullPage, recordUsage],
  )

  const initialStageConsumedRef = useRef(false)
  useEffect(() => {
    if (initialStageConsumedRef.current || builtinTools.length === 0) return
    const params = new URLSearchParams(window.location.search)
    const target = params.get('stage')
    if (target) {
      initialStageConsumedRef.current = true
      activateDirectTool(target)
    }
  }, [builtinTools, activateDirectTool])

  useEffect(() => {
    const onDirect = (e: Event) => {
      const detail = (e as CustomEvent<{ tool?: string }>).detail
      if (detail?.tool) activateDirectTool(detail.tool)
    }
    window.addEventListener('ihub:open-tool', onDirect)
    return () => window.removeEventListener('ihub:open-tool', onDirect)
  }, [activateDirectTool])

  const commandHumanText = !result
    ? ''
    : result.ok
      ? result.text.trim()
      : [
          result.error.trim(),
          (result.stderr || (result.data ? '' : result.text)).trim(),
        ]
          .filter((part, idx) => part && (idx === 0 || (part !== result.error.trim() && !result.error.includes(part))))
          .join('\n\n')
  const commandRawText = !result
    ? ''
    : result.data !== null && result.data !== undefined
      ? JSON.stringify(result.data, null, 2)
      : result.text
  const commandOutput = showRawJSON ? commandRawText : commandHumanText
  const resultHint = result?.hint?.trim() || ''
  const showHint = Boolean(resultHint && !commandOutput.includes(resultHint))
  const resultLink = findCommandResultLink(result?.data)
  const missingHint = !parsedCommand
    ? ''
    : parsedCommand.missing === 'subcommand'
      ? t('launcher.commandPickSubcommand')
      : parsedCommand.missing === 'unknown-subcommand'
        ? t('launcher.commandNoSubcommand')
        : parsedCommand.missing === 'too-many-arguments'
          ? t('launcher.commandTooManyArgs')
          : parsedCommand.missing === 'terminal-only'
            ? t('launcher.commandTerminalOnly')
            : parsedCommand.missing
              ? t('launcher.commandNeedsValue', { name: parsedCommand.missing })
              : ''

  return (
    <div
      className="ui-launcher flex flex-col h-full select-none overflow-hidden"
      data-launcher
    >
      {/* Top search bar: icon + settled command chips + argument field + actions */}
      <div className="ui-launcher__bar">
        {stageTool ? (
          <ToolIcon icon={stageTool.app_icon || stageTool.icon} fallback="plugin" size={17} />
        ) : (
          <Icon name="search" size={17} className="text-[var(--ink-text-3)] shrink-0" />
        )}
        <div className="ui-launcher__cmdline">
          {cmdParts && cmdParts.chips.length > 0 && (
            <div className="ui-launcher__chips" onClick={() => inputRef.current?.focus()}>
              {cmdParts.chips.map((chip, index) => (
                <span key={`${chip}-${index}`} className="ui-launcher__chip" data-command-chip>
                  <span className="truncate">{chip}</span>
                  <button
                    type="button"
                    className="ui-launcher__chip-x"
                    aria-label={t('launcher.commandRemoveSegment', { name: chip })}
                    title={t('launcher.commandRemoveSegment', { name: chip })}
                    onClick={(e) => {
                      e.stopPropagation()
                      removeChip(index)
                    }}
                  >
                    <Icon name="close" size={9} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <input
            ref={inputRef}
            type="text"
            value={cmdParts ? cmdParts.arg : query}
            onChange={handleChange}
            onPaste={handlePaste}
            onCompositionStart={() => {
              composingRef.current = true
              setImeComposing(true)
            }}
            onCompositionEnd={() => {
              composingRef.current = false
              setImeComposing(false)
              setImeBlocked(false)
            }}
            onKeyDown={handleKeyDown}
            placeholder={cmdParts ? commandPlaceholder : stageTool ? t('launcher.stageInputPlaceholder', { name: stageTool.name }) : t('launcher.searchPlaceholder')}
            aria-label={t('launcher.search')}
            className={`ui-launcher__input${cmdParts ? ' ui-launcher__input--arg' : ''}`}
            // WKWebView capitalises the first letter like a sentence and tries to autocorrect it:
            // `zdic` would arrive as `Zdic` (or get rewritten to a dictionary word) and stop matching
            // the declared command name. A command box is not prose — turn the helpers off.
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        {stageTool && (
          <>
            <button
              type="button"
              onClick={() => popoutPanel(stageTool.panel || stageTool.quick_panel || '', stageTool.name)}
              title={t('launcher.popoutTooltip')}
              aria-label={t('launcher.popoutTooltip')}
              className="ui-btn ui-btn--ghost ui-btn--sm"
            >
              <Icon name="pin" size={12} />
              <span>{t('launcher.popoutShort')}</span>
            </button>
            <button
              type="button"
              onClick={() => openPanelInBrowser(stageTool.panel || stageTool.quick_panel || '')}
              title={t('launcher.commandOpenPanel')}
              aria-label={t('launcher.commandOpenPanel')}
              className="ui-btn ui-btn--ghost ui-btn--sm"
            >
              <Icon name="arrowUpRight" size={12} />
              <span>{t('launcher.quickFullPanel')}</span>
            </button>
          </>
        )}
        {query && !stageTool && (
          <button
            onClick={() => setQuery('')}
            className="ui-btn ui-btn--ghost ui-btn--sm"
            tabIndex={-1}
            aria-label={t('launcher.clearSearch')}
          >
            <Icon name="close" size={12} />
            {t('launcher.clear')}
          </button>
        )}
        <div className="flex items-center gap-1 border-l border-[var(--ink-line)] pl-2 ml-1">
          <button
            onClick={() => onSelectTool('dashboard')}
            title={t('launcher.backToWorkbench')}
            className="ui-btn ui-btn--ghost"
          >
            <Icon name="home" />
            <span>{t('launcher.workbench')}</span>
          </button>
          {onTogglePin && (
            <button
              onClick={onTogglePin}
              aria-pressed={isPinned}
              title={isPinned ? t('launcher.pinnedTooltip') : t('launcher.pinTooltip')}
              className={`ui-btn ui-btn--ghost ${isPinned ? 'ui-btn--on' : ''}`}
            >
              <Icon name={isPinned ? 'pin' : 'pinOff'} />
              <span>{isPinned ? t('launcher.pinned') : t('launcher.pin')}</span>
            </button>
          )}
          {onToggleTheme && (
            <button
              onClick={onToggleTheme}
              title={theme === 'light' ? t('launcher.themeToDark') : t('launcher.themeToLight')}
              className="ui-btn ui-btn--ghost ui-btn--icon"
              aria-label={t('launcher.toggleTheme')}
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={15} />
            </button>
          )}
          <button
            onClick={onOpenSettings}
            title={t('launcher.openSettingsTooltip')}
            className="ui-btn ui-btn--ghost ui-btn--icon"
            aria-label={t('launcher.openSettings')}
          >
            <Icon name="settings" />
          </button>
        </div>
      </div>

      {stageTool ? (
        <div className="ui-launcher__stage" data-stage-tool={stageTool.id}>
          <QuickPanelHost
            bare
            view={{
              kind: 'plugin',
              id: stageTool.id,
              name: stageTool.name,
              icon: stageTool.icon,
              appIcon: stageTool.app_icon,
              quickPanel: stageTool.quick_panel || '',
              panel: stageTool.panel,
            }}
            theme={theme === 'dark' ? 'dark' : 'light'}
            pinned={isPinned}
            stagePayload={stagePayload}
            submitNonce={submitNonce}
            composing={imeComposing}
            navSignal={navSignal}
            onBack={() => requestAnimationFrame(() => inputRef.current?.focus())}
            onClose={() => {
              closeStage()
              onClose?.()
            }}
            onDismissStage={closeStage}
          />
        </div>
      ) : (
      <>
      {result && (
        <div
          className={`ui-launcher__result${showListResult ? ' ui-launcher__result--list' : ''}`}
          data-command-result
          data-result-view={showListResult ? resultRenderMode : 'text'}
          role="status"
        >
          <div className="ui-launcher__result-head">
            <Icon name={result.ok ? 'check' : 'warning'} size={13} />
            <span className="font-medium truncate">
              ihub {result.command}
              {result.sub ? ` ${result.sub}` : ''}
            </span>
            <span className="ui-meta shrink-0">
              {result.exit === 0
                ? t('launcher.commandExitOk')
                : t('launcher.commandExitCode', { code: result.exit })}
              {' · '}
              {result.duration_ms}ms
            </span>
            <div className="ui-launcher__result-actions">
              <button
                type="button"
                onClick={() => setShowRawJSON((v) => !v)}
                className="ui-launcher__result-btn font-medium"
                title={showRawJSON ? t('launcher.commandToggleText') : t('launcher.commandToggleJSON')}
                aria-label={showRawJSON ? t('launcher.commandToggleText') : t('launcher.commandToggleJSON')}
              >
                {showRawJSON ? t('launcher.commandToggleText') : 'JSON'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const text = commandOutput || t('launcher.commandNoOutput')
                  void navigator.clipboard
                    .writeText(text)
                    .then(() => {
                      setCopiedOutput(true)
                      window.setTimeout(() => setCopiedOutput(false), 1500)
                    })
                    .catch(() => {})
                }}
                className="ui-launcher__result-btn"
                title={t('launcher.commandCopy')}
                aria-label={t('launcher.commandCopy')}
              >
                <Icon name={copiedOutput ? 'check' : 'copy'} size={12} />
              </button>
              {resultLink && (
                <button
                  type="button"
                  onClick={() => {
                    void api.openExternalUrl(resultLink).catch(() => {})
                  }}
                  className="ui-launcher__result-btn"
                  title={t('launcher.commandOpenLink')}
                  aria-label={t('launcher.commandOpenLink')}
                >
                  <Icon name="external" size={12} />
                </button>
              )}
              {resultPanelUrl && (
                <button
                  type="button"
                  onClick={() => openPanelInBrowser(resultPanelUrl)}
                  className="ui-launcher__result-btn"
                  title={t('launcher.commandOpenPanel')}
                  aria-label={t('launcher.commandOpenPanel')}
                >
                  <Icon name="arrowUpRight" size={12} />
                </button>
              )}
              <button
                type="button"
                onClick={() => setResult(null)}
                className="ui-launcher__result-btn"
                aria-label={t('launcher.commandCloseResult')}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          </div>
          {listResultItems ? (
            listResultItems.length === 0 ? (
              <div className="ui-launcher__output">{t('launcher.commandListEmpty')}</div>
            ) : resultRenderMode === 'grid' ? (
              <div ref={resultListRef} className="ui-launcher__grid-result" data-result-grid>
                {listResultItems.map((item, index) => {
                  const selected = index === listIndex
                  return (
                    <button
                      key={`${item.title}-${index}`}
                      type="button"
                      data-selected={selected}
                      data-command-list-item
                      className={`ui-launcher__grid-card ${selected ? 'is-selected' : ''}`}
                      onMouseEnter={() => setListIndex(index)}
                      onClick={() => void activateListItem(item, index)}
                    >
                      <div className="ui-launcher__grid-media">
                        {item.swatch ? (
                          <span className="ui-launcher__grid-swatch" style={{ background: item.swatch }} />
                        ) : item.image ? (
                          <img src={item.image} alt="" loading="lazy" className="ui-launcher__grid-img" />
                        ) : (
                          <span className="ui-launcher__grid-glyph">{item.title.slice(0, 2).toUpperCase()}</span>
                        )}
                      </div>
                      <div className="ui-launcher__result-item-title truncate w-full text-left">{item.title}</div>
                      {item.subtitle && (
                        <div className="ui-meta truncate w-full text-left">{item.subtitle}</div>
                      )}
                      {copiedListIndex === index && (
                        <span className="ui-launcher__result-item-badge mt-1">{t('launcher.commandCopied')}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            ) : resultRenderMode === 'list-detail' ? (
              <div className="ui-launcher__split" data-result-split>
                <div ref={resultListRef} className="ui-launcher__split-list">
                  {listResultItems.map((item, index) => {
                    const selected = index === listIndex
                    return (
                      <div
                        key={`${item.title}-${index}`}
                        data-selected={selected}
                        data-command-list-item
                        className={`ui-launcher__row ${selected ? 'is-selected' : ''}`}
                        onMouseEnter={() => setListIndex(index)}
                        onClick={() => void activateListItem(item, index)}
                      >
                        {item.swatch && (
                          <span className="ui-launcher__swatch" style={{ background: item.swatch }} />
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="ui-launcher__result-item-title truncate">{item.title}</span>
                            {item.badge && (
                              <span className="ui-launcher__result-item-badge">{item.badge}</span>
                            )}
                          </div>
                          {item.subtitle && <div className="ui-meta truncate mt-0.5">{item.subtitle}</div>}
                        </div>
                      </div>
                    )
                  })}
                </div>
                {(() => {
                  const active = listResultItems[listIndex] ?? listResultItems[0]
                  if (!active) return null
                  const mdBlocks = active.detail ? parseMarkdownBlocks(active.detail) : []
                  return (
                    <div className="ui-launcher__split-detail" data-result-detail>
                      <div className="flex items-center gap-2 mb-2">
                        {active.swatch && (
                          <span className="ui-launcher__swatch" style={{ background: active.swatch }} />
                        )}
                        <h4 className="text-sm font-semibold text-[var(--ink-text)] truncate">{active.title}</h4>
                        {active.badge && (
                          <span className="ui-launcher__result-item-badge ml-auto">{active.badge}</span>
                        )}
                      </div>
                      {active.image && (
                        <img src={active.image} alt="" className="ui-launcher__detail-img mb-2" />
                      )}
                      {active.subtitle && !active.detail && (
                        <p className="text-xs text-[var(--ink-text-2)] mb-2">{active.subtitle}</p>
                      )}
                      {active.fields && active.fields.length > 0 && (
                        <dl className="ui-launcher__detail-fields">
                          {active.fields.map((f, fi) => (
                            <div key={`${f.label}-${fi}`} className="ui-launcher__detail-field">
                              <dt>{f.label}</dt>
                              <dd>{f.value}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      {mdBlocks.length > 0 && (
                        <div className="ui-launcher__detail-md">
                          {mdBlocks.map((b, bi) => {
                            if (b.kind === 'heading') {
                              return <div key={bi} className="ui-launcher__md-h">{b.text}</div>
                            }
                            if (b.kind === 'list') {
                              return (
                                <ul key={bi} className="ui-launcher__md-ul">
                                  {b.items.map((li, lii) => (
                                    <li key={lii}>{li}</li>
                                  ))}
                                </ul>
                              )
                            }
                            if (b.kind === 'code') {
                              return <pre key={bi} className="ui-launcher__md-code">{b.code}</pre>
                            }
                            return <p key={bi} className="ui-launcher__md-p">{b.text}</p>
                          })}
                        </div>
                      )}
                      {copiedListIndex === listIndex && (
                        <div className="ui-meta mt-2 text-[var(--ink-text)]">
                          <Icon name="check" size={12} /> {t('launcher.commandCopied')}
                        </div>
                      )}
                    </div>
                  )
                })()}
              </div>
            ) : (
              <div ref={resultListRef} className="ui-launcher__list-result">
                {listResultItems.map((item, index) => {
                  const selected = index === listIndex
                  return (
                    <div
                      key={`${item.title}-${index}`}
                      data-selected={selected}
                      data-command-list-item
                      className={`ui-launcher__row ${selected ? 'is-selected' : ''}`}
                      onMouseEnter={() => setListIndex(index)}
                      onClick={() => void activateListItem(item, index)}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="ui-launcher__result-item-title truncate">{item.title}</span>
                          {item.badge && (
                            <span className="ui-launcher__result-item-badge">{item.badge}</span>
                          )}
                        </div>
                        {item.subtitle && (
                          <div className="ui-meta truncate mt-0.5">{item.subtitle}</div>
                        )}
                      </div>
                      {selected && (
                        <span className="ui-launcher__result-item-action flex items-center gap-1">
                          {copiedListIndex === index ? (
                            <>
                              <Icon name="check" size={12} />
                              {t('launcher.commandCopied')}
                            </>
                          ) : item.copy ? (
                            <>
                              <kbd className="ui-kbd">↵</kbd>
                              {t('launcher.commandCopyItem')}
                            </>
                          ) : item.url ? (
                            <>
                              <kbd className="ui-kbd">↵</kbd>
                              {t('launcher.commandOpenItem')}
                            </>
                          ) : null}
                        </span>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          ) : (
            <pre className={`ui-launcher__output${showRawJSON ? ' ui-launcher__output--raw' : ''}`}>
              {commandOutput || t('launcher.commandNoOutput')}
            </pre>
          )}
          {showHint && <div className="ui-launcher__result-hint">{resultHint}</div>}
        </div>
      )}

      <div ref={listRef} className="ui-launcher__list flex-1 min-h-0 overflow-y-auto p-2 space-y-0.5">
        {matchedItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-48 text-[var(--ink-text-3)] text-sm gap-1">
            <Icon name="search" size={20} className="mb-1 opacity-60" />
            <span className="text-[var(--ink-text-2)]">
              {t('launcher.noResults', { query })}
            </span>
            <span className="ui-meta">{t('launcher.noResultsHint')}</span>
          </div>
        ) : (
          matchedItems.map((item, index) => {
            const isSelected = index === selectedIndex
            return (
              <div
                key={item.id}
                data-selected={isSelected}
                data-item-type={item.type}
                data-tool-id={item.type === 'builtin_tool' ? item.tool.id : undefined}
                onClick={() => executeItem(item)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setSelectedIndex(index)
                  setActionSheetIndex(0)
                  setActionSheetOpen(true)
                }}
                onMouseEnter={() => setSelectedIndex(index)}
                className={`ui-launcher__row ${isSelected ? 'is-selected' : ''}`}
              >
                <div
                  className={`ui-launcher__icon${
                    (item.type === 'mac_app' && item.icon) ||
                    (item.type === 'quick_action' && isImageIcon(item.icon)) ||
                    (item.type === 'builtin_tool' && isImageIcon(item.app_icon)) ||
                    (item.type === 'context_suggestion' && isImageIcon(item.app_icon)) ||
                    (item.type === 'vault_capsule' && isImageIcon(item.iconSrc || item.icon))
                      ? ' ui-launcher__icon--bare'
                      : ''
                  }`}
                >
                  {item.type === 'instant_answer' && item.answer.swatch ? (
                    <span className="ui-launcher__swatch" style={{ background: item.answer.swatch }} />
                  ) : item.type === 'instant_answer' ? (
                    <Icon name={item.icon} size={16} />
                  ) : item.type === 'context_suggestion' && item.swatch ? (
                    <span className="ui-launcher__swatch" style={{ background: item.swatch }} />
                  ) : item.type === 'context_suggestion' ? (
                    <ToolIcon icon={item.app_icon || item.icon} fallback="clipboard" size={16} />
                  ) : item.type === 'mac_app' && item.icon ? (
                    <img src={item.icon} alt="" loading="lazy" className="w-7 h-7 object-contain" />
                  ) : item.type === 'mac_app' ? (
                    <span className="text-sm font-semibold text-neutral-400">
                      {item.title.slice(0, 1).toUpperCase()}
                    </span>
                  ) : item.type === 'vault_capsule' ? (
                    // Bookmark-style icon (data: / https:) or a declared emoji label; ToolIcon draws
                    // both and falls back to the capsule glyph when an image fails to load.
                    <ToolIcon icon={item.iconSrc || item.icon} fallback="capsule" size={16} />
                  ) : item.type === 'command_choice' ? (
                    <Icon name="check" size={14} />
                  ) : item.type === 'builtin_tool' ? (
                    <ToolIcon icon={item.app_icon || item.icon} fallback="plugin" size={16} />
                  ) : (
                    <ToolIcon icon={item.icon} fallback="plugin" size={16} />
                  )}
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium truncate text-[var(--ink-text)]">
                      {item.title}
                    </span>
                    {item.type === 'instant_answer' && (
                      <span className="ui-badge ui-badge--identity">{t('launcher.badgeInstant')}</span>
                    )}
                    {item.type === 'context_suggestion' && (
                      <span className="ui-badge ui-badge--identity">{t('launcher.badgeContext')}</span>
                    )}
                    {item.type === 'builtin_tool' && <span className="ui-badge">{t('launcher.badgeTool')}</span>}
                    {item.type === 'vault_capsule' && (
                      <span className="ui-badge ui-badge--identity">{t('launcher.badgeCapsule')}</span>
                    )}
                    {item.type === 'quick_action' && <span className="ui-badge">{t('launcher.badgeAction')}</span>}
                    {item.type === 'command' && (
                      <span className="ui-badge ui-badge--identity">{t('launcher.badgeCommand')}</span>
                    )}
                    {(item.type === 'command_sub' || item.type === 'command_choice') && (
                      <span className="ui-badge">{t('launcher.badgeArgument')}</span>
                    )}
                    {item.type === 'mac_app' && <span className="ui-badge">{t('launcher.badgeApp')}</span>}
                  </div>
                  <div className="ui-meta truncate mt-0.5">{item.subtitle}</div>
                </div>

                {isSelected && (
                  <div className="shrink-0 flex items-center gap-1.5 ui-meta">
                    {item.type === 'builtin_tool' && item.commandEntry && !inCommandMode && (
                      <span className="flex items-center gap-1">
                        <kbd className="ui-kbd">Tab</kbd>
                        <span>{t('launcher.commandArguments')}</span>
                      </span>
                    )}
                    <kbd className="ui-kbd">↵</kbd>
                    <span>
                      {item.type === 'instant_answer'
                        ? t('launcher.copy')
                        : item.type === 'context_suggestion'
                          ? item.suggestion.action.kind === 'copy_text'
                            ? t('launcher.copy')
                            : t('launcher.open')
                          : item.type === 'command'
                            ? item.parsed.ready
                              ? t('launcher.run')
                              : t('launcher.commandEnterArguments')
                            : item.type === 'command_sub' || item.type === 'command_choice'
                              ? t('launcher.commandComplete')
                              : item.type === 'mac_app'
                                ? t('launcher.launch')
                                : t('launcher.open')}
                    </span>
                  </div>
                )}

                {(item.type === 'builtin_tool' || item.type === 'vault_capsule') && onToggleFavorite && (() => {
                  const favId = item.type === 'builtin_tool' ? item.tool.id : `capsule:${item.capsule.relpath}`
                  const isFav = favoriteSet.has(favId)
                  return (
                    <button
                      type="button"
                      className={`ui-launcher__star ${isFav ? 'is-fav' : ''}`}
                      data-favorite-toggle={favId}
                      aria-pressed={isFav}
                      aria-label={
                        isFav ? t('launcher.unfavoriteTooltip') : t('launcher.favoriteTooltip')
                      }
                      title={
                        isFav ? t('launcher.unfavoriteTooltip') : t('launcher.favoriteTooltip')
                      }
                      tabIndex={-1}
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleFavorite(favId)
                      }}
                    >
                      <Icon name="star" size={14} {...(isFav ? { fill: 'currentColor' } : {})} />
                    </button>
                  )
                })()}
              </div>
            )
          })
        )}
      </div>

      </>
      )}

      {actionSheetOpen && selectedItem && selectedItemActions.length > 0 && (
        <div
          className="ui-launcher__actions-backdrop"
          data-action-sheet
          onClick={() => {
            setActionSheetOpen(false)
            requestAnimationFrame(() => inputRef.current?.focus())
          }}
        >
          <div
            className="ui-launcher__actions-sheet"
            role="menu"
            aria-label={t('launcher.actionsTitle', { title: selectedItem.title })}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ui-launcher__actions-head">
              <span className="truncate">{t('launcher.actionsTitle', { title: selectedItem.title })}</span>
              <kbd className="ui-kbd">Esc</kbd>
            </div>
            <div className="ui-launcher__actions-list">
              {selectedItemActions.map((act, idx) => (
                <button
                  key={act.id}
                  type="button"
                  role="menuitem"
                  data-selected={idx === actionSheetIndex}
                  className={`ui-launcher__action-row ${idx === actionSheetIndex ? 'is-selected' : ''}`}
                  onMouseEnter={() => setActionSheetIndex(idx)}
                  onClick={() => {
                    setActionSheetOpen(false)
                    void act.run()
                    requestAnimationFrame(() => inputRef.current?.focus())
                  }}
                >
                  <Icon name={act.icon} size={13} />
                  <span className="truncate">{act.label}</span>
                  {act.hint && <span className="ui-launcher__action-row-hint">{act.hint}</span>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="ui-launcher__foot">
        <div className="ui-foot-group">
          {copiedToast ? (
            <span className="ui-foot-item text-[var(--ink-text)]" data-copied-toast>
              <Icon name="check" size={12} /> {copiedToast}
            </span>
          ) : imeBlocked ? (
            <span className="ui-foot-item text-[var(--ink-warn-text)]" data-ime-blocked>
              <Icon name="info" size={12} /> {t('launcher.commandImeBlocked')}
            </span>
          ) : stageTool ? (
            <span className="ui-foot-item" data-stage-hint>
              <kbd className="ui-kbd">↵</kbd> {t('launcher.stageSubmit')}
            </span>
          ) : inCommandMode && parsedCommand ? (
            running ? (
              <span className="ui-foot-item">
                <Icon name="refresh" size={12} /> {t('launcher.commandRunning')}
              </span>
            ) : parsedCommand.ready ? (
              <span className="ui-foot-item" title={t('launcher.commandRunHint')}>
                <kbd className="ui-kbd">↵</kbd> {t('launcher.run')}
              </span>
            ) : (
              <span className="ui-foot-item ui-foot-truncate" data-command-hint title={missingHint}>
                <Icon name="info" size={12} /> {missingHint}
              </span>
            )
          ) : null}
          {canBrowseCommandHistory ? (
            <span className="ui-foot-item">
              <kbd className="ui-kbd">↑↓</kbd> {t('launcher.historyHint')}
            </span>
          ) : !stageTool && !(inCommandMode && parsedCommand && !parsedCommand.ready) ? (
            <span className="ui-foot-item">
              <kbd className="ui-kbd">↑↓</kbd> {t('launcher.navigate')}
            </span>
          ) : null}
          {stageTool && (
            <span className="ui-foot-item">
              <kbd className="ui-kbd">↑↓</kbd> {t('launcher.navigate')}
            </span>
          )}
          <span className="ui-foot-item">
            <kbd className="ui-kbd">Esc</kbd>{' '}
            {actionSheetOpen
              ? t('launcher.exit')
              : stageTool
                ? t('quickPanel.backShort')
                : result
                  ? t('launcher.commandCloseResult')
                  : t('launcher.exit')}
          </span>
        </div>
        <div className="ui-foot-group ui-foot-right">
          {(apiError || openError) && (
            <span className="ui-foot-item truncate text-[var(--ink-warn-text)]" title={apiError || openError}>
              <Icon name="warning" size={12} /> {apiError || openError}
            </span>
          )}
          {!stageTool && !showListResult && selectedItemActions.length > 0 && (
            <button
              type="button"
              className="ui-foot-btn"
              onClick={() => {
                setActionSheetIndex(0)
                setActionSheetOpen((v) => !v)
              }}
            >
              <kbd className="ui-kbd">⌘K</kbd> <span>{t('launcher.actions')}</span>
            </button>
          )}
          {(stageTool ||
            resultPanelUrl ||
            (matchedItems[selectedIndex]?.type === 'builtin_tool' &&
              Boolean(matchedItems[selectedIndex].tool.panel || matchedItems[selectedIndex].commandEntry?.panel)) ||
            (matchedItems[selectedIndex]?.type === 'command' &&
              Boolean(matchedItems[selectedIndex].command.panel))) && (
            <span className="ui-foot-item">
              <kbd className="ui-kbd">⌘O</kbd> {t('launcher.commandOpenPanelShort')}
            </span>
          )}
          {!stageTool && (
            <span className="ui-foot-item hidden xl:inline-flex">
              {t('launcher.footerCounts', { tools: builtinTools.length, capsules: vaultCapsules.length })}
            </span>
          )}
          <button
            type="button"
            onClick={onEditHotkey}
            title={t('launcher.editHotkeyTooltip')}
            className="ui-foot-btn"
          >
            <kbd className="ui-kbd">{formatHotkey(hotkey).replace(/\s+/g, '')}</kbd>
          </button>
        </div>
      </div>
    </div>
  )
}

/** Find a safe http(s) link in a command's JSON payload (top-level url or result.url). */
function findCommandResultLink(data: unknown): string {
  if (!data || typeof data !== 'object') return ''
  const rec = data as Record<string, unknown>
  const candidates = [
    typeof rec.url === 'string' ? rec.url : '',
    rec.result && typeof rec.result === 'object' && typeof (rec.result as Record<string, unknown>).url === 'string'
      ? ((rec.result as Record<string, unknown>).url as string)
      : '',
  ]
  for (const c of candidates) {
    if (c.startsWith('https://') || c.startsWith('http://')) return c
  }
  return ''
}

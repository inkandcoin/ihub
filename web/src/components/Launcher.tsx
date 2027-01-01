import React, { useEffect, useMemo, useRef, useState } from 'react'
import { desktopBridge, formatHotkey, isNativeLauncherView, type MacApp } from '../desktopBridge'
import { capsules as vaultCapsulesApi, api, type CommandRunResult, type VaultCapsule } from '../api'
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
import { fuzzyMatch } from '../searchUtils'
import { Icon } from './icons/Icon'
import { isImageIcon, ToolIcon } from './icons/ToolIcon'
import { useI18n } from '../i18n'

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
}

interface LauncherProps {
  builtinTools: BuiltinToolItem[]
  onSelectTool: (toolId: string, initialQuery?: string) => void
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
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [apps, setApps] = useState<MacApp[]>([])
  /** Library HTML capsules (`/api/capsules`, capsules_dir is auto-scanned: no manifest, just drop files in) */
  const [vaultCapsules, setVaultCapsules] = useState<VaultCapsule[]>([])
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [loadingApps, setLoadingApps] = useState(true)
  /** Human-readable error when opening a capsule fails (shown in the footer, list is kept) */
  const [openError, setOpenError] = useState('')
  /** Declared CLI commands (`/api/commands`): typing one plus a space turns the box into a command line */
  const [commands, setCommands] = useState<LauncherCommand[]>([])
  /** The last command run: its captured output and exit code (null = no result panel) */
  const [result, setResult] = useState<CommandRunResult | null>(null)
  const [showRawJSON, setShowRawJSON] = useState(false)
  const [copiedOutput, setCopiedOutput] = useState(false)
  const [running, setRunning] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  /** True while an IME is composing (see handleKeyDown: the native flag is unreliable in WKWebView) */
  const composingRef = useRef(false)
  /** Shown in the footer when Enter was swallowed because the IME still claims to be composing */
  const [imeBlocked, setImeBlocked] = useState(false)

  // Editing the line makes the previous output stale: collapse it as soon as the text changes.
  useEffect(() => {
    setResult(null)
  }, [query])

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const list = await desktopBridge.getApps()
        if (active) {
          setApps(list)
          setLoadingApps(false)
        }
      } catch (e) {
        console.warn('failed to load Mac apps', e)
        if (active) setLoadingApps(false)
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
  }, [])

  // The output panel can take focus (clicking its text, a chip, a button), in which case the input's
  // keydown never fires. Catch Escape during the capture phase so it still closes the panel — and so
  // the shell's global handler (App.tsx) sees `defaultPrevented` and does not hide the window.
  useEffect(() => {
    if (!result) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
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

  // Re-showing a hidden native launcher window should land the cursor back in the
  // search box even though React stays mounted and mount effects do not re-run.
  useEffect(() => {
    if (!isNativeLauncherView()) return
    const onFocus = () => {
      requestAnimationFrame(() => inputRef.current?.focus())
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
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [resetNonce])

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

  /** Favorites first (user order), then recent (most recent first), then the rest in /api/tools order */
  const orderedBuiltinTools = useMemo(() => {
    const byId = new Map(builtinTools.map((tool) => [tool.id, tool]))
    const seen = new Set<string>()
    const out: BuiltinToolItem[] = []
    for (const id of [...(favoriteTools ?? []), ...(recentTools ?? [])]) {
      const tool = byId.get(id)
      if (tool && !seen.has(id)) {
        seen.add(id)
        out.push(tool)
      }
    }
    for (const tool of builtinTools) {
      if (!seen.has(tool.id)) out.push(tool)
    }
    return out
  }, [builtinTools, favoriteTools, recentTools])

  const favoriteSet = useMemo(() => new Set(favoriteTools ?? []), [favoriteTools])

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
        icon: 'home',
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

    // Command candidates: an exact command name typed (no space yet) first, then prefix matches.
    // A command never "wins" the list by accident — the row is just a door into command mode.
    // (In command mode the row was already pushed above; implicit fallback keeps going.)
    if (!inCommandMode) {
      if (parsedCommand) {
        items.push(commandRow(parsedCommand))
      } else {
        for (const candidate of commandCandidate(q, commands)) {
          const parsed = parseCommandLine(candidate.command, commands)
          if (parsed) items.push(commandRow(parsed))
        }
      }
    }

    // Built-in tools: favorites / recent first, then the rest (both in search and on an empty query)
    for (const tool of orderedBuiltinTools) {
      if (fuzzyMatch(tool.name, q, tool.keywords + ' ' + tool.description)) {
        items.push({
          type: 'builtin_tool',
          id: `tool_${tool.id}`,
          title: tool.name,
          subtitle: `${tool.description} · ${tool.status ?? t('launcher.ready')}${
            tool.command ? ` · ␣ ${t('launcher.commandArguments')}` : ''
          }`,
          icon: tool.icon,
          app_icon: tool.app_icon,
          tool,
        })
      }
    }

    // 3. Library HTML capsules (capsules_dir is auto-scanned: dropped in = appears, deleted = gone)
    for (const capsule of vaultCapsules) {
      const title = vaultCapsuleTitle(capsule)
      // Keywords = filename + path + bookmark title + page description (description words can match too).
      const keywords = `${capsule.name} ${capsule.relpath} ${capsule.url_path} ${capsule.title ?? ''} ${capsule.description ?? ''} html htm 胶囊 capsule`
      if (fuzzyMatch(title, q, keywords)) {
        items.push({
          type: 'vault_capsule',
          id: `vault_${capsule.relpath}`,
          title,
          subtitle: capsule.relpath,
          icon: 'capsule',
          iconSrc: capsule.icon || undefined,
          capsule,
        })
      }
    }

    // 4. Mac applications
    for (const app of apps) {
      const matchName = fuzzyMatch(app.display_name, q, app.name + ' ' + (app.bundle_id ?? ''))
      if (matchName) {
        items.push({
          type: 'mac_app',
          id: `app_${app.id}`,
          title: app.display_name,
          subtitle: app.path,
          icon: app.icon,
          app,
        })
      }
    }

    return { matchedItems: items }
  }, [query, orderedBuiltinTools, vaultCapsules, apps, onSelectTool, onOpenSettings, t, commands, parsedCommand, inCommandMode])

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

  // Settled command segments (command + fully spelled subcommand) become chips; the rest is one
  // argument field. Derived from `query` — the text stays the only source of truth.
  const cmdParts = useMemo(
    () => (inCommandMode && parsedCommand ? splitCommandLine(query, parsedCommand) : null),
    [inCommandMode, parsedCommand, query],
  )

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
    }
    const composing = composingRef.current
    const forceRun = e.key === 'Enter' && (e.metaKey || e.ctrlKey)
    if (composing && !forceRun) {
      if (e.key === 'Enter') setImeBlocked(true) // make the swallowed key visible instead of silent
      return
    }
    if (imeBlocked) setImeBlocked(false)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((prev) => (matchedItems.length ? (prev + 1) % matchedItems.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((prev) =>
        matchedItems.length ? (prev - 1 + matchedItems.length) % matchedItems.length : 0,
      )
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = matchedItems[selectedIndex]
      // A subcommand / choice row completes the text; the command row runs the line.
      if (item?.type === 'command_sub' || item?.type === 'command_choice') {
        setQuery(completeToken(query, item.name))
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
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (result) {
        setResult(null)
        requestAnimationFrame(() => inputRef.current?.focus())
      } else if (query) {
        setQuery('')
      } else {
        onClose?.()
      }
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
      // Ordinary search: a space is a normal character (multi-word AND search, see searchUtils) —
      // except when a command row is selected, where it is the same action as Enter:
      // `memo` + space → `memos ` (arguments mode). Every other case keeps typing spaces.
      const item = matchedItems[selectedIndex]
      if (item?.type === 'command') {
        e.preventDefault()
        if (item.parsed.ready) void runCommand(item.parsed)
        else setQuery(`${item.command.command} `)
      }
    } else if (onTogglePin && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
      e.preventDefault()
      onTogglePin()
    }
  }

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
      if (e.key !== 'Enter' || e.defaultPrevented) return
      // A synthetic event can target window/document (no `closest`): only element targets count.
      const el = e.target instanceof Element ? e.target : null
      if (!el?.closest('[data-launcher]')) return
      if (composingRef.current && !(e.metaKey || e.ctrlKey)) return
      if (!parsedCommand?.ready) return
      e.preventDefault()
      void runCommand(parsedCommand)
    }
    window.addEventListener('keydown', onEnter, true)
    return () => window.removeEventListener('keydown', onEnter, true)
  }, [parsedCommand, runCommand])

  const executeItem = async (item: SearchItem) => {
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
      onSelectTool(item.tool.id, item.queryArg)
    } else if (item.type === 'mac_app') {
      await desktopBridge.launchApp(item.app.path)
      if (isNativeLauncherView()) onClose?.()
    } else if (item.type === 'vault_capsule') {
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
        <Icon name="search" size={17} className="text-[var(--ink-text-3)] shrink-0" />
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
            }}
            onCompositionEnd={() => {
              composingRef.current = false
              setImeBlocked(false)
            }}
            onKeyDown={handleKeyDown}
            placeholder={cmdParts ? commandPlaceholder : t('launcher.searchPlaceholder')}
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
        {query && (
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

      {result && (
        <div className="ui-launcher__result" data-command-result role="status">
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
          <pre className={`ui-launcher__output${showRawJSON ? ' ui-launcher__output--raw' : ''}`}>
            {commandOutput || t('launcher.commandNoOutput')}
          </pre>
          {showHint && <div className="ui-launcher__result-hint">{resultHint}</div>}
        </div>
      )}

      <div ref={listRef} className="ui-launcher__list flex-1 overflow-y-auto p-2 space-y-0.5 min-h-[300px] max-h-[400px]">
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
                onMouseEnter={() => setSelectedIndex(index)}
                className={`ui-launcher__row ${isSelected ? 'is-selected' : ''}`}
              >
                <div
                  className={`ui-launcher__icon${
                    (item.type === 'mac_app' && item.icon) ||
                    (item.type === 'builtin_tool' && isImageIcon(item.app_icon)) ||
                    (item.type === 'vault_capsule' && isImageIcon(item.iconSrc || item.icon))
                      ? ' ui-launcher__icon--bare'
                      : ''
                  }`}
                >
                  {item.type === 'mac_app' && item.icon ? (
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
                    <kbd className="ui-kbd">↵</kbd>
                    <span>
                      {item.type === 'command'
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

                {item.type === 'builtin_tool' && onToggleFavorite && (
                  <button
                    type="button"
                    className={`ui-launcher__star ${
                      favoriteSet.has(item.tool.id) ? 'is-fav' : ''
                    }`}
                    data-favorite-toggle={item.tool.id}
                    aria-pressed={favoriteSet.has(item.tool.id)}
                    aria-label={
                      favoriteSet.has(item.tool.id)
                        ? t('launcher.unfavoriteTooltip')
                        : t('launcher.favoriteTooltip')
                    }
                    title={
                      favoriteSet.has(item.tool.id)
                        ? t('launcher.unfavoriteTooltip')
                        : t('launcher.favoriteTooltip')
                    }
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation()
                      onToggleFavorite(item.tool.id)
                    }}
                  >
                    <Icon
                      name="star"
                      size={14}
                      {...(favoriteSet.has(item.tool.id) ? { fill: 'currentColor' } : {})}
                    />
                  </button>
                )}
              </div>
            )
          })
        )}
      </div>

      <div className="ui-launcher__foot">
        <div className="flex items-center gap-3">
          {inCommandMode && parsedCommand && (
            <span className="flex items-center gap-1" data-command-hint>
              {imeBlocked ? (
                <span className="flex items-center gap-1" data-ime-blocked>
                  <Icon name="info" size={12} /> {t('launcher.commandImeBlocked')}
                </span>
              ) : running ? (
                <>
                  <Icon name="refresh" size={12} /> {t('launcher.commandRunning')}
                </>
              ) : parsedCommand.ready ? (
                <span className="flex items-center gap-1" title={t('launcher.commandRunHint')}>
                  <kbd className="ui-kbd">↵</kbd> {t('launcher.run')}
                </span>
              ) : (
                <>
                  <Icon name="info" size={12} /> {missingHint}
                </>
              )}
            </span>
          )}
          <span className="flex items-center gap-1">
            <kbd className="ui-kbd">↑↓</kbd> {t('launcher.navigate')}
          </span>
          <span className="flex items-center gap-1">
            <kbd className="ui-kbd">↵</kbd> {t('launcher.open')}
          </span>
          <span className="flex items-center gap-1">
            <kbd className="ui-kbd">Esc</kbd>{' '}
            {result ? t('launcher.commandCloseResult') : t('launcher.exit')}
          </span>
          <button
            onClick={() => onSelectTool('dashboard')}
            title={t('launcher.backToWorkbench')}
            className="flex items-center gap-1 hover:text-[var(--ink-text)] transition-colors"
          >
            <Icon name="home" size={12} />
            <span>{t('launcher.workbench')}</span>
          </button>
          <button
            onClick={onEditHotkey}
            title={t('launcher.editHotkeyTooltip')}
            className="flex items-center gap-1 hover:text-[var(--ink-text)] transition-colors"
          >
            <kbd className="ui-kbd">{formatHotkey(hotkey)}</kbd> {t('launcher.globalWake')}
          </button>
          <button
            onClick={onOpenSettings}
            title={t('launcher.openSettingsTooltip')}
            className="flex items-center gap-1 hover:text-[var(--ink-text)] transition-colors"
          >
            <kbd className="ui-kbd">⌘,</kbd> {t('launcher.settings')}
          </button>
        </div>
        <div className="flex items-center gap-3 min-w-0">
          {(apiError || openError) && (
            <span
              className="text-[var(--ink-warn-text)] truncate max-w-[300px] flex items-center gap-1"
              title={apiError || openError}
            >
              <Icon name="warning" size={12} />
              {apiError || openError}
            </span>
          )}
          <span className="truncate">
            {t('launcher.footerCounts', {
              tools: builtinTools.length,
              capsules: vaultCapsules.length,
            })}
            {loadingApps
              ? t('launcher.scanningApps')
              : t('launcher.macApps', { count: apps.length })}
          </span>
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

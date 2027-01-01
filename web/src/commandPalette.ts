// Launcher command line: parse one text into "command + subcommand + argv".
//
// The whole design is one sentence: **the input text is the only truth**. There is no
// search-mode / command-mode / argument-mode state machine — every keystroke (space, backspace,
// paste of a full line, editing in the middle) is just text, and this module re-derives
// command / subcommand / slots from it. A space is a character, not an action.
//
// Three levels, same matching rule at each (exact > unique prefix > not a match):
//   1. command     — the first token must be EXACTLY a declared command name, otherwise this is
//                    ordinary search (so `zdic` still finds the tool in the normal list)
//   2. subcommand  — commands with `subcommands` match the next token against their names
//   3. params      — positional params consume tokens in declaration order; `nargs: "*" / "+"`
//                    swallows the whole remainder (that is why `memos new 今天 挺好` keeps the
//                    spaces inside one memo, and why `zdic 汉` is one word); flags (`-t` /
//                    `--traditional`) are pulled out of the token stream instead of consuming a slot
//
// The backend runs `argv` through the CLI's own argparse parser, so nothing here needs to know
// about defaults, type conversion or nargs defaults — it only decides what to show and what to
// send.

export type CommandParam = {
  name: string
  type?: string
  positional?: boolean
  nargs?: string
  choices?: string[]
  short?: string
  default?: unknown
  help?: string
  required?: boolean
}

export type CommandLeaf = {
  name?: string
  help?: string
  interactive?: boolean
  /** Omitted-subcommand fallback: `memos 今天` means `memos new 今天` (declared by the plugin) */
  implicit?: boolean
  /** Launcher result view hint (e.g. "list"); terminal text/--json output is unchanged */
  render?: string
  params: CommandParam[]
}

export type LauncherCommand = {
  command: string
  tool: string
  icon?: string
  name?: string
  help?: string
  ready?: boolean
  status?: string
  panel?: string
  render?: string
  interactive?: boolean
  params: CommandParam[]
  subcommands: CommandLeaf[]
}

export type ParsedFlag = {
  name: string
  label: string
  value?: string
}

export type ParsedSlot = {
  name: string
  /** text typed into this slot (may be empty) */
  value: string
  required: boolean
  kind: 'text' | 'choice'
  choices?: string[]
  nargs?: string
  help?: string
}

export type ParsedCommand = {
  command: LauncherCommand
  /** chosen leaf: the face itself when it has no subcommands */
  sub: CommandLeaf | null
  /** subcommand names still to choose from (empty when settled or when there are none) */
  subCandidates: CommandLeaf[]
  /** what the user typed for the subcommand so far */
  subPrefix: string
  flags: ParsedFlag[]
  slots: ParsedSlot[]
  /** the argv sent to the backend (`flags` first, then positional tokens in typed order) */
  argv: string[]
  /** every required slot has a value and the subcommand is settled */
  ready: boolean
  /** human-readable "what is still missing" (empty when ready) */
  missing: string
}

const BOOLISH = new Set(['bool'])

function flagMatches(param: CommandParam, token: string): { kind: 'bool' | 'value' } | null {
  if (param.positional) return null
  const dashed = `--${param.name.replace(/_/g, '-')}`
  const isBool = BOOLISH.has(param.type ?? '') || param.type === undefined && param.default === false
  if (token === dashed || token.split('=')[0] === dashed) {
    return { kind: isBool ? 'bool' : 'value' }
  }
  if (param.short && (token === `-${param.short}` || token.split('=')[0] === `-${param.short}`)) {
    return { kind: isBool ? 'bool' : 'value' }
  }
  return null
}

/**
 * Parse the launcher text against the command catalog.
 *
 * Returns `null` when the text is not a command (ordinary search): the first token is either not
 * a command name, or a command name with no space after it — the latter is the "candidate" case
 * and is reported separately by `commandCandidate()`.
 */
export function parseCommandLine(query: string, commands: LauncherCommand[]): ParsedCommand | null {
  if (!commands.length || !query.trim()) return null
  const match = /^(\S+)(\s+([\s\S]*))?$/.exec(query)
  if (!match) return null
  const token = match[1]
  // Case-insensitive fallback: a WKWebView / IME can capitalise the first letter (`Zdic`). The
  // canonical name from the catalog is what gets previewed, completed and sent to the backend.
  const lower = token.toLowerCase()
  const command =
    commands.find((item) => item.command === token) ??
    commands.find((item) => item.command.toLowerCase() === lower)
  if (!command) return null
  const rest = match[3] ?? ''

  let sub: CommandLeaf | null = null
  let subPrefix = ''
  let subCandidates: CommandLeaf[] = []
  let paramText = rest

  const subs = command.subcommands ?? []
  if (subs.length) {
    const head = /^(\S*)(\s+([\s\S]*))?$/.exec(rest)
    subPrefix = head?.[1] ?? ''
    const after = head?.[3] ?? ''
    paramText = ''
    if (subPrefix) {
      const lowered = subPrefix.toLowerCase()
      const exact =
        subs.find((item) => item.name === subPrefix) ??
        subs.find((item) => (item.name ?? '').toLowerCase() === lowered)
      const prefixed = subs.filter((item) => (item.name ?? '').toLowerCase().startsWith(lowered))
      if (exact) {
        sub = exact
        paramText = after
      } else if (prefixed.length === 1) {
        // Unique prefix: `memos n 今天` already means `memos new 今天`
        sub = prefixed[0]
        paramText = after
      } else if (prefixed.length === 0) {
        // Nothing matches a subcommand name: is one declared as the implicit default?
        // Then the whole remainder is that subcommand's arguments (`memos 今天` → `memos new 今天`).
        const implicit = subs.find((item) => item.implicit)
        if (implicit) {
          sub = implicit
          paramText = rest
        }
      } else {
        subCandidates = prefixed
      }
    } else {
      subCandidates = subs
    }
  }

  // Flags are removed from the token stream first, so `zdic 汉 -t` and `zdic -t 汉` agree.
  const params = (sub ?? command).params ?? []
  const flags: ParsedFlag[] = []
  const positionalTokens: string[] = []
  const tokens = paramText.split(/\s+/).filter(Boolean)
  for (let i = 0; i < tokens.length; i += 1) {
    const current = tokens[i]
    let consumed = false
    for (const param of params) {
      const hit = flagMatches(param, current)
      if (!hit) continue
      consumed = true
      if (hit.kind === 'bool') {
        flags.push({ name: param.name, label: `--${param.name.replace(/_/g, '-')}` })
      } else {
        const eq = current.indexOf('=')
        const value = eq >= 0 ? current.slice(eq + 1) : tokens[i + 1] ?? ''
        if (eq < 0 && tokens[i + 1] !== undefined) i += 1
        flags.push({ name: param.name, label: `--${param.name.replace(/_/g, '-')}`, value })
      }
      break
    }
    if (!consumed) positionalTokens.push(current)
  }

  const slots: ParsedSlot[] = []
  let cursor = 0
  let extra = false
  for (const param of params) {
    if (!param.positional) continue
    const required = param.required ?? !('default' in param)
    if (param.nargs === '*' || param.nargs === '+') {
      slots.push({
        name: param.name,
        value: positionalTokens.slice(cursor).join(' '),
        required,
        kind: param.choices ? 'choice' : 'text',
        choices: param.choices,
        nargs: param.nargs,
        help: param.help,
      })
      cursor = positionalTokens.length
      break
    }
    const value = positionalTokens[cursor] ?? ''
    if (positionalTokens[cursor] !== undefined) cursor += 1
    slots.push({
      name: param.name,
      value,
      required,
      kind: param.choices ? 'choice' : 'text',
      choices: param.choices,
      nargs: param.nargs,
      help: param.help,
    })
  }
  if (cursor < positionalTokens.length) extra = true

  const argv = [
    ...flags.flatMap((flag) => (flag.value !== undefined ? [flag.label, flag.value] : [flag.label])),
    ...positionalTokens,
  ]

  const waitingSub = subs.length > 0 && !sub
  const missingSlot = slots.find((slot) => slot.required && !slot.value.trim())
  const ready = !waitingSub && !missingSlot && !extra && !command.interactive && !sub?.interactive
  let missing = ''
  if (waitingSub) {
    missing = subCandidates.length ? 'subcommand' : 'unknown-subcommand'
  } else if (extra) {
    missing = 'too-many-arguments'
  } else if (missingSlot) {
    missing = missingSlot.name
  } else if (command.interactive || sub?.interactive) {
    missing = 'terminal-only'
  }

  return {
    command,
    sub,
    subCandidates,
    subPrefix,
    flags,
    slots,
    argv,
    ready,
    missing,
  }
}

/** The catalog entries whose name starts with / fuzzy-matches the text (ordinary search rows). */
export function commandCandidate(query: string, commands: LauncherCommand[]): LauncherCommand[] {
  const q = query.trim().toLowerCase()
  if (!q || /\s/.test(query.trim())) return []
  const exact = commands.filter((item) => item.command === q)
  const prefix = commands.filter(
    (item) => item.command !== q && item.command.toLowerCase().startsWith(q),
  )
  return [...exact, ...prefix]
}

/** `ihub zdic ⟨words⟩ --traditional` — the line the launcher is about to run. */
export function previewLine(parsed: ParsedCommand): string {
  const parts = ['ihub', parsed.command.command]
  if (parsed.command.subcommands.length) {
    parts.push(parsed.sub?.name ?? (parsed.subPrefix || '⟨subcommand⟩'))
  }
  for (const flag of parsed.flags) {
    parts.push(flag.value !== undefined ? `${flag.label} ${flag.value}` : flag.label)
  }
  for (const slot of parsed.slots) {
    parts.push(slot.value.trim() ? slot.value : `⟨${slot.name}⟩`)
  }
  return parts.join(' ')
}

/** Replace the token being typed with `name` (used by subcommand / choice rows). */
export function completeToken(query: string, name: string): string {
  if (/\s$/.test(query)) return `${query}${name} `
  return `${query.replace(/\S*$/, '')}${name} `
}

/**
 * Shell-style "space completes": when the token being typed is a **unique prefix** of the current
 * subcommand, pressing space rewrites it to the full declared name (`memos n` → `memos new `).
 *
 * Returns `null` when nothing should be completed (the caller then inserts a normal space). It is a
 * pure text transform: the result is re-parsed like any other text, so backspace, selection and
 * editing keep working — this is input assistance, not a mode.
 *
 * Deliberately **not** applied to the command position: completing `zd` → `zdic` would hijack
 * ordinary search, while the subcommand position accepts nothing but declared names anyway.
 */
export function completeUniquePrefix(query: string, parsed: ParsedCommand): string | null {
  if (!parsed.command.subcommands.length) return null
  const name = parsed.sub?.name ?? ''
  const prefix = parsed.subPrefix
  // No subcommand settled (empty / ambiguous) ⇒ nothing to complete; an exact name needs nothing.
  if (!parsed.sub || !name || !prefix || name === prefix) return null
  if (!name.toLowerCase().startsWith(prefix.toLowerCase())) return null
  const completed = completeToken(query, name)
  return completed === query ? null : completed
}

/** The slot the user is currently typing into (first unfilled required, else last slot). */
export function activeSlot(parsed: ParsedCommand): ParsedSlot | null {
  const unfilled = parsed.slots.find((slot) => !slot.value.trim())
  return unfilled ?? parsed.slots[parsed.slots.length - 1] ?? null
}

/**
 * Split the text into "settled command segments" and "the part still being typed".
 *
 * A segment is settled when it can no longer change:
 *   * the command name (it had to match exactly to enter command mode) — shown in its canonical
 *     spelling, so `Zdic` reads as `zdic`;
 *   * a subcommand **only once it is fully spelled** (or was completed by space/Enter). A unique
 *     prefix (`schedule d`) stays in the input: rendering it as `daemon` would show something the
 *     user never typed.
 *
 * `arg` is everything after the settled segments — the single text field. Parameter values are
 * never split into chips: a nargs "*" value and free-text values may themselves contain spaces.
 */
export function splitCommandLine(query: string, parsed: ParsedCommand): { chips: string[]; arg: string } {
  const head = /^\s*\S+/.exec(query)
  if (!head) return { chips: [], arg: query.trimStart() }
  const chips = [parsed.command.command]
  let rest = query.slice(head[0].length)
  if (parsed.command.subcommands.length && parsed.sub?.name) {
    const spelled =
      parsed.subPrefix.toLowerCase() === parsed.sub.name.toLowerCase()
    if (spelled) {
      const token = /^\s*\S+/.exec(rest)
      if (token) rest = rest.slice(token[0].length)
      chips.push(parsed.sub.name)
    } else if (parsed.sub.implicit) {
      // Implicit subcommand: show its real name (that is what will run), but the text after the
      // command is its argument — do not consume it.
      chips.push(parsed.sub.name)
    }
  }
  return { chips, arg: rest.replace(/^\s+/, '') }
}

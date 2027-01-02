// Pure zero-latency inline evaluator for the launcher:
//   - Safe arithmetic expressions (recursive descent, zero eval/Function)
//   - Unix timestamps (10-digit s / 13-digit ms) and `now` / `timestamp` / `时间戳`
//   - Color values (#RGB, #RRGGBB, rgb/rgba) with live swatch + HEX/RGB/HSL conversions
//   - Radix literals (0x..., 0b...)
//   - Deterministic unit conversions (data size, length, mass, temperature, duration)

export type InstantAnswerKind = 'math' | 'timestamp' | 'color' | 'radix' | 'unit'

export interface InstantAnswerAlt {
  label: string
  value: string
}

export interface InstantAnswer {
  kind: InstantAnswerKind
  /** Primary display title (typically the computed result) */
  title: string
  /** Secondary summary line (input expression or extra conversions) */
  subtitle: string
  /** Value copied on Enter */
  copyValue: string
  /** Optional CSS color string for rendering a live color swatch */
  swatch?: string
  /** Alternative formatted values offered in the Action Sheet */
  alts: InstantAnswerAlt[]
}

export function evaluateInstantAnswer(rawQuery: string, nowMs: number = Date.now()): InstantAnswer | null {
  const q = rawQuery.trim()
  if (!q || q.length > 160) return null

  return (
    evalColor(q) ??
    evalRadix(q) ??
    evalTimestamp(q, nowMs) ??
    evalUnitConversion(q) ??
    evalMath(q)
  )
}

// ---------------------------------------------------------------------------
// 1. Color (#RGB, #RRGGBB, rgb(r,g,b), rgba(r,g,b,a))
// ---------------------------------------------------------------------------

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
const RGB_RE = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i

function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => n.toString(16).padStart(2, '0')
  return `#${h(r)}${h(g)}${h(b)}`
}

function rgbToHsl(r: number, g: number, b: number): string {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0)
        break
      case gn:
        h = (bn - rn) / d + 2
        break
      case bn:
        h = (rn - gn) / d + 4
        break
    }
    h /= 6
  }
  return `hsl(${Math.round(h * 360)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`
}

export function evalColor(q: string): InstantAnswer | null {
  let r: number
  let g: number
  let b: number
  let alpha: string | undefined
  let fromHex = false

  const hexMatch = q.match(HEX_RE)
  if (hexMatch) {
    fromHex = true
    const raw = hexMatch[1]
    const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw
    r = parseInt(full.slice(0, 2), 16)
    g = parseInt(full.slice(2, 4), 16)
    b = parseInt(full.slice(4, 6), 16)
  } else {
    const rgbMatch = q.match(RGB_RE)
    if (!rgbMatch) return null
    r = Number(rgbMatch[1])
    g = Number(rgbMatch[2])
    b = Number(rgbMatch[3])
    alpha = rgbMatch[4]
    if (r > 255 || g > 255 || b > 255) return null
  }

  const hex = rgbToHex(r, g, b)
  const rgb = alpha !== undefined ? `rgba(${r}, ${g}, ${b}, ${alpha})` : `rgb(${r}, ${g}, ${b})`
  const hsl = rgbToHsl(r, g, b)
  const primary = fromHex ? rgb : hex

  return {
    kind: 'color',
    title: primary,
    subtitle: `${hex} · ${rgb} · ${hsl}`,
    copyValue: primary,
    swatch: rgb,
    alts: [
      { label: 'HEX', value: hex },
      { label: 'RGB', value: rgb },
      { label: 'HSL', value: hsl },
    ],
  }
}

// ---------------------------------------------------------------------------
// 2. Radix literals (0x..., 0b...)
// ---------------------------------------------------------------------------

const HEX_INT_RE = /^0x([0-9a-f_]+)$/i
const BIN_INT_RE = /^0b([01_]+)$/i

function evalRadix(q: string): InstantAnswer | null {
  let value: bigint
  let from: 'hex' | 'bin'
  const hm = q.match(HEX_INT_RE)
  if (hm) {
    const digits = hm[1].replace(/_/g, '')
    if (!digits || digits.length > 16) return null
    value = BigInt(`0x${digits}`)
    from = 'hex'
  } else {
    const bm = q.match(BIN_INT_RE)
    if (!bm) return null
    const digits = bm[1].replace(/_/g, '')
    if (!digits || digits.length > 64) return null
    value = BigInt(`0b${digits}`)
    from = 'bin'
  }

  const dec = value.toString(10)
  const hex = `0x${value.toString(16).toUpperCase()}`
  const bin = `0b${value.toString(2)}`

  return {
    kind: 'radix',
    title: dec,
    subtitle: from === 'hex' ? `${hex} = ${dec} · ${bin}` : `${bin} = ${dec} · ${hex}`,
    copyValue: dec,
    alts: [
      { label: 'DEC', value: dec },
      { label: 'HEX', value: hex },
      { label: 'BIN', value: bin },
    ],
  }
}

// ---------------------------------------------------------------------------
// 3. Unix Timestamps & `now`
// ---------------------------------------------------------------------------

const TS_SEC_RE = /^1\d{9}$/ // 2001-09-09 .. 2033-05-18 (and 2xxxxxxxxx below)
const TS_SEC_EXT_RE = /^[1-9]\d{9}$/
const TS_MS_RE = /^[1-9]\d{12}$/
const NOW_KEYWORDS = new Set(['now', 'timestamp', 'unix', '时间戳', '当前时间戳'])

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatLocalDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function evalTimestamp(q: string, nowMs: number): InstantAnswer | null {
  const lower = q.toLowerCase()
  if (NOW_KEYWORDS.has(lower)) {
    const sec = String(Math.floor(nowMs / 1000))
    const ms = String(nowMs)
    const d = new Date(nowMs)
    const local = formatLocalDateTime(d)
    const iso = d.toISOString()
    return {
      kind: 'timestamp',
      title: sec,
      subtitle: `${local} · ${iso}`,
      copyValue: sec,
      alts: [
        { label: 'Unix (s)', value: sec },
        { label: 'Unix (ms)', value: ms },
        { label: 'Local', value: local },
        { label: 'ISO UTC', value: iso },
      ],
    }
  }

  let ms: number | null = null
  let unit = 's'
  if (TS_SEC_RE.test(q) || TS_SEC_EXT_RE.test(q)) {
    const n = Number(q)
    // Plausible Unix seconds: 1973 .. 2286
    if (n >= 100_000_000 && n <= 9_999_999_999) {
      ms = n * 1000
      unit = 's'
    }
  } else if (TS_MS_RE.test(q)) {
    const n = Number(q)
    if (n >= 100_000_000_000 && n <= 9_999_999_999_999) {
      ms = n
      unit = 'ms'
    }
  }
  if (ms === null) return null

  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  const local = formatLocalDateTime(d)
  const iso = d.toISOString()

  return {
    kind: 'timestamp',
    title: local,
    subtitle: `Unix (${unit}) · UTC ${iso}`,
    copyValue: local,
    alts: [
      { label: 'Local', value: local },
      { label: 'ISO UTC', value: iso },
      { label: 'Unix (s)', value: String(Math.floor(ms / 1000)) },
      { label: 'Unix (ms)', value: String(ms) },
    ],
  }
}

// ---------------------------------------------------------------------------
// 4. Deterministic Unit Conversion
// ---------------------------------------------------------------------------

type UnitCategory = 'data' | 'length' | 'mass' | 'duration'

interface LinearUnit {
  category: UnitCategory
  factor: number // multiplier to category base unit
  label: string
}

const LINEAR_UNITS: Record<string, LinearUnit> = {
  // Data (binary 1024-based, base = bytes)
  b: { category: 'data', factor: 1, label: 'B' },
  byte: { category: 'data', factor: 1, label: 'B' },
  bytes: { category: 'data', factor: 1, label: 'B' },
  kb: { category: 'data', factor: 1024, label: 'KB' },
  kib: { category: 'data', factor: 1024, label: 'KiB' },
  mb: { category: 'data', factor: 1024 ** 2, label: 'MB' },
  mib: { category: 'data', factor: 1024 ** 2, label: 'MiB' },
  gb: { category: 'data', factor: 1024 ** 3, label: 'GB' },
  gib: { category: 'data', factor: 1024 ** 3, label: 'GiB' },
  tb: { category: 'data', factor: 1024 ** 4, label: 'TB' },
  tib: { category: 'data', factor: 1024 ** 4, label: 'TiB' },
  pb: { category: 'data', factor: 1024 ** 5, label: 'PB' },

  // Length (base = meters)
  mm: { category: 'length', factor: 0.001, label: 'mm' },
  cm: { category: 'length', factor: 0.01, label: 'cm' },
  m: { category: 'length', factor: 1, label: 'm' },
  km: { category: 'length', factor: 1000, label: 'km' },
  in: { category: 'length', factor: 0.0254, label: 'in' },
  inch: { category: 'length', factor: 0.0254, label: 'in' },
  ft: { category: 'length', factor: 0.3048, label: 'ft' },
  yd: { category: 'length', factor: 0.9144, label: 'yd' },
  mi: { category: 'length', factor: 1609.344, label: 'mi' },

  // Mass (base = grams)
  mg: { category: 'mass', factor: 0.001, label: 'mg' },
  g: { category: 'mass', factor: 1, label: 'g' },
  kg: { category: 'mass', factor: 1000, label: 'kg' },
  oz: { category: 'mass', factor: 28.349523125, label: 'oz' },
  lb: { category: 'mass', factor: 453.59237, label: 'lb' },
  lbs: { category: 'mass', factor: 453.59237, label: 'lb' },

  // Duration (base = seconds)
  ms: { category: 'duration', factor: 0.001, label: 'ms' },
  s: { category: 'duration', factor: 1, label: 's' },
  sec: { category: 'duration', factor: 1, label: 's' },
  min: { category: 'duration', factor: 60, label: 'min' },
  h: { category: 'duration', factor: 3600, label: 'h' },
  hr: { category: 'duration', factor: 3600, label: 'h' },
  d: { category: 'duration', factor: 86400, label: 'd' },
  day: { category: 'duration', factor: 86400, label: 'd' },
  w: { category: 'duration', factor: 604800, label: 'w' },
  week: { category: 'duration', factor: 604800, label: 'w' },
}

const TEMP_UNITS: Record<string, 'c' | 'f' | 'k'> = {
  c: 'c',
  '°c': 'c',
  celsius: 'c',
  f: 'f',
  '°f': 'f',
  fahrenheit: 'f',
  k: 'k',
  kelvin: 'k',
}

const UNIT_CONV_RE = /^(-?\d+(?:\.\d+)?)\s*([a-z°]+)\s+(?:to|in|->|=>|=)\s+([a-z°]+)$/i

function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return ''
  if (Object.is(n, -0)) return '0'
  // Remove floating point tail noise like 0.30000000000000004
  const rounded = Number(n.toPrecision(12))
  return String(rounded)
}

function evalUnitConversion(q: string): InstantAnswer | null {
  const m = q.match(UNIT_CONV_RE)
  if (!m) return null
  const amount = Number(m[1])
  if (!Number.isFinite(amount)) return null
  const fromKey = m[2].toLowerCase()
  const toKey = m[3].toLowerCase()

  const tFrom = TEMP_UNITS[fromKey]
  const tTo = TEMP_UNITS[toKey]
  if (tFrom && tTo) {
    let celsius = amount
    if (tFrom === 'f') celsius = ((amount - 32) * 5) / 9
    else if (tFrom === 'k') celsius = amount - 273.15
    let out = celsius
    if (tTo === 'f') out = (celsius * 9) / 5 + 32
    else if (tTo === 'k') out = celsius + 273.15
    const formatted = formatNumber(out)
    const unitLabel = tTo === 'k' ? 'K' : `°${tTo.toUpperCase()}`
    const fromLabel = tFrom === 'k' ? 'K' : `°${tFrom.toUpperCase()}`
    return {
      kind: 'unit',
      title: `${formatted} ${unitLabel}`,
      subtitle: `${formatNumber(amount)} ${fromLabel} = ${formatted} ${unitLabel}`,
      copyValue: formatted,
      alts: [
        { label: 'Value', value: formatted },
        { label: 'With unit', value: `${formatted} ${unitLabel}` },
      ],
    }
  }

  const uFrom = LINEAR_UNITS[fromKey]
  const uTo = LINEAR_UNITS[toKey]
  if (!uFrom || !uTo || uFrom.category !== uTo.category) return null
  const out = (amount * uFrom.factor) / uTo.factor
  const formatted = formatNumber(out)
  if (!formatted) return null

  return {
    kind: 'unit',
    title: `${formatted} ${uTo.label}`,
    subtitle: `${formatNumber(amount)} ${uFrom.label} = ${formatted} ${uTo.label}`,
    copyValue: formatted,
    alts: [
      { label: 'Value', value: formatted },
      { label: 'With unit', value: `${formatted} ${uTo.label}` },
    ],
  }
}

// ---------------------------------------------------------------------------
// 5. Safe Recursive-Descent Arithmetic Evaluator (zero eval / Function)
// ---------------------------------------------------------------------------

type MathToken =
  | { type: 'num'; value: number }
  | { type: 'ident'; name: string }
  | { type: 'op'; op: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }
  | { type: 'percent' }

const MATH_CONSTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
}

const MATH_FUNCS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x) => Math.round(x),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  ln: (x) => Math.log(x),
  log: (x) => Math.log10(x),
  pow: (a, b) => Math.pow(a, b),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
}

function tokenizeMath(expr: string): { tokens: MathToken[]; hasOperation: boolean } | null {
  const tokens: MathToken[] = []
  let hasOperation = false
  let i = 0
  // Normalize common math unicode symbols (×, ÷, −)
  const s = expr.replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-')

  while (i < s.length) {
    const ch = s[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < s.length && s[i + 1] >= '0' && s[i + 1] <= '9')) {
      const start = i
      const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9'
      while (i < s.length) {
        if (isDigit(s[i])) {
          i++
        } else if (
          s[i] === ',' &&
          isDigit(s[i + 1]) &&
          isDigit(s[i + 2]) &&
          isDigit(s[i + 3]) &&
          !isDigit(s[i + 4])
        ) {
          i += 4
        } else {
          break
        }
      }
      if (i < s.length && s[i] === '.') {
        i++
        while (i < s.length && s[i] >= '0' && s[i] <= '9') i++
      }
      if (i < s.length && (s[i] === 'e' || s[i] === 'E')) {
        const expStart = i
        i++
        if (i < s.length && (s[i] === '+' || s[i] === '-')) i++
        const digitStart = i
        while (i < s.length && s[i] >= '0' && s[i] <= '9') i++
        if (i === digitStart) i = expStart // rewind if not a valid exponent
      }
      const raw = s.slice(start, i).replace(/,/g, '')
      const num = Number(raw)
      if (!Number.isFinite(num)) return null
      tokens.push({ type: 'num', value: num })
      continue
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      const start = i
      while (i < s.length && ((s[i] >= 'a' && s[i] <= 'z') || (s[i] >= 'A' && s[i] <= 'Z'))) i++
      const name = s.slice(start, i).toLowerCase()
      if (!(name in MATH_CONSTS) && !(name in MATH_FUNCS)) return null
      if (name in MATH_FUNCS) hasOperation = true
      tokens.push({ type: 'ident', name })
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^') {
      hasOperation = true
      tokens.push({ type: 'op', op: ch })
      i++
      continue
    }
    if (ch === '%') {
      // Distinguish modulo (`10 % 3`) vs percentage (`15%`) during parsing; both count as operations
      hasOperation = true
      tokens.push({ type: 'percent' })
      i++
      continue
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' })
      i++
      continue
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' })
      i++
      continue
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' })
      i++
      continue
    }
    return null
  }
  if (!tokens.length) return null
  return { tokens, hasOperation }
}

function evalMath(q: string): InstantAnswer | null {
  // Trim trailing "=" if user typed "12*8="
  const cleaned = q.endsWith('=') ? q.slice(0, -1).trim() : q
  if (!cleaned) return null
  const lexed = tokenizeMath(cleaned)
  if (!lexed || !lexed.hasOperation) return null

  const { tokens } = lexed
  let pos = 0

  const peek = () => tokens[pos]
  const consume = () => tokens[pos++]

  function parseAddSub(): number {
    let left = parseMulDiv()
    while (true) {
      const tok = peek()
      if (tok?.type === 'op' && (tok.op === '+' || tok.op === '-')) {
        consume()
        const right = parseMulDiv()
        left = tok.op === '+' ? left + right : left - right
      } else {
        break
      }
    }
    return left
  }

  function parseMulDiv(): number {
    let left = parsePower()
    while (true) {
      const tok = peek()
      if (tok?.type === 'op' && (tok.op === '*' || tok.op === '/')) {
        consume()
        const right = parsePower()
        left = tok.op === '*' ? left * right : left / right
      } else if (tok?.type === 'percent') {
        // Peek ahead: if followed by an expression start (num/ident/lparen/unary), treat as modulo;
        // otherwise it was already handled as postfix percentage in parsePostfix.
        const next = tokens[pos + 1]
        if (next && (next.type === 'num' || next.type === 'ident' || next.type === 'lparen')) {
          consume()
          const right = parsePower()
          left = left % right
        } else {
          break
        }
      } else {
        break
      }
    }
    return left
  }

  function parsePower(): number {
    const base = parseUnary()
    const tok = peek()
    if (tok?.type === 'op' && tok.op === '^') {
      consume()
      const exp = parsePower() // right-associative
      return Math.pow(base, exp)
    }
    return base
  }

  function parseUnary(): number {
    const tok = peek()
    if (tok?.type === 'op' && (tok.op === '+' || tok.op === '-')) {
      consume()
      const val = parseUnary()
      return tok.op === '-' ? -val : val
    }
    return parsePostfix()
  }

  function parsePostfix(): number {
    let val = parsePrimary()
    while (peek()?.type === 'percent') {
      // If followed by another operand without an operator in between, leave `%` for modulo.
      const next = tokens[pos + 1]
      if (next && (next.type === 'num' || next.type === 'ident' || next.type === 'lparen')) {
        break
      }
      consume()
      val = val / 100
    }
    return val
  }

  function parsePrimary(): number {
    const tok = peek()
    if (!tok) throw new Error('unexpected eof')
    if (tok.type === 'num') {
      consume()
      return tok.value
    }
    if (tok.type === 'ident') {
      consume()
      if (tok.name in MATH_FUNCS) {
        if (peek()?.type !== 'lparen') throw new Error('expected (')
        consume()
        const args: number[] = []
        if (peek()?.type !== 'rparen') {
          args.push(parseAddSub())
          while (peek()?.type === 'comma') {
            consume()
            args.push(parseAddSub())
          }
        }
        if (peek()?.type !== 'rparen') throw new Error('expected )')
        consume()
        if (args.length === 0) throw new Error('missing args')
        return MATH_FUNCS[tok.name](...args)
      }
      return MATH_CONSTS[tok.name]
    }
    if (tok.type === 'lparen') {
      consume()
      const val = parseAddSub()
      if (peek()?.type !== 'rparen') throw new Error('expected )')
      consume()
      return val
    }
    throw new Error('unexpected token')
  }

  let value: number
  try {
    value = parseAddSub()
    if (pos !== tokens.length) return null
  } catch {
    return null
  }

  if (!Number.isFinite(value)) return null
  const formatted = formatNumber(value)
  if (!formatted) return null

  const alts: InstantAnswerAlt[] = [{ label: 'Result', value: formatted }]
  if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER && value >= 0) {
    alts.push({ label: 'HEX', value: `0x${value.toString(16).toUpperCase()}` })
  }
  const withCommas = Number.isFinite(value)
    ? value.toLocaleString('en-US', { maximumFractionDigits: 8 })
    : formatted
  if (withCommas !== formatted) {
    alts.push({ label: 'Formatted', value: withCommas })
  }

  return {
    kind: 'math',
    title: formatted,
    subtitle: `${cleaned} = ${formatted}`,
    copyValue: formatted,
    alts,
  }
}

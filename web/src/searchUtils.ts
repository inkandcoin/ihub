import {
  PINYIN_START,
  PINYIN_END,
  PINYIN_BASE,
  PINYIN_SYLLABLES,
  PINYIN_PACKED,
  PINYIN_ALTS_RAW,
} from './pinyinTable.ts'

// Dependency-free launcher search: plain substring, subsequence, and pinyin
// (initials `hd`, full pinyin `handian`, mixed `hdian`/`hand`, partial trailing syllables).
// Uses a compact pre-generated syllable table (scripts/build-pinyin-table.mjs) so the
// launcher bundle carries no external pinyin runtime or phrase dictionary.

interface ZhToken {
  kind: 'zh'
  variants: string[]
  initials: string[]
}

interface PlainToken {
  kind: 'plain'
  ch: string
}

type Token = ZhToken | PlainToken

let altMap: Map<number, number[]> | null = null
function getAltMap(): Map<number, number[]> {
  if (altMap) return altMap
  altMap = new Map()
  for (const part of PINYIN_ALTS_RAW.split(';')) {
    if (!part) continue
    const [codeStr, idxStr] = part.split(':')
    const code = parseInt(codeStr, 36)
    const indices = idxStr ? idxStr.split(',').map((s) => Number(s)) : []
    altMap.set(code, indices)
  }
  return altMap
}

function syllablesForHan(code: number): string[] {
  const packedCode = PINYIN_PACKED.charCodeAt(code - PINYIN_START)
  if (packedCode === 0xffff) return []
  const pIdx = packedCode - PINYIN_BASE
  const out: string[] = []
  if (PINYIN_SYLLABLES[pIdx]) out.push(PINYIN_SYLLABLES[pIdx])
  for (const idx of getAltMap().get(code) ?? []) {
    const s = PINYIN_SYLLABLES[idx]
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

interface TokenCacheEntry {
  tokens: Token[]
  initials: string
  compact: string
}
const tokenCache = new Map<string, TokenCacheEntry>()
const MAX_CACHE = 2000

function getTokens(text: string): TokenCacheEntry {
  const key = text.toLowerCase()
  const cached = tokenCache.get(key)
  if (cached) return cached
  const tokens: Token[] = []
  let initials = ''
  let compact = ''
  for (const ch of key) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= PINYIN_START && code <= PINYIN_END) {
      const variants = syllablesForHan(code)
      if (variants.length) {
        const initialsSet = Array.from(new Set(variants.map((v) => v[0])))
        tokens.push({ kind: 'zh', variants, initials: initialsSet })
        initials += variants[0][0]
        compact += variants[0].replace(/ü/g, 'v')
        continue
      }
    }
    if (!/\s/.test(ch)) {
      tokens.push({ kind: 'plain', ch })
      initials += ch
      compact += ch
    }
  }
  const entry = { tokens, initials, compact }
  if (tokenCache.size >= MAX_CACHE) tokenCache.clear()
  tokenCache.set(key, entry)
  return entry
}

/**
 * Contiguous token match starting at token index `startTi`.
 * Every consumed character must advance to the adjacent next token — no skipping across
 * unrelated words and no cross-syllable string concatenation.
 * Returns 0 on failure, or positive quality (higher = fuller / cleaner match).
 */
function scoreTokensFrom(tokens: Token[], word: string, startTi: number): number {
  if (!word || startTi >= tokens.length) return 0
  const failed = new Set<string>()

  const visit = (wi: number, ti: number): number => {
    if (wi >= word.length) return 100
    if (ti >= tokens.length) return 0
    const key = `${wi}:${ti}`
    if (failed.has(key)) return 0

    const token = tokens[ti]
    if (token.kind === 'plain') {
      if (word[wi] === token.ch) {
        const r = visit(wi + 1, ti + 1)
        if (r > 0) return r
      }
      failed.add(key)
      return 0
    }

    // Full syllable consumption scores highest.
    for (const variant of token.variants) {
      const v = variant.replace(/ü/g, 'v')
      if (word.startsWith(v, wi)) {
        const r = visit(wi + v.length, ti + 1)
        if (r > 0) return r + 20
      }
    }

    // Initial letter consumption (pure acronym or mixed acronym/syllable).
    for (const ini of token.initials) {
      if (word[wi] === ini) {
        const r = visit(wi + 1, ti + 1)
        if (r > 0) return r + 10
      }
    }

    // Trailing partial syllable prefix (user still typing last syllable).
    const rest = word.slice(wi)
    for (const variant of token.variants) {
      const v = variant.replace(/ü/g, 'v')
      if (rest.length < v.length && v.startsWith(rest)) {
        return 60
      }
    }

    failed.add(key)
    return 0
  }

  return visit(0, startTi)
}

/** Best contiguous pinyin score on a phrase; position 0 (prefix) scores higher than mid-phrase hits. */
function scorePinyin(phrase: string, word: string): number {
  const entry = getTokens(phrase)
  const w = word.replace(/ü/g, 'v')
  let best = 0
  for (let ti = 0; ti < entry.tokens.length; ti++) {
    // Only start at word-ish boundaries (skip mid-English-word starts for performance & precision).
    const quality = scoreTokensFrom(entry.tokens, w, ti)
    if (!quality) continue
    const posFactor = ti === 0 ? 80 : ti * -2 + 40
    const score = quality + posFactor
    if (score > best) best = score
  }
  return best
}

/** Score one word against one phrase. 0 = no match. */
function scoreWordOnPhrase(phrase: string, word: string): number {
  if (!phrase) return 0
  const lower = phrase.toLowerCase()
  if (lower === word) return 1000
  if (lower.startsWith(word)) return 920
  // Substring at a token/word boundary (after space) ranks above arbitrary inner substring.
  const idx = lower.indexOf(word)
  if (idx > 0) return lower[idx - 1] === ' ' ? 860 : 780

  const p = scorePinyin(phrase, word)
  if (p > 0) return 500 + p
  return 0
}

/**
 * Ranked match score (0 = no match, higher = better). Matches on `text` (title/name) rank well
 * above matches buried inside `extraKeywords` (descriptions etc.).
 */
export function matchScore(text: string, query: string, extraKeywords = ''): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1
  const words = q.split(/\s+/).filter(Boolean)
  if (!words.length) return 1

  let total = 0
  let allInName = true
  for (const w of words) {
    const nameScore = scoreWordOnPhrase(text, w)
    const kwScore = scoreWordOnPhrase(extraKeywords, w)
    // Name (title) matches weigh 4x so name pinyin hits beat description hits cleanly.
    const best = Math.max(nameScore * 4, kwScore)
    if (best === 0) return 0
    if (nameScore === 0) allInName = false
    total += best
  }
  // Bonus when query literally matches a word/phrase of the title, or all words hit the title.
  if (allInName) total += 400
  return total
}

/**
 * Fuzzy match supporting Chinese characters, pinyin initials (`hd`), full pinyin (`handian`),
 * mixed initial/syllable (`hdian`, `hand`), `ü`/`v` variants, and multi-word AND (`han dian`).
 */
export function fuzzyMatch(text: string, query: string, extraKeywords = ''): boolean {
  return matchScore(text, query, extraKeywords) > 0
}

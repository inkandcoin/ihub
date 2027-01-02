// Pure frecency scoring helpers for ranking launcher items using machine state
// persisted in ~/.ihub/state/launcher_usage.json (never mixed into ihub.yaml).

export interface UsageEntry {
  count: number
  last_used: number // unix seconds
}

export interface CommandHistoryEntry {
  command: string
  line: string
  used_at: number // unix seconds
}

export interface LauncherUsageState {
  frecency: Record<string, UsageEntry>
  command_history: Record<string, CommandHistoryEntry[]>
}

const HALF_LIFE_HOURS = 168 // 7 days

/**
 * Compute a smooth decay-weighted frecency score.
 * Recent, repeated uses rank highest; old uses decay smoothly instead of dropping off a cliff.
 */
export function frecencyScore(entry: UsageEntry | undefined, nowSec: number = Math.floor(Date.now() / 1000)): number {
  if (!entry || entry.count <= 0) return 0
  const ageHours = Math.max(0, (nowSec - entry.last_used) / 3600)
  const decay = 1 / (1 + ageHours / HALF_LIFE_HOURS)
  return entry.count * decay
}

/**
 * Merge a base search match score with a small frecency tie-breaker bonus.
 * Keeps match tier integrity (exact > prefix > fuzzy) while breaking ties by actual usage.
 */
export function blendMatchWithFrecency(matchScore: number, entry: UsageEntry | undefined, nowSec?: number): number {
  if (matchScore <= 0) return 0
  const f = frecencyScore(entry, nowSec)
  // Cap frecency boost below a match tier gap so a weak fuzzy match never beats an exact hit.
  const bonus = Math.min(25, Math.log1p(f) * 8)
  return matchScore + bonus
}

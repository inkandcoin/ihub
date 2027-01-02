import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { blendMatchWithFrecency, frecencyScore } from '../src/frecency.ts'

describe('frecency', () => {
  const now = 1_735_800_000

  it('gives higher scores to more frequent and more recent entries', () => {
    const recent = frecencyScore({ count: 5, last_used: now - 3600 }, now)
    const stale = frecencyScore({ count: 5, last_used: now - 86400 * 30 }, now)
    assert.ok(recent > stale * 3)

    const frequent = frecencyScore({ count: 12, last_used: now - 3600 }, now)
    assert.ok(frequent > recent)
  })

  it('returns 0 for missing or empty entries', () => {
    assert.equal(frecencyScore(undefined, now), 0)
    assert.equal(frecencyScore({ count: 0, last_used: now }, now), 0)
  })

  it('breaks ties without overpowering higher match tiers', () => {
    const s1 = blendMatchWithFrecency(50, { count: 1, last_used: now }, now)
    const s2 = blendMatchWithFrecency(50, { count: 20, last_used: now }, now)
    assert.ok(s2 > s1)
    // A massive frecency count on a weak score (50) must still stay under an exact match (100)
    assert.ok(blendMatchWithFrecency(50, { count: 10000, last_used: now }, now) < 100)
  })
})

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateInstantAnswer } from '../src/instantAnswer.ts'

describe('evaluateInstantAnswer', () => {
  it('evaluates arithmetic expressions without eval and cleans float noise', () => {
    const a = evaluateInstantAnswer('0.1 + 0.2')
    assert.equal(a?.kind, 'math')
    assert.equal(a?.copyValue, '0.3')

    const b = evaluateInstantAnswer('(128 * 1.06) + 10')
    assert.equal(b?.copyValue, '145.68')

    const c = evaluateInstantAnswer('200 * 15%')
    assert.equal(c?.copyValue, '30')

    const d = evaluateInstantAnswer('10 % 3')
    assert.equal(d?.copyValue, '1')

    const e = evaluateInstantAnswer('2^10')
    assert.equal(e?.copyValue, '1024')

    const f = evaluateInstantAnswer('sqrt(81) + max(2, 5)')
    assert.equal(f?.copyValue, '14')
  })

  it('ignores bare numbers and normal words so search is never hijacked', () => {
    assert.equal(evaluateInstantAnswer('8080'), null)
    assert.equal(evaluateInstantAnswer('hello world'), null)
    assert.equal(evaluateInstantAnswer('rss list'), null)
    assert.equal(evaluateInstantAnswer('e'), null)
  })

  it('parses colors and provides HEX/RGB/HSL conversions', () => {
    const hex = evaluateInstantAnswer('#3b82f6')
    assert.equal(hex?.kind, 'color')
    assert.equal(hex?.copyValue, 'rgb(59, 130, 246)')
    assert.equal(hex?.swatch, 'rgb(59, 130, 246)')
    assert.ok(hex?.alts.some((x) => x.label === 'HSL' && x.value.startsWith('hsl(')))

    const rgb = evaluateInstantAnswer('rgb(255, 0, 128)')
    assert.equal(rgb?.kind, 'color')
    assert.equal(rgb?.copyValue, '#ff0080')
  })

  it('converts hex and binary literals', () => {
    const hex = evaluateInstantAnswer('0xff')
    assert.equal(hex?.kind, 'radix')
    assert.equal(hex?.copyValue, '255')

    const bin = evaluateInstantAnswer('0b1010_0101')
    assert.equal(bin?.kind, 'radix')
    assert.equal(bin?.copyValue, '165')
  })

  it('converts unix timestamps and `now`', () => {
    const ts = evaluateInstantAnswer('1735800000')
    assert.equal(ts?.kind, 'timestamp')
    assert.ok(ts?.alts.some((x) => x.label === 'ISO UTC' && x.value.startsWith('2025-01-02T')))

    const now = evaluateInstantAnswer('now', 1735800000000)
    assert.equal(now?.kind, 'timestamp')
    assert.equal(now?.copyValue, '1735800000')
  })

  it('converts deterministic units (data, length, mass, temp, duration)', () => {
    assert.equal(evaluateInstantAnswer('2048 mb to gb')?.copyValue, '2')
    assert.equal(evaluateInstantAnswer('100 f to c')?.title, '37.7777777778 °C')
    assert.equal(evaluateInstantAnswer('0 c to f')?.title, '32 °F')
    assert.equal(evaluateInstantAnswer('1.5 h in min')?.title, '90 min')
    assert.equal(evaluateInstantAnswer('10 km to m')?.title, '10000 m')
    assert.equal(evaluateInstantAnswer('10 km to kg'), null)
  })
})

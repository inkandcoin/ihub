import test from 'node:test'
import assert from 'node:assert/strict'
import { pickThemeTokens, THEME_TOKEN_NAMES } from '../src/themeBridge.ts'

test('pickThemeTokens collects non-empty --ink-* values and drops blanks', () => {
  const map: Record<string, string> = {
    '--ink-1': '#1a1b1e',
    '--ink-accent-strong': ' #264e73 ',
    '--ink-accent-on': '#ffffff',
  }
  const out = pickThemeTokens((k) => map[k] ?? '')
  assert.equal(out['--ink-1'], '#1a1b1e')
  assert.equal(out['--ink-accent-strong'], '#264e73')
  assert.equal(out['--ink-accent-on'], '#ffffff')
  assert.equal('--ink-accent-quiet' in out, false)
  assert.ok(THEME_TOKEN_NAMES.every((n) => n.startsWith('--ink-')))
})

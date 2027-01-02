import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildContextSuggestions, detectClipboardKinds } from '../src/contextSuggest.ts'

const labels = {
  openCopiedUrl: 'Open copied URL',
  formatCopiedJson: 'Copy formatted JSON',
  convertCopiedColor: (target: string) => `Copy color as ${target}`,
  sendToTool: (name: string) => `Send clipboard to ${name}`,
  fromClipboard: 'Clipboard',
}

describe('contextSuggest', () => {
  const now = 1_735_800_000

  it('detects JSON, URL, color, and image kinds cleanly', () => {
    assert.deepEqual(
      detectClipboardKinds({ id: 1, kind: 'text', content: '{"a":1}', updated_at: now }),
      ['json', 'text'],
    )
    assert.deepEqual(
      detectClipboardKinds({ id: 2, kind: 'url', content: 'https://example.com', updated_at: now }),
      ['url', 'text'],
    )
    assert.deepEqual(
      detectClipboardKinds({ id: 3, kind: 'image', content: '', updated_at: now }),
      ['image'],
    )
  })

  it('ignores stale clipboard entries older than 2 minutes', () => {
    const out = buildContextSuggestions(
      { id: 1, kind: 'url', content: 'https://example.com', updated_at: now - 300 },
      [],
      labels,
      now,
    )
    assert.equal(out.length, 0)
  })

  it('offers built-in JSON formatting plus matching plugin accepts', () => {
    const out = buildContextSuggestions(
      { id: 10, kind: 'text', content: '{"ok":true}', updated_at: now - 5 },
      [{ id: 'httpjson', name: 'JSON Cards', icon: 'braces', accepts: ['json', 'url'] }],
      labels,
      now,
    )
    assert.equal(out.length, 2)
    assert.equal(out[0].action.kind, 'copy_text')
    assert.equal(out[1].action.kind, 'send_to_tool')
    assert.equal(out[1].action.toolId, 'httpjson')
  })

  it('offers URL opening and color conversion', () => {
    const urlOut = buildContextSuggestions(
      { id: 11, kind: 'url', content: 'https://wails.io', updated_at: now - 10 },
      [],
      labels,
      now,
    )
    assert.equal(urlOut[0]?.action.kind, 'open_url')

    const colorOut = buildContextSuggestions(
      { id: 12, kind: 'color', content: '#3b82f6', updated_at: now - 10 },
      [],
      labels,
      now,
    )
    assert.equal(colorOut[0]?.swatch, 'rgb(59, 130, 246)')
    assert.equal(colorOut[0]?.action.kind, 'copy_text')
  })
})

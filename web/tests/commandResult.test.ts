import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractCommandListItems,
  isDeclarativeRenderMode,
  parseMarkdownBlocks,
  safeHttpUrl,
  safeImageUrl,
  safeSwatchColor,
} from '../src/commandResult.ts'

test('safeHttpUrl only allows absolute http(s) URLs', () => {
  assert.equal(safeHttpUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(safeHttpUrl('http://localhost:8790/'), 'http://localhost:8790/')
  assert.equal(safeHttpUrl('javascript:alert(1)'), '')
  assert.equal(safeHttpUrl('file:///etc/passwd'), '')
  assert.equal(safeHttpUrl('/relative/path'), '')
  assert.equal(safeHttpUrl(null), '')
})

test('extractCommandListItems reads data.items and top-level arrays', () => {
  const items = extractCommandListItems({
    items: [
      {
        title: 'First',
        subtitle: 'Sub',
        badge: 'OK',
        copy: 'copy-me',
        url: 'https://example.com',
        detail: '# Heading\n\nBody text',
        fields: [{ label: 'Author', value: 'Alice' }],
        swatch: '#3b82f6',
      },
      { title: 'Bad URL stripped', url: 'javascript:alert(1)', image: 'javascript:alert(1)' },
      { subtitle: 'missing title skipped' },
    ],
  })
  assert.deepEqual(items, [
    {
      title: 'First',
      subtitle: 'Sub',
      badge: 'OK',
      copy: 'copy-me',
      url: 'https://example.com',
      detail: '# Heading\n\nBody text',
      fields: [{ label: 'Author', value: 'Alice' }],
      swatch: '#3b82f6',
    },
    { title: 'Bad URL stripped' },
  ])

  const topArr = extractCommandListItems([{ title: 'Solo', copy: 'x' }])
  assert.deepEqual(topArr, [{ title: 'Solo', copy: 'x' }])
})

test('extractCommandListItems fallback semantics: null -> <pre>, [] -> empty state', () => {
  assert.equal(extractCommandListItems(null), null)
  assert.equal(extractCommandListItems({ text: 'plain' }), null)
  assert.equal(extractCommandListItems([{ nope: true }]), null)
  assert.deepEqual(extractCommandListItems({ items: [] }), [])
  assert.deepEqual(extractCommandListItems([]), [])
})

test('declarative render modes, image/swatch guards, and light markdown parser', () => {
  assert.equal(isDeclarativeRenderMode('list'), true)
  assert.equal(isDeclarativeRenderMode('list-detail'), true)
  assert.equal(isDeclarativeRenderMode('grid'), true)
  assert.equal(isDeclarativeRenderMode('raw'), false)

  assert.equal(safeImageUrl('/plugins/demo/a.png'), '/plugins/demo/a.png')
  assert.equal(safeImageUrl('data:image/svg+xml;base64,abc'), '')
  assert.equal(safeSwatchColor('#10b981'), '#10b981')
  assert.equal(safeSwatchColor('url(javascript:1)'), '')

  const blocks = parseMarkdownBlocks('# Title\n\nHello world\n- one\n- two\n```\ncode()\n```')
  assert.deepEqual(blocks, [
    { kind: 'heading', level: 1, text: 'Title' },
    { kind: 'paragraph', text: 'Hello world' },
    { kind: 'list', items: ['one', 'two'] },
    { kind: 'code', code: 'code()' },
  ])
})

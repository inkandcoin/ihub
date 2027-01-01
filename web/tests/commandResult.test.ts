import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCommandListItems, safeHttpUrl } from '../src/commandResult.ts'

test('safeHttpUrl only allows absolute http(s) URLs', () => {
  assert.equal(safeHttpUrl('https://example.com/a'), 'https://example.com/a')
  assert.equal(safeHttpUrl('http://127.0.0.1:8790/x'), 'http://127.0.0.1:8790/x')
  assert.equal(safeHttpUrl('javascript:alert(1)'), '')
  assert.equal(safeHttpUrl('file:///etc/passwd'), '')
  assert.equal(safeHttpUrl('/relative/path'), '')
  assert.equal(safeHttpUrl(42), '')
})

test('extractCommandListItems reads data.items and top-level arrays', () => {
  const fromObj = extractCommandListItems({
    ok: true,
    items: [
      { title: ' 汉 ', subtitle: ' hàn ', badge: ' 拼音 ', copy: ' 汉 ', url: 'https://zdic.net/hans/汉' },
      { title: 'bad url item', url: 'javascript:alert(1)' },
      { subtitle: 'no title' },
      null,
    ],
  })
  assert.deepEqual(fromObj, [
    { title: '汉', subtitle: 'hàn', badge: '拼音', copy: ' 汉 ', url: 'https://zdic.net/hans/汉' },
    { title: 'bad url item' },
  ])

  const fromArr = extractCommandListItems([{ title: 'row', url: 'http://example.com' }])
  assert.equal(fromArr?.length, 1)
})

test('extractCommandListItems fallback semantics: null -> <pre>, [] -> empty state', () => {
  assert.equal(extractCommandListItems(null), null)
  assert.equal(extractCommandListItems('text'), null)
  assert.equal(extractCommandListItems({ items: 'not-an-array' }), null)
  // All rows malformed: fall back to text rather than showing a blank list.
  assert.equal(extractCommandListItems({ items: [{ subtitle: 'x' }, 1] }), null)
  // Explicitly empty list renders the localized empty state.
  assert.deepEqual(extractCommandListItems({ items: [] }), [])
  assert.deepEqual(extractCommandListItems([]), [])
})

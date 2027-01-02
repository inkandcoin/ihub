import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildQuickPanelUrl,
  parseQuickPanelMessage,
  parsePopoutRequest,
  resolvePluginPopoutUrl,
  buildStagePayload,
  QUICK_PANEL_MAX_TEXT,
} from '../src/quickPanelBridge.ts'

test('buildQuickPanelUrl sets surface=launcher and optional q', () => {
  assert.equal(
    buildQuickPanelUrl('http://memos.ihub.localhost:8790/', 'http://127.0.0.1:8790', ' 买牛奶 '),
    'http://memos.ihub.localhost:8790/?surface=launcher&q=%E4%B9%B0%E7%89%9B%E5%A5%B6',
  )
  assert.equal(
    buildQuickPanelUrl('/plugins/memos/panel/index.html?day=all', 'http://127.0.0.1:8790', ''),
    'http://127.0.0.1:8790/plugins/memos/panel/index.html?day=all&surface=launcher',
  )
})

test('parseQuickPanelMessage only accepts whitelisted actions and safe text', () => {
  assert.deepEqual(parseQuickPanelMessage({ type: 'ihub:ready' }), { action: 'ready' })
  assert.deepEqual(parseQuickPanelMessage({ type: 'ihub:open-full', url: 'https://evil.example' }), { action: 'open-full' })
  assert.deepEqual(parseQuickPanelMessage({ type: 'ihub:paste', text: 'hi' }), { action: 'paste', text: 'hi', autoPaste: true })
  assert.deepEqual(parseQuickPanelMessage({ type: 'ihub:paste', text: 'hi', auto_paste: false }), {
    action: 'paste', text: 'hi', autoPaste: false,
  })
  assert.deepEqual(parseQuickPanelMessage({ type: 'ihub:copy', text: 'c' }), { action: 'copy', text: 'c' })
  assert.equal(parseQuickPanelMessage({ type: 'ihub:eval', code: '1' }), null)
  assert.equal(parseQuickPanelMessage({ type: 'ihub:paste', text: '   ' }), null)
  assert.equal(parseQuickPanelMessage({ type: 'ihub:copy', text: 'x'.repeat(QUICK_PANEL_MAX_TEXT + 1) }), null)
  assert.equal(parseQuickPanelMessage(null), null)
  assert.equal(parseQuickPanelMessage('ihub:close'), null)
})

test('buildStagePayload maps slots/flags without re-coercing types', () => {
  const p = buildStagePayload({
    query: '漢',
    sub: '',
    slots: [{ name: 'words', value: '漢' }],
    flags: [{ name: 'traditional' }, { name: 'limit', value: '5' }],
    argv: ['--traditional', '漢'],
    ready: true,
  })
  assert.deepEqual(p, {
    query: '漢',
    sub: '',
    slots: { words: '漢' },
    flags: { traditional: true, limit: '5' },
    argv: ['--traditional', '漢'],
    ready: true,
  })
  const free = buildStagePayload({ query: 'abc', ready: true })
  assert.deepEqual(free.slots, {})
  assert.deepEqual(free.flags, {})
  assert.equal(free.sub, '')
})

test('parsePopoutRequest & resolvePluginPopoutUrl strictly enforce plugin origin boundaries', () => {
  const ok = parsePopoutRequest({
    type: 'ihub:popout',
    path: 'card.html?id=12',
    title: 'Groceries',
    width: 290,
    height: 310,
    frameless: true,
    always_on_top: true,
    state_key: 'sticky-notes:12',
  })
  assert.deepEqual(ok, {
    path: 'card.html?id=12',
    title: 'Groceries',
    width: 290,
    height: 310,
    frameless: true,
    alwaysOnTop: true,
    stateKey: 'sticky-notes:12',
  })
  assert.equal(parsePopoutRequest({ path: 'https://evil.example/x' }), null)
  assert.equal(parsePopoutRequest({ path: '//evil.example/x' }), null)
  assert.equal(parsePopoutRequest({ path: '../secret' }), null)

  assert.equal(
    resolvePluginPopoutUrl('http://sticky-notes.ihub.localhost:8790/', 'card.html?id=12', 'http://127.0.0.1:8790'),
    'http://sticky-notes.ihub.localhost:8790/card.html?id=12',
  )
  assert.equal(
    resolvePluginPopoutUrl('/plugins/sticky-notes/panel/', 'card.html?id=12', 'http://192.168.1.5:8790'),
    'http://192.168.1.5:8790/plugins/sticky-notes/panel/card.html?id=12',
  )
  assert.deepEqual(
    parseQuickPanelMessage({ type: 'ihub:popout', path: 'card.html?id=5', frameless: true }),
    { action: 'popout', popout: { path: 'card.html?id=5', frameless: true } },
  )
})

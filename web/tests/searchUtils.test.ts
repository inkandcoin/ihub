import test from 'node:test'
import assert from 'node:assert/strict'
import { fuzzyMatch, matchScore } from '../src/searchUtils.ts'

test('launcher supports pinyin initials, full pinyin, prefix and mixed input', () => {
  for (const q of ['汉', 'han', 'hd', 'handian', 'handi', 'hdian', 'hand', 'han dian']) {
    assert.equal(fuzzyMatch('汉典', q), true, `expected 汉典 to match ${q}`)
  }
  assert.equal(fuzzyMatch('便签', 'bianqian'), true)
  assert.equal(fuzzyMatch('便签', 'bq'), true)
  assert.equal(fuzzyMatch('备忘录', 'bwl'), true)
  assert.equal(fuzzyMatch('备忘录', 'beiwanglu'), true)
})

test('polyphones, ü/v/u normalization and rare hanzi initials work via pinyin-pro', () => {
  assert.equal(fuzzyMatch('音乐', 'yinyue'), true)
  assert.equal(fuzzyMatch('重庆', 'chongqing'), true)
  assert.equal(fuzzyMatch('绿书签', 'lvshuqian'), true)
  assert.equal(fuzzyMatch('绿书签', 'lüshuqian'), true)
})

test('english substring, keywords fallback and negative cases behave as expected', () => {
  assert.equal(fuzzyMatch('GitHub Desktop', 'git'), true)
  assert.equal(fuzzyMatch('GitHub Desktop', 'gitdesk'), false) // loose scattered subsequence removed
  assert.equal(fuzzyMatch('Zdic', 'handian', '汉典 汉典拼音'), true)
  assert.equal(fuzzyMatch('汉典', 'zzz'), false)
  assert.equal(fuzzyMatch('汉典', 'handian qqq'), false)
  assert.equal(fuzzyMatch('汉典', ''), true)
})

test('ranking: hdian puts 汉典 first and never matches 剪贴板 via scattered description letters', () => {
  const clipboardKw = '剪贴板 轻量剪贴板历史、智能富预览与一键粘贴 clipboard cb paste history 剪贴板 Lightweight clipboard history with smart preview and quick paste'
  const zdicKw = '汉典 Zdic 查字词读音、部首笔画与释义 zdic'
  const hdScore = matchScore('汉典', 'hdian', zdicKw)
  const cbScore = matchScore('剪贴板', 'hdian', clipboardKw)
  assert.ok(hdScore > 0, '汉典 must match hdian')
  assert.ok(hdScore > cbScore, `汉典 (${hdScore}) should outrank 剪贴板 (${cbScore})`)
  // Name match always beats keyword/description-only match.
  assert.ok(matchScore('汉典', '汉典', '') > matchScore('记事本', '汉典', '备注 汉典 记事'))
})

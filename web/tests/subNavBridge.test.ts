import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSubNavModel, buildSubNavSelectMessage } from '../src/subNavBridge.ts'

test('parseSubNavModel accepts valid groups and trims fields', () => {
  const m = parseSubNavModel({
    type: 'ihb:subnav-model',
    title: ' 音乐 ',
    settingsId: ' settings ',
    groups: [
      {
        label: ' 播放设备 ',
        items: [
          { id: 'player:p1', label: ' 本机播放 ', badge: '本机', active: true },
          { id: 'player:p2', label: '电视' },
          { id: '', label: 'missing id' },
        ],
      },
      { label: 'empty', items: [] },
    ],
  })
  assert.ok(m)
  assert.equal(m.title, '音乐')
  assert.equal(m.settingsId, 'settings')
  assert.equal(m.groups.length, 1)
  assert.equal(m.groups[0].label, '播放设备')
  assert.deepEqual(m.groups[0].items, [
    { id: 'player:p1', label: '本机播放', badge: '本机', active: true },
    { id: 'player:p2', label: '电视' },
  ])
  assert.deepEqual(buildSubNavSelectMessage('view:search'), { type: 'ihb:subnav-select', id: 'view:search' })
})

test('parseSubNavModel rejects malformed payloads', () => {
  assert.equal(parseSubNavModel(null), null)
  assert.equal(parseSubNavModel('x'), null)
  assert.equal(parseSubNavModel({ groups: [] }), null)
  assert.equal(parseSubNavModel({ groups: [{ items: [{ id: 'a' }] }] }), null)
})

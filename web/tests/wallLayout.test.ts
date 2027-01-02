import test from 'node:test'
import assert from 'node:assert/strict'
import { visibleItems, toBaseEntry } from '../src/wallLayout.ts'

test('visibleItems keeps resizable footprint for app/capsule icons and fixes folders to 1x1', () => {
  const entries = {
    'tool:music': { page: 0, x: 0, y: 0, w: 3, h: 1 },
    'app:caps/a.html': { page: 0, x: 3, y: 0, w: 2, h: 2 },
    'folder:f1': { page: 0, x: 5, y: 0, w: 3, h: 2 },
  }
  const items = visibleItems({
    entries,
    hidden: [],
    folders: [{ id: 'f1', name: 'F', memberIds: [] } as never],
    cells: [],
    icons: [{ id: 'tool:music' }, { id: 'app:caps/a.html' }],
    cols: 12,
    rows: 20,
  })
  const m = items.find((i) => i.id === 'tool:music')
  assert.ok(m)
  assert.equal(m.kind, 'icon')
  assert.equal(m.entry.w, 3)
  assert.equal(m.entry.h, 1)
  const cap = items.find((i) => i.id === 'app:caps/a.html')
  assert.equal(cap?.entry.w, 2)
  assert.equal(cap?.entry.h, 2)
  const fol = items.find((i) => i.kind === 'folder')
  assert.equal(fol?.entry.w, 1)
  assert.equal(fol?.entry.h, 1)
})

test('toBaseEntry scales icon dimensions across column counts instead of forcing 1x1', () => {
  const e = { page: 1, x: 1, y: 2, w: 2, h: 2 }
  const out = toBaseEntry(e, 6, 'icon')
  assert.equal(out.w, 4)
  assert.equal(out.h, 2)
})

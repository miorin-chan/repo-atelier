import test from 'node:test'
import assert from 'node:assert/strict'

import { COLUMN_MIN, columnLayout, isShown, LAYOUT_COLUMNS, layoutWidth, PANEL_LAYOUTS } from '../dist/react/columns.js'

const wide = { width: 1440, layout: 'repos', reading: 'history', reposWidth: 360 } as const
const ids = (layout: ReturnType<typeof columnLayout>) => layout.map(column => column.id)

test('Repositories keeps its own width beside History, which takes the rest', () => {
  const both = [{ id: 'repos', width: 360 }, { id: 'history', width: null }]
  assert.deepEqual(columnLayout(wide), both)
  // Before the first measurement every column of the layout shows.
  assert.deepEqual(columnLayout({ ...wide, width: 0 }), both)
})

test('a layout of one column fills the panel at any width, whatever is being read', () => {
  for (const [layout, id] of [['history', 'history'], ['tiles', 'repos']] as const) {
    for (const width of [0, 200, 1440]) {
      for (const reading of ['repos', 'history'] as const) {
        assert.deepEqual(columnLayout({ ...wide, layout, width, reading }), [{ id, width: null }], `${layout} ${width} ${reading}`)
      }
    }
  }
})

test('each layout shows its columns from its own width; one pixel narrower shows the one being read', () => {
  assert.deepEqual(PANEL_LAYOUTS, ['repos', 'history', 'tiles'])
  for (const layout of PANEL_LAYOUTS) {
    assert.deepEqual(ids(columnLayout({ ...wide, layout, width: layoutWidth(layout) })), LAYOUT_COLUMNS[layout], layout)
  }
  for (const reading of ['repos', 'history'] as const) {
    assert.deepEqual(columnLayout({ ...wide, width: layoutWidth('repos') - 1, reading }), [{ id: reading, width: null }])
  }
})

test('Repositories shrinks so that History keeps its minimum, and is never drawn below its own', () => {
  const width = COLUMN_MIN.repos + COLUMN_MIN.history + 100
  assert.equal(columnLayout({ ...wide, width, reposWidth: 600 })[0].width, COLUMN_MIN.repos + 100)
  assert.equal(columnLayout({ ...wide, reposWidth: 10 })[0].width, COLUMN_MIN.repos)
})

test('isShown answers for the columns of a layout', () => {
  const layout = columnLayout({ ...wide, layout: 'history' })
  assert.equal(isShown(layout, 'history'), true)
  assert.equal(isShown(layout, 'repos'), false)
})

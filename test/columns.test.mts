import test from 'node:test'
import assert from 'node:assert/strict'

import { COLUMN_MIN, columnLayout, isShown, LAYOUT_COLUMNS, layoutWidth, PANEL_LAYOUTS } from '../dist/react/columns.js'
import { isTiled, LAYOUT_FOLDS, panelLayout } from '../dist/react/state.js'

const widths = { repos: 360, history: 320 }
const all = new Set(['repos', 'history'] as const)
const ids = (layout: ReturnType<typeof columnLayout>) => layout.map(column => column.id)

test('a wide panel shows every open column and the rightmost takes the rest', () => {
  const layout = columnLayout({ width: 1440, open: all, reading: 'history', widths })
  assert.deepEqual(layout, [
    { id: 'repos', folded: [], width: 360 },
    { id: 'history', folded: [], width: 320 },
    { id: 'step', folded: [], width: null },
  ])
  // Before the first measurement every open column shows at its own width.
  assert.deepEqual(ids(columnLayout({ width: 0, open: all, reading: 'repos', widths })), ['repos', 'history', 'step'])
})

test('folded columns are named in the next shown column, and only to its left', () => {
  const historyOnly = columnLayout({ width: 1440, open: new Set(['history']), reading: 'history', widths })
  assert.deepEqual(historyOnly.map(column => [column.id, column.folded]), [['history', ['repos']], ['step', []]])
  const stepOnly = columnLayout({ width: 1440, open: new Set(), reading: 'step', widths })
  assert.deepEqual(stepOnly, [{ id: 'step', folded: ['repos', 'history'], width: null }])
  // A folded History between two shown columns is named in Step.
  const between = columnLayout({ width: 1440, open: new Set(['repos']), reading: 'repos', widths })
  assert.deepEqual(between, [
    { id: 'repos', folded: [], width: 360 },
    { id: 'step', folded: ['history'], width: null },
  ])
})

test('a column shown alone fills the panel at any width, folding every other one', () => {
  for (const width of [0, COLUMN_MIN.repos - 1, 1440]) {
    for (const reading of ['repos', 'history', 'step'] as const) {
      assert.deepEqual(columnLayout({ width, open: new Set(['repos']), reading, widths, alone: 'repos' }), [
        { id: 'repos', folded: [], width: null },
      ], `${width} ${reading}`)
    }
  }
  // Without it the same folds keep Step beside Repositories.
  assert.deepEqual(ids(columnLayout({ width: 1440, open: new Set(['repos']), reading: 'repos', widths, alone: null })), ['repos', 'step'])
})

test('a narrow panel folds from the left but always keeps the reading column', () => {
  const twoFit = COLUMN_MIN.history + COLUMN_MIN.step
  assert.deepEqual(ids(columnLayout({ width: twoFit, open: all, reading: 'step', widths })), ['history', 'step'])
  assert.deepEqual(ids(columnLayout({ width: twoFit, open: all, reading: 'history', widths })), ['history', 'step'])
  // Reading Repositories keeps it on show; the window ends at History instead of Step.
  const reposFirst = columnLayout({ width: twoFit, open: all, reading: 'repos', widths })
  assert.deepEqual(reposFirst.map(column => [column.id, column.folded, column.width]), [
    ['repos', [], 360], ['history', [], null],
  ])
  // One column at a time below that, with every column to its left named as folded.
  const single = columnLayout({ width: twoFit - 1, open: all, reading: 'step', widths })
  assert.deepEqual(single, [{ id: 'step', folded: ['repos', 'history'], width: null }])
  assert.deepEqual(columnLayout({ width: 360, open: all, reading: 'repos', widths }), [{ id: 'repos', folded: [], width: null }])
})

test('reading a folded column moves the reading to the next open column on its right', () => {
  assert.deepEqual(ids(columnLayout({ width: 400, open: new Set(['history']), reading: 'repos', widths })), ['history'])
  assert.deepEqual(ids(columnLayout({ width: 400, open: new Set(), reading: 'history', widths })), ['step'])
})

test('fixed columns shrink from the left so the flexible one keeps its minimum', () => {
  const wide = { repos: 600, history: 480 }
  const width = COLUMN_MIN.repos + COLUMN_MIN.history + COLUMN_MIN.step + 100
  const layout = columnLayout({ width, open: all, reading: 'step', widths: wide })
  assert.deepEqual(layout.map(column => column.width), [COLUMN_MIN.repos, COLUMN_MIN.history + 100, null])
  // Stored widths below the minimum are drawn at the minimum.
  const tight = columnLayout({ width: 2000, open: all, reading: 'step', widths: { repos: 10, history: 10 } })
  assert.deepEqual(tight.map(column => column.width), [COLUMN_MIN.repos, COLUMN_MIN.history, null])
})

test('isShown answers for the columns of a layout', () => {
  const layout = columnLayout({ width: 760, open: all, reading: 'step', widths })
  assert.equal(isShown(layout, 'step'), true)
  assert.equal(isShown(layout, 'history'), true)
  assert.equal(isShown(layout, 'repos'), false)
})

test('each layout folds to itself and shows its columns from its own width, not one pixel below', () => {
  assert.deepEqual(PANEL_LAYOUTS, ['repos', 'history', 'step', 'tiles'])
  assert.deepEqual(Object.fromEntries(PANEL_LAYOUTS.map(layout => [layout, layoutWidth(layout)])), {
    repos: COLUMN_MIN.repos + COLUMN_MIN.history + COLUMN_MIN.step,
    history: COLUMN_MIN.history + COLUMN_MIN.step,
    step: COLUMN_MIN.step,
    tiles: COLUMN_MIN.repos,
  })
  for (const layout of PANEL_LAYOUTS) {
    const folds = LAYOUT_FOLDS[layout]
    assert.equal(panelLayout(folds), layout)
    const open = new Set([
      ...(folds.reposFolded === false ? ['repos'] : []),
      ...(folds.historyFolded ? [] : ['history']),
    ])
    const lay = (width: number) => columnLayout({
      width, open, reading: 'step', widths, alone: isTiled(folds) ? 'repos' : null,
    })
    assert.deepEqual(ids(lay(layoutWidth(layout))), LAYOUT_COLUMNS[layout], layout)
    if (LAYOUT_COLUMNS[layout].length > 1) {
      // One pixel narrower, the layout keeps its folds but shows fewer columns: the menu offers them in turn.
      assert.ok(lay(layoutWidth(layout) - 1).length < LAYOUT_COLUMNS[layout].length, layout)
    }
  }
})

test('a Repositories column not yet resolved counts as folded in the layout', () => {
  assert.equal(panelLayout({ reposFolded: null, historyFolded: false }), 'history')
  assert.equal(panelLayout({ reposFolded: null, historyFolded: true }), 'step')
  assert.equal(panelLayout({ reposFolded: true, historyFolded: true }), 'step')
  assert.equal(panelLayout({ reposFolded: false, historyFolded: true }), 'tiles')
})

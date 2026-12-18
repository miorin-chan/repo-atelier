import test from 'node:test'
import assert from 'node:assert/strict'

import { COLUMN_MIN, DIVIDER_WIDTH, columnLayout, isShown } from '../dist/react/columns.js'

const widths = { repos: 360, history: 320 }
const all = new Set(['repos', 'history'] as const)
const ids = (layout: ReturnType<typeof columnLayout>) => layout.map(column => column.id)

test('a wide panel shows every open column and the rightmost takes the rest', () => {
  const layout = columnLayout({ width: 1440, open: all, reading: 'history', widths })
  assert.deepEqual(layout, [
    { id: 'repos', crumbs: [], width: 360 },
    { id: 'history', crumbs: [], width: 320 },
    { id: 'step', crumbs: [], width: null },
  ])
  // Before the first measurement every open column shows at its own width.
  assert.deepEqual(ids(columnLayout({ width: 0, open: all, reading: 'repos', widths })), ['repos', 'history', 'step'])
})

test('folded columns leave crumbs in the next shown column, and only to its left', () => {
  const historyOnly = columnLayout({ width: 1440, open: new Set(['history']), reading: 'history', widths })
  assert.deepEqual(historyOnly.map(column => [column.id, column.crumbs]), [['history', ['repos']], ['step', []]])
  const stepOnly = columnLayout({ width: 1440, open: new Set(), reading: 'step', widths })
  assert.deepEqual(stepOnly, [{ id: 'step', crumbs: ['repos', 'history'], width: null }])
  // A folded History between two shown columns puts its crumb in Step.
  const between = columnLayout({ width: 1440, open: new Set(['repos']), reading: 'repos', widths, widen: 'repos' })
  assert.deepEqual(between, [
    { id: 'repos', crumbs: [], width: null },
    { id: 'step', crumbs: ['history'], width: COLUMN_MIN.step },
  ])
})

test('a narrow panel folds from the left but always keeps the reading column', () => {
  const twoFit = COLUMN_MIN.history + COLUMN_MIN.step + DIVIDER_WIDTH
  assert.deepEqual(ids(columnLayout({ width: twoFit, open: all, reading: 'step', widths })), ['history', 'step'])
  assert.deepEqual(ids(columnLayout({ width: twoFit, open: all, reading: 'history', widths })), ['history', 'step'])
  // Reading Repositories keeps it on show; the window ends at History instead of Step.
  const reposFirst = columnLayout({ width: twoFit, open: all, reading: 'repos', widths })
  assert.deepEqual(reposFirst.map(column => [column.id, column.crumbs, column.width]), [
    ['repos', [], 360], ['history', [], null],
  ])
  // One column at a time below that, with every column to its left as crumbs.
  const single = columnLayout({ width: twoFit - 1, open: all, reading: 'step', widths })
  assert.deepEqual(single, [{ id: 'step', crumbs: ['repos', 'history'], width: null }])
  assert.deepEqual(columnLayout({ width: 360, open: all, reading: 'repos', widths }), [{ id: 'repos', crumbs: [], width: null }])
})

test('reading a folded column moves the reading to the next open column on its right', () => {
  assert.deepEqual(ids(columnLayout({ width: 400, open: new Set(['history']), reading: 'repos', widths })), ['history'])
  assert.deepEqual(ids(columnLayout({ width: 400, open: new Set(), reading: 'history', widths })), ['step'])
})

test('fixed columns shrink from the left so the flexible one keeps its minimum', () => {
  const wide = { repos: 600, history: 480 }
  const width = COLUMN_MIN.repos + COLUMN_MIN.history + COLUMN_MIN.step + 2 * DIVIDER_WIDTH + 100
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

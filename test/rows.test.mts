/** Where timeline rows and lanes sit around the step an open row shows. */

import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_ROW_HEIGHT as ROW } from '../dist/react/history/layout.js'
import { rowAt, rowTop, stretchLane } from '../dist/react/history/rows.js'

const gap = { after: 2, height: 300 }

test('rows after the open one move down by its step, and an offset finds the row it falls in', () => {
  assert.deepEqual([0, 2, 3, 5].map(index => rowTop(index, null)), [0, 2 * ROW, 3 * ROW, 5 * ROW])
  assert.deepEqual([0, 2, 3, 5].map(index => rowTop(index, gap)), [0, 2 * ROW, 3 * ROW + 300, 5 * ROW + 300])
  for (const shown of [null, gap]) {
    for (const index of [0, 1, 2, 3, 7]) {
      assert.equal(rowAt(rowTop(index, shown), shown), index)
      assert.equal(rowAt(rowTop(index, shown) + ROW - 1, shown), index)
    }
  }
  assert.equal(rowAt(3 * ROW, gap), 2, 'the step belongs to the row that opened it')
  assert.equal(rowAt(3 * ROW + 299, gap), 2)
  assert.equal(rowAt(-20, gap), 0, 'an overscrolled list starts at its first row')
})

test('a lane runs straight past the step and bends only between the rows around it', () => {
  const room = 300 / ROW
  const straight = [{ x: 7, y: 0.5 }, { x: 7, y: 8.5 }]
  assert.deepEqual(stretchLane(straight, gap), [{ x: 7, y: 0.5 }, { x: 7, y: 8.5 + room }])
  // This lane leaves the open row and changes lanes on the way to the next one.
  const branch = [{ x: 7, y: 2.5 }, { x: 21, y: 3.5 }, { x: 21, y: 6.5 }]
  assert.deepEqual(stretchLane(branch, gap), [
    { x: 7, y: 2.5 }, { x: 7, y: 2.5 + room }, { x: 21, y: 3.5 + room }, { x: 21, y: 6.5 + room },
  ])
  // Rejected: a lane that ends at the open row is left as it is.
  const above = [{ x: 7, y: 0.5 }, { x: 21, y: 2.5 }]
  assert.deepEqual(stretchLane(above, gap), above)
})

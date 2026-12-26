/** Row marks outside React state: who hears about a change, and when. */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createRowPointer, createRowSet } from '../dist/react/detail/marks.js'
import { loadClientModule, withHarness } from './.helpers/keyboard-harness.mts'

test('a row set tells only the followers of a row whose answer changed, until they stop', () => {
  const near = createRowSet(['a'])
  const heard: string[] = []
  const stop = near.follow('a', () => { heard.push(`a ${near.has('a')}`) })
  near.follow('b', () => { heard.push(`b ${near.has('b')}`) })

  near.set('b', true)
  near.set('a', false)
  assert.deepEqual(heard, ['b true', 'a false'], 'each hears of its own row, with the new answer in place')

  near.set('a', false)
  near.set('c', true)
  assert.equal(heard.length, 2, 'the same answer, and a row nobody follows, reach no one')

  stop()
  near.set('a', true)
  assert.equal(heard.length, 2)
})

test('a row pointer marks one row at a time and tells the row it leaves and the row it reaches', () => {
  const cursor = createRowPointer('a')
  const heard: string[] = []
  for (const key of ['a', 'b', 'c']) {
    cursor.follow(key, () => { heard.push(`${key} ${cursor.has(key)} at ${cursor.current}`) })
  }

  cursor.move('b')
  assert.deepEqual(heard.splice(0), ['a false at b', 'b true at b'])
  cursor.move('b')
  assert.deepEqual(heard.splice(0), [])
  cursor.move(null)
  assert.deepEqual(heard.splice(0), ['b false at null'])
  cursor.move('c')
  assert.deepEqual(heard.splice(0), ['c true at c'])
})

test('a row shows a mark that moved after the row was drawn and before it began to follow', async () => {
  await withHarness(async harness => {
    const { useRowMark } = await loadClientModule('src/react/detail/marks.ts', harness)
    const { createElement, useLayoutEffect } = harness.react
    const cursor = createRowPointer('a')
    const Row = ({ name }: { name: string }) => {
      useLayoutEffect(() => { if (name === 'a') cursor.move('b') }, [name])
      return createElement('i', { 'data-cursor': useRowMark(cursor, name) })
    }
    harness.mount(['a', 'b'].map(name => createElement(Row, { key: name, name })))
    assert.deepEqual(harness.document.body.children.map((row: { dataset: { cursor: string } }) => row.dataset.cursor), ['false', 'true'])
  })
})

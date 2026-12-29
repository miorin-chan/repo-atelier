/** Unsaved edits: what they survive, and what a new reading of the disk means for them. */

import test from 'node:test'
import assert from 'node:assert/strict'

import { diskChange, flushDrafts, isDraftStored, moveDrafts, readDraft, resetDrafts, writeDraft } from '../dist/react/drafts.js'
import { fakeStorage } from './.helpers/keyboard-harness.mts'

const file = (text: string, version: string, lineEnding: 'lf' | 'crlf' = 'lf') => ({ path: 'a.txt', text, lineEnding, version })

/** Run with a session storage of its own. */
function withStorage(run: (storage: any) => void, storage = fakeStorage()) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
  resetDrafts()
  try {
    run(storage)
  } finally {
    resetDrafts()
    if (saved === undefined) delete (globalThis as any).sessionStorage
    else Object.defineProperty(globalThis, 'sessionStorage', saved)
  }
}

test('a draft survives a reload until it is saved or reverted, each file and repository its own', () => {
  withStorage(() => {
    const draft = { file: file('one\n', 'v1'), text: 'mine\n' }
    writeDraft('/repo', 'a.txt', draft)
    writeDraft('/repo', 'b.txt', { file: { ...file('b\n', 'v1'), path: 'b.txt' }, text: 'B\n' })
    writeDraft('/repo', 'b.txt', null)
    flushDrafts()
    resetDrafts()
    assert.deepEqual(readDraft('/repo', 'a.txt'), draft)
    assert.equal(readDraft('/repo', 'b.txt'), undefined)
    assert.equal(readDraft('/other', 'a.txt'), undefined)
  })
})

test('neither a rename nor its inverse overwrites an orphaned draft or moves part of a batch', () => {
  withStorage(() => {
    const paths = ['other', 'a', 'b']
    for (const path of paths) writeDraft('/repo', path, { file: { ...file('', 'v1'), path }, text: `draft-${path}` })
    const texts = () => paths.map(path => readDraft('/repo', path)?.text)
    const before = texts()
    moveDrafts('/repo', path => path === 'other' ? 'new' : path === 'a' ? 'b' : path)
    assert.deepEqual(texts(), before)
    assert.equal(readDraft('/repo', 'new'), undefined)
    moveDrafts('/repo', path => path === 'b' ? 'a' : path)
    flushDrafts()
    resetDrafts()
    assert.deepEqual(texts(), before)
  })
})

test('a stored draft of another shape is not taken for one', () => {
  const storage = fakeStorage()
  const key = `vcs-draft:${JSON.stringify(['/repo', 'a.txt'])}`
  for (const raw of ['{', '{}', JSON.stringify({ text: 'x', file: { ...file('', 'v1'), lineEnding: 'cr' } }), JSON.stringify({ text: 1, file: file('', 'v1') })]) {
    storage.setItem(key, raw)
    withStorage(() => { assert.equal(readDraft('/repo', 'a.txt'), undefined, raw) }, storage)
  }
})

test('a draft too large to store stays in memory, says so, and leaves no older copy behind', () => {
  withStorage(storage => {
    writeDraft('/repo', 'a.txt', { file: file('one\n', 'v1'), text: 'short\n' })
    flushDrafts()
    assert.equal(isDraftStored('/repo', 'a.txt'), true)
    const { setItem } = storage
    storage.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
    writeDraft('/repo', 'a.txt', { file: file('one\n', 'v1'), text: 'long\n' })
    flushDrafts()
    assert.equal(isDraftStored('/repo', 'a.txt'), false)
    assert.equal(readDraft('/repo', 'a.txt')!.text, 'long\n')
    storage.setItem = setItem
    resetDrafts()
    assert.equal(readDraft('/repo', 'a.txt'), undefined)
  })
})

test('a new reading of the disk is adopted unless both it and the edit changed the file', () => {
  const base = file('one\n', 'v1')
  assert.equal(diskChange(base, 'mine\n', base), 'same')
  assert.equal(diskChange(base, 'one\n', file('theirs\n', 'v2')), 'adopt', 'nothing was typed')
  assert.equal(diskChange(base, 'mine\n', file('one\n', 'v2')), 'adopt', 'the file was only touched')
  assert.equal(diskChange(base, 'mine\n', file('mine\n', 'v2')), 'adopt', 'both sides made the same edit')
  assert.equal(diskChange(base, 'mine\n', file('theirs\n', 'v2')), 'conflict')
  assert.equal(diskChange(base, 'mine\n', file('one\n', 'v2', 'crlf')), 'conflict', 'new line endings rewrite every line')
})

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyReadingSnapshot,
  captureReadingSnapshot,
  extractReadingSnapshot,
  handoffReadingState,
  hasReadingContent,
  onReadingHandoff,
  pendingRevealNode,
  registerReadingReader,
} from '../dist/react/handoff.js'
import { defaultState, loadState, saveState, WORKING_COPY, WORKTREE, worktreeNode } from '../dist/react/state.js'
import { fakeStorage } from './.helpers/keyboard-harness.mts'

test('extractReadingSnapshot clones reading fields and hasReadingContent guards empty views', () => {
  const empty = extractReadingSnapshot(defaultState())
  assert.equal(hasReadingContent(empty), false)

  const populated = extractReadingSnapshot({
    ...defaultState(),
    repo: '/ws/alpha',
    worktrees: ['/ws/alpha', '/ws/alpha-wt'],
    node: 'abcdef1234567',
    nodeChosen: true,
    detailView: 'files',
    browse: { dirs: ['src/'], files: ['src/app.ts'], cursor: 'src/app.ts', anchor: { path: 'src/app.ts', line: 42, version: null } },
  })
  assert.equal(hasReadingContent(populated), true)
  populated.worktrees.push('/mutated')
  assert.equal(hasReadingContent(extractReadingSnapshot({ ...defaultState(), timelineScope: 'all' })), true)
  assert.equal(hasReadingContent(extractReadingSnapshot({ ...defaultState(), tiled: true })), true)
})

test('pendingRevealNode flags commit and stash nodes only in repository timeline scope', () => {
  const base = extractReadingSnapshot({ ...defaultState(), repo: '/ws/alpha' })
  assert.equal(pendingRevealNode({ ...base, node: null }), null)
  assert.equal(pendingRevealNode({ ...base, node: WORKTREE }), null)
  assert.equal(pendingRevealNode({ ...base, node: WORKING_COPY }), null)
  assert.equal(pendingRevealNode({ ...base, node: worktreeNode('/ws/alpha') }), null)
  assert.equal(pendingRevealNode({ ...base, node: '1234567890abcdef' }), '1234567890abcdef')
  assert.equal(pendingRevealNode({ ...base, node: 'stash:1234567890abcdef' }), 'stash:1234567890abcdef')
  assert.equal(pendingRevealNode({ ...base, timelineScope: 'all', node: '1234567890abcdef' }), null)
})

test('applyReadingSnapshot transfers reading content while preserving destination layout geometry', () => {
  const sidebar = {
    ...defaultState(),
    repo: '/ws/alpha',
    worktrees: ['/ws/alpha'],
    node: 'abcdef1234567',
    nodeChosen: true,
    ref: 'HEAD',
    detailView: 'files' as const,
    browse: {
      dirs: ['src/'],
      files: ['src/main.ts'],
      cursor: 'src/main.ts',
      anchor: { path: 'src/main.ts', line: 18, version: { scope: 'commit' as const, rev: 'abcdef1234567', root: '/ws/alpha' } },
    },
    folds: { 'commit|src/main.ts': true },
    anchor: { key: 'commit|src/main.ts', offset: 96 },
    twoColumns: false,
    sidebarWidth: 280,
    overview: false,
    overviewWidth: 320,
    split: false,
    wrap: false,
    tiled: true,
    tileOrder: 'directory' as const,
    tileExpanded: ['/ws/beta'],
  }

  const workbench = {
    ...defaultState(),
    repo: '/ws/old',
    node: '9999999',
    nodeChosen: true,
    twoColumns: true,
    sidebarWidth: 420,
    overview: true,
    overviewWidth: 460,
    split: true,
    wrap: true,
    wholeFile: true,
    mergeStaging: false,
  }

  // Ascending to workbench preserves tiled mode and remembers workbench's overviewBeforeTile.
  const ascended = applyReadingSnapshot(workbench, extractReadingSnapshot(sidebar), { preserveTiled: true })
  assert.equal(ascended.repo, '/ws/alpha')
  assert.equal(ascended.node, 'abcdef1234567')
  assert.equal(ascended.nodeChosen, true)
  assert.equal(ascended.ref, 'HEAD')
  assert.equal(ascended.detailView, 'files')
  assert.equal(ascended.browse.anchor?.line, 18)
  assert.deepEqual(ascended.folds, { 'commit|src/main.ts': true })
  assert.deepEqual(ascended.anchor, { key: 'commit|src/main.ts', offset: 96 })
  assert.equal(ascended.tiled, true)
  assert.equal(ascended.overview, false)
  assert.equal(ascended.overviewBeforeTile, true)
  assert.equal(ascended.tileOrder, 'directory')
  assert.deepEqual(ascended.tileExpanded, ['/ws/beta'])
  // Destination surface geometry & display toggles stay intact.
  assert.equal(ascended.twoColumns, true)
  assert.equal(ascended.sidebarWidth, 420)
  assert.equal(ascended.overviewWidth, 460)
  assert.equal(ascended.split, true)
  assert.equal(ascended.wrap, true)
  assert.equal(ascended.wholeFile, true)
  assert.equal(ascended.mergeStaging, false)

  // Descending to narrow sidebar exits tiled mode and preserves sidebar's own layout.
  const descended = applyReadingSnapshot(
    { ...sidebar, tiled: true, overview: false, overviewBeforeTile: false },
    extractReadingSnapshot({ ...workbench, repo: '/ws/gamma', node: 'fedcba9876543', tiled: true }),
    { preserveTiled: false },
  )
  assert.equal(descended.repo, '/ws/gamma')
  assert.equal(descended.node, 'fedcba9876543')
  assert.equal(descended.tiled, false)
  assert.equal(descended.overview, false, 'restores destination overviewBeforeTile when exiting tiled')
  assert.equal(descended.overviewBeforeTile, false)
  assert.equal(descended.twoColumns, false)
  assert.equal(descended.sidebarWidth, 280)
  assert.equal(descended.overviewWidth, 320)
})

test('handoffReadingState captures live readers, persists cold targets, notifies live targets, and rejects invalid scopes', () => {
  const storage = fakeStorage()

  // Invalid or identical scopes and unloaded sources do nothing.
  assert.equal(handoffReadingState('', 'ws:1', {}, storage), false)
  assert.equal(handoffReadingState('s1', '', {}, storage), false)
  assert.equal(handoffReadingState('s1', 's1', {}, storage), false)
  saveState('ws:1', { ...defaultState(), repo: '/ws/existing', overview: true }, storage)
  assert.equal(handoffReadingState('s-empty', 'ws:1', {}, storage), false)
  assert.equal(loadState('ws:1', storage).repo, '/ws/existing', 'unloaded source never overwrites target')

  // Live reader beats stale sessionStorage and queues a handoff for a cold destination.
  saveState('s-live', { ...defaultState(), repo: '/ws/stale' }, storage)
  const disposeReader = registerReadingReader('s-live', () => extractReadingSnapshot({
    ...defaultState(),
    repo: '/ws/fresh',
    node: '1234567890ab',
    nodeChosen: true,
    anchor: { key: 'commit|a.ts', offset: 120 },
  }))
  try {
    assert.equal(captureReadingSnapshot('s-live', storage).repo, '/ws/fresh')
    assert.equal(handoffReadingState('s-live', 'ws:1', { preserveTiled: true }, storage), true)
    const persisted = loadState('ws:1', storage)
    assert.equal(persisted.repo, '/ws/fresh')
    assert.equal(persisted.node, '1234567890ab')
    assert.equal(persisted.overview, true, 'target overview preference is preserved')

    // Cold destination receives the queued handoff once on mount.
    const received: unknown[] = []
    const unsub = onReadingHandoff('ws:1', handoff => { received.push(handoff) })
    assert.equal(received.length, 1)
    assert.equal((received[0] as { snapshot: { repo: string } }).snapshot.repo, '/ws/fresh')

    // Subsequent handoff to the live destination delivers synchronously.
    assert.equal(handoffReadingState('s-live', 'ws:1', { preserveTiled: false }, storage), true)
    assert.equal(received.length, 2)
    assert.equal((received[1] as { preserveTiled: boolean }).preserveTiled, false)
    unsub()
  } finally {
    disposeReader()
  }
  // After reader unmounts, capture falls back to sessionStorage.
  assert.equal(captureReadingSnapshot('s-live', storage).repo, '/ws/stale')
})

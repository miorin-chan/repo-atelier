import test from 'node:test'
import assert from 'node:assert/strict'

import {
  applyReadingSnapshot,
  captureReadingSnapshot,
  clearPendingPanelRequests,
  extractReadingSnapshot,
  handoffReadingState,
  hasReadingContent,
  onReadingHandoff,
  pendingRevealNode,
  registerReadingReader,
} from '../dist/react/handoff.js'
import { clearPanelState, defaultState, isTiled, loadState, saveState, WORKING_COPY, WORKTREE, worktreeNode } from '../dist/react/state.js'
import { onPanelCommand, sendPanelCommand } from '../dist/react/commands.js'
import { fakeStorage } from './.helpers/keyboard-harness.mts'

test('removed scopes lose queued navigation and storage, disposal keeps other saved positions', () => {
  const storage = fakeStorage()
  saveState('s', { ...defaultState(), repo: '/ws/repo' }, storage)
  for (const scope of ['a', 'b']) {
    sendPanelCommand(scope, 'tile')
    handoffReadingState('s', scope, {}, storage)
  }
  clearPanelState('a', storage)
  clearPendingPanelRequests('a')
  assert.equal(loadState('a', storage).repo, null)
  onReadingHandoff('a', () => assert.fail('unexpected handoff'))()
  onPanelCommand('a', () => assert.fail('unexpected command'))()
  const commands: string[] = []
  onPanelCommand('b', command => commands.push(command))()
  assert.deepEqual(commands, ['tile'])
  clearPendingPanelRequests()
  onReadingHandoff('b', () => assert.fail('unexpected handoff after disposal'))()
  assert.equal(loadState('b', storage).repo, '/ws/repo')
})

test('extractReadingSnapshot clones reading fields and hasReadingContent guards empty views', () => {
  const empty = extractReadingSnapshot(defaultState())
  assert.equal(hasReadingContent(empty), false)

  const populated = extractReadingSnapshot({
    ...defaultState(),
    repo: '/ws/alpha',
    worktrees: ['/ws/alpha', '/ws/alpha-wt'],
    node: 'abcdef1234567',
    nodeChosen: true,
    treeDirs: ['src/'],
  })
  assert.equal(hasReadingContent(populated), true)
  populated.worktrees.push('/mutated')
  assert.equal(hasReadingContent(extractReadingSnapshot({ ...defaultState(), timelineScope: 'all' })), true)
  assert.equal(hasReadingContent(extractReadingSnapshot({ ...defaultState(), reposFolded: false, historyFolded: true })), true)
  assert.equal(hasReadingContent(extractReadingSnapshot({ ...defaultState(), historyFolded: true })), false)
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
    treeDirs: ['src/'],
    folds: { 'commit|src/main.ts': true },
    anchor: { key: 'commit|src/main.ts', offset: 96 },
    sidebarWidth: 300,
    reposFolded: false,
    historyFolded: true,
    overviewWidth: 320,
    split: false,
    wrap: false,
    reposOrder: 'directory' as const,
    listFilters: { kind: 'repositories' as const, query: 'beta', state: 'behind' as const, rule: 'clean' as const },
    overviewScroll: 42,
    tileExpanded: ['/ws/beta'],
  }

  const workbench = {
    ...defaultState(),
    repo: '/ws/old',
    node: '9999999',
    nodeChosen: true,
    sidebarWidth: 420,
    reposFolded: true,
    historyFolded: false,
    overviewWidth: 460,
    split: true,
    wrap: true,
    wholeFile: true,
    mergeStaging: false,
  }

  // Ascending to workbench carries the tiles: Repositories opens and History folds beside it.
  const ascended = applyReadingSnapshot(workbench, extractReadingSnapshot(sidebar), { preserveTiled: true })
  assert.equal(ascended.repo, '/ws/alpha')
  assert.equal(ascended.node, 'abcdef1234567')
  assert.equal(ascended.nodeChosen, true)
  assert.equal(ascended.ref, 'HEAD')
  assert.deepEqual(ascended.treeDirs, ['src/'])
  assert.deepEqual(ascended.folds, { 'commit|src/main.ts': true })
  assert.deepEqual(ascended.anchor, { key: 'commit|src/main.ts', offset: 96 })
  assert.equal(isTiled(ascended), true)
  assert.equal(ascended.reposFolded, false)
  assert.equal(ascended.historyFolded, true)
  assert.equal(ascended.reposOrder, 'directory')
  assert.deepEqual(ascended.listFilters, sidebar.listFilters)
  assert.equal(ascended.overviewScroll, 42)
  const invalid = extractReadingSnapshot({ ...sidebar, listFilters: { kind: 'turn', query: 'old' }, overviewScroll: -1 })
  assert.deepEqual(invalid.listFilters, defaultState().listFilters)
  assert.equal(invalid.overviewScroll, 0)
  assert.deepEqual(ascended.tileExpanded, ['/ws/beta'])
  // Destination surface geometry & display toggles stay intact.
  assert.equal(ascended.sidebarWidth, 420)
  assert.equal(ascended.overviewWidth, 460)
  assert.equal(ascended.split, true)
  assert.equal(ascended.wrap, true)
  assert.equal(ascended.wholeFile, true)
  assert.equal(ascended.mergeStaging, false)

  // Descending to the narrow sidebar leaves its tiles: History unfolds and Repositories stays a list.
  const descended = applyReadingSnapshot(
    sidebar,
    extractReadingSnapshot({ ...workbench, repo: '/ws/gamma', node: 'fedcba9876543', reposFolded: false, historyFolded: true }),
    { preserveTiled: false },
  )
  assert.equal(descended.repo, '/ws/gamma')
  assert.equal(descended.node, 'fedcba9876543')
  assert.equal(isTiled(descended), false)
  assert.equal(descended.reposFolded, false)
  assert.equal(descended.historyFolded, false)
  assert.equal(descended.sidebarWidth, 300)
  assert.equal(descended.overviewWidth, 320)
  assert.equal(descended.reposOrder, 'attention', 'the order travels with the list too')
  assert.deepEqual(descended.tileExpanded, ['/ws/beta'], 'opened spines stay with the surface that leaves its tiles')

  // A destination outside the tiles keeps its own folds when the source is not tiled either.
  const kept = applyReadingSnapshot({ ...workbench, historyFolded: true }, extractReadingSnapshot({ ...sidebar, historyFolded: false }))
  assert.equal(kept.reposFolded, true)
  assert.equal(kept.historyFolded, true)
})

test('handoffReadingState captures live readers, persists cold targets, notifies live targets, and rejects invalid scopes', () => {
  const storage = fakeStorage()

  // Invalid or identical scopes and unloaded sources do nothing.
  assert.equal(handoffReadingState('', 'ws:1', {}, storage), false)
  assert.equal(handoffReadingState('s1', '', {}, storage), false)
  assert.equal(handoffReadingState('s1', 's1', {}, storage), false)
  saveState('ws:1', { ...defaultState(), repo: '/ws/existing', reposFolded: false }, storage)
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
    assert.equal(persisted.reposFolded, false, 'target Repositories fold is preserved')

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

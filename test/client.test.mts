import test from 'node:test'
import assert from 'node:assert/strict'

import { joinRefs } from '../dist/react/refs.js'
import {
  defaultState, isNode, loadState, nodePatch, type PanelState, preferredNode, saveState, sanitizeState,
  storageKey, WORKING_COPY, WORKTREE, worktreeNode,
} from '../dist/react/state.js'
import {
  branchOpMessage, commitOpMessage, errorMessage, formatCommitTime, formatCount, formatDateTime, formatExactTime, formatRowTime, lineCounts,
  repositoryTitle, sessionRelativePath, shortChangeId, shortSha, splitPath, statusKey, switchMessage, syncMessage, tagOpMessage,
} from '../dist/react/format.js'
import { branchActionMeta, branchActions, remoteBranchActions, validNewBranchName } from '../dist/react/branch.js'
import { executeRefCommand, refChoices } from '../dist/react/ref-management.js'
import { stashActionMeta, stashActions, stashCheckView, stashNode, stashSaveReason } from '../dist/react/stash.js'
import { commitActionMeta, commitActions } from '../dist/react/commit.js'
import {
  buildNodeRows, buildRows, dirKey, type DirRow, type FileEntry, type FileRow, type GroupRow, isRowKey, rowBodyId, sectionKey, summarizeEntries,
} from '../dist/react/detail/tree.js'
import {
  FOLD_LINES, SPLIT_MIN_WIDTH, STREAM_BUDGET, allFileFolds, budgetFolds, changedLines, revisionGroups, wholeStreamLimits,
  commitSummary, diffTarget, estimateHeight, expandedFileFolds, hasUnfoldedFile, isFolded,
  diffTargets, mergedWorktreeGroups, rememberLru, rowAt, type Section, streamSections, worktreeGroups,
} from '../dist/react/detail/detail.js'
import { TaskPool } from '../dist/core/concurrency.js'
import { counterpartKey, isStageable, mergedStageState, STAGE, stageFiles, UNSTAGE } from '../dist/react/detail/stage.js'
import { graphInput, indexTimelineRows, nodeAt, rowOf, timelineRows, worktreeSummary } from '../dist/react/history/timeline-model.js'
import { buildGraph } from '../dist/react/history/layout.js'
import { authorColor, authorInitials } from '../dist/react/history/AuthorAvatar.js'
import { attachWorkingCopies, checkedWorktrees, preferredViewNode, sharedRefs, toggleWorktree, type WorktreeChoice } from '../dist/react/worktrees.js'
import { type Api, ApiError, type CommitNode, createApi, queryString, type StatusData } from '../dist/react/api.js'
import type { NameAction } from '../dist/core/protocol.js'
import type { MergeOutcome, TagRequest, TagResult } from '../dist/core/refs.js'
import type { Translate } from '../dist/react/translate.js'
import type { RefView } from '../dist/react/ui.js'
import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { buildStatusGroups } from '../dist/core/status.js'
import { mountPanel } from './.helpers/jujutsu-panel.mts'
import {
  commitBranchRelation, authorChanges, indexCommits, messageBody, reachableCommits,
} from '../dist/react/history/commits.js'
import { fakeStorage } from './.helpers/keyboard-harness.mts'
import { CONTEXT_FILES_MAX, CONTEXT_RANGES_MAX } from '@miorin/workbench-ui/diff'

interface MockInit {
  method?: string
  credentials?: RequestCredentials
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

const mockFetch = (fn: (url: string, init: MockInit) => Promise<unknown>): typeof fetch =>
  fn as unknown as typeof fetch

test('defaultState is fresh each time', () => {
  const first = defaultState()
  const second = defaultState()
  assert.notEqual(first, second)
  assert.deepEqual(first, second)
  assert.equal(first.node, null)
  assert.equal(first.nodeChosen, false)
  assert.equal(first.ref, 'all')
  assert.equal(first.anchor, null)
  assert.equal(first.split, false)
  assert.equal(first.wrap, true)
  assert.equal(first.cursorInView, true)
  assert.equal(first.mergeStaging, true)
  assert.equal(first.layout, null)
  assert.equal(first.expanded, true)
})

test('sanitizeState keeps accepted values and drops unknown ones', () => {
  const state = sanitizeState({
    repo: '/repo',
    node: 'abcdef1234567890',
    nodeChosen: true,
    dirs: { 'unstaged|tmp': true, 'untracked|old': true, bad: 'yes' },
    collapsed: { 'staged|src': true, 'untracked|old': true },
    folds: { 'commit|a.js': true, 'commit|b.js': false, bad: 'x' },
    anchor: { key: 'commit|a.js', offset: 120 },
    ref: 'all',
    split: true,
    wrap: true,
    timelineScroll: 88,
    tab: 'history',
  })
  assert.equal(state.repo, '/repo')
  assert.equal(state.node, 'abcdef1234567890')
  assert.equal(state.nodeChosen, true)
  assert.deepEqual(state.dirs, { 'unstaged|tmp': true })
  assert.deepEqual(state.collapsed, { 'staged|src': true })
  assert.deepEqual(state.folds, { 'commit|a.js': true, 'commit|b.js': false })
  assert.deepEqual(state.anchor, { key: 'commit|a.js', offset: 120 })
  assert.equal(state.ref, 'all')
  assert.equal(state.split, true)
  assert.equal(state.wrap, true)
  assert.equal(state.timelineScroll, 88)
  assert.equal('tab' in state, false)
  assert.equal(sanitizeState({ node: WORKTREE }).node, WORKTREE)
  assert.equal(sanitizeState({ node: WORKING_COPY }).node, WORKING_COPY)
  assert.equal(sanitizeState({ ref: '@' }).ref, '@')
})

test('sanitizeState keeps the cursor in view unless an explicit false turns it off', () => {
  assert.equal(sanitizeState({ cursorInView: false }).cursorInView, false)
  // Rejected: anything but `false` keeps the default.
  for (const cursorInView of [true, undefined, null, 0, 'false']) assert.equal(sanitizeState({ cursorInView }).cursorInView, true)
})

test('sanitizeState keeps the open directories of the file tree, and rejects the rest', () => {
  assert.deepEqual(sanitizeState({ treeDirs: ['src/', 'src/', 'src/lib/'] }).treeDirs, ['src/', 'src/lib/'])
  // Rejected: files, paths that climb or are absolute, other shapes, and the oldest past the limit.
  assert.deepEqual(sanitizeState({ treeDirs: ['src', '../up/', '/abs/', 'a//b/', 7] }).treeDirs, [])
  assert.deepEqual(sanitizeState({ treeDirs: 'src/' }).treeDirs, [])
  const many = sanitizeState({ treeDirs: Array.from({ length: 600 }, (_, at) => `d${at}/`) }).treeDirs
  assert.deepEqual([many.length, many.at(-1)], [500, 'd599/'])
})

test('sanitizeState ignores old repository filters and groups without changing the current selection', () => {
  const retained = { repo: '/repo', worktrees: ['/repo/worktree'], ref: 'HEAD', timelineScroll: 88 }
  for (const removed of [
    { repositoryScope: 'all', checkedRepositories: ['/other'], expandedRepositories: [] },
    { repositoryScope: 12, checkedRepositories: 'invalid', expandedRepositories: false },
  ]) {
    assert.deepEqual(sanitizeState({ ...retained, ...removed }), sanitizeState(retained))
  }
})

test('sanitizeState drops the old untracked row keys and keeps current ones', () => {
  const dropped = sanitizeState({
    dirs: { 'untracked|tmp': true },
    collapsed: { 'untracked|tmp': true },
    folds: { 'untracked|tmp/a.js': true },
    anchor: { key: 'untracked|tmp/a.js', offset: 10 },
  })
  assert.deepEqual(dropped.dirs, {})
  assert.deepEqual(dropped.collapsed, {})
  assert.deepEqual(dropped.folds, {})
  assert.equal(dropped.anchor, null, 'an old anchor returns to the default position')

  // Group rows, directories, and files of the current model all restore.
  for (const key of ['staged|', 'unstaged|src/client', 'commit|src/a.js']) {
    assert.deepEqual(
      sanitizeState({ anchor: { key, offset: 4 } }).anchor,
      { key, offset: 4 },
      key,
    )
  }
  assert.equal(sanitizeState({ anchor: { key: 'unknown|a', offset: 1 } }).anchor, null)
})

test('sanitizeState keeps a known style of rewritten lines and falls back to automatic', () => {
  assert.equal(defaultState().diffStyle, 'auto')
  for (const diffStyle of ['auto', 'lines', 'inline']) assert.equal(sanitizeState({ diffStyle }).diffStyle, diffStyle)
  // Rejected: a missing or unknown style reads as the default.
  for (const diffStyle of [undefined, 'split', true]) assert.equal(sanitizeState({ diffStyle }).diffStyle, 'auto')
})

test('sanitizeState keeps default-on choices unless an explicit false turns them off', () => {
  for (const field of ['wrap', 'mergeStaging', 'expanded'] as const) {
    assert.equal(defaultState()[field], true, `${field} defaults on`)
    assert.equal(sanitizeState({})[field], true, `older state without ${field} keeps it on`)
    assert.equal(sanitizeState({ [field]: false })[field], false, `explicit false disables ${field}`)
    assert.equal(sanitizeState({ [field]: true })[field], true, `explicit true keeps ${field} on`)
    assert.equal(sanitizeState({ [field]: 0 })[field], true, `only an explicit false disables ${field}`)
    assert.equal(sanitizeState({ [field]: 'false' })[field], true)
  }
})

test('sanitizeState rejects malformed selections, anchors, and ranges', () => {
  const state = sanitizeState({
    node: 'not-hex',
    nodeChosen: true,
    anchor: { key: '', offset: 5 },
    ref: 'origin/main',
    timelineScroll: -3,
  })
  assert.equal(state.node, null)
  assert.equal(state.nodeChosen, false, 'a choice without a node is no choice')
  assert.equal(state.anchor, null)
  assert.equal(state.ref, 'all')
  assert.equal(sanitizeState({ ref: 'HEAD' }).ref, 'HEAD')
  assert.equal(state.timelineScroll, 0)
  assert.equal(sanitizeState({ anchor: { key: 'a', offset: Number.NaN } }).anchor, null)
  assert.equal(isNode('abc123'), false, 'shorter than an abbreviated id')
  assert.equal(isNode('ABCDEF1'), true)
  assert.equal(isNode(WORKING_COPY), true)
})

test('sanitizeState keeps expanded context only as merged line ranges of current rows', () => {
  const kept = sanitizeState({ context: { 'commit|a.js': [[30, 40], [1, 5], [6, 9]], 'merged|b.js': [[3, 3]] } })
  assert.deepEqual(kept.context, { 'commit|a.js': [[1, 9], [30, 40]], 'merged|b.js': [[3, 3]] })

  const rejected = sanitizeState({
    context: {
      'untracked|old.js': [[1, 2]],
      'commit|empty.js': [],
      'commit|text.js': 'all',
      'commit|bad.js': [[0, 4], [5, 2], [1.5, 3], ['1', '2'], [1, 2, 3], null],
    },
  })
  assert.deepEqual(rejected.context, {}, 'old row keys, empty lists, and malformed ranges are dropped')
  assert.deepEqual(sanitizeState({ context: [[1, 2]] }).context, {})

  const many = Object.fromEntries(Array.from({ length: CONTEXT_FILES_MAX + 5 }, (_, at) => [`commit|f${at}.js`, [[1, 2]]]))
  const bounded = sanitizeState({ context: many }).context
  assert.equal(Object.keys(bounded).length, CONTEXT_FILES_MAX)
  assert.equal('commit|f0.js' in bounded, false, 'the oldest files fall away first')
  const ranges = Array.from({ length: CONTEXT_RANGES_MAX + 3 }, (_, at) => [at * 10 + 1, at * 10 + 2])
  assert.equal(sanitizeState({ context: { 'commit|a.js': ranges } }).context['commit|a.js'].length, CONTEXT_RANGES_MAX)
})

test('sanitizeState keeps whole files only when stored as true', () => {
  assert.equal(sanitizeState({}).wholeFile, false, 'whole files start off')
  assert.equal(sanitizeState({ wholeFile: true }).wholeFile, true)
  assert.equal(sanitizeState({ wholeFile: 'true' }).wholeFile, false)
  assert.equal(sanitizeState({ wholeFile: 1 }).wholeFile, false)
})

test('preferredNode follows the working tree until the user chooses', () => {
  const dirty = { total: 3, branch: { oid: 'a'.repeat(40) } }
  const clean = { total: 0, branch: { oid: 'b'.repeat(40) } }
  const unborn = { total: 0, branch: { oid: null, unborn: true } }
  const unchosen = { node: null, nodeChosen: false }
  assert.equal(preferredNode(unchosen, dirty), WORKTREE)
  assert.equal(preferredNode(unchosen, clean), 'b'.repeat(40))
  assert.equal(preferredNode(unchosen, unborn), WORKTREE)
  assert.equal(preferredNode({ node: WORKTREE, nodeChosen: false }, clean), 'b'.repeat(40), 'a default moves with the tree')
  assert.equal(preferredNode({ node: WORKTREE, nodeChosen: true }, clean), WORKTREE, 'a choice stays')
  assert.equal(preferredNode({ node: 'c'.repeat(40), nodeChosen: true }, dirty), 'c'.repeat(40))
  assert.equal(preferredNode(unchosen, null), null, 'nothing to decide before the status answers')

  // A backend names its own default; the Jujutsu default is the working copy.
  const jj = { total: 2, branch: null, defaultNode: WORKING_COPY }
  assert.equal(preferredNode(unchosen, jj), WORKING_COPY)
  assert.equal(preferredNode({ node: 'c'.repeat(40), nodeChosen: true }, jj), 'c'.repeat(40))
})

test('nodePatch resets reading state and commit folders only when the node changes', () => {
  const state: PanelState = {
    ...defaultState(),
    node: WORKTREE,
    nodeChosen: false,
    folds: { 'staged|a.js': true },
    context: { 'staged|a.js': [[1, 20]] },
    wholeFile: true,
    anchor: { key: 'staged|a.js', offset: 10 },
    collapsed: { 'staged|src': true, 'commit|lib': true },
  }
  const moved = nodePatch(state, 'd'.repeat(40), true)
  assert.deepEqual(moved, {
    node: 'd'.repeat(40),
    nodeChosen: true,
    anchor: null,
    folds: {},
    context: {},
    collapsed: { 'staged|src': true },
  }, 'the whole-file preference stays')
  assert.deepEqual(nodePatch(state, WORKTREE, true), { nodeChosen: true }, 'choosing the shown node keeps its reading state')
  assert.deepEqual(nodePatch(state, WORKTREE, false), {})
})

test('formatCount follows the supplied locale', () => {
  assert.equal(formatCount(1234, 'en-US'), '1,234')
  assert.equal(formatCount(1234, 'de-DE'), '1.234')
  assert.equal(formatCount(1234), new Intl.NumberFormat().format(1234))
})

test('loadState and saveState round-trip through sessionStorage', () => {
  const storage = fakeStorage()
  const stored: PanelState = { ...defaultState(), repo: '/r', node: WORKTREE, nodeChosen: true, timelineScroll: 9,
    mergeStaging: true, anchor: { key: 'merged|a', offset: 4 }, folds: { 'merged|a': false },
    context: { 'merged|a': [[1, 3], [40, 60]] } }
  saveState('session-1', stored, storage)
  assert.equal(storage.map.has(storageKey('session-1')), true)
  assert.deepEqual(loadState('session-1', storage), stored)
  assert.deepEqual(loadState('missing', storage), defaultState())
})

test('loadState survives unreadable storage', () => {
  const storage = {
    getItem() { throw new Error('denied') },
    setItem() { throw new Error('denied') },
  } as unknown as Storage
  assert.deepEqual(loadState('s', storage), defaultState())
  assert.doesNotThrow(() => saveState('s', defaultState(), storage))
})

test('repository paths use the session directory without stripping unrelated prefixes', () => {
  assert.equal(sessionRelativePath('/project', '/project/packages/frontend/shared'), 'packages/frontend/shared')
  assert.equal(sessionRelativePath('/project/', '/project/packages/backend/shared'), 'packages/backend/shared')
  assert.equal(sessionRelativePath('/project/', '/project'), '.')
  assert.equal(sessionRelativePath('/project/packages/frontend', '/project'), '../..')
  assert.equal(sessionRelativePath('/project', '/project-other/shared'), '/project-other/shared')
  assert.equal(sessionRelativePath(null, '/project/shared'), '/project/shared')
  assert.equal(sessionRelativePath('/', '/project'), 'project')
  assert.equal(sessionRelativePath('C:\\project\\', 'C:\\project\\packages\\shared'), 'packages/shared')
  assert.equal(sessionRelativePath('C:\\project', 'D:\\project\\shared'), 'D:\\project\\shared')
  assert.equal(sessionRelativePath('/project', '/project/name\\with-backslash'), 'name\\with-backslash')
})

test('repositoryTitle writes the workspace path only for a repository inside the workspace', () => {
  const title = (cwd: string | null, path: string, name: string) => repositoryTitle(cwd, { path, name })
  assert.deepEqual(title('/project', '/project/packages/deadbeaf', 'deadbeaf'), { dir: 'packages/', base: 'deadbeaf' })
  assert.deepEqual(title('/project/', '/project/packages/frontend/shared', 'shared'), { dir: 'packages/frontend/', base: 'shared' })
  assert.deepEqual(title('/project', '/project/alpha', 'alpha'), { dir: '', base: 'alpha' })
  assert.deepEqual(title('/project', '/project/..cache', '..cache'), { dir: '', base: '..cache' })
  assert.deepEqual(title('/project', '/project/..cache/alpha', 'alpha'), { dir: '..cache/', base: 'alpha' })
  assert.deepEqual(title('C:\\project', 'C:\\project\\packages\\shared', 'shared'), { dir: 'packages/', base: 'shared' })
  // The root, a parent, an unrelated directory, and an unknown workspace have no path to write.
  assert.deepEqual(title('/project', '/project', 'project'), { dir: '', base: 'project' })
  assert.deepEqual(title('/project/packages', '/project', 'project'), { dir: '', base: 'project' })
  assert.deepEqual(title('/project/packages/frontend', '/project', 'project'), { dir: '', base: 'project' })
  assert.deepEqual(title('/project', '/project-other/shared', 'shared'), { dir: '', base: 'shared' })
  assert.deepEqual(title(null, '/project/shared', 'shared'), { dir: '', base: 'shared' })
})

test('format helpers describe paths, ids, and statuses', () => {
  assert.deepEqual(splitPath('src/client/a.js'), { dir: 'src/client/', base: 'a.js' })
  assert.deepEqual(splitPath('README.md'), { dir: '', base: 'README.md' })
  assert.equal(shortSha('abcdef1234'), 'abcdef1')
  assert.equal(statusKey('A'), 'status.added')
  assert.equal(statusKey('U'), 'status.conflict')
  assert.equal(statusKey('U', true), 'status.untracked', 'the untracked U says untracked, not conflict')
  assert.equal(statusKey('Z'), 'status.changed')
  assert.deepEqual(lineCounts({ added: 3, deleted: 1 }), { added: 3, deleted: 1 })
  assert.deepEqual(lineCounts({}), { added: null, deleted: null })
  assert.deepEqual(lineCounts(null), { added: null, deleted: null })
})

test('errorMessage localizes known codes and falls back to the Host message', () => {
  const t: Translate = key => `t:${key}`
  assert.equal(errorMessage(t, { code: 'timeout', message: 'raw' }), 't:error.timeout')
  assert.equal(errorMessage(t, { code: 'network', message: 'raw' }), 't:error.network')
  assert.equal(errorMessage(t, { code: 'switch-blocked', message: 'raw' }), 't:error.switchBlocked')
  assert.equal(errorMessage(t, { code: 'switch-failed', message: 'raw' }), 't:error.switchFailed')
  assert.equal(errorMessage(t, { code: 'no-remote', message: 'raw' }), 't:error.noRemote')
  assert.equal(errorMessage(t, { code: 'multiple-remotes', message: 'raw' }), 't:error.multipleRemotes')
  assert.equal(errorMessage(t, { code: 'unheard-of', message: 'host text' }), 'host text')
  assert.equal(
    errorMessage(t, { code: 'vcs-missing', message: 'jj is not available on this host.' }),
    'jj is not available on this host.',
    'the missing-tool message names the backend',
  )
  assert.equal(errorMessage(t, null), 't:error.internal')
})

test('worktree trash messages distinguish retained paths from unverified recovery data', () => {
  const t: Translate = (key, params) => params ? `${key} ${params.paths}` : key
  const notice = (paths: unknown) => errorMessage(t, new ApiError('worktree-trash', 'raw', 409, { paths }))
  assert.equal(notice(['a', 'dir/b']), 'error.worktreeTrash a · dir/b')
  assert.equal(notice([]), 'error.worktreeTrashUnknown')
  assert.equal(notice([null, {}]), 'error.worktreeTrashUnknown')
})

test('merge errors distinguish a local obstruction from a merge conflict', () => {
  const t: Translate = (key, params) => [key, params?.path, params?.sha, params?.reason].filter(Boolean).join(' ')
  const notice = (fields: Record<string, unknown>) => errorMessage(t, new ApiError('merge-blocked', 'raw', 409, fields))
  assert.equal(notice({ path: 'cache/config' }), 'error.mergeObstructed cache/config')
  assert.equal(notice({}), 'error.mergeBlocked')
  assert.equal(notice({ mergeReason: 'conflict', fetched: 'a'.repeat(40) }), 'error.pullPartial aaaaaaa error.commitConflict')
  assert.equal(notice({ mergeReason: 'ff-only' }), 'error.mergeDiverged')
  assert.equal(notice({ mergeReason: 'verify-signatures' }), 'error.squashVerify')
  assert.equal(notice({ mergeReason: 'other' }), 'error.mergeBlocked')
  assert.equal(errorMessage(t, new ApiError('timeout', 'raw', 503, { fetched: 'f'.repeat(40) })),
    'error.pullUnverified fffffff error.timeout')
})

test('shortChangeId keeps change ids readable in a row', () => {
  assert.equal(shortChangeId('abcdefghijkl'), 'abcdefgh')
  assert.equal(shortChangeId('abc'), 'abc')
  assert.equal(shortChangeId(undefined as unknown as string), '')
  assert.equal(shortSha(undefined as unknown as string), '')
  assert.equal(formatDateTime(1e20, 'en-US'), '')
})

test('formatCommitTime is relative within a week and absolute beyond', () => {
  const now = Date.UTC(2026, 10, 14, 12, 0, 0)
  const fiveMinutes = formatCommitTime(now - 5 * 60_000, now, 'en-US')
  assert.match(fiveMinutes, /^5 min/)
  assert.doesNotMatch(fiveMinutes, /minutes/)
  const old = formatCommitTime(now - 30 * 86400_000, now, 'en-US')
  assert.match(old, /2026/)
})

test('buildRows nests staged files and respects collapsed directories', () => {
  const entries = [
    { path: 'src/b.js', status: 'M', added: 2, deleted: 1 },
    { path: 'src/a.js', status: 'A', added: 4, deleted: 0 },
    { path: 'README.md', status: 'M', added: 1, deleted: 1 },
  ]
  const rows = buildRows('staged', entries)
  assert.deepEqual(rows.map(row => row.kind), ['dir', 'file', 'file', 'file'])
  assert.equal((rows[0] as DirRow).name, 'src')
  assert.equal((rows[0] as DirRow).expanded, true)
  assert.deepEqual(rows.filter((row): row is FileRow => row.kind === 'file').map(row => row.name), ['a.js', 'b.js', 'README.md'])
  assert.equal(rows[0].key, dirKey('staged', 'src'))
  assert.equal(rows[1].key, sectionKey('staged', 'src/a.js'))
  assert.equal(rows[0].depth, 0)
  assert.equal(rows[1].depth, 1)

  const collapsed = buildRows('staged', entries, { collapsed: { [dirKey('staged', 'src')]: true } })
  assert.deepEqual(collapsed.filter((row): row is FileRow => row.kind === 'file').map(row => row.name), ['README.md'])
  assert.equal((collapsed[0] as DirRow).expanded, false)
})

test('buildRows starts a working-tree group with a group row that counts its files', () => {
  const entries = [
    { path: 'src/a.js', status: 'M', added: 3, deleted: 1 },
    { path: 'b.txt', status: 'U', untracked: true, added: 0, deleted: 0 },
    { path: 'docs/', status: 'U', untracked: true, directory: true, added: 0, deleted: 0 },
  ]
  const rows = buildRows('unstaged', entries, {}, { header: true })
  const header = rows[0] as GroupRow
  assert.equal(header.kind, 'group')
  assert.equal(header.key, dirKey('unstaged', ''))
  assert.equal(header.expanded, true)
  assert.equal(header.count, 3, 'untracked files and directories count')
  assert.equal(header.added, 3)
  assert.equal(header.deleted, 1)

  const closed = buildRows('unstaged', entries, { collapsed: { [dirKey('unstaged', '')]: true } }, { header: true })
  assert.deepEqual(closed.map(row => row.kind), ['group'])
  assert.equal((closed[0] as GroupRow).expanded, false)
})

test('buildRows compresses a chain of single-child directories into one row', () => {
  const entries = [
    { path: 'src/client/detail/a.js', status: 'M', added: 1, deleted: 0 },
    { path: 'src/client/detail/b.js', status: 'M', added: 1, deleted: 0 },
    { path: 'top.txt', status: 'M', added: 1, deleted: 0 },
  ]
  const rows = buildRows('commit', entries)
  assert.deepEqual(rows.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), [
    'dir:src/client/detail', 'file:a.js', 'file:b.js', 'file:top.txt',
  ])
  assert.equal((rows[0] as DirRow).path, 'src/client/detail/')
  assert.equal(rows[0].key, dirKey('commit', 'src/client/detail'))
  assert.equal(rows[1].depth, 1)
  assert.equal(rows[3].depth, 0)
})

test('group and directory rows carry the entries one staging write names', () => {
  const entries = [
    { path: 'src/a.js', status: 'M', added: 1, deleted: 0 },
    { path: 'src/lib/b.js', status: 'R', origPath: 'src/b.js', added: 0, deleted: 0 },
    { path: 'src/notes/', status: 'U', untracked: true, directory: true },
    { path: 'src/conflict.js', status: 'U', conflict: true },
  ]
  const notes = dirKey('unstaged', 'src/notes/')
  const rows = buildRows('unstaged', entries, {
    dirs: { [notes]: true },
    dirChildren: { [notes]: [
      { name: 'inner', path: 'src/notes/inner', type: 'directory' },
      { name: 'x.txt', path: 'src/notes/x.txt', type: 'file' },
    ] },
  }, { header: true })
  const row = (name: string) => rows.find((item): item is DirRow => item.kind === 'dir' && item.name === name)!
  assert.deepEqual((rows[0] as GroupRow).entries, entries, 'a group row stands for its whole group')
  assert.deepEqual(row('src').entries.map(entry => entry.path), ['src/a.js', 'src/lib/b.js', 'src/notes/', 'src/conflict.js'])
  assert.deepEqual(row('notes').entries, [entries[2]], 'an untracked directory stands for itself, not its loaded children')
  assert.deepEqual(stageFiles('unstaged', row('src').entries, STAGE), [
    { path: 'src/a.js' }, { path: 'src/lib/b.js', oldPath: 'src/b.js' }, { path: 'src/notes/' },
  ], 'the conflict stays out of the write')
  assert.deepEqual(stageFiles('unstaged', row('src').entries, UNSTAGE), [], 'rows under Unstaged only stage')
  assert.deepEqual(stageFiles('unstaged', row('inner').entries, STAGE), [{ path: 'src/notes/inner/' }])
  assert.equal(isStageable({ path: 'n.txt', status: 'U', untracked: true }), true)
  assert.equal(isStageable(entries[3]), false)

  const merged = mergedWorktreeGroups([
    { id: 'staged', header: true, entries: [{ path: 'a.js', status: 'M' }, { path: 'only-staged.js', status: 'A' }] },
    { id: 'unstaged', header: true, entries: [{ path: 'a.js', status: 'M' }, { path: 'n/', status: 'U', untracked: true, directory: true }] },
  ])[0].entries
  assert.deepEqual(stageFiles('merged', merged, STAGE), [{ path: 'a.js' }, { path: 'n/' }])
  assert.deepEqual(stageFiles('merged', merged, UNSTAGE), [{ path: 'a.js' }, { path: 'only-staged.js' }])
  assert.equal(mergedStageState(merged), 'mixed')
  assert.equal(mergedStageState(merged.filter(entry => entry.path === 'only-staged.js')), true)
  assert.equal(mergedStageState(merged.filter(entry => entry.path === 'n/')), false)
  assert.equal(counterpartKey('staged|src'), 'unstaged|src')
  assert.equal(counterpartKey('unstaged|'), 'staged|')
  assert.equal(counterpartKey('merged-dir|src'), undefined)
})

test('buildRows expands untracked directories only after their children load', () => {
  const entries = [
    { path: 'notes/', status: 'U', untracked: true, directory: true, added: 0, deleted: 0 },
    { path: 'scratch.txt', status: 'U', untracked: true, added: 0, deleted: 0 },
  ]
  const key = dirKey('unstaged', 'notes/')
  const closed = buildRows('unstaged', entries)
  assert.deepEqual(closed.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:notes', 'file:scratch.txt'])
  assert.equal((closed[0] as DirRow).expanded, false)
  assert.equal((closed[0] as DirRow).loadable, true, 'a directory Git reported whole loads on demand')

  const loading = buildRows('unstaged', entries, { dirs: { [key]: true }, loadingDirs: { [key]: true } })
  assert.deepEqual(loading.map(row => row.kind), ['dir', 'loading', 'file'])

  const opened = buildRows('unstaged', entries, {
    dirs: { [key]: true },
    dirChildren: {
      [key]: [
        { name: 'inner/', path: 'notes/inner/', type: 'directory' },
        { name: 'a.txt', path: 'notes/a.txt', type: 'file' },
      ],
    },
  })
  assert.deepEqual(opened.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:notes', 'dir:inner', 'file:a.txt', 'file:scratch.txt'])
  const innerKey = dirKey('unstaged', 'notes/inner/')
  assert.equal((opened[1] as DirRow).expanded, false)
  const deeper = buildRows('unstaged', entries, {
    dirs: { [key]: true, [innerKey]: true },
    dirChildren: {
      [key]: [{ name: 'inner/', path: 'notes/inner/', type: 'directory' }],
      [innerKey]: [{ name: 'b.txt', path: 'notes/inner/b.txt', type: 'file' }],
    },
  })
  assert.deepEqual(deeper.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:notes', 'dir:inner', 'file:b.txt', 'file:scratch.txt'])
})

test('buildRows expands untracked directories only after their children load', () => {
  const entries = [
    { path: 'notes/', status: 'U', untracked: true, directory: true, added: 0, deleted: 0 },
    { path: 'scratch.txt', status: 'U', untracked: true, added: 0, deleted: 0 },
  ]
  const key = dirKey('untracked', 'notes/')
  const closed = buildRows('untracked', entries)
  assert.deepEqual(closed.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:notes', 'file:scratch.txt'])
  assert.equal((closed[0] as DirRow).expanded, false)

  const loading = buildRows('untracked', entries, { dirs: { [key]: true }, loadingDirs: { [key]: true } })
  assert.deepEqual(loading.map(row => row.kind), ['dir', 'loading', 'file'])

  const opened = buildRows('untracked', entries, {
    dirs: { [key]: true },
    dirChildren: {
      [key]: [
        { name: 'inner/', path: 'notes/inner/', type: 'directory' },
        { name: 'a.txt', path: 'notes/a.txt', type: 'file' },
      ],
    },
  })
  assert.deepEqual(opened.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:notes', 'dir:inner', 'file:a.txt', 'file:scratch.txt'])
  const innerKey = dirKey('untracked', 'notes/inner/')
  assert.equal((opened[1] as DirRow).expanded, false)
  const deeper = buildRows('untracked', entries, {
    dirs: { [key]: true, [innerKey]: true },
    dirChildren: {
      [key]: [{ name: 'inner/', path: 'notes/inner/', type: 'directory' }],
      [innerKey]: [{ name: 'b.txt', path: 'notes/inner/b.txt', type: 'file' }],
    },
  })
  assert.deepEqual(deeper.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:notes', 'dir:inner', 'file:b.txt', 'file:scratch.txt'])
})

test('queryString skips absent values and escapes the rest', () => {
  assert.equal(queryString({ a: 'x y', b: undefined, c: null, d: 2 }), '?a=x+y&d=2')
  assert.equal(queryString({}), '')
})

test('createApi builds exact Host routes', async () => {
  const calls: string[] = []
  const api = createApi('session 1', {
    fetchImpl: mockFetch(async (url) => {
      calls.push(url)
      return {
        ok: true,
        async json() { return { ok: true } },
      }
    }),
  })
  assert.deepEqual(await api.repositories(), { ok: true })
  await api.status('/repo')
  await api.branches('/repo')
  await api.untracked('/repo', 'dir/')
  await api.diff('/repo', { scope: 'commit', path: 'a.js', oldPath: 'old/a.js', rev: 'abc1234' })
  await api.log('/repo', { ref: 'all', skip: 300, limit: 300 })
  await api.commit('/repo', 'abc1234')
  await api.turn(3, 42)
  await api.turn(4, null)
  assert.equal(calls.length, 9)
  assert.match(calls[0], /^\/api\/vcs\.repositories\?scopeId=session\+1$/)
  assert.match(calls[1], /^\/api\/vcs\.status\?scopeId=session\+1&repo=%2Frepo$/)
  assert.match(calls[2], /^\/api\/vcs\.branches\?scopeId=session\+1&repo=%2Frepo$/)
  assert.match(calls[3], /path=dir%2F/)
  assert.match(calls[4], /scope=commit/)
  assert.match(calls[4], /oldPath=old%2Fa.js/)
  assert.match(calls[4], /rev=abc1234/)
  assert.match(calls[5], /skip=300/)
  assert.match(calls[5], /limit=300/)
  assert.match(calls[6], /sha=abc1234/)
  assert.equal(calls[7], '/api/vcs.turn?scopeId=session+1&turn=3&seq=42')
  assert.equal(calls[8], '/api/vcs.turn?scopeId=session+1&turn=4')
})

test('watch handles reconnect, ignores own writes, and closes its subscription', async () => {
  interface FakeSource extends EventTarget {
    url?: string
    closed: boolean
    readyState: number
    close(): void
  }
  let source!: FakeSource
  const requests: Array<{ url: string; init: MockInit }> = []
  const api = createApi('session 1', {
    clientId: 'local-panel',
    EventSourceImpl: class extends EventTarget {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSED = 2
      readyState = 0
      url: string
      closed: boolean
      constructor(url: string) {
        super()
        this.url = url
        this.closed = false
        source = this
      }
      close() { this.closed = true }
    } as unknown as typeof EventSource,
    fetchImpl: mockFetch(async (url, init) => {
      requests.push({ url, init })
      return Response.json({})
    }),
  })
  let ready = 0
  let reconnects = 0
  const invalidations: unknown[][] = []
  const close = api.watch('/repo', ['/tree 1', '/tree 2'], () => { ready += 1 },
    domains => invalidations.push(domains), () => { reconnects += 1 })
  const target = new URL(source.url!, 'http://127.0.0.1')
  assert.equal(target.pathname, '/api/vcs.watch')
  assert.equal(target.searchParams.get('scopeId'), 'session 1')
  assert.equal(target.searchParams.get('repo'), '/repo')
  assert.equal(target.searchParams.get('client'), 'local-panel')
  assert.deepEqual(target.searchParams.getAll('worktree'), ['/tree 1', '/tree 2'])
  source.dispatchEvent(new Event('ready'))
  source.dispatchEvent(new Event('ready'))
  assert.equal(reconnects, 0, 'initial readiness is not a separate auto-fetch trigger')
  source.dispatchEvent(new Event('error'))
  source.dispatchEvent(new Event('ready'))
  assert.equal(reconnects, 1)
  for (const data of ['{"domains":["working"],"origin":"local-panel"}', '{"domains":["history"]}']) {
    source.dispatchEvent(new MessageEvent('invalidate', { data }))
  }
  assert.equal(ready, 3)
  assert.equal(reconnects, 1)
  assert.equal(source.closed, false)
  assert.deepEqual(invalidations, [['history']])
  close()
  assert.equal(source.closed, true)

  for (const bad of ['bad json', '{}', '{"domains":[]}', '{"domains":[1]}', '{"domains":[""]}']) {
    let badSource!: FakeSource
    let badReady = 0
    let badReconnects = 0
    const badInvalidations: unknown[][] = []
    const badApi = createApi('session 1', {
      EventSourceImpl: class extends EventTarget {
        static CONNECTING = 0
        static OPEN = 1
        static CLOSED = 2
        readyState = 0
        closed: boolean
        constructor() {
          super()
          this.closed = false
          badSource = this
        }
        close() { this.closed = true }
      } as unknown as typeof EventSource,
      fetchImpl: async () => Response.json({}),
    })
    badApi.watch('/repo', [], () => { badReady += 1 },
      domains => badInvalidations.push(domains), () => { badReconnects += 1 })
    badSource.dispatchEvent(new MessageEvent('invalidate', { data: bad }))
    badSource.dispatchEvent(new MessageEvent('invalidate', { data: '{"domains":["working"]}' }))
    assert.equal(badSource.closed, true, bad)
    assert.equal(badReady, 1, bad)
    assert.equal(badReconnects, 0, bad)
    assert.deepEqual(badInvalidations, [], bad)
  }

  await api.status('/repo', undefined, { readOnly: true })
  await api.sync('/repo')
  assert.match(requests[0].url, /&readOnly=1$/)
  assert.equal(requests[1].init.headers!['X-VCS-Client'], 'local-panel')
})

test('worktree content reads carry the allowed repository and the selected checkout separately', async () => {
  const calls: string[] = []
  const api = createApi('s', {
    worktreeOf: '/repo',
    fetchImpl: mockFetch(async (url, init) => {
      const parsed = new URL(url, 'http://127.0.0.1')
      assert.equal(init.method, 'GET')
      assert.equal(parsed.searchParams.get('scopeId'), 's')
      assert.equal(parsed.searchParams.get('repo'), '/repo')
      assert.equal(parsed.searchParams.get('worktree'), '/cwd/other tree')
      calls.push(parsed.pathname)
      return Response.json({})
    }),
  })
  const checkout = '/cwd/other tree'
  await api.status(checkout)
  await api.untracked(checkout, 'drafts/')
  await api.diff(checkout, { scope: 'staged', path: 'a.js' })
  await api.commit(checkout, 'abc1234')
  assert.deepEqual(calls, ['status', 'untracked', 'diff', 'commit'].map(name => `/api/vcs.${name}`))
})

test('the history request carries all checked worktree paths in one GET', async () => {
  const worktrees = ['/repo', '/another tree']
  const api = createApi('s', {
    fetchImpl: mockFetch(async (url, init) => {
      const parsed = new URL(url, 'http://127.0.0.1')
      assert.equal(init.method, 'GET')
      assert.equal(parsed.pathname, '/api/vcs.log')
      assert.equal(parsed.searchParams.get('repo'), '/repo')
      assert.deepEqual(parsed.searchParams.getAll('worktree'), worktrees)
      assert.equal(parsed.searchParams.get('skip'), '300')
      return Response.json({ commits: [] })
    }),
  })
  assert.deepEqual(await api.log('/repo', { ref: 'HEAD', worktrees, skip: 300 }), { commits: [] })
})

test('createApi sends sync as an uncancellable same-origin JSON POST and maps its refusals', async () => {
  const calls: Array<{ url: string; init: MockInit }> = []
  const api = createApi('session 1', {
    fetchImpl: mockFetch(async (url, init) => {
      calls.push({ url, init })
      return { ok: true, async json() { return { upstream: 'origin/main', pulled: 0, pushed: 2 } } }
    }),
  })
  assert.deepEqual(await api.sync('/repo'), { upstream: 'origin/main', pulled: 0, pushed: 2 })
  assert.equal(calls.length, 1)
  const [{ url, init }] = calls
  assert.equal(url, '/api/vcs.sync', 'the session and repository travel in the body, not the URL')
  assert.equal(init.method, 'POST')
  assert.equal(init.credentials, 'same-origin')
  assert.equal(init.headers!['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(init.body!), { scopeId: 'session 1', repo: '/repo' })
  assert.equal(init.signal, undefined, 'leaving the panel does not cut a push short')

  await api.sync('/repo', 'sync')
  assert.deepEqual(JSON.parse(calls[1].init.body!), { scopeId: 'session 1', repo: '/repo' })
  for (const mode of ['pull', 'pull-rebase', 'push'] as const) {
    await api.sync('/repo', mode)
    assert.deepEqual(JSON.parse(calls.at(-1)!.init.body!), { scopeId: 'session 1', repo: '/repo', mode })
  }

  const diverged = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: false,
      status: 409,
      async json() { return { error: { code: 'diverged', message: 'The branch and its upstream have diverged.' } } },
    })),
  })
  await assert.rejects(diverged.sync('/r'), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'diverged')
    assert.equal(error.status, 409)
    return true
  })

  const offline = createApi('s', { fetchImpl: async () => { throw new TypeError('offline') } })
  await assert.rejects(offline.sync('/r'), (error: unknown) => error instanceof ApiError && error.code === 'network')
})

test('createApi sends switch as a same-origin JSON POST and maps a refusal', async () => {
  const calls: Array<{ url: string; init: MockInit }> = []
  const api = createApi('session 1', {
    fetchImpl: mockFetch(async (url, init) => {
      calls.push({ url, init })
      return { ok: true, async json() { return { branch: 'topic' } } }
    }),
  })
  assert.deepEqual(await api.switchBranch('/repo', 'topic'), { branch: 'topic' })
  assert.equal(calls.length, 1)
  const [{ url, init }] = calls
  assert.equal(url, '/api/vcs.switch', 'the session, repository, and branch travel in the body')
  assert.equal(init.method, 'POST')
  assert.equal(init.credentials, 'same-origin')
  assert.equal(init.headers!['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(init.body!), { scopeId: 'session 1', repo: '/repo', branch: 'topic' })
  assert.equal(init.signal, undefined, 'leaving the panel does not cut a switch short')

  const blocked = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: false,
      status: 409,
      async json() {
        return { error: { code: 'switch-blocked', message: 'Git refused to switch because local changes would be overwritten.' } }
      },
    })),
  })
  await assert.rejects(blocked.switchBranch('/r', 'topic'), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'switch-blocked')
    assert.equal(error.status, 409)
    return true
  })
})

test('switchMessage names the branch now checked out', () => {
  const t: Translate = (key, vars) => `${key}:${JSON.stringify(vars ?? {})}`
  assert.equal(switchMessage(t, { branch: 'topic' }, 'requested'), 'switch.done:{"branch":"topic"}')
  assert.equal(switchMessage(t, { branch: '' }, 'requested'), 'switch.done:{"branch":"requested"}', 'a malformed answer falls back to the pick')
  assert.equal(switchMessage(t, null, 'topic'), 'switch.done:{"branch":"topic"}')
})

test('syncMessage names what moved, preferring the push, and reports a level branch', () => {
  const t: Translate = (key, vars) => `${key}:${JSON.stringify(vars ?? {})}`
  assert.equal(syncMessage(t, { upstream: 'origin/main', pulled: 0, pushed: 1 }), 'sync.pushed.one:{"upstream":"origin/main","count":"1"}')
  assert.equal(
    syncMessage(t, { upstream: 'origin/main', pulled: 0, pushed: 1200 }, 'en-US'),
    'sync.pushed.other:{"upstream":"origin/main","count":"1,200"}',
  )
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 1, pushed: 0 }), 'sync.pulled.one:{"upstream":"up/x","count":"1"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 3, pushed: 0 }, 'en-US'), 'sync.pulled.other:{"upstream":"up/x","count":"3"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 2, pushed: 0 }, 'ru'), 'sync.pulled.few:{"upstream":"up/x","count":"2"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 5, pushed: 0 }, 'ru'), 'sync.pulled.many:{"upstream":"up/x","count":"5"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 21, pushed: 0 }, 'ru'), 'sync.pulled.one:{"upstream":"up/x","count":"21"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 1, pushed: 0 }, 'zh'), 'sync.pulled.other:{"upstream":"up/x","count":"1"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 0, pushed: 0 }), 'sync.level:{"upstream":"up/x"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 0, pushed: 0 }, 'en-US', 'pull'), 'sync.pullLevel:{"upstream":"up/x"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 0, pushed: 0 }, 'en-US', 'pull-rebase'), 'sync.pullLevel:{"upstream":"up/x"}')
  assert.equal(syncMessage(t, { upstream: 'up/x', pulled: 0, pushed: 0 }, 'en-US', 'push'), 'sync.level:{"upstream":"up/x"}')
  assert.equal(syncMessage(t, { upstream: 'origin/topic', pulled: 0, pushed: 2, published: true }, 'en-US', 'push'),
    'sync.published:{"upstream":"origin/topic"}')
  assert.equal(syncMessage(t, { upstream: 'origin/main', pulled: 1, pushed: 0, rebased: true }, 'en-US', 'pull-rebase'),
    'sync.rebased:{"upstream":"origin/main"}')
  assert.equal(syncMessage(t, { upstream: 'origin/main', pulled: 3, pushed: 0, rebased: true }, 'en-US', 'pull-rebase'),
    'sync.rebased:{"upstream":"origin/main"}')
  assert.equal(syncMessage(t, { upstream: 'origin/main', pulled: 0, pushed: 2 }, 'en-US', 'push'),
    'sync.pushed.other:{"upstream":"origin/main","count":"2"}')
  assert.equal(syncMessage(t, { pushed: -1, pulled: 'many' as unknown as number }), 'sync.level:{"upstream":""}', 'a malformed answer reads as level')
})

test('createApi sends branch actions as a same-origin JSON POST', async () => {
  const calls: Array<{ url: string; init: MockInit }> = []
  const api = createApi('session 1', {
    fetchImpl: mockFetch(async (url, init) => {
      calls.push({ url, init })
      return { ok: true, async json() { return { from: 'old', branch: 'new' } } }
    }),
  })
  assert.deepEqual(
    await api.branchOp('/repo', 'rename', { branch: 'old', name: 'new' }),
    { from: 'old', branch: 'new' },
  )
  const [{ url, init }] = calls
  assert.equal(url, '/api/vcs.branch', 'the session, repository, action, and target travel in the body')
  assert.equal(init.method, 'POST')
  assert.equal(init.credentials, 'same-origin')
  assert.equal(init.headers!['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'rename', branch: 'old', name: 'new',
  })
  assert.equal(init.signal, undefined, 'leaving the panel does not cut a branch action short')

  assert.deepEqual(await api.branchOp('/repo', 'delete', { branch: 'old', force: true }), { from: 'old', branch: 'new' })
  assert.deepEqual(JSON.parse(calls[1].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'delete', branch: 'old', force: true,
  })

  await api.branchOp('/repo', 'push', { branch: 'old' })
  assert.deepEqual(JSON.parse(calls[2].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'push', branch: 'old',
  })

  await api.branchOp('/repo', 'checkout-remote', { branch: 'origin/topic', local: 'topic' })
  assert.deepEqual(JSON.parse(calls[3].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'checkout-remote', branch: 'origin/topic', local: 'topic',
  })

  const localTip = '3'.repeat(40)
  await api.branchOp('/repo', 'checkout-remote', { branch: 'origin/topic', local: 'topic', fastForward: true, localTip, localCurrent: false })
  assert.deepEqual(JSON.parse(calls[4].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'checkout-remote', branch: 'origin/topic', local: 'topic', fastForward: true,
    localTip, localCurrent: false,
  })

  const unmerged = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: false,
      status: 409,
      async json() { return { error: { code: 'branch-unmerged', message: 'This branch is not fully merged.' } } },
    })),
  })
  await assert.rejects(unmerged.branchOp('/r', 'delete', { branch: 'topic' }), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'branch-unmerged')
    assert.equal(error.status, 409)
    return true
  })
})

test('createApi loads remotes and sends tag actions as same-origin JSON POSTs', async () => {
  const calls: Array<{ url: string; init: MockInit }> = []
  const api = createApi('session 1', {
    fetchImpl: mockFetch(async (url, init = {}) => {
      calls.push({ url, init })
      if (url.startsWith('/api/vcs.remotes')) {
        return { ok: true, async json() { return { remotes: ['origin'], truncated: false } } }
      }
      return { ok: true, async json() { return { tag: 'v1', remote: 'origin', pushed: true } } }
    }),
  })

  const controller = new AbortController()
  assert.deepEqual(await api.remotes('/repo', controller.signal), { remotes: ['origin'], truncated: false })
  assert.equal(calls[0].url, '/api/vcs.remotes?scopeId=session+1&repo=%2Frepo')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.signal, controller.signal)

  const expectedTip = 'a'.repeat(40)
  assert.deepEqual(
    await api.tagOp('/repo', { action: 'push', tag: 'v1', remote: 'origin', expectedTip }),
    { tag: 'v1', remote: 'origin', pushed: true },
  )
  assert.equal(calls[1].url, '/api/vcs.tag')
  assert.equal(calls[1].init.method, 'POST')
  assert.equal(calls[1].init.credentials, 'same-origin')
  assert.equal(calls[1].init.headers!['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[1].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'push', tag: 'v1', remote: 'origin', expectedTip,
  })
  assert.equal(calls[1].init.signal, undefined, 'leaving the panel does not cut a tag action short')

  await api.tagOp('/repo', { action: 'delete', tag: 'v1', expectedTip })
  assert.deepEqual(JSON.parse(calls[2].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'delete', tag: 'v1', expectedTip,
  })
})

test('createApi sends commit actions as same-origin JSON POSTs', async () => {
  const calls: Array<{ url: string; init: MockInit }> = []
  const api = createApi('session 1', {
    fetchImpl: mockFetch(async (url, init) => {
      calls.push({ url, init })
      return { ok: true, async json() { return { tag: 'v1', sha: 'a'.repeat(40) } } }
    }),
  })

  assert.deepEqual(
    await api.commitOp('/repo', 'tag', { sha: 'a'.repeat(40), name: 'v1', message: 'release' }),
    { tag: 'v1', sha: 'a'.repeat(40) },
  )
  assert.equal(calls[0].url, '/api/vcs.commit-op')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.headers!['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'tag', sha: 'a'.repeat(40), name: 'v1', message: 'release',
  })
  assert.equal(calls[0].init.signal, undefined, 'leaving the panel does not cut a commit action short')

  const expected = { worktree: '/repo', ref: 'refs/heads/topic' as const, head: 'c'.repeat(40) }
  await api.commitOp('/repo', 'reset', { sha: 'b'.repeat(40), mode: 'soft', expected })
  assert.deepEqual(JSON.parse(calls[1].init.body!), {
    scopeId: 'session 1', repo: '/repo', action: 'reset', sha: 'b'.repeat(40), mode: 'soft', expected,
  })
})

test('branchActions keeps merge and rebase on a named current branch only', () => {
  assert.deepEqual(branchActions({ current: true, currentBranch: 'main' }), ['rename', 'push'])
  assert.deepEqual(
    branchActions({ current: false, currentBranch: 'main' }),
    ['checkout', 'rename', 'delete', 'merge', 'rebase', 'push'],
  )
  assert.deepEqual(
    branchActions({ current: false, currentBranch: null }),
    ['checkout', 'rename', 'delete', 'push'],
    'a detached HEAD has no current branch to merge or rebase',
  )
  assert.equal(branchActionMeta('delete')!.destructive, true)
  assert.equal(branchActionMeta('delete-remote')!.destructive, true)
  assert.equal(branchActionMeta('merge')!.destructive, false)
})

test('remoteBranchActions offers checkout and delete always, merge and pull on a branch', () => {
  assert.deepEqual(
    remoteBranchActions({ currentBranch: 'main' }),
    ['checkout-remote', 'delete-remote', 'merge-remote', 'pull-remote'],
  )
  assert.deepEqual(
    remoteBranchActions({ currentBranch: null }),
    ['checkout-remote', 'delete-remote'],
    'a detached HEAD has no current branch to merge or pull into',
  )
})

test('branchOpMessage names the ref each branch action moved', () => {
  const t: Translate = (key, vars) => `${key}:${JSON.stringify(vars ?? {})}`
  assert.equal(
    branchOpMessage(t, 'rename', 'old', { from: 'old', branch: 'new' }),
    'branch.renamed:{"from":"old","branch":"new"}',
  )
  assert.equal(branchOpMessage(t, 'delete', 'old', { branch: 'old' }), 'branch.deleted:{"branch":"old"}')
  assert.equal(
    branchOpMessage(t, 'merge', 'topic', { branch: 'topic', current: 'main', result: 'merged' }),
    'branch.merged:{"current":"main","branch":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'merge', 'topic', { branch: 'topic', current: 'main', result: 'fast-forward' }),
    'branch.fastForwarded:{"current":"main","branch":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'merge', 'topic', { branch: 'topic', current: 'main', result: 'up-to-date' }),
    'branch.upToDate:{"current":"main","branch":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'rebase', 'topic', { branch: 'topic', current: 'main' }),
    'branch.rebased:{"current":"main","branch":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'push', 'topic', { branch: 'topic', upstream: 'origin/topic', pushed: true }),
    'branch.pushed:{"branch":"topic","upstream":"origin/topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'push', 'topic', { branch: 'topic', upstream: 'origin/topic', pushed: false }),
    'branch.pushLevel:{"branch":"topic","upstream":"origin/topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'checkout-remote', 'origin/topic', { branch: 'origin/topic', local: 'topic' }),
    'branch.checkedOutRemote:{"branch":"origin/topic","local":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'checkout-remote', 'origin/topic', {
      branch: 'origin/topic', local: 'topic', result: 'fast-forward', switched: true,
    }),
    'branch.fastForwardedRemoteCheckout:{"branch":"origin/topic","local":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'checkout-remote', 'origin/topic', {
      branch: 'origin/topic', local: 'topic', result: 'fast-forward', switched: false,
    }),
    'branch.fastForwarded:{"current":"topic","branch":"origin/topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'checkout-remote', 'origin/topic', {
      branch: 'origin/topic', local: 'topic', result: 'up-to-date', switched: true,
    }),
    'branch.checkedOutRemoteUpToDate:{"branch":"origin/topic","local":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'checkout-remote', 'origin/topic', {
      branch: 'origin/topic', local: 'topic', result: 'up-to-date', switched: false,
    }),
    'branch.checkedOutRemoteUpToDateCurrent:{"branch":"origin/topic","local":"topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'delete-remote', 'origin/topic', { branch: 'origin/topic' }),
    'branch.deletedRemote:{"branch":"origin/topic"}',
  )
  assert.equal(
    branchOpMessage(t, 'merge-remote', 'origin/topic', { branch: 'origin/topic', current: 'main', result: 'merged' }),
    'branch.merged:{"current":"main","branch":"origin/topic"}',
  )
  for (const [result, key] of Object.entries({
    'fast-forward': 'branch.fastForwarded', 'up-to-date': 'branch.upToDate', merged: 'branch.merged',
    'merge-pending': 'refs.mergePending', squashed: 'refs.squashed',
  }) as Array<[MergeOutcome, string]>) {
    assert.equal(branchOpMessage(t, 'pull-remote', 'origin/topic', { current: 'main', result, fetched: 'f'.repeat(40) }),
      `${key}:{"current":"main","branch":"origin/topic (fffffff)"}`)
  }
  assert.equal(
    branchOpMessage(t, 'rename', 'old', null),
    'branch.renamed:{"from":"old","branch":"old"}',
    'a malformed answer falls back to the pick',
  )
})

test('errorMessage maps every branch action refusal to localized copy', () => {
  const t: Translate = key => key
  for (const code of [
    'branch-invalid', 'branch-exists', 'branch-not-fast-forward', 'branch-unmerged', 'branch-in-use',
    'merge-blocked', 'rebase-blocked', 'branch-failed', 'remote-branch-missing',
  ]) {
    assert.notEqual(errorMessage(t, { code }), 'error.internal', code)
  }
})

test('tag and branch menus keep legal operations available for non-commits and occupied branches', () => {
  const choices = (target: Parameters<typeof refChoices>[0]) => new Map(refChoices(target, 'main', true, key => key).map(row => [row.id, row]))
  const tag = choices({ kind: 'tag', name: 'tree', sha: null })
  assert.equal(tag.get('delete-tag')!.danger, true)
  assert.equal(tag.get('push-tag')!.disabled, undefined)
  for (const id of ['worktree', 'detach', 'create-branch', 'copy-id'] as const) assert.equal(tag.get(id)!.disabled, 'refs.nonCommit')
  const remote = choices({ kind: 'remote-tag', name: 'release', remote: 'fork', oid: '2'.repeat(40) })
  assert.equal(remote.get('copy-name')?.label, 'refs.copyTag')
  assert.equal(remote.get('copy-id')?.label, 'refs.copyObject')
  const branch = choices({ kind: 'branch', name: 'release', checkout: '/other', upstream: null })
  assert.equal(branch.get('delete')!.disabled, 'refs.checkedOut')
  assert.equal(branch.get('checkout')!.disabled, 'refs.checkedOut')
  assert.equal(branch.get('push')!.disabled, 'top.syncNoUpstream')
  for (const id of ['push-to', 'set-upstream', 'create-tag', 'merge'] as const) assert.equal(branch.get(id)!.disabled, undefined)
})

test('tag publication binds the exact creation result and refuses to guess a missing or mismatched object', async () => {
  const sha = '1'.repeat(40), oid = '2'.repeat(40), tag = 'release'
  const writes: Array<{ repo: string; request: TagRequest }> = []
  const publish = (created: unknown) => executeRefCommand({
    commitOp: async () => created,
    tagOp: async (repo: string, request: TagRequest) => { writes.push({ repo, request }); throw { code: 'tag-push-failed' } },
  } as unknown as Api, '/repo', { domain: 'commit', publishTo: 'fork', request: {
    action: 'tag', name: tag, sha, tagType: 'annotated', message: 'release',
  } }, key => key)
  await assert.rejects(publish({ tag, sha }), { code: 'ref-stale' })
  await assert.rejects(publish({ tag: 'other', sha, oid }), { code: 'ref-stale' })
  assert.deepEqual(writes, [])
  const result = await publish({ tag, oid, sha })
  assert.deepEqual(result, { created: { name: tag, oid, remote: 'fork' }, error: { code: 'tag-push-failed' } })
  assert.deepEqual(writes, [{ repo: '/repo', request: { action: 'push', tag, expectedTip: oid, remote: 'fork' } }])
})

test('tagOpMessage names the tag and the remote it reached', () => {
  const t: Translate = (key, vars) => `${key}:${JSON.stringify(vars ?? {})}`
  assert.equal(tagOpMessage(t, 'delete', 'v1', { tag: 'v1' } as TagResult), 'tag.deleted:{"tag":"v1"}')
  assert.equal(
    tagOpMessage(t, 'push', 'v1', { tag: 'v1', remote: 'origin', pushed: true } as TagResult),
    'tag.pushed:{"tag":"v1","remote":"origin"}',
  )
  assert.equal(
    tagOpMessage(t, 'push', 'v1', { tag: 'v1', remote: 'origin', pushed: false } as TagResult),
    'tag.pushLevel:{"tag":"v1","remote":"origin"}',
  )
  assert.equal(
    tagOpMessage(t, 'push', 'v1', null),
    'tag.pushed:{"tag":"v1","remote":"v1"}',
    'a malformed answer falls back to the pick',
  )
})

test('commitActions follows the commit position and current branch', () => {
  const commit = { sha: 'a'.repeat(40), parents: ['b'.repeat(40)] }
  assert.deepEqual(
    commitActions({ commit, currentBranch: 'main', head: 'c'.repeat(40) }),
    ['add-tag', 'create-branch', 'checkout', 'cherry-pick', 'revert', 'drop', 'merge', 'rebase', 'reset'],
  )
  assert.deepEqual(
    commitActions({ commit, currentBranch: 'main', head: commit.sha }),
    ['add-tag', 'create-branch', 'revert', 'drop'],
    'HEAD itself cannot be checked out, cherry-picked, merged, rebased, or reset',
  )
  assert.deepEqual(
    commitActions({ commit, currentBranch: null, head: 'c'.repeat(40) }),
    ['add-tag', 'create-branch', 'checkout'],
    'a detached HEAD has no branch to pick, drop, merge, rebase, or reset',
  )
  assert.deepEqual(
    commitActions({ commit: { sha: 'a'.repeat(40), parents: [] }, currentBranch: 'main', head: 'c'.repeat(40) }),
    ['add-tag', 'create-branch', 'checkout', 'cherry-pick', 'revert', 'merge', 'rebase', 'reset'],
    'a root commit cannot be dropped',
  )
  assert.deepEqual(
    commitActions({ commit: { sha: 'a'.repeat(40), parents: ['b'.repeat(40), 'c'.repeat(40)] }, currentBranch: 'main', head: 'd'.repeat(40) }),
    ['add-tag', 'create-branch', 'checkout', 'cherry-pick', 'revert', 'merge', 'rebase', 'reset'],
    'a merge commit cannot be dropped',
  )
  assert.deepEqual(
    commitActions({ commit, currentBranch: null, head: 'c'.repeat(40), worktree: true }),
    ['add-tag', 'create-branch', 'checkout', 'checkout-worktree'],
    'a repository that can add worktrees offers this commit in a new one',
  )
  assert.equal(commitActionMeta('checkout-worktree')!.destructive, false)
  assert.equal(commitActionMeta('drop')!.destructive, true)
  assert.equal(commitActionMeta('reset')!.destructive, true)
  assert.equal(commitActionMeta('revert')!.destructive, false)
})

test('commitOpMessage names the commit and ref each action changed', () => {
  const t: Translate = (key, vars) => `${key}:${JSON.stringify(vars ?? {})}`
  const sha = 'a'.repeat(40)
  assert.equal(
    commitOpMessage(t, 'tag', { sha, name: 'v1' }, { tag: 'v1', sha }),
    'commit.tagAdded:{"tag":"v1","sha":"aaaaaaa"}',
  )
  assert.equal(
    commitOpMessage(t, 'branch', { sha, name: 'topic' }, { branch: 'topic', sha }),
    'commit.branchCreated:{"branch":"topic","sha":"aaaaaaa"}',
  )
  assert.equal(commitOpMessage(t, 'checkout', { sha }, { sha }), 'commit.checkedOut:{"sha":"aaaaaaa"}')
  assert.equal(
    commitOpMessage(t, 'cherry-pick', { sha }, { sha, current: 'main' }),
    'commit.cherryPicked:{"sha":"aaaaaaa","current":"main"}',
  )
  assert.equal(
    commitOpMessage(t, 'revert', { sha }, { sha, current: 'main' }),
    'commit.reverted:{"sha":"aaaaaaa","current":"main"}',
  )
  assert.equal(
    commitOpMessage(t, 'drop', { sha }, { sha, current: 'main' }),
    'commit.dropped:{"sha":"aaaaaaa","current":"main"}',
  )
  assert.equal(
    commitOpMessage(t, 'merge', { sha }, { sha, current: 'main', result: 'fast-forward' }),
    'branch.fastForwarded:{"current":"main","branch":"aaaaaaa"}',
  )
  assert.equal(
    commitOpMessage(t, 'merge', { sha }, { sha, current: 'main', result: 'up-to-date' }),
    'branch.upToDate:{"current":"main","branch":"aaaaaaa"}',
  )
  assert.equal(
    commitOpMessage(t, 'merge', { sha }, { sha, current: 'main', result: 'merged' }),
    'branch.merged:{"current":"main","branch":"aaaaaaa"}',
  )
  assert.equal(commitOpMessage(t, 'merge', { sha }, { sha, current: 'main', result: 'merge-pending' }),
    'refs.mergePending:{"current":"main","branch":"aaaaaaa"}')
  assert.equal(
    commitOpMessage(t, 'rebase', { sha }, { sha, current: 'main' }),
    'commit.rebased:{"sha":"aaaaaaa","current":"main"}',
  )
  assert.equal(
    commitOpMessage(t, 'reset', { sha }, { sha, current: 'main', mode: 'hard' }),
    'commit.resetDone:{"sha":"aaaaaaa","current":"main","mode":"commit.resetHard:{}"}',
  )
  assert.equal(
    commitOpMessage(t, 'tag', { sha, name: 'v1' }, null),
    'commit.tagAdded:{"tag":"v1","sha":"aaaaaaa"}',
    'a malformed answer falls back to the pick',
  )
})

test('errorMessage maps every tag action refusal to localized copy', () => {
  const t: Translate = key => key
  for (const code of ['tag-invalid', 'tag-exists', 'tag-missing', 'remote-missing', 'tag-push-failed', 'tag-failed']) {
    assert.notEqual(errorMessage(t, { code }), 'error.internal', code)
  }

  for (const code of ['checkout-blocked', 'commit-not-on-branch', 'commit-conflict', 'commit-blocked', 'commit-failed']) {
    assert.notEqual(errorMessage(t, { code }), 'error.internal', code)
  }
})

test('createApi maps failure bodies and transport failures', async () => {
  const failing = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: false,
      status: 404,
      async json() { return { error: { code: 'not-found', message: 'File unavailable.' } } },
    })),
  })
  await assert.rejects(failing.diff('/r', { scope: 'unstaged', path: 'x' }), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'not-found')
    assert.equal(error.status, 404)
    assert.equal(error.message, 'File unavailable.')
    return true
  })

  const offline = createApi('s', {
    fetchImpl: async () => { throw new TypeError('offline') },
  })
  await assert.rejects(offline.repositories(), (error: unknown) => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'network')
    return true
  })

  // A body-less non-2xx failure still carries its HTTP status.
  const gateway = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: false,
      status: 502,
      async json() { throw new SyntaxError('bad gateway html') },
    })),
  })
  await assert.rejects(gateway.status('/r'), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'internal')
    assert.equal(error.status, 502)
    return true
  })
})

test('createApi preserves AbortError when cancelled during response body decoding and rejects malformed 200 bodies', async () => {
  // Cancelling a diff after 200 headers arrive (for example stepping past an
  // unloaded file with the keyboard) must reject as AbortError rather than
  // resolving null into FileDiff.
  const midBodyController = new AbortController()
  const abortedMidBody = createApi('s', {
    fetchImpl: mockFetch(async (_url, options) => ({
      ok: true,
      status: 200,
      async json() {
        midBodyController.abort()
        assert.equal(options.signal!.aborted, true)
        throw new DOMException('The request was aborted.', 'AbortError')
      },
    })),
  })
  await assert.rejects(
    abortedMidBody.diff('/r', { scope: 'unstaged', path: 'a.js' }, midBodyController.signal),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )

  // Some runtimes reject an aborted body stream with a TypeError while
  // signal.aborted is true; that is still an abort, not a null payload.
  const streamAbortController = new AbortController()
  const abortedStream = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: true,
      status: 200,
      async json() {
        streamAbortController.abort()
        throw new TypeError('BodyStreamBuffer was aborted')
      },
    })),
  })
  await assert.rejects(
    abortedStream.diff('/r', { scope: 'unstaged', path: 'a.js' }, streamAbortController.signal),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )

  // A transport rejection while signal.aborted is true also normalizes to AbortError.
  const fetchAbortController = new AbortController()
  fetchAbortController.abort('cancelled')
  const abortedFetch = createApi('s', {
    fetchImpl: async () => { throw new TypeError('Failed to fetch') },
  })
  await assert.rejects(
    abortedFetch.repositories(fetchAbortController.signal),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )

  // An uncancelled 200 response with unreadable JSON or a null body fails cleanly.
  const truncated200 = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: true,
      status: 200,
      async json() { throw new SyntaxError('Unexpected end of JSON input') },
    })),
  })
  await assert.rejects(truncated200.diff('/r', { scope: 'unstaged', path: 'a.js' }), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'internal')
    return true
  })

  const null200 = createApi('s', {
    fetchImpl: mockFetch(async () => ({
      ok: true,
      status: 200,
      async json() { return null },
    })),
  })
  await assert.rejects(null200.diff('/r', { scope: 'unstaged', path: 'a.js' }), error => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.code, 'internal')
    return true
  })
})

test('messageBody drops the subject paragraph and keeps the body verbatim', () => {
  assert.equal(messageBody('incr: one line'), '')
  assert.equal(messageBody('incr: subject\n'), '')
  assert.equal(messageBody('feat: subject\n\nWhy it changed.\n\n- detail'), 'Why it changed.\n\n- detail')
  // Git's %s joins a multi-line first paragraph; the body still starts after it.
  assert.equal(messageBody('first line\nsecond line\n\nbody'), 'body')
  // Whitespace-only separator lines, extra blank lines, and CRLF still split.
  assert.equal(messageBody('subject\n  \n\n\n  indented body\n\n'), '  indented body')
  assert.equal(messageBody('subject\r\n\r\nbody\r\n'), 'body')
  assert.equal(messageBody('subject\n\n   \n'), '')
  assert.equal(messageBody(''), '')
  assert.equal(messageBody(undefined), '')
})

test('authorChanges finds the rows where another author takes over, and none for a single author', () => {
  const rows = (...authors: Array<string | null>) => [...authorChanges(authors)]
  assert.deepEqual(rows(), [])
  assert.deepEqual(rows(null, 'Ada', 'Ada'), [], 'one author needs no introduction')
  assert.deepEqual(rows(null, 'Ada', 'Ada', 'Bob', null, 'Bob', 'Ada'), [1, 3, 6], 'a row that is no commit interrupts nobody')
})

test('an avatar takes the first and last initial of any name, and one color per name', () => {
  assert.deepEqual(['Grace Hopper', 'ada', 'Jean-Luc  de la Cruz', '王小明', 'dependabot[bot]', '  ', '🙂 Émile'].map(authorInitials),
    ['GH', 'A', 'JC', '王', 'D', '?', 'É'])
  assert.equal(authorColor('Ada'), authorColor('Ada'))
  assert.notEqual(authorColor('Ada'), authorColor('Grace Hopper'))
})

test('row times are rough on a closed row and exact on the open one, and name a year only when it is another', () => {
  const now = new Date(2026, 11, 31, 12).getTime()
  const at = (...date: [number, number, number, number, number]) => new Date(...date).getTime()
  const plain = (text: string) => text.replaceAll(/\s/gu, ' ')
  assert.match(formatRowTime(now - 3 * 3_600_000, now, 'en-US'), /3 hr/u)
  assert.equal(formatRowTime(at(2026, 8, 18, 7, 5), now, 'en-US'), 'Sep 18')
  assert.equal(formatRowTime(at(2025, 8, 18, 7, 5), now, 'en-US'), 'Sep 18, 2025')
  assert.equal(plain(formatExactTime(at(2026, 8, 18, 7, 5), now, 'en-US')), 'Sep 18, 7:05 AM')
  assert.equal(plain(formatExactTime(at(2025, 8, 18, 7, 5), now, 'en-US')), 'Sep 18, 2025, 7:05 AM')
  assert.deepEqual([formatRowTime(NaN, now), formatExactTime(NaN, now)], ['', ''])
})

test('indexCommits answers which commits are loaded and where', () => {
  const index = indexCommits([{ sha: 'a'.repeat(40) }, { sha: 'b'.repeat(40) }])
  assert.equal(index.get('b'.repeat(40)), 1)
  assert.equal(index.has('a'.repeat(40)), true)
  // A parent beyond the loaded pages is not selectable.
  assert.equal(index.has('c'.repeat(40)), false)
  assert.equal(indexCommits([]).size, 0)
})

test('timeline rows map independent worktrees above one shared commit sequence', () => {
  const commits = [{ sha: 'c1', parents: ['c2'], refs: [] }, { sha: 'c2', parents: [], refs: [] }]
  const worktrees = [{ id: worktreeNode('/repo'), head: 'c1' }, { id: worktreeNode('/unborn'), head: null }]
  const rows = timelineRows(commits, worktrees, [])
  const index = indexTimelineRows(rows)
  assert.equal(nodeAt(rows, 0), worktrees[0].id)
  assert.equal(nodeAt(rows, 1), worktrees[1].id)
  assert.equal(nodeAt(rows, 2), 'c1')
  assert.equal(nodeAt(rows, 4), null)
  assert.equal(rowOf(index, worktrees[1].id), 1)
  assert.equal(rowOf(index, 'c2'), 3)
  assert.equal(rowOf(index, 'missing'), -1)
  assert.equal(rowOf(index, null), -1)
  assert.deepEqual(graphInput(rows), [
    { sha: worktrees[0].id, parents: ['c1'], refs: [], kind: 'worktree' },
    { sha: worktrees[1].id, parents: [], refs: [], kind: 'worktree' },
    ...commits,
  ])

  // Without a synthetic row, the loaded commit at row 0 is the node.
  const realRows = timelineRows(commits, [], [])
  assert.equal(nodeAt(realRows, 0), 'c1')
  assert.equal(nodeAt(realRows, 1), 'c2')
  assert.equal(rowOf(index, WORKING_COPY), -1)
  assert.deepEqual(graphInput(realRows), commits)
})

test('Jujutsu workspace paths index real commits, including two workspaces sharing one head', () => {
  const main = { path: '/repo', head: 'c1' }
  const sibling = { path: '/sibling', head: 'c1' }
  const commits = attachWorkingCopies(
    [{ sha: 'c1' }, { sha: 'c2', workingCopy: true }] as unknown as CommitNode[],
    [main, sibling] as unknown as WorktreeChoice[],
  )
  assert.equal(commits.length, 2)
  assert.deepEqual(commits[0].workingCopies, [main, sibling])
  assert.equal(commits[0].workingCopy, true)
  assert.equal(commits[1].workingCopy, false, 'unchecked working-copy commits are ordinary history')
  const rows = timelineRows(commits, [], [])
  const index = indexTimelineRows(rows)
  assert.equal(nodeAt(rows, 0), worktreeNode(main.path))
  assert.equal(rowOf(index, worktreeNode(sibling.path)), 0)
  assert.equal(index.get('c1'), 0)
  assert.equal(nodeAt(rows, 1), 'c2')
  assert.deepEqual(graphInput(rows), commits)
  const legacy: PanelState = { ...defaultState(), repo: '/repo', node: WORKING_COPY, nodeChosen: true }
  assert.equal(preferredViewNode(legacy, [main, sibling] as unknown as WorktreeChoice[], null, true), worktreeNode(main.path))
  assert.equal(preferredViewNode(legacy, [sibling] as unknown as WorktreeChoice[], null, true), worktreeNode(sibling.path))
})

test('the checklist restores valid choices, defaults to the anchor, and refuses an empty set', () => {
  const main = { path: '/repo', status: { total: 0 } }
  const sibling = { path: '/sibling', status: { total: 1 } }
  const trees = [main, sibling] as unknown as WorktreeChoice[]
  const state = sanitizeState({ repo: '/repo', node: worktreeNode('/missing'), nodeChosen: true, worktrees: ['/sibling', 'gone', '/sibling', 1] })
  assert.deepEqual(state.worktrees, ['/sibling', 'gone'])
  assert.deepEqual(checkedWorktrees(trees, state.worktrees), [sibling])
  assert.deepEqual(checkedWorktrees(trees, ['gone']), [main])
  assert.deepEqual(toggleWorktree(trees, [], main.path), [main.path])
  assert.deepEqual(toggleWorktree(trees, [], sibling.path), [main.path, sibling.path])
  assert.deepEqual(toggleWorktree(trees, [sibling.path, main.path], main.path), [sibling.path])
  assert.equal(preferredViewNode(state, trees, null), worktreeNode(sibling.path))
  assert.equal(preferredViewNode({ ...state, node: WORKTREE }, [main as unknown as WorktreeChoice], null), worktreeNode(main.path))
  assert.deepEqual(nodePatch({ ...state, dirs: { 'unstaged|docs': true } }, worktreeNode(sibling.path), true).dirs, {})
  assert.deepEqual(sharedRefs([{ kind: 'head', name: 'HEAD' }, { kind: 'branch', name: 'main', current: true }]), [{ kind: 'branch', name: 'main' }])
})

test('worktreeSummary keeps the untracked lines, tracked lines, and entry counts distinct', () => {
  const status = {
    total: 4,
    untrackedAdded: 27,
    groups: {
      staged: [{ path: 'a', status: 'A', added: 2, deleted: 0 }],
      unstaged: [{ path: 'b', added: 5, deleted: 1 }],
      untracked: [{ path: 'c', added: 0, deleted: 0 }, { path: 'dir/', directory: true }],
    },
  }
  assert.deepEqual(worktreeSummary(status), { changed: 4, added: 7, deleted: 1, untracked: 2, untrackedAdded: 27 })
  assert.deepEqual(worktreeSummary({ ...status, total: 503, untrackedTotal: 501 }), {
    changed: 503, added: 7, deleted: 1, untracked: 501, untrackedAdded: 27,
  })
  assert.equal(worktreeSummary({ ...status, untrackedAdded: null }).untrackedAdded, null)
  assert.deepEqual(worktreeSummary(null), { changed: 0, added: 0, deleted: 0, untracked: 0, untrackedAdded: 0 })
})

test('the working tree has staged and unstaged groups, with untracked files merged', () => {
  const status = {
    groups: {
      staged: [{ path: 's.js', status: 'M', added: 1, deleted: 0 }],
      unstaged: [{ path: 'u.js', status: 'M', added: 2, deleted: 1 }],
      untracked: [{ path: 'n.txt', status: 'U', untracked: true, added: 0, deleted: 0 }],
    },
  }
  const groups = worktreeGroups(status)
  assert.deepEqual(groups.map(group => group.id), ['staged', 'unstaged'])
  assert.deepEqual(groups.map(group => group.header), [true, true])
  assert.deepEqual(groups[1].entries.map(entry => entry.path), ['u.js', 'n.txt'])
  const cappedGroup = worktreeGroups({ ...status, untrackedTotal: 501, untrackedAdded: 730 })[1]
  const cappedRow = buildNodeRows([cappedGroup])[0] as GroupRow
  assert.equal(cappedRow.count, 502)
  assert.equal(cappedRow.untracked, 501)
  assert.equal(cappedRow.untrackedAdded, 730)
  assert.equal(cappedRow.added, 2)
  assert.deepEqual(worktreeGroups(null), [])
  assert.deepEqual(worktreeGroups({ groups: {} }), [])

  // A working tree with only untracked files still has one group.
  assert.deepEqual(
    worktreeGroups({ groups: { untracked: [{ path: 'n.txt', status: 'U', untracked: true }] } }).map(group => group.id),
    ['unstaged'],
  )

  assert.deepEqual(revisionGroups('commit', [{ path: 'x', status: 'M' }]).map(group => group.id), ['commit'])
  assert.equal(revisionGroups('commit', [{ path: 'x', status: 'M' }])[0].header, false, 'commits draw no group row')
  assert.deepEqual(revisionGroups('commit', []), [])
})

test('merged worktree keeps both file sources and same-name untracked directories', () => {
  const groups = worktreeGroups({ groups: {
    staged: [{ path: 'shared', status: 'R', origPath: 'old' }, { path: 'replace', status: 'D' }],
    unstaged: [{ path: 'shared', status: 'M' }],
    untracked: [{ path: 'replace/', status: 'U', directory: true, untracked: true }],
  } })
  const rows = buildNodeRows(mergedWorktreeGroups(groups), {
    dirs: { 'unstaged|replace': true },
    dirChildren: { 'unstaged|replace': [{ name: 'new', path: 'replace/new', type: 'file' }] },
  })
  assert.deepEqual(rows.map(row => row.key), ['unstaged|replace', 'merged|replace/new', 'merged|replace', 'merged|shared'])
  const shared = rows.at(-1) as FileRow
  assert.deepEqual(diffTargets(shared.group, shared.entry, null), [
    { scope: 'staged', path: 'shared', oldPath: 'old' }, { scope: 'unstaged', path: 'shared' },
  ])
  const child = rows[1] as FileRow
  assert.deepEqual(diffTargets(child.group, child.entry, null), [{ scope: 'untracked', path: 'replace/new' }])
})

test('streamSections follow the fully expanded row order, not the current folds', () => {
  const groups = [
    { id: 'staged', entries: [{ path: 'src/b.js', status: 'M', added: 1, deleted: 0 }, { path: 'README.md', status: 'M' }], header: true },
    { id: 'unstaged', entries: [{ path: 'notes/', status: 'U', untracked: true, directory: true }, { path: 'z.txt', status: 'U', untracked: true }], header: true },
  ]
  const closed = streamSections(groups, {}, null)
  assert.deepEqual(closed.map(section => section.key), ['staged|src/b.js', 'staged|README.md', 'unstaged|z.txt'])

  const opened = streamSections(groups, { [dirKey('unstaged', 'notes/')]: [{ name: 'a.txt', path: 'notes/a.txt', type: 'file' }] }, null)
  assert.deepEqual(opened.map(section => section.key), ['staged|src/b.js', 'staged|README.md', 'unstaged|notes/a.txt', 'unstaged|z.txt'])
  assert.deepEqual(opened[0].target, { scope: 'staged', path: 'src/b.js' })
  assert.deepEqual(opened[2].target, { scope: 'untracked', path: 'notes/a.txt' })
})

test('buildNodeRows lists every group in order, group rows included', () => {
  const groups = [
    { id: 'staged', entries: [{ path: 'a.js', status: 'M', added: 1, deleted: 0 }], header: true },
    { id: 'unstaged', entries: [{ path: 'b.js', status: 'M', added: 1, deleted: 0 }], header: true },
  ]
  assert.deepEqual(buildNodeRows(groups).map(row => `${row.kind}:${row.key}`), [
    'group:staged|', 'file:staged|a.js', 'group:unstaged|', 'file:unstaged|b.js',
  ])
})

test('rememberLru evicts by last write and leaves the order intact on reads', () => {
  const cache = new Map()
  rememberLru(cache, 'a', 1, 2)
  rememberLru(cache, 'b', 2, 2)
  rememberLru(cache, 'a', 3, 2)
  assert.equal(cache.get('b'), 2)
  rememberLru(cache, 'c', 4, 2)
  assert.deepEqual([...cache], [['a', 3], ['c', 4]])
})

test('diffTarget takes its scope from the file, not from its group', () => {
  assert.deepEqual(diffTarget('commit', { path: 'new.js', origPath: 'old.js' } as unknown as FileEntry, 'c1'), {
    scope: 'commit', path: 'new.js', oldPath: 'old.js', rev: 'c1',
  })
  assert.deepEqual(diffTarget('unstaged', { path: 'a.js', status: 'M' }, 'ignored'), { scope: 'unstaged', path: 'a.js' })
  assert.deepEqual(
    diffTarget('unstaged', { path: 'n.txt', status: 'U', untracked: true }, null),
    { scope: 'untracked', path: 'n.txt' },
    'an untracked file compares its whole content against the index',
  )
})

test('wholeStreamLimits keeps whole files to their changes once the open files pass the node budget', () => {
  const section = (key: string, added: number) => ({ key, entry: { path: `${key}.js`, status: 'M', added, deleted: 0 } })
  const sections = [section('a', 100), section('b', 100), section('c', 100), section('d', 100), section('e', 100)]
  const extra = { a: 10_000, b: STREAM_BUDGET - 10_300, c: 50, d: 0, e: 5 }
  const all = () => true
  assert.equal(STREAM_BUDGET, 20_000)
  // a and b fit (10,100 then 19,900 lines); c would pass the budget, so its hunks render alone.
  // d adds no context and e is past the budget.
  assert.deepEqual([...wholeStreamLimits(sections, all, all, extra)], ['c', 'e'])
  assert.deepEqual([...wholeStreamLimits(sections, key => key !== 'a', all, extra)], [], 'a folded file renders nothing')
  assert.deepEqual([...wholeStreamLimits(sections, all, key => key !== 'b', extra)], [], 'a file read for its changes adds no context')
  assert.deepEqual([...wholeStreamLimits(sections, all, all, { c: 30_000 })], ['c'], 'a file whose context is not known yet counts its changes only')
  assert.deepEqual([...wholeStreamLimits([section('big', STREAM_BUDGET)], all, all, { big: 1 })], ['big'],
    'changed lines alone can use up the budget')
})

test('budgetFolds reports the files that stay folded when every file is expanded', () => {
  const section = (key: string, added: number) => ({ key, entry: { added, deleted: 0 } })
  // Sections at the per-file limit fill the budget after this many.
  const fill = STREAM_BUDGET / FOLD_LINES
  const sections = [
    section('a', 10),
    section('huge', FOLD_LINES + 1),
    ...Array.from({ length: fill }, (_, index) => section(`full${index}`, FOLD_LINES)),
    section('c', 1),
    section('d', 1),
  ]
  const folds = budgetFolds(sections as unknown as Section[])
  assert.equal(folds.get('huge'), 'large')
  assert.equal(folds.has('a'), false)
  assert.equal(folds.has(`full${fill - 1}`), false, 'the section that crosses the budget still renders')
  assert.equal(folds.get('c'), 'budget')
  assert.equal(folds.get('d'), 'budget')
  assert.equal(budgetFolds([section('edge', FOLD_LINES)] as unknown as Section[]).size, 0, 'exactly the limit stays open')

  assert.equal(isFolded('c', {}), true, 'files start folded')
  assert.equal(isFolded('c', { c: false }), false, 'the user can open a budget fold')
  assert.equal(isFolded('a', { a: false }), false, 'the user can open any file')
  assert.equal(isFolded('a', { a: true }), true, 'and fold it again')
})

test('changedLines and estimateHeight treat binaries and unknown counts as small', () => {
  assert.equal(changedLines({ added: 3, deleted: 2 } as unknown as FileEntry), 5)
  assert.equal(changedLines({ added: 3, deleted: 2, binary: true } as unknown as FileEntry), 0)
  assert.equal(changedLines({} as unknown as FileEntry), 0)
  assert.equal(estimateHeight({ binary: true } as unknown as FileEntry), 56)
  assert.equal(estimateHeight({ added: 0, deleted: 0 } as unknown as FileEntry), 120)
  assert.ok(estimateHeight({ added: 40, deleted: 0 } as unknown as FileEntry) > 40 * 22)
  assert.equal(estimateHeight({ added: 1e6, deleted: 0 } as unknown as FileEntry), 5000 * 22 + 24, 'capped at the rendered line limit')
})

test('rowAt finds the row a scroll offset is reading', () => {
  const tops = [0, 100, 250, 900]
  assert.equal(rowAt(tops, 0), 0)
  assert.equal(rowAt(tops, 99), 0)
  assert.equal(rowAt(tops, 100), 1)
  assert.equal(rowAt(tops, 5000), 3)
  assert.equal(rowAt([], 10), -1)
})

test('the shared pool limits concurrency and drops cancelled waiting tasks', async () => {
  const queue = new TaskPool(2)
  const started: string[] = []
  const releases: Array<() => void> = []
  const task = (name: string) => () => {
    started.push(name)
    return new Promise<void>(resolve => { releases.push(resolve) })
  }
  const controller = new AbortController()
  const a = queue.run(task('a'))
  const b = queue.run(task('b'))
  const c = assert.rejects(queue.run(task('c'), controller.signal), { name: 'AbortError' })
  const d = queue.run(task('d'))
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(started, ['a', 'b'])
  assert.equal(queue.running, 2)
  assert.equal(queue.waiting, 2)

  controller.abort()
  assert.equal(queue.waiting, 1)
  releases[0]()
  await Promise.all([a, c])
  assert.deepEqual(started, ['a', 'b', 'd'], 'the cancelled task never starts')
  releases[1]()
  releases[2]()
  await Promise.all([b, d])
  assert.equal(queue.running, 0)

  // A failing task frees its slot too.
  const failing = new TaskPool(1)
  const order: string[] = []
  await Promise.all([
    assert.rejects(failing.run(() => Promise.reject(new Error('boom'))), /boom/u),
    failing.run(async () => { order.push('next') }),
  ])
  assert.deepEqual(order, ['next'])
})

test('a cancelled handoff and a duplicate release cannot lose or multiply a slot', async () => {
  const pool = new TaskPool(1)
  const release = await pool.acquire()
  const controller = new AbortController()
  const cancelled = assert.rejects(pool.run(async () => assert.fail('started after cancellation'), controller.signal), { name: 'AbortError' })
  const next = pool.acquire()
  release()
  release()
  assert.equal(pool.waiting, 1)
  controller.abort()
  await cancelled
  const finish = await next
  assert.equal(pool.running, 1)
  finish()
  assert.equal(pool.running, 0)
})

test('summarizeEntries counts untracked paths separately from measured lines', () => {
  assert.deepEqual(summarizeEntries([]), { count: 0, added: 0, deleted: 0, untracked: 0 })
  assert.deepEqual(summarizeEntries([
    { path: 'a', status: 'U', added: 3, deleted: 1 },
    { path: 'dir/', status: 'U', untracked: true, added: 0, deleted: 0, directory: true },
    { path: 'draft.txt', status: 'U', untracked: true },
    { path: 'b', added: null, deleted: null } as unknown as FileEntry,
  ]), { count: 4, added: 3, deleted: 1, untracked: 2 })
})

test('row keys, body ids, and the row key predicate agree', () => {
  assert.equal(isRowKey('staged|'), true)
  assert.equal(isRowKey('unstaged|src/a.js'), true)
  assert.equal(isRowKey('commit|src'), true)
  assert.equal(isRowKey('untracked|a'), false)
  assert.equal(isRowKey('bad'), false)
  assert.equal(isRowKey(null), false)
  assert.equal(rowBodyId('staged|src/a b.js'), rowBodyId('staged|src/a b.js'))
  assert.notEqual(rowBodyId('staged|a'), rowBodyId('staged|b'))
  assert.doesNotMatch(rowBodyId('staged|src/a b.js'), /\s/u, 'a DOM id cannot contain spaces')
})

test('joinRefs makes one badge of a branch and the remotes that agree with it', () => {
  const names = (refs: RefView[]) => joinRefs(refs).map(({ reference, remotes }) => [reference.name, ...remotes.map(({ remote }) => remote)])
  const remote = (remote: string, branch: string): RefView => ({ kind: 'remote', name: `${remote}/${branch}`, remote, branch })
  assert.deepEqual(names([
    remote('origin', 'main'), { kind: 'branch', name: 'main' }, remote('fork/me', 'main'), { kind: 'tag', name: 'v1' },
  ]), [['main', 'origin', 'fork/me'], ['v1']])
  assert.deepEqual(names([
    { kind: 'bookmark', name: 'main' }, { kind: 'remote', name: 'main@origin' }, { kind: 'remote', name: 'main-2@origin' },
    { kind: 'remote', name: 'main@git' }, { kind: 'remote', name: 'gone@git' },
  ]), [['main', 'origin'], ['main-2@origin'], ['gone@git']])
  // Rejected: another branch, a tag of the same name, and a ref whose remote is unknown.
  const apart: RefView[] = [{ kind: 'branch', name: 'topic' }, { kind: 'tag', name: 'main' }, remote('origin', 'main'), { kind: 'remote', name: 'gone/topic' }]
  assert.deepEqual(names(apart), apart.map(({ name }) => [name]))
})

test('commitSummary counts the files and lines of a commit toolbar', () => {
  assert.deepEqual(commitSummary([{ added: 2, deleted: 1 }, { added: 5, deleted: 0 }, { binary: true, added: 0, deleted: 0 }] as unknown as FileEntry[]), {
    count: 3, added: 7, deleted: 1, untracked: 0,
  })
  assert.deepEqual(commitSummary(null), { count: 0, added: 0, deleted: 0, untracked: 0 })
})

test('the bulk fold button collapses every file and expansion follows the budget', () => {
  const large = { key: 'commit|large.js', entry: { added: FOLD_LINES + 1, deleted: 0 } }
  const small = { key: 'commit|small.js', entry: { added: 4, deleted: 0 } }
  const sections = [small, large]
  const budget = budgetFolds(sections as unknown as Section[])
  assert.equal(isFolded(small.key, {}), true, 'every file starts collapsed')
  assert.equal(hasUnfoldedFile(sections, {}), false)
  assert.equal(budget.get(large.key), 'large')

  // "Expand all files" opens the small file and leaves the large one folded.
  const expanded = expandedFileFolds(sections, budget)
  assert.deepEqual(expanded, { 'commit|small.js': false, 'commit|large.js': true })
  assert.equal(hasUnfoldedFile(sections, expanded), true)
  assert.equal(isFolded(small.key, expanded), false)
  assert.equal(isFolded(large.key, expanded), true, 'the budget keeps the large file folded')

  // "Collapse all files" folds the ones that were open, including hidden ones.
  const collapsed = allFileFolds(sections)
  assert.deepEqual(collapsed, { 'commit|small.js': true, 'commit|large.js': true })
  assert.equal(hasUnfoldedFile(sections, collapsed), false)
  assert.equal(isFolded(small.key, collapsed), true)
})

test('the folding budget does not depend on which directories are collapsed', () => {
  const entries = [
    { path: 'src/a.js', status: 'M', added: 10, deleted: 0 },
    { path: 'src/b.js', status: 'M', added: 10, deleted: 0 },
    { path: 'other/c.js', status: 'M', added: 10, deleted: 0 },
  ]
  const groups = [{ id: 'commit', entries, header: false }]
  const budget = budgetFolds(streamSections(groups, {}, 'rev'))
  const rowsClosed = buildNodeRows([groups[0]], { collapsed: { [dirKey('commit', 'src')]: true } })
  assert.deepEqual(rowsClosed.filter(row => row.kind === 'file').map(row => row.name), ['c.js'])
  assert.deepEqual([...budget.keys()], [], 'no file folds, so collapsing nothing else changes')
  const allFolds = allFileFolds(streamSections(groups, {}, 'rev'))
  assert.deepEqual(allFolds, { 'commit|other/c.js': true, 'commit|src/a.js': true, 'commit|src/b.js': true })
})

test('untracked files sort next to tracked files in the same directory', () => {
  const entries = [
    { path: 'src/a.js', status: 'M', added: 2, deleted: 0 },
    { path: 'src/b.txt', status: 'U', untracked: true, added: 0, deleted: 0 },
    { path: 'notes/', status: 'U', untracked: true, directory: true, added: 0, deleted: 0 },
  ]
  const rows = buildRows('unstaged', entries)
  assert.deepEqual(rows.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:notes', 'dir:src', 'file:a.js', 'file:b.txt'])
  assert.equal(rows[1].depth, 0)
  assert.equal(rows[2].depth, 1)
  assert.equal(rows[3].depth, 1)
  assert.equal((rows[3] as FileRow).entry.status, 'U')
  assert.equal((rows[3] as FileRow).entry.untracked, true, 'a new file stays untracked')
  assert.equal((rows[0] as DirRow).loadable, true, 'the untracked directory stays a load-on-demand row')
})

test('a loadable directory is not compressed into the directory above it', () => {
  const entries = [{ path: 'src/tmp/', status: 'U', untracked: true, directory: true, added: 0, deleted: 0 }]
  const rows = buildRows('unstaged', entries)
  assert.deepEqual(rows.map(row => `${row.kind}:${(row as DirRow | FileRow).name}`), ['dir:src', 'dir:tmp'])
  assert.equal((rows[1] as DirRow).loadable, true)
})

test('the split fallback width is the documented one', () => {
  assert.equal(SPLIT_MIN_WIDTH, 640)
})

test('reachableCommits and commitBranchRelation classify on-branch, off-branch, and truncated ancestry', () => {
  const root = '1'.repeat(40)
  const mainMid = '2'.repeat(40)
  const head = '3'.repeat(40)
  const sideRootEnded = '4'.repeat(40)
  const missingParent = '5'.repeat(40)
  const truncatedAncestor = '6'.repeat(40)
  const truncatedBeforeHead = '7'.repeat(40)

  // Complete history from head down to root: head -> mainMid -> root, sideRootEnded -> root.
  const completeCommits = [
    { sha: sideRootEnded, parents: [root] },
    { sha: head, parents: [mainMid] },
    { sha: mainMid, parents: [root] },
    { sha: root, parents: [] },
  ]
  const completeIndex = indexCommits(completeCommits)
  const completeReach = reachableCommits(completeCommits, head)

  assert.equal(completeReach.complete, true)
  assert.equal(completeReach.reachable.has(head), true)
  assert.equal(completeReach.reachable.has(mainMid), true)
  assert.equal(completeReach.reachable.has(root), true)
  assert.equal(completeReach.reachable.has(sideRootEnded), false)

  assert.equal(commitBranchRelation(completeCommits, completeIndex, head, mainMid, completeReach), 'on-branch')
  assert.equal(commitBranchRelation(completeCommits, completeIndex, head, root, completeReach), 'on-branch')
  assert.equal(commitBranchRelation(completeCommits, completeIndex, head, sideRootEnded, completeReach), 'off-branch')

  // Incomplete history: mainMid has an unloaded parent, so ancestry beyond mainMid is unknown.
  const pagedCommits = [
    { sha: truncatedBeforeHead, parents: [] },
    { sha: head, parents: [mainMid] },
    { sha: mainMid, parents: [missingParent] },
    { sha: truncatedAncestor, parents: [] },
  ]
  const pagedIndex = indexCommits(pagedCommits)
  const pagedReach = reachableCommits(pagedCommits, head)
  assert.equal(pagedReach.complete, false)
  assert.equal(
    commitBranchRelation(pagedCommits, pagedIndex, head, truncatedBeforeHead, pagedReach),
    'off-branch',
    'a commit ordered before HEAD in topo order cannot be its ancestor even when paged',
  )
  assert.equal(
    commitBranchRelation(pagedCommits, pagedIndex, head, truncatedAncestor, pagedReach),
    'unknown',
    'a commit below HEAD stays unknown when HEAD ancestry hits an unloaded parent',
  )
  assert.equal(
    commitBranchRelation(pagedCommits, pagedIndex, null, mainMid, pagedReach),
    'unknown',
    'missing head keeps relation unknown',
  )
})

test('commitActions prunes actions by commit branch relation', () => {
  const commit = { sha: 'a'.repeat(40), parents: ['b'.repeat(40)] }
  const head = 'c'.repeat(40)
  assert.deepEqual(
    commitActions({ commit, currentBranch: 'main', head, relation: 'on-branch' }),
    ['add-tag', 'create-branch', 'checkout', 'revert', 'drop', 'reset'],
    'an ancestor of HEAD skips cherry-pick, merge, and rebase',
  )
  assert.deepEqual(
    commitActions({ commit, currentBranch: 'main', head, relation: 'off-branch' }),
    ['add-tag', 'create-branch', 'checkout', 'cherry-pick', 'revert', 'merge', 'rebase', 'reset'],
    'an off-branch commit omits drop',
  )
  assert.deepEqual(
    commitActions({ commit, currentBranch: 'main', head, relation: 'unknown' }),
    ['add-tag', 'create-branch', 'checkout', 'cherry-pick', 'revert', 'drop', 'merge', 'rebase', 'reset'],
  )
})

test('commitOpMessage and createApi.commitOp handle branch checkout option', async () => {
  const t: Translate = (key, vars) => `${key}:${JSON.stringify(vars ?? {})}`
  const sha = 'a'.repeat(40)
  const target = { sha, name: 'topic' }
  assert.equal(
    commitOpMessage(t, 'branch', target, { branch: 'topic', sha, checkedOut: true }),
    `commit.branchCreatedCheckedOut:${JSON.stringify({ branch: 'topic', sha: sha.slice(0, 7) })}`,
  )
  assert.equal(
    commitOpMessage(t, 'branch', target, { branch: 'topic', sha }),
    `commit.branchCreated:${JSON.stringify({ branch: 'topic', sha: sha.slice(0, 7) })}`,
  )

  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = mockFetch(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body!) })
    return { ok: true, status: 200, async json() { return { branch: 'topic', sha, checkedOut: true } } }
  })
  try {
    const api = createApi('session-1')
    await api.commitOp('/repo', 'branch', { sha, name: 'topic', checkout: true })
    await api.commitOp('/repo', 'branch', { sha, name: 'other' })
    assert.equal(calls[0].body.checkout, true)
    assert.equal('checkout' in calls[1].body, false)
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('stash graph input places rows at each loaded base rather than sorting by date', () => {
  const commits = [{ sha: 'base1', parents: ['base2'], refs: [] }, { sha: 'base2', parents: [], refs: [] }]
  const worktrees = [{ id: worktreeNode('/repo'), head: 'base1' }]
  const stash = (n: number, base: string) => ({
    sha: n.toString(16).padStart(40, 'a'), selector: 'stash@{' + n + '}', base,
    index: 'b'.repeat(40), untracked: null, branch: null, message: 'test', time: 0,
  })
  const [onOlder, fresh, older, absent] = [stash(0, 'base2'), stash(1, 'base1'), stash(2, 'base1'), stash(3, 'missing')]
  const rows = timelineRows(commits, worktrees, [onOlder, fresh, older, absent])
  const index = indexTimelineRows(rows)
  const nodes = [worktrees[0].id, stashNode(fresh.sha), stashNode(older.sha), 'base1', stashNode(onOlder.sha), 'base2']
  assert.deepEqual(rows.map(row => row.node), nodes)
  for (const [i, node] of nodes.entries()) {
    assert.equal(nodeAt(rows, i), node)
    assert.equal(rowOf(index, node), i)
  }
  assert.equal(rowOf(index, stashNode(absent.sha)), -1)
  assert.equal(rowOf(index, fresh.sha), -1, 'stash tokens never alias commit ids')
  const input = graphInput(rows)
  assert.deepEqual(input[1], { sha: stashNode(fresh.sha), kind: 'stash', parents: ['base1'], refs: [] })
  const graph = buildGraph(input)
  assert.deepEqual(graph.dots.map(dot => dot!.type), ['worktree', 'stash', 'stash', 'default', 'stash', 'default'])
  assert.equal(graph.dots[1]!.center.x, graph.dots[2]!.center.x, 'several stashes on one base can share a lane')
  assert.ok(graph.paths.some(path => path.dashed && path.points.at(-1)?.y === graph.dots[3]!.center.y))

  const token = stashNode(fresh.sha)
  assert.equal(sanitizeState({ node: token, nodeChosen: true }).node, token)
  assert.equal(sanitizeState({ node: 'stash:stash@{0}', nodeChosen: true }).node, null)
  assert.deepEqual(timelineRows(commits, [], [fresh, { ...fresh, selector: 'stash@{10}' }]).filter(row => row.kind === 'stash'),
    [{ kind: 'stash', node: token, stash: fresh }])
})

test('stash detail keeps both comparisons on one read-only tree, even for the same path', () => {
  const rev = 'd'.repeat(40)
  const entries = [
    { path: 'a/x.txt', status: 'D', added: 0, deleted: 1 },
    { path: 'a/x.txt', status: 'U', untracked: true },
    { path: 'a/new.txt', status: 'R', origPath: 'old.txt' },
  ]
  const groups = revisionGroups('stash', entries)
  assert.deepEqual(groups.map(group => [group.id, group.header]), [['stash', false]])
  const rows = buildNodeRows(groups)
  assert.deepEqual(rows.map(row => row.key), ['stash-dir|a', 'stash|a/new.txt', 'stash|a/x.txt', 'stash-untracked|a/x.txt'])
  assert.ok(rows.every(row => row.kind !== 'group' && (row.kind !== 'dir' || row.loadable !== true)))
  assert.deepEqual(streamSections(groups, {}, rev).map(section => section.target), [
    { scope: 'stash', path: 'a/new.txt', oldPath: 'old.txt', rev },
    { scope: 'stash', path: 'a/x.txt', rev },
    { scope: 'stash-untracked', path: 'a/x.txt', rev },
  ])
})

test('stash menu, save availability and apply-dialog states are capability- and reason-driven', () => {
  assert.deepEqual(stashActions(true), ['apply', 'branch', 'drop'])
  assert.deepEqual(stashActions(false), [])
  assert.equal(stashActionMeta('drop')!.destructive, true)
  assert.equal(stashActionMeta('apply')!.group, stashActionMeta('branch')!.group)
  assert.notEqual(stashActionMeta('apply')!.group, stashActionMeta('drop')!.group)
  assert.equal(stashActionMeta('anything-else'), undefined)

  assert.equal(stashSaveReason({ total: 0, groups: {} } as unknown as StatusData, true), 'stash.saveEmpty')
  assert.equal(stashSaveReason({ total: 1, groups: { unstaged: [{ conflict: true }] } } as unknown as StatusData, true), 'stash.saveConflict')
  assert.equal(stashSaveReason({ total: 1, groups: {} } as unknown as StatusData, true), 'error.busy')
  assert.equal(stashSaveReason({ total: 1, groups: {} } as unknown as StatusData, false), undefined)
  assert.equal(validNewBranchName('recover/topic'), true)
  for (const name of ['', '-topic', 'topic..more', '@{-1}', 'topic/.lock', 'space name', 'HEAD']) {
    assert.equal(validNewBranchName(name), false, name)
  }

  assert.deepEqual(stashCheckView(null), { state: 'checking', block: null, canConfirm: false, offerBranch: false })
  const clean = { head: 'on-head', baseIsHead: true, block: null }
  assert.deepEqual(stashCheckView(clean), { state: 'ok', block: null, canConfirm: true, offerBranch: false })
  for (const reason of ['operation', 'dirty', 'untracked-exists', 'overwrite', 'index-conflict', 'conflict'] as const) {
    const block = { reason, paths: ['folder/file.txt'], pathsTruncated: false }
    const blocked = { state: 'blocked', block, canConfirm: false, offerBranch: reason === 'conflict' }
    assert.deepEqual(stashCheckView({ ...clean, block }), blocked)
    assert.deepEqual(stashCheckView(clean, block), blocked, 'the write can reject a previously green preview')
  }
})

test('stash API sends full ids and returns structured blocked failures', async () => {
  const sha = 'd'.repeat(40)
  const repo = '/repo'
  const calls: Array<[string, MockInit]> = []
  const api = createApi('session', { fetchImpl: mockFetch(async (url, options) => {
    calls.push([url, options])
    return options.method === 'POST'
      ? Response.json({ error: { code: 'stash-blocked', reason: 'conflict', paths: ['f'], pathsTruncated: false } }, { status: 409 })
      : Response.json({ head: null, baseIsHead: false, block: null })
  }) })
  const abort = new AbortController()
  await api.stashCheck(repo, sha, 'apply', true, abort.signal)
  assert.equal(calls[0][0], '/api/vcs.stash-check?scopeId=session&repo=%2Frepo&sha=' + sha + '&mode=apply&index=1')
  assert.equal(calls[0][1].signal, abort.signal)
  await assert.rejects(api.stashOp(repo, { action: 'apply', sha, index: true, drop: false }), (error: unknown) => {
    assert.ok(error instanceof ApiError)
    assert.equal(error.status, 409)
    assert.equal(error.code, 'stash-blocked')
    assert.deepEqual(error.stashBlock, { reason: 'conflict', paths: ['f'], pathsTruncated: false })
    return true
  })
  assert.equal(calls[1][0], '/api/vcs.stash')
  assert.deepEqual(JSON.parse(calls[1][1].body!), { scopeId: 'session', repo, action: 'apply', sha, index: true, drop: false })
  assert.equal(calls[1][1].signal, undefined)
  for (const scope of ['stash', 'stash-untracked'] as const) {
    await api.diff(repo, { scope, path: 'draft/theme.js', rev: sha }, abort.signal)
    const query = new URL(calls.at(-1)![0], 'http://localhost').searchParams
    assert.equal(query.get('scope'), scope)
    assert.equal(query.get('path'), 'draft/theme.js')
    assert.equal(query.get('rev'), sha, 'opening either stash file scope sends the W id')
  }
})

test('api.activity sends only the session and optional time-page parameters', async () => {
  const queries: URL[] = []
  const signal = new AbortController().signal
  const page = { entries: [], next: null, failures: [] }
  const api = createApi('activity session', { fetchImpl: mockFetch(async (url, options) => {
    queries.push(new URL(url, 'http://localhost'))
    assert.equal(options.signal, signal)
    assert.equal(options.method, 'GET')
    return Response.json(page)
  }) })
  assert.deepEqual(await api.activity({ limit: 200 }, signal), page)
  assert.deepEqual(await api.activity({ limit: 200, until: 0 }, signal), page)
  assert.deepEqual(queries.map(url => [url.pathname, ...url.searchParams.entries()]), [
    ['/api/vcs.activity', ['scopeId', 'activity session'], ['limit', '200']],
    ['/api/vcs.activity', ['scopeId', 'activity session'], ['until', '0'], ['limit', '200']],
  ])
})

test('api.commit validates conflictFiles with validateRelPath instead of deleting invalid entries', async () => {
  const valid = { commit: { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['src/a.ts', 'b.ts'] } }
  const okApi = createApi('s', { fetchImpl: async () => Response.json(valid) })
  assert.deepEqual(await okApi.commit('/repo', 'a'.repeat(40)), valid)

  for (const commit of [
    { sha: 'a'.repeat(40), conflict: false, conflictFiles: ['a.ts'] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: [] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['a.ts', 'a.ts'] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['../escape.ts'] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['/abs.ts'] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['a\\b.ts'] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['-flag.ts'] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['a\x07b.ts'] },
    { sha: 'a'.repeat(40), conflict: true, conflictFiles: ['dir/'] },
  ]) {
    const badApi = createApi('s', { fetchImpl: async () => Response.json({ commit }) })
    await assert.rejects(badApi.commit('/repo', 'a'.repeat(40)), { code: 'internal', status: 500 })
  }
})

test('api commit-id checks accept both 40-char SHA-1 and 64-char SHA-256 ids and reject invalid ids', async () => {
  const sha = (digit: string) => digit.repeat(64)
  const head = sha('1')
  const target = sha('2')
  const nextHead = sha('3')
  const parent = sha('4')
  const changeId = 'k'.repeat(32)
  const targetChangeId = 'l'.repeat(32)
  const nextChangeId = 'm'.repeat(32)
  const fingerprint = 'f'.repeat(64)
  const sourcePoint = {
    sha: target, changeId: targetChangeId, description: 'target', parents: [parent],
    bookmarks: [], conflict: false, immutable: false, empty: false,
  }
  const changeImpact = {
    head, workspace: 'default', changeId, conflict: false, immutable: false, affectedWorkspaces: [],
    target, targetChangeId, headEmpty: false, headMerge: false, headSubject: 'head',
    relation: 'ancestor' as const, description: 'target', targetConflict: false, targetImmutable: false,
    descendants: 0, rewriteWorkspaces: [], mayAbandon: false, fingerprint,
  }
  const changeResult = {
    head: target, target, changeId: targetChangeId, targetChangeId,
    conflict: false, descendants: 0, parents: [parent],
  }
  const revisionImpact = {
    source: sourcePoint, head, workspace: 'default', affectedWorkspaces: [], affected: 1,
    bookmarks: [], mayAbandon: false, blocked: null, files: ['src/a.ts'], fingerprint,
  }
  const revisionResult = {
    action: 'abandon', target, head: nextHead, changeId: nextChangeId,
    focus: nextHead, focusChangeId: nextChangeId, conflicts: [],
  }
  const nameImpact = {
    head, target, changeId, targetChangeId, workspace: 'default', subject: 'target',
    conflict: false, targetConflict: false, targetEmpty: false, movesHead: false,
    affectedWorkspaces: [], blocked: null, existing: [], protectedCommits: [], candidates: [], fingerprint,
  }
  const nameResult = {
    name: 'topic', workspace: 'default', target, targetChangeId, conflict: false, head, changeId,
  }
  const makeApi = (respond: (url: URL, init: MockInit) => unknown) =>
    createApi('s', { fetchImpl: mockFetch(async (url, init) => Response.json(respond(new URL(url, 'http://localhost'), init))) })

  const valid = makeApi((url, init) => {
    if (url.pathname === '/api/vcs.change') return init.method === 'GET' ? changeImpact : changeResult
    if (url.pathname === '/api/vcs.revision') return init.method === 'GET' ? revisionImpact : revisionResult
    if (url.pathname === '/api/vcs.name') return init.method === 'GET' ? nameImpact : nameResult
    if (url.pathname === '/api/vcs.snapshot') return init.method === 'GET' ? { head, changeId, workspace: 'default', fingerprint } : { head: nextHead, changeId, workspace: 'default', changed: true }
    if (url.pathname === '/api/vcs.recovery') return init.method === 'GET' || JSON.parse(init.body!).fingerprint === undefined ? { action: 'restore', name: 'op', diff: '', to: target, from: head, fingerprint } : { action: 'restore', name: 'op', to: target }
    throw new Error(url.pathname)
  })
  const signal = new AbortController().signal
  assert.equal((await valid.changeTargetImpact('/repo', head, target, signal)).target, target)
  assert.equal((await valid.changeTarget('/repo', changeImpact, { action: 'edit' })).head, target)
  assert.equal((await valid.revisionImpact('/repo', { action: 'abandon', target, head }, signal)).head, head)
  assert.equal((await valid.writeRevision('/repo', { action: 'abandon', target, head, workspace: 'default', fingerprint }, revisionImpact)).head, nextHead)
  assert.equal((await valid.nameImpact('/repo', ['/repo'], target, 'create' as unknown as NameAction, 'topic', signal)).target, target)
  assert.equal((await valid.writeName('/repo', ['/repo'], 'create' as unknown as NameAction, 'topic', nameImpact)).target, target)
  assert.equal((await valid.snapshotImpact('/repo', head, signal)).head, head)
  assert.equal((await valid.writeSnapshot('/repo', { head, workspace: 'default', fingerprint, changeId })).head, nextHead)
  assert.equal((await valid.previewRecovery('/repo', { action: 'restore', id: '0'.repeat(128) }, signal)).to, target)
  assert.equal((await valid.recover('/repo', { action: 'restore', id: '0'.repeat(128), fingerprint })).to, target)

  for (const badId of ['a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
    const invalid = makeApi(url => url.pathname === '/api/vcs.name'
      ? { ...nameImpact, existing: [badId] }
      : url.pathname === '/api/vcs.revision'
        ? { ...revisionImpact, source: { ...sourcePoint, parents: [badId] } }
        : { ...changeResult, head: badId })
    await assert.rejects(invalid.changeTarget('/repo', changeImpact, { action: 'edit' }), { code: 'worktree-partial', status: 409 })
    await assert.rejects(invalid.revisionImpact('/repo', { action: 'abandon', target, head }, signal), { code: 'worktree-protected', status: 409 })
    await assert.rejects(invalid.nameImpact('/repo', ['/repo'], target, 'create' as unknown as NameAction, 'topic', signal), { code: 'worktree-protected', status: 409 })
  }
})

test('conflict detection distinguishes conflicted entries from untracked status U entries', () => {
  const { groups, total } = buildStatusGroups([{ path: 'conflict.txt', conflict: true }], new Map(), new Map())
  assert.equal(stashSaveReason({ total, groups } as unknown as StatusData, false), 'stash.saveConflict')

  const untrackedOnly = { total: 1, groups: { unstaged: [{ path: 'new.txt', status: 'U', untracked: true, added: 0, deleted: 0 }] } }
  assert.equal(stashSaveReason(untrackedOnly as unknown as StatusData, false), undefined)
  assert.equal(isStageable({ path: 'new.txt', status: 'U', untracked: true }), true)
  assert.equal(isStageable({ path: 'conflict.txt', status: 'U' }), false)
  assert.equal(isStageable({ path: 'conflict.txt', status: 'U', conflict: true }), false)
  assert.equal(isStageable({ path: 'conflict.txt', status: 'U', untracked: true, conflict: true }), false)
})

for (const payload of [
  { cwd: '/repo', repositories: 'not-an-array' },
  { cwd: '/repo', repositories: [{ path: '/repo', name: 'repo' }] },
  { cwd: '/repo', repositories: [{ name: 'repo', vcs: 'git' }] },
]) {
  test(`RepoAtelier fails fast on malformed repositories payload ${JSON.stringify(payload)}`, async context => {
    const view = await mountPanel(context, `bad-repos-${Math.random()}`, async url => {
      const { pathname } = new URL(url, 'http://localhost')
      if (pathname === '/api/vcs.repositories') return Response.json(payload)
      return Response.json({})
    })
    assert.equal(view.query('.vcs-empty-title')?.textContent, 'repositories.error')
  })
}

for (const payload of [
  { branches: 'not-an-array', truncated: false },
  { branches: [{ name: 'main', current: true }, { name: '' }], truncated: false },
]) {
  test(`RepoAtelier fails fast on malformed branches payload ${JSON.stringify(payload)}`, async context => {
    const view = await mountPanel(context, `bad-branches-${Math.random()}`, async url => {
      const { pathname } = new URL(url, 'http://localhost')
      if (pathname === '/api/vcs.repositories') return Response.json({
        cwd: '/repo', repositories: [{ path: '/repo', name: 'repo', vcs: 'git', enclosing: true, capabilities: GIT_CAPABILITIES }],
      })
      if (pathname === '/api/vcs.status') return Response.json({
        capabilities: GIT_CAPABILITIES, defaultNode: 'worktree', branch: { name: 'main', oid: 'a'.repeat(40) },
        total: 0, groups: { staged: [], unstaged: [], untracked: [] },
      })
      if (pathname === '/api/vcs.log') return Response.json({ commits: [] })
      if (pathname === '/api/vcs.branches') return Response.json(payload)
      return Response.json({})
    })
    await view.click(view.query('.vcs-checkout-button'))
    assert.match(view.query('.vcs-checkout-menu [role="alert"]')?.textContent ?? '', /error\./u)
  })
}

test('RepoAtelier renders valid branches payload in checkout menu', async context => {
  const valid = await mountPanel(context, 'good-branches', async url => {
    const { pathname } = new URL(url, 'http://localhost')
    if (pathname === '/api/vcs.repositories') return Response.json({
      cwd: '/repo', repositories: [{ path: '/repo', name: 'repo', vcs: 'git', enclosing: true, capabilities: GIT_CAPABILITIES }],
    })
    if (pathname === '/api/vcs.status') return Response.json({
      capabilities: GIT_CAPABILITIES, defaultNode: 'worktree', branch: { name: 'main', oid: 'a'.repeat(40) },
      total: 0, groups: { staged: [], unstaged: [], untracked: [] },
    })
    if (pathname === '/api/vcs.log') return Response.json({ commits: [] })
    if (pathname === '/api/vcs.branches') return Response.json({ branches: [{ name: 'main', current: true }], truncated: false })
    return Response.json({})
  })
  await valid.click(valid.query('.vcs-checkout-button'))
  assert.equal(valid.query('.vcs-checkout-menu [role="alert"]'), null)
  assert.ok(valid.query('.vcs-checkout-menu [data-branch-item]') !== null)
})

test('repositoryScan groups unlisted roots once and preserves precomputed directories', async () => {
  const roots = [
    { path: 'libs/a', vcs: 'git' },
    { path: 'libs/b', vcs: 'git' },
    { path: 'solo', vcs: 'jujutsu' },
  ]
  const rawApi = createApi('s', {
    fetchImpl: async () => Response.json({ roots, truncated: false }),
  })
  const grouped = await rawApi.repositoryScan()
  assert.equal(grouped.truncated, false)
  assert.deepEqual(grouped.roots, roots)
  assert.deepEqual(grouped.directories, [{ path: 'libs', count: 2, roots: roots.slice(0, 2) }])

  const customDirectories = [{ path: 'custom', count: 1, roots: [roots[2]] }]
  const precomputedApi = createApi('s', {
    fetchImpl: async () => Response.json({ roots, directories: customDirectories, truncated: true }),
  })
  const preserved = await precomputedApi.repositoryScan()
  assert.equal(preserved.truncated, true)
  assert.deepEqual(preserved.directories, customDirectories)
})

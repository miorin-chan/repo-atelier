/**
 * End-to-end component tests for keyboard navigation while files and commits
 * are still loading or are cancelled mid-response.
 *
 * Compiles `RepoAtelier` and `ChangeTree` with esbuild in memory (matching
 * `scripts/build.mts`) and drives them through a minimal stateful React + DOM
 * harness so hook lifecycles, refs, observers, focus transitions, and keyboard
 * handlers run together without a browser.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createApi } from '../dist/react/api.js'
import { DEFAULT_ROW_HEIGHT } from '../dist/react/history/layout.js'
import { buildNodeRows } from '../dist/react/detail/tree.js'
import { budgetFolds, mergedWorktreeGroups, streamSections } from '../dist/react/detail/detail.js'
import { storageKey } from '../dist/react/state.js'
import { GIT_CAPABILITIES, GIT_WORKTREE_CAPABILITIES, JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import {
  FakeElement,
  loadClientModule,
  scrollerOf,
  t,
  textOf,
  withHarness,
  type Harness,
} from './.helpers/keyboard-harness.mts'

test('keyboard navigation past in-flight diffs that abort mid-body never crashes or poisons the cache', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const entries = [
      { path: 'a.js', status: 'M', added: 4, deleted: 1 },
      { path: 'b.js', status: 'M', added: 3, deleted: 0 },
    ]
    const groups = [{ id: 'unstaged', entries, header: true }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const cache = new Map()
    const control: { current: any } = { current: null }

    // First attempt on `a.js`: 200 OK headers arrived, body stream is still
    // waiting when the user navigates away and IntersectionObserver aborts it.
    let aAttempts = 0
    let pendingBodyAbort = null
    const api = createApi('s-1', {
      fetchImpl: (async (input: RequestInfo | URL, options?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const parsed = new URL(url, 'http://127.0.0.1')
        const path = parsed.searchParams.get('path')
        if (path === 'a.js' && aAttempts++ === 0) {
          return {
            ok: true,
            status: 200,
            json: () => new Promise((_resolve, reject) => {
              pendingBodyAbort = () => reject(new DOMException('Aborted', 'AbortError'))
              options!.signal!.addEventListener('abort', () => { pendingBodyAbort!() }, { once: true })
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              kind: 'text',
              path,
              before: true,
              after: true,
              hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`+${path}`] }],
            }
          },
        }
      }) as typeof fetch,
    })

    harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: { 'unstaged|a.js': false, 'unstaged|b.js': false },
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache,
      initialAnchor: null,
      onReading() {},
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      control,
      t,
      locale: 'en-US',
    }))

    // Both files enter the observer window; a.js starts reading its JSON body,
    // b.js finishes.
    harness.intersections[0].trigger(() => true)
    await harness.settle()
    assert.notEqual(pendingBodyAbort, null, 'a.js is still streaming its body')

    // Focus the tree via keyboard and step down to b.js while a.js scrolls out
    // of the preload margin before its diff finishes loading.
    assert.equal(control.current!.focusReading(), true)
    harness.keyDown(harness.document.activeElement, '}')
    harness.keyDown(harness.document.activeElement, '}')
    harness.intersections[0].trigger(el => el.dataset.fileKey !== 'unstaged|a.js')
    await harness.settle()

    assert.equal(
      [...cache.values()].some(({ diff }) => diff?.path === 'a.js'),
      false,
      'an aborted diff must not be cached as null',
    )

    // Stepping back onto a.js with `{` re-requests it cleanly and renders its hunk.
    harness.keyDown(harness.document.activeElement, '{')
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    assert.equal(aAttempts, 2)
    assert.equal([...cache.values()].some(({ diff }) => diff?.path === 'a.js'), true)
    const treeEl = harness.document.body.querySelector('.vcs-tree')
    assert.equal(treeEl!.querySelectorAll('[data-diff-hunk-header]').length, 2)
  })
})

test('an open diff restores its offset after a short loading placeholder unless the reader moves on', async () => {
  for (const moveOn of [false, true]) {
    await withHarness(async harness => {
      const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
      const anchor = { key: 'unstaged|notes.txt', offset: 1276 }
      const control: { current: any } = { current: null }
      const positions: any[] = []
      const api = {
        async diff() {
          const lines = Array.from({ length: 100 }, (_, i) => `+Line ${i}`)
          return { kind: 'text', path: 'notes.txt', before: false, after: true,
            hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines }] }
        },
      }
      const props = {
        api, repo: '/repo', rev: null, budget: new Map(), cache: new Map(), revision: 0,
        folds: { [anchor.key]: false }, initialAnchor: anchor, onReading: (value: any) => positions.push(value),
        onToggleRow() {}, onBulkFold() {}, onLeave() {}, control, t, locale: 'en-US',
      }
      const render = (rows: any) => harness.mountTree(harness.react.createElement(ChangeTree, { ...props, rows }))
      render([])
      const tree = harness.document.body.querySelector('.vcs-tree')
      // A browser clamps scrollTop until the file body gives the tree enough height.
      let scroll = 0
      Object.defineProperty(scrollerOf(tree), 'scrollTop', {
        get: () => scroll,
        set: value => { scroll = tree!.querySelector('.vcs-tree-placeholder') === null ? value : 0 },
      })
      render(buildNodeRows([{ id: 'unstaged', entries: [{ path: 'notes.txt', status: 'A' }] }]))
      assert.ok(tree!.querySelector('.vcs-tree-placeholder'))
      assert.equal(scrollerOf(tree).scrollTop, 0)
      assert.deepEqual(control.current!.readingAnchor(), anchor, 'the placeholder cannot replace the saved position')
      assert.equal(tree!.querySelector('.vcs-tree-file-head')!.props['aria-current'], 'location', 'the saved row is the one being read')
      if (moveOn) tree!.props.onWheelCapture()
      harness.intersections[0].trigger(() => true)
      await harness.settle()
      assert.ok(tree!.querySelector('[data-diff-line]'))
      assert.equal(scrollerOf(tree).scrollTop, moveOn ? 0 : anchor.offset)
      assert.equal(positions.at(-1)?.offset, moveOn ? 0 : anchor.offset)
    })
  }
})

test('background Diff preserves an active gutter selection and sends its original fingerprint when staging', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{ id: 'unstaged', header: true, entries: [{ path: 'notes.txt', status: 'M', added: 2 }] }]
    const rows = buildNodeRows(groups)
    const cache = new Map()
    const changes: any[] = []
    const writes: any[] = []
    const mount = (backgroundDiffRevision: any, nextRows = rows, revision = 0) => {
      harness.mountTree(harness.react.createElement(ChangeTree, {
        api, repo: '/repo', rev: null, rows: nextRows, budget: new Map(),
        before: nextRows.length === 0 ? harness.react.createElement('p', { 'data-clean': '' }) : null,
        folds: { 'unstaged|notes.txt': false }, revision, backgroundDiffRevision, cache,
        initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
        onInteractionChange, onStage, control, t, locale: 'en-US',
      }))
    }
    const control: { current: any } = { current: null }
    const onInteractionChange = (active: any) => changes.push(active)
    let finishStage
    const onStage = (target: any) => {
      writes.push(target)
      return new Promise(resolve => { finishStage = resolve })
    }
    let fingerprint = 'before'
    const api = {
      async diff() {
        return {
          kind: 'text', path: 'notes.txt', before: true, after: true, lineStaging: true, fingerprint,
          hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ['+first', '+second'] }],
        }
      },
    }
    mount(0)
    harness.intersections[0].trigger(() => true)
    await harness.settle()
    const tree = harness.document.body.querySelector('.vcs-tree')
    const line = tree!.querySelector('[data-diff-line]')
    const gutter = tree!.querySelectorAll('[data-line-stageable]')
    scrollerOf(tree).scrollTop = 21
    gutter[0].props.onPointerDown({ button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} })
    gutter[1].props.onPointerEnter()
    assert.equal(changes.at(-1), true)

    mount(1)
    await harness.settle()
    assert.equal(tree!.querySelector('[data-diff-line]') === line, true)
    assert.equal(scrollerOf(tree).scrollTop, 21)
    assert.equal(tree!.querySelectorAll('[data-line-selected]').length, 2)

    fingerprint = 'after'
    mount(2)
    await harness.settle()
    harness.dispatchWindow('pointerup', { type: 'pointerup', pointerId: 1 })
    await harness.settle()
    const stage = tree!.querySelector('[data-stage-selection="stage"]')
    assert.ok(stage)
    harness.mouseClick(stage!)
    assert.equal(writes[0].fingerprint, 'before')
    assert.deepEqual(writes[0].lines, [{ hunk: 0, line: 0 }, { hunk: 0, line: 1 }])

    mount(3, [])
    assert.equal(tree!.querySelector('[data-diff-line]') === line, true, 'a clean status preserves the pending staging row')
    assert.ok(tree!.querySelector('[data-clean]') == null)
    assert.equal(changes.at(-1), true)
    finishStage!(false)
    await harness.settle()
    assert.ok(tree!.querySelector('[data-diff-line]') == null)
    assert.ok(tree!.querySelector('[data-clean]'))
    assert.equal(changes.at(-1), false)
  })
})

test('background Diff keeps native text selected and manual refresh discards the buffered comparison', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const rows = buildNodeRows([{ id: 'unstaged', entries: [{ path: 'notes.txt', status: 'M', added: 1 }] }])
    const cache = new Map()
    const control: { current: any } = { current: null }
    let requests = 0
    let content = '+before'
    let resolveDiff
    const api = {
      diff() {
        requests += 1
        return new Promise(resolve => {
          resolveDiff = () => resolve({
            kind: 'text', path: 'notes.txt', before: true, after: true,
            hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [content] }],
          })
        })
      },
    }
    const mount = (backgroundDiffRevision: any, revision: any) => harness.mountTree(harness.react.createElement(ChangeTree, {
      api, repo: '/repo', rev: null, rows, budget: new Map(), folds: { 'unstaged|notes.txt': false },
      revision, backgroundDiffRevision, cache, initialAnchor: null,
      onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {}, control, t, locale: 'en-US',
    }))
    mount(0, 0)
    harness.intersections[0].trigger(() => true)
    await harness.settle()
    resolveDiff!()
    await harness.settle()
    const body = harness.document.body.querySelector('.vcs-diff-body')
    const row = () => body!.querySelector('[data-diff-line]')
    let removed = false
    harness.window.getSelection = () => ({
      isCollapsed: removed,
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (element: any) => element === body }),
      removeAllRanges() { removed = true },
    })
    harness.dispatchDocument('selectionchange')
    mount(1, 0)
    await harness.settle()
    content = '+buffered'
    resolveDiff!()
    await harness.settle()
    assert.equal(requests, 2)
    assert.equal(textOf(row()).includes('before'), true)
    assert.equal(removed, false)

    mount(1, 1)
    await harness.settle()
    assert.equal(removed, true)
    assert.equal(textOf(row()).includes('before'), true, 'the manual read did not adopt the old buffered answer')
    content = '+manual'
    resolveDiff!()
    await harness.settle()
    assert.equal(requests, 3)
    assert.equal(textOf(row()).includes('manual'), true)
  })
})

test('ChangeTree measures static row containers rather than sticky-displaced headers', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [
        { path: 'src/a.js', status: 'M', added: 20, deleted: 0 },
        { path: 'src/b.js', status: 'M', added: 5, deleted: 0 },
      ],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const readings: any[] = []

    const api = {
      async diff(_repo: any, target: any) {
        return {
          kind: 'text',
          path: target.path,
          before: true,
          after: true,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+line'] }],
        }
      },
    }

    harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: { 'unstaged|src/a.js': false, 'unstaged|src/b.js': false },
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache: new Map(),
      initialAnchor: null,
      onReading: (value: any) => { readings.push(value) },
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      control,
      t,
      locale: 'en-US',
    }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const groupWrap = treeEl!.querySelector('.vcs-tree-group')
    const groupHead = treeEl!.querySelector('.vcs-tree-group-head')
    const dirWrap = treeEl!.querySelector('.vcs-tree-dir')
    const [fileASection, fileBSection] = treeEl!.querySelectorAll('.vcs-tree-file')
    const [fileAHead] = treeEl!.querySelectorAll('.vcs-tree-file-head')

    // Simulate scrolled layout (`scrollTop = 300`) where sticky headers report
    // stuck `offsetTop` values (300 and 328) while static containers hold true flow positions.
    scrollerOf(treeEl).scrollTop = 300
    groupWrap!.offsetTop = 0
    groupWrap!.offsetParent = treeEl
    groupHead!.offsetTop = 300
    groupHead!.offsetParent = treeEl

    dirWrap!.offsetTop = 28
    dirWrap!.offsetParent = treeEl

    fileASection.offsetTop = 56
    fileASection.offsetParent = treeEl
    fileAHead.parentElement!.offsetTop = 328
    fileAHead.parentElement!.offsetParent = treeEl

    fileBSection.offsetTop = 600
    fileBSection.offsetParent = treeEl

    // Simulate scrolled layout (`scrollTop = 300`): before the fix, stuck
    // headers reported `offsetTop = 300` / `328` so `report()` misread the
    // directory row (`top = 28`) instead of `src/a.js` (`top = 56`), and `{`
    // refused to scroll back to `src/a.js`.
    scrollerOf(treeEl).scrollByUser(300)
    harness.flushFrames()
    assert.deepEqual(readings.at(-1), { key: 'unstaged|src/a.js', offset: 244 })

    control.current!.focusReading()
    harness.keyDown(harness.document.activeElement, '}')
    scrollerOf(treeEl).scrollTop = 300
    harness.keyDown(harness.document.activeElement, '{')
    assert.equal(scrollerOf(treeEl).scrollTop, 28)
  })
})

test('added and untracked rows carry distinct letters and labels', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [
      {
        id: 'staged',
        header: true,
        entries: [{ path: 'added.txt', status: 'A', added: 2, deleted: 0 }],
      },
      {
        id: 'unstaged',
        header: true,
        untrackedAdded: 27,
        entries: [
          { path: 'new.txt', status: 'U', untracked: true, added: 0, deleted: 0 },
          { path: 'notes/', status: 'U', untracked: true, directory: true, added: 0, deleted: 0 },
          { path: 'tracked.txt', status: 'M', added: 3, deleted: 1 },
        ],
      },
    ]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const api = {
      async diff() {
        throw new Error('a folded file requests no diff')
      },
    }

    harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: {},
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache: new Map(),
      initialAnchor: null,
      onReading() {},
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      control,
      t,
      locale: 'en-US',
    }))

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const [addedHead, newHead] = treeEl!.querySelectorAll('.vcs-tree-file-head')
    const [stagedHead, unstagedHead] = treeEl!.querySelectorAll('.vcs-tree-group-head')
    assert.ok(stagedHead.querySelector('.vcs-untracked-stat') == null)
    const untrackedStat = unstagedHead.querySelector('.vcs-untracked-stat')
    const untrackedLabel = t('changes.untrackedLines', { count: '27' })
    assert.equal(untrackedStat!.props.title, untrackedLabel)
    assert.equal(textOf(untrackedStat!.querySelector('[aria-hidden="true"]')), '+27')
    assert.equal(textOf(untrackedStat!.querySelector('.vcs-sr-only')), untrackedLabel)
    assert.deepEqual(
      [...untrackedStat!.parentElement!.children],
      [untrackedStat, unstagedHead.querySelector('.vcs-add'), unstagedHead.querySelector('.vcs-del')],
    )

    const [addedStatus] = addedHead.querySelectorAll('.vcs-status')
    assert.equal(textOf(addedStatus), 'A')
    assert.equal(addedStatus.classList.contains('vcs-status-A'), true, 'A carries the success color')
    assert.equal(addedHead.querySelector('.vcs-sr-only')?.props?.children, 'status.added')
    assert.match(textOf(addedHead), /\+2/u, 'A measured addition states its line counts')

    const [newStatus] = newHead.querySelectorAll('.vcs-status')
    assert.equal(textOf(newStatus), 'U')
    assert.equal(newStatus.classList.contains('vcs-status-untracked'), true, 'the untracked U is neutral')
    assert.equal(newStatus.classList.contains('vcs-status-U'), false, 'the untracked U is not a conflict')
    assert.equal(newHead.querySelector('.vcs-sr-only')?.props?.children, 'status.untracked')
    assert.equal(textOf(newHead), 'Ustatus.untrackednew.txt', 'the row states no line counts')

    const dirHead = treeEl!.querySelector('.vcs-tree-dir-head')
    const [dirStatus] = dirHead!.querySelectorAll('.vcs-status')
    assert.equal(textOf(dirStatus), 'U')
    assert.equal(dirStatus.classList.contains('vcs-status-untracked'), true)
    assert.equal(dirHead!.querySelector('.vcs-sr-only')?.props?.children, 'status.untracked')
  })
})

test('ChangeTree moves by line, jumps between hunk headers with brackets, and steps rows with braces', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [
        { path: 'a.js', status: 'M', added: 2, deleted: 0 },
        { path: 'b.js', status: 'M', added: 1, deleted: 0 },
      ],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const hunk = (line: any) => ({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [line] })
    const api = {
      async diff(_repo: any, target: any) {
        return {
          kind: 'text',
          path: target.path,
          before: true,
          after: true,
          hunks: target.path === 'a.js' ? [hunk('+a1'), hunk('+a2')] : [hunk('+b1')],
        }
      },
    }

    harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: { 'unstaged|a.js': false, 'unstaged|b.js': false },
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache: new Map(),
      initialAnchor: null,
      onReading() {},
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      control,
      t,
      locale: 'en-US',
    }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const groupWrap = treeEl!.querySelector('.vcs-tree-group')
    const [fileASection, fileBSection] = treeEl!.querySelectorAll('.vcs-tree-file')
    const headers = treeEl!.querySelectorAll('[data-diff-hunk-header]')
    const lines = treeEl!.querySelectorAll('[data-diff-stop="line"]')
    assert.equal(headers.length, 3)
    assert.equal(lines.length, 3)

    // Lay out one group row and two file rows in a 500px view under 56px of
    // sticky heads: a.js holds hunks at 100 and 600 with a line under each,
    // b.js one hunk at 944 with its line.
    groupWrap!.offsetTop = 0
    groupWrap!.offsetParent = treeEl
    fileASection.offsetTop = 56
    fileASection.offsetParent = treeEl
    fileBSection.offsetTop = 900
    fileBSection.offsetParent = treeEl
    headers[0].offsetTop = 44
    lines[0].offsetTop = 72
    headers[1].offsetTop = 544
    lines[1].offsetTop = 572
    headers[2].offsetTop = 44
    lines[2].offsetTop = 72

    const fileHeads = treeEl!.querySelectorAll('.vcs-tree-file-head')
    const press = (key: any, extra = {}) => harness.keyDown(harness.document.activeElement, key, extra)

    // `}` reaches the first file row. `j` / `↓` walk the row, its hunk header,
    // and each line, scrolling only when the next stop would leave the view.
    harness.keyDown(treeEl!.querySelector('.vcs-tree-group-head')!, '}')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|a.js')
    assert.equal(scrollerOf(treeEl).scrollTop, 0)
    press('j')
    assert.ok(harness.document.activeElement === headers[0])
    assert.equal(scrollerOf(treeEl).scrollTop, 0, 'a stop already in view does not scroll')
    press('ArrowDown')
    assert.ok(harness.document.activeElement === lines[0])
    assert.equal(scrollerOf(treeEl).scrollTop, 0)
    press('j')
    assert.ok(harness.document.activeElement === headers[1])
    assert.equal(scrollerOf(treeEl).scrollTop, 128, 'a stop below the view scrolls just far enough to show it')
    press('k')
    assert.ok(harness.document.activeElement === lines[0])
    assert.equal(scrollerOf(treeEl).scrollTop, 72, 'a stop under the sticky heads scrolls just below them')

    // Caps Lock keeps the line stride: only Shift picks the page stride.
    press('J')
    assert.ok(harness.document.activeElement === headers[1])
    press('K')
    assert.ok(harness.document.activeElement === lines[0])

    // `]` / `[` jump between hunk headers, putting each right below the sticky
    // heads, and cross into the next file.
    press(']')
    assert.ok(harness.document.activeElement === headers[1])
    assert.equal(scrollerOf(treeEl).scrollTop, 544)
    press('[')
    assert.ok(harness.document.activeElement === headers[0])
    assert.equal(scrollerOf(treeEl).scrollTop, 44)
    press(']')
    assert.ok(harness.document.activeElement === headers[1])
    press(']')
    assert.ok(harness.document.activeElement === headers[2])
    assert.equal(scrollerOf(treeEl).scrollTop, 888)
    assert.equal(fileHeads[1].attributes.get('aria-current'), 'location')
    assert.equal(press(']').prevented, true, 'the last hunk header holds the cursor')
    assert.ok(harness.document.activeElement === headers[2])

    // Inside a hunk, `[` first returns to that hunk's header, then reaches the previous one.
    press('j')
    assert.ok(harness.document.activeElement === lines[2])
    press('[')
    assert.ok(harness.document.activeElement === headers[2])
    press('[')
    assert.ok(harness.document.activeElement === headers[1])
    assert.equal(scrollerOf(treeEl).scrollTop, 544)

    // Shift with left or right is no stride, as with `H` and `L`.
    assert.equal(press('ArrowRight', { shiftKey: true }).prevented, false)
    assert.ok(harness.document.activeElement === headers[1])

    // Braces skip the hunk and line levels and move one tree row.
    press('}')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|b.js')
    assert.equal(scrollerOf(treeEl).scrollTop, 872)
    press('{')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|a.js')
    assert.equal(scrollerOf(treeEl).scrollTop, 28)

    // The line list crosses file boundaries: past a file's last line is the
    // next file row, set under the sticky heads, and then that file's stops.
    press('j')
    press('j')
    press('j')
    press('j')
    assert.ok(harness.document.activeElement === lines[1])
    press('j')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|b.js')
    assert.equal(scrollerOf(treeEl).scrollTop, 872)
    assert.equal(fileHeads[1].attributes.get('aria-current'), 'location')
    press('j')
    assert.ok(harness.document.activeElement === headers[2])
    assert.equal(scrollerOf(treeEl).scrollTop, 872)

    // Clicking a hunk header or a line adopts it as the same stop; the next
    // key continues from there rather than from the previous file.
    treeEl!.props.onClick({ target: headers[0], currentTarget: treeEl })
    assert.ok(harness.document.activeElement === headers[0])
    press('j')
    assert.ok(harness.document.activeElement === lines[0])
    treeEl!.props.onClick({ target: lines[1], currentTarget: treeEl })
    assert.ok(harness.document.activeElement === lines[1])
    press('k')
    assert.ok(harness.document.activeElement === headers[1])
  })
})

test('ChangeTree pages with J, K, Shift with the arrows, and the paging keys, keeping the cursor in place on screen', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [{ path: 'a.js', status: 'M', added: 40, deleted: 0 }, { path: 'b.js', status: 'M', added: 1, deleted: 0 }],
    }]
    const long = Array.from({ length: 40 }, (_, at) => `+l${at + 1}`)
    harness.mountTree(harness.react.createElement(ChangeTree, {
      api: { async diff(_repo: any, target: any) {
        return {
          kind: 'text', path: target.path, before: true, after: true,
          hunks: [target.path === 'a.js'
            ? { oldStart: 1, oldLines: 0, newStart: 1, newLines: 40, lines: long }
            : { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+b1'] }],
        }
      } },
      repo: '/repo', rev: null, rows: buildNodeRows(groups), budget: budgetFolds(streamSections(groups, {}, null)),
      folds: { 'unstaged|a.js': false, 'unstaged|b.js': false }, split: false, wrap: false, diffStyle: 'auto', revision: 0,
      cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
      control: { current: null }, t, locale: 'en-US',
    }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    // A 500px view under 56px of sticky heads, so one page is 500 - 2 × 28 = 444px.
    // a.js draws its header at 100 and forty 28px lines from 128; b.js starts at 1300.
    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const groupWrap = treeEl!.querySelector('.vcs-tree-group')
    const [fileA, fileB] = treeEl!.querySelectorAll('.vcs-tree-file')
    const headers = treeEl!.querySelectorAll('[data-diff-hunk-header]')
    const lines = treeEl!.querySelectorAll('[data-diff-stop="line"]')
    assert.equal(lines.length, 41)
    groupWrap!.offsetParent = treeEl
    fileA.offsetTop = 56
    fileA.offsetParent = treeEl
    fileB.offsetTop = 1300
    fileB.offsetParent = treeEl
    headers[0].offsetTop = 44
    lines.slice(0, 40).forEach((line, at) => { line.offsetTop = 72 + 28 * at })
    headers[1].offsetTop = 44
    lines[40].offsetTop = 72
    treeEl!.offsetHeight = 1500
    const active = () => harness.document.activeElement
    const press = (key: any, extra = {}) => harness.keyDown(active(), key, extra)

    harness.keyDown(treeEl!.querySelector('.vcs-tree-group-head')!, '}')
    press('j')
    press('j')
    assert.ok(active() === lines[0])
    assert.equal(scrollerOf(treeEl).scrollTop, 0)

    // The view scrolls a page and the cursor moves as far, to the line now in its place.
    press('J', { shiftKey: true })
    assert.ok(active() === lines[15])
    assert.equal(scrollerOf(treeEl).scrollTop, 444)
    press('K', { shiftKey: true })
    assert.ok(active() === lines[0], 'K returns to the line J left')
    assert.equal(scrollerOf(treeEl).scrollTop, 0)
    press('PageDown')
    assert.ok(active() === lines[15])
    press('ArrowDown', { shiftKey: true })
    assert.ok(active() === lines[30])
    assert.equal(scrollerOf(treeEl).scrollTop, 888)

    // Where the view cannot scroll further, the cursor goes the rest of the way.
    press('J', { shiftKey: true })
    assert.ok(active() === lines[40], 'the page crosses into the next file')
    assert.equal(scrollerOf(treeEl).scrollTop, 1000)
    assert.equal(press('J', { shiftKey: true }).prevented, true)
    assert.ok(active() === lines[40], 'the last stop holds the cursor')
    press('PageUp')
    assert.ok(active() === lines[29])
    assert.equal(scrollerOf(treeEl).scrollTop, 556)
    press('ArrowUp', { shiftKey: true })
    press('K', { shiftKey: true })
    assert.ok(active() === headers[0])
    assert.equal(scrollerOf(treeEl).scrollTop, 0)
    press('K', { shiftKey: true })
    assert.ok(active() === treeEl!.querySelector('.vcs-tree-group-head'), 'the top page reaches the first row')
    assert.equal(scrollerOf(treeEl).scrollTop, 0)
  })
})

test('ChangeTree leaves the cursor in place while a wheel scroll keeps it in view, and moves it only to the edge it would leave', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{ id: 'unstaged', header: true, entries: [{ path: 'a.js', status: 'M', added: 40, deleted: 0 }] }]
    const long = Array.from({ length: 40 }, (_, at) => `+l${at + 1}`)
    let cursorInView = true
    const render = () => harness.mountTree(harness.react.createElement(ChangeTree, {
      api: { async diff(_repo: any, target: any) {
        return {
          kind: 'text', path: target.path, before: true, after: true,
          hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 40, lines: long }],
        }
      } },
      repo: '/repo', rev: null, rows: buildNodeRows(groups), budget: budgetFolds(streamSections(groups, {}, null)),
      folds: { 'unstaged|a.js': false }, split: false, wrap: false, diffStyle: 'auto', cursorInView, revision: 0,
      cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
      control: { current: null }, t, locale: 'en-US',
    }))
    render()
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    // A 500px view under 56px of sticky heads; a.js draws its header at 100
    // and forty 28px lines from 128.
    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const groupWrap = treeEl!.querySelector('.vcs-tree-group')
    const fileA = treeEl!.querySelector('.vcs-tree-file')
    const lines = treeEl!.querySelectorAll('[data-diff-stop="line"]')
    groupWrap!.offsetParent = treeEl
    fileA!.offsetTop = 56
    fileA!.offsetParent = treeEl
    treeEl!.querySelector('[data-diff-hunk-header]')!.offsetTop = 44
    lines.forEach((line, at) => { line.offsetTop = 72 + 28 * at })
    treeEl!.offsetHeight = 1300
    const active = () => harness.document.activeElement
    const press = (key: any) => harness.keyDown(active(), key)
    const wheel = (scrollTop: any) => {
      scrollerOf(treeEl).scrollByUser(scrollTop)
      harness.flushFrames()
    }

    harness.keyDown(treeEl!.querySelector('.vcs-tree-group-head')!, '}')
    press('j')
    press('j')
    assert.ok(active() === lines[0])

    // Rejected: a scroll that leaves the line in view leaves the cursor on it.
    wheel(50)
    assert.ok(active() === lines[0], 'the line at 128 is still below the sticky heads at 106')

    // Scrolled past the top, the cursor goes to the first line below the sticky heads.
    wheel(100)
    assert.ok(active() === lines[1], 'the view reads from 156')
    wheel(300)
    assert.ok(active() === lines[9], 'the first line at or below 356')

    // Scrolled past the bottom, it goes to the last line wholly in view.
    for (let step = 0; step < 11; step += 1) press('j')
    assert.ok(active() === lines[20])
    assert.equal(scrollerOf(treeEl).scrollTop, 300, 'a line in view moves the cursor without a scroll')
    wheel(100)
    assert.ok(active() === lines[15], 'the last line ending above 600')

    // With the setting off a scroll never moves the cursor, and the next key brings the view back.
    cursorInView = false
    render()
    await harness.settle()
    wheel(1000)
    assert.ok(active() === lines[15])
    press('j')
    assert.ok(active() === lines[16])
    assert.equal(scrollerOf(treeEl).scrollTop, 520, 'the line at 576 shows right below the sticky heads')
  })
})

test('ChangeTree reads gap rows as stops beside hunk headers and expands one with Enter', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{ id: 'unstaged', header: true, entries: [{ path: 'a.js', status: 'M', added: 1, deleted: 1 }] }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const oid = 'a'.repeat(40)
    const text = Array.from({ length: 60 }, (_, at) => (at === 29 ? 'new' : `l${at + 1}`)).join('\n') + '\n'
    const reads: any[] = []
    const api = {
      async diff(_repo: any, target: any) {
        return {
          kind: 'text', path: target.path, before: true, after: true, newOid: oid, lineStaging: true, fingerprint: 'fp',
          hunks: [{ oldStart: 27, oldLines: 7, newStart: 27, newLines: 7, lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'] }],
        }
      },
      async file(_repo: any, target: any) {
        reads.push(target)
        return { kind: 'text', path: target.path, text, lines: 60, oid }
      },
    }
    const staged: any[] = []
    const expanded: any[] = []
    let context = {}
    const render = () => harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: { 'unstaged|a.js': false },
      context,
      canReadContent: true,
      onSetContext(key: any, ranges: any) {
        expanded.push([key, ranges])
        context = { ...context, [key]: ranges }
      },
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache: new Map(),
      initialAnchor: null,
      onReading() {},
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      onStage: async (target: any) => { staged.push({ target }); return true },
      stageDisabled: false,
      control,
      t,
      locale: 'en-US',
    }))
    render()
    harness.intersections[0].trigger(() => true)
    await harness.settle()
    assert.deepEqual(reads, [{ scope: 'worktree', path: 'a.js' }], 'an unstaged change is filled from the working tree')

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const [firstGap, lastGap] = treeEl!.querySelectorAll('[data-diff-gap]')
    const header = treeEl!.querySelector('[data-diff-hunk-header]')
    assert.notEqual(lastGap, undefined, 'the full text proves the gap after the last hunk')
    treeEl!.querySelector('.vcs-tree-group')!.offsetTop = 0
    treeEl!.querySelector('.vcs-tree-file')!.offsetTop = 28
    firstGap.offsetTop = 44
    header!.offsetTop = 100
    lastGap.offsetTop = 300

    harness.keyDown(treeEl!.querySelector('.vcs-tree-group-head')!, '}')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|a.js')
    harness.keyDown(harness.document.activeElement, 'j')
    assert.ok(harness.document.activeElement === firstGap)
    assert.equal(harness.keyDown(firstGap, 's').prevented, false, 'a gap row stages nothing')
    harness.keyDown(harness.document.activeElement, 'j')
    assert.ok(harness.document.activeElement === header)
    assert.equal(harness.keyDown(header!, ']').prevented, true)
    assert.ok(harness.document.activeElement === header, 'J skips the gap after the only hunk')

    // A hunk write names the hunk, not the stop: the header is the second stop
    // but the first hunk, and the cursor stays on it after the write.
    harness.keyDown(header!, 's')
    await harness.settle()
    assert.equal(staged.length, 1)
    assert.deepEqual(staged[0].target.lines.map((line: any) => line.hunk), [0, 0])
    // Each of the hunk's eight lines is a stop, context lines included; `]`
    // skips gap rows, so the gap after the last hunk is reached line by line.
    const press = (key: any) => harness.keyDown(harness.document.activeElement, key)
    for (let line = 0; line < 8; line += 1) {
      press('j')
      assert.equal(harness.document.activeElement?.attributes?.get('data-diff-stop'), 'line')
    }
    assert.equal(harness.document.activeElement?.attributes?.get('data-diff-new'), '33')
    press('j')
    assert.ok(harness.document.activeElement === lastGap)

    // Enter expands the whole run; focus keeps the stop index, now the first line the run revealed.
    harness.keyDown(lastGap, 'Enter')
    assert.deepEqual(expanded, [['unstaged|a.js', [[34, 60]]]])
    render()
    await harness.settle()
    assert.equal(treeEl!.querySelectorAll('[data-diff-gap]').length, 1)
    assert.equal(treeEl!.querySelectorAll('[data-diff-context]').length, 27)
    assert.equal(harness.document.activeElement?.attributes?.get('data-diff-new'), '34')
  })
})

test('ChangeTree reads a comparison again once when its full text disagrees, then says the file changed', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{ id: 'unstaged', header: true, entries: [{ path: 'a.js', status: 'M', added: 1, deleted: 1 }] }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const hunk = { oldStart: 27, oldLines: 7, newStart: 27, newLines: 7, lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'] }
    const text = Array.from({ length: 60 }, (_, at) => `l${at + 1}`).join('\n') + '\n'
    const mount = async (diffOids: any, fileOid: any) => {
      const diffs: any[] = []
      const api = {
        async diff(_repo: any, target: any) {
          diffs.push(target.path)
          const newOid = diffOids[Math.min(diffs.length, diffOids.length) - 1]
          return { kind: 'text', path: target.path, before: true, after: true, newOid, hunks: [hunk] }
        },
        async file(_repo: any, target: any) {
          return { kind: 'text', path: target.path, text, lines: 60, oid: fileOid }
        },
      }
      harness.mountTree(harness.react.createElement(ChangeTree, {
        api, repo: '/repo', rev: null, rows, budget, folds: { 'unstaged|a.js': false },
        context: {}, canReadContent: true, onSetContext() {},
        split: false, wrap: true, diffStyle: 'auto', revision: 0, cache: new Map(), initialAnchor: null,
        onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {}, control: { current: null }, t, locale: 'en-US',
      }))
      harness.intersections.at(-1)!.trigger(() => true)
      await harness.settle()
      await harness.settle()
      return diffs
    }
    const tree = () => harness.document.body.querySelector('.vcs-tree')
    const blocked = () => [...tree()!.querySelectorAll('[data-gap-blocked]')].map(node => node.attributes.get('data-gap-blocked'))

    // The working tree changed between the two reads; the second comparison agrees with it.
    const settled = await mount(['a'.repeat(40), 'b'.repeat(40)], 'b'.repeat(40))
    assert.deepEqual(settled, ['a.js', 'a.js'], 'the comparison is read again, past its cache')
    assert.deepEqual(blocked(), [])
    assert.equal(tree()!.querySelectorAll('[data-gap-action]').length > 0, true)
    harness.unmount()

    // A second disagreement stops there.
    const changed = await mount(['a'.repeat(40)], 'c'.repeat(40))
    assert.deepEqual(changed, ['a.js', 'a.js'], 'only one extra read')
    assert.deepEqual(blocked(), ['changed'])
  })
})

test('ChangeTree explains why separate staged and unstaged comparisons of one row keep their gaps', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const side = { path: 'a.js', status: 'M', added: 1, deleted: 1 }
    const groups = [{
      id: 'merged',
      header: true,
      entries: [{ ...side, added: 2, deleted: 2, partiallyStaged: true, sources: { staged: side, unstaged: side } }],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const hunk = { oldStart: 27, oldLines: 7, newStart: 27, newLines: 7, lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'] }
    const reads: any[] = []
    const api = {
      async diff(_repo: any, target: any) {
        // Different index versions keep the two comparisons apart.
        return { kind: 'text', path: target.path, before: true, after: true, newOid: 'a'.repeat(40), indexOid: target.scope, hunks: [hunk] }
      },
      async file(_repo: any, target: any) { reads.push(target); return { kind: 'missing', path: target.path } },
    }
    harness.mountTree(harness.react.createElement(ChangeTree, {
      api, repo: '/repo', rev: null, rows, budget, folds: { 'merged|a.js': false },
      context: {}, canReadContent: true, onSetContext() {},
      split: false, wrap: true, diffStyle: 'auto', revision: 0, cache: new Map(), initialAnchor: null,
      onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {}, control: { current: null }, t, locale: 'en-US',
    }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()
    const tree = harness.document.body.querySelector('.vcs-tree')
    assert.equal(tree!.querySelectorAll('.vcs-diff-source').length, 2)
    const reasons = [...tree!.querySelectorAll('[data-gap-blocked]')].map(node => node.attributes.get('data-gap-blocked'))
    assert.deepEqual(reasons, ['separate', 'separate'])
    assert.equal(tree!.querySelectorAll('[data-gap-action]').length, 0)
    assert.deepEqual(reads, [], 'no full text is read for comparisons it could not fill')
  })
})

test('ChangeTree reads files whole on request, within the node budget', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    // b.js states enough changed lines that reading both files whole would pass the node budget.
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [{ path: 'a.js', status: 'M', added: 1, deleted: 1 }, { path: 'b.js', status: 'M', added: 10_000, deleted: 9_900 }],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const oid = 'd'.repeat(40)
    const text = Array.from({ length: 60 }, (_, at) => (at === 29 ? 'new' : `l${at + 1}`)).join('\n') + '\n'
    const hunk = { oldStart: 27, oldLines: 7, newStart: 27, newLines: 7, lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'] }
    const api = {
      async diff(_repo: any, target: any) {
        return { kind: 'text', path: target.path, before: true, after: true, newOid: oid, hunks: [hunk] }
      },
      async file(_repo: any, target: any) { return { kind: 'text', path: target.path, text, lines: 60, oid } },
    }
    const render = (wholeFile: any, folds = { 'unstaged|a.js': false, 'unstaged|b.js': false }) => harness.mountTree(harness.react.createElement(ChangeTree, {
      api, repo: '/whole', rev: null, rows, budget, folds,
      context: {}, canReadContent: true, onSetContext() {}, wholeFile,
      split: false, wrap: true, diffStyle: 'auto', revision: 0, cache: new Map(), initialAnchor: null,
      onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {}, control: { current: null }, t, locale: 'en-US',
    }))
    const file = (key: any) => harness.document.body.querySelectorAll('.vcs-tree-file').find(section => section.attributes.get('data-file-key') === key)
    const count = (key: any, selector: any) => file(key)!.querySelectorAll(selector).length

    render(false)
    harness.intersections.at(-1)!.trigger(() => true)
    await harness.settle()
    await harness.settle()
    assert.equal(count('unstaged|a.js', '[data-diff-gap]'), 2, 'files show only their changes by default')

    // b.js passes the node budget, so its hunks render alone.
    render(true)
    await harness.settle()
    assert.equal(count('unstaged|a.js', '[data-diff-gap]'), 0)
    assert.equal(count('unstaged|a.js', '[data-diff-context]'), 53)
    assert.equal(count('unstaged|b.js', '[data-diff-gap]'), 2)
    assert.equal(count('unstaged|b.js', '[data-diff-whole-limit]'), 1)

    // Folding the file above frees the budget for it.
    render(true, { 'unstaged|a.js': true, 'unstaged|b.js': false })
    await harness.settle()
    assert.equal(count('unstaged|b.js', '[data-diff-gap]'), 0)
    assert.equal(count('unstaged|b.js', '[data-diff-whole-limit]'), 0)
  })
})

test('ChangeTree keeps the line being read in place when files turn whole', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{ id: 'unstaged', header: false, entries: [{ path: 'a.js', status: 'M', added: 1, deleted: 1 }] }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const oid = 'e'.repeat(40)
    const text = Array.from({ length: 60 }, (_, at) => (at === 29 ? 'new' : `l${at + 1}`)).join('\n') + '\n'
    const hunk = { oldStart: 27, oldLines: 7, newStart: 27, newLines: 7, lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'] }
    const api = {
      async diff(_repo: any, target: any) { return { kind: 'text', path: target.path, before: true, after: true, newOid: oid, hunks: [hunk] } },
      async file(_repo: any, target: any) { return { kind: 'text', path: target.path, text, lines: 60, oid } },
    }
    let wholeFile = false
    const control: { current: any } = { current: null }
    const render = () => harness.mountTree(harness.react.createElement(ChangeTree, {
      api, repo: '/anchor', rev: null, rows, budget, folds: { 'unstaged|a.js': false },
      context: {}, canReadContent: true, onSetContext() {},
      wholeFile,
      split: false, wrap: true, diffStyle: 'auto', revision: 0, cache: new Map(), initialAnchor: null,
      onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {}, control, t, locale: 'en-US',
    }))
    render()
    harness.intersections.at(-1)!.trigger(() => true)
    await harness.settle()
    await harness.settle()

    // Lay out a viewport with the added line 300 px below its top; 26
    // unchanged lines of 22 px appear above it once the file reads whole.
    const tree = harness.document.body.querySelector('.vcs-tree')
    scrollerOf(tree).scrollTop = 1000
    scrollerOf(tree).getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, left: 0, width: 1000 })
    tree!.offsetHeight = 4000
    const body = harness.document.body.querySelector('.vcs-tree-file-body')
    body!.getBoundingClientRect = () => ({ top: -100, bottom: 2000, height: 2100, left: 0, width: 1000 })
    const added = body!.querySelector('[data-diff-line="add"]')
    let grown = 0
    added!.getBoundingClientRect = () => {
      const top = 300 + grown - (scrollerOf(tree).scrollTop - 1000)
      return { top, bottom: top + 22, height: 22, left: 0, width: 1000 }
    }
    control.current!.preserveLine(() => {
      wholeFile = true
      grown = 26 * 22
      render()
    })
    await harness.settle()
    assert.equal(body!.querySelectorAll('[data-diff-context]').length, 53)
    assert.ok(body!.querySelector('[data-diff-line="add"]') === added, 'the added line keeps its element')
    assert.equal(scrollerOf(tree).scrollTop, 1000 + 26 * 22, 'the tree scrolls by what appeared above the line')
    assert.equal(added!.getBoundingClientRect().top, 300)

    // Rejected: a render that keeps the choice moves nothing.
    scrollerOf(tree).scrollTop = 1200
    render()
    await harness.settle()
    assert.equal(scrollerOf(tree).scrollTop, 1200)
  })
})

/** A stageable working tree of three open files, each with one hunk that leaves gaps above and below it. */
function openCards({ added = [1, 1, 1] } = {}) {
  const entries = ['a.js', 'b.js', 'c.js'].map((path, at) => ({ path, status: 'M', added: added[at], deleted: 1 }))
  const groups = [{ id: 'unstaged', header: true, entries }]
  const oid = 'f'.repeat(40)
  const text = Array.from({ length: 60 }, (_, at) => (at === 29 ? 'new' : `l${at + 1}`)).join('\n') + '\n'
  const hunk = { oldStart: 27, oldLines: 7, newStart: 27, newLines: 7, lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'] }
  const reads: string[] = []
  return {
    reads,
    props: {
      api: {
        async diff(_repo: any, target: any) {
          reads.push(target.path)
          return {
            kind: 'text', path: target.path, before: true, after: true, newOid: oid,
            lineStaging: true, fingerprint: 'e'.repeat(64), hunks: [hunk],
          }
        },
        async file(_repo: any, target: any) { return { kind: 'text', path: target.path, text, lines: 60, oid } },
      },
      repo: '/cards', rev: null, rows: buildNodeRows(groups), budget: budgetFolds(streamSections(groups, {}, null)),
      folds: Object.fromEntries(entries.map(entry => [`unstaged|${entry.path}`, false])),
      context: {}, canReadContent: true, onSetContext() {}, wholeFile: false,
      split: false, wrap: true, diffStyle: 'auto', revision: 0, cache: new Map(), initialAnchor: null,
      onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {}, onStage: async (_target?: any) => true,
      partiallyStaged: new Set<string>(), stageDisabled: false, control: { current: null as any }, t, locale: 'en-US',
    },
  }
}

test('ChangeTree renders only the cards and rows concerned as files load and the cursor moves', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const { reads, props } = openCards()
    harness.mountTree(harness.react.createElement(ChangeTree, props))
    await harness.settle()
    const tree = harness.document.body.querySelector('.vcs-tree')
    const card = (key: any) => tree!.querySelector(`[data-file-key="${key}"]`)
    const count = (selector: any) => ['a', 'b', 'c'].map(name => card(`unstaged|${name}.js`)!.querySelectorAll(selector).length)
    const takeRuns = harness.recordRuns()
    /** The rows whose part of the tree ran, by component. */
    const ran = () => {
      const runs = takeRuns()
      const keys = (component: any) => [...new Set(runs.filter(run => run.component === component).map(run => run.props.fileKey ?? run.props.rowKey))]
      return { tree: runs.filter(run => run.component === 'ChangeTree').length, cards: keys('FileBody'), rows: keys('RowButton') }
    }

    // One file comes near: its comparison and full text load.
    assert.deepEqual(count('.vcs-diff-skeleton'), [0, 0, 0], 'a file far from the viewport only keeps its place')
    harness.intersections[0].trigger(element => element === card('unstaged|b.js'))
    assert.deepEqual(count('.vcs-diff-skeleton'), [0, 1, 0])
    await harness.settle()
    await harness.settle()
    assert.deepEqual(reads, ['b.js'])
    assert.deepEqual(count('[data-diff-hunk-header]'), [0, 1, 0])
    assert.deepEqual(ran(), { tree: 0, cards: ['unstaged|b.js'], rows: [] })

    // The cursor steps onto a row, which also becomes the row being read. Without a layout that was the last row.
    const marks = () => tree!.querySelectorAll('.vcs-tree-row').map(row => [row.dataset.rowKey, row.props.tabIndex, row.props['aria-current']])
    assert.deepEqual(marks(), [
      ['unstaged|', 0, undefined], ['unstaged|a.js', -1, undefined], ['unstaged|b.js', -1, undefined], ['unstaged|c.js', -1, 'location'],
    ])
    harness.keyDown(tree!.querySelector('[data-row-key="unstaged|"]')!, '}')
    assert.deepEqual(marks(), [
      ['unstaged|', -1, undefined], ['unstaged|a.js', 0, 'location'], ['unstaged|b.js', -1, undefined], ['unstaged|c.js', -1, undefined],
    ])
    const { rows, ...others } = ran()
    assert.deepEqual(others, { tree: 0, cards: [] })
    assert.deepEqual(rows.sort(), ['unstaged|', 'unstaged|a.js', 'unstaged|c.js'])

    // A tree that renders for reasons of its own leaves its cards alone.
    harness.mountTree(harness.react.createElement(ChangeTree, { ...props, onLeave() {} }))
    const { tree: treeRuns, cards } = ran()
    assert.equal(treeRuns, 1)
    assert.deepEqual(cards, [])
  })
})

test('ChangeTree turns a file back to its changes once loading shows that the line budget is spent', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const { props } = openCards({ added: [1, 19_900, 1] })
    harness.mountTree(harness.react.createElement(ChangeTree, { ...props, wholeFile: true }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()
    await harness.settle()
    const limited = harness.document.body.querySelectorAll('.vcs-tree-file')
      .filter(card => card.querySelector('[data-diff-whole-limit]') !== null).map(card => card.dataset.fileKey)
    assert.deepEqual(limited, ['unstaged|b.js', 'unstaged|c.js'])
  })
})

test('ChangeTree keeps its Tab stop on the same row as rows arrive above it, and in the same place once the row is gone', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const { props } = openCards()
    const show = (...paths: string[]) => harness.mountTree(harness.react.createElement(ChangeTree, {
      ...props, rows: buildNodeRows([{ id: 'unstaged', header: true, entries: paths.map(path => ({ path, status: 'M' })) }]),
    }))
    const tabStops = () => harness.document.body.querySelectorAll('.vcs-tree-row')
      .filter(row => row.props.tabIndex === 0).map(row => row.dataset.rowKey)
    show('a.js', 'b.js', 'c.js')
    harness.mouseClick(harness.document.body.querySelector('[data-row-key="unstaged|b.js"]')!)
    assert.deepEqual(tabStops(), ['unstaged|b.js'])
    show('0.js', 'a.js', 'b.js', 'c.js')
    assert.deepEqual(tabStops(), ['unstaged|b.js'])
    show('0.js', 'a.js', 'c.js')
    assert.deepEqual(tabStops(), ['unstaged|c.js'])
  })
})

test('clicking a directory puts the cursor on it although the same click changes the rows', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const { props } = openCards()
    const groups = [{ id: 'unstaged', header: true, entries: ['docs/a.md', 'src/b.js', 'src/c.js'].map(path => ({ path, status: 'M' })) }]
    const Panel = () => {
      const [collapsed, setCollapsed] = harness.react.useState({})
      return harness.react.createElement(ChangeTree, {
        ...props, folds: {}, rows: buildNodeRows(groups, { collapsed }),
        onToggleRow(row: any, expanded: any) { setCollapsed({ [row.key]: !expanded }) },
      })
    }
    harness.mountTree(harness.react.createElement(Panel, {}))
    const head = (key: any) => harness.document.body.querySelector(`[data-row-key="${key}"]`)
    harness.mouseClick(head('unstaged|src/c.js')!)
    harness.mouseClick(head('unstaged|docs')!)
    assert.ok((head('unstaged|docs/a.md')) == null, 'the click folds the directory')
    assert.equal(head('unstaged|docs')!.props.tabIndex, 0)
    harness.keyDown(harness.document.activeElement, '}')
    assert.ok(harness.document.activeElement === (head('unstaged|src')), 'the next row is the one below the directory')
  })
})

test('a write from inside a card uses the rows drawn last and follows its file into the other group', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const { props } = openCards()
    const body = harness.document.body
    const show = (revision: number, onStage: any, { staged = [], unstaged }: { staged?: string[]; unstaged: string[] }) => {
      const side = (id: any, paths: any) => (paths.length === 0 ? [] : [{ id, header: true, entries: paths.map((path: any) => ({ path, status: 'M' })) }])
      const rows = buildNodeRows([...side('staged', staged), ...side('unstaged', unstaged)])
      harness.mountTree(harness.react.createElement(ChangeTree, { ...props, revision, onStage, rows }))
    }
    show(0, async () => { throw new Error('the first writer is out of date') }, { unstaged: ['a.js', 'b.js', 'c.js'] })
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    const writes: any[] = []
    const write = async (target: any) => { writes.push(target); return true }
    show(0, write, { unstaged: ['0.js', 'a.js', 'b.js', 'c.js'] })
    harness.mouseClick(body.querySelector('[data-file-key="unstaged|b.js"]')!.querySelector('[data-stage-hunk]')!)
    await harness.settle()
    assert.deepEqual(writes.map(({ scope, path }) => [scope, path]), [['unstaged', 'b.js']])
    assert.equal(body.querySelector('[data-row-key="unstaged|b.js"]')!.props.tabIndex, 0, 'the cursor is on the row written from')

    show(1, write, { unstaged: ['0.js', 'a.js', 'b.js', 'c.js'] })
    show(1, write, { staged: ['b.js'], unstaged: ['0.js', 'a.js', 'c.js'] })
    await harness.settle()
    assert.ok(harness.document.activeElement === (body.querySelector('[data-row-key="staged|b.js"]')))
  })
})

test('ChangeTree loads every open file where the browser cannot observe the viewport', async () => {
  await withHarness(async harness => {
    delete (globalThis as any).IntersectionObserver
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const { reads, props } = openCards()
    harness.mountTree(harness.react.createElement(ChangeTree, { ...props, folds: { ...props.folds, 'unstaged|b.js': true } }))
    await harness.settle()
    assert.deepEqual(reads, ['a.js', 'c.js'])
  })
})

test('ChangeTree focuses a closed next file at the end of a diff', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [
        { path: 'a.js', status: 'M', added: 1, deleted: 0 },
        { path: 'b.js', status: 'M', added: 1, deleted: 0 },
      ],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const api = {
      async diff(_repo: any, target: any) {
        return {
          kind: 'text',
          path: target.path,
          before: true,
          after: true,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+a'] }],
        }
      },
    }

    harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: { 'unstaged|a.js': false },
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache: new Map(),
      initialAnchor: null,
      onReading() {},
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      control,
      t,
      locale: 'en-US',
    }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const groupWrap = treeEl!.querySelector('.vcs-tree-group')
    const [fileASection, fileBSection] = treeEl!.querySelectorAll('.vcs-tree-file')
    const headers = treeEl!.querySelectorAll('[data-diff-hunk-header]')
    assert.equal(headers.length, 1)
    groupWrap!.offsetTop = 0
    groupWrap!.offsetParent = treeEl
    fileASection.offsetTop = 56
    fileASection.offsetParent = treeEl
    fileBSection.offsetTop = 600
    fileBSection.offsetParent = treeEl
    headers[0].offsetTop = 44
    treeEl!.querySelector('[data-diff-stop="line"]')!.offsetTop = 72

    harness.keyDown(treeEl!.querySelector('.vcs-tree-group-head')!, '}')
    harness.keyDown(harness.document.activeElement, 'j')
    assert.ok(harness.document.activeElement === headers[0])
    assert.equal(scrollerOf(treeEl).scrollTop, 0)
    harness.keyDown(harness.document.activeElement, 'j')
    assert.equal(harness.document.activeElement?.attributes?.get('data-diff-stop'), 'line')
    harness.keyDown(harness.document.activeElement, 'j')

    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|b.js')
    assert.equal(scrollerOf(treeEl).scrollTop, 572)
    assert.equal(treeEl!.querySelectorAll('.vcs-tree-file-head')[1].attributes.get('aria-expanded'), 'false')
  })
})

test('ChangeTree moves from a closed file row into the previous open diff', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [
        { path: 'a.js', status: 'M', added: 2, deleted: 0 },
        { path: 'b.js', status: 'M', added: 1, deleted: 0 },
      ],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const hunk = (line: any) => ({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [line] })
    const api = {
      async diff(_repo: any, target: any) {
        return {
          kind: 'text',
          path: target.path,
          before: true,
          after: true,
          hunks: target.path === 'a.js' ? [hunk('+a1'), hunk('+a2')] : [hunk('+b1')],
        }
      },
    }

    harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: { 'unstaged|a.js': false },
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache: new Map(),
      initialAnchor: null,
      onReading() {},
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      control,
      t,
      locale: 'en-US',
    }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const groupWrap = treeEl!.querySelector('.vcs-tree-group')
    const [fileASection, fileBSection] = treeEl!.querySelectorAll('.vcs-tree-file')
    const headers = treeEl!.querySelectorAll('[data-diff-hunk-header]')
    assert.equal(headers.length, 2)
    groupWrap!.offsetTop = 0
    groupWrap!.offsetParent = treeEl
    fileASection.offsetTop = 56
    fileASection.offsetParent = treeEl
    fileBSection.offsetTop = 600
    fileBSection.offsetParent = treeEl
    headers[0].offsetTop = 44
    headers[1].offsetTop = 244
    const lines = treeEl!.querySelectorAll('[data-diff-stop="line"]')
    lines[0].offsetTop = 72
    lines[1].offsetTop = 272

    const fileHeads = treeEl!.querySelectorAll('.vcs-tree-file-head')

    // Reach the closed b.js row, then move up through either key onto the
    // open diff's last line, which scrolls to just below the sticky heads.
    harness.keyDown(treeEl!.querySelector('.vcs-tree-group-head')!, '}')
    harness.keyDown(harness.document.activeElement, '}')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|b.js')
    assert.equal(scrollerOf(treeEl).scrollTop, 572)

    harness.keyDown(harness.document.activeElement, 'ArrowUp')
    assert.ok(harness.document.activeElement === lines[1])
    assert.equal(scrollerOf(treeEl).scrollTop, 272)
    assert.equal(fileHeads[0].attributes.get('aria-current'), 'location')

    harness.keyDown(harness.document.activeElement, '}')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|b.js')
    harness.keyDown(harness.document.activeElement, 'k')
    assert.ok(harness.document.activeElement === lines[1])
    assert.equal(scrollerOf(treeEl).scrollTop, 272)
    harness.keyDown(harness.document.activeElement, '[')
    assert.ok(harness.document.activeElement === headers[1])
  })
})

test('ChangeTree closes an open file on left before leaving the tree', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [{ path: 'a.js', status: 'M', added: 1, deleted: 0 }],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const toggles: any[] = []
    let leaves = 0
    const api = {
      async diff(_repo: any, target: any) {
        return {
          kind: 'text',
          path: target.path,
          before: true,
          after: true,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+a'] }],
        }
      },
    }

    function Tree() {
      const [folds, setFolds] = harness.react.useState({ 'unstaged|a.js': false })
      return harness.react.createElement(ChangeTree, {
        api,
        repo: '/repo',
        rev: null,
        rows,
        budget,
        folds,
        split: false,
        wrap: false, diffStyle: 'auto',
        revision: 0,
        cache: new Map(),
        initialAnchor: null,
        onReading() {},
        onToggleRow(row: any, expanded: any) {
          toggles.push([row.key, expanded])
          setFolds((previous: any) => ({ ...previous, [row.key]: !expanded }))
        },
        onBulkFold() {},
        onLeave() { leaves += 1 },
        control,
        t,
        locale: 'en-US',
      })
    }

    harness.mountTree(harness.react.createElement(Tree))
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    const fileHead = () => treeEl!.querySelector('.vcs-tree-file-head')
    harness.keyDown(treeEl!.querySelector('.vcs-tree-group-head')!, '}')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|a.js')
    assert.equal(fileHead()!.attributes.get('aria-expanded'), 'true')

    // The first left closes the diff level instead of leaving the tree.
    harness.keyDown(harness.document.activeElement, 'ArrowLeft')
    assert.deepEqual(toggles, [['unstaged|a.js', false]])
    assert.equal(leaves, 0)
    assert.equal(fileHead()!.attributes.get('aria-expanded'), 'false')

    // With the file already closed, the same key leaves the tree.
    harness.keyDown(harness.document.activeElement, 'ArrowLeft')
    assert.equal(leaves, 1)
    assert.deepEqual(toggles, [['unstaged|a.js', false]])

    // Escape remains the immediate way out, even while a file is open.
    harness.keyDown(harness.document.activeElement, 'l')
    assert.equal(fileHead()!.attributes.get('aria-expanded'), 'true')
    harness.keyDown(harness.document.activeElement, 'Escape')
    assert.equal(leaves, 2)
    assert.deepEqual(toggles, [['unstaged|a.js', false], ['unstaged|a.js', true]])
  })
})

test('RepoAtelier lands keyboard focus on the timeline and completes deferred detail entry when commit files finish loading', async () => {
  for (const width of [1000, 620]) {
    await withHarness({ width }, async harness => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      const sha1 = 'a'.repeat(40)
      const sha2 = 'b'.repeat(40)
      let resolveCommit2 = null

      const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const parsed = new URL(url, 'http://127.0.0.1')
        if (parsed.pathname === '/api/vcs.repositories') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                cwd: '/repo',
                truncated: false,
                repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
              }
            },
          }
        }
        if (parsed.pathname === '/api/vcs.status') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                repo: { path: '/repo', name: 'repo' },
                vcs: 'git',
                capabilities: GIT_CAPABILITIES,
                defaultNode: sha1,
                branch: { name: 'main', oid: sha1, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
                groups: { staged: [], unstaged: [], untracked: [] },
                total: 0,
                truncated: false,
              }
            },
          }
        }
        if (parsed.pathname === '/api/vcs.log') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                truncated: false,
                nextSkip: null,
                commits: [
                  { sha: sha1, parents: [sha2], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'latest' },
                  { sha: sha2, parents: [], refs: [], author: 'Ada', authorTime: 1_699_000_000_000, subject: 'initial' },
                ],
              }
            },
          }
        }
        if (parsed.pathname === '/api/vcs.commit') {
          const sha = parsed.searchParams.get('sha')
          if (sha === sha2) {
            await new Promise(resolve => { resolveCommit2 = resolve })
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                truncated: false,
                commit: {
                  sha,
                  parents: sha === sha1 ? [sha2] : [],
                  refs: [],
                  author: 'Ada',
                  authorTime: 1_700_000_000_000,
                  committer: 'Ada',
                  committerTime: 1_700_000_000_000,
                  subject: sha === sha1 ? 'latest' : 'initial',
                  message: '',
                  files: [{ path: 'src/app.js', status: 'M', added: 2, deleted: 1 }],
                },
              }
            },
          }
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { kind: 'text', path: 'src/app.js', before: true, after: true, hunks: [] }
          },
        }
      }) as typeof fetch

      const savedFetch = globalThis.fetch
      globalThis.fetch = fetchImpl
      try {
        harness.mount(harness.react.createElement(RepoAtelier, {
          scopeId: `session-kbd-${width}`,
          t,
          locale: 'en-US',
          focusRequest: 1,
        }))
        await harness.settle()

        // Clean working tree defaults to HEAD (timeline index 1), and focus followed it.
        assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

        // Step down (`j`) onto sha2 and immediately press `→` (`ArrowRight`)
        // before sha2's files arrive (in wide layout commit starts on `j`; in
        // narrow layout DetailPane mounts on `ArrowRight`).
        harness.keyDown(harness.document.activeElement, 'j')
        await harness.settle()
        harness.keyDown(harness.document.activeElement, 'ArrowRight')
        await harness.settle()
        assert.notEqual(resolveCommit2, null, 'sha2 commit request is still pending')
        // While the commit is on its way, the step says what the history already
        // knows and draws the outline of the files: one named status region, no spinner sentence.
        assert.ok(harness.document.body.querySelector('.vcs-node-facts') != null)
        const files = harness.document.body.querySelector('.vcs-tree-skeleton')
        assert.ok(files != null, 'the commit files draw tree rows while loading')
        assert.equal(files!.attributes.get('role'), 'status')
        assert.equal(files!.attributes.get('aria-busy'), 'true')
        assert.ok(harness.document.body.querySelector('.vcs-spinner') == null)
        if (width < 760) {
          const root = harness.document.body.querySelector('.vcs-root')
          assert.equal(root!.contains(harness.document.activeElement), true, 'narrow view keeps focus inside the panel while loading')
        }

        // Once sha2's commit detail finishes, focus lands inside ChangeTree.
        resolveCommit2!()
        await harness.settle()
        assert.match(harness.document.activeElement?.dataset?.rowKey ?? '', /^commit\|src/u)
        assert.ok(harness.document.body.querySelector('.vcs-meta-skeleton') == null, 'the outline gives way to the facts')
        assert.ok(harness.document.body.querySelector('.vcs-tree-skeleton') == null)
      } finally {
        globalThis.fetch = savedFetch
      }
    })
  }
})

test('rapid keyboard commit switching while commit and diff bodies abort never triggers ViewErrorBoundary', async () => {
  await withHarness(async harness => {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const sha1 = '1'.repeat(40)
    const sha2 = '2'.repeat(40)
    const sha3 = '3'.repeat(40)

    const fetchImpl = (async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const parsed = new URL(url, 'http://127.0.0.1')
      if (parsed.pathname === '/api/vcs.repositories') {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              cwd: '/repo',
              truncated: false,
              repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
            }
          },
        }
      }
      if (parsed.pathname === '/api/vcs.status') {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              repo: { path: '/repo', name: 'repo' },
              vcs: 'git',
              capabilities: GIT_CAPABILITIES,
              defaultNode: sha1,
              branch: { name: 'main', oid: sha1, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
              groups: { staged: [], unstaged: [], untracked: [] },
              total: 0,
              truncated: false,
            }
          },
        }
      }
      if (parsed.pathname === '/api/vcs.log') {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              truncated: false,
              nextSkip: null,
              commits: [
                { sha: sha1, parents: [sha2], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 3000, subject: 'c1' },
                { sha: sha2, parents: [sha3], refs: [], author: 'Ada', authorTime: 2000, subject: 'c2' },
                { sha: sha3, parents: [], refs: [], author: 'Ada', authorTime: 1000, subject: 'c3' },
              ],
            }
          },
        }
      }
      if (parsed.pathname === '/api/vcs.commit') {
        const sha = parsed.searchParams.get('sha')
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              truncated: false,
              commit: {
                sha,
                parents: [],
                refs: [],
                author: 'Ada',
                authorTime: 2000,
                committer: 'Ada',
                committerTime: 2000,
                subject: sha!.slice(0, 4),
                message: '',
                files: [
                  { path: 'slow.js', status: 'M', added: 5, deleted: 1 },
                  { path: 'fast.js', status: 'M', added: 1, deleted: 0 },
                ],
              },
            }
          },
        }
      }
      // `/api/vcs.diff`: `slow.js` stays in body decoding until aborted on the
      // first visit, then resolves normally when revisited.
      const path = parsed.searchParams.get('path')
      const rev = parsed.searchParams.get('rev')
      if (path === 'slow.js' && rev === sha2 && options?.signal !== undefined) {
        return {
          ok: true,
          status: 200,
          json: () => new Promise((resolveBody, rejectBody) => {
            const timer = setTimeout(() => {
              resolveBody({ kind: 'text', path, before: true, after: true, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+ok'] }] })
            }, 25)
            options.signal!.addEventListener('abort', () => {
              clearTimeout(timer)
              rejectBody(new DOMException('Aborted', 'AbortError'))
            }, { once: true })
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { kind: 'text', path, before: true, after: true, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+ok'] }] }
        },
      }
    }) as typeof fetch

    const savedFetch = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      harness.mount(harness.react.createElement(RepoAtelier, {
        scopeId: 'session-rapid',
        t,
        locale: 'en-US',
        focusRequest: 1,
      }))
      await harness.settle()

      // Step sha1 -> sha2, trigger observer so `slow.js` starts body read, then
      // immediately step sha2 -> sha3 (aborting `slow.js` mid-body), then step
      // back sha3 -> sha2 and read its diffs.
      harness.keyDown(harness.document.activeElement, 'j')
      await harness.settle()
      for (const observer of harness.intersections) observer.trigger(() => true)
      await new Promise(resolve => { setTimeout(resolve, 5) })

      harness.keyDown(harness.document.activeElement, 'j')
      await harness.settle()

      harness.keyDown(harness.document.activeElement, 'k')
      await harness.settle()

      // Files start collapsed; open both of sha2's files before loading them.
      const treeEl = harness.document.body.querySelector('.vcs-tree')
      assert.equal(treeEl!.querySelectorAll('[data-diff-hunk-header]').length, 0)
      const fileHeads = treeEl!.querySelectorAll('.vcs-tree-file-head')
      assert.equal(fileHeads.length, 2)
      for (const head of fileHeads) {
        head.props.onClick()
        await harness.settle()
      }
      for (const observer of harness.intersections) observer.trigger(() => true)
      await new Promise(resolve => { setTimeout(resolve, 40) })
      await harness.settle()

      assert.equal(treeEl!.querySelectorAll('[data-diff-hunk-header]').length, 2)
    } finally {
      globalThis.fetch = savedFetch
    }
  })
})

test('RepoAtelier keeps one icon turning from a sync click until its refresh returns, with both buttons focusable', async () => {
  await withHarness(async harness => {
  // Record the rotations `Turning` plays; the fake DOM has no compositor.
  const played: any[] = []
  FakeElement.prototype.animate = function animate(keyframes: any, options: any) {
    const animation = { element: this, keyframes, options, startTime: null, cancelled: false, cancel() { this.cancelled = true } }
    played.push(animation)
    return animation
  }
  const playedOn = (element: any) => played.filter(animation => animation.element === element)
  try {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const sha = 'c'.repeat(40)
    let statusCalls = 0
    let releaseStatus = null
    let releaseSync = null
    const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const parsed = new URL(url, 'http://127.0.0.1')
      if (parsed.pathname === '/api/vcs.repositories') {
        return json({
          cwd: '/repo',
          truncated: false,
          repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
        })
      }
      if (parsed.pathname === '/api/vcs.status') {
        statusCalls += 1
        const ahead = statusCalls === 1 ? 2 : 0
        if (statusCalls > 1) await new Promise(resolve => { releaseStatus = resolve })
        return json({
          repo: { path: '/repo', name: 'repo' },
          vcs: 'git',
          capabilities: GIT_CAPABILITIES,
          defaultNode: sha,
          branch: { name: 'main', oid: sha, detached: false, unborn: false, upstream: 'origin/main', ahead, behind: 0 },
          groups: { staged: [], unstaged: [], untracked: [] },
          total: 0,
          truncated: false,
        })
      }
      if (parsed.pathname === '/api/vcs.sync') {
        assert.equal(init!.method, 'POST')
        await new Promise(resolve => { releaseSync = resolve })
        return json({ upstream: 'origin/main', pulled: 0, pushed: 2 })
      }
      if (parsed.pathname === '/api/vcs.log') {
        return json({
          truncated: false,
          nextSkip: null,
          commits: [{ sha, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'only' }],
        })
      }
      if (parsed.pathname === '/api/vcs.commit') {
        return json({
          truncated: false,
          commit: { sha, parents: [], refs: [], author: 'Ada', authorTime: 1_700_000_000_000, committer: 'Ada', committerTime: 1_700_000_000_000, subject: 'only', message: '', files: [] },
        })
      }
      return json({ kind: 'text', path: 'a.js', before: true, after: true, hunks: [] })
    }) as typeof fetch

    const savedFetch = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-sync', t, locale: 'en-US' }))
      await harness.settle()

      const body = harness.document.body
      const syncButton = body.querySelector('.vcs-sync')
      const moreButton = body.querySelector('.vcs-history-more')
      const progress = body.querySelector('.vcs-progress')
      assert.ok(syncButton != null, 'a branch with an upstream shows the sync button')
      assert.ok(moreButton != null, 'History header exposes its overflow menu')
      const [syncIcon] = syncButton!.querySelectorAll('.vcs-turning')
      assert.equal(played.length, 0, 'icons at rest play nothing')
      assert.equal(progress!.attributes.get('data-sweeping'), undefined)

      syncButton!.props.onClick()
      await harness.settle()
      assert.notEqual(releaseSync, null, 'the sync request is on its way')
      assert.equal(syncButton!.attributes.get('aria-busy'), 'true')
      assert.equal(syncButton!.attributes.get('title'), 'top.syncing')
      assert.equal(syncButton!.attributes.get('disabled'), undefined, 'a busy sync button keeps focus')
      assert.equal(progress!.attributes.get('data-busy'), 'true')
      const turning = playedOn(syncIcon)
      assert.equal(turning.length, 2, 'the sync icon spins up, then cruises')
      assert.deepEqual(turning[0].keyframes.map((frame: any) => frame.transform), ['rotate(0deg)', 'rotate(90deg)'])
      assert.equal(turning[1].options.iterations, Infinity)

      releaseSync!()
      await harness.settle()
      assert.notEqual(releaseStatus, null, 'the sync refreshes afterwards')
      assert.equal(syncButton!.attributes.get('aria-busy'), 'true', 'the sync icon keeps turning through its refresh')
      assert.equal(moreButton!.attributes.get('aria-busy'), undefined, 'the history menu does not take over during sync')
      assert.equal(moreButton!.attributes.get('disabled'), undefined)
      assert.equal(playedOn(syncIcon).length, 2, 'the spin is not restarted between the sync and its refresh')
      assert.equal(turning.some(animation => animation.cancelled), false)
      assert.equal(progress!.attributes.get('data-busy'), 'true')

      releaseStatus!()
      await harness.settle()
      assert.equal(syncButton!.attributes.get('aria-busy'), undefined)
      assert.equal(turning.every(animation => animation.cancelled), true, 'the spin hands over to a glide')
      const glide = playedOn(syncIcon)[2]
      assert.notEqual(glide, undefined, 'the sync icon glides to rest instead of snapping back')
      const target = Number.parseFloat(glide.keyframes[1].transform.slice('rotate('.length))
      assert.equal(target % 180, 0, 'the glide ends where the two arrows look as at rest')
      assert.equal(glide.options.iterations, undefined)
      assert.equal(progress!.attributes.get('data-busy'), undefined)
      assert.equal(progress!.attributes.get('data-sweeping'), 'true', 'the progress line fades out with its sweep running')
      assert.ok(body.querySelector('.vcs-progress') === progress, 'the progress line stays mounted while it fades')
      await new Promise(resolve => { setTimeout(resolve, 300) })
      await harness.settle()
      assert.equal(progress!.attributes.get('data-sweeping'), undefined, 'the sweep stops once the fade is over')
      assert.match(body.querySelector('.vcs-notice')?.props?.children ?? '', /^sync\.pushed\.other/u)
    } finally {
      globalThis.fetch = savedFetch
    }
  } finally {
    delete FakeElement.prototype.animate
  }
  })
})

test('a step says only what its open row leaves out or cuts off', async () => {
  await withHarness({}, async harness => {
    const { UnlessInRow } = await loadClientModule('src/react/detail/UnlessInRow.tsx', harness)
    const h = harness.react.createElement
    const row = (open: any, title: any, refs: any) => h('div', { className: 'vcs-timeline-entry', ...open && { 'data-open': '' } },
      h('span', { className: 'vcs-timeline-line' }, h('span', { className: 'vcs-timeline-title' }, title)),
      h('span', { className: 'vcs-timeline-meta' }, ...refs.map((name: any) => h('span', { key: name, className: 'vcs-ref' }, name)),
        h('span', { className: 'vcs-timeline-author' }, 'main')))
    const body = harness.document.body
    const mount = (title: any) => {
      harness.mount(h('div', { className: 'vcs-timeline-rows' }, row(false, 'Another commit', ['v3']), row(true, title, ['v1', 'v2']),
        h('div', { className: 'vcs-timeline-step' },
          h(UnlessInRow, { as: 'h2', part: 'title' }, 'Tune the parser'),
          ...['v1', 'v2', 'v3'].map(name => h(UnlessInRow, { key: name, part: 'ref' }, name)),
          h(UnlessInRow, { part: 'author', text: 'main' }, 'Stashed on main'))))
    }
    const shown = () => body.querySelector('.vcs-timeline-step')!.children.filter(item => (item as FakeElement)!.props.hidden !== true).map(textOf)
    const inRow = (selector: any) => body.querySelector('.vcs-timeline-entry[data-open]')!.querySelectorAll(selector)
    const resize = async (element: any, scrollWidth: any, clientWidth: any) => {
      Object.assign(element, { scrollWidth, clientWidth })
      for (const observer of harness.resizes) if (observer.observed.size > 0) observer.callback([])
      await harness.settle()
    }

    mount('Tune the parser')
    assert.deepEqual(shown(), ['v3'], 'another row does not speak for the open one')
    await resize(inRow('.vcs-timeline-title')[0], 400, 300)
    assert.deepEqual(shown(), ['Tune the parser', 'v3'], 'a row too narrow for the title leaves it to the step')
    await resize(inRow('.vcs-timeline-title')[0], 400, 400)
    await resize(inRow('.vcs-ref')[1], 80, 40)
    assert.deepEqual(shown(), ['v2', 'v3'], 'so does one that shortens a badge')
    // The line itself ends before its last items.
    await resize(inRow('.vcs-timeline-meta')[0], 0, 500)
    assert.deepEqual(shown(), ['v1', 'v2', 'v3', 'Stashed on main'])
    await resize(inRow('.vcs-timeline-meta')[0], 0, 1000)
    await resize(inRow('.vcs-ref')[1], 80, 80)
    assert.deepEqual(shown(), ['v3'])
    // What finds no room wraps below the line, out of sight.
    inRow('.vcs-timeline-author')[0].offsetTop = 40
    await resize(inRow('.vcs-timeline-author')[0], 0, 1000)
    assert.deepEqual(shown(), ['v3', 'Stashed on main'])
    harness.unmount()

    mount('alpha')
    assert.deepEqual(shown(), ['Tune the parser', 'v3'], 'a row that names its repository leaves the title to the step')
  })
})

test('useElementWidth measures on mount even without ResizeObserver', async () => {
  await withHarness({ width: 620 }, async harness => {
    globalThis.ResizeObserver = undefined as any
    const { useElementWidth } = await loadClientModule('src/react/useElementWidth.ts', harness)
    function Pane() {
      const ref = harness.react.useRef(null)
      return harness.react.createElement('div', { ref }, String(useElementWidth(ref)))
    }
    harness.mount(harness.react.createElement(Pane))
    assert.equal(textOf(harness.document.body), '620')
  })
})

test('RepoAtelier shows one frame, folds Repositories through the layout menu, and shows one column when narrow', async () => {
  const sha = 'd'.repeat(40)
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/api/vcs.repositories') {
      return json({
        cwd: '/repo',
        truncated: false,
        repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
      })
    }
    if (parsed.pathname === '/api/vcs.status') {
      return json({
        repo: { path: '/repo', name: 'repo' },
        vcs: 'git',
        capabilities: GIT_CAPABILITIES,
        defaultNode: sha,
        branch: { name: 'main', oid: sha, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
        groups: { staged: [], unstaged: [], untracked: [] },
        total: 0,
        truncated: false,
      })
    }
    if (parsed.pathname === '/api/vcs.log') {
      return json({
        truncated: false,
        nextSkip: null,
        commits: [{ sha, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'only' }],
      })
    }
    if (parsed.pathname === '/api/vcs.commit') {
      return json({
        truncated: false,
        commit: { sha, parents: [], refs: [], author: 'Ada', authorTime: 1_700_000_000_000, committer: 'Ada', committerTime: 1_700_000_000_000, subject: 'only', message: '', files: [] },
      })
    }
    return json({ kind: 'text', path: 'a.js', before: true, after: true, hunks: [] })
  }) as typeof fetch
  // The panel remembers the layout per Session; keep it in a store the test can read.
  const stored = new Map()
  const storage = {
    getItem: (key: any) => stored.get(key) ?? null,
    setItem: (key: any, value: any) => { stored.set(key, String(value)) },
  }
  const savedFetch = globalThis.fetch
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  globalThis.fetch = fetchImpl
  Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true, writable: true })
  /** The columns the layout shows, and what History's header names of a folded one. */
  const columns = (body: any) => ({
    root: body.querySelector('.vcs-root'),
    shown: shownColumns(body),
    layout: body.querySelector('.vcs-layout-button')?.dataset.layout,
    folded: foldedNames(body, 'history'),
  })
  const persisted = (scope: any) => JSON.parse(stored.get(`vcs:${scope}`)).layout
  const resize = async (harness: any, body: any, width: any) => {
    body.querySelector('.vcs-root').clientWidth = width
    for (const observer of harness.resizes) (observer.callback as any)()
    await harness.settle()
  }
  try {
    // One repository leaves Repositories folded, and the changes open inside History. The repository is the scope's root,
    // so History's own title already names the scope and no context repeats it.
    await withHarness({ width: 1000 }, async harness => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-columns', t, locale: 'en-US' }))
      await harness.settle()
      const body = harness.document.body

      let view = columns(body)
      assert.equal(view.shown, 'history')
      assert.equal(view.layout, 'history')
      assert.deepEqual(view.folded, [], 'the scope and the repository share one name, said once')
      assert.equal(textOf(body.querySelector('.vcs-sidebar')!.querySelector('.vcs-repo-title')), 'repo')
      assert.ok(body.querySelector('.vcs-timeline')!.querySelector('.vcs-detail') != null, 'the changes open under their row')
      assert.equal(body.querySelectorAll('.vcs-column-head').length, 1, 'the frame has one header')
      assert.equal(body.querySelectorAll('.vcs-layout-button').length, 1)
      for (const retired of ['.vcs-content', '.vcs-resizer', '.vcs-crumb', '.vcs-column-fold', '.vcs-tile-button', '.vcs-title-jump']) {
        assert.ok(body.querySelector(retired) == null, `the frame carries no ${retired}`)
      }

      // The menu marks the chosen layout.
      harness.mouseClick(body.querySelector('.vcs-layout-button')!)
      await harness.settle()
      const item = (layout: any) => body.querySelector(`.vcs-layout-item[data-layout="${layout}"]`)
      assert.equal(item('history')!.attributes.get('aria-checked'), 'true')
      assert.equal(item('repos')!.attributes.get('aria-checked'), 'false')
      assert.equal(item('repos')!.attributes.get('aria-description'), undefined, 'both columns fit in 1000px')
      assert.ok(body.querySelector('.vcs-layout-reading') == null, 'every column of the layout shows, so nothing takes turns')
      assert.ok(body.querySelector('.vcs-view-jump') == null, 'no host jump, no jump item')
      assert.equal(body.querySelector('.vcs-layout-button')!.attributes.get('aria-description'), 'layout.history')
      harness.mouseClick(body.querySelector('.vcs-layout-button')!)
      await harness.settle()

      await chooseLayout(harness, body, 'repos')
      view = columns(body)
      assert.equal(view.shown, 'repos history')
      assert.equal(view.layout, 'repos')
      assert.ok(body.querySelector('.vcs-resizer') != null, 'the fixed Repositories column resizes')
      assert.equal(persisted('session-columns'), 'repos', 'the layout is kept for the Session')
    })
    await withHarness({ width: 1000 }, async harness => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-columns', t, locale: 'en-US' }))
      await harness.settle()
      assert.equal(columns(harness.document.body).shown, 'repos history', 'the restored panel keeps its layout')
    })
    // A narrow panel shows the column being read; the layout menu offers the layout's columns in turn.
    await withHarness({ width: 620 }, async harness => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-columns-narrow', t, locale: 'en-US' }))
      await harness.settle()
      const body = harness.document.body
      assert.equal(columns(body).shown, 'history')
      assert.deepEqual(await readingChoices(harness, body), [], 'the layout has one column')

      await chooseLayout(harness, body, 'repos')
      let view = columns(body)
      assert.equal(view.root.attributes.get('data-narrow'), 'true')
      assert.equal(view.shown, 'repos')
      assert.deepEqual(await readingChoices(harness, body), [['repos', 'true'], ['history', 'false']])
      await readColumn(harness, body, 'history')
      view = columns(body)
      assert.equal(view.shown, 'history', 'reading History moves past Repositories without folding it')
      assert.equal(persisted('session-columns-narrow'), 'repos', 'width folds nothing in the saved state')

      // Widening the panel brings Repositories back beside History, and nothing takes turns any more.
      await resize(harness, body, 1000)
      view = columns(body)
      assert.equal(view.shown, 'repos history')
      assert.equal(view.root.attributes.get('data-narrow'), undefined)
      assert.deepEqual(await readingChoices(harness, body), [])
    })
  } finally {
    globalThis.fetch = savedFetch
    if (savedStorage === undefined) delete (globalThis as any).sessionStorage
    else Object.defineProperty(globalThis, 'sessionStorage', savedStorage)
  }
})

/** The folded columns a header names before its subject. */
const foldedNames = (body: FakeElement, column: string) => (body.querySelector(`.vcs-column-head[data-column="${column}"]`)
  ?.querySelectorAll('.vcs-column-context-name') ?? []).map(name => name.dataset.column)
/** Open the layout menu, run a step inside it, and leave it closed. */
async function inLayoutMenu<T>(harness: Harness, body: FakeElement, step: () => T): Promise<T> {
  const trigger = body.querySelector('.vcs-layout-button')
  assert.ok(trigger != null, 'expected the layout button')
  harness.mouseClick(trigger!)
  await harness.settle()
  const result = step()
  if (body.querySelector('.vcs-layout-menu') !== null) harness.mouseClick(body.querySelector('.vcs-layout-button')!)
  await harness.settle()
  return result
}
/** Choose a layout in the layout menu. */
function chooseLayout(harness: Harness, body: FakeElement, layout: string) {
  return inLayoutMenu(harness, body, () => {
    const item = body.querySelector(`.vcs-layout-item[data-layout="${layout}"]`)
    assert.ok(item != null, `expected the ${layout} layout`)
    harness.mouseClick(item!)
  })
}
/** Read one column of a layout the panel shows one column at a time. */
function readColumn(harness: Harness, body: FakeElement, column: string) {
  return inLayoutMenu(harness, body, () => {
    const item = body.querySelector(`.vcs-layout-reading[data-column="${column}"]`)
    assert.ok(item != null, `expected ${column} among the columns in turn`)
    harness.mouseClick(item!)
  })
}
/** The columns the layout menu offers in turn, with whether each is on show. */
function readingChoices(harness: Harness, body: FakeElement) {
  return inLayoutMenu(harness, body, () => body.querySelectorAll('.vcs-layout-reading')
    .map(item => [item.dataset.column, String(item.attributes.get('aria-checked'))]))
}
/** The columns on show, left to right. */
const shownColumns = (body: FakeElement) => body.querySelector('.vcs-root')!.attributes.get('data-columns')
/** Open the History overflow menu and click its refresh item. */
function clickHistoryRefresh(harness: Harness, body: FakeElement = harness.document.body, label = 'top.refresh') {
  const trigger = body.querySelector('.vcs-history-more')
  assert.ok(trigger != null, 'expected history overflow trigger')
  harness.mouseClick(trigger!)
  const item = body.querySelector(`[aria-label="${label}"]`)
  assert.ok(item != null, `expected ${label} inside history actions menu`)
  harness.mouseClick(item!)
}

const tileAlpha = '/fixture/alpha'
const tileBeta = '/fixture/beta'
const tileMain = '1'.repeat(40)
const tileTopic = '2'.repeat(40)
const tileLoose = '3'.repeat(40)

function tileTree(path: string, options: Record<string, any> = {}) {
  return {
    path, branch: 'main', head: tileMain, primary: true, dirty: 0, operation: null, locked: false,
    ...options,
  }
}

function tilePointer(name: string, sha: string, options: Record<string, any> = {}) {
  return {
    kind: 'branch', name, sha, checkout: null, subject: name, time: null, isBase: false, base: 'origin/main',
    ahead: 0, behind: 0, unique: 0, upstream: null, ...options,
  }
}

function tileRepo(path: string, pointers: any[], checkouts: any[] = [tileTree(path)], track: Record<string, any> | null = { ahead: 0, behind: 0 }): any {
  return {
    path, name: path.split('/').at(-1), vcs: 'git', registered: true, supported: true, remotes: ['origin'],
    fetchedAt: null, tags: 0, truncated: false, baselines: [], checkouts,
    pointers: [...pointers, tilePointer('main', tileMain, { isBase: true, upstream: 'origin/main', track, checkout: path })],
  }
}

function overviewResponse(repositories: any[], cwd = '/fixture') {
  return new Response([
    { type: 'scope', cwd, repositories: repositories.length },
    ...repositories.map(repository => ({ type: 'repository', repository })),
    { type: 'done' },
  ].map(line => JSON.stringify(line)).join('\n'))
}

interface GitPanelDiscovery {
  repositories: any[]
  batchScope: string
  batchConcurrency: number
  configRevision: string
  missingWorktrees?: Set<string>
}

interface GitPanelOptions {
  width?: number
  panelState?: Record<string, any>
  initialWorktrees?: any[]
  expanded?: string[]
  commits?: string[]
  batchScope?: string
  batchConcurrency?: number
  activity?: (params: URLSearchParams) => any
  read?: (query: URL) => any
  stashes?: Map<string | null, any[]>
  write?: (pathname: string, body: any, json: (answer: any, status?: number) => Response, discovery: GitPanelDiscovery) => Response | Promise<Response>
}

interface GitPanelContext {
  harness: Harness
  body: FakeElement
  columns: () => Array<string | undefined>
  chip: (repo: string, name: string) => FakeElement | undefined
  bar: () => FakeElement | null
  note: (repo: string) => FakeElement | null
  action: (kind: string) => FakeElement | null | undefined
  dialog: () => FakeElement | null
  submit: () => any
  escape: () => Promise<void>
  reads: { overview: Array<string | null>; log: Array<string | null>; status: Array<[string | null, string | null]>; activity: URLSearchParams[] }
  writes: Array<[string, any]>
  waits: { status: Map<string | null, Promise<unknown>>; overview: Promise<unknown> | null; repositories: Promise<unknown> | null }
  discovery: GitPanelDiscovery
  mountPanel: (props?: Record<string, any>) => any
  scopeId: string
  current: () => string | undefined
  persisted: () => any
}

/** Exercise the real panel and route payloads with controllable discovery, status, writes, and rereads. */
async function withGitPanel(repositories: any[], {
  width = 1000, panelState = {}, initialWorktrees = [], expanded = [], commits = [tileTopic, tileMain, tileLoose],
  batchScope = 'all', batchConcurrency = 4,
  activity = () => ({ entries: [], next: null, failures: [] }),
  read = () => ({}), stashes = new Map<string | null, any[]>(),
  write = () => assert.fail('unexpected write'),
}: GitPanelOptions, run: (ctx: GitPanelContext) => Promise<void>) {
  return withHarness({ width }, async harness => {
  const scopeId = 'tiled-git'
  const store = new Map([[storageKey(scopeId), JSON.stringify({
    repo: repositories[0].path, layout: 'tiles', tileExpanded: expanded, worktrees: initialWorktrees, ...panelState,
  })]])
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value) } },
    configurable: true,
  })
  const json = (answer: any, status = 200) => Response.json(answer, { status })
  const reads: GitPanelContext['reads'] = { overview: [], log: [], status: [], activity: [] }
  const writes: Array<[string, any]> = []
  const waits: GitPanelContext['waits'] = { status: new Map(), overview: null, repositories: null }
  const discovery: GitPanelDiscovery = { repositories, batchScope, batchConcurrency, configRevision: 'rev-1' }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const query = new URL(url, 'http://127.0.0.1')
    const path = query.searchParams.get('repo')
    const worktree = query.searchParams.get('worktree')
    const current = repositories.find(repo => repo.path === path)
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body as string)
      writes.push([query.pathname, body])
      return write(query.pathname, body, json, discovery)
    }
    switch (query.pathname) {
      case '/api/vcs.repositories':
        await waits.repositories
        return json({ cwd: '/fixture', repositories: discovery.repositories.map((repo: any) => ({
          path: repo.path, name: repo.name, vcs: repo.vcs, capabilities: repo.capabilities ?? GIT_CAPABILITIES,
          enclosing: repo.enclosing,
          worktrees: repo.checkouts.filter((tree: any) => tree.path === repo.path || !discovery.missingWorktrees?.has(tree.path))
            .map((tree: any) => ({ ...tree, name: tree.path.split('/').at(-1), canRemove: !tree.primary })),
        })), batchScope: discovery.batchScope, batchConcurrency: discovery.batchConcurrency, configRevision: discovery.configRevision })
      case '/api/vcs.repository-config':
        return json({
          revision: discovery.configRevision, batchScope: discovery.batchScope, batchConcurrency: discovery.batchConcurrency,
          scanDirectories: [], repositories: [], repositoryLimit: 50,
        })
      case '/api/vcs.overview': {
        reads.overview.push(path)
        await waits.overview
        const selected = path === null ? discovery.repositories : discovery.repositories.filter(repo => repo.path === path)
        return overviewResponse(selected)
      }
      case '/api/vcs.activity':
        reads.activity.push(query.searchParams)
        return json(await activity(query.searchParams))
      case '/api/vcs.status': {
        reads.status.push([path, worktree])
        await waits.status.get(worktree ?? path)
        const tree = current.checkouts.find((item: any) => item.path === (worktree ?? path))
        const pointer = current.pointers.find((item: any) => item.kind === 'branch' && item.name === tree?.branch)
        return json({
          repo: { path: tree.path, name: current.name }, vcs: current.vcs, capabilities: current.capabilities ?? GIT_CAPABILITIES,
          defaultNode: tree.head, groups: { staged: [], unstaged: [], untracked: [] }, total: 0,
          branch: {
            name: tree.branch, oid: tree.head, detached: tree.branch === null, unborn: false,
            upstream: pointer?.upstream ?? null, ahead: pointer?.track?.ahead ?? 0, behind: pointer?.track?.behind ?? 0,
          },
        })
      }
      case '/api/vcs.log': {
        reads.log.push(path)
        const skip = Number(query.searchParams.get('skip') ?? 0)
        const limit = Number(query.searchParams.get('limit') ?? commits.length)
        return json({
          commits: commits.slice(skip, skip + limit).map(sha => ({ sha, parents: [], refs: [], author: 'Ada', authorTime: 1, subject: sha })),
          ...(skip === 0 && stashes.has(path) ? { stashes: stashes.get(path) } : {}),
        })
      }
      default:
        return json(await read(query))
    }
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const mountPanel = (props: Record<string, any> = {}) => harness.mount(harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', ...props }))
    mountPanel()
    await harness.settle()
    const body = harness.document.body
    const columns = () => body.querySelectorAll('.vcs-tile-column').map(column => column.dataset.repository)
    const chip = (repo: string, name: string) => body.querySelectorAll('[data-pointer-id]').find(element => element.dataset.pointerId.startsWith(`${repo}\0`)
      && element.dataset.pointerId.endsWith(`\0${name}`))
    const bar = () => body.querySelector('.vcs-tile-selected')
    // A repository's outcome shows in its own column head.
    const note = (repo: string) => body.querySelectorAll('.vcs-tile-column').find(column => column.dataset.repository === repo)
      ?.querySelector('.vcs-tile-sync-note') ?? null
    const action = (kind: string) => bar()?.querySelector(`[data-tile-action="${kind}"]`)
    const dialog = () => body.querySelector('[role="dialog"]')
    const submit = () => dialog()!.props.onSubmit({ preventDefault() {} })
    const escape = async () => {
      harness.keyDown(harness.document.activeElement, 'Escape')
      await harness.settle()
      assert.ok(dialog() == null)
    }
    await run({
      harness, body, columns, chip, bar, note, action, dialog, submit, escape, reads, writes, waits, discovery, mountPanel, scopeId,
      current: () => body.querySelector('.vcs-tile-column[data-current]')?.dataset.repository,
      persisted: () => JSON.parse(store.get(storageKey(scopeId))!),
    })
  })
}

const topicRef = { kind: 'branch', name: 'topic', ref: 'refs/heads/topic', oid: tileTopic, sha: tileTopic,
  upstream: null, current: false, checkout: null }
const refPage = (query: URL) => query.pathname === '/api/vcs.refs' ? {
  entries: query.searchParams.get('kind') === 'branch' ? [topicRef] : [],
  head: tileMain, current: 'main', remotes: ['origin'], more: false,
} : {}

test('locating a branch by name in a different tile opens its history without checking it out', async () => {
  await withGitPanel([tileRepo(tileAlpha, []), tileRepo(tileBeta, [])], {
    read: refPage, expanded: [tileAlpha, tileBeta],
  }, async ({ harness, body, dialog, persisted, writes }) => {
    const column = body.querySelector(`[data-repository="${tileBeta}"]`)
    harness.mouseClick(column!.querySelector('.vcs-open-refs')!)
    await harness.settle()
    harness.keyClick(dialog()!.querySelector('.vcs-ref-name')!)
    await harness.settle()
    assert.ok(!dialog())
    assert.equal(persisted().repo, tileBeta)
    assert.equal(persisted().node, tileTopic)
    assert.equal(persisted().ref, 'all')
    assert.equal(persisted().layout, 'repos')
    assert.deepEqual<any>(writes, [])
  })
})

test('opening a worktree from a tag keeps its object and commit distinct and never retries a partial creation', async () => {
  const tag = { kind: 'tag', name: 'v1', ref: 'refs/tags/v1', oid: tileLoose, sha: tileTopic,
    detail: { type: 'annotated', target: tileTopic, targetType: 'commit', time: null, tagger: 'A', message: 'first' } }
  await withGitPanel([tileRepo(tileAlpha, []), tileRepo(tileBeta, [])], {
    read: query => query.searchParams.get('kind') === 'tag' ? { ...refPage(query), entries: [tag] } : refPage(query),
    expanded: [tileAlpha], write: (_route, _request, json) => json({ error: { code: 'worktree-partial' } }, 409),
  }, async ({ harness, body, dialog, submit, writes, scopeId }) => {
    harness.mouseClick(body.querySelector('.vcs-tile-head')!.querySelector('.vcs-open-refs')!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[role="tab"]').find(item => textOf(item) === 'refs.tags')!)
    await harness.settle()
    harness.mouseClick(body.querySelector('.vcs-ref-more')!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[data-ops-item]').find(item => textOf(item) === 'commit.checkoutWorktree')!)
    await harness.settle()
    const field = (name: any) => body.querySelector(`[id="vcs-worktree-${name}"]`)
    const change = (name: any, value: any) => field(name)!.props.onChange({ currentTarget: { value } })
    assert.equal(field('revision')!.props.value, tileTopic)
    change('mode', 'new')
    await harness.settle()
    change('name', 'fix/1')
    change('path', 'fix')
    await harness.settle()
    submit()
    await harness.settle()
    assert.deepEqual(writes, [['/api/vcs.worktree', { scopeId, repo: tileAlpha, action: 'create', path: 'fix', mode: 'new',
      name: 'fix/1', revision: tileTopic, source: { ref: tag.ref, oid: tileLoose } }]])
    submit()
    await harness.settle()
    assert.equal(writes.length, 1)
    harness.keyDown(harness.document.activeElement, 'Escape')
    await harness.settle()
    assert.ok(!dialog())
  })
})

test('a narrow repository browser returns to the filtered row and reports a partial push in the visible column', async () => {
  await withGitPanel([tileRepo(tileAlpha, []), tileRepo(tileBeta, [])], {
    width: 320, panelState: { layout: 'repos' }, read: refPage,
    write: (_route, request, json) => json({ branch: request.branch, result: 'upstream-failed', pushed: true }),
  }, async ({ harness, body, writes, dialog, submit, scopeId }) => {
    if (!body.querySelector('[aria-label="overview.searchLabel"]')) await readColumn(harness, body, 'repos')
    const row = body.querySelector(`[data-overview-key="repo:${tileBeta}"]`)
    harness.mouseClick(row!.querySelector('.vcs-open-refs')!)
    await harness.settle()
    const search = () => body.querySelector('[aria-label="refs.search"]')
    search()!.props.onChange({ currentTarget: { value: 'topic' } })
    await harness.settle()
    const openPush = async () => {
      harness.keyDown(body.querySelector('.vcs-ref-name')!, 'F10', { shiftKey: true })
      await harness.settle()
      harness.keyClick(body.querySelectorAll('[data-ops-item]').find(item => textOf(item) === 'refs.pushTo')!)
      await harness.settle()
      assert.match(textOf(dialog()), /refForm.pushTo/u)
    }
    await openPush()
    harness.keyDown(harness.document.activeElement, 'Escape')
    await harness.settle()
    assert.equal(search()!.props.value, 'topic')
    assert.ok(harness.document.activeElement === body.querySelector('.vcs-ref-name'))
    assert.deepEqual<any>(writes, [])
    await openPush()
    dialog()!.querySelector('[type="checkbox"]')!.props.onChange({ currentTarget: { checked: true } })
    await harness.settle()
    submit()
    await harness.settle()
    assert.deepEqual(writes, [['/api/vcs.branch', { scopeId, repo: tileBeta, action: 'push-to', branch: 'topic',
      remote: 'origin', destination: 'topic', expectedUpstream: null, setUpstream: true, expectedTip: tileTopic }]])
    assert.ok(dialog() == null)
    const notice = body.querySelector('.vcs-panel-result')
    assert.ok(notice, textOf(body))
    assert.equal(notice!.getAttribute('role'), 'alert')
    assert.match(textOf(notice), /refs.pushPartial.*origin\/topic/u)
  })
})

test('a tiled repository with no tags can create the first and retry just its failed push', async () => {
  let retry = false
  await withGitPanel([tileRepo(tileAlpha, []), tileRepo(tileBeta, [])], {
    read: refPage, expanded: [tileAlpha],
    write: (route, request, json) => {
      if (route === '/api/vcs.commit-op') return json({ tag: request.name, sha: request.sha, oid: tileLoose })
      if (retry) return json({ tag: request.tag, remote: request.remote, pushed: true })
      retry = true
      return json({ error: { code: 'tag-push-failed', message: 'offline' } }, 502)
    },
  }, async ({ harness, body, dialog, writes, submit, scopeId }) => {
    harness.mouseClick(body.querySelector('.vcs-tile-head')!.querySelector('.vcs-open-refs')!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[role="tab"]').find(item => textOf(item) === 'refs.tags')!)
    await harness.settle()
    harness.mouseClick(body.querySelector('[aria-label="refs.createTag"]')!)
    await harness.settle()
    const change = (id: any, value: any) => dialog()!.querySelector(`[id="${id}"]`)!.props.onChange({ currentTarget: { value } })
    change('vcs-tag-name', 'v1')
    change('vcs-tag-type', 'annotated')
    await harness.settle()
    change('vcs-tag-message', 'release')
    dialog()!.querySelector('[type="checkbox"]')!.props.onChange({ currentTarget: { checked: true } })
    await harness.settle()
    submit()
    await harness.settle()
    assert.match(textOf(dialog()), /refForm.created/u)
    assert.ok(!dialog()!.querySelector('[id="vcs-tag-name"]'))
    submit()
    await harness.settle()
    const push = ['/api/vcs.tag', { scopeId, repo: tileAlpha, action: 'push', tag: 'v1', remote: 'origin', expectedTip: tileLoose }]
    assert.deepEqual(writes, [['/api/vcs.commit-op', { scopeId, repo: tileAlpha, action: 'tag', name: 'v1',
      sha: tileMain, tagType: 'annotated', message: 'release' }], push, push])
    assert.ok(dialog() == null)
    assert.match(textOf(body), /tag\.pushed/u)
  })
})

test('browsing in a combined history preserves the checked trees and limits the menu to reads', async () => {
  const sibling = '/fixture/feature'
  const trees = [tileAlpha, sibling]
  const alpha = tileRepo(tileAlpha, [], [tileTree(tileAlpha), tileTree(sibling, { primary: false, branch: 'feature' })])
  await withGitPanel([alpha, tileRepo(tileBeta, [])], { panelState: { layout: 'repos' }, initialWorktrees: trees, read: refPage },
    async ({ harness, body, persisted, dialog, writes }) => {
      if (!body.querySelector('[aria-label="overview.searchLabel"]')) await readColumn(harness, body, 'repos')
      harness.mouseClick(body.querySelector(`[data-overview-key="repo:${tileAlpha}"]`)!.querySelector('.vcs-open-refs')!)
      await harness.settle()
      assert.match(textOf(dialog()), /refs.readOnly/u)
      harness.mouseClick(body.querySelector('.vcs-ref-more')!)
      await harness.settle()
      const menu = (label: any) => body.querySelectorAll('[data-ops-item]').find(item => textOf(item) === label)
      assert.equal(menu('refs.pushTo')!.getAttribute('aria-disabled'), 'true')
      assert.notEqual(menu('refs.copyBranch')!.getAttribute('aria-disabled'), 'true')
      harness.mouseClick(menu('refs.pushTo')!)
      assert.ok(!body.querySelector('[id="vcs-ref-destination"]'))
      assert.deepEqual(persisted().worktrees, trees)
      assert.deepEqual<any>(writes, [])
    })
})

test('a merge paused by Git settings shows the next steps in the affected tile', async () => {
  const topic = tilePointer('topic', tileTopic, { ahead: 1, unique: 1 })
  await withGitPanel([tileRepo(tileAlpha, [topic]), tileRepo(tileBeta, [])], {
    read: refPage, expanded: [tileAlpha, tileBeta], width: 320,
    write: (_route, _request, json) => json({ branch: 'topic', current: 'main', result: 'merge-pending' }),
  }, async ({ harness, body, chip, action, submit, writes }) => {
    harness.mouseClick(chip(tileAlpha, 'topic')!)
    await harness.settle()
    harness.keyClick(action('merge')!)
    await harness.settle()
    submit()
    await harness.settle()
    assert.equal(writes[0][1].strategy, 'default')
    const column = body.querySelector(`.vcs-tile-column[data-repository="${tileAlpha}"]`)
    const pending = column!.querySelector('.vcs-panel-result')
    assert.ok(pending)
    assert.equal(pending!.getAttribute('role'), 'status')
    assert.match(textOf(pending), /refs\.mergePending.*main.*topic/u)
    assert.equal(body.querySelectorAll('.vcs-notice').length, 1)
  })
})

test('tiled direct actions wait for another repository’s status and share the existing dialogs', async () => {
  const remote = tilePointer('origin/next', tileLoose, { kind: 'remote', remote: 'origin', branch: 'next' })
  const topic = tilePointer('topic', tileTopic, { ahead: 2, unique: 2, upstream: 'origin/topic' })
  await withGitPanel([tileRepo(tileAlpha, []), tileRepo(tileBeta, [topic, remote])], {
    expanded: [tileAlpha], write: () => assert.fail('the cancelled dialogs must not write'),
    read: query => query.pathname === '/api/vcs.refs' ? {
      entries: [{ kind: 'branch', name: 'topic', ref: 'refs/heads/topic', oid: tileTopic, sha: tileTopic,
        current: false, checkout: null, upstream: 'origin/topic' }],
      more: false, remotes: ['origin'], head: tileMain, current: 'main',
    } : {},
  }, async ({ harness, body, columns, bar, chip, action, dialog, escape, reads, waits, writes, current }) => {
    assert.equal(current(), tileAlpha)
    const order = columns()
    const betaStatus = Promise.withResolvers<void>()
    waits.status.set(tileBeta, betaStatus.promise)
    harness.keyDown(body.querySelector('.vcs-root')!, '2', { code: 'Digit2' })
    await harness.settle()
    const selected = chip(tileBeta, 'topic')
    assert.ok(harness.document.activeElement === selected)
    assert.equal(selected!.props.tabIndex, 0)
    // The selected pointer's card closes the row that holds its chip, in that column only.
    const card = bar()
    assert.ok(selected!.parentElement!.parentElement!.classList.contains('vcs-tile-row'))
    assert.ok(card!.parentElement === selected!.parentElement)
    assert.ok(selected!.parentElement!.children.at(-1) === card)
    assert.equal(body.querySelectorAll('.vcs-tile-selected').length, 1)
    assert.ok(body.querySelector('.vcs-tile-actionbar') == null)
    assert.equal(harness.keyDown(selected!, 'Tab').prevented, false)
    const merge = action('merge')
    const buttons = bar()!.querySelectorAll('.vcs-button')
    assert.deepEqual(buttons.map(button => textOf(button) || button.attributes.get('aria-label')),
      ['branch.push', 'tile.mergeInto:{"name":"main"}', 'tile.actions', 'tile.openTimeline ↵'])
    const actions = buttons[2]
    assert.equal(textOf(actions), '', 'the full menu opens from an icon button')
    assert.equal(actions.attributes.get('aria-haspopup'), 'menu')
    assert.equal(actions.attributes.get('title'), 'tile.actions')
    assert.equal(textOf(body.querySelector('.vcs-state-position')), '1/1')

    merge!.focus()
    harness.keyClick(merge!)
    await harness.settle()
    assert.equal(current(), tileBeta)
    assert.deepEqual(columns(), order)
    assert.equal(textOf(body.querySelector('.vcs-state-position')), '1/1')
    assert.ok(reads.status.some(([repo, worktree]) => repo === tileBeta && worktree === null))
    assert.ok(dialog() == null)
    assert.ok(body.querySelector('.vcs-ref-ops') == null)

    betaStatus.resolve()
    await harness.settle()
    assert.ok(textOf(dialog()).includes(tileBeta), 'the receiving checkout is visible across repositories')
    const assertMerge = () => {
      assert.match(textOf(dialog()), /refForm\.source.*refs\/heads\/topic.*refForm\.receiver.*refs\/heads\/main/u)
      assert.equal(dialog()!.querySelector('[id="vcs-ref-strategy"]')!.props.value, 'default')
    }
    assertMerge()
    await escape()
    assert.ok(harness.document.activeElement === merge)

    harness.mouseClick(buttons[2])
    await harness.settle()
    const items = body.querySelector('.vcs-ref-ops')!.querySelectorAll('[data-ops-item]')
    assert.ok(items.some(item => textOf(item) === 'branch.rename'))
    harness.mouseClick(items.find(item => textOf(item).startsWith('branch.merge:'))!)
    await harness.settle()
    assertMerge()
    await escape()

    harness.mouseClick(chip(tileBeta, 'origin/next')!)
    const checkout = action('checkout-remote')
    harness.mouseClick(checkout!)
    await harness.settle()
    assert.equal(dialog()!.querySelector('[id="vcs-branch-name"]')!.props.value, 'next')
    assert.match(textOf(dialog()), /branch\.checkoutRemoteText:\{"branch":"origin\/next","remote":"origin"\}/u)
    await escape()
    assert.ok(harness.document.activeElement === checkout)
    assert.deepEqual<any>(writes, [])
  })
})

async function checkRemoteDeletion(code: string, message: string) {
  const pointer = tilePointer('team/fork/topic', tileTopic, { kind: 'remote', remote: 'team/fork', branch: 'topic' })
  await withGitPanel([tileRepo(tileAlpha, [pointer])], {
    expanded: [tileAlpha],
    write: (_route, _request, json) => json({ error: { code } }, 409),
  }, async ({ harness, body, chip, bar, submit, dialog, writes }) => {
    harness.mouseClick(chip(tileAlpha, pointer.name)!)
    await harness.settle()
    harness.mouseClick(bar()!.querySelectorAll('.vcs-button').find(item => item.attributes.get('aria-label') === 'tile.actions')!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[data-ops-item]').find(item => textOf(item).startsWith('branch.deleteRemote'))!)
    await harness.settle()
    assert.ok(textOf(dialog()).includes(tileAlpha))
    assert.ok(textOf(dialog()).includes('team/fork · refs/heads/topic'))
    assert.ok(textOf(dialog()).includes(tileTopic))
    assert.equal(writes.length, 0)
    pointer.sha = tileLoose
    submit()
    await harness.settle()
    assert.deepEqual(writes[0], ['/api/vcs.branch', {
      scopeId: 'tiled-git', repo: tileAlpha, action: 'delete-remote', branch: pointer.name, remote: 'team/fork', expectedTip: tileTopic,
    }])
    assert.ok(textOf(dialog()).includes(message))
    submit()
    await harness.settle()
    assert.equal(writes.length, 1)
  })
}

test('remote deletion displays and sends the original full tip and refuses a stale retry', async () => {
  await checkRemoteDeletion('remote-branch-stale', 'error.remoteBranchStale')
})

test('remote deletion cannot retry a missing tracking ref from the old dialog', async () => {
  await checkRemoteDeletion('remote-branch-missing', 'error.remoteBranchMissing')
})

test('checkout-remote in BranchDialog offers fast-forward when the local branch already exists', async () => {
  const remoteNext = tilePointer('origin/next', tileTopic, { kind: 'remote', remote: 'origin', branch: 'next' })
  const beta = tileRepo(tileBeta, [remoteNext])
  await withGitPanel([beta], {
    expanded: [tileBeta],
    read: query => {
      if (query.pathname === '/api/vcs.branches') {
        return { branches: [{ name: 'main', current: true, occupied: true, sha: tileMain },
          { name: 'next', current: false, occupied: false, sha: tileLoose }], truncated: false }
      }
      return {}
    },
    write: async (route, request, json) => {
      assert.equal(route, '/api/vcs.branch')
      assert.deepEqual(request, {
        scopeId: 'tiled-git',
        repo: tileBeta,
        action: 'checkout-remote',
        branch: 'origin/next',
        expectedTip: tileTopic,
        local: 'next',
        fastForward: true,
        localTip: tileLoose,
        localCurrent: false,
      })
      return json({ branch: 'origin/next', local: 'next', result: 'fast-forward', switched: true })
    },
  }, async ({ harness, note, chip, action, dialog, submit, writes }) => {
    harness.mouseClick(chip(tileBeta, 'origin/next')!)
    await harness.settle()
    harness.mouseClick(action('checkout-remote')!)
    await harness.settle()

    const checkbox = dialog()!.querySelector('[id="vcs-branch-fast-forward"]')
    assert.ok(checkbox != null)
    assert.equal(checkbox!.props.checked, false)
    assert.equal(dialog()!.querySelectorAll('.vcs-button')[1].attributes.get('aria-disabled'), 'true')

    checkbox!.props.onChange({ currentTarget: { checked: true } })
    await harness.settle()
    assert.equal(dialog()!.querySelectorAll('.vcs-button')[1].attributes.get('aria-disabled'), undefined)
    assert.equal(textOf(dialog()!.querySelectorAll('.vcs-button')[1]), 'branch.fastForwardCheckoutAction')

    submit()
    await harness.settle()
    assert.ok(dialog() == null)
    assert.equal(writes.length, 1)
    assert.equal(
      textOf(note(tileBeta)),
      'branch.fastForwardedRemoteCheckout:{"branch":"origin/next","local":"next"}',
    )
  })
})

test('direct writes preserve the worktree filter, lock only their repository, and refresh after switching away', async () => {
  const alphaSibling = '/fixture/alpha-tree'
  const alpha = tileRepo(tileAlpha, [tilePointer('unpublished', tileLoose, { unique: 2, ahead: 2 })],
    [tileTree(tileAlpha), tileTree(alphaSibling, { primary: false, branch: null, head: tileLoose })], { ahead: 1, behind: 0 })
  const publish = tilePointer('publish', tileTopic, { ahead: 2, unique: 2, upstream: 'origin/publish' })
  const beta = tileRepo(tileBeta, [publish])
  const pushing = Promise.withResolvers<void>()
  await withGitPanel([alpha, beta], {
    initialWorktrees: [alphaSibling],
    write: async (route, request, json) => {
      if (route === '/api/vcs.branch') {
        await pushing.promise
        publish.unique = 0
        return json({ upstream: 'origin/publish', pushed: true })
      }
      if (route === '/api/vcs.sync') {
        alpha.pointers.find((item: any) => item.name === 'main').track.ahead = 0
        return json({ upstream: 'origin/main', pushed: 1 })
      }
      assert.equal(route, '/api/vcs.switch')
      return json({ branch: request.branch })
    },
  }, async ({ harness, body, bar, note, chip, action, dialog, reads, writes, current, persisted }) => {
    harness.mouseClick(chip(tileAlpha, 'unpublished')!)
    assert.equal(action('push')!.attributes.get('title'), 'top.syncNoUpstream')
    assert.equal(action('push')!.attributes.get('aria-disabled'), 'true')
    harness.keyClick(action('push')!)
    assert.deepEqual<any>(writes, [])

    harness.mouseClick(chip(tileBeta, 'publish')!)
    harness.mouseClick(action('push')!)
    await harness.settle()
    assert.deepEqual(writes, [['/api/vcs.branch', { scopeId: 'tiled-git', repo: tileBeta, action: 'push', branch: 'publish',
      expectedTip: tileTopic, expectedUpstream: 'origin/publish' }]])
    assert.ok(dialog() == null)
    assert.equal(action('merge')!.attributes.get('title'), 'branch.pushing')
    assert.equal(action('push')!.attributes.get('aria-disabled'), 'true')
    harness.mouseClick(action('push')!)
    assert.equal(writes.length, 1)

    harness.mouseClick(chip(tileAlpha, 'main')!)
    assert.equal(action('sync')!.attributes.get('aria-disabled'), undefined)
    harness.mouseClick(action('sync')!)
    await harness.settle()
    assert.equal(writes.length, 2)
    assert.deepEqual(writes[1], ['/api/vcs.sync', { scopeId: 'tiled-git', repo: tileAlpha }])
    assert.ok(dialog() == null)
    assert.equal(current(), tileAlpha)
    assert.deepEqual(persisted().worktrees, [alphaSibling])
    assert.ok(reads.status.some(([repo, worktree]) => repo === tileAlpha && worktree === alphaSibling))
    assert.match(textOf(note(tileAlpha)), /^sync\.pushed\.one/u)

    const overviewReads = reads.overview.length
    const betaLogs = reads.log.filter(path => path === tileBeta).length
    pushing.resolve()
    await harness.settle()
    assert.equal(current(), tileAlpha)
    assert.ok(reads.overview.length > overviewReads)
    assert.ok(reads.log.filter(path => path === tileBeta).length > betaLogs)
    assert.match(textOf(note(tileAlpha)), /^sync\.pushed\.one/u, 'background result does not replace Alpha’s')
    assert.match(textOf(note(tileBeta)), /^branch\.pushed:/u, 'the background result shows in its own column')
    const published = chip(tileBeta, 'publish')
    assert.equal(published!.dataset.state, 'synced')
    harness.mouseClick(published!)
    assert.ok(bar() != null)

    harness.mouseClick(action('checkout')!)
    await harness.settle()
    assert.deepEqual(writes[2], ['/api/vcs.switch', { scopeId: 'tiled-git', repo: tileBeta, branch: 'publish', expectedTip: tileTopic }])
    assert.ok(dialog() == null)
    assert.ok(body.querySelector('.vcs-ref-ops') == null)
    assert.match(textOf(note(tileBeta)), /^switch\.done:/u)
  })
})

test('a vanished tiled pointer hands focus to the next chip or the column header after refresh', async () => {
  const loosePath = '/fixture/detached'
  const uniquePath = '/fixture/unique'
  const uniqueHead = '4'.repeat(40)
  const retired = tilePointer('retired', tileTopic, { behind: 2 })
  const loose = tilePointer(loosePath, tileLoose, { kind: 'detached', checkout: loosePath })
  const unique = tilePointer(uniquePath, uniqueHead, { kind: 'detached', checkout: uniquePath, unique: 1, ahead: 1 })
  const alpha = tileRepo(tileAlpha, [retired, loose, unique], [
    tileTree(tileAlpha),
    tileTree(loosePath, { head: tileLoose, branch: null, primary: false }),
    tileTree(uniquePath, { head: uniqueHead, branch: null, primary: false }),
  ])
  await withGitPanel([alpha], {
    commits: [uniqueHead, tileTopic, tileMain, tileLoose],
    read: query => {
      if (query.pathname !== '/api/vcs.refs') return {}
      const entry = (name: any, sha: any) => ({ kind: 'branch', name, ref: `refs/heads/${name}`, oid: sha, sha,
        current: name === 'main', checkout: name === 'main' ? tileAlpha : null, upstream: null })
      const entries = query.searchParams.get('kind') === 'remote' ? [] : [entry('main', tileMain), entry('retired', tileTopic)]
      const { ref, oid } = entry('main', tileMain)
      return { entries, current: 'main', head: tileMain, more: false, remotes: [],
        comparison: query.searchParams.get('base') === ref ? { ref, oid, unique: 1 } : undefined }
    },
    write: (route, request, json) => {
      if (route === '/api/vcs.commit-op') return json({ branch: request.name, sha: request.sha })
      if (route === '/api/vcs.branch') {
        if (!request.force) return json({ error: { code: 'branch-unmerged', message: 'Not fully merged' } }, 409)
        alpha.pointers = alpha.pointers.filter((item: any) => item !== retired)
        return json({ branch: 'retired' })
      }
      assert.equal(route, '/api/vcs.worktree')
      alpha.pointers = alpha.pointers.filter((item: any) => item !== loose)
      alpha.checkouts = alpha.checkouts.filter((tree: any) => tree.path !== loosePath)
      return json({ path: loosePath })
    },
  }, async ({ harness, body, chip, action, dialog, submit, reads, waits, writes }) => {
    harness.mouseClick(chip(tileAlpha, uniquePath)!)
    const create = action('create-branch')
    harness.mouseClick(create!)
    await harness.settle()
    assert.match(textOf(dialog()), /commit\.createBranchTitle/u)
    dialog()!.querySelector('[id="vcs-new-branch-name"]')!.props.onChange({ currentTarget: { value: 'keep' } })
    submit()
    await harness.settle()
    assert.deepEqual(writes[0], ['/api/vcs.commit-op', { scopeId: 'tiled-git', repo: tileAlpha, action: 'branch', sha: uniqueHead, name: 'keep' }])
    assert.ok(harness.document.activeElement === create, 'the still-present opener gets focus after a successful dialog')

    harness.mouseClick(chip(tileAlpha, 'retired')!)
    harness.mouseClick(action('delete')!)
    await harness.settle()
    dialog()!.querySelector('[id="vcs-ref-branch"]')!.props.onChange({ currentTarget: { value: 'refs/heads/main' } })
    await harness.settle()
    submit()
    await harness.settle()
    assert.deepEqual(writes[1][1].base, { ref: 'refs/heads/main', oid: tileMain })
    assert.equal(writes[1][1].expectedTip, tileTopic)
    assert.equal(writes[1][1].force, undefined)
    assert.match(textOf(dialog()), /error\.branchUnmerged.*branch\.deleteAnyway/u)
    assert.equal(textOf(harness.document.activeElement), 'branch.cancel')
    assert.notEqual(chip(tileAlpha, 'retired'), undefined)
    submit()
    await harness.settle()
    assert.equal(writes[2][1].force, true)
    assert.ok(dialog() == null)
    assert.equal(chip(tileAlpha, 'retired'), undefined)
    assert.ok(harness.document.activeElement === (chip(tileAlpha, 'main')))
    // The outcome shows in the repository's own column head, not in a bar under the columns.
    const alphaHead = body.querySelectorAll('.vcs-tile-column').find(column => column.dataset.repository === tileAlpha)
    assert.match(textOf(alphaHead!.querySelector('.vcs-tile-sync-note')), /^branch\.deleted:/u)
    assert.equal(alphaHead!.querySelector('.vcs-tile-sync-note')!.attributes.get('role'), 'status')

    harness.mouseClick(chip(tileAlpha, loosePath)!)
    const remove = action('remove')
    harness.mouseClick(remove!)
    await harness.settle()
    assert.equal(textOf(dialog()!.querySelector('.vcs-dialog-title')), 'worktree.removeWorktree')
    const reread = Promise.withResolvers<void>()
    waits.overview = reread.promise
    const logCount = reads.log.length
    submit()
    await harness.settle()
    assert.deepEqual(writes[3], ['/api/vcs.worktree', {
      scopeId: 'tiled-git', repo: tileAlpha, action: 'remove', worktree: loosePath, expectedBranch: null, expectedHead: tileLoose,
    }])
    assert.ok(dialog() == null)
    assert.ok(harness.document.activeElement === remove, 'closing before the overview settles still restores the pressed button')
    reread.resolve()
    await harness.settle()
    assert.ok(reads.log.length > logCount)
    assert.equal(chip(tileAlpha, loosePath), undefined)
    assert.ok(harness.document.activeElement === body.querySelector('.vcs-tile-head'))
    assert.match(textOf(alphaHead!.querySelector('.vcs-tile-sync-note')), /^worktree\.removed:/u)
  })
})

test('turn graph navigation waits for fresh discovery, opens once, and ignores another session', async () => {
  const alpha = tileRepo(tileAlpha, [])
  const beta = tileRepo(tileBeta, [])
  await withGitPanel([alpha, beta], { panelState: { timelineScope: 'all' } }, async ({
    harness, body, persisted, reads, waits, mountPanel, scopeId, discovery,
  }) => {
    const graph = { path: beta.path, name: beta.name, files: 2 }
    const consumed: number[] = []
    const navigate = (revision: any, session = scopeId) => mountPanel({
      focusRequest: revision, turnGraph: { scopeId: session, revision, graphs: [graph], onConsumed: () => consumed.push(revision) },
    })
    navigate(1, 'another-session')
    await harness.settle()
    assert.equal(persisted().repo, alpha.path)
    const gate = Promise.withResolvers<void>()
    waits.repositories = gate.promise
    navigate(2)
    await harness.settle()
    assert.equal(persisted().repo, alpha.path, 'the old catalog cannot fulfill the navigation')
    assert.deepEqual(consumed, [])
    gate.resolve()
    await harness.settle()
    assert.equal(persisted().repo, beta.path)
    assert.equal(persisted().timelineScope, 'repository')
    assert.ok(body.querySelector('.vcs-tiled') == null)
    assert.equal(reads.log.at(-1), beta.path)
    discovery.repositories = [alpha]
    navigate(3)
    await harness.settle()
    assert.match(textOf(body), /turn\.graphUnavailable/u)
    assert.equal(persisted().repo, alpha.path)
    discovery.repositories = [alpha, beta]
    clickHistoryRefresh(harness, body)
    await harness.settle()
    assert.equal(persisted().repo, alpha.path, 'refresh does not replay a consumed recommendation')
    assert.deepEqual(consumed, [2, 3])
    const secondGate = Promise.withResolvers<void>()
    waits.repositories = secondGate.promise
    navigate(4)
    await harness.settle()
    if (body.querySelector(`[data-overview-key="repo:${alpha.path}"]`) === null) {
      await chooseLayout(harness, body, 'repos')
    }
    harness.mouseClick(body.querySelector(`[data-overview-key="repo:${alpha.path}"]`)!)
    assert.deepEqual(consumed, [2, 3, 4], 'an explicit choice consumes pending navigation immediately')
    secondGate.resolve()
    await harness.settle()
    assert.equal(persisted().repo, alpha.path, 'a later explicit choice cancels the pending recommendation')
    assert.deepEqual(consumed, [2, 3, 4])
  })
})

test('turn graph candidates reuse the overview and can be opened with the keyboard', async () => {
  const alpha = tileRepo(tileAlpha, [])
  const beta = tileRepo(tileBeta, [])
  const other = tileRepo('/fixture/other', [])
  await withGitPanel([alpha, beta, other], { width: 620 }, async ({ harness, body, persisted, mountPanel, scopeId }) => {
    const graphs = [{ path: beta.path, name: beta.name, files: 3 }, { path: alpha.path, name: alpha.name, files: 1 }]
    mountPanel({ focusRequest: 1, turnGraph: { scopeId, revision: 1, graphs } })
    await harness.settle()
    const chip = () => body.querySelectorAll('.vcs-state-chip').find(el => textOf(el).startsWith('turn.graphFilter'))
    const row = (path: any) => body.querySelector(`[data-overview-key="repo:${path}"]`)
    assert.equal(chip()!.attributes.get('aria-pressed'), 'true')
    assert.ok(row(other.path) == null)
    assert.deepEqual(body.querySelectorAll('[data-repository]').map(el => el.dataset.repository), [beta.path, alpha.path])
    assert.equal(persisted().repo, alpha.path, 'presenting candidates does not choose a repository for the user')
    harness.keyClick(chip()!)
    assert.equal(chip()!.attributes.get('aria-pressed'), 'false')
    harness.keyClick(chip()!)
    const search = body.querySelector('[aria-label="turn.graphSearch"]')
    search!.props.onChange({ target: { value: 'no match' } })
    assert.ok(row(beta.path) == null)
    mountPanel({ focusRequest: 2, turnGraph: { scopeId, revision: 2, graphs } })
    await harness.settle()
    const choice = row(beta.path)
    assert.ok(harness.document.activeElement === choice, 'a new revision resets the search and focuses the top suggestion')
    assert.ok(harness.keyDown(choice!, 'Enter').prevented)
    await harness.settle()
    assert.equal(persisted().repo, beta.path)
    assert.ok(body.querySelector('.vcs-timeline'))
    mountPanel({ focusRequest: 3 })
    await harness.settle()
    assert.equal(chip(), undefined, 'an ordinary open drops the previous turn filter')
  })
})

test('choosing a repository keeps the turn filter and hands focus to its timeline', async () => {
  const alpha = tileRepo(tileAlpha, [])
  const beta = tileRepo(tileBeta, [])
  const other = tileRepo('/fixture/other', [])
  await withGitPanel([alpha, beta, other], { width: 1200, panelState: { timelineScope: 'all' } }, async ({
    harness, body, persisted, mountPanel, scopeId,
  }) => {
    const graphs = [{ path: beta.path, name: beta.name, files: 3 }, { path: alpha.path, name: alpha.name, files: 1 }]
    mountPanel({ focusRequest: 1, turnGraph: { scopeId, revision: 1, graphs } })
    await harness.settle()
    const chip = () => body.querySelectorAll('.vcs-state-chip').find(el => textOf(el).startsWith('turn.graphFilter'))
    const row = (path: any) => body.querySelector(`[data-overview-key="repo:${path}"]`)
    const assertFiltered = () => {
      assert.equal(chip()!.attributes.get('aria-pressed'), 'true')
      assert.deepEqual(body.querySelectorAll('[data-repository]').map(el => el.dataset.repository), [beta.path, alpha.path])
    }
    harness.keyDown(row(beta.path)!, 'Enter')
    await harness.settle()
    assert.equal(persisted().repo, beta.path)
    assert.equal(persisted().timelineScope, 'repository')
    assertFiltered()
    assert.ok(body.querySelector('.vcs-timeline')!.contains(harness.document.activeElement), 'the kept filter does not hold focus back')

    harness.mouseClick(row(alpha.path)!)
    await harness.settle()
    assert.equal(persisted().repo, alpha.path)
    assert.equal(row(alpha.path)!.attributes.get('aria-current'), 'true')
    assertFiltered()

    await chooseLayout(harness, body, 'history')
    await chooseLayout(harness, body, 'repos')
    assertFiltered()
    assert.ok(harness.document.activeElement === row(alpha.path), 'reopening the column lands on the current repository, not the top suggestion')
  })
})

test('a narrow panel returns from the chosen repository to the same filtered list', async () => {
  const alpha = tileRepo(tileAlpha, [tilePointer('topic', tileTopic, { ahead: 2, unique: 2 })])
  const beta = tileRepo(tileBeta, [], undefined, { ahead: 0, behind: 2 })
  const gamma = tileRepo('/fixture/gamma', [], undefined, { ahead: 0, behind: 1 })
  await withGitPanel([alpha, beta, gamma], {
    width: 500, panelState: { layout: 'repos', expanded: false },
  }, async ({ harness, body, persisted }) => {
    const row = (path: any) => body.querySelector(`[data-overview-key="repo:${path}"]`)
    const chip = (state: any) => body.querySelector(`.vcs-state-chip[data-state="${state}"]`)
    const search = () => body.querySelector('[aria-label="overview.searchLabel"]')
    const listed = () => body.querySelectorAll('[data-repository]').map(el => el.dataset.repository)
    const back = async () => {
      harness.keyDown(harness.document.activeElement, 'ArrowLeft')
      await harness.settle()
    }
    if (search() === null) await readColumn(harness, body, 'repos')
    harness.mouseClick(chip('behind')!)
    search()!.props.onChange({ target: { value: 'beta' } })
    await harness.settle()
    assert.deepEqual(listed(), [beta.path])
    harness.keyDown(row(beta.path)!, 'Enter')
    await harness.settle()
    assert.equal(persisted().repo, beta.path)
    assert.ok(search() == null, 'the timeline replaces the list')

    await back()
    assert.equal(chip('behind')!.attributes.get('aria-pressed'), 'true')
    assert.equal(search()!.props.value, 'beta')
    assert.deepEqual(listed(), [beta.path])
    assert.ok(harness.document.activeElement === row(beta.path))

    // A filter the current repository no longer passes still stays.
    search()!.props.onChange({ target: { value: 'gamma' } })
    await harness.settle()
    await readColumn(harness, body, 'history')
    await readColumn(harness, body, 'repos')
    assert.equal(search()!.props.value, 'gamma')
    assert.deepEqual(listed(), [gamma.path])
    assert.ok(harness.document.activeElement === (body.querySelector('[data-overview-key="all"]')))
  })
})

test('tiling shows all discovered repositories, defaults to attention, and restores a saved directory order', async () => {
  const alpha = tileRepo(tileAlpha, [])
  const beta = tileRepo(tileBeta, [tilePointer('topic', tileTopic, { ahead: 2, unique: 2 })])
  for (const reposOrder of [undefined, 'directory']) {
    await withGitPanel([alpha, beta], { panelState: { reposOrder } }, async ({ harness, body, columns, persisted }) => {
      const directory = [tileAlpha, tileBeta]
      const attention = [...directory].reverse()
      // The order is a menu in the Repositories header; the tiles' chips sit under the header, all seven.
      const trigger = body.querySelector('.vcs-order-button')
      assert.equal(trigger!.attributes.get('aria-haspopup'), 'menu')
      assert.ok((body.querySelector('.vcs-column-head[data-column="repos"]')!.querySelector('.vcs-state-chip')) == null)
      assert.equal(body.querySelector('.vcs-main-tiled')!.querySelectorAll('.vcs-state-chip').length, 7)
      assert.deepEqual(columns(), reposOrder === 'directory' ? directory : attention)
      assert.equal(persisted().reposOrder, reposOrder ?? 'attention')
      harness.mouseClick(trigger!)
      await harness.settle()
      const items = body.querySelector('.vcs-order-menu')!.querySelectorAll('[role="menuitemradio"]')
      assert.deepEqual(items.map(textOf), ['overview.orderAttention', 'overview.orderDirectory'])
      assert.deepEqual(items.map(item => item.attributes.get('aria-checked')), reposOrder === 'directory'
        ? ['false', 'true'] : ['true', 'false'])
      assert.ok(harness.document.activeElement === (items[reposOrder === 'directory' ? 1 : 0]), 'the menu opens on the current order')
      harness.mouseClick(items[reposOrder === 'directory' ? 0 : 1])
      await harness.settle()
      assert.ok(body.querySelector('.vcs-order-menu') == null)
      assert.ok(harness.document.activeElement === trigger, 'choosing an order returns to the menu button')
      assert.deepEqual(columns(), reposOrder === 'directory' ? attention : directory)
      assert.equal(persisted().reposOrder, reposOrder === 'directory' ? 'attention' : 'directory')
      // Escape leaves the order as it is and returns to the button.
      harness.keyDown(trigger!, 'ArrowDown')
      await harness.settle()
      harness.keyDown(harness.document.activeElement, 'Escape')
      await harness.settle()
      assert.ok(body.querySelector('.vcs-order-menu') == null)
      assert.ok(harness.document.activeElement === trigger)
      assert.equal(persisted().reposOrder, reposOrder === 'directory' ? 'attention' : 'directory')

      // The tiles fold History and fill the panel; the layout button ends the Repositories header and wears the tiles.
      assert.equal(shownColumns(body), 'repos')
      assert.ok(body.querySelector('.vcs-timeline') == null, 'no history beside the tiles')
      const reposHead = body.querySelector('.vcs-column-head[data-column="repos"]')
      assert.equal(reposHead!.querySelectorAll('.vcs-layout-button').length, 1)
      assert.equal(body.querySelectorAll('.vcs-layout-button').length, 1)
      assert.equal(reposHead!.querySelector('.vcs-layout-button')!.dataset.layout, 'tiles')
      assert.deepEqual(foldedNames(body, 'repos'), [])
      await chooseLayout(harness, body, 'repos')
      assert.ok(body.querySelector('.vcs-tiled') == null)
      assert.equal(persisted().layout, 'repos', 'leaving the tiles keeps Repositories open as a list')
      assert.equal(shownColumns(body), 'repos history')
      assert.ok(body.querySelector('.vcs-sidebar')!.contains(harness.document.activeElement), 'unfolding History reads it')
    })
  }
})

test('the list orders rows by the same order as the tiles and leaves out states with nothing in them', async () => {
  const alpha = tileRepo(tileAlpha, [tilePointer('side', tileTopic, { ahead: 1, unique: 1 })])
  const beta = tileRepo(tileBeta, [tilePointer('topic', tileTopic, { ahead: 2, unique: 2 })])
  for (const reposOrder of ['attention', 'directory']) {
    await withGitPanel([alpha, beta], { width: 1200, panelState: { layout: 'repos', reposOrder } }, async ({ body }) => {
      const rows = body.querySelector('.vcs-overview-list')!.querySelectorAll('[data-repository]').map(row => row.dataset.repository)
      assert.deepEqual(rows, reposOrder === 'directory' ? [tileAlpha, tileBeta] : [tileBeta, tileAlpha])
      const chips = body.querySelector('.vcs-overview')!.querySelectorAll('.vcs-state-chip')
      assert.ok(chips.length < 7, 'a state with no pointer has no chip in the list')
      assert.ok(chips.every(chip => chip.attributes.get('data-zero') === undefined))
      assert.ok(chips.every(chip => chip.querySelector('kbd') === null), 'number keys belong to the tiles')
    })
  }
})

test('overview navigation restores each repository’s worktrees, commit, range, and timeline scroll', async () => {
  const alphaTree = '/fixture/trees/alpha-preview'
  const betaTree = '/fixture/trees/beta-preview'
  const alpha = tileRepo(tileAlpha, [], [tileTree(tileAlpha), tileTree(alphaTree, { primary: false })])
  const beta = tileRepo(tileBeta, [], [tileTree(tileBeta), tileTree(betaTree, { primary: false })])
  const commits = [tileMain, ...Array.from({ length: 330 }, (_, index) => (index + 100).toString(16).padStart(40, '0'))]
  await withGitPanel([alpha, beta], { width: 1200, panelState: { layout: 'history' }, commits }, async ({ harness, body, persisted, discovery }) => {
    const q = (selector: any) => body.querySelector(selector)
    const repoRow = (path: any) => q(`[data-overview-key="repo:${path}"]`)
    const timelineRow = (index: any) => q(`[data-timeline-index="${index}"]`)
    const worktreeRows = () => body.querySelectorAll('.vcs-worktree-row').map(row => row.attributes.get('title'))
    const timeline = () => q('.vcs-timeline-scroll')
    /** Open a row a little below the top of the view, and return where the view then is. */
    async function setReading(tree: any, ref: any, index: any) {
      harness.mouseClick(q('.vcs-checkout-button')!)
      const menu = q('.vcs-checkout-menu')
      const [primary, sibling] = menu!.querySelectorAll('[role="menuitemcheckbox"]')
      harness.mouseClick(sibling)
      harness.mouseClick(primary)
      assert.deepEqual(worktreeRows(), [tree])
      if (ref === 'HEAD') harness.mouseClick(menu!.querySelectorAll('.vcs-range-option')[1])
      harness.keyDown(harness.document.activeElement, 'Escape')
      await harness.settle()
      if (index > 300) {
        harness.mouseClick(q('.vcs-load-more')!)
        await harness.settle()
      }
      timeline()!.scrollTop = index * DEFAULT_ROW_HEIGHT - 72
      timeline()!.props.onScroll({ currentTarget: timeline() })
      harness.mouseClick(timelineRow(index)!)
      return timeline()!.scrollTop
    }

    await chooseLayout(harness, body, 'repos')
    assert.equal(shownColumns(body), 'repos history', 'a wide panel shows both columns')
    assert.ok(harness.document.activeElement === repoRow(tileAlpha))
    const alphaOffset = await setReading(alphaTree, 'HEAD', 5)
    harness.mouseClick(repoRow(tileBeta)!)
    await harness.settle()
    assert.deepEqual(worktreeRows(), [tileBeta], 'a new repository starts with its own entry worktree')
    assert.equal(timeline()!.scrollTop, 0)
    const betaOffset = await setReading(betaTree, 'all', 308)
    assert.ok(alphaOffset > 0 && betaOffset > alphaOffset)

    for (const [path, tree, ref, index, offset] of [
      [tileAlpha, alphaTree, 'HEAD', 5, alphaOffset], [tileBeta, betaTree, 'all', 308, betaOffset],
    ]) {
      const row = repoRow(path)
      row!.focus()
      assert.ok(harness.keyDown(row!, 'Enter').prevented)
      await harness.settle()
      assert.equal(persisted().repo, path)
      assert.equal(persisted().ref, ref)
      assert.deepEqual(persisted().worktrees, [tree], 'the selected worktree is restored even when its row is offscreen')
      assert.equal(timeline()!.scrollTop, offset)
      assert.equal(timelineRow(index)!.attributes.get('aria-current'), 'true')
      assert.ok(harness.document.activeElement === timelineRow(index))
      if (body.querySelector('.vcs-timeline-step') !== null) {
        assert.ok(harness.keyDown(timelineRow(index)!, 'ArrowLeft').prevented)
        assert.ok(harness.document.activeElement === timelineRow(index), 'left closes the open row first')
      }
      assert.ok(harness.keyDown(timelineRow(index)!, 'ArrowLeft').prevented)
      assert.ok(harness.document.activeElement === row, 'left returns to the overview cursor')
      assert.equal(body.querySelectorAll('.vcs-timeline').length, 1)
    }

    // A saved checkout that vanished while away must not contaminate the next timeline.
    discovery.missingWorktrees = new Set([alphaTree])
    clickHistoryRefresh(harness, body)
    await harness.settle()
    harness.mouseClick(repoRow(tileAlpha)!)
    await harness.settle()
    assert.deepEqual(worktreeRows(), [tileAlpha])
    assert.equal(persisted().repo, tileAlpha)
  })
})

test('the active timeline follows discovery when the current repository disappears', async () => {
  const first = tileRepo('/fixture/first', [])
  const enclosing = { ...tileRepo(tileAlpha, []), enclosing: true }
  const chosen = tileRepo(tileBeta, [])
  await withGitPanel([first, enclosing, chosen], { panelState: { repo: chosen.path, layout: null } }, async ({
    harness, body, reads, persisted, discovery,
  }) => {
    assert.equal(persisted().repo, chosen.path)
    const refresh = async (repositories: any) => {
      discovery.repositories = repositories
      clickHistoryRefresh(harness, body)
      await harness.settle()
    }
    await refresh([first, enclosing, chosen])
    assert.equal(persisted().repo, chosen.path, 'a current repository that still exists stays selected')
    await refresh([first, enclosing])
    assert.equal(persisted().repo, enclosing.path)
    assert.equal(reads.log.at(-1), enclosing.path)
    await refresh([first])
    assert.equal(persisted().repo, first.path)
    assert.equal(reads.log.at(-1), first.path)
    await refresh([])
    assert.equal(persisted().repo, null)
    assert.ok(body.querySelector('.vcs-timeline') == null)
    assert.equal(textOf(body.querySelector('.vcs-repo-title')), 'top.noRepository')
    assert.equal(reads.log.at(-1), first.path, 'empty discovery does not read another repository')
  })
})

test('the overview switches to pending and failed repositories and follows the focused row as it moves', async () => {
  await withHarness({ width: 1200 }, async harness => {
  const failedPath = '/fixture/plugins/failed'
  const alpha = tileRepo(tileAlpha, [tilePointer('topic', tileTopic, { ahead: 2, unique: 2 })])
  const beta = tileRepo(tileBeta, [])
  const failed = tileRepo(failedPath, [])
  const repositories = [alpha, beta, failed]
  const timelineReads: any[] = []
  let stream: any
  const send = (line: any) => { stream.enqueue(new TextEncoder().encode(`${JSON.stringify(line)}\n`)) }
  const finish = () => {
    if (stream === undefined) return
    send({ type: 'done' })
    stream.close()
    stream = undefined
  }
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const query = new URL(url, 'http://127.0.0.1')
    const path = query.searchParams.get('repo')
    switch (query.pathname) {
      case '/api/vcs.repositories':
        return Response.json({ cwd: '/fixture', repositories: repositories.map(repo => ({ ...repo, capabilities: GIT_CAPABILITIES })) })
      case '/api/vcs.overview':
        if (path !== null) return overviewResponse(repositories.filter(repo => repo.path === path))
        return new Response(new ReadableStream({
          start(controller) {
            stream = controller
            // The header must trust discovery, not the transport's count.
            send({ type: 'scope', cwd: '/fixture', repositories: 7 })
          },
        }))
      case '/api/vcs.status':
        return Response.json({ repo: { path }, defaultNode: tileMain, vcs: 'git', capabilities: GIT_CAPABILITIES, total: 0 })
      case '/api/vcs.log':
        timelineReads.push(path)
        return path === failedPath ? Response.json({ error: { code: 'not-a-repo' } }, { status: 400 })
          : Response.json({ commits: [{ sha: tileMain, subject: path, author: 'Ada', authorTime: 1, parents: [], refs: [] }] })
      default:
        return Response.json({})
    }
  }) as typeof fetch
  try {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'overview-stream', t }))
    await harness.settle()
    const q = (selector: any) => harness.document.body.querySelector(selector)
    const row = (path: any) => q(`[data-overview-key="repo:${path}"]`)
    const list = () => q('.vcs-overview-list')
    const active = () => harness.document.activeElement
    const title = () => q('.vcs-repo-title')
    const sections = () => list()!.querySelectorAll('.vcs-overview-section').map(section => textOf(section).split(':')[0])

    assert.equal(shownColumns(harness.document.body), 'repos history')
    assert.ok(row(tileAlpha), 'the default overview lists the current repository before its pointers arrive')
    row(tileAlpha)!.focus()
    assert.equal(textOf(row(tileAlpha)!.querySelector('[data-current]')), 'overview.current')
    assert.match(textOf(q('.vcs-column-meta')), /"count":"3"/u)
    assert.deepEqual(list()!.querySelectorAll('[data-pending]').map(item => item.dataset.repository), repositories.map(repo => repo.path))
    assert.deepEqual(sections(), ['overview.loading.other'])
    const activeStatus = () => list()!.querySelectorAll('[role="status"]').filter(element => textOf(element) !== '')
    const status = activeStatus()
    assert.equal(status.length, 1, 'only the section heading announces while loading')
    const allSync = () => q('.vcs-batch-sync')
    assert.ok(q('[data-all-repositories]')!.querySelector('.vcs-sync') == null, 'the batch sync is the header’s, not the row’s')
    assert.equal(allSync()!.attributes.get('aria-disabled'), 'true')
    assert.equal(allSync()!.attributes.get('title'), 'loading.repositories')
    assert.match(textOf(status[0]), /"count":"3"/u)
    assert.equal(textOf(row(failedPath)!.querySelector('.vcs-overview-repo-name')), 'failed plugins', 'the name leads its directory')
    assert.ok(row(failedPath)!.querySelector('.vcs-repo-name')!.querySelector('.vcs-icon') != null)
    assert.equal(row(failedPath)!.querySelector('.vcs-overview-twist')!.props.disabled, true)
    assert.equal(q('.vcs-overview-pending')!.attributes.get('aria-hidden'), 'true')

    harness.keyDown(active(), 'ArrowDown')
    assert.ok(active() === row(tileBeta))
    harness.keyDown(active(), 'Enter')
    await harness.settle()
    assert.equal(textOf(title()), beta.name)
    assert.deepEqual(timelineReads, [tileAlpha, tileBeta])
    assert.ok(row(tileBeta)!.attributes.has('data-pending'), 'the timeline switches before overview data arrives')
    assert.ok(q('.vcs-sidebar')!.contains(active()))
    harness.keyDown(active(), 'ArrowLeft')
    assert.ok(q('.vcs-sidebar')!.contains(active()), 'left closes the open row first')
    harness.keyDown(active(), 'ArrowLeft')
    assert.ok(active() === row(tileBeta))

    send({ type: 'repository', repository: alpha })
    send({ type: 'repository', repository: beta })
    await harness.settle()
    assert.deepEqual(sections(), ['overview.attention.one', 'overview.loading.one', 'overview.quietTitle.one'])
    assert.ok(row(tileBeta)!.classList.contains('vcs-overview-quiet-row'))
    assert.equal(row(tileBeta)!.attributes.get('aria-current'), 'true')
    assert.ok(active() === row(tileBeta), 'settling into the quiet group preserves focus')
    assert.equal(row(tileBeta)!.props.tabIndex, 0)

    send({ type: 'error', path: failedPath, registered: true, error: { code: 'not-a-repo' } })
    send({ type: 'error', path: '/fixture/not-discovered', registered: false, error: { code: 'timeout' } })
    finish()
    await harness.settle()
    assert.equal(activeStatus().length, 0)
    assert.deepEqual(list()!.querySelectorAll('[data-repository]').map(item => item.dataset.repository), [tileAlpha, failedPath, tileBeta])
    assert.ok(row(failedPath)!.attributes.has('data-failed'))
    assert.equal(textOf(row(failedPath)!.querySelector('.vcs-overview-error')), 'error.notARepo')
    assert.ok(row('/fixture/not-discovered') == null)
    // An unlisted repository's failed read stays silent, as before the overview navigated.
    assert.deepEqual(list()!.querySelectorAll('.vcs-note').map(textOf), [])
    harness.mouseClick(row(failedPath)!)
    await harness.settle()
    assert.equal(textOf(title()), 'failed plugins')
    assert.equal(timelineReads.at(-1), failedPath)
    assert.match(textOf(q('.vcs-timeline-note')), /history\.error.*error\.notARepo/u)
  } finally {
    finish()
  }
  })
})

test('restoring an open overview expands the current quiet group and sets its cursor without taking focus', async () => {
  const alpha = tileRepo(tileAlpha, [tilePointer('topic', tileTopic, { ahead: 2, unique: 2 })])
  const beta = tileRepo(tileBeta, [])
  await withGitPanel([alpha, beta], { width: 1200, panelState: { layout: 'repos', repo: tileBeta } }, async ({ harness, body }) => {
    const current = body.querySelector(`[data-overview-key="repo:${tileBeta}"]`)
    assert.ok(current!.classList.contains('vcs-overview-quiet-row'))
    assert.equal(current!.props.tabIndex, 0)
    assert.equal(textOf(current!.querySelector('[data-current]')), 'overview.current')
    assert.ok(harness.document.activeElement === body, 'restoring the layout is not an explicit overview focus request')
  })
})

test('the in-sync heading folds its group on the same button and holds the fold while the current repository stays', async () => {
  const alpha = tileRepo(tileAlpha, [tilePointer('topic', tileTopic, { ahead: 2, unique: 2 })])
  const beta = tileRepo(tileBeta, [])
  await withGitPanel([alpha, beta], { width: 1200, panelState: { layout: 'repos', repo: tileBeta } }, async ({ harness, body }) => {
    const q = (selector: any) => body.querySelector(selector)
    const row = () => q(`[data-overview-key="repo:${tileBeta}"]`)
    const heading = q('.vcs-overview-quiet-heading')
    assert.ok(row(), 'the current in-sync repository opens the group')
    assert.equal(heading!.attributes.get('aria-expanded'), 'true')
    assert.match(textOf(heading), /^overview\.quietTitle\.one/u)

    heading!.focus()
    harness.keyClick(heading!)
    await harness.settle()
    assert.ok(row() == null, 'folding hides the in-sync rows, the current one included')
    const summary = q('.vcs-overview-quiet')
    assert.equal(summary, heading, 'the heading turns into the summary in place')
    assert.equal(summary!.attributes.get('aria-expanded'), 'false')
    assert.match(textOf(summary), /overview\.quiet\.one/u)
    assert.ok(harness.document.activeElement === summary, 'focus stays on the toggle')
    assert.equal(q('.vcs-overview-quiet-heading'), null)
    harness.mouseClick(q(`[data-overview-key="repo:${tileAlpha}"]`)!)
    await harness.settle()
    assert.equal(shownColumns(body), 'repos history', 'a choice beside History keeps the list on show')
    assert.ok(row() == null, 'switching to a repository that needs attention keeps the fold')

    summary!.focus()
    harness.keyClick(summary!)
    await harness.settle()
    assert.equal(q('.vcs-overview-quiet-heading'), summary)
    assert.equal(summary!.attributes.get('aria-expanded'), 'true')
    assert.ok(row())
    assert.ok(harness.document.activeElement === summary)
  })
})

test('a narrow panel reads Repositories alone and moves the reading to History on any choice', async () => {
  const alpha = tileRepo(tileAlpha, [])
  const beta = tileRepo(tileBeta, [tilePointer('topic', tileTopic, { ahead: 2, unique: 2 })])
  await withGitPanel([alpha, beta], { width: 700, panelState: { layout: null } }, async ({ harness, body, reads, persisted }) => {
    const q = (selector: any) => body.querySelector(selector)
    const open = async () => {
      await chooseLayout(harness, body, 'repos')
      assert.equal(shownColumns(body), 'repos')
    }
    assert.equal(shownColumns(body), 'repos', 'a first listing with a choice starts at Repositories')
    assert.ok(harness.document.activeElement === q(`[data-overview-key="repo:${tileAlpha}"]`),
      'keyboard focus lands on the list rather than a folded timeline')
    harness.mouseClick(q(`[data-overview-key="repo:${tileBeta}"]`)!)
    await harness.settle()
    assert.equal(persisted().repo, tileBeta)
    assert.equal(shownColumns(body), 'history')
    assert.deepEqual(foldedNames(body, 'history'), ['repos'], 'History names the Repositories column the width hides')
    assert.ok(q('.vcs-sidebar')!.querySelector('.vcs-layout-button') != null, 'the lone column ends with the layout button')
    assert.equal(persisted().layout, 'repos', 'the reading moved right; nothing was folded')
    assert.equal(reads.log.at(-1), tileBeta)

    await open()
    const before = reads.log.length
    const current = q(`[data-overview-key="repo:${tileBeta}"]`)
    assert.ok(harness.document.activeElement === current)
    assert.ok(harness.keyDown(current!, 'Enter').prevented)
    await harness.settle()
    assert.equal(persisted().repo, tileBeta)
    assert.equal(shownColumns(body), 'history')
    assert.equal(reads.log.length, before, 'choosing the current row does not switch or reread the timeline')
    assert.ok(q('.vcs-sidebar')!.contains(harness.document.activeElement),
      `focus after choosing: ${harness.document.activeElement?.tagName} ${harness.document.activeElement?.props?.className}`)
  })
})

test('floating menus survive internal scroll, close on outside scroll/blur, and disable push without upstream', async () => {
  await withHarness({ width: 1000, fakeWindow: true }, async harness => {
  const sha = 'd'.repeat(40)
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/api/vcs.repositories') {
      return json({
        cwd: '/repo',
        truncated: false,
        repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
      })
    }
    if (parsed.pathname === '/api/vcs.status') {
      return json({
        repo: { path: '/repo', name: 'repo' },
        vcs: 'git',
        capabilities: GIT_CAPABILITIES,
        defaultNode: sha,
        branch: { name: 'main', oid: sha, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
        groups: { staged: [], unstaged: [], untracked: [] },
        total: 0,
        truncated: false,
      })
    }
    if (parsed.pathname === '/api/vcs.branches') {
      return json({ truncated: false, branches: [{ name: 'main', current: true }, { name: 'topic', current: false }] })
    }
    if (parsed.pathname === '/api/vcs.log') {
      return json({
        truncated: false,
        nextSkip: null,
        commits: [{ sha, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'init' }],
      })
    }
    if (parsed.pathname === '/api/vcs.commit') {
      return json({
        truncated: false,
        commit: { sha, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, committer: 'Ada', committerTime: 1_700_000_000_000, subject: 'init', message: '', files: [] },
      })
    }
    return json({ kind: 'text', path: 'a.js', before: true, after: true, hunks: [] })
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-menu', t, locale: 'en-US' }))
    await harness.settle()
    const body = harness.document.body
    const checkoutBtn = body.querySelector('.vcs-checkout-button')
    assert.ok(checkoutBtn != null)

    // Header checkout menu ignores both internal and external scroll (so toggling worktrees
    // or history range does not dismiss it mid-interaction) and closes on Escape.
    checkoutBtn!.props.onClick()
    await harness.settle()
    const checkoutMenu = body.querySelector('.vcs-checkout-menu')
    assert.ok(checkoutMenu != null)
    const branchItem = checkoutMenu!.querySelector('[data-branch-item]')
    assert.ok(branchItem != null)
    harness.fakeWindow!.dispatch('scroll', { target: branchItem }, true)
    await harness.settle()
    assert.ok(body.querySelector('.vcs-checkout-menu') != null, 'internal scroll keeps checkout menu open')
    harness.fakeWindow!.dispatch('scroll', { target: body }, true)
    await harness.settle()
    assert.ok(body.querySelector('.vcs-checkout-menu') != null, 'external scroll keeps checkout menu open for multi-step toggles')
    harness.keyDown(checkoutMenu!, 'Escape')
    await harness.settle()
    assert.ok(body.querySelector('.vcs-checkout-menu') == null)

    // RefActionsMenu for current branch without upstream disables Push with reason,
    // stays open on internal scroll, and closes on Tab/blur outside the menu.
    checkoutBtn!.props.onContextMenu({ clientX: 40, clientY: 50, preventDefault() {}, stopPropagation() {} })
    await harness.settle()
    const opsMenu = body.querySelector('.vcs-ref-ops')
    assert.ok(opsMenu != null)
    const opsItems = opsMenu!.querySelectorAll('[data-ops-item]')
    const pushItem = opsItems.find(item => textOf(item) === 'branch.push')
    assert.ok(pushItem != null)
    assert.equal(pushItem!.attributes.get('aria-disabled'), 'true')
    assert.equal(pushItem!.attributes.get('title'), 'top.syncNoUpstream')

    harness.fakeWindow!.dispatch('scroll', { target: opsItems[0] }, true)
    await harness.settle()
    assert.ok(body.querySelector('.vcs-ref-ops') != null, 'internal scroll keeps ref ops menu open')

    opsMenu!.props.onBlur({ currentTarget: opsMenu, relatedTarget: null })
    await harness.settle()
    assert.ok(body.querySelector('.vcs-ref-ops') == null, 'blur outside ref ops closes the menu')
  })
})

test('the open row opens the menus of its refs, and its step takes the refs behind +N', async () => {
  await withHarness({ width: 1000, fakeWindow: true }, async harness => {
  const sha = 'e'.repeat(40)
  const refs = [
    { name: 'main', kind: 'branch', current: true },
    { name: 'origin/main', kind: 'remote', remote: 'origin', branch: 'main' },
    { name: 'v1.0', kind: 'tag' },
    { name: 'v2.0', kind: 'tag' },
    { name: 'v3.0', kind: 'tag' },
  ]
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/api/vcs.repositories') {
      return json({
        cwd: '/repo',
        truncated: false,
        repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
      })
    }
    if (parsed.pathname === '/api/vcs.status') {
      return json({
        repo: { path: '/repo', name: 'repo' },
        vcs: 'git',
        capabilities: GIT_CAPABILITIES,
        defaultNode: sha,
        branch: { name: 'main', oid: sha, detached: false, unborn: false, upstream: 'origin/main', ahead: 0, behind: 0 },
        groups: { staged: [], unstaged: [], untracked: [] },
        total: 0,
        truncated: false,
      })
    }
    if (parsed.pathname === '/api/vcs.log') {
      return json({
        truncated: false,
        nextSkip: null,
        commits: [{ sha, parents: [], refs, author: 'Ada', authorTime: 1_700_000_000_000, subject: 'release' }],
      })
    }
    if (parsed.pathname === '/api/vcs.commit') {
      return json({
        truncated: false,
        commit: { sha, parents: [], refs, author: 'Ada', authorTime: 1_700_000_000_000, committer: 'Ada', committerTime: 1_700_000_000_000, subject: 'release', message: '', files: [] },
      })
    }
    return json({ kind: 'text', path: 'a.js', before: true, after: true, hunks: [] })
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-refs', t, locale: 'en-US' }))
    await harness.settle()

    const body = harness.document.body
    const timeline = body.querySelector('.vcs-timeline')
    const detail = body.querySelector('.vcs-detail')
    assert.ok(timeline != null)
    assert.ok(detail != null)

    // The badges lie beside the row's button, not inside it, and a pushed branch is one badge of two parts.
    const row = timeline!.querySelector('[data-timeline-index="1"]')
    assert.equal(row!.querySelectorAll('.vcs-ref').length, 0)
    const meta = timeline!.querySelector('.vcs-timeline-meta-open')
    const badges = meta!.querySelectorAll('.vcs-ref-button')
    assert.deepEqual(badges.map(textOf), ['main', 'origin', 'v1.0', 'v2.0'])
    assert.equal(badges[1].attributes.get('aria-label'), 'origin/main')
    const more = meta!.querySelector('.vcs-ref-more')
    assert.equal(textOf(more), '+1')
    assert.ok(more!.attributes.get('title')!.includes('v3.0'))
    const below = detail!.querySelector('.vcs-node-rest')!.children.filter(item => (item as FakeElement)!.props.hidden !== true)
    assert.deepEqual(below.map(textOf), ['v3.0'], 'the step repeats no badge that the row shows')

    // A badge opens its own menu without closing the row, and Escape restores focus to it.
    for (const [badge, kind, name] of [[badges[1], 'remote', 'origin/main'], [(below[0] as FakeElement)!.querySelector('.vcs-ref-button'), 'tag', 'v3.0']]) {
      harness.mouseClick(badge as FakeElement)
      await harness.settle()
      const menu = body.querySelector('.vcs-ref-ops')
      assert.deepEqual([menu!.attributes.get('data-ref-kind'), textOf(menu!.querySelector('.vcs-ref-ops-name'))], [kind, name])
      harness.keyDown(harness.document.activeElement, 'Escape')
      await harness.settle()
      assert.ok(body.querySelector('.vcs-ref-ops') == null)
      assert.ok(harness.document.activeElement === badge)
      assert.equal(row!.attributes.get('aria-expanded'), 'true')
    }

    // Rejected: Enter on a badge is the badge's, not the timeline's.
    const enter = harness.keyDown(badges[0], 'Enter')
    assert.notEqual((enter as any)?.defaultPrevented, true)
  })
})

test('ReposHeader names the scope in its title row and keeps its actions in the tools row', async () => {
  await withHarness(async harness => {
    const { ReposHeader } = await loadClientModule('src/react/overview/ReposHeader.tsx', harness)
    const calls: any[] = []
    const render = (props = {}) => harness.mount(harness.react.createElement(ReposHeader, {
      cwd: '/work/project',
      repositories: [{ path: '/work/project/a', name: 'a' }, { path: '/work/project/b', name: 'b' }],
      unlisted: null,
      views: [],
      onManageRepositories: () => { calls.push('manage') },
      order: 'attention',
      onOrder: (order: any) => { calls.push(`order:${order}`) },
      t,
      ...props,
    }))
    const body = harness.document.body
    const head = () => body.querySelector('.vcs-column-head')
    const titleRow = () => head()!.querySelector('.vcs-column-title-row')
    // The order menu sits in a wrapper with the menu it opens; the other actions are buttons.
    const labels = (part: any) => head()!.querySelector(`.vcs-column-tools-${part}`)!.children
      .map(child => (child as FakeElement)!.classList.contains('vcs-picker-wrap') ? (child as FakeElement)!.querySelector('.vcs-order-button') : child)
      .map(button => (button as FakeElement)!.attributes.get('aria-label'))
    render()
    assert.equal(head()!.dataset.column, 'repos')
    assert.equal(textOf(titleRow()!.querySelector('.vcs-column-title')), 'project')
    assert.equal(titleRow()!.querySelector('.vcs-column-title')!.attributes.get('title'), '/work/project')
    assert.match(textOf(titleRow()!.querySelector('.vcs-column-meta')), /^all\.count\.other.*"count":"2"/u)
    assert.equal(titleRow()!.querySelectorAll('[type="button"]').length, 0, 'the title row names; it holds no control')
    // The order is used often and starts the row; management is rare and ends it. Tiling and folding live in the layout menu.
    assert.deepEqual(labels('start'), ['overview.order'])
    assert.deepEqual(labels('end'), ['repositoryConfig.manage'])
    harness.mouseClick(head()!.querySelector('.vcs-overview-manage')!)
    assert.deepEqual(calls, ['manage'])
    for (const retired of ['.vcs-tile-button', '.vcs-column-fold', '.vcs-title-jump', '.vcs-layout-button']) {
      assert.ok(head()!.querySelector(retired) == null, `Repositories carries no ${retired}`)
    }

    // A load limit makes the count a floor, and the host's scope control replaces the scope name.
    const leading = harness.react.createElement('span', { className: 'host-scope-crumb' }, 'alpha')
    render({ unlisted: { limit: 2 }, leading })
    assert.match(textOf(head()!.querySelector('.vcs-column-meta')), /^overview\.countUnlisted\./u)
    assert.equal((head()!.querySelector('.vcs-column-subject')!.children[0] as FakeElement)!.props.className, 'host-scope-crumb')
    assert.ok(head()!.querySelector('.vcs-column-title') == null)

    // Without a scope name the count is the title; without a scope the column takes its own name.
    render({ leading: false })
    assert.match(textOf(head()!.querySelector('.vcs-column-title')), /^all\.count\.other.*"count":"2"/u)
    assert.ok(head()!.querySelector('.vcs-column-meta') == null)
    render({ cwd: null })
    assert.equal(textOf(head()!.querySelector('.vcs-column-title')), 'overview.title')
  })
})

test('BatchSyncNote draws only the outcomes a batch had', async () => {
  await withHarness(async harness => {
    const { BatchSyncNote } = await loadClientModule('src/react/overview/BatchSyncButton.tsx', harness)
    const shown = (result: any, props = {}) => {
      harness.mount(harness.react.createElement(BatchSyncNote, { syncing: false, action: 'sync', range: 'all', result, t, ...props }))
      return harness.document.body.querySelectorAll('.vcs-batch-tally').map(tally => [tally.dataset.tone, textOf(tally)])
    }
    const result = (succeeded: any, failed: any, skipped = 0) => ({ succeeded, failed, skipped, pushed: 0, pulled: 0 })
    assert.deepEqual(shown(null), [])
    assert.deepEqual(shown(result(3, [])), [['success', '3']], 'no failure, no warning')
    assert.deepEqual(shown(result(3, ['/a', '/b'])), [['success', '3'], ['error', '2']])
    assert.deepEqual(shown(result(0, ['/a'])), [['error', '1']], 'a batch that only failed shows no check')
    assert.deepEqual(shown(result(0, [], 2)), [['success', '0']], 'a batch that skipped everything still reports')
    assert.deepEqual(shown(result(3, ['/a']), { syncing: true }), [], 'the next batch clears the last counts')
  })
})

test('LayoutMenu opens on the chosen layout, closes back to its button, and offers columns in turn only when asked', async () => {
  await withHarness(async harness => {
    const { LayoutMenu } = await loadClientModule('src/react/LayoutMenu.tsx', harness)
    const calls: any[] = []
    const render = (props = {}) => harness.mount(harness.react.createElement(LayoutMenu, {
      layout: 'history', width: 0, onLayout: (layout: any) => { calls.push(`layout:${layout}`) }, t, ...props,
    }))
    const body = harness.document.body
    const trigger = () => body.querySelector('.vcs-layout-button')
    render()
    assert.equal(trigger()!.dataset.layout, 'history', 'the button wears the chosen layout')
    assert.equal(trigger()!.attributes.get('aria-haspopup'), 'menu')
    harness.keyDown(trigger()!, 'ArrowDown')
    await harness.settle()
    const items = body.querySelectorAll('.vcs-layout-item')
    assert.deepEqual(items.map(item => item.dataset.layout), ['repos', 'history', 'tiles'])
    assert.deepEqual(items.map(textOf), ['layout.repos', 'layout.history', 'layout.tiles'])
    assert.ok(harness.document.activeElement === items[1], 'the menu opens on the chosen layout')
    // Before the panel is measured no layout is called too wide.
    assert.deepEqual(items.map(item => item.attributes.get('aria-description')), [undefined, undefined, undefined])
    assert.ok(body.querySelector('.vcs-layout-reading') == null)
    harness.keyDown(harness.document.activeElement, 'Escape')
    await harness.settle()
    assert.ok(body.querySelector('.vcs-layout-menu') == null)
    assert.ok(harness.document.activeElement === trigger(), 'Escape returns to the button')
    assert.deepEqual<any>(calls, [])

    // Choosing a layout closes the menu and leaves focus to the column it opens.
    harness.mouseClick(trigger()!)
    await harness.settle()
    harness.mouseClick(body.querySelector('.vcs-layout-item[data-layout="tiles"]')!)
    await harness.settle()
    assert.deepEqual(calls, ['layout:tiles'])
    assert.ok(body.querySelector('.vcs-layout-menu') == null)

    // A panel narrower than its layout lists the layout's columns, marks the one on show, and reads the chosen one.
    render({ layout: 'repos', width: 500, reading: { current: 'repos', onRead: (column: any) => { calls.push(`read:${column}`) } } })
    harness.mouseClick(trigger()!)
    await harness.settle()
    assert.equal(body.querySelector('.vcs-layout-item[data-layout="history"]')!.attributes.get('aria-description'), undefined, 'History alone fits')
    assert.match(body.querySelector('.vcs-layout-item[data-layout="repos"]')!.attributes.get('aria-description')!, /^layout\.narrow/u)
    const reading = body.querySelectorAll('.vcs-layout-reading')
    assert.deepEqual(reading.map(item => [item.dataset.column, item.attributes.get('aria-checked')]),
      [['repos', 'true'], ['history', 'false']])
    assert.deepEqual(reading.map(textOf), ['column.repos', 'column.history'])
    harness.mouseClick(reading[1])
    await harness.settle()
    assert.equal(calls.at(-1), 'read:history')
    assert.ok(body.querySelector('.vcs-layout-menu') == null)
  })
})

test('HistoryHeader names the repository in its title row and the folded columns before it', async () => {
  await withHarness({ width: 300 }, async harness => {
    const { HistoryHeader } = await loadClientModule('src/react/HistoryHeader.tsx', harness)
    const calls: any[] = []
    const render = (repository: any, props = {}) => harness.mount(harness.react.createElement(HistoryHeader, {
      repository, cwd: '/project', refreshing: false, onRefresh: () => { calls.push('refresh') }, t, ...props,
    }))
    const body = harness.document.body
    const head = () => body.querySelector('.vcs-column-head')
    const title = () => head()!.querySelector('.vcs-repo-title')
    render({ path: '/project/backend/shared', name: 'shared' })
    assert.equal(head()!.dataset.column, 'history')
    const icons = () => title()!.querySelectorAll('.vcs-icon').length
    assert.equal(textOf(title()), 'shared backend', 'the name leads and its directory follows')
    assert.equal(textOf(title()!.querySelector('.vcs-repo-dir')), 'backend')
    assert.equal(icons(), 1, 'the repository icon stands before the name')
    assert.equal(title()!.attributes.get('title'), 'backend/shared')
    assert.equal(title()!.props.onClick, undefined, 'the repository is a name, not a control: Repositories chooses it')
    assert.equal(head()!.querySelector('.vcs-column-title-row')!.querySelectorAll('[type="button"]').length, 0)
    const end = head()!.querySelector('.vcs-column-tools-end')!.children
      .map(child => (child as FakeElement)!.classList.contains('vcs-picker-wrap') ? (child as FakeElement)!.querySelector('.vcs-history-more') : child)
    assert.deepEqual(end.map(button => (button as FakeElement)!.attributes.get('aria-label')), ['history.more'])
    harness.mouseClick(end[0] as FakeElement)
    assert.ok((body.querySelector('.vcs-history-more-menu')?.querySelector('[aria-label="repositoryConfig.manage"]')) == null)
    assert.ok(body.querySelector('.vcs-menu-item-keys') == null, 'without a host shortcut the item names no key')
    assert.equal(body.querySelector('[aria-label="top.refresh"]')!.attributes.get('aria-keyshortcuts'), undefined)
    harness.mouseClick(body.querySelector('[aria-label="top.refresh"]')!)
    assert.deepEqual(calls, ['refresh'])

    // The host's refresh shortcut is named beside the item, as an application menu does.
    render({ path: '/project/backend/shared', name: 'shared' }, {
      refreshShortcut: { keys: ['Ctrl', '+', 'Alt', '+', 'R'], aria: 'Control+Alt+R' },
    })
    harness.mouseClick(head()!.querySelector('.vcs-history-more')!)
    const refreshItem = body.querySelector('[aria-label="top.refresh"]')
    assert.equal(refreshItem!.attributes.get('aria-keyshortcuts'), 'Control+Alt+R')
    const keys = refreshItem!.querySelector('.vcs-menu-item-keys')
    assert.equal(keys!.attributes.get('aria-hidden'), 'true')
    assert.deepEqual(keys!.children.map(key => (key as FakeElement)!.tagName), ['KBD', 'KBD', 'KBD', 'KBD', 'KBD'])
    assert.deepEqual(keys!.children.map(textOf), ['Ctrl', '+', 'Alt', '+', 'R'])
    harness.mouseClick(refreshItem!)
    assert.deepEqual(calls, ['refresh', 'refresh'])

    // A binding the host cannot present, such as an unbound command, names nothing.
    render({ path: '/project/backend/shared', name: 'shared' }, { refreshShortcut: { keys: [], aria: undefined } })
    harness.mouseClick(head()!.querySelector('.vcs-history-more')!)
    assert.ok(body.querySelector('.vcs-menu-item-keys') == null)
    assert.equal(body.querySelector('[aria-label="top.refresh"]')!.attributes.get('aria-keyshortcuts'), undefined)
    harness.mouseClick(head()!.querySelector('.vcs-history-more')!)
    assert.ok(head()!.querySelector('.vcs-column-fold') == null, 'folding belongs to the layout menu')

    // When Repositories is folded, the history overflow menu also exposes repository management.
    render({ path: '/project/backend/shared', name: 'shared' }, {
      onManageRepositories: () => { calls.push('manage') },
    })
    harness.mouseClick(head()!.querySelector('.vcs-history-more')!)
    harness.mouseClick(body.querySelector('[aria-label="repositoryConfig.manage"]')!)
    assert.equal(calls.at(-1), 'manage')

    render({ path: '/project', name: 'project' })
    assert.equal(textOf(title()), 'project', 'the repository at the workspace root keeps its name')
    assert.equal(title()!.attributes.get('title'), undefined, 'the session directory has no path line')
    render({ path: '/elsewhere/shared', name: 'shared' })
    assert.equal(textOf(title()), 'shared', 'a repository outside the workspace keeps its name')
    assert.equal(title()!.attributes.get('title'), '/elsewhere/shared')
    render(null)
    assert.equal(textOf(title()), 'top.noRepository')
    assert.equal(icons(), 0, 'no repository, no repository icon')
    render(null, { allRepositoryCount: 2 })
    assert.equal(textOf(title()), 'all.title')
    assert.equal(icons(), 1, 'all repositories carry the stacked icon of their row')

    // A folded Repositories column is named before the subject, with its path in the tooltip; it is text, not a button.
    render({ path: '/project/backend/shared', name: 'shared' }, {
      folded: [{ id: 'repos', label: 'project', detail: '/project' }],
    })
    const row = head()!.querySelector('.vcs-column-title-row')
    assert.equal((row!.children[0] as FakeElement)!.props.className, 'vcs-column-context')
    const name = row!.querySelector('.vcs-column-context-name')
    assert.equal(name!.tagName, 'SPAN')
    assert.equal(name!.dataset.column, 'repos')
    assert.equal(textOf(name), 'project')
    assert.equal(name!.attributes.get('title'), '/project')
    assert.equal(row!.querySelectorAll('[type="button"]').length, 0)
  })
})

test('a repository leads with its name in History', async () => {
  const nested = '/fixture/packages/deadbeaf'
  await withGitPanel([tileRepo(nested, []), tileRepo(tileAlpha, [])], {
    width: 1000, panelState: { repo: nested, layout: 'history' },
  }, async ({ body }) => {
    const name = body.querySelector('.vcs-repo-title')
    assert.equal(textOf(name), 'deadbeaf packages')
    assert.equal(name!.querySelectorAll('.vcs-icon').length, 1)
    assert.equal(name!.attributes.get('title'), 'packages/deadbeaf')
  })
})

test('RepoAtelier offers the host view jump in the layout menu and leaves titles and the SHA as names', async () => {
  const sha = 'a'.repeat(40)
  const copied: any[] = []
  const savedClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    value: { writeText: async (text: any) => { copied.push(text) } },
    configurable: true,
  })
  const jumps = []
  try {
    await withGitPanel([tileRepo(tileAlpha, [])], {
      width: 1000,
      panelState: { repo: tileAlpha, layout: 'history' },
      commits: [sha],
    }, async ({ harness, body }) => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      const viewJump = { direction: 'up-left', label: 'jump.workbench', title: 'Open in workbench', onJump: () => { jumps.push('up') } }
      harness.mount(harness.react.createElement(RepoAtelier, {
        scopeId: 'tiled-git', t, locale: 'en-US', viewJump,
      }))
      await harness.settle()
      const jumpItem = () => inLayoutMenu(harness, body, () => {
        const item = body.querySelector('.vcs-view-jump')
        assert.ok(item != null, 'the layout menu ends with the host jump')
        assert.equal(item!.dataset.direction, 'up-left')
        assert.equal(textOf(item), 'jump.workbench')
        assert.equal(item!.attributes.get('title'), 'Open in workbench')
        harness.mouseClick(item!)
      })

      // No title carries the jump; the layout menu does.
      assert.equal(shownColumns(body), 'history')
      assert.ok(body.querySelector('.vcs-title-jump') == null)
      assert.equal(textOf(body.querySelector('.vcs-sidebar')!.querySelector('.vcs-repo-title')), 'alpha')
      await jumpItem()
      assert.equal(jumps.length, 1)
      assert.ok(body.querySelector('.vcs-layout-menu') == null, 'the jump closes the menu')

      // A commit's SHA only copies.
      harness.mouseClick(body.querySelector('[data-timeline-index="1"]')!)
      await harness.settle()
      assert.ok(body.querySelector('.vcs-sha-jump') == null)
      const shaButton = body.querySelector('.vcs-timeline-meta-open')!.querySelector('.vcs-copy-id')
      assert.match(textOf(shaButton), new RegExp(sha.slice(0, 7), 'u'))
      harness.mouseClick(shaButton!)
      await harness.settle()
      assert.deepEqual(copied, [sha])
      assert.equal(jumps.length, 1)
      assert.equal(body.querySelector('[data-timeline-index="1"]')!.attributes.get('aria-expanded'), 'true', 'nor does it close the row')
    })
  } finally {
    if (savedClipboard === undefined) delete (globalThis.navigator as any).clipboard
    else Object.defineProperty(globalThis.navigator, 'clipboard', savedClipboard)
  }
})

test('the worktree menu keeps its icon action in the header and explains only locked rows', async () => {
  await withHarness({ width: 300 }, async harness => {
    const { HistoryHeader } = await loadClientModule('src/react/HistoryHeader.tsx', harness)
    const worktrees = [
      { path: '/project', name: 'project', branch: 'main' },
      { path: '/topic', name: 'topic', branch: 'topic' },
    ]
    const ranges = [
      { value: 'all', label: 'history.all', title: 'history.allTitle' },
      { value: 'HEAD', label: 'history.selectedWorktrees', title: 'history.selectedWorktreesTitle' },
    ]
    const created = []
    const render = (checkedPaths: any) => harness.mount(harness.react.createElement(HistoryHeader, {
      onFold: () => {},
      repository: { path: '/project', name: 'project' },
      cwd: '/project',
      capabilities: { ranges, worktreeCreate: true },
      refMode: 'all',
      onRefMode: () => {},
      worktrees,
      checkedPaths,
      sessionPath: '/project',
      onToggleWorktree: () => {},
      onCreateWorktree: (restoreFocus: any) => { created.push(restoreFocus) },
      onWorktreeActions: () => {},
      repoBusy: false,
      worktreeBusy: false,
      t,
    }))
    const body = harness.document.body
    render(['/project'])

    harness.mouseClick(body.querySelector('.vcs-checkout-button')!)
    const checkoutMenu = () => body.querySelector('.vcs-checkout-menu')
    const pickerHeader = checkoutMenu()!.querySelector('.vcs-picker-header')
    assert.equal(textOf(pickerHeader!.querySelector('.vcs-picker-header-title')), 'history.commitsLabel')
    const worktreeSection = checkoutMenu()!.querySelector('.vcs-worktree-section')
    const create = worktreeSection!.querySelector('.vcs-worktree-create')
    assert.ok(create!.classList.contains('vcs-picker-action'))
    assert.equal(create!.attributes.get('aria-label'), 'worktree.createWorktree')
    assert.equal(create!.attributes.get('aria-keyshortcuts'), '+')
    assert.equal(textOf(create), 'worktree.new')
    assert.equal(textOf(checkoutMenu()!.querySelector('.vcs-picker-item-badge')), 'top.sessionWorktree')
    const notes = () => checkoutMenu()!.querySelectorAll('.vcs-picker-menu-note').map(textOf)
    assert.deepEqual(notes(), ['top.keepWorktree'], 'the note explains the one locked row')

    render(['/project', '/topic'])
    assert.ok(checkoutMenu() != null)
    assert.deepEqual(notes(), [], 'with no row locked the note stays away')
    harness.keyClick(create!)
    assert.equal(created.length, 1)
  })
})

test('HistoryHeader unified checkout menu covers compact, removable, unborn, sibling dedup, and Jujutsu badges', async () => {
  await withHarness({ width: 320 }, async harness => {
    const { HistoryHeader } = await loadClientModule('src/react/HistoryHeader.tsx', harness)
    const body = harness.document.body
    const base = {
      onFold: () => {},
      repository: { path: '/project', name: 'project' },
      cwd: '/project',
      refMode: 'all',
      onRefMode: () => {},
      onRefresh: () => {},
      refreshing: false,
      onToggleWorktree: () => {},
      onCreateWorktree: () => {},
      onWorktreeActions: () => {},
      onSync: () => {},
      branches: [{ name: 'main', current: true }],
      branchesStatus: 'ready',
      t,
    }
    const mount = (props: any) => harness.mount(harness.react.createElement(HistoryHeader, { ...base, ...props }))
    const open = () => {
      harness.mouseClick(body.querySelector('.vcs-checkout-button')!)
      return body.querySelector('.vcs-checkout-menu')
    }

    // 1. Single removable Git worktree (e.g. linked checkout of a bare repo) keeps its row visible
    //    and pairs checkout (without a chevron) alongside sync inside one segmented pill.
    mount({
      capabilities: { ...GIT_CAPABILITIES },
      status: { branch: { name: 'main', oid: 'a'.repeat(40), detached: false, unborn: false } },
      worktrees: [{ path: '/project', name: 'project', branch: 'main', head: 'a'.repeat(40), primary: false, canRemove: true }],
      checkedPaths: ['/project'],
      sessionPath: null,
    })
    const pairedGroup = body.querySelector('.vcs-checkout-group')
    assert.ok(pairedGroup != null)
    assert.ok(pairedGroup!.querySelector('.vcs-checkout-button') != null)
    assert.ok(pairedGroup!.querySelector('.vcs-checkout-button .vcs-chevron') == null)
    assert.ok(pairedGroup!.querySelector('.vcs-sync') != null)
    let menu = open()
    assert.equal(menu!.querySelectorAll('[role="menuitemcheckbox"]').length, 1, 'removable sole worktree stays expanded')
    assert.equal(menu!.querySelectorAll('[data-branch-item]').length, 1)
    harness.keyDown(menu!, 'Escape')

    // 2. Unborn Git repo renders clickable unborn label and keeps its sole worktree row (no branches section or sync).
    mount({
      capabilities: { ...GIT_CAPABILITIES },
      status: { branch: { name: 'main', oid: null, detached: false, unborn: true } },
      worktrees: [{ path: '/project', name: 'project', branch: null, head: null, primary: true }],
      checkedPaths: ['/project'],
      sessionPath: '/project',
    })
    assert.equal(textOf(body.querySelector('.vcs-checkout-button')), 'top.unborn')
    assert.ok(body.querySelector('.vcs-checkout-group .vcs-sync') == null)
    menu = open()
    assert.ok(menu!.querySelector('.vcs-branch-section') == null)
    assert.equal(menu!.querySelectorAll('[role="menuitemcheckbox"]').length, 1)
    harness.keyDown(menu!, 'Escape')

    // 3. Single sibling preview deduplicates when worktree name matches its branch name.
    mount({
      capabilities: { ...GIT_CAPABILITIES, branchSwitch: false, branchOps: false, sync: false },
      status: { branch: { name: 'topic', oid: 'b'.repeat(40), detached: false, unborn: false } },
      worktrees: [
        { path: '/project', name: 'project', branch: 'main', head: 'a'.repeat(40), primary: true },
        { path: '/topic', name: 'topic', branch: 'topic', head: 'b'.repeat(40), primary: false },
      ],
      checkedPaths: ['/topic'],
      sessionPath: '/project',
    })
    assert.equal(textOf(body.querySelector('.vcs-checkout-button')), 'topic')

    // 4. Jujutsu single workspace folds @ and change id into the trigger and keeps bookmarks + conflict outside the pill.
    mount({
      capabilities: { ...JUJUTSU_CAPABILITIES },
      status: {
        workingCopy: {
          commitId: 'c'.repeat(40),
          changeId: 'klyzpqrs',
          refs: [{ kind: 'bookmark', name: 'main' }],
          conflict: true,
        },
      },
      worktrees: [{ path: '/project', name: 'default', head: 'c'.repeat(40), primary: true }],
      checkedPaths: ['/project'],
      sessionPath: '/project',
    })
    assert.equal(textOf(body.querySelector('.vcs-checkout-button')), '@klyzpqrs')
    assert.ok(body.querySelector('.vcs-checkout-group .vcs-sync') == null)
    assert.ok(body.querySelector('.vcs-checkout-group .vcs-working-copy') == null)
    const extras = body.querySelector('.vcs-working-copy')
    assert.ok(extras != null)
    assert.match(textOf(extras), /main/u)
    assert.match(textOf(extras), /status\.conflict/u)

    // 5. All-repositories aggregate header omits the single-repo checkout/sync pill.
    mount({
      allRepositoryCount: 2,
      capabilities: { ...GIT_CAPABILITIES },
      status: { branch: { name: 'main', oid: 'a'.repeat(40), detached: false, unborn: false } },
      worktrees: [{ path: '/project', name: 'project', branch: 'main', head: 'a'.repeat(40), primary: true }],
      checkedPaths: ['/project'],
      sessionPath: '/project',
    })
    assert.ok(body.querySelector('.vcs-checkout-group') == null)
  })
})

test('RepoAtelier scopes in-flight writes per repository without locking another repository', async () => {
  const ahead = { ahead: 1, behind: 0 }
  const alpha = tileRepo(tileAlpha, [], undefined, ahead)
  const beta = tileRepo(tileBeta, [], undefined, ahead)
  const sync = Promise.withResolvers<void>()
  try {
    await withGitPanel([alpha, beta], {
      width: 1200,
      panelState: { layout: 'history' },
      async write(path, body, json) {
        assert.equal(path, '/api/vcs.sync')
        if (body.repo === tileAlpha) await sync.promise
        return json({ upstream: 'origin/main', pulled: 0, pushed: 1 })
      },
    }, async ({ harness, body, reads, writes }) => {
      const q = (selector: any) => body.querySelector(selector)
      const trigger = () => q('.vcs-repo-title')
      // The History header's sync; the Repositories column on its left has its own.
      const syncButton = () => q('.vcs-sidebar')!.querySelector('.vcs-sync')
      const row = (path: any) => q(`[data-overview-key="repo:${path}"]`)
      const branchMenu = async () => {
        q('.vcs-checkout-button')!.props.onContextMenu({ clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {} })
        await harness.settle()
        return q('[data-ops-item]')
      }

      assert.deepEqual(reads.log, [tileAlpha])
      harness.mouseClick(syncButton()!)
      await harness.settle()
      assert.equal(syncButton()!.attributes.get('aria-busy'), 'true')
      assert.equal((await branchMenu())!.attributes.get('aria-disabled'), 'true')
      harness.keyDown(harness.document.activeElement, 'Escape')
      await harness.settle()

      await chooseLayout(harness, body, 'repos')
      assert.ok(harness.document.activeElement === row(tileAlpha))
      assert.deepEqual(reads.log, [tileAlpha], 'opening the overview does not mount preview timelines')
      harness.mouseClick(row(tileBeta)!)
      await harness.settle()
      assert.equal(textOf(trigger()), beta.name)
      assert.equal(body.querySelectorAll('.vcs-timeline').length, 1)
      assert.equal(syncButton()!.attributes.get('aria-busy'), undefined)
      assert.equal((await branchMenu())!.attributes.get('aria-disabled'), undefined, 'beta stays unlocked while alpha syncs')
      harness.keyDown(harness.document.activeElement, 'Escape')

      harness.mouseClick(row(tileAlpha)!)
      await harness.settle()
      assert.equal(textOf(trigger()), alpha.name)
      assert.equal(syncButton()!.attributes.get('aria-busy'), 'true', 'the sync indicator returns with its repository')
      sync.resolve()
      await harness.settle()
      harness.mouseClick(row(tileBeta)!)
      await harness.settle()
      harness.mouseClick(syncButton()!)
      await harness.settle()
      assert.deepEqual(writes.map(([, payload]) => payload.repo), [tileAlpha, tileBeta])
    })
  } finally {
    sync.resolve()
  }
})

test('overview rows sync their own repository in place and keep turning until the overview rereads it', async () => {
  const alpha = tileRepo(tileAlpha, [])
  const beta = tileRepo(tileBeta, [], undefined, { ahead: 1, behind: 0 })
  const detached = tileRepo('/fixture/gamma', [], [tileTree('/fixture/gamma', { branch: null })])
  const answers = new Map([[tileAlpha, Promise.withResolvers<any>()], [tileBeta, Promise.withResolvers<any>()]])
  try {
    await withGitPanel([alpha, beta, detached], {
      width: 1200, panelState: { layout: 'repos' },
      async write(path, body, json) {
        assert.equal(path, '/api/vcs.sync')
        return json(await answers.get(body.repo)!.promise)
      },
    }, async ({ harness, body, reads, writes, waits }) => {
      const row = (path: any) => body.querySelector(`[data-overview-key="repo:${path}"]`)
      const rowSync = (path: any) => row(path)?.querySelector('.vcs-overview-sync') ?? null
      const note = (path: any) => row(path)?.querySelector('.vcs-overview-sync-note') ?? null
      const headerSync = () => body.querySelector('.vcs-sidebar')!.querySelector('.vcs-sync')
      const trigger = () => body.querySelector('.vcs-repo-title')

      assert.ok(rowSync('/fixture/gamma') == null, 'a detached entry has no branch to sync')
      assert.match(rowSync(tileBeta)!.attributes.get('aria-label')!, /^top\.syncLabel:.*"ahead":"1"/u)
      assert.equal(rowSync(tileAlpha)!.props.tabIndex, 0, 'the cursor row’s control is in Tab order')
      assert.equal(rowSync(tileBeta)!.props.tabIndex, -1)

      // Another repository syncs without becoming current; a second click is ignored.
      harness.mouseClick(rowSync(tileBeta)!)
      await harness.settle()
      harness.mouseClick(rowSync(tileBeta)!)
      await harness.settle()
      assert.deepEqual(writes.map(([, payload]) => payload.repo), [tileBeta])
      assert.equal(textOf(trigger()), alpha.name, 'clicking the control does not select its row')
      assert.equal(rowSync(tileBeta)!.attributes.get('aria-busy'), 'true')
      assert.equal(headerSync()!.attributes.get('aria-busy'), undefined)

      // The reread after the write is part of the sync.
      const reread = Promise.withResolvers<void>()
      waits.overview = reread.promise
      const overviewReads = reads.overview.length
      answers.get(tileBeta)!.resolve({ upstream: 'origin/main', pulled: 0, pushed: 1 })
      await harness.settle()
      assert.ok(reads.overview.length > overviewReads)
      assert.equal(rowSync(tileBeta)!.attributes.get('aria-busy'), 'true', 'still turning while the overview rereads')
      assert.match(textOf(note(tileBeta)), /^sync\.pushed/u)
      assert.equal(note(tileBeta)!.attributes.get('role'), 'status')
      waits.overview = null
      reread.resolve()
      await harness.settle()
      assert.equal(rowSync(tileBeta)!.attributes.get('aria-busy'), undefined)

      // The current repository reports in the header too, so its row note stays silent.
      harness.mouseClick(rowSync(tileAlpha)!)
      await harness.settle()
      assert.equal(headerSync()!.attributes.get('aria-busy'), 'true', 'one lock per repository, shared with the header')
      answers.get(tileAlpha)!.resolve({ upstream: 'origin/main', pulled: 2, pushed: 0 })
      await harness.settle()
      assert.deepEqual(writes.map(([, payload]) => payload.repo), [tileBeta, tileAlpha])
      assert.match(textOf(note(tileAlpha)), /^sync\.pulled/u)
      assert.equal(note(tileAlpha)!.attributes.get('role'), undefined)
      assert.match(textOf(body.querySelector('.vcs-notice')), /^sync\.pulled/u)
    })
  } finally {
    for (const answer of answers.values()) answer.resolve({ upstream: 'origin/main', pulled: 0, pushed: 0 })
  }
})

const openContextMenu = (element: FakeElement, clientX = 20, clientY = 20) => {
  element.props.onContextMenu({ clientX, clientY, preventDefault() {}, stopPropagation() {}, currentTarget: element })
}

test('commit row merge keeps the subject and sends the paused choice with the displayed receiver', async () => {
  await withGitPanel([tileRepo(tileAlpha, [])], {
    panelState: { layout: 'repos' },
    write: (_route, _request, json) => json({ sha: tileTopic, current: 'main', result: 'merge-pending' }),
  }, async ({ harness, body, dialog, submit, writes, scopeId }) => {
    openContextMenu(body.querySelectorAll('.vcs-timeline-row').find(row => textOf(row).includes(tileTopic.slice(0, 7)))!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[data-ops-item]').find(item => textOf(item).startsWith('commit.merge'))!)
    await harness.settle()
    assert.ok(textOf(dialog()!.querySelector('.vcs-dialog-commit')).includes(tileTopic))
    const select = dialog()!.querySelector('[id="vcs-ref-strategy"]')
    assert.equal(select!.props.value, 'default')
    select!.props.onChange({ currentTarget: { value: 'no-ff' } })
    dialog()!.querySelector('[type="checkbox"]')!.props.onChange({ currentTarget: { checked: true } })
    submit()
    await harness.settle()
    assert.deepEqual(writes, [['/api/vcs.commit-op', {
      scopeId, repo: tileAlpha, action: 'merge', sha: tileTopic, strategy: 'no-ff-pause',
      expected: { worktree: tileAlpha, ref: 'refs/heads/main', head: tileMain },
    }]])
    assert.ok(!dialog())
    const pending = body.querySelector('.vcs-panel-result')
    assert.ok(pending, 'the next steps must be readable outside the single-line history header')
    assert.equal(pending!.getAttribute('role'), 'status')
    assert.match(textOf(pending), /refs\.mergePending.*main.*2222222/u)
    assert.equal(body.querySelectorAll('.vcs-notice').length, 1)
  })
})

test('targeted pull shows the fetch step, refreshes after a blocked merge and expires the confirmation', async () => {
  const remote = tilePointer('origin/topic', tileTopic, { kind: 'remote', remote: 'origin', branch: 'topic' })
  await withGitPanel([tileRepo(tileAlpha, [remote])], {
    expanded: [tileAlpha],
    read: query => query.pathname === '/api/vcs.refs' ? {
      entries: [{ ...remote, ref: 'refs/remotes/origin/topic', oid: tileTopic }],
      more: false, remotes: ['origin'], head: tileMain, current: 'main',
    } : {},
    write: (_route, _request, json) => json({ error: { code: 'merge-blocked', fetched: tileLoose, path: 'keep.txt' } }, 409),
  }, async ({ harness, body, chip, bar, dialog, submit, reads, writes, scopeId, escape }) => {
    harness.mouseClick(chip(tileAlpha, remote.name)!)
    await harness.settle()
    harness.mouseClick(bar()!.querySelectorAll('.vcs-button').find(item => item.attributes.get('aria-label') === 'tile.actions')!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[data-ops-item]').find(item => textOf(item).startsWith('branch.pullRemote'))!)
    await harness.settle()
    const strategy = () => dialog()!.querySelector('[id="vcs-ref-strategy"]')
    assert.equal(strategy()!.props.value, 'default')
    strategy()!.props.onChange({ currentTarget: { value: 'squash' } })
    assert.match(textOf(dialog()), /branch\.pullText.*origin\/topic/u)
    assert.match(textOf(dialog()), /refForm\.squashHint/u)
    const before = reads.status.length
    submit()
    await harness.settle()
    assert.deepEqual(writes, [['/api/vcs.branch', {
      scopeId, repo: tileAlpha, action: 'pull-remote', branch: 'origin/topic', expectedTip: tileTopic, strategy: 'squash',
      expected: { worktree: tileAlpha, ref: 'refs/heads/main', head: tileMain },
    }]])
    assert.ok(reads.status.length > before)
    assert.match(textOf(dialog()), /error\.pullPartial.*3333333.*error\.mergeObstructed.*keep\.txt/u)
    strategy()!.props.onChange({ currentTarget: { value: 'default' } })
    assert.match(textOf(dialog()), /error\.pullPartial/u)
    submit()
    await harness.settle()
    assert.equal(writes.length, 1)
    await escape()
    assert.ok(!dialog())
  })
})

test('reset confirms the displayed checkout and requires a fresh decision on a stale receiver', async () => {
  const repo = tileRepo(tileAlpha, [])
  await withGitPanel([repo], {
    width: 1200, panelState: { layout: 'repos' },
    write: (_route, _request, json) => json({
      error: { code: 'checkout-stale', currentRef: 'refs/heads/other', currentHead: tileLoose },
    }, 409),
  }, async ({ harness, body, dialog, submit, writes, escape }) => {
    const open = async () => {
      const row = body.querySelectorAll('.vcs-timeline-row').find(item => textOf(item).includes(tileTopic.slice(0, 7)))
      openContextMenu(row!)
      await harness.settle()
      harness.mouseClick(body.querySelectorAll('[data-ops-item]').find(item => textOf(item) === 'commit.reset')!)
      await harness.settle()
    }
    await open()
    assert.ok(textOf(dialog()).includes(tileAlpha))
    assert.match(textOf(dialog()), /main \(1111111\)/u)
    Object.assign(repo.checkouts[0], { branch: 'other', head: tileLoose })
    submit()
    await harness.settle()
    assert.deepEqual(writes[0][1].expected, { worktree: tileAlpha, ref: 'refs/heads/main', head: tileMain })
    assert.equal(writes[0][1].sha, tileTopic)
    assert.match(textOf(dialog()), /error.checkoutStale.*refs\/heads\/other.*3333333/u)
    dialog()!.querySelector('[id="vcs-reset-mode"]')!.props.onChange({ currentTarget: { value: 'mixed' } })
    await harness.settle()
    assert.match(textOf(dialog()), /error.checkoutStale/u)
    submit()
    await harness.settle()
    assert.equal(writes.length, 1)
    await escape()
    await open()
    assert.match(textOf(dialog()), /other \(3333333\)/u)
  })
})

test('choosing another reset mode clears only the hard reset obstruction', async () => {
  await withGitPanel([tileRepo(tileAlpha, [])], {
    width: 1200, panelState: { layout: 'repos' },
    write: (_route, _request, json) => json({ error: { code: 'checkout-obstructed', path: 'local.data' } }, 409),
  }, async ({ harness, body, dialog, submit, writes }) => {
    const mode = (value: any) => dialog()!.querySelector('[id="vcs-reset-mode"]')!.props.onChange({ currentTarget: { value } })
    openContextMenu(body.querySelectorAll('.vcs-timeline-row').find(item => textOf(item).includes(tileTopic.slice(0, 7)))!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[data-ops-item]').find(item => textOf(item) === 'commit.reset')!)
    await harness.settle()
    mode('hard')
    await harness.settle()
    submit()
    await harness.settle()
    assert.match(textOf(dialog()), /error.checkoutObstructed.*local\.data/u)
    mode('soft')
    await harness.settle()
    assert.doesNotMatch(textOf(dialog()), /error.checkoutObstructed/u)
    assert.match(textOf(dialog()), /commit.resetSoftHint/u)
    assert.equal(writes.length, 1)
  })
})

test('overview rows open a context menu on Sync without changing panel selection and recover cleanly on failed fetch', async () => {
  const beta = tileRepo(tileBeta, [], undefined, { ahead: 1, behind: 0 })
  const detached = tileRepo('/fixture/detached', [], [tileTree('/fixture/detached', { branch: null })])
  let failBetaFetch = false
  await withGitPanel([tileRepo(tileAlpha, []), beta, detached], {
    width: 1200, panelState: { layout: 'repos' },
    write(path, body, json) {
      if (path === '/api/vcs.fetch') {
        assert.equal(body.mode, 'manual')
        if (failBetaFetch) return json({ error: { code: 'remote-failed' } }, 502)
        return json({ outcome: 'fetched', remote: 'origin' })
      }
      assert.equal(path, '/api/vcs.sync')
      return json({ upstream: 'origin/main', pulled: 0, pushed: 1 })
    },
  }, async ({ harness, body, dialog, reads, writes, scopeId }) => {
    const row = (path: any) => body.querySelector(`[data-overview-key="repo:${path}"]`)
    const rowSync = (path: any) => row(path)?.querySelector('.vcs-overview-sync') ?? null
    const selected = () => textOf(body.querySelector('.vcs-repo-title'))
    const menuItems = () => body.querySelector('.vcs-ref-ops')?.querySelectorAll('[data-ops-item]') ?? []
    assert.equal(selected(), 'alpha')
    assert.ok(body.querySelector('.vcs-fetch-button') == null, 'no standalone fetch buttons exist')
    assert.ok(rowSync('/fixture/detached') == null, 'detached repository cannot sync')
    assert.equal(rowSync(tileBeta)!.attributes.get('aria-haspopup'), undefined)
    // Let the initial watch catch-up settle before measuring the fetch's own reads.
    await new Promise(resolve => { setTimeout(resolve, 180) })
    await harness.settle()
    reads.overview.length = 0

    rowSync(tileBeta)!.focus()
    harness.keyDown(rowSync(tileBeta)!, 'F10', { shiftKey: true })
    await harness.settle()
    assert.ok(dialog() == null)
    const items = menuItems()
    assert.deepEqual(items.map(textOf), ['sync.menuFetch', 'sync.menuPull', 'sync.menuPullRebase', 'sync.menuPush'])
    harness.mouseClick(items[0])
    await harness.settle()
    assert.deepEqual(writes, [['/api/vcs.fetch', { scopeId, repo: tileBeta, mode: 'manual' }]])
    assert.ok(dialog() == null)
    assert.equal(selected(), 'alpha')
    assert.ok(harness.document.activeElement === rowSync(tileBeta), 'focus returns to row sync button')
    assert.equal(rowSync(tileBeta)!.attributes.get('aria-busy'), 'true', 'keeps turning until the debounced overview reread finishes')
    assert.match(textOf(row(tileBeta)!.querySelector('[role="status"]')), /fetch\.fetched:.*origin/u)
    await new Promise(resolve => { setTimeout(resolve, 430) })
    await harness.settle()
    assert.equal(rowSync(tileBeta)!.attributes.get('aria-busy'), undefined, 'spinner clears once overview rereads')
    assert.ok(reads.overview.includes(tileBeta), 'the inactive repository is reread directly')
    assert.deepEqual(reads.overview, [tileBeta], 'fetch does not start another overview scan')

    // Failed manual fetch stops turning immediately instead of waiting for a nonexistent reread.
    failBetaFetch = true
    openContextMenu(rowSync(tileBeta)!, 24, 32)
    await harness.settle()
    harness.mouseClick(menuItems()[0])
    await harness.settle()
    assert.equal(rowSync(tileBeta)!.attributes.get('aria-busy'), undefined, 'spinner clears immediately when fetch fails')
    assert.equal(textOf(row(tileBeta)!.querySelector('[role="alert"]')), 'error.remoteFailed')
  })
})

test('header and tiled Sync buttons expose fetch, pull, pull-rebase, and push via context menu without aria-haspopup', async () => {
  const unpub = tileRepo(tileAlpha, [], undefined, null)
  unpub.pointers[0] = { ...unpub.pointers[0], upstream: null, track: null }
  const beta = tileRepo(tileBeta, [], undefined, { ahead: 1, behind: 2 })
  const holdAlpha = Promise.withResolvers<void>()
  try {
    await withGitPanel([unpub, beta], {
      width: 1200, panelState: { layout: 'repos' },
      read(query) {
        if (query.pathname !== '/api/vcs.remotes') return {}
        assert.equal(query.searchParams.get('repo'), tileAlpha)
        assert.equal(query.searchParams.get('publish'), '1')
        return { branch: 'main', remote: 'origin' }
      },
      async write(path, body, json) {
        if (path === '/api/vcs.fetch') {
          if (body.repo === tileAlpha) {
            await holdAlpha.promise
            return json({ outcome: 'fetched', remote: 'origin', remotes: ['origin', 'upstream'] })
          }
          return json({ outcome: 'fetched', remote: 'origin' })
        }
        assert.equal(path, '/api/vcs.sync')
        if (body.repo === tileAlpha && body.mode === 'push') {
          unpub.pointers[0].upstream = 'origin/main'
          unpub.pointers[0].track = { ahead: 0, behind: 0 }
          return json({ upstream: 'origin/main', pulled: 0, pushed: 1, published: true })
        }
        if (body.mode === 'pull') return json({ upstream: 'origin/main', pulled: 2, pushed: 0 })
        if (body.mode === 'pull-rebase') return json({ upstream: 'origin/main', pulled: 1, pushed: 0, rebased: true })
        if (body.mode === 'push') return json({ upstream: 'origin/main', pulled: 0, pushed: 1 })
        return json({ upstream: 'origin/main', pulled: 2, pushed: 1 })
      },
    }, async ({ harness, body, dialog, submit, escape, writes }) => {
      const headerSync = () => body.querySelector('.vcs-sidebar')!.querySelector('.vcs-sync')
      const rowSync = (path: any) => body.querySelector(`[data-overview-key="repo:${path}"]`)?.querySelector('.vcs-overview-sync')
      const menu = () => body.querySelector('.vcs-ref-ops')
      const menuItems = () => menu()?.querySelectorAll('[data-ops-item]') ?? []

      assert.ok(body.querySelector('.vcs-fetch-button') == null)
      assert.equal(headerSync()!.attributes.get('aria-haspopup'), undefined)
      assert.equal(headerSync()!.attributes.get('aria-disabled'), 'true', 'left-click disabled without upstream')
      assert.equal(headerSync()!.attributes.get('aria-description'), 'top.syncMenuHint')

      // Without an upstream, right-click opens the menu with Fetch and Push enabled, and Pull / Pull (rebase) disabled.
      openContextMenu(headerSync()!, 20, 30)
      await harness.settle()
      const noUpstreamItems = menuItems()
      assert.deepEqual(noUpstreamItems.map(textOf), ['sync.menuFetch', 'sync.menuPull', 'sync.menuPullRebase', 'sync.menuPush'])
      assert.equal(noUpstreamItems[0].attributes.get('aria-disabled'), undefined)
      assert.equal(noUpstreamItems[1].attributes.get('aria-disabled'), 'true')
      assert.equal(noUpstreamItems[1].attributes.get('title'), 'top.syncNoUpstream')
      assert.equal(noUpstreamItems[2].attributes.get('aria-disabled'), 'true')
      assert.equal(noUpstreamItems[3].attributes.get('aria-disabled'), undefined)

      // Opening the preview and cancelling never sends a write.
      harness.mouseClick(noUpstreamItems[3])
      await harness.settle()
      assert.match(textOf(dialog()), /origin.*refs\/heads\/main.*origin\/main/u)
      await escape()
      assert.equal(writes.length, 0)
      assert.ok(harness.document.activeElement === headerSync())
      openContextMenu(headerSync()!)
      await harness.settle()
      harness.mouseClick(menuItems()[3])
      await harness.settle()
      submit()
      await harness.settle()
      assert.deepEqual(writes[0], ['/api/vcs.sync', {
        scopeId: 'tiled-git', repo: tileAlpha, mode: 'push', publish: { branch: 'main', remote: 'origin' },
      }])
      assert.ok(harness.document.activeElement === headerSync(), 'focus returns to header Sync button')
      assert.match(textOf(body.querySelector('.vcs-notice')), /^sync\.published:\{"upstream":"origin\/main"\}/u)

      // Start an in-flight fetch on Alpha, verify Beta's sync menu is NOT disabled by Alpha's write lock.
      openContextMenu(headerSync()!, 20, 30)
      await harness.settle()
      harness.mouseClick(menuItems()[0])
      await harness.settle()
      assert.equal(headerSync()!.attributes.get('aria-busy'), 'true')

      openContextMenu(rowSync(tileBeta)!, 20, 40)
      await harness.settle()
      assert.ok(menuItems().every(item => item.attributes.get('aria-disabled') === undefined),
        'repo A write must not lock repo B sync menu')
      harness.mouseClick(menuItems()[2])
      await harness.settle()
      assert.deepEqual(writes.at(-1), ['/api/vcs.sync', { scopeId: 'tiled-git', repo: tileBeta, mode: 'pull-rebase' }])

      holdAlpha.resolve()
      await harness.settle()
      assert.equal(textOf(body.querySelector('.vcs-notice')), 'fetch.fetched:{"remote":"origin, upstream"}')
    })
  } finally {
    holdAlpha.resolve()
  }
})

test('the batch sync menu picks the remembered click action, and runs rebase only once', async () => {
  const alpha = tileRepo(tileAlpha, [], undefined, { ahead: 1, behind: 2 })
  const detached = tileRepo('/fixture/detached', [], [tileTree('/fixture/detached', { branch: null })])
  await withGitPanel([alpha, detached], {
    width: 1200, panelState: { layout: 'repos' },
    write(path, body, json) {
      if (path === '/api/vcs.fetch') return json({ outcome: 'fetched', remote: 'origin' })
      assert.equal(path, '/api/vcs.sync')
      if (body.mode === 'pull-rebase') return json({ upstream: 'origin/main', pulled: 2, pushed: 0, rebased: true })
      return json({ upstream: 'origin/main', pulled: 0, pushed: 1 })
    },
  }, async ({ harness, body, writes, persisted }) => {
    const allSync = () => body.querySelector('.vcs-batch-sync')
    const summary = () => body.querySelector('.vcs-batch-note')
    const menuItems = () => body.querySelector('.vcs-ref-ops')?.querySelectorAll('[data-ops-item]') ?? []
    const chooseFromMenu = async (index: number) => {
      openContextMenu(allSync()!, 20, 20)
      await harness.settle()
      harness.mouseClick(menuItems()[index])
      await harness.settle()
    }

    assert.equal(allSync()!.attributes.get('aria-haspopup'), undefined)
    assert.equal(allSync()!.dataset.mode, 'sync')
    assert.equal(allSync()!.attributes.get('aria-label'), 'all.sync:{"ahead":"1","behind":"2"}')
    allSync()!.focus()
    harness.keyDown(allSync()!, 'F10', { shiftKey: true })
    await harness.settle()
    const items = menuItems()
    assert.deepEqual(items.map(textOf), ['all.modeSync', 'all.modeFetch', 'all.modePull', 'all.modePush', 'all.menuPullRebaseOnce'])
    assert.deepEqual(items.map(item => item.attributes.get('role')), ['menuitemradio', 'menuitemradio', 'menuitemradio', 'menuitemradio', 'menuitem'])
    assert.deepEqual(items.map(item => item.attributes.get('aria-checked')), ['true', 'false', 'false', 'false', undefined])
    // The modes form a named group with no visible heading of their own, under the menu's title.
    const group = items[0].parentElement!.parentElement
    assert.equal(group!.attributes.get('role'), 'group')
    assert.equal(group!.attributes.get('aria-label'), 'all.modeHeading')
    assert.ok(group!.querySelector('.vcs-picker-section-header') == null)

    // Choosing a mode writes nothing: it only becomes the next click.
    harness.mouseClick(items[1])
    await harness.settle()
    assert.ok(body.querySelector('.vcs-ref-ops') == null)
    assert.deepEqual<any>(writes, [])
    assert.equal(allSync()!.dataset.mode, 'fetch')
    assert.equal(allSync()!.attributes.get('aria-label'), 'all.fetch:{"ahead":"0","behind":"0"}')
    assert.ok(harness.document.activeElement === allSync(), 'focus returns to the batch sync button')
    assert.equal(persisted().batchMode, 'fetch')

    harness.mouseClick(allSync()!)
    await harness.settle()
    assert.deepEqual(writes.filter(([path]) => path === '/api/vcs.fetch').map(([, payload]) => payload.repo),
      [tileAlpha, '/fixture/detached'])
    assert.match(textOf(summary()), /all\.fetchResult:\{"succeeded":"2","failed":"0","skipped":"0"\}/u)

    // Rebase runs once and leaves the click action alone.
    await chooseFromMenu(4)
    assert.deepEqual(writes.filter(([path]) => path === '/api/vcs.sync').map(([, payload]) => [payload.repo, payload.mode]),
      [[tileAlpha, 'pull-rebase']])
    assert.match(textOf(summary()), /all\.pullRebaseResult:\{"succeeded":"1","failed":"0","skipped":"1"\}/u)
    assert.match(textOf(summary()), /all\.pulledCommits\.other:\{"count":"2"\}/u)
    assert.equal(allSync()!.dataset.mode, 'fetch')

    // A pull or push mode shows only the side it would move.
    await chooseFromMenu(2)
    assert.equal(allSync()!.attributes.get('aria-label'), 'all.pull:{"ahead":"0","behind":"2"}')
    await chooseFromMenu(3)
    assert.equal(allSync()!.attributes.get('aria-label'), 'all.push:{"ahead":"1","behind":"0"}')
    harness.mouseClick(allSync()!)
    await harness.settle()
    assert.deepEqual(writes.filter(([path]) => path === '/api/vcs.sync').at(-1)?.[1].mode, 'push')
    assert.match(textOf(summary()), /all\.pushResult:\{"succeeded":"1","failed":"0","skipped":"1"\}/u)
    assert.match(textOf(summary()), /all\.pushedCommits\.one:\{"count":"1"\}/u)
  })
})

test('the batch scope steps from all to active to clean, apart from the rule filter chips', async () => {
  const recent = Math.floor(Date.now() / 1000) - 60
  const tileGamma = '/fixture/gamma'
  const tileDelta = '/fixture/delta'
  // Active and only ahead: both rules. Active but diverged: active only.
  // Dormant and diverged: neither. Dormant and only behind: clean only.
  const alpha = tileRepo(tileAlpha, [], undefined, { ahead: 1, behind: 0 })
  alpha.pointers.at(-1).time = recent
  const beta = tileRepo(tileBeta, [], undefined, { ahead: 2, behind: 3 })
  const gamma = tileRepo(tileGamma, [], undefined, { ahead: 1, behind: 1 })
  gamma.pointers.at(-1).time = recent
  const delta = tileRepo(tileDelta, [], undefined, { ahead: 0, behind: 2 })
  let scopeRevision = 1
  await withGitPanel([alpha, beta, gamma, delta], {
    width: 1200, panelState: { layout: 'repos' },
    write(path, body, json, discovery) {
      if (path === '/api/vcs.batch-scope') {
        assert.equal(body.scopeId, 'tiled-git')
        assert.equal(body.revision, discovery.configRevision)
        discovery.batchScope = body.batchScope
        discovery.configRevision = `rev-${++scopeRevision}`
        return json({ batchScope: discovery.batchScope, revision: discovery.configRevision })
      }
      assert.equal(path, '/api/vcs.sync')
      return json({ upstream: 'origin/main', pulled: 0, pushed: 1 })
    },
  }, async ({ harness, body, writes, persisted }) => {
    const scope = () => body.querySelector('.vcs-batch-scope')
    const allSync = () => body.querySelector('.vcs-batch-sync')
    const chip = (rule: string) => body.querySelector(`.vcs-state-chip[data-state="${rule}"]`)
    const row = (path: string) => body.querySelector(`[data-overview-key="repo:${path}"]`)
    const shown = () => [tileAlpha, tileBeta, tileGamma, tileDelta].filter(path => row(path) !== null)
    const step = async () => { harness.mouseClick(scope()!); await harness.settle() }
    const scopeWrites = () => writes.filter(([path]) => path === '/api/vcs.batch-scope').map(([, payload]) => payload.batchScope)

    // The scope comes before the action in the header's tools.
    const tools = [...allSync()!.parentElement!.children]
    assert.ok(tools.indexOf(scope()) >= 0 && tools.indexOf(scope()) < tools.indexOf(allSync()))
    assert.equal(scope()!.dataset.scope, 'all')
    assert.equal(scope()!.attributes.get('aria-label'), 'all.scopeLabel')
    assert.equal(scope()!.attributes.get('aria-description'), 'all.scopeAll.other:{"count":"4"}')
    assert.equal(textOf(scope()), '4')
    assert.equal(allSync()!.attributes.get('aria-label'), 'all.sync:{"ahead":"4","behind":"6"}')

    await step()
    assert.equal(scope()!.dataset.scope, 'active')
    assert.equal(textOf(scope()), '2')
    assert.equal(persisted().batchScope, undefined, 'the batch scope lives in the workspace config, not sessionStorage')
    assert.deepEqual(scopeWrites(), ['active'])
    assert.equal(allSync()!.attributes.get('aria-label'), 'all.sync:{"ahead":"2","behind":"1"}')

    // Clean keeps the repositories whose sync moves one way, dormant or not.
    await step()
    assert.equal(scope()!.dataset.scope, 'clean')
    assert.equal(scope()!.attributes.get('aria-description'), 'all.scopeClean.other:{"total":"4","count":"2"}')
    assert.equal(textOf(scope()), '2')
    assert.deepEqual(scopeWrites(), ['active', 'clean'])
    assert.equal(allSync()!.attributes.get('aria-label'), 'all.sync:{"ahead":"1","behind":"2"}')

    harness.mouseClick(allSync()!)
    await harness.settle()
    assert.deepEqual(
      writes.filter(([path]) => path === '/api/vcs.sync').map(([, payload]) => payload.repo),
      [tileAlpha, tileDelta],
    )
    // The note names the scope, so the repositories outside it are not counted as skipped.
    assert.match(textOf(body.querySelector('.vcs-batch-note')),
      /^all\.cleanResult\.other:\{"result":"all\.syncResult:\{\\"succeeded\\":\\"2\\",\\"failed\\":\\"0\\",\\"skipped\\":\\"0\\"\}","count":"2"\}/u)

    // The chips narrow the list with the same rules, one at a time, and leave the scope as it is.
    assert.match(textOf(chip('active')), /overview\.activeFilter\s*2/u)
    assert.match(textOf(chip('clean')), /overview\.cleanFilter\s*2/u)
    harness.mouseClick(chip('clean')!)
    await harness.settle()
    assert.equal(chip('clean')!.attributes.get('aria-pressed'), 'true')
    assert.deepEqual(shown(), [tileAlpha, tileDelta])
    harness.mouseClick(chip('active')!)
    await harness.settle()
    assert.deepEqual([chip('active')!.attributes.get('aria-pressed'), chip('clean')!.attributes.get('aria-pressed')], ['true', 'false'])
    assert.deepEqual(shown(), [tileAlpha, tileGamma])
    await step()
    assert.equal(scope()!.dataset.scope, 'all')
    assert.deepEqual(scopeWrites(), ['active', 'clean', 'all'])
    assert.equal(chip('active')!.attributes.get('aria-pressed'), 'true')
    harness.mouseClick(chip('active')!)
    await harness.settle()
    assert.equal(chip('active')!.attributes.get('aria-pressed'), 'false')
    assert.ok(row(tileBeta) !== null)
  })
})

test('a narrowed scope with nothing to sync says so and keeps the batch from running', async () => {
  const recent = Math.floor(Date.now() / 1000) - 60
  // Level with its upstream, or diverged from it: nothing moves one way.
  const level = tileRepo(tileAlpha, [], undefined, { ahead: 0, behind: 0 })
  level.pointers.at(-1).time = recent
  const diverged = tileRepo(tileBeta, [], undefined, { ahead: 1, behind: 2 })
  await withGitPanel([level, diverged], {
    width: 1200, panelState: { layout: 'repos' }, batchScope: 'clean',
  }, async ({ harness, body, writes }) => {
    const scope = () => body.querySelector('.vcs-batch-scope')
    const allSync = () => body.querySelector('.vcs-batch-sync')
    assert.equal(scope()!.dataset.scope, 'clean')
    assert.equal(textOf(scope()), '0')
    assert.ok((body.querySelector('.vcs-state-chip[data-state="clean"]')) == null, 'a zero clean chip hides')
    assert.equal(allSync()!.attributes.get('aria-description'), 'all.noCleanTargets')
    harness.mouseClick(allSync()!)
    await harness.settle()
    assert.deepEqual<any>(writes, [])
  })
})

test('a batch scope save retries after another window edits the workspace configuration', async () => {
  const alpha = tileRepo(tileAlpha, [], undefined, { ahead: 1, behind: 0 })
  const beta = tileRepo(tileBeta, [])
  let attempts = 0
  await withGitPanel([alpha, beta], {
    width: 1200, panelState: { layout: 'repos' },
    write(path, body, json, discovery) {
      assert.equal(path, '/api/vcs.batch-scope')
      attempts += 1
      if (attempts === 1) {
        assert.equal(body.revision, 'rev-1')
        discovery.configRevision = 'rev-2'
        return json({ error: { code: 'repository-config-conflict', message: 'Changed on disk.' } }, 409)
      }
      assert.equal(body.revision, 'rev-2')
      assert.equal(body.batchScope, 'active')
      discovery.batchScope = body.batchScope
      discovery.configRevision = 'rev-3'
      return json({ batchScope: discovery.batchScope, revision: discovery.configRevision })
    },
  }, async ({ harness, body }) => {
    const scope = () => body.querySelector('.vcs-batch-scope')
    assert.equal(scope()!.dataset.scope, 'all')
    harness.mouseClick(scope()!)
    await harness.settle()
    assert.equal(attempts, 2)
    assert.equal(scope()!.dataset.scope, 'active')
  })
})

test('a failed batch scope save reverts the displayed scope and reports the failure', async () => {
  const alpha = tileRepo(tileAlpha, [], undefined, { ahead: 1, behind: 0 })
  const beta = tileRepo(tileBeta, [])
  await withGitPanel([alpha, beta], {
    width: 1200, panelState: { layout: 'repos' },
    write(path, body, json) {
      assert.equal(path, '/api/vcs.batch-scope')
      assert.equal(body.batchScope, 'active')
      return json({ error: { code: 'repository-config-write-failed', message: 'Disk is full.' } }, 500)
    },
  }, async ({ harness, body }) => {
    const scope = () => body.querySelector('.vcs-batch-scope')
    harness.mouseClick(scope()!)
    await harness.settle()
    assert.equal(scope()!.dataset.scope, 'all')
    assert.match(textOf(body), /error\.repositoryConfigWriteFailed/u)
  })
})

test('tiled column headers and action bar sync button expose sync and context menu actions in place', async () => {
  const unpub = tileRepo(tileAlpha, [], undefined, null)
  unpub.pointers[0] = { ...unpub.pointers[0], upstream: null, track: null }
  const beta = tileRepo(tileBeta, [], undefined, { ahead: 0, behind: 2 })
  const destination = Promise.withResolvers<any>()
  await withGitPanel([unpub, beta], {
    expanded: [tileAlpha],
    read: query => query.pathname === '/api/vcs.remotes' ? destination.promise : {},
    write(path, body, json) {
      if (path === '/api/vcs.fetch') return json({ outcome: 'fetched', remote: 'origin' })
      assert.equal(path, '/api/vcs.sync')
      if (body.mode === 'push') return json({ upstream: 'origin/main', pulled: 0, pushed: 1, published: true })
      return json({ upstream: 'origin/main', pulled: 2, pushed: 0 })
    },
  }, async ({ harness, body, chip, action, dialog, submit, writes }) => {
    const colSync = (path: any) => body.querySelector(`.vcs-tile-column[data-repository="${path}"]`)?.querySelector('.vcs-tile-sync')
    const colNote = (path: any) => body.querySelector(`.vcs-tile-column[data-repository="${path}"]`)?.querySelector('.vcs-tile-sync-note')
    const menuItems = () => body.querySelector('.vcs-ref-ops')?.querySelectorAll('[data-ops-item]') ?? []

    assert.ok(body.querySelector('.vcs-fetch-button') == null)
    assert.ok(colSync(tileAlpha))
    assert.ok(colSync(tileBeta))
    assert.equal(colSync(tileBeta)!.attributes.get('aria-haspopup'), undefined)

    // Left-click tiled column Sync syncs that repository directly and shows column notice.
    harness.mouseClick(colSync(tileBeta)!)
    await harness.settle()
    assert.deepEqual(writes[0], ['/api/vcs.sync', { scopeId: 'tiled-git', repo: tileBeta }])
    assert.match(textOf(colNote(tileBeta)), /^sync\.pulled\.other:/u)

    // Right-click tiled column Sync runs Fetch in place and restores focus to column Sync button.
    colSync(tileBeta)!.focus()
    openContextMenu(colSync(tileBeta)!, 20, 20)
    await harness.settle()
    assert.deepEqual(menuItems().map(textOf), ['sync.menuFetch', 'sync.menuPull', 'sync.menuPullRebase', 'sync.menuPush'])
    harness.mouseClick(menuItems()[0])
    await harness.settle()
    assert.deepEqual(writes[1], ['/api/vcs.fetch', { scopeId: 'tiled-git', repo: tileBeta, mode: 'manual' }])
    assert.ok(harness.document.activeElement === colSync(tileBeta), 'focus returns to tiled column Sync button')
    assert.equal(textOf(colNote(tileBeta)), 'fetch.fetched:{"remote":"origin"}')

    // ActionBar sync button (even when disabled for left-click due to no upstream) opens menu via Shift+F10 and publishes.
    harness.mouseClick(chip(tileAlpha, 'main')!)
    await harness.settle()
    const syncBarBtn = action('sync')
    assert.equal(syncBarBtn!.attributes.get('aria-disabled'), 'true')
    assert.match(syncBarBtn!.attributes.get('aria-description')!, /top.syncNoUpstream.*\ntop.syncMenuHint/u)
    assert.equal(syncBarBtn!.attributes.get('aria-haspopup'), undefined)
    syncBarBtn!.focus()
    harness.keyDown(syncBarBtn!, 'F10', { shiftKey: true })
    await harness.settle()
    const items = menuItems()
    assert.equal(items[0].attributes.get('aria-disabled'), undefined)
    assert.equal(items[1].attributes.get('aria-disabled'), 'true')
    assert.equal(items[2].attributes.get('aria-disabled'), 'true')
    assert.equal(items[3].attributes.get('aria-disabled'), undefined)
    harness.mouseClick(items[3])
    await harness.settle()
    assert.match(textOf(dialog()), /tag.remotesLoading/u)
    submit()
    await harness.settle()
    assert.equal(writes.length, 2)
    destination.resolve({ branch: 'main', remote: 'origin' })
    await harness.settle()
    submit()
    await harness.settle()
    assert.deepEqual(writes[2], ['/api/vcs.sync', {
      scopeId: 'tiled-git', repo: tileAlpha, mode: 'push', publish: { branch: 'main', remote: 'origin' },
    }])
    const alphaHead = body.querySelectorAll('.vcs-tile-column').find(column => column.dataset.repository === tileAlpha)
    assert.match(textOf(alphaHead!.querySelector('.vcs-tile-sync-note')), /^sync\.published:\{"upstream":"origin\/main"\}/u)
  })
})

test('first push from a different repository row keeps the confirmed target visible after refusal', async () => {
  const beta = tileRepo(tileBeta, [])
  beta.pointers[0].upstream = null
  await withGitPanel([tileRepo(tileAlpha, []), beta], {
    width: 1200, panelState: { layout: 'repos' },
    read: query => query.pathname === '/api/vcs.remotes' && query.searchParams.get('repo') === tileBeta
      ? { branch: 'main', remote: 'fork' } : {},
    write: (_route, _request, json) => json({ error: { code: 'publish-stale' } }, 409),
  }, async ({ harness, body, dialog, submit, writes, escape }) => {
    const row = body.querySelector(`[data-overview-key="repo:${tileBeta}"]`)
    openContextMenu(row!.querySelector('.vcs-overview-sync')!)
    await harness.settle()
    harness.mouseClick(body.querySelectorAll('[data-ops-item]')[3])
    await harness.settle()
    assert.match(textOf(dialog()), /fixture\/beta.*fork.*refs\/heads\/main/u)
    submit()
    await harness.settle()
    assert.equal(writes[0][1].repo, tileBeta)
    assert.match(textOf(dialog()), /fork.*error.publishStale/u)
    submit()
    await harness.settle()
    assert.equal(writes.length, 1)
    await escape()
  })
})

test('automatic fetch waits for the panel, document and window, then reattempts on return without showing failures', async () => {
  const answer = Promise.withResolvers<void>()
  await withGitPanel([tileRepo(tileAlpha, [])], {
    panelState: { layout: 'history' },
    async write(path, request, json) {
      assert.equal(path, '/api/vcs.fetch')
      assert.equal(request.mode, 'auto')
      await answer.promise
      return json({ error: { code: 'remote-failed' } }, 502)
    },
  }, async ({ harness, body, mountPanel, writes }) => {
    let focused = false
    ;(harness.document as any).hasFocus = () => focused
    mountPanel({ visible: false })
    focused = true
    harness.dispatchWindow('focus')
    await harness.settle()
    assert.equal(writes.length, 0, 'hidden panel cannot fetch')
    harness.document.visibilityState = 'hidden'
    harness.dispatchDocument('visibilitychange')
    mountPanel({ visible: true })
    await harness.settle()
    assert.equal(writes.length, 0, 'hidden document cannot fetch')
    focused = false
    harness.dispatchWindow('blur')
    harness.document.visibilityState = 'visible'
    harness.dispatchDocument('visibilitychange')
    await harness.settle()
    assert.equal(writes.length, 0, 'visible unfocused window cannot fetch')
    focused = true
    harness.dispatchWindow('focus')
    await harness.settle()
    assert.equal(writes.length, 1)
    assert.equal(writes[0][1].repo, tileAlpha)
    focused = false
    harness.dispatchWindow('blur')
    focused = true
    harness.dispatchWindow('focus')
    await harness.settle()
    assert.equal(writes.length, 1, 'in-flight fetch is shared across return to foreground')
    answer.resolve()
    await harness.settle()
    assert.ok(body.querySelector('.vcs-notice') == null)
    focused = false
    harness.dispatchWindow('blur')
    focused = true
    harness.dispatchWindow('focus')
    await harness.settle()
    assert.equal(writes.length, 2, 'another return attempts again once the prior request has settled')
  })
})

test('All repositories syncs hidden rows, keeps keyboard focus, and summarizes mixed results', async () => {
  const alpha = tileRepo(tileAlpha, [], undefined, { ahead: 0, behind: 2 })
  const beta = tileRepo(tileBeta, [], undefined, { ahead: 3, behind: 0 })
  const detached = tileRepo('/fixture/detached', [], [tileTree('/fixture/detached', { branch: null })])
  const first = Promise.withResolvers<void>()
  try {
    await withGitPanel([alpha, beta, detached], {
      width: 1200, panelState: { layout: 'repos' },
      async write(path, { repo }, json) {
        assert.equal(path, '/api/vcs.sync')
        if (repo === tileAlpha) {
          await first.promise
          return json({ error: { code: 'internal' } }, 500)
        }
        return json({ upstream: 'origin/main', pulled: 0, pushed: 1 })
      },
    }, async ({ harness, body, writes, reads, persisted }) => {
      const q = (selector: any) => body.querySelector(selector)
      const button = () => q('.vcs-batch-sync')
      const summary = () => q('.vcs-batch-note')
      const tallies = () => summary()!.querySelectorAll('.vcs-batch-tally').map(tally => {
        assert.equal(tally.attributes.get('aria-hidden'), 'true')
        return [tally.dataset.tone, textOf(tally)]
      })
      q('[aria-label="overview.searchLabel"]')!.props.onChange({ target: { value: 'no matching rows' } })
      await harness.settle()
      assert.equal(q(`[data-repository="${tileBeta}"]`), null)
      // The header's sync sits in the tab order, outside the list's roving cursor.
      assert.equal(button()!.props.tabIndex, undefined)
      assert.equal(textOf(summary()), '')
      assert.equal(summary()!.attributes.get('role'), 'status')
      // The result ends the tools row's start, after every button there, and stays out of the title row.
      const head = q('.vcs-repos-column')!.querySelector('.vcs-column-head')
      assert.ok([...head!.querySelector('.vcs-column-tools-start')!.children].at(-1) === summary())
      assert.ok(head!.querySelector('.vcs-column-title-row')!.querySelector('.vcs-batch-note') == null)
      assert.equal(button()!.attributes.get('aria-label'), 'all.sync:{"ahead":"3","behind":"2"}')
      assert.equal(textOf(button()!.querySelector('.vcs-ahead')), '3')
      assert.equal(textOf(button()!.querySelector('.vcs-behind')), '2')
      button()!.focus()
      const overviewReads = reads.overview.length
      harness.keyClick(button()!)
      await harness.settle()
      assert.equal(textOf(summary()), 'top.syncing')
      assert.deepEqual(tallies(), [], 'a running batch shows no counts yet')
      assert.equal(button()!.attributes.get('aria-busy'), 'true')
      assert.ok(harness.document.activeElement === button())
      harness.mouseClick(button()!)
      assert.deepEqual(writes.map(([, payload]) => payload.repo), [tileAlpha, tileBeta])
      first.resolve()
      await harness.settle()
      assert.deepEqual(writes.map(([, payload]) => payload.repo), [tileAlpha, tileBeta])
      assert.equal(persisted().timelineScope, 'repository')
      assert.equal(persisted().repo, tileAlpha)
      assert.ok(harness.document.activeElement === button())
      assert.equal(button()!.attributes.get('aria-busy'), undefined)
      assert.match(textOf(summary()), /all.syncResult:\{"succeeded":"1","failed":"1","skipped":"1"\}/u)
      assert.match(textOf(summary()), /all.syncCommits:\{"pushed":"1","pulled":"0"\}/u)
      assert.match(summary()!.attributes.get('title')!, /\/fixture\//u)
      // On screen the sentence is two counts; the sentence itself is for assistive technology and the tooltip.
      assert.deepEqual(tallies(), [['success', '1'], ['error', '1']])
      assert.match(textOf(summary()!.querySelector('.vcs-sr-only')), /all.syncResult/u)
      assert.match(summary()!.attributes.get('title')!, /all.syncResult/u)
      assert.equal(reads.overview.length, overviewReads + 1)
    })
  } finally {
    first.resolve()
  }
})

test('an overview row sync is unavailable while another write holds its repository', async () => {
  const topic = tilePointer('topic', tileTopic, { ahead: 2, unique: 2, upstream: 'origin/topic' })
  const alpha = tileRepo(tileAlpha, [topic], undefined, { ahead: 0, behind: 1 })
  const push = Promise.withResolvers<void>()
  try {
    await withGitPanel([alpha, tileRepo(tileBeta, [])], {
      width: 1200, panelState: { layout: 'repos' },
      async write(path, _body, json) {
        assert.equal(path, '/api/vcs.branch')
        await push.promise
        return json({ action: 'push', branch: 'topic', remote: 'origin' })
      },
    }, async ({ harness, body, writes }) => {
      const rowSync = () => body.querySelector(`[data-overview-key="repo:${tileAlpha}"]`)!.querySelector('.vcs-overview-sync')
      const chip = body.querySelectorAll('[data-pointer-id]').find(element => element.dataset.pointerId.endsWith('\0topic'))
      chip!.props.onContextMenu({ clientX: 20, clientY: 20, preventDefault() {}, stopPropagation() {}, currentTarget: chip })
      await harness.settle()
      const pushItem = body.querySelectorAll('[data-ops-item]').find(item => textOf(item) === 'branch.push → origin/topic')
      assert.ok(pushItem)
      harness.mouseClick(pushItem!)
      await harness.settle()
      assert.deepEqual(writes.map(([path]) => path), ['/api/vcs.branch'])
      assert.equal(rowSync()!.attributes.get('aria-disabled'), 'true')
      assert.equal(rowSync()!.attributes.get('aria-busy'), undefined)
      assert.equal(rowSync()!.props.title, 'branch.pushing')
      harness.mouseClick(rowSync()!)
      await harness.settle()
      assert.deepEqual(writes.map(([path]) => path), ['/api/vcs.branch'], 'the blocked control does not write')
      push.resolve()
      await harness.settle()
      assert.equal(rowSync()!.attributes.get('aria-disabled'), undefined)
    })
  } finally {
    push.resolve()
  }
})

test('RepoAtelier stages a line directly, displays mixed file state, and replays the index action', async () => {
  await withHarness({ width: 1000, fakeWindow: true }, async harness => {
  const repo = '/repo'
  const path = 'example.txt'
  const fingerprint = 'a'.repeat(64)
  const sha = 'b'.repeat(40)
  let staged = false
  let hasHistory = false
  let blockUndo = false
  const action = { id: 'action-1', scope: 'unstaged', path, lineCount: 1 }
  const history = () => ({ undo: hasHistory && staged ? action : null, redo: hasHistory && !staged ? action : null })
  const writes: any[] = []
  const entry = { path, status: 'M', added: 1, deleted: 1 }
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    switch (parsed.pathname) {
      case '/api/vcs.repositories':
        return json({ repositories: [{ path: repo, name: 'repo', vcs: 'git', enclosing: true, capabilities: GIT_CAPABILITIES }] })
      case '/api/vcs.status':
        return json({ capabilities: GIT_CAPABILITIES, defaultNode: 'worktree', branch: { name: 'main', oid: sha }, total: staged ? 2 : 1,
          groups: { staged: staged ? [entry] : [], unstaged: [entry], untracked: [] }, stageHistory: history() })
      case '/api/vcs.log':
        return json({ commits: [{ sha, parents: [], refs: [], author: 'Ada', subject: 'base' }] })
      case '/api/vcs.diff':
        return json({ kind: 'text', path, before: true, after: true, lineStaging: true, indexOid: sha,
          fingerprint: staged ? 'c'.repeat(64) : fingerprint,
          hunks: [{ oldStart: 1, newStart: 1,
            lines: !staged ? [' shared', '-before', '+after']
              : parsed.searchParams.get('scope') === 'staged' ? [' shared', ' before', '+after'] : [' shared', '-before', ' after'],
            oldLines: staged && parsed.searchParams.get('scope') !== 'staged' ? 3 : 2,
            newLines: staged && parsed.searchParams.get('scope') === 'staged' ? 3 : 2 }] })
      case '/api/vcs.stage': {
        const write = JSON.parse(init!.body as string)
        assert.equal(init!.method, 'POST')
        writes.push(write)
        staged = write.scope !== 'staged'
        hasHistory = true
        return json({ scope: write.scope, path })
      }
      case '/api/vcs.stage-history': {
        const write = JSON.parse(init!.body as string)
        assert.equal(init!.method, 'POST')
        writes.push(write)
        if (blockUndo) {
          return { ok: false, status: 409, async json() { return { error: { code: 'stage-history-stale' } } } }
        }
        staged = write.action === 'redo'
        return json({ action: write.action, stageHistory: history() })
      }
      default: throw new Error(`unexpected route: ${parsed.pathname}`)
    }
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'stage-session', t }))
    await harness.settle()
    const body = harness.document.body
    // The staging layout is a Render menu option: each use opens the menu, reads or toggles it, and closes it.
    const stagingOption = async (run: any) => {
      harness.mouseClick(body.querySelector('[aria-label="detail.render"]')!)
      await harness.settle()
      const result = run(body.querySelector('[data-render-option="staging"]'))
      harness.keyDown(harness.document.activeElement, 'Escape')
      await harness.settle()
      return result
    }
    const layoutMerged = () => stagingOption((item: any) => item.attributes.get('aria-checked'))
    const toggleLayout = () => stagingOption((item: any) => { harness.mouseClick(item) })
    const merged = () => body.querySelector('[data-file-key="merged|example.txt"]')
    const unstaged = () => body.querySelector('[data-file-key="unstaged|example.txt"]')
    const undo = () => body.querySelector('[data-stage-history="undo"]')
    const redo = () => body.querySelector('[data-stage-history="redo"]')
    assert.equal(await layoutMerged(), 'true', 'working tree starts in the merged view by default')
    assert.ok(merged())
    assert.ok(unstaged() == null)
    assert.equal(undo()!.attributes.get('aria-disabled'), 'true')
    assert.equal(redo()!.attributes.get('aria-disabled'), 'true')
    await toggleLayout()
    assert.equal(await layoutMerged(), 'false')
    const foldedFileStyle = unstaged()!.props.style
    assert.deepEqual(foldedFileStyle, { '--vcs-level': 1 }, 'a grouped file at the root of its group sits one level in')
    assert.equal(unstaged()!.querySelector('.vcs-tree-file-head')!.props.style, undefined, 'the stylesheet places a row from its level')
    unstaged()!.querySelector('.vcs-tree-file-head')!.props.onClick()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    assert.equal(unstaged()!.attributes.get('data-open'), 'true', 'an expanded file renders as a card')
    assert.ok(unstaged()!.querySelector('.vcs-card-head'))
    assert.ok(unstaged()!.querySelector('.vcs-card-body'))
    assert.deepEqual(unstaged()!.props.style, foldedFileStyle, 'an open card keeps its row level')
    assert.equal(unstaged()!.querySelector('.vcs-tree-file-head')!.props.style, undefined, 'an open file head keeps its folded geometry')
    const stagingBox = () => unstaged()!.querySelector('.vcs-stage-file')
    assert.equal(stagingBox()!.attributes.get('role'), undefined, 'separate groups state the index side, so a file has a command')
    assert.equal(stagingBox()!.attributes.get('data-stage-direction'), 'stage')
    assert.equal(stagingBox()!.attributes.get('data-partial'), undefined)
    assert.equal(stagingBox()!.props.tabIndex, -1, 'the tree keeps one Tab stop; s and u reach the command')
    const lines = unstaged()!.querySelectorAll('[data-stage-line]')
    assert.equal(lines.length, 2, 'each changed line has a hover action and context has none')
    assert.equal(lines[1].attributes.get('role'), undefined, 'changed lines use hover commands instead of permanent checkboxes')
    assert.equal(lines[1].attributes.get('data-stage-direction'), 'stage')
    assert.equal(lines.every(line => line.props.tabIndex === -1), true, 'diff line buttons do not add Tab stops')
    harness.mouseClick(lines[1])
    await harness.settle()
    assert.deepEqual(writes, [{ scopeId: 'stage-session', repo, path, scope: 'unstaged', fingerprint, lines: [{ hunk: 0, line: 2 }] }])
    const remaining = unstaged()!.querySelectorAll('[data-stage-line]')
    assert.equal(remaining.length, 1)
    assert.equal(stagingBox()!.attributes.get('data-partial'), '')
    assert.match(stagingBox()!.attributes.get('title')!, /stage\.stageRemainingFileChanges/u)
    assert.match(undo()!.attributes.get('title')!, /stage\.stageLine.*example\.txt/u)
    blockUndo = true
    harness.keyClick(undo()!)
    await harness.settle()
    assert.match(textOf(body.querySelector('.vcs-notice')), /error\.stageHistoryStale/u)
    assert.ok(body.querySelector('[data-file-key="staged|example.txt"]'))
    assert.ok(harness.document.activeElement === undo())

    blockUndo = false
    harness.keyClick(undo()!)
    await harness.settle()
    assert.deepEqual(writes[2], { scopeId: 'stage-session', repo, action: 'undo', id: action.id })
    assert.equal(undo()!.attributes.get('aria-disabled'), 'true')
    assert.ok((body.querySelector('[data-file-key="staged|example.txt"]')) == null)
    harness.keyClick(redo()!)
    await harness.settle()
    assert.deepEqual(writes[3], { scopeId: 'stage-session', repo, action: 'redo', id: action.id })
    assert.equal(redo()!.attributes.get('aria-disabled'), 'true')
    const stagedFile = body.querySelector('[data-file-key="staged|example.txt"]')
    const stagedBox = stagedFile!.querySelector('.vcs-stage-file')
    assert.equal(stagedBox!.attributes.get('data-stage-direction'), 'unstage')
    assert.equal(stagedBox!.attributes.get('data-partial'), '')
    assert.match(stagedBox!.attributes.get('title')!, /stage\.unstageAllFileChanges/u)
    harness.mouseClick(stagedFile!.querySelector('.vcs-tree-file-head')!)
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    assert.equal(stagedFile!.querySelector('[data-stage-line]')!.attributes.get('data-stage-direction'), 'unstage')
    harness.mouseClick(stagedBox!)
    await harness.settle()
    assert.deepEqual(writes[4], { scopeId: 'stage-session', repo, path, scope: 'staged' })
    assert.ok((body.querySelector('[data-file-key="staged|example.txt"]')) == null)

    assert.equal(await layoutMerged(), 'false')
    await toggleLayout()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    const stageLine = () => merged()!.querySelector('[data-stage-line="0:2"]')
    assert.equal(await layoutMerged(), 'true')
    assert.ok(unstaged() == null)
    assert.equal(merged()!.querySelector('.vcs-tree-file-head')!.attributes.get('aria-expanded'), 'true')
    assert.equal(merged()!.querySelector('[data-stage-state="unstaged"]') !== null, true, 'merged unstaged lines carry dashed-bar state')
    harness.mouseClick(stageLine()!)
    await harness.settle()
    assert.deepEqual(writes[5], { scopeId: 'stage-session', repo, path, scope: 'unstaged', fingerprint, lines: [{ hunk: 0, line: 2 }] })
    assert.equal(merged()!.querySelector('.vcs-stage-file')!.attributes.get('aria-checked'), 'mixed')
    assert.equal(merged()!.querySelectorAll('[data-review-view]').length, 1)
    assert.equal(stageLine()!.attributes.get('data-stage-direction'), 'unstage')
    assert.equal(merged()!.querySelector('[data-stage-state="staged"]') !== null, true, 'merged staged lines carry solid-bar state')
    assert.equal(merged()!.querySelector('[data-stage-state="unstaged"]') !== null, true, 'remaining merged unstaged lines stay dashed')
    harness.mouseClick(stageLine()!)
    await harness.settle()
    assert.deepEqual(writes[6], { scopeId: 'stage-session', repo, path, scope: 'staged', fingerprint: 'c'.repeat(64), lines: [{ hunk: 0, line: 2 }] })
    harness.mouseClick(stageLine()!)
    await harness.settle()
    const menuTrigger = merged()!.querySelector('[aria-haspopup="menu"]')
    assert.ok(merged()!.querySelector('.vcs-card-head')!.querySelector('[aria-haspopup="menu"]'), 'file stage menu sits inside the card head')
    harness.keyClick(menuTrigger!)
    await harness.settle()
    const unstageFile = merged()!.querySelector('[role="menuitem"]')
    assert.ok(unstageFile, 'the mixed file menu opens')
    assert.ok(harness.document.activeElement === unstageFile, `expected menu item focus, got ${harness.document.activeElement?.props.className}`)
    harness.keyClick(unstageFile!)
    await harness.settle()
    assert.deepEqual(writes[8], { scopeId: 'stage-session', repo, path, scope: 'staged' })
    assert.equal(merged()!.querySelector('.vcs-stage-file')!.attributes.get('aria-checked'), 'false')
    await toggleLayout()
    assert.equal(await layoutMerged(), 'false')
    assert.ok(merged() == null)
    assert.equal(unstaged()!.querySelector('.vcs-tree-file-head')!.attributes.get('aria-expanded'), 'true')

    await toggleLayout()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    const hunkHeader = () => merged()!.querySelector('[data-diff-hunk-header]')
    const hunkBtn = (direction: any) => merged()!.querySelectorAll('[data-stage-hunk]')
      .find(el => el.attributes.get('data-stage-direction') === direction) ?? null
    const hunkStageBtn = () => hunkBtn('stage')
    const hunkUnstageBtn = () => hunkBtn('unstage')
    assert.equal(hunkHeader()!.attributes.get('aria-keyshortcuts'), 's')
    assert.equal(textOf(hunkStageBtn()), 'stage.stageHunkButton')
    assert.equal(hunkUnstageBtn(), null)
    // Focus the hunk header and press `s` to stage the hunk directly via keyboard.
    harness.mouseClick(hunkHeader()!)
    assert.ok(harness.document.activeElement === hunkHeader())
    harness.keyDown(hunkHeader()!, 's')
    await harness.settle()
    assert.deepEqual(writes[9], { scopeId: 'stage-session', repo, path, scope: 'unstaged', fingerprint,
      lines: [{ hunk: 0, line: 1 }, { hunk: 0, line: 2 }] })
    assert.equal(merged()!.querySelector('.vcs-tree-file-head')!.attributes.get('aria-expanded'), 'true')
    // Partial staging in merged view shows both Stage remaining and Unstage hunk buttons and accepts both s and u.
    assert.equal(hunkHeader()!.attributes.get('aria-keyshortcuts'), 's u')
    assert.equal(textOf(hunkStageBtn()), 'stage.stageRemainingHunkButton')
    assert.equal(textOf(hunkUnstageBtn()), 'stage.unstageHunkButton')
    assert.ok(harness.document.activeElement === hunkHeader(), 'focus stays on the hunk header after refresh')
    harness.mouseClick(hunkStageBtn()!)
    await harness.settle()
    assert.deepEqual(writes[10], { scopeId: 'stage-session', repo, path, scope: 'unstaged', fingerprint: 'c'.repeat(64),
      lines: [{ hunk: 0, line: 1 }] })
  })
})

test('ChangeTree stages a group, a folder, or a file from its gutter and with s and u', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const writes: any[] = []
    const onStage = async (target: any) => { writes.push(target); return true }
    const mount = (groups: any, { writable = true, stageDisabled = false } = {}) => {
      harness.mountTree(harness.react.createElement(ChangeTree, {
        api: { async diff(_repo: any, target: any) { return { kind: 'text', path: target.path, before: true, after: true, hunks: [] } } },
        repo: '/repo', rev: null, rows: buildNodeRows(groups), budget: new Map(), folds: {}, split: false, wrap: false, diffStyle: 'auto',
        revision: 0, cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
        control: { current: null }, onStage: writable ? onStage : undefined, partiallyStaged: new Set(['src/a.js']),
        stageDisabled, t, locale: 'en-US',
      }))
      return harness.settle()
    }
    const separate = [
      { id: 'staged', header: true, entries: [{ path: 'src/a.js', status: 'R', origPath: 'src/old.js', added: 1, deleted: 0 }] },
      { id: 'unstaged', header: true, entries: [
        { path: 'src/a.js', status: 'M', added: 1, deleted: 0 },
        { path: 'src/conflict.js', status: 'U', conflict: true },
        { path: 'notes/', status: 'U', untracked: true, directory: true },
      ] },
    ]
    const tree = () => harness.document.body.querySelector('.vcs-tree')
    const head = (key: any) => tree()!.querySelector(`[data-row-key="${key}"]`)
    const control = (key: any) => {
      const button = head(key)
      const wrap = button!.classList.contains('vcs-tree-file-head') ? button!.parentElement!.parentElement : button!.parentElement
      return wrap!.querySelector('[data-stage-direction]') ?? wrap!.querySelector('[role="checkbox"]')
    }
    const press = async (key: any, letter: any) => {
      harness.mouseClick(head(key)!)
      const result = harness.keyDown(head(key)!, letter)
      await harness.settle()
      return result
    }

    // A move shows where the file was, since its name says nothing; a new name in the same directory is enough.
    const formerName = (key: any) => textOf(head(key)!.querySelector('.vcs-tree-file-name')!.querySelector('.vcs-dim'))
    await mount([{ id: 'unstaged', header: true, entries: [{ path: 'lib/a.js', status: 'R', origPath: 'src/a.js' }] }])
    assert.equal(formerName('unstaged|lib/a.js'), 'src/a.js →')
    harness.unmount()
    await mount(separate)
    assert.equal(formerName('staged|src/a.js'), 'old.js →')
    assert.equal(control('staged|')!.attributes.get('data-stage-direction'), 'unstage')
    assert.equal(control('staged|')!.attributes.get('title'), 'stage.unstageAll')
    assert.equal(control('unstaged|src')!.attributes.get('title'), 'stage.stageFolder · src/')
    assert.equal(head('staged|')!.attributes.get('aria-keyshortcuts'), 'u')
    assert.equal(head('unstaged|src')!.attributes.get('aria-keyshortcuts'), 's')
    assert.equal(control('unstaged|src/a.js')!.attributes.get('data-partial'), '')
    assert.ok((head('unstaged|src/a.js')!.querySelector('.vcs-chevron')) == null, 'a file shows its status in the chevron slot')
    assert.ok(head('unstaged|src')!.querySelector('.vcs-chevron'))
    assert.equal(control('unstaged|src/conflict.js'), null, 'a conflict is resolved elsewhere')
    assert.equal(head('unstaged|src/conflict.js')!.attributes.get('aria-keyshortcuts'), undefined)

    harness.mouseClick(control('unstaged|')!)
    await harness.settle()
    assert.deepEqual(writes.at(-1), { scope: 'unstaged', files: [{ path: 'src/a.js' }, { path: 'notes/' }] })
    assert.ok(harness.document.activeElement === (head('unstaged|')), 'a row command leaves focus on its row')
    assert.equal((await press('unstaged|src', 's')).prevented, true)
    assert.deepEqual(writes.at(-1), { scope: 'unstaged', files: [{ path: 'src/a.js' }] })
    assert.equal((await press('staged|src', 'u')).prevented, true)
    assert.deepEqual(writes.at(-1), { scope: 'staged', files: [{ path: 'src/a.js', oldPath: 'src/old.js' }] })
    await press('unstaged|notes', 's')
    assert.deepEqual(writes.at(-1), { scope: 'unstaged', files: [{ path: 'notes/' }] })
    await press('unstaged|src/a.js', 's')
    assert.deepEqual(writes.at(-1), { scope: 'unstaged', path: 'src/a.js' })
    const count = writes.length
    assert.equal((await press('unstaged|src', 'u')).prevented, false, 'rows under Unstaged only stage')
    assert.equal((await press('staged|src/a.js', 's')).prevented, false, 'rows under Staged only unstage')
    assert.equal((await press('unstaged|src/conflict.js', 's')).prevented, false)
    assert.equal(writes.length, count)

    await mount(mergedWorktreeGroups(separate))
    assert.equal(control('merged-dir|src')!.attributes.get('aria-checked'), 'mixed', 'the conflict does not count')
    assert.equal(control('merged-dir|src')!.props.tabIndex, -1)
    assert.equal(control('unstaged|notes')!.attributes.get('aria-checked'), 'false')
    harness.mouseClick(control('merged-dir|src')!)
    await harness.settle()
    assert.deepEqual(writes.at(-1), { scope: 'unstaged', files: [{ path: 'src/a.js' }] })
    await press('merged-dir|src', 'u')
    assert.deepEqual(writes.at(-1), { scope: 'staged', files: [{ path: 'src/a.js', oldPath: 'src/old.js' }] })
    await press('merged|src/a.js', 'u')
    assert.deepEqual(writes.at(-1), { scope: 'staged', path: 'src/a.js', oldPath: 'src/old.js' })
    await press('merged|src/a.js', 's')
    assert.deepEqual(writes.at(-1), { scope: 'unstaged', path: 'src/a.js' })

    const before = writes.length
    await mount(separate, { stageDisabled: true })
    assert.equal((await press('unstaged|src', 's')).prevented, true, 'a busy index swallows the key')
    harness.mouseClick(control('unstaged|')!)
    await harness.settle()
    assert.equal(writes.length, before)
    await mount([{ id: 'commit', header: false, entries: [{ path: 'src/a.js', status: 'M' }] }], { writable: false })
    assert.ok(tree()!.querySelector('.vcs-stage-gutter') == null, 'a commit has nothing to stage')
    assert.equal((await press('commit|src/a.js', 's')).prevented, false)
  })
})

test('ChangeTree keeps the cursor on the focused row when a refresh restores the reading row', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [
      { id: 'staged', header: true, entries: [{ path: 'docs/a.md', status: 'A' }] },
      { id: 'unstaged', header: true, entries: [{ path: 'src/b.js', status: 'M' }, { path: 'src/c.js', status: 'M' }] },
    ]
    const mount = (revision: any) => {
      harness.mountTree(harness.react.createElement(ChangeTree, {
        api: { async diff(_repo: any, target: any) { return { kind: 'text', path: target.path, before: true, after: true, hunks: [] } } },
        repo: '/repo', rev: null, rows: buildNodeRows(groups), budget: new Map(), folds: {}, split: false, wrap: false, diffStyle: 'auto',
        revision, cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
        control: { current: null }, onStage: async () => true, partiallyStaged: new Set(), stageDisabled: false, t, locale: 'en-US',
      }))
      return harness.settle()
    }
    await mount(0)
    const head = (key: any) => harness.document.body.querySelector(`[data-row-key="${key}"]`)
    harness.mouseClick(head('unstaged|src')!)
    assert.ok(harness.document.activeElement === (head('unstaged|src')))
    // An automatic refresh anchors on the reading row at the top of the tree.
    await mount(1)
    assert.ok(harness.document.activeElement === (head('unstaged|src')))
    assert.equal(head('unstaged|src')!.props.tabIndex, 0, 'the focused row stays the cursor')
    assert.equal(head('staged|')!.props.tabIndex, -1)
  })
})

test('FileDiff split layouts stage the exact side and suppress disabled actions', async () => {
  for (const wrap of [false, true]) {
    await withHarness({ width: 1000 }, async harness => {
      const { FileDiff } = await loadClientModule('src/react/diff/FileDiff.ts', harness)
      const writes: any[] = []
      const state = {
        kind: 'text', path: 'example.txt', before: true, after: true, lineStaging: true,
        fingerprint: 'a'.repeat(64),
        hunks: [{ oldStart: 3, newStart: 8, oldLines: 3, newLines: 2,
          lines: [' shared', '-first', '-second', '+replacement'] }],
      }
      const render = (stageDisabled: any) => harness.mount(harness.react.createElement(FileDiff, {
        state, split: true, wrap, diffStyle: 'auto', stageScope: 'staged', stageDisabled, t,
        onStageLines(fingerprint: any, lines: any) { writes.push({ fingerprint, lines }); return true },
      }))
      render(false)
      await harness.settle()
      const body = harness.document.body
      const deleted = body.querySelector('[data-stage-line="0:2"]')
      const added = body.querySelector('[data-stage-line="0:3"]')
      assert.equal(body.querySelectorAll('[data-stage-line]').length, 3)
      assert.equal(deleted!.attributes.get('data-stage-direction'), 'unstage')
      assert.equal(added!.attributes.get('data-stage-direction'), 'unstage')
      assert.equal(deleted!.props.tabIndex, -1)
      harness.mouseClick(deleted!)
      harness.mouseClick(added!)
      assert.deepEqual(writes, [2, 3].map(line => ({ fingerprint: state.fingerprint, lines: [{ hunk: 0, line }] })))
      const hunks = body.querySelectorAll('[data-stage-hunk]')
      assert.equal(hunks.length, 1, 'both split columns share a single hunk action')
      assert.equal(hunks[0].attributes.get('data-stage-direction'), 'unstage')
      assert.equal(textOf(hunks[0]), 'stage.unstageHunkButton')
      assert.equal(hunks[0].props.tabIndex, -1)
      harness.mouseClick(hunks[0])
      assert.deepEqual(writes[2], { fingerprint: state.fingerprint, lines: [1, 2, 3].map(line => ({ hunk: 0, line })) })

      render(true)
      await harness.settle()
      const disabled = body.querySelector('[data-stage-line="0:3"]')
      assert.equal(disabled!.attributes.get('aria-disabled'), 'true')
      harness.mouseClick(disabled!)
      const disabledHunk = body.querySelector('[data-stage-hunk]')
      assert.equal(disabledHunk!.attributes.get('aria-disabled'), 'true')
      harness.mouseClick(disabledHunk!)
      assert.equal(writes.length, 3)
    })
  }
})

test('FileDiff multi-line selection bar handles Shift+Click ranges, merged mixed selections, and Escape dismissal', async () => {
  await withHarness({ width: 900 }, async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const writes: any[] = []
    let leftTree = 0
    const groups = [{
      id: 'merged',
      header: false,
      entries: [{
        path: 'example.txt',
        status: 'M',
        partiallyStaged: true,
        added: 3,
        deleted: 1,
        sources: {
          staged: { path: 'example.txt', status: 'M', added: 1, deleted: 1 },
          unstaged: { path: 'example.txt', status: 'M', added: 2, deleted: 0 },
        },
      }],
    }]
    const stagedDiff = {
      kind: 'text', path: 'example.txt', before: true, after: true, indexOid: 'idx1', lineStaging: true, fingerprint: 's'.repeat(64),
      hunks: [{ oldStart: 1, newStart: 1, oldLines: 2, newLines: 2, lines: [' ctx', '-removed', '+stagedAdd'] }],
    }
    const unstagedDiff = {
      kind: 'text', path: 'example.txt', before: true, after: true, indexOid: 'idx1', lineStaging: true, fingerprint: 'u'.repeat(64),
      hunks: [{ oldStart: 1, newStart: 1, oldLines: 2, newLines: 4, lines: [' ctx', ' stagedAdd', '+unstagedAdd1', '+unstagedAdd2'] }],
    }
    harness.mountTree(harness.react.createElement(ChangeTree, {
      api: { async diff(_repo: any, target: any) { return target.scope === 'staged' ? stagedDiff : unstagedDiff } },
      repo: '/repo', rev: null, rows: buildNodeRows(groups), budget: new Map(), folds: { 'merged|example.txt': false },
      split: false, wrap: false, diffStyle: 'auto', revision: 0, cache: new Map(), initialAnchor: null,
      onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() { leftTree += 1 },
      control: { current: null },
      onStage: async (target: any) => { writes.push(target); return true },
      partiallyStaged: new Set(['example.txt']), stageDisabled: false, t, locale: 'en-US',
    }))
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    const body = harness.document.body
    const file = body.querySelector('[data-file-key="merged|example.txt"]')
    assert.equal(file!.attributes.get('data-open'), 'true')
    // Solid vs dashed state attributes on merged lines.
    assert.ok(file!.querySelector('[data-stage-state="staged"]'))
    assert.ok(file!.querySelector('[data-stage-state="unstaged"]'))

    // Single click sets anchor; Shift+Click on a later changed line selects the mixed range and opens the floating bar.
    const firstBtn = file!.querySelector('[data-stage-line="0:1"]')
    const lastBtn = file!.querySelector('[data-stage-line="0:4"]')
    harness.mouseClick(firstBtn!)
    await harness.settle()
    assert.equal(writes.length, 1, 'plain click stages/unstages the single line')
    lastBtn!.props.onClick({ shiftKey: true, stopPropagation() {} })
    await harness.settle()
    const bar = () => file!.querySelector('.vcs-diff-selection-bar')
    assert.ok(bar(), 'Shift+Click range opens the floating selection bar')
    assert.ok(bar()!.querySelector('[data-stage-selection="stage"]'), 'mixed range offers stage selected button')
    assert.ok(bar()!.querySelector('[data-stage-selection="unstage"]'), 'mixed range offers unstage selected button')

    // First Escape clears the line selection without leaving the change tree; second Escape leaves the tree.
    const head = file!.querySelector('.vcs-tree-file-head')
    head!.focus()
    harness.keyDown(head!, 'Escape')
    await harness.settle()
    assert.ok(bar() == null, 'first Escape dismisses the floating selection bar')
    assert.equal(leftTree, 0, 'first Escape stays inside the change tree')
    harness.keyDown(head!, 'Escape')
    assert.equal(leftTree, 1, 'second Escape leaves the change tree')

    // Re-select via Shift+Click and submit the unstaged subset from the floating bar.
    lastBtn!.props.onClick({ shiftKey: true, stopPropagation() {} })
    await harness.settle()
    harness.mouseClick(bar()!.querySelector('[data-stage-selection="stage"]')!)
    await harness.settle()
    assert.ok(bar() == null, 'submitting clears the selection bar')
    assert.deepEqual(writes.at(-1), {
      scope: 'unstaged',
      path: 'example.txt',
      fingerprint: 'u'.repeat(64),
      lines: [{ hunk: 0, line: 2 }, { hunk: 0, line: 3 }],
    })
  })
})

test('ChangeTree runs s and u on focused hunk headers and restores hunk focus after refresh', async () => {
  await withHarness({ width: 900 }, async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const writes: any[] = []
    let stagedFirst = false
    const makeDiff = () => ({
      kind: 'text',
      path: 'src/multi.js',
      before: true,
      after: true,
      lineStaging: true,
      fingerprint: stagedFirst ? 'b'.repeat(64) : 'a'.repeat(64),
      hunks: stagedFirst
        ? [{ oldStart: 20, newStart: 20, oldLines: 2, newLines: 3, lines: [' b', '+hunkTwo'] }]
        : [
          { oldStart: 1, newStart: 1, oldLines: 2, newLines: 3, lines: [' a', '+hunkOne'] },
          { oldStart: 20, newStart: 21, oldLines: 2, newLines: 3, lines: [' b', '+hunkTwo'] },
        ],
    })
    const makeGroups = () => [{
      id: 'unstaged',
      header: true,
      entries: [{ path: 'src/multi.js', status: 'M', added: stagedFirst ? 1 : 2, deleted: 0 }],
    }]
    const renderTree = (revision: any) => harness.mountTree(harness.react.createElement(ChangeTree, {
      api: { async diff() { return makeDiff() } },
      repo: '/repo', rev: null, rows: buildNodeRows(makeGroups()), budget: new Map(),
      folds: { 'unstaged|src/multi.js': false }, split: false, wrap: false, diffStyle: 'auto', revision,
      cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
      control: { current: null },
      onStage: async (target: any) => {
        writes.push(target)
        stagedFirst = true
        return true
      },
      partiallyStaged: new Set(), stageDisabled: false, t, locale: 'en-US',
    }))
    renderTree(0)
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    const body = harness.document.body
    const hunks = () => body.querySelectorAll('[data-diff-hunk-header]')
    assert.equal(hunks().length, 2)
    harness.mouseClick(hunks()[0])
    assert.ok(harness.document.activeElement === hunks()[0])
    assert.equal(harness.keyDown(hunks()[0], 'u').prevented, false, 'u is a no-op on an unstaged hunk')
    assert.equal(harness.keyDown(hunks()[0], 's').prevented, true, 's stages the focused hunk')
    await harness.settle()
    assert.deepEqual(writes, [{
      scope: 'unstaged',
      path: 'src/multi.js',
      fingerprint: 'a'.repeat(64),
      lines: [{ hunk: 0, line: 1 }],
    }])
    // Refresh with remaining hunk only -> focus lands on the remaining hunk header for consecutive s presses.
    renderTree(1)
    await harness.settle()
    assert.equal(hunks().length, 1)
    assert.ok(harness.document.activeElement === hunks()[0], 'focus stays on the next remaining hunk header after refresh')
  })
})

test('ChangeTree cancels pending hunk restoration when navigating to another file before or after refresh', async () => {
  for (const moveTiming of ['before-refresh', 'after-refresh']) {
    await withHarness({ width: 900 }, async harness => {
      const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
      const writes: any[] = []
      let refreshed = false
      let releaseDiff
      const diffGate = new Promise(resolve => { releaseDiff = resolve })
      const hunks = [
        { oldStart: 1, newStart: 1, oldLines: 1, newLines: 2, lines: [' a', '+first'] },
        { oldStart: 20, newStart: 21, oldLines: 1, newLines: 2, lines: [' b', '+second'] },
      ]
      const api = {
        async diff(_repo: any, target: any) {
          if (target.path === 'a.ts' && refreshed) {
            await diffGate
            return {
              kind: 'text', path: 'a.ts', before: true, after: true, lineStaging: true,
              fingerprint: 'b'.repeat(64), hunks: hunks.slice(1),
            }
          }
          return {
            kind: 'text', path: target.path, before: true, after: true, lineStaging: true,
            fingerprint: 'a'.repeat(64), hunks: target.path === 'a.ts' ? hunks : hunks.slice(0, 1),
          }
        },
      }
      const entry = (path: any, added = 1) => ({ path, status: 'M', added, deleted: 0 })
      const startRows = buildNodeRows([
        { id: 'unstaged', header: true, entries: [entry('a.ts', 2), entry('b.ts')] },
      ])
      const updatedRows = buildNodeRows([
        { id: 'staged', header: true, entries: [entry('a.ts')] },
        { id: 'unstaged', header: true, entries: [entry('a.ts'), entry('b.ts')] },
      ])
      const renderTree = (revision: any, rows: any, stageDisabled = false) => harness.mountTree(harness.react.createElement(ChangeTree, {
        api, repo: '/repo', rev: null, rows, budget: new Map(),
        folds: { 'unstaged|a.ts': false }, split: false, wrap: false, diffStyle: 'auto', revision,
        cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
        control: { current: null },
        onStage: async (target: any) => {
          writes.push(target)
          return true
        },
        partiallyStaged: refreshed ? new Set(['a.ts']) : new Set(), stageDisabled, t, locale: 'en-US',
      }))
      renderTree(0, startRows)
      for (const observer of harness.intersections) observer.trigger(() => true)
      await harness.settle()
      const firstHunk = harness.document.body.querySelector('[data-diff-hunk-header]')
      assert.ok(firstHunk)
      harness.mouseClick(firstHunk!)
      assert.equal(harness.keyDown(firstHunk!, 's').prevented, true)
      await harness.settle()
      assert.equal(writes[0]?.path, 'a.ts')

      const rowKeyOf = (el: any) => {
        for (let node = el; node; node = node.parentNode) {
          if (node.dataset?.rowKey) return node.dataset.rowKey
          if (node.dataset?.fileKey) return node.dataset.fileKey
        }
        return undefined
      }
      if (moveTiming === 'before-refresh') {
        assert.equal(harness.keyDown(harness.document.activeElement, '}').prevented, true)
        assert.equal(rowKeyOf(harness.document.activeElement), 'unstaged|b.ts')
      }
      refreshed = true
      renderTree(1, startRows, true)
      renderTree(1, updatedRows, false)
      await harness.settle()
      if (moveTiming === 'after-refresh') {
        assert.equal(harness.keyDown(harness.document.activeElement, '}').prevented, true)
      }
      assert.equal(rowKeyOf(harness.document.activeElement), 'unstaged|b.ts')
      releaseDiff!()
      await harness.settle()
      assert.equal(rowKeyOf(harness.document.activeElement), 'unstaged|b.ts')
      assert.deepEqual(
        harness.document.body.querySelectorAll('.vcs-tree-row').filter(row => row.props.tabIndex === 0).map(row => row.dataset.rowKey),
        ['unstaged|b.ts'],
      )
      assert.equal(harness.keyDown(harness.document.activeElement, 's').prevented, true)
      await harness.settle()
      assert.equal(writes[1]?.path, 'b.ts', `expected second stage on b.ts (${moveTiming})`)
      assert.equal(writes[1]?.lines, undefined, `expected whole-file stage on b.ts (${moveTiming})`)
    })
  }
})

test('ChangeTree stages the line under the cursor with s, moves on to the next line, and writes v ranges', async () => {
  await withHarness({ width: 900 }, async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const writes: any[] = []
    // The first write stages the deletion; later writes leave the comparison as it is.
    let staged = false
    const makeDiff = () => ({
      kind: 'text', path: 'src/lines.js', before: true, after: true, lineStaging: true,
      fingerprint: staged ? 'b'.repeat(64) : 'a'.repeat(64),
      hunks: [staged
        ? { oldStart: 1, newStart: 1, oldLines: 2, newLines: 4, lines: [' a', '+new1', '+new2', ' b'] }
        : { oldStart: 1, newStart: 1, oldLines: 3, newLines: 4, lines: [' a', '-old1', '+new1', '+new2', ' b'] }],
    })
    const renderTree = (revision: any) => harness.mountTree(harness.react.createElement(ChangeTree, {
      api: { async diff() { return makeDiff() } },
      repo: '/repo', rev: null,
      rows: buildNodeRows([{ id: 'unstaged', header: true, entries: [{ path: 'src/lines.js', status: 'M', added: 2, deleted: staged ? 0 : 1 }] }]),
      budget: new Map(), folds: { 'unstaged|src/lines.js': false }, split: false, wrap: false, diffStyle: 'auto', revision,
      cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
      control: { current: null },
      onStage: async (target: any) => {
        writes.push(target)
        staged = true
        return true
      },
      partiallyStaged: new Set(), stageDisabled: false, t, locale: 'en-US',
    }))
    renderTree(0)
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    const body = harness.document.body
    const line = (text: any) => body.querySelectorAll('[data-diff-stop="line"]').find(element => textOf(element).includes(text))
    const press = (key: any, extra = {}) => harness.keyDown(harness.document.activeElement, key, extra)
    const selected = () => body.querySelectorAll('[data-diff-stop="line"]')
      .filter(element => element.attributes.get('data-line-selected') !== undefined
        || element.querySelectorAll('[data-line-selected]').length > 0)
      .map(element => textOf(element).replace(/^[\d\s+-]+/u, ''))

    // A context line takes no write; a changed line writes only its direction.
    harness.mouseClick(body.querySelector('[data-diff-hunk-header]')!)
    press('j')
    assert.ok(harness.document.activeElement === line('a'))
    assert.equal(press('s').prevented, false, 's on a context line writes nothing')
    press('j')
    assert.ok(harness.document.activeElement === line('old1'))
    assert.equal(press('u').prevented, false, 'u on an unstaged line writes nothing')
    assert.equal(press('s').prevented, true, 's stages the line under the cursor')
    await harness.settle()
    assert.deepEqual(writes, [{ scope: 'unstaged', path: 'src/lines.js', fingerprint: 'a'.repeat(64), lines: [{ hunk: 0, line: 1 }] }])

    // After the refresh the cursor sits on the first line from the same place
    // that can still be staged, so pressing s again walks down the changes.
    renderTree(1)
    await harness.settle()
    assert.equal(line('old1'), undefined)
    assert.ok(harness.document.activeElement === line('new1'), 'the cursor moves on to the next stageable line')

    // `v` holds one end while `j` / `k` move the other, inside the comparison.
    press('v')
    assert.deepEqual(selected(), ['new1'])
    press('j')
    assert.ok(harness.document.activeElement === line('new2'))
    assert.deepEqual(selected(), ['new1', 'new2'])
    for (const key of ['h', 'l', 'ArrowLeft', 'ArrowRight', '{', '}', 'Enter', ' ', 'f']) {
      assert.equal(press(key).prevented, true, `${key} is held back in v mode`)
      assert.ok(harness.document.activeElement === line('new2'))
    }
    assert.deepEqual(selected(), ['new1', 'new2'])

    // Every vertical move extends the range, stopping at its comparison's
    // edge: a page, or Home and End, reach its first or last line.
    press('PageDown')
    assert.ok(harness.document.activeElement === line('b'))
    press('Home')
    assert.ok(harness.document.activeElement === line('a'))
    assert.deepEqual(selected(), ['new1'])
    press('End')
    assert.ok(harness.document.activeElement === line('b'))
    press('K', { shiftKey: true })
    assert.ok(harness.document.activeElement === line('a'))
    press('J', { shiftKey: true })
    assert.ok(harness.document.activeElement === line('b'))
    assert.deepEqual(selected(), ['new1', 'new2'])
    press('k')
    press('k')
    assert.deepEqual(selected(), ['new1'])

    // `]` / `[` extend to a hunk edge: its last line going down, its first
    // going up. Like a gutter range, the selection marks only changed lines.
    press(']')
    assert.ok(harness.document.activeElement === line('b'))
    assert.deepEqual(selected(), ['new1', 'new2'])
    press('[')
    assert.ok(harness.document.activeElement === line('a'))
    assert.deepEqual(selected(), ['new1'])

    // Escape clears the range and leaves the mode; keys move the cursor again.
    const escape = press('Escape')
    assert.equal(escape.prevented, true)
    assert.equal(escape.stopped, true, 'Escape ends the range without leaving the tree')
    assert.deepEqual(selected(), [])
    press('j')
    assert.ok(harness.document.activeElement === line('new1'))

    // `s` writes the range's changed lines, leaves the mode, and keeps the cursor at its top.
    press('v')
    press('j')
    press('j')
    assert.ok(harness.document.activeElement === line('b'))
    assert.deepEqual(selected(), ['new1', 'new2'])
    assert.equal(press('s').prevented, true)
    await harness.settle()
    assert.deepEqual(writes.at(-1), {
      scope: 'unstaged', path: 'src/lines.js', fingerprint: 'b'.repeat(64), lines: [{ hunk: 0, line: 1 }, { hunk: 0, line: 2 }],
    })
    assert.deepEqual(selected(), [])
    assert.ok(harness.document.activeElement === line('new1'))
    press('j')
    assert.ok(harness.document.activeElement === line('new2'), 'after the write j moves one line again')

    // A Shift+Click range in the number column enters the same mode: the line
    // first clicked is the anchor and the line reached is the cursor.
    harness.mouseClick(body.querySelector('[data-stage-line="0:1"]')!)
    await harness.settle()
    body.querySelector('[data-stage-line="0:2"]')!.props.onClick({ shiftKey: true, stopPropagation() {} })
    await harness.settle()
    assert.ok(harness.document.activeElement === line('new2'))
    assert.deepEqual(selected(), ['new1', 'new2'])
    press('k')
    assert.ok(harness.document.activeElement === line('new1'))
    assert.deepEqual(selected(), ['new1'], 'the keyboard moves the end the pointer reached')
    press('v')
    assert.deepEqual(selected(), [])
    press('j')
    assert.ok(harness.document.activeElement === line('new2'))
    assert.deepEqual(selected(), [], 'v left the mode, so j moves without selecting')
  })
})

test('ChangeTree reads a side-by-side row as one line stop and writes both of its cells', async () => {
  await withHarness({ width: 1200 }, async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const writes: any[] = []
    harness.mountTree(harness.react.createElement(ChangeTree, {
      api: { async diff() {
        return {
          kind: 'text', path: 'src/pair.js', before: true, after: true, lineStaging: true, fingerprint: 'c'.repeat(64),
          hunks: [{ oldStart: 1, newStart: 1, oldLines: 2, newLines: 2, lines: [' a', '-old', '+new'] }],
        }
      } },
      repo: '/repo', rev: null,
      rows: buildNodeRows([{ id: 'unstaged', header: true, entries: [{ path: 'src/pair.js', status: 'M', added: 1, deleted: 1 }] }]),
      budget: new Map(), folds: { 'unstaged|src/pair.js': false }, split: true, wrap: false, diffStyle: 'auto', revision: 0,
      cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
      control: { current: null },
      onStage: async (target: any) => { writes.push(target); return true },
      partiallyStaged: new Set(), stageDisabled: false, t, locale: 'en-US',
    }))
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    const body = harness.document.body
    const left = body.querySelector('.vcs-diff-column[data-diff-side="left"]')
    const right = body.querySelector('.vcs-diff-column[data-diff-side="right"]')
    const leftLines = left!.querySelectorAll('[data-diff-stop="line"]')
    const rightLines = right!.querySelectorAll('[data-diff-stop="line"]')
    assert.equal(leftLines.length, 2)
    assert.equal(rightLines.length, 2)
    const press = (key: any) => harness.keyDown(harness.document.activeElement, key)

    // The left cell stands for its row, so two rows are two stops. A focused
    // cell marks its partner, so the cursor covers the whole row.
    const columns = body.querySelector('.vcs-diff-columns')
    harness.mouseClick(body.querySelector('[data-diff-hunk-header]')!)
    press('j')
    assert.ok(harness.document.activeElement === leftLines[0])
    columns!.props.onFocus({ target: leftLines[0] })
    assert.equal(rightLines[0].attributes.get('data-diff-peer-cursor'), '')
    press('j')
    assert.ok(harness.document.activeElement === leftLines[1])

    // Clicking a right cell puts the cursor on its row; the next key moves on from that row.
    harness.mouseClick(rightLines[0])
    assert.ok(harness.document.activeElement === rightLines[0])
    columns!.props.onFocus({ target: rightLines[0] })
    assert.equal(leftLines[0].attributes.get('data-diff-peer-cursor'), '')
    assert.equal(rightLines[0].attributes.get('data-diff-peer-cursor'), undefined)
    press('j')
    assert.ok(harness.document.activeElement === leftLines[1])
    columns!.props.onBlur({})
    assert.equal(leftLines[0].attributes.get('data-diff-peer-cursor'), undefined, 'leaving the columns clears the mark')

    // `s` on the row writes the deletion in one cell and the addition in the other.
    assert.equal(press('s').prevented, true)
    await harness.settle()
    assert.deepEqual(writes, [{
      scope: 'unstaged', path: 'src/pair.js', fingerprint: 'c'.repeat(64), lines: [{ hunk: 0, line: 1 }, { hunk: 0, line: 2 }],
    }])
  })
})

test('ChangeTree writes both halves of a rewritten line by its number, with s, and in a v range', async () => {
  await withHarness({ width: 900 }, async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const writes: any[] = []
    harness.mountTree(harness.react.createElement(ChangeTree, {
      api: { async diff() {
        return {
          kind: 'text', path: 'src/pair.js', before: true, after: true, lineStaging: true, fingerprint: 'c'.repeat(64),
          hunks: [{ oldStart: 1, newStart: 1, oldLines: 2, newLines: 3, lines: [' a', '-const size = 1', '+const size = 2', '+more()'] }],
        }
      } },
      repo: '/repo', rev: null,
      rows: buildNodeRows([{ id: 'unstaged', header: true, entries: [{ path: 'src/pair.js', status: 'M', added: 2, deleted: 1 }] }]),
      budget: new Map(), folds: { 'unstaged|src/pair.js': false }, split: false, wrap: false, diffStyle: 'auto', revision: 0,
      cache: new Map(), initialAnchor: null, onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {},
      control: { current: null },
      onStage: async (target: any) => { writes.push(target.lines); return true },
      partiallyStaged: new Set(), stageDisabled: false, t, locale: 'en-US',
    }))
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    const body = harness.document.body
    const press = (key: any) => harness.keyDown(harness.document.activeElement, key)
    const both = [{ hunk: 0, line: 1 }, { hunk: 0, line: 2 }]
    const rewrite = body.querySelector('[data-diff-line="rewrite"]')
    const buttons = rewrite!.querySelectorAll('[data-stage-line]')
    assert.equal(buttons.length, 2, 'the old and the new number each write the row')
    for (const button of buttons) {
      harness.mouseClick(button)
      await harness.settle()
      assert.deepEqual(writes.pop(), both)
    }

    harness.mouseClick(body.querySelector('[data-diff-hunk-header]')!)
    press('j')
    press('j')
    assert.ok(harness.document.activeElement === rewrite, 'the merged row is one stop')
    assert.equal(press('s').prevented, true)
    await harness.settle()
    assert.deepEqual(writes.pop(), both)

    press('v')
    press('j')
    press('s')
    await harness.settle()
    assert.deepEqual(writes, [[...both, { hunk: 0, line: 3 }]])
  })
})

test('ChangeTree keeps the reading line and the cursor’s line when the style of rewritten lines changes', async () => {
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{ id: 'unstaged', header: false, entries: [{ path: 'a.js', status: 'M', added: 2, deleted: 2 }] }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const api = { async diff(_repo: any, target: any) {
      return {
        kind: 'text', path: target.path, before: true, after: true,
        hunks: [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: ['-const size = 1', '+const size = 2', ' mid', '-let last = 1', '+let last = 2', ' end'] }],
      }
    } }
    // Only the style changes between renders, as in the panel.
    const props = {
      api, repo: '/style', rev: null, rows, budget, folds: { 'unstaged|a.js': false },
      split: false, wrap: true, revision: 0, cache: new Map(), initialAnchor: null,
      onReading() {}, onToggleRow() {}, onBulkFold() {}, onLeave() {}, control, t, locale: 'en-US',
    }
    const render = (diffStyle: any) => harness.mountTree(harness.react.createElement(ChangeTree, { ...props, diffStyle }))
    render('lines')
    harness.intersections.at(-1)!.trigger(() => true)
    await harness.settle()
    await harness.settle()

    // Every line is 22 px tall; the second deletion is the first line below the file header, 26 px down.
    const tree = harness.document.body.querySelector('.vcs-tree')
    scrollerOf(tree).scrollTop = 1000
    tree!.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, left: 0, width: 1000 })
    const body = harness.document.body.querySelector('.vcs-tree-file-body')
    body!.getBoundingClientRect = () => ({ top: -100, bottom: 2000, height: 2100, left: 0, width: 1000 })
    const lines = () => body!.querySelectorAll('[data-diff-stop="line"]')
    const kinds = () => lines().map(line => line.attributes.get('data-diff-line'))
    const layOut = () => {
      for (const element of body!.querySelectorAll('[data-diff-line]')) {
        element.getBoundingClientRect = () => {
          const top = lines().indexOf(element) * 22 - 40 - (scrollerOf(tree).scrollTop - 1000)
          return { top, bottom: top + 22, height: 22, left: 0, width: 1000 }
        }
      }
    }
    layOut()
    harness.mouseClick(lines()[3])
    assert.ok(harness.document.activeElement === lines()[3])
    // The choice is made in a menu, which has the focus until the reader comes back.
    const switchTo = async (diffStyle: any) => {
      harness.document.activeElement.blur()
      control.current!.preserveLine(() => {})
      render(diffStyle)
      layOut()
      await harness.settle()
      layOut()
      assert.equal(control.current!.restoreFocus(), true)
    }

    await switchTo('auto')
    assert.deepEqual(kinds(), ['rewrite', 'context', 'rewrite', 'context'])
    assert.ok(harness.document.activeElement === lines()[2], 'the deletion reads on in its rewritten line')
    assert.equal(lines()[2].getBoundingClientRect().top, 26)

    await switchTo('lines')
    assert.deepEqual(kinds(), ['del', 'add', 'context', 'del', 'add', 'context'])
    assert.ok(harness.document.activeElement === lines()[4], 'a rewritten line reads on in its addition')
    assert.equal(lines()[4].getBoundingClientRect().top, 26)
  })
})

test('Git worktree lifecycle keeps filters, picks the created checkout, and falls back after removal', async () => {
  await withHarness({ width: 1000, fakeWindow: true }, async harness => {
  const repo = '/repo'
  const sibling = '/topic'
  const head = 'a'.repeat(40)
  const capabilities = { ...GIT_CAPABILITIES, worktreeCreate: true, worktreeRemove: true }
  const writes: any[] = []
  let created = false
  let dirty = true
  function json(body: any, status = 200) {
    return { ok: status === 200, status, async json() { return body } }
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const { pathname, searchParams } = new URL(url, 'http://127.0.0.1')
    if (pathname === '/api/vcs.worktree') {
      assert.equal(init!.method, 'POST')
      assert.equal(init!.credentials, 'same-origin')
      assert.equal((init!.headers as Record<string, string>)['content-type'], 'application/json')
      assert.ok((init!.headers as Record<string, string>)['X-VCS-Client'])
      const payload = JSON.parse(init!.body as string)
      writes.push(payload)
      if (payload.action === 'create') {
        created = true
      } else {
        if (dirty) return json({ error: { code: 'worktree-dirty', message: 'Host refusal' } }, 409)
        created = false
      }
      return json({ path: sibling })
    }
    assert.equal(searchParams.get('scopeId'), 'lifecycle-session')
    if (pathname === '/api/vcs.repositories') {
      const worktrees: Array<Record<string, any>> = [{ path: repo, name: 'repo', branch: 'main', head, primary: true }]
      if (created) worktrees.push({ path: sibling, name: 'topic', branch: 'topic', head, canRemove: true })
      return json({ cwd: repo, repositories: [{ path: repo, name: 'repo', vcs: 'git', enclosing: true, capabilities, worktrees }] })
    }
    if (pathname === '/api/vcs.branches') return json({ branches: [
      { name: 'main', current: true, occupied: true },
      { name: 'occupied', current: false, occupied: true },
      { name: 'topic', current: false, occupied: false },
    ], truncated: false })
    if (pathname === '/api/vcs.status') {
      return json({ capabilities, defaultNode: 'worktree', branch: { name: 'main', oid: head }, total: 0, groups: {} })
    }
    if (pathname === '/api/vcs.log') return json({ commits: [] })
    throw new Error(`unexpected route: ${pathname}`)
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'lifecycle-session', t }))
    await harness.settle()
    const body = harness.document.body
    const q = (selector: any) => body.querySelector(selector)
    const trigger = q('.vcs-checkout-button')
    const menu = () => q('.vcs-checkout-menu')
    const rows = () => menu()!.querySelectorAll('[role="menuitemcheckbox"]')
    const ranges = () => menu()!.querySelectorAll('.vcs-range-option')
    const branchItems = () => menu()!.querySelectorAll('[data-branch-item]')
    const field = (name: any) => q(`[id="vcs-worktree-${name}"]`)
    const change = (name: any, value: any) => field(name)!.props.onChange({ currentTarget: { value } })
    const submit = () => q('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    const open = async () => {
      trigger!.focus()
      harness.keyDown(trigger!, 'ArrowDown')
      await harness.settle()
    }

    // With one protected Git worktree and switchable local branches, the worktree section stays compact.
    await open()
    assert.equal(rows().length, 0, 'single protected Git worktree omits its non-toggleable checkbox row')
    assert.ok(menu()!.querySelector('.vcs-worktree-create') != null, '+ New stays reachable in compact mode')
    assert.ok(harness.document.activeElement === branchItems()[0], 'opening focuses the current branch first')
    harness.keyDown(branchItems()[0], 'ArrowUp')
    assert.ok(harness.document.activeElement.classList.contains('vcs-worktree-create'), 'ArrowUp from the first branch reaches + New')
    harness.keyDown(ranges()[0], 'ArrowRight')
    harness.keyClick(ranges()[1])
    await harness.settle()
    harness.keyDown(ranges()[1], '+')
    await harness.settle()
    assert.ok(harness.document.activeElement === field('path'), 'keyboard creation focuses the destination')
    change('path', '../topic')
    change('mode', 'existing')
    await harness.settle()
    assert.deepEqual(field('branch')!.children.map(textOf), ['worktree.chooseBranch', 'topic'])
    submit()
    assert.equal(writes.length, 0, 'a branch must be chosen')
    change('branch', 'topic')
    await harness.settle()
    submit()
    await harness.settle()
    assert.deepEqual(writes, [{ scopeId: 'lifecycle-session', repo, action: 'create', path: '../topic', mode: 'existing', name: 'topic' }])
    assert.equal(q('.vcs-dialog'), null)
    assert.ok(harness.document.activeElement === trigger, 'successful creation restores the checkout trigger')
    assert.match(textOf(body), /worktree\.created/u)

    // With two worktrees, both rows appear in the worktree section; row 0 stays session-protected.
    await open()
    assert.deepEqual(rows().map(row => row.attributes.get('aria-checked')), ['true', 'true'])
    assert.equal(ranges()[1].attributes.get('aria-checked'), 'true')
    harness.keyDown(ranges()[1], 'ArrowDown')
    assert.ok(harness.document.activeElement.classList.contains('vcs-worktree-create'))
    harness.keyDown(harness.document.activeElement, 'ArrowDown')
    assert.ok(harness.document.activeElement === rows()[0], 'vertical navigation reaches the worktree checkbox')
    harness.keyDown(rows()[0], 'ArrowRight')
    assert.ok(harness.document.activeElement.classList.contains('vcs-worktree-icon-action'), 'right moves focus to row actions')
    harness.keyClick(harness.document.activeElement)
    await harness.settle()
    const protectedRemove = q('[data-ops-item]')
    assert.equal(protectedRemove!.attributes.get('aria-description'), 'worktree.sessionProtected')
    harness.keyClick(protectedRemove!)
    await harness.settle()
    assert.equal(q('.vcs-dialog'), null)
    assert.equal(writes.length, 1)
    harness.keyDown(protectedRemove!, 'Escape')
    await harness.settle()
    assert.ok(harness.document.activeElement === trigger, 'menu dismissal restores the checkout trigger')

    await open()
    harness.keyClick(rows()[0])
    await harness.settle()
    harness.keyDown(rows()[1], 'F10', { shiftKey: true })
    await harness.settle()
    harness.keyClick(q('[data-ops-item]')!)
    await harness.settle()
    assert.match(textOf(q('.vcs-dialog')), /\/topic/u)
    assert.equal(textOf(harness.document.activeElement), 'branch.cancel')
    submit()
    await harness.settle()
    assert.equal(textOf(q('.vcs-dialog-error')), 'error.worktreeDirty')
    assert.equal(created, true)
    dirty = false
    submit()
    await harness.settle()
    assert.deepEqual(writes.slice(1), Array(2).fill({
      scopeId: 'lifecycle-session', repo, action: 'remove', worktree: sibling, expectedBranch: 'topic',
    }))
    await open()
    assert.equal(rows().length, 0, 'removing the sibling returns the sole protected worktree to compact mode')
    assert.equal(textOf(trigger), 'main')
    assert.equal(ranges()[1].attributes.get('aria-checked'), 'true')
  })
})

test('worktree dialog sends only the chosen backend fields and distinguishes Jujutsu deletion from forget', async () => {
  await withHarness({ width: 1000 }, async harness => {
    const { WorktreeDialog } = await loadClientModule('src/react/WorktreeDialog.tsx', harness)
    const body = harness.document.body
    const q = (selector: any) => body.querySelector(selector)
    const field = (name: any) => q(`[id="vcs-worktree-${name}"]`)
    const change = (name: any, value: any) => field(name)!.props.onChange({ currentTarget: { value } })
    const submit = () => q('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    const writes: any[] = []
    const tree = { path: '/example/linked', name: 'custom-name', head: null, branch: null }
    const mount = async (kind: string, commitBased: boolean, detach?: string) => {
      harness.mount(harness.react.createElement(WorktreeDialog, {
        key: `${kind}-${commitBased}-${detach}`,
        request: { domain: 'worktree', kind, repo: '/example/repo', commitBased, tree, detach },
        busy: false, blocked: false, error: null, branches: [], branchesStatus: 'idle',
        branchesError: null, branchesTruncated: false, loadBranches() {}, onCancel() {},
        onConfirm: (request: any) => { writes.push(JSON.parse(JSON.stringify(request ?? {}))) }, t,
      }))
      await harness.settle()
    }
    await mount('create', false)
    assert.equal(field('revision')!.props.placeholder, 'HEAD')
    submit()
    assert.deepEqual(writes, [], 'empty destination cannot submit')
    change('path', '../new')
    await harness.settle()
    submit()
    change('mode', 'detach')
    await harness.settle()
    assert.equal(field('revision')!.props.placeholder, 'HEAD')
    change('revision', 'main^')
    await harness.settle()
    submit()
    await mount('create', true)
    assert.equal(field('mode'), null)
    assert.equal(field('name')!.props.placeholder, 'worktree.folderNameDefault')
    assert.equal(field('revision')!.props.placeholder, 'worktree.defaultParent')
    change('path', '../linked')
    await harness.settle()
    submit()
    change('name', tree.name)
    change('revision', '@-')
    await harness.settle()
    submit()
    assert.deepEqual(writes, [
      { action: 'create', path: '../new', mode: 'new' },
      { action: 'create', path: '../new', mode: 'detach', revision: 'main^' },
      { action: 'create', path: '../linked' },
      { action: 'create', path: '../linked', name: tree.name, revision: '@-' },
    ])

    // From the commit menu the form opens on that commit with a detached HEAD.
    const sha = 'd'.repeat(40)
    await mount('create', false, sha)
    assert.equal(field('mode')!.props.value, 'detach')
    assert.equal(field('revision')!.props.value, sha)
    change('path', '../at-commit')
    await harness.settle()
    submit()
    assert.deepEqual(writes.at(-1), { action: 'create', path: '../at-commit', mode: 'detach', revision: sha })
    await mount('forget', true)
    assert.match(textOf(q('.vcs-dialog')), /custom-name\/example\/linked.*worktree\.forgetText/u)
    assert.equal(q('.vcs-button-danger'), null)
    await mount('remove', true)
    assert.match(textOf(q('.vcs-dialog')), /custom-name\/example\/linked.*worktree\.removeWorkspaceText/u)
    assert.equal(textOf(q('.vcs-button-danger')), 'worktree.deleteDirectory')
    assert.equal(textOf(harness.document.activeElement), 'branch.cancel')
  })
})

test('RepoAtelier combines Git worktree and range choices and isolates diffs by worktree', async () => {
  await withHarness({ width: 1000, fakeWindow: true }, async harness => {
  const source = '/repo'
  const sibling = '/elsewhere/other tree'
  const base = { sha: 'a'.repeat(40), refs: [], parents: [], author: 'Ada', subject: 'common base' }
  const main = { ...base, sha: 'b'.repeat(40), refs: [{ kind: 'branch', name: 'main', current: true }], parents: [base.sha], subject: 'main-only commit' }
  const topic = { ...base, sha: 'c'.repeat(40), parents: [base.sha], subject: 'topic-only commit' }
  let offered = true
  let mainDirectorySignal
  let releaseMainDirectory: ((value?: any) => void) | undefined
  let requestedDiff = null
  const historyReads: any[] = []
  const writes: any[] = []
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (init!.method !== 'GET') writes.push(url)
    assert.equal(parsed.searchParams.get('scopeId'), 'worktree-session')
    const target = parsed.searchParams.get('worktree')
    if (parsed.pathname === '/api/vcs.repositories') {
      const worktrees = [{ path: source, name: 'repo', branch: 'main', head: main.sha }]
      if (offered) worktrees.push({ path: sibling, name: 'other tree', branch: 'topic/preview', head: topic.sha })
      return json({ cwd: source, repositories: [{ path: source, name: 'repo', vcs: 'git', enclosing: true, worktrees, capabilities: GIT_CAPABILITIES }] })
    }
    assert.equal(parsed.searchParams.get('repo'), source)
    const preview = target === sibling
    if (parsed.pathname === '/api/vcs.status') {
      return json({
        capabilities: preview ? GIT_WORKTREE_CAPABILITIES : GIT_CAPABILITIES,
        defaultNode: 'worktree',
        branch: { name: preview ? 'topic/preview' : 'main', oid: preview ? topic.sha : main.sha, upstream: 'origin/main' },
        total: 1,
        groups: { staged: [], unstaged: [], untracked: [{ path: 'drafts/', directory: true }] },
      })
    }
    if (parsed.pathname === '/api/vcs.log') {
      const paths = parsed.searchParams.getAll('worktree')
      const ref = parsed.searchParams.get('ref')
      historyReads.push({ ref, paths })
      if (ref === 'all') return json({ commits: [topic, main, base] })
      if (paths.length === 0) return json({ commits: [main, base] })
      return json({
        commits: [...(paths.includes(sibling) ? [topic] : []), ...(paths.includes(source) ? [main] : []), base],
        worktreeHeads: paths.map(path => ({ path, head: path === sibling ? topic.sha : main.sha })),
      })
    }
    if (parsed.pathname === '/api/vcs.untracked') {
      assert.equal(parsed.searchParams.get('path'), 'drafts/')
      if (!preview) {
        mainDirectorySignal = init!.signal
        await new Promise(resolve => { releaseMainDirectory = resolve })
      }
      const name = preview ? 'preview.txt' : 'source.txt'
      return json({ entries: [{ name, path: `drafts/${name}`, type: 'file' }] })
    }
    if (parsed.pathname === '/api/vcs.branches') {
      return json({ branches: [{ name: 'main', current: true }, { name: 'topic/preview', current: false }], truncated: false })
    }
    if (parsed.pathname === '/api/vcs.diff') {
      requestedDiff = Object.fromEntries(parsed.searchParams)
      return json({ kind: 'text', before: false, after: true, hunks: [] })
    }
    throw new Error(`unexpected route: ${parsed.pathname}`)
  }) as typeof fetch
  try {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'worktree-session', t }))
    await harness.settle()
    const body = harness.document.body
    const button = () => body.querySelector('.vcs-checkout-button')
    const menu = () => body.querySelector('.vcs-checkout-menu')
    const items = () => menu()!.querySelectorAll('[role="menuitemcheckbox"]')
    const ranges = () => menu()!.querySelectorAll('.vcs-range-option')
    const branchItems = () => menu()!.querySelectorAll('[data-branch-item]')
    const rows = () => body.querySelectorAll('.vcs-worktree-row')
    assert.ok((body.querySelector('[aria-label="history.refLabel"]')) == null, 'the closed menu leaves no range control in the header')
    assert.equal(body.querySelectorAll('.vcs-picker-button').length, 1, 'worktrees and branches share one header trigger')
    assert.equal(textOf(button()), 'main')
    assert.equal(button()!.attributes.get('data-filtered'), undefined)
    assert.ok(button()!.querySelector('.vcs-filter-icon') == null)

    // The unified menu puts commits range at the top, worktrees above, and local branches below.
    button()!.focus()
    harness.keyDown(button()!, 'ArrowDown')
    await harness.settle()
    assert.equal(menu()!.querySelector('.vcs-picker-header') !== null, true, 'range switch sits in the menu header')
    assert.equal(textOf(menu()!.querySelector('.vcs-picker-header-title')), 'history.commitsLabel')
    assert.deepEqual(ranges().map(textOf), ['history.all', 'history.head'])
    assert.deepEqual(ranges().map(item => item.attributes.get('aria-checked')), ['true', 'false'])
    assert.ok(harness.document.activeElement === branchItems()[0], 'opening focuses the checked-out branch first')
    harness.keyDown(branchItems()[0], 'ArrowUp')
    assert.ok(harness.document.activeElement === items()[1], 'ArrowUp from the first branch reaches the worktree section')
    harness.keyDown(ranges()[0], 'ArrowRight')
    assert.ok(harness.document.activeElement === ranges()[1], 'ArrowRight moves across the segmented range toggle')
    harness.keyClick(ranges()[1])
    await harness.settle()
    assert.ok(menu() != null, 'toggling range keeps the menu open')
    assert.deepEqual(ranges().map(item => item.attributes.get('aria-checked')), ['false', 'true'])
    assert.deepEqual(historyReads.at(-1), { ref: 'HEAD', paths: [] })
    assert.equal(button()!.attributes.get('data-filtered'), '', 'narrowing marks the single trigger with a funnel indicator')
    assert.ok(button()!.querySelector('.vcs-filter-icon') != null)

    harness.keyDown(ranges()[1], 'ArrowLeft')
    assert.ok(harness.document.activeElement === ranges()[0], 'ArrowLeft moves across the segmented range toggle')
    harness.keyClick(ranges()[0])
    await harness.settle()
    assert.deepEqual(ranges().map(item => item.attributes.get('aria-checked')), ['true', 'false'])
    assert.equal(button()!.attributes.get('data-filtered'), undefined, 'returning to All clears the filter indicator')
    assert.ok(button()!.querySelector('.vcs-filter-icon') == null)
    assert.deepEqual(historyReads.at(-1), { ref: 'all', paths: [] })

    harness.keyDown(ranges()[0], 'ArrowDown')
    assert.ok(harness.document.activeElement === ranges()[1])
    harness.keyDown(ranges()[1], 'ArrowDown')
    assert.ok(harness.document.activeElement.classList.contains('vcs-worktree-create'))
    harness.keyDown(harness.document.activeElement, 'ArrowDown')
    assert.ok(harness.document.activeElement === items()[0])
    assert.equal(items()[0].attributes.get('aria-checked'), 'true')
    assert.equal(items()[0].attributes.get('aria-disabled'), 'true')
    items()[0].props.onClick()
    await harness.settle()
    assert.equal(rows().length, 1, 'the last checked option stays checked')
    harness.keyDown(items()[0], 'ArrowDown')
    assert.ok(harness.document.activeElement === items()[1])
    items()[1].props.onClick()
    await harness.settle()
    assert.equal(items()[1].attributes.get('aria-checked'), 'true')
    assert.ok(harness.document.activeElement === items()[1], 'checking a box keeps the menu and its keyboard focus')
    assert.ok(menu()!.querySelector('.vcs-branch-section') == null, 'multi-worktree selection hides local branch switching below without shifting worktree rows')
    assert.deepEqual(ranges().map(textOf), ['history.all', 'history.selectedWorktrees'])
    assert.equal(textOf(button()), t('top.worktreeSelection', { count: '2' }))
    harness.keyDown(items()[1], 'Home')
    assert.ok(harness.document.activeElement === ranges()[0])
    harness.keyDown(ranges()[0], 'ArrowRight')
    assert.ok(harness.document.activeElement === ranges()[1])
    harness.keyClick(ranges()[1])
    await harness.settle()
    assert.deepEqual(ranges().map(item => item.attributes.get('aria-checked')), ['false', 'true'])
    assert.equal(button()!.attributes.get('data-filtered'), '', 'multi-worktree Git keeps the funnel indicator on the trigger')
    assert.ok(button()!.querySelector('.vcs-filter-icon') != null)
    assert.deepEqual(historyReads.at(-1), { ref: 'HEAD', paths: [source, sibling] })
    assert.deepEqual(rows().map(row => row.attributes.get('title')), [source, sibling])
    assert.match(textOf(body.querySelector('.vcs-timeline')), /topic-only commit/u)
    assert.ok(body.querySelector('.vcs-sync') == null)
    harness.keyDown(ranges()[1], 'Escape')
    await harness.settle()
    assert.ok(harness.document.activeElement === button())
    assert.ok(menu() == null)

    assert.equal(rows()[0].attributes.get('aria-expanded'), 'true')
    body.querySelector('.vcs-tree-dir-head')!.props.onClick()
    await harness.settle()
    assert.equal(mainDirectorySignal!.aborted, false)
    harness.mouseClick(rows()[1])
    await harness.settle()
    assert.equal(mainDirectorySignal!.aborted, true)
    assert.equal(rows()[1].attributes.get('aria-expanded'), 'true')
    assert.match(textOf(rows()[1]), /other tree/u)
    body.querySelector('.vcs-tree-dir-head')!.props.onClick()
    await harness.settle()
    releaseMainDirectory!()
    await harness.settle()
    assert.match(textOf(body.querySelector('.vcs-tree-file-head')), /preview\.txt/u)
    const previewStage = body.querySelector('.vcs-stage-file')
    assert.equal(previewStage!.attributes.get('aria-disabled'), 'true', 'a sibling preview keeps merged state read-only')
    assert.equal(body.querySelector('.vcs-tree-file-head')!.attributes.get('aria-keyshortcuts'), undefined)
    harness.mouseClick(previewStage!)
    await harness.settle()
    assert.deepEqual(writes, [], 'a sibling preview has no staging action')
    assert.doesNotMatch(textOf(body.querySelector('.vcs-timeline-step')), /source\.txt/u)
    body.querySelector('.vcs-tree-file-head')!.props.onClick()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    assert.deepEqual(requestedDiff, { scopeId: 'worktree-session', repo: source, worktree: sibling, scope: 'untracked', path: 'drafts/preview.txt' })

    harness.mouseClick(button()!)
    await harness.settle()
    harness.keyDown(harness.document.activeElement, 'Home')
    const all = ranges()[0]
    assert.ok(harness.document.activeElement === all)
    harness.keyClick(all)
    await harness.settle()
    assert.deepEqual(historyReads.at(-1), { ref: 'all', paths: [] })
    assert.deepEqual(ranges().map(item => item.attributes.get('aria-checked')), ['true', 'false'])
    assert.equal(button()!.attributes.get('data-filtered'), undefined)
    assert.ok(button()!.querySelector('.vcs-filter-icon') == null)
    assert.ok(harness.document.activeElement === all, 'switching range keeps focus in the menu')
    assert.equal(button()!.attributes.get('title'), 'history.allTitle')
    assert.equal(rows().length, 2)
    const requestCount = historyReads.length
    harness.keyClick(all)
    harness.keyDown(all, 'ArrowDown')
    harness.keyDown(harness.document.activeElement, 'ArrowDown')
    harness.keyDown(harness.document.activeElement, 'ArrowDown')
    assert.ok(harness.document.activeElement === items()[0])
    harness.keyClick(items()[0], ' ')
    await harness.settle()
    assert.equal(historyReads.length, requestCount, 'checking changes only the worktree rows in all-history scope')
    assert.equal(rows().length, 1)
    assert.equal(rows()[0].attributes.get('title'), sibling)
    assert.match(textOf(body.querySelector('.vcs-timeline')), /main-only commit/u)
    assert.equal(textOf(button()), 'other tree · topic/preview', 'a single sibling preview identifies both its worktree and branch')
    assert.ok(menu()!.querySelector('.vcs-branch-section') == null, 'a single sibling stays read-only')
    assert.ok(body.querySelector('.vcs-sync') == null)
    harness.keyDown(items()[0], 'Escape')

    offered = false
    clickHistoryRefresh(harness, body)
    await harness.settle()
    assert.equal(rows().length, 1)
    assert.equal(rows()[0].attributes.get('title'), source, 'a removed selection falls back to the session worktree')
    assert.deepEqual(historyReads.at(-1), { ref: 'all', paths: [] }, 'refresh preserves the chosen history range')
    assert.equal(textOf(button()), 'main')
    assert.ok(body.querySelector('.vcs-sync') != null)
    assert.deepEqual<any>(writes, [])
  } finally {
    releaseMainDirectory?.()
  }
  })
})

test('RepoAtelier reads checked Jujutsu workspaces as commits and follows a rewritten workspace', async () => {
  await withHarness({ width: 1000 }, async harness => {
  const repo = '/jj-repo'
  const sibling = '/another checkout'
  const revision = {
    sha: 'a'.repeat(40), parents: [], refs: [], author: 'Ada',
    authorTime: 1_700_000_000_000, subject: 'Common parent',
  }
  const root = { ...revision, sha: '0'.repeat(40), changeId: 'zzzzzzzz', subject: 'Root', refs: [{ kind: 'tag', name: 'root' }] }
  const base = { ...revision, changeId: 'parent', parents: [root.sha], refs: [
    { kind: 'bookmark', name: 'split', conflict: true },
    { kind: 'remote', name: 'topic@origin' },
    { kind: 'tag', name: 'v1@upstream', remote: 'upstream' },
  ] }
  const primary = { ...revision, sha: 'b'.repeat(40), changeId: 'main', parents: [base.sha], subject: 'Source work', workingCopy: true }
  let preview = { ...revision, sha: 'c'.repeat(40), changeId: 'preview', parents: [base.sha], subject: 'Preview work',
    refs: [{ kind: 'tag', name: 'v2' }] }
  const capabilities = { ...JUJUTSU_CAPABILITIES, newChange: true, changeTargets: true, naming: true, revisionOps: true }
  const historyReads: any[] = []
  const statusReads: any[] = []
  let requestedDiff = null
  let offered = true
  let blockSnapshot = false
  let releaseSnapshot: ((value?: any) => void) | null = null
  const snapshotReads: any[] = []
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const { pathname, searchParams: params } = new URL(url, 'http://127.0.0.1')
    assert.equal(init!.method, 'GET')
    if (pathname === '/api/vcs.repositories') {
      const worktrees = [{ path: repo, name: 'default', head: primary.sha }]
      if (offered) worktrees.push({ path: sibling, name: 'review preview', head: preview.sha })
      return json({ repositories: [{ path: repo, name: 'jj-repo', vcs: 'jujutsu', enclosing: true, capabilities, worktrees }] })
    }
    assert.equal(params.get('repo'), repo)
    if (pathname === '/api/vcs.status') {
      const selected = params.get('worktree')
      statusReads.push(selected)
      if (params.get('readOnly') !== '1') snapshotReads.push(selected)
      if (selected === sibling && !offered) {
        return { ok: false, status: 400, async json() { return { error: { code: 'not-a-repo' } } } }
      }
      if (selected === sibling && blockSnapshot) await new Promise(resolve => { releaseSnapshot = resolve })
      const { sha: commitId, changeId, refs } = selected === sibling ? preview : primary
      return json({
        defaultNode: '@', capabilities: JUJUTSU_CAPABILITIES,
        workingCopy: { node: '@', commitId, changeId, refs, summary: { changed: 1, added: 2, deleted: 1 } },
      })
    }
    if (pathname === '/api/vcs.log') {
      const ref = params.get('ref')
      const paths = params.getAll('worktree')
      historyReads.push({ ref, paths })
      const all = ref === 'all'
      const commits = []
      if (offered && (all || paths.includes(sibling))) commits.push(preview)
      if (all || paths.length === 0 || paths.includes(repo)) commits.push(primary)
      commits.push(base, root)
      return json({
        commits,
        worktreeHeads: paths.length === 0 ? undefined : paths.map(path => ({ path, head: path === sibling ? preview.sha : primary.sha })),
      })
    }
    // A working-copy diff is against exactly the commit whose files are shown,
    // not the base workspace's @ or a directory outside the shared store.
    assert.equal(params.has('worktree'), false)
    if (pathname === '/api/vcs.commit') {
      const copy = [primary, preview, base, root].find(commit => commit.sha === params.get('sha'))
      assert.notEqual(copy, undefined)
      return json({ commit: { ...copy, files: [{ path: 'same.txt', status: 'M', added: 2, deleted: 1 }] } })
    }
    if (pathname === '/api/vcs.diff') {
      requestedDiff = Object.fromEntries(params)
      return json({ kind: 'text', before: true, after: true, hunks: [] })
    }
    throw new Error(`unexpected route: ${pathname}`)
  }) as typeof fetch
  try {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const body = harness.document.body
    const newChange = () => body.querySelector('.vcs-new-change')
    const changeActions = () => body.querySelector('.vcs-change-actions')
    const checkChangeMenu = async (row: any, actions: any) => {
      row.focus()
      assert.equal(harness.keyDown(row, 'F10', { shiftKey: true }).prevented, true)
      await harness.settle()
      const items = body.querySelectorAll('[data-change-action]')
      assert.deepEqual(items.map(item => item.attributes.get('data-change-action')), [...actions, 'locate', 'copy-id', 'copy-change-id'])
      const danger = items.filter(item => item.classList.contains('vcs-ref-ops-danger'))
      assert.deepEqual(danger.map(item => item.attributes.get('data-change-action')), actions.filter((action: any) => action === 'abandon'))
      if (danger.length) {
        assert.equal(body.querySelector('.vcs-ref-ops')!.querySelectorAll('[role="separator"]').length, 5)
        assert.equal(textOf(danger[0]), 'revision.abandon')
      }
      assert.ok(harness.document.activeElement === items[0])
      harness.keyDown(items[0], 'End')
      assert.ok(harness.document.activeElement === items.at(-1))
      harness.keyDown(items.at(-1)!, 'Home')
      assert.ok(harness.document.activeElement === items[0])
      harness.keyDown(items[0], 'Escape')
      await harness.settle()
      assert.ok(harness.document.activeElement === row)
    }
    for (const sessionScope of [undefined, false, true]) {
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'jj-range-menu', t, sessionScope }))
      await harness.settle()
      assert.ok(body.querySelector('.vcs-checkout-button'))
      assert.ok(newChange(), 'the selected workspace and its capabilities determine available commands')
      assert.ok(changeActions())
      assert.ok(body.querySelector('.vcs-open-refs'))
    }
    const trigger = body.querySelector('.vcs-checkout-button')
    const menu = () => body.querySelector('.vcs-checkout-menu')
    const choices = () => menu()!.querySelectorAll('[role="menuitemcheckbox"]')
    const ranges = () => menu()!.querySelectorAll('.vcs-range-option')
    const timeline = () => textOf(body.querySelector('.vcs-timeline'))
    const copies = () => body.querySelectorAll('.vcs-working-copy-row')
    const naming = ['bookmark', 'advance', 'tag']
    const revisions = ['duplicate', 'insertBefore', 'insertAfter', 'rebase', 'squash', 'split', 'revert', 'abandon']
    await checkChangeMenu(copies()[0], ['new', 'describe', ...naming, ...revisions])
    const rowFor = (commit: any) => body.querySelectorAll('.vcs-timeline-row').find(row => textOf(row).includes(commit.subject))
    await checkChangeMenu(rowFor(base), ['new', 'edit', 'describe', ...naming, 'merge', ...revisions])
    await checkChangeMenu(rowFor(root), ['new', 'edit', 'describe', ...naming])
    assert.equal(textOf(trigger), 'default@main', 'single Jujutsu workspace folds @ and change id into the trigger')
    assert.ok(body.querySelector('.vcs-working-copy') == null, 'no extra working-copy span when there are no bookmarks or conflict')
    assert.deepEqual(statusReads, [null])
    assert.deepEqual(historyReads, [{ ref: 'all', paths: [] }])
    const openRefs = body.querySelector('.vcs-open-refs')
    harness.keyClick(openRefs!)
    await harness.settle()
    const names = () => body.querySelectorAll('.vcs-ref-name')
    assert.deepEqual(names().map(item => item.attributes.get('aria-label')), ['split', 'topic@origin', 'root', 'v1@upstream', 'v2'])
    for (const row of names()) {
      row.focus()
      harness.keyDown(row, 'F10', { shiftKey: true })
      await harness.settle()
      const items = body.querySelectorAll('[data-change-action]')
      const label = row.attributes.get('aria-label')
      const writes = label === 'root' ? ['new'] : label === 'v2' ? ['new', 'merge'] : []
      assert.deepEqual(items.map(item => item.attributes.get('data-change-action')), [...writes, 'locate', 'copy-name', 'copy-id'])
      assert.equal(harness.keyDown(items[0], 'Tab').prevented, true)
      await harness.settle()
      assert.ok(harness.document.activeElement === row)
    }
    harness.keyDown(harness.document.activeElement, 'Escape')
    await harness.settle()
    assert.ok(harness.document.activeElement === openRefs)
    assert.ok(body.querySelector('.vcs-worktree-row') == null, 'commits, not synthetic working-tree rows')
    assert.ok((body.querySelector('[aria-label="history.refLabel"]')) == null)

    trigger!.focus()
    harness.keyDown(trigger!, 'ArrowDown')
    await harness.settle()
    const [current, other] = choices()
    assert.match(textOf(current), /default@/u)
    assert.match(textOf(other), /review preview@/u)
    assert.equal(current.attributes.get('aria-disabled'), 'true')
    harness.keyClick(current)
    assert.equal(current.attributes.get('aria-checked'), 'true')
    assert.deepEqual(ranges().map(textOf), ['history.all', 'history.selectedWorktrees'])
    assert.deepEqual(ranges().map(item => item.attributes.get('aria-checked')), ['true', 'false'])
    assert.equal(trigger!.attributes.get('data-filtered'), undefined)
    assert.ok(harness.document.activeElement === ranges()[0])

    harness.keyDown(ranges()[0], 'ArrowRight')
    assert.ok(harness.document.activeElement === ranges()[1])
    harness.keyClick(ranges()[1])
    await harness.settle()
    assert.equal(trigger!.attributes.get('data-filtered'), '')
    assert.ok(trigger!.querySelector('.vcs-filter-icon') != null)
    assert.deepEqual(historyReads.at(-1), { ref: '@', paths: [] })
    const readsBeforeOther = historyReads.length
    blockSnapshot = true
    harness.keyDown(ranges()[1], 'ArrowDown')
    assert.ok(harness.document.activeElement.classList.contains('vcs-worktree-create'))
    harness.keyDown(harness.document.activeElement, 'ArrowDown')
    assert.ok(harness.document.activeElement === current)
    harness.keyDown(current, 'ArrowDown')
    harness.keyClick(other, ' ')
    await harness.settle()
    assert.equal(textOf(trigger), t('worktree.workspaceSelection', { count: '2' }), 'multiple Jujutsu workspaces switch trigger back to count')
    assert.deepEqual(statusReads, [null, null, sibling])
    assert.equal(historyReads.length, readsBeforeOther + 1, 'history can read while sibling status is pending')
    assert.deepEqual(snapshotReads, [], 'mount and selection only read existing snapshots')
    assert.ok(harness.document.activeElement === other)
    blockSnapshot = false
    releaseSnapshot!()
    await harness.settle()
    assert.deepEqual(historyReads.at(-1), { ref: '@', paths: [repo, sibling] })
    assert.equal(copies().length, 2)
    assert.ok(!newChange(), 'a multi-workspace selection has no single editing target')
    assert.match(timeline(), /review preview@/u)
    harness.keyDown(other, 'Escape')
    assert.ok(harness.document.activeElement === trigger)
    await checkChangeMenu(copies().find(row => textOf(row).includes('Preview work')), naming)

    harness.mouseClick(copies().find(row => textOf(row).includes('Preview work'))!)
    await harness.settle()
    assert.equal(textOf(body.querySelector('.vcs-node-title')), 'Preview work')
    body.querySelector('.vcs-tree-file-head')!.props.onClick()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    assert.deepEqual(requestedDiff, {
      scopeId: 'jj-range-menu', repo, scope: 'commit', path: 'same.txt', rev: preview.sha,
    })

    harness.mouseClick(trigger!)
    await harness.settle()
    harness.keyClick(choices()[0])
    await harness.settle()
    assert.deepEqual(historyReads.at(-1), { ref: '@', paths: [sibling] })
    assert.ok(!newChange(), 'the sibling preview cannot create a child change')
    assert.doesNotMatch(timeline(), /Source work/u)
    assert.equal(textOf(body.querySelector('.vcs-node-title')), 'Preview work')
    harness.keyDown(harness.document.activeElement, 'Home')
    harness.keyClick(ranges()[0])
    await harness.settle()
    assert.equal(trigger!.attributes.get('data-filtered'), undefined)
    assert.deepEqual(historyReads.at(-1), { ref: 'all', paths: [sibling] })
    assert.match(timeline(), /Source work/u)
    assert.equal(copies().length, 1, 'unchecked @ is an ordinary commit in all history')
    harness.keyDown(ranges()[0], 'Escape')
    await checkChangeMenu(copies()[0], naming)

    preview = { ...preview, sha: 'd'.repeat(40), subject: 'Preview after snapshot' }
    clickHistoryRefresh(harness, body, 'top.refreshSnapshots')
    await harness.settle()
    assert.equal(textOf(body.querySelector('.vcs-node-title')), preview.subject)
    assert.equal(copies()[0].attributes.get('aria-current'), 'true')
    assert.equal(statusReads.at(-1), sibling)
    assert.deepEqual(snapshotReads, [sibling])
    offered = false
    clickHistoryRefresh(harness, body, 'top.refreshSnapshots')
    await harness.settle()
    assert.deepEqual(snapshotReads, [sibling, null], 'discover removed workspaces before manual snapshotting')
    assert.deepEqual(historyReads.at(-1), { ref: 'all', paths: [] })
    assert.equal(textOf(body.querySelector('.vcs-node-title')), 'Source work')
    assert.ok(body.querySelector('.vcs-worktree-row') == null)
  } finally {
    ;(releaseSnapshot as (() => void) | null)?.()
  }
  })
})

test('Jujutsu duplicate outside the selected history range reveals the copy while @ stays put', async () => {
  await withHarness(async harness => {
    const repo = '/jj-copy'
    const capabilities = { ...JUJUTSU_CAPABILITIES, revisionOps: true }
    const original = { sha: 'a'.repeat(40), changeId: 'k'.repeat(32), subject: 'Original', parents: ['0'.repeat(40)],
      refs: [], author: 'Ada', authorTime: 1_700_000_000_000 }
    const copy = { ...original, sha: 'b'.repeat(40), changeId: 'm'.repeat(32), subject: 'Duplicate' }
    const ranges: any[] = []
    let copied = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const { pathname, searchParams } = new URL(url, 'http://127.0.0.1')
      if (pathname === '/api/vcs.repositories') return Response.json({ repositories: [{
        path: repo, name: 'jj-copy', vcs: 'jujutsu', enclosing: true, capabilities, worktrees: [{ path: repo, name: 'default', head: original.sha }],
      }] })
      if (pathname === '/api/vcs.status') return Response.json({ defaultNode: '@', capabilities, workingCopy: {
        node: '@', commitId: original.sha, changeId: original.changeId, conflict: false, refs: [], summary: { changed: 1, added: 1, deleted: 0 },
      } })
      if (pathname === '/api/vcs.log') {
        const range = searchParams.get('ref')
        ranges.push(range)
        return Response.json({ commits: copied && range === 'all' ? [copy, original] : [original] })
      }
      if (pathname === '/api/vcs.commit') return Response.json({ commit: {
        ...(searchParams.get('sha') === copy.sha ? copy : original), files: [],
      } })
      if (pathname === '/api/vcs.revision') {
        if (init!.method === 'GET') return Response.json({ workspace: 'default', head: original.sha, affected: 0,
          source: { ...original, description: original.subject, conflict: false, immutable: false, empty: false, bookmarks: [] },
          affectedWorkspaces: [], bookmarks: [], mayAbandon: false, files: [], blocked: null, fingerprint: 'f'.repeat(64) })
        copied = true
        return Response.json({ action: 'duplicate', target: original.sha, head: original.sha, changeId: original.changeId,
          focus: copy.sha, focusChangeId: copy.changeId, conflicts: [] })
      }
      throw new Error(`Unexpected read ${pathname}`)
    }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'jj-copy', sessionScope: true, t }))
    await harness.settle()
    const q = (selector: any) => harness.document.body.querySelector(selector)
    harness.keyDown(q('.vcs-checkout-button')!, 'ArrowDown')
    await harness.settle()
    const selected = harness.document.body.querySelectorAll('.vcs-range-option')[1]
    harness.keyClick(selected)
    await harness.settle()
    harness.keyDown(selected, 'Escape')
    const row = q('.vcs-working-copy-row')
    row!.focus()
    harness.keyDown(row!, 'F10', { shiftKey: true })
    await harness.settle()
    harness.keyClick(q('[data-change-action="duplicate"]')!)
    await harness.settle()
    q('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    await harness.settle()
    assert.deepEqual(ranges, ['all', '@', 'all'])
    assert.match(textOf(q('.vcs-working-copy-row')), /Original/u)
    const active = q('.vcs-timeline-row[aria-current="true"]')
    assert.match(textOf(active), /Duplicate/u)
    assert.ok(harness.document.activeElement === active)
    assert.equal(textOf(q('.vcs-node-title')), copy.subject)
  })
})

test('Jujutsu edit closes the finder and follows @ beyond the first page even when history arrives before status', async () => {
  await withHarness({ width: 1000 }, async harness => {
    const repo = '/jj-paged'
    const capabilities = { ...JUJUTSU_CAPABILITIES, newChange: true, changeTargets: true }
    const sha = (index: any) => (index + 1).toString(16).padStart(40, '0')
    const commits = Array.from({ length: 301 }, (_, index) => ({
      sha: sha(index), parents: [sha(index + 1)], changeId: index === 300 ? 'original' : `change-${index}`,
      refs: [], subject: `Revision ${index}`, author: 'Ada', authorTime: 1_700_000_000_000,
    }))
    const [start] = commits
    const target = commits.at(-1)!
    let current = start
    const status = Promise.withResolvers<void>()
    const pages: any[] = []
    const writes: any[] = []
    const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const { pathname, searchParams } = new URL(url, 'http://127.0.0.1')
      if (pathname === '/api/vcs.repositories') return json({ repositories: [{
        path: repo, name: 'jj-paged', vcs: 'jujutsu', enclosing: true, capabilities, worktrees: [{ path: repo, name: 'default', head: current.sha }],
      }] })
      if (pathname === '/api/vcs.log') {
        const skip = Number(searchParams.get('skip'))
        pages.push(skip)
        return json({ commits: commits.slice(skip, skip + Number(searchParams.get('limit')))
          .map(commit => ({ ...commit, workingCopy: commit === current })) })
      }
      if (pathname === '/api/vcs.status') {
        if (current === target) await status.promise
        return json({ defaultNode: '@', capabilities, workingCopy: { node: '@', commitId: current.sha,
          changeId: current.changeId, refs: [], conflict: false, summary: { changed: 0, added: 0, deleted: 0 } } })
      }
      if (pathname === '/api/vcs.commit') {
        return json({ commit: { ...commits.find(commit => commit.sha === searchParams.get('sha')), files: [] } })
      }
      if (pathname === '/api/vcs.tree') return json({ entries: [], truncated: false })
      if (pathname === '/api/vcs.change') {
        const result = { target: target.sha, targetChangeId: target.changeId, conflict: false, descendants: 300 }
        if (init!.method === 'GET') return json({ ...result, head: start.sha, changeId: start.changeId, workspace: 'default',
          immutable: false, affectedWorkspaces: [], headEmpty: false, headMerge: false, headSubject: start.subject, relation: 'ancestor',
          description: target.subject, targetConflict: false, targetImmutable: false, rewriteWorkspaces: [], mayAbandon: false,
          fingerprint: 'f'.repeat(64) })
        writes.push(JSON.parse(init!.body as string).action)
        current = target
        return json({ ...result, head: target.sha, changeId: target.changeId, parents: target.parents })
      }
      throw new Error(`Unexpected read ${pathname}`)
    }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'jj-paged', sessionScope: true, t }))
    await harness.settle()
    const q = (selector: any) => harness.document.body.querySelector(selector)
    harness.keyClick(q('.vcs-load-more')!)
    await harness.settle()
    harness.keyDown(q('.vcs-working-copy-row')!, 'End')
    await harness.settle()
    const active = () => q('.vcs-timeline-row[aria-current="true"]')
    assert.match(textOf(active()), /Revision 300/u)
    harness.keyClick(q('.vcs-files-button')!)
    await harness.settle()
    assert.ok(q('.vcs-file-pane'))
    active()!.focus()
    harness.keyDown(active()!, 'F10', { shiftKey: true })
    await harness.settle()
    harness.keyClick(q('[data-change-action="edit"]')!)
    await harness.settle()
    q('.vcs-change-dialog')!.props.onSubmit({ preventDefault() {} })
    await harness.settle()
    status.resolve()
    await harness.settle()
    assert.deepEqual(writes, ['edit'])
    assert.deepEqual(pages, [0, 300, 0, 300])
    assert.ok(!q('.vcs-file-pane'))
    assert.ok(active() === q('.vcs-working-copy-row'))
    assert.ok(harness.document.activeElement === active())
    assert.match(textOf(active()), /Revision 300/u)
    assert.equal(textOf(q('.vcs-node-title')), target.subject)
  })
})

test('branch, tag and commit dialogs cover blocked state, delete-remote danger, and branch checkout UX', async () => {
  await withHarness({ width: 1000 }, async harness => {
    const { BranchDialog } = await loadClientModule('src/react/BranchDialogs.tsx', harness)
    const { RefOperationDialog } = await loadClientModule('src/react/RefOperationDialog.tsx', harness)
    const { CommitDialog } = await loadClientModule('src/react/CommitDialog.tsx', harness)
    const body = harness.document.body

    // BranchDialog delete-remote uses danger styling; blocked leaves Cancel active and closes on Escape.
    let cancelled = 0
    harness.mount(harness.react.createElement(BranchDialog, {
      request: { kind: 'delete-remote', branch: 'origin/old', remote: 'origin', expectedTip: tileTopic },
      error: null,
      busy: false,
      blocked: true,
      onCancel: () => { cancelled += 1 },
      onConfirm: () => {},
      t,
    }))
    await harness.settle()
    const [cancelBtn, submitBtn] = body.querySelectorAll('.vcs-button')
    assert.equal(textOf(body.querySelector('.vcs-dialog-busy')), 'error.busy')
    assert.equal(cancelBtn.props.disabled, false, 'blocked keeps Cancel enabled')
    assert.equal(submitBtn.attributes.get('aria-disabled'), 'true')
    assert.equal(submitBtn.classList.contains('vcs-button-danger'), true, 'delete-remote has danger styling')
    harness.keyDown(body.querySelector('.vcs-dialog')!, 'Escape')
    await harness.settle()
    assert.equal(cancelled, 1, 'Escape closes a blocked dialog')

    // BranchDialog checkout-remote handles existing, current, occupied, and reactive branch-exists states.
    const existingBranches = [
      { name: 'main', current: true, occupied: true, sha: tileMain },
      { name: 'topic', current: false, occupied: false, sha: tileTopic },
      { name: 'busy-branch', current: false, occupied: true, sha: tileLoose, checkout: '/other' },
    ]
    let remoteSubmitted = null
    let clearedErrors = 0
    let loadCalls = 0
    harness.mount(harness.react.createElement(BranchDialog, {
      key: 'remote-existing-test',
      request: { kind: 'checkout-remote', branch: 'origin/topic', remote: 'origin', local: 'topic' },
      error: null,
      busy: false,
      branches: existingBranches,
      loadBranches: () => { loadCalls += 1 },
      onClearError: () => { clearedErrors += 1 },
      onCancel: () => {},
      onConfirm: (values: any) => { remoteSubmitted = values },
      t,
    }))
    await harness.settle()
    assert.equal(loadCalls, 1)
    assert.match(textOf(body.querySelector('.vcs-dialog-text')), /branch\.checkoutRemoteExistsHint:\{"branch":"origin\/topic","local":"topic"\}/u)
    assert.equal(body.querySelector('[id="vcs-branch-fast-forward"]')!.props.checked, false)
    assert.equal(body.querySelectorAll('.vcs-button')[1].attributes.get('aria-disabled'), 'true')

    body.querySelector('[id="vcs-branch-fast-forward"]')!.props.onChange({ currentTarget: { checked: true } })
    await harness.settle()
    assert.equal(textOf(body.querySelectorAll('.vcs-button')[1]), 'branch.fastForwardCheckoutAction')
    assert.equal(body.querySelectorAll('.vcs-button')[1].attributes.get('aria-disabled'), undefined)
    body.querySelector('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(remoteSubmitted, { domain: 'branch', kind: 'checkout-remote', local: 'topic', fastForward: true, localTip: tileTopic, localCurrent: false })

    // Editing to a non-existent name hides fast-forward and resets checkbox state.
    body.querySelector('[id="vcs-branch-name"]')!.props.onChange({ currentTarget: { value: 'topic-new' } })
    await harness.settle()
    assert.ok((body.querySelector('[id="vcs-branch-fast-forward"]')) == null)
    assert.equal(textOf(body.querySelectorAll('.vcs-button')[1]), 'branch.checkoutRemoteAction')
    body.querySelector('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(remoteSubmitted, { domain: 'branch', kind: 'checkout-remote', local: 'topic-new' })

    // Typing the current branch shows current-branch fast-forward copy and action label.
    body.querySelector('[id="vcs-branch-name"]')!.props.onChange({ currentTarget: { value: 'main' } })
    await harness.settle()
    assert.equal(body.querySelector('[id="vcs-branch-fast-forward"]')!.props.checked, false)
    assert.match(textOf(body.querySelector('.vcs-dialog-check')), /branch\.checkoutRemoteFastForwardCurrent/u)
    body.querySelector('[id="vcs-branch-fast-forward"]')!.props.onChange({ currentTarget: { checked: true } })
    await harness.settle()
    assert.equal(textOf(body.querySelectorAll('.vcs-button')[1]), 'branch.fastForwardAction')
    body.querySelector('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(remoteSubmitted, { domain: 'branch', kind: 'checkout-remote', local: 'main', fastForward: true, localTip: tileMain, localCurrent: true })

    // Typing a branch occupied in another worktree omits the fast-forward checkbox and disables submit.
    body.querySelector('[id="vcs-branch-name"]')!.props.onChange({ currentTarget: { value: 'busy-branch' } })
    await harness.settle()
    assert.match(textOf(body.querySelector('.vcs-dialog-text')), /branch\.checkoutRemoteOccupiedHint:\{"local":"busy-branch"\}/u)
    assert.ok((body.querySelector('[id="vcs-branch-fast-forward"]')) == null)
    assert.equal(body.querySelectorAll('.vcs-button')[1].attributes.get('aria-disabled'), 'true')

    // Reactive fallback: when branches list missed an existing branch, branch-exists reveals the option and retains it after clearing error.
    let reactiveSubmitted = null
    const renderCheckout = (error: any) => harness.mount(harness.react.createElement(BranchDialog, {
      key: 'remote-reactive-test',
      request: { kind: 'checkout-remote', branch: 'origin/extra', remote: 'origin', local: 'extra', repo: tileAlpha },
      api: { refs: async () => ({ entries: [{ kind: 'branch', name: 'extra', sha: tileLoose, current: false, checkout: null }] }) },
      error,
      busy: false,
      branches: existingBranches,
      onClearError: () => { clearedErrors += 1 },
      onCancel: () => {},
      onConfirm: (values: any) => { reactiveSubmitted = values },
      t,
    }))
    renderCheckout(null)
    await harness.settle()
    assert.ok(body.querySelector('[id="vcs-branch-fast-forward"]') == null)
    renderCheckout({ code: 'branch-exists', message: 'exists' })
    await harness.settle()
    assert.ok((body.querySelector('[id="vcs-branch-fast-forward"]')) != null)
    body.querySelector('[id="vcs-branch-fast-forward"]')!.props.onChange({ currentTarget: { checked: true } })
    assert.ok(clearedErrors >= 1)
    renderCheckout(null)
    await harness.settle()
    assert.equal(body.querySelector('[id="vcs-branch-fast-forward"]')?.props.checked, true)
    body.querySelector('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(reactiveSubmitted, { domain: 'branch', kind: 'checkout-remote', local: 'extra', fastForward: true, localTip: tileLoose, localCurrent: false })

    // A local tag deletion also respects blocked while keeping Cancel clickable.
    let tagCancelled = 0
    harness.mount(harness.react.createElement(RefOperationDialog, {
      action: 'delete-tag', repo: tileAlpha, api: {},
      target: { kind: 'tag', name: 'v1.0', ref: 'refs/tags/v1.0', sha: tileTopic, oid: tileTopic },
      error: null,
      busy: false,
      blocked: true,
      onClearError: () => {},
      onCancel: () => { tagCancelled += 1 },
      onConfirm: () => {},
      t,
    }))
    await harness.settle()
    assert.equal(textOf(body.querySelector('.vcs-dialog-busy')), 'error.busy')
    assert.equal(body.querySelectorAll('.vcs-button')[1].attributes.get('aria-disabled'), 'true')
    body.querySelectorAll('.vcs-button')[0].props.onClick()
    assert.equal(tagCancelled, 1)

    // CommitDialog reset only marks Hard as danger and shows commit preview.
    const sha = 'f'.repeat(40)
    harness.mount(harness.react.createElement(CommitDialog, {
      key: 'reset-test',
      request: { kind: 'reset', sha, shortSha: sha.slice(0, 7), current: 'main', subject: 'fix edge case' },
      error: null,
      busy: false,
      onCancel: () => {},
      onConfirm: () => {},
      t,
    }))
    await harness.settle()
    assert.equal(textOf(body.querySelector('.vcs-dialog-commit')), `${sha.slice(0, 7)}fix edge case`)
    assert.equal(body.querySelectorAll('.vcs-button')[1].classList.contains('vcs-button-danger'), false, 'soft reset is not styled as danger')
    body.querySelector('[id="vcs-reset-mode"]')!.props.onChange({ currentTarget: { value: 'hard' } })
    await harness.settle()
    assert.equal(body.querySelectorAll('.vcs-button')[1].classList.contains('vcs-button-danger'), true, 'hard reset uses danger styling')

    // CommitDialog Create Branch submits { name, checkout: true } when checked.
    let submitted = null
    harness.mount(harness.react.createElement(CommitDialog, {
      key: 'branch-test',
      request: { kind: 'branch', sha, shortSha: sha.slice(0, 7), current: 'main', subject: 'fix edge case' },
      error: null,
      busy: false,
      onCancel: () => {},
      onConfirm: (values: any) => { submitted = values },
      t,
    }))
    await harness.settle()
    body.querySelector('[id="vcs-new-branch-name"]')!.props.onChange({ currentTarget: { value: 'topic' } })
    body.querySelector('[id="vcs-new-branch-checkout"]')!.props.onChange({ currentTarget: { checked: true } })
    await harness.settle()
    body.querySelector('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    assert.deepEqual(submitted, { domain: 'commit', kind: 'branch', name: 'topic', checkout: true })
  })
})


test('RepoAtelier resets reads when a repository switches to another backend', async () => {
  const sha = 'd'.repeat(40)
  const repo = '/repo'
  let backend = 'jujutsu'
  const reads: any[] = []
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  await withHarness({ width: 1000 }, async harness => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const { pathname } = new URL(url, 'http://127.0.0.1')
    if (pathname === '/api/vcs.repositories') {
      return json({
        cwd: '/',
        truncated: false,
        repositories: [{
          path: repo,
          name: 'repo',
          enclosing: true,
          vcs: backend,
          availableVcs: ['jujutsu', 'git'],
          capabilities: backend === 'jujutsu' ? JUJUTSU_CAPABILITIES : GIT_CAPABILITIES,
          ...(backend === 'jujutsu' ? { worktrees: [{ path: repo, name: 'default', head: sha }] } : {}),
        }],
      })
    }
    if (pathname === '/api/vcs.status') {
      reads.push(`status:${backend}`)
      if (backend === 'jujutsu') {
        return json({
          vcs: 'jujutsu',
          capabilities: JUJUTSU_CAPABILITIES,
          defaultNode: '@',
          workingCopy: { node: '@', commitId: sha, changeId: 'vvvvvvvv', refs: [], summary: { changed: 0, added: 0, deleted: 0 } },
        })
      }
      return json({
        repo: { path: repo, name: 'repo' },
        vcs: 'git',
        capabilities: GIT_CAPABILITIES,
        defaultNode: null,
        branch: { name: 'main', oid: sha, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
        groups: { staged: [], unstaged: [], untracked: [] },
        total: 0,
        truncated: false,
      })
    }
    if (pathname === '/api/vcs.log') {
      reads.push(`log:${backend}`)
      return json({
        truncated: false,
        nextSkip: null,
        commits: backend === 'git'
          ? [{ sha, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'git history' }]
          : [{
            sha, parents: [], refs: [], author: 'Ada', authorTime: 1_700_000_000_000,
            subject: 'working copy', changeId: 'vvvvvvvv', workingCopy: true,
          }],
      })
    }
    throw new Error(`unexpected route: ${pathname}`)
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'backend-switch', t, locale: 'en-US' }))
    await harness.settle()
    const body = harness.document.body
    assert.ok(reads.includes('status:jujutsu'))
    assert.ok(body.querySelector('.vcs-working-copy-row') != null)
    assert.ok(body.querySelector('.vcs-branch-name') == null, 'Jujutsu offers no branch switch')
    assert.equal(textOf(body.querySelector('.vcs-checkout-button')), '@vvvvvvvv')

    // Read the working copy's step, as a reader would.
    harness.keyClick(body.querySelector('.vcs-working-copy-row')!)
    await harness.settle()
    assert.match(textOf(body.querySelector('.vcs-timeline-step')), /working copy/u)

    backend = 'git'
    clickHistoryRefresh(harness, body, 'top.refreshSnapshots')
    await harness.settle()
    assert.ok(reads.filter(read => read === 'status:git').length > 0, 'status is reread through Git')
    assert.ok(reads.filter(read => read === 'log:git').length > 0, 'history is reread through Git')
    assert.ok(body.querySelector('.vcs-working-copy-row') == null, 'the old working-copy commit leaves the view')
    assert.equal(textOf(body.querySelector('.vcs-branch-name')), 'main')
    assert.doesNotMatch(textOf(body.querySelector('.vcs-timeline-step')), /working copy/u, 'the step leaves the vanished working copy')
    assert.match(textOf(body.querySelector('.vcs-timeline-step')), /git history/u)
    assert.match(textOf(body.querySelector('.vcs-timeline')), /git history/u)
  })
})

test('RepoAtelier keeps keyboard navigation flowing across button clicks and Tab activation', async () => {
  const commits = Array.from({ length: 300 }, (_, i) => {
    const sha = i.toString(16).padStart(40, '0')
    const parent = i + 1 < 300 ? [(i + 1).toString(16).padStart(40, '0')] : []
    return {
      sha,
      parents: parent,
      refs: i === 0 ? [{ name: 'main', kind: 'branch', current: true }] : [],
      author: 'Ada',
      authorTime: 1_700_000_000_000 - i * 1000,
      subject: `commit-${i}`,
    }
  })
  const extraSha = (300).toString(16).padStart(40, '0')
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/api/vcs.repositories') {
      return json({
        cwd: '/repo',
        truncated: false,
        repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
      })
    }
    if (parsed.pathname === '/api/vcs.status') {
      return json({
        repo: { path: '/repo', name: 'repo' },
        vcs: 'git',
        capabilities: GIT_CAPABILITIES,
        defaultNode: 'worktree',
        branch: { name: 'main', oid: commits[0].sha, detached: false, unborn: false, upstream: 'origin/main', ahead: 1, behind: 0 },
        groups: { staged: [], unstaged: [{ path: 'src/a.js', status: 'M', added: 2, deleted: 1 }], untracked: [] },
        total: 1,
        truncated: false,
      })
    }
    if (parsed.pathname === '/api/vcs.log') {
      const skip = Number(parsed.searchParams.get('skip') ?? '0')
      if (skip === 0) return json({ truncated: false, nextSkip: 300, commits })
      return json({
        truncated: false,
        nextSkip: null,
        commits: [{ sha: extraSha, parents: [], refs: [], author: 'Ada', authorTime: 1_699_000_000_000, subject: 'extra' }],
      })
    }
    if (parsed.pathname === '/api/vcs.sync') {
      return json({ upstream: 'origin/main', pulled: 0, pushed: 1 })
    }
    if (parsed.pathname === '/api/vcs.commit') {
      const sha = parsed.searchParams.get('sha')
      const entry = commits.find(c => c.sha === sha) ?? commits[0]
      return json({
        truncated: false,
        commit: {
          sha: entry.sha,
          parents: entry.parents,
          refs: [],
          author: 'Ada',
          authorTime: entry.authorTime,
          committer: 'Ada',
          committerTime: entry.authorTime,
          subject: entry.subject,
          message: '',
          files: [{ path: 'a.js', status: 'M', added: 2, deleted: 1 }],
        },
      })
    }
    return json({
      kind: 'text',
      path: parsed.searchParams.get('path') ?? 'a.js',
      before: true,
      after: true,
      hunks: [
        { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ['-old1', '+new1'] },
        { oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, lines: ['-old2', '+new2'] },
      ],
    })
  }) as typeof fetch

  await withHarness({ width: 1000 }, async harness => {
  const savedClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  globalThis.fetch = fetchImpl
  let copiedText = null
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    value: { async writeText(text: any) { copiedText = text } },
    configurable: true,
  })
  try {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-buttons', t, locale: 'en-US', focusRequest: 1 }))
    await harness.settle()
    const body = harness.document.body
    const triggerAllDiffs = () => {
      for (const observer of harness.intersections) observer.trigger(() => true)
    }
    triggerAllDiffs()
    await harness.settle()

    // Start in timeline and step down to commit-0 (row 1).
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '0')
    harness.keyDown(harness.document.activeElement, 'j')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

    // Clicking Sync, Refresh, and Load More keeps focus on the timeline stop.
    harness.mouseClick(body.querySelector('.vcs-sync')!)
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

    clickHistoryRefresh(harness, body)
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

    // Range changes keep the menu focused without changing the selected commit.
    const checkoutButton = body.querySelector('.vcs-checkout-button')
    harness.mouseClick(checkoutButton!)
    await harness.settle()
    const [selectedWorktrees, allCommits] = body.querySelector('.vcs-checkout-menu')!.querySelectorAll('.vcs-range-option')
    harness.mouseClick(allCommits)
    await harness.settle()
    assert.ok(harness.document.activeElement === allCommits)
    assert.equal(body.querySelector('[data-timeline-index="1"]')!.attributes.get('aria-current'), 'true')
    harness.mouseClick(selectedWorktrees)
    await harness.settle()
    harness.keyDown(selectedWorktrees, 'Escape')
    assert.ok(harness.document.activeElement === checkoutButton)
    harness.keyDown(checkoutButton!, 'Escape')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

    const loadMore = body.querySelector('.vcs-load-more')
    assert.ok(loadMore != null)
    harness.mouseClick(loadMore!)
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

    // Keyboard flow in timeline still steps smoothly after button clicks.
    harness.keyDown(harness.document.activeElement, 'j')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '2')
    harness.keyDown(harness.document.activeElement, 'k')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

    // Enter ChangeTree, unfold a.js, and step onto its hunk header.
    const assignHunkGeometry = () => {
      const tree = body.querySelector('.vcs-tree')
      const headers = tree!.querySelectorAll('[data-diff-hunk-header]')
      headers.forEach((header, index) => {
        header.offsetTop = (index % 2) * 200 + 40
      })
      return { tree, headers }
    }

    harness.keyDown(harness.document.activeElement, 'ArrowRight')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'commit|a.js')
    harness.keyDown(harness.document.activeElement, 'ArrowRight')
    triggerAllDiffs()
    await harness.settle()
    assignHunkGeometry()
    harness.keyDown(harness.document.activeElement, 'ArrowDown')
    assert.notEqual(harness.document.activeElement?.attributes?.get('data-diff-hunk-header'), undefined)

    // Copy SHA keeps tree hunk focus.
    harness.mouseClick(body.querySelector('.vcs-copy-id')!)
    await harness.settle()
    assert.equal(copiedText, commits[0].sha)
    assert.equal(body.querySelector('.vcs-copy-id')!.attributes.get('title'), 'status.copied')
    assert.notEqual(harness.document.activeElement?.attributes?.get('data-diff-hunk-header'), undefined)

    // Every rendering preference is in the one Render menu, at every width, above all the steps it holds for.
    const display = () => body.querySelector('[aria-label="detail.render"]')
    const option = (id: any) => body.querySelector(`[data-render-option="${id}"]`)
    assert.ok(body.querySelector('.vcs-diff-split') == null)
    assert.ok(body.querySelector('.vcs-diff-whole') == null)
    assert.ok((body.querySelector('[aria-label="diff.wrapAria"]')) == null, 'no display toggle stands in the header')
    assert.ok((body.querySelector('[aria-label="tree.collapseAll"]')) != null)
    // The row ends with collapse-all and the way into the files; the Render menu ends the header.
    const tools = body.querySelector('.vcs-step-tools')!.children
    assert.deepEqual([body.querySelector('[aria-label="tree.collapseAll"]'), body.querySelector('.vcs-files-button')]
      .map(tool => tools.findIndex(item => (item as FakeElement)!.contains(tool))), [0, 1])
    assert.equal(tools.length, 2)
    assert.ok((body.querySelector('.vcs-column-tools-end')!.children.at(-1) as FakeElement)!.contains(display()))
    assert.equal(display()!.attributes.get('aria-haspopup'), 'menu')
    harness.mouseClick(display()!)
    await harness.settle()
    assert.deepEqual(body.querySelectorAll('[role="menuitemcheckbox"]').map(item => item.attributes.get('data-render-option')),
      ['staging', 'whole', 'split', 'wrap', 'cursor'], 'the menu offers the same whichever step is open')
    assert.ok(harness.document.activeElement === option('staging'), 'the menu opens on its first option')
    assert.equal(option('wrap')!.attributes.get('aria-checked'), 'true')
    assert.equal(option('split')!.attributes.get('aria-description'), undefined, 'a wide tree holds nothing back')
    harness.mouseClick(option('wrap')!)
    await harness.settle()
    assert.equal(option('wrap')!.attributes.get('aria-checked'), 'false', 'the menu stays open after a toggle')
    harness.mouseClick(option('whole')!)
    await harness.settle()
    assert.equal(option('whole')!.attributes.get('aria-checked'), 'true')
    harness.mouseClick(option('whole')!)
    await harness.settle()
    harness.mouseClick(option('split')!)
    await harness.settle()
    assert.equal(option('split')!.attributes.get('aria-checked'), 'true')
    harness.keyDown(harness.document.activeElement, 'Escape')
    await harness.settle()
    assert.ok((body.querySelector('[role="menu"]')) == null)
    assert.ok(harness.document.activeElement === display(), 'Escape returns focus to the menu button')

    // Too narrow for side-by-side diffs, the same menu stays put; the split
    // option keeps its preference and says what holds it back.
    const details = body.querySelector('.vcs-detail')
    details!.clientWidth = 500
    for (const observer of harness.resizes) (observer.callback as any)()
    await harness.settle()
    harness.mouseClick(display()!)
    await harness.settle()
    assert.equal(option('split')!.attributes.get('aria-checked'), 'true')
    assert.equal(option('split')!.attributes.get('aria-description'), 'diff.splitNarrowOff diff.splitNarrow')
    harness.mouseClick(option('split')!)
    await harness.settle()
    assert.equal(option('split')!.attributes.get('aria-checked'), 'false')
    assert.equal(option('split')!.attributes.get('aria-description'), 'diff.splitNarrowOn diff.splitNarrow')
    assert.equal(option('cursor')!.attributes.get('aria-checked'), 'true')
    harness.mouseClick(option('cursor')!)
    await harness.settle()
    assert.equal(option('cursor')!.attributes.get('aria-checked'), 'false')
    harness.mouseClick(option('cursor')!)
    await harness.settle()
    harness.mouseClick(option('wrap')!)
    await harness.settle()
    harness.keyDown(harness.document.activeElement, 'Escape')
    await harness.settle()
    details!.clientWidth = 1000
    for (const observer of harness.resizes) (observer.callback as any)()
    await harness.settle()
    assert.ok(display() != null, 'widening keeps the same menu')
    assert.ok(body.querySelector('.vcs-diff-split') == null)
    body.querySelector('[data-diff-hunk-header]')!.focus()

    // Collapse All while on a hunk falls back synchronously to the owning file row.
    const collapseAll = body.querySelector('[aria-label="tree.collapseAll"]')
    assert.equal(collapseAll!.attributes.get('title'), 'tree.collapseAllHint')
    assert.match((collapseAll!.querySelector('.vcs-icon')!.children[0] as FakeElement)!.props.d, /M4\.5 6 8 2\.5/u)
    harness.mouseClick(collapseAll!)
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'commit|a.js')

    // Expand All restores expansion without stealing focus to the button.
    const expandAll = body.querySelector('[aria-label="tree.expandAll"]')
    assert.equal(expandAll!.attributes.get('title'), 'tree.expandAllHint')
    assert.match((expandAll!.querySelector('.vcs-icon')!.children[0] as FakeElement)!.props.d, /M4\.5 2\.5 8 6/u)
    harness.mouseClick(expandAll!)
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'commit|a.js')

    // Tab focus + Enter opens the history menu, triggers Refresh via Enter, returns focus to the button,
    // and subsequent movement keys route back to navigation.
    const moreBtn = body.querySelector('.vcs-history-more')
    moreBtn!.focus()
    harness.keyClick(moreBtn!, 'Enter')
    await harness.settle()
    const refreshItem = body.querySelector('[aria-label="top.refresh"]')
    assert.ok(harness.document.activeElement === refreshItem)
    harness.keyClick(refreshItem!, 'Enter')
    await harness.settle()
    assert.ok(harness.document.activeElement === moreBtn, 'keyboard Enter returns focus to the Tab-focused trigger')
    harness.keyDown(moreBtn!, 'j')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '2', 'movement key routes back to navigation stop')

    // Host tab refresh command refreshes the mounted panel without opening the menu.
    const { sendPanelCommand } = await loadClientModule('src/react/commands.ts', harness)
    sendPanelCommand('session-nav', 'refresh')
    await harness.settle()
    assert.ok(body.querySelector('.vcs-history-more-menu') == null)
  } finally {
    if (savedClipboard === undefined) delete (globalThis.navigator as any).clipboard
    else Object.defineProperty(globalThis.navigator, 'clipboard', savedClipboard)
  }
  })
})

test('RepoAtelier returns focus cleanly after branch switch, push, and Escape on branch menu', async () => {
  const sha1 = 'e'.repeat(40)
  const sha2 = 'f'.repeat(40)
  let currentBranch = 'main'
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/api/vcs.repositories') {
      return json({
        cwd: '/repo',
        truncated: false,
        repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
      })
    }
    if (parsed.pathname === '/api/vcs.status') {
      return json({
        repo: { path: '/repo', name: 'repo' },
        vcs: 'git',
        capabilities: GIT_CAPABILITIES,
        defaultNode: sha1,
        branch: { name: currentBranch, oid: sha1, detached: false, unborn: false, upstream: `origin/${currentBranch}`, ahead: 0, behind: 0 },
        groups: { staged: [], unstaged: [], untracked: [] },
        total: 0,
        truncated: false,
      })
    }
    if (parsed.pathname === '/api/vcs.log') {
      return json({
        truncated: false,
        nextSkip: null,
        commits: [
          { sha: sha1, parents: [sha2], refs: [{ name: currentBranch, kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'head' },
          { sha: sha2, parents: [], refs: [], author: 'Ada', authorTime: 1_699_000_000_000, subject: 'base' },
        ],
      })
    }
    if (parsed.pathname === '/api/vcs.branches') {
      return json({
        truncated: false,
        branches: [
          { name: 'main', current: currentBranch === 'main' },
          { name: 'feature', current: currentBranch === 'feature' },
        ],
      })
    }
    if (parsed.pathname === '/api/vcs.switch') {
      const payload = JSON.parse(init!.body as string)
      currentBranch = payload.branch
      return json({ branch: payload.branch })
    }
    if (parsed.pathname === '/api/vcs.branch') {
      const payload = JSON.parse(init!.body as string)
      return json({ branch: payload.branch, remote: 'origin' })
    }
    if (parsed.pathname === '/api/vcs.commit') {
      const sha = parsed.searchParams.get('sha')
      return json({
        truncated: false,
        commit: { sha, parents: [], refs: [], author: 'Ada', authorTime: 1_700_000_000_000, committer: 'Ada', committerTime: 1_700_000_000_000, subject: 'head', message: '', files: [] },
      })
    }
    return json({ kind: 'text', path: 'a.js', before: true, after: true, hunks: [] })
  }) as typeof fetch

  await withHarness({ width: 1000 }, async harness => {
    globalThis.fetch = fetchImpl
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-branch', t, locale: 'en-US', focusRequest: 1 }))
    await harness.settle()
    const body = harness.document.body
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')

    // Pointer-open checkout menu and switch to `feature`: focus returns to timeline stop, so `j` moves commits.
    const checkoutBtn = body.querySelector('.vcs-checkout-button')
    harness.mouseClick(checkoutBtn!)
    await harness.settle()
    const featureItem = body.querySelector('[title="feature"]')
    assert.ok(featureItem != null)
    harness.mouseClick(featureItem!)
    await harness.settle()
    assert.equal(body.querySelector('.vcs-branch-name')?.props?.children, 'feature')
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')
    harness.keyDown(harness.document.activeElement, 'j')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '2', 'j steps commit instead of reopening menu')

    // Context-menu Push on checkout button: focus returns to navigation stop after Push.
    body.querySelector('.vcs-checkout-button')!.props.onContextMenu({
      clientX: 30,
      clientY: 30,
      preventDefault() {},
      stopPropagation() {},
    })
    await harness.settle()
    const pushItem = body.querySelectorAll('[data-ops-item]').find(item => textOf(item) === 'branch.push → origin/feature')
    assert.ok(pushItem != null)
    harness.mouseClick(pushItem!)
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '2')

    // Keyboard-opened checkout menu returns to .vcs-checkout-button on Escape, and Escape there returns to navigation stop.
    const activeCheckoutBtn = body.querySelector('.vcs-checkout-button')
    activeCheckoutBtn!.focus()
    harness.keyDown(activeCheckoutBtn!, 'ArrowDown')
    await harness.settle()
    const menu = body.querySelector('.vcs-checkout-menu')
    assert.ok(menu != null)
    harness.keyDown(menu!, 'Escape')
    await harness.settle()
    assert.ok(harness.document.activeElement === activeCheckoutBtn)
    harness.keyDown(activeCheckoutBtn!, 'Escape')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '2')
  })
})

test('RepoAtelier claims keyboard readiness on window focus and visibility without stealing active inputs or modals', async () => {
  const sha = 'b'.repeat(40)
  const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/api/vcs.repositories') {
      return json({
        cwd: '/repo',
        truncated: false,
        repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
      })
    }
    if (parsed.pathname === '/api/vcs.status') {
      return json({
        repo: { path: '/repo', name: 'repo' },
        vcs: 'git',
        capabilities: GIT_CAPABILITIES,
        defaultNode: sha,
        branch: { name: 'main', oid: sha, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
        groups: { staged: [], unstaged: [], untracked: [] },
        total: 0,
        truncated: false,
      })
    }
    if (parsed.pathname === '/api/vcs.log') {
      return json({
        truncated: false,
        nextSkip: null,
        commits: [{ sha, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'head' }],
      })
    }
    if (parsed.pathname === '/api/vcs.commit') {
      return json({
        truncated: false,
        commit: {
          sha,
          parents: [],
          refs: [],
          author: 'Ada',
          authorTime: 1_700_000_000_000,
          committer: 'Ada',
          committerTime: 1_700_000_000_000,
          subject: 'head',
          message: '',
          files: [{ path: 'a.js', status: 'M', added: 1, deleted: 1 }],
        },
      })
    }
    return json({
      kind: 'text',
      path: 'a.js',
      before: true,
      after: true,
      hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ['-a', '+b'] }],
    })
  }) as typeof fetch

  const savedFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    // Hidden tab never claims focus, even with focusRequest > 0 or window focus.
    await withHarness({ width: 1000 }, async harness => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-hidden', t, locale: 'en-US', visible: false, focusRequest: 1 }))
      await harness.settle()
      assert.ok(harness.document.activeElement === harness.document.body)
      harness.dispatchWindow('focus')
      assert.ok(harness.document.activeElement === harness.document.body)
    })

    // Visible tab claims idle focus at focusRequest 0, and respects external textarea / modal + tree scrollTop.
    await withHarness({ width: 1000 }, async harness => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      const ModalShell = ({ showModal, visible = true }: { showModal: boolean; visible?: boolean }) => {
        const children = [
          harness.react.createElement('textarea', { key: 'composer', className: 'external-composer' }),
          harness.react.createElement(RepoAtelier, { key: 'vcs', scopeId: 'session-ready', t, locale: 'en-US', visible, focusRequest: 0 }),
        ]
        if (showModal) {
          children.push(harness.react.createElement('div', { key: 'modal', 'aria-modal': 'true' }))
        }
        return harness.react.createElement('div', null, ...children)
      }

      harness.mount(harness.react.createElement(ModalShell, { showModal: false }))
      await harness.settle()
      assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1', 'visible panel claims idle body focus')

      // External composer textarea must never lose focus on window focus or visibilitychange.
      const composer = harness.document.body.querySelector('.external-composer')
      composer!.focus()
      harness.dispatchWindow('focus')
      harness.dispatchDocument('visibilitychange')
      assert.ok(harness.document.activeElement === composer)

      // External modal dialog blocks background focus stealing even when body holds focus.
      harness.document.body.focus?.()
      harness.document.activeElement = harness.document.body
      harness.mount(harness.react.createElement(ModalShell, { showModal: true }))
      await harness.settle()
      harness.dispatchWindow('focus')
      assert.ok(harness.document.activeElement === harness.document.body)

      // With modal gone, enter ChangeTree, scroll, drop focus to body, and return to the window.
      harness.mount(harness.react.createElement(ModalShell, { showModal: false }))
      await harness.settle()
      harness.dispatchWindow('focus')
      assert.equal(harness.document.activeElement?.dataset?.timelineIndex, '1')
      harness.keyDown(harness.document.activeElement, 'ArrowRight')
      await harness.settle()
      for (const observer of harness.intersections) observer.trigger(() => true)
      await harness.settle()
      assert.equal(harness.document.activeElement?.dataset?.rowKey, 'commit|a.js')

      const treeEl = harness.document.body.querySelector('.vcs-tree')
      scrollerOf(treeEl).scrollTop = 75
      harness.document.activeElement = harness.document.body
      harness.dispatchWindow('focus')
      harness.document.visibilityState = 'visible'
      harness.dispatchDocument('visibilitychange')
      assert.equal(harness.document.activeElement?.dataset?.rowKey, 'commit|a.js')
      assert.equal(scrollerOf(treeEl).scrollTop, 75, 'restoring window focus does not reset scroll position')
    })
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('the overview gear opens repository management with an empty drawer and refreshes after a successful save', async () => {
  await withHarness({ width: 1000 }, async harness => {
  const requests: any[] = []
  const posts: any[] = []
  const scopeId = 'session-repository-config'
  const child = '/workspace/deep/path/repo'
  let config = {
    scanDirectories: [],
    repositories: [{ path: 'missing/repo', available: false }],
    revision: 'one',
  }
  let listed: any[] = []
  const pendingSave = Promise.withResolvers<void>()
  const pendingScan = Promise.withResolvers<any>()
  const scans: any[] = []
  const response = (data: any, status = 200) => ({ ok: status === 200, status, async json() { return data } })
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    requests.push(parsed.pathname)
    if (parsed.pathname === '/api/vcs.repository-config' && options!.method === 'POST') {
      const data = JSON.parse(options!.body as string)
      posts.push(data)
      assert.equal(options!.credentials, 'same-origin')
      assert.equal((options!.headers as Record<string, string>)['content-type'], 'application/json')
      if (data.revision === 'one') {
        await pendingSave.promise
        config = { scanDirectories: [], repositories: [], revision: 'two' }
        return response({ error: { code: 'repository-config-conflict', message: 'Changed on disk.' } }, 409)
      }
      config = {
        scanDirectories: data.scanDirectories.map((path: any) => ({ path, available: true })),
        repositories: data.repositories.map((path: any) => ({ path, available: true })),
        revision: 'three',
      }
      listed = [{ path: child, name: 'repo', vcs: 'git', capabilities: GIT_CAPABILITIES,
        availableVcs: ['jujutsu', 'git'],
        sources: [{ kind: 'repository', path: 'deep/path/repo' }, { kind: 'directory', path: 'deep/path' }] }]
      return response(config)
    }
    assert.equal(parsed.searchParams.get('scopeId'), scopeId)
    switch (parsed.pathname) {
      case '/api/vcs.repositories': return response({ repositories: listed, cwd: '/workspace' })
      case '/api/vcs.overview': return overviewResponse(listed.map(repo => tileRepo(repo.path, [])), '/workspace')
      case '/api/vcs.repository-config': return response(config)
      case '/api/vcs.repository-scan': {
        scans.push(options!.signal)
        if (scans.length === 1) return pendingScan.promise
        if (scans.length === 2) return response({ roots: [], truncated: false })
        if (scans.length === 3) return response({ error: { code: 'timeout' } }, 500)
        if (scans.length === 4) return response({
          roots: Array.from({ length: 50 }, (_, index) => ({ path: `unlisted/repo-${index}`, vcs: 'git' })),
          truncated: true,
        })
        return response({ roots: [{ path: 'deep/path/repo', vcs: 'git' }], truncated: true })
      }
      case '/api/vcs.repository-preview': {
        const path = parsed.searchParams.get('path')
        const kind = parsed.searchParams.get('kind')
        if (path === 'deep/path' && kind === 'repository') {
          return response({ error: { code: 'repository-path-unavailable' } }, 400)
        }
        assert.ok((path === 'deep/path' && kind === 'directory') || (path === 'deep/path/repo' && kind === 'repository'))
        return response({ repositories: [{ path: 'deep/path/repo', name: 'repo', vcs: 'git' }], truncated: kind === 'directory' })
      }
      case '/api/vcs.status': return response({ repo: listed[0], vcs: 'git', capabilities: GIT_CAPABILITIES,
        branch: { name: 'main', unborn: true }, groups: { staged: [], unstaged: [], untracked: [] }, total: 0 })
      case '/api/vcs.log': return response({ commits: [] })
      default: assert.fail(`Unexpected route ${parsed.pathname}`)
    }
  }) as typeof fetch

    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const { document, react } = harness
    const body = document.body
    const q = (selector: any) => body.querySelector(selector)
    const dialog = () => q('[role="dialog"]')
    // Text buttons match their text, icon-only buttons their accessible name.
    const button = (key: any) => {
      const control = dialog()!.querySelectorAll('[type="button"]')
        .find(item => textOf(item) === key || item.attributes.get('aria-label') === key)
      assert.ok(control, key)
      return control
    }
    const submit = () => dialog()!.props.onSubmit({ preventDefault() {} })
    const change = (id: any, value: any) => q(`[id="ws-repo-config-${id}"]`)!.props.onChange({ target: { value } })
    const gear = () => q('.vcs-overview-manage')
    const open = async () => {
      gear()!.focus()
      harness.keyClick(gear()!)
      await harness.settle()
      assert.ok(document.activeElement === (q('[id="ws-repo-config-title"]')))
      assert.ok(q('.vcs-overview'), 'opening management does not dismiss the drawer')
    }
    harness.mount(react.createElement(RepoAtelier, { scopeId, t }))
    await harness.settle()
    assert.equal(textOf(q('.vcs-repo-title')), 'top.noRepository')
    // An empty scope still offers Repositories.
    await chooseLayout(harness, document.body, 'repos')
    assert.notEqual(q('.vcs-repos-column'), null)
    assert.ok(document.activeElement === gear(), 'an empty overview lands at the management entry')
    assert.ok(q('.vcs-repos-column')!.querySelector('.vcs-column-head')!.querySelector('.vcs-overview-manage') === gear())
    assert.equal(gear()!.attributes.get('aria-label'), 'repositoryConfig.manage')
    assert.equal(gear()!.attributes.get('title'), 'repositoryConfig.manage')
    assert.equal(scans.length, 0, 'opening the overview does not scan')
    await open()
    assert.equal(scans.length, 0, 'opening the settings does not scan')
    const scanButton = button('repositoryConfig.scanUnlisted')
    assert.ok(dialog()!.querySelector('.ws-repo-footer')!.querySelector('.ws-repo-scan') === scanButton)
    assert.ok(dialog()!.querySelector('.ws-repo-body')!.querySelector('.ws-repo-scan') == null)
    const scanStatus = dialog()!.querySelector('.ws-repo-scan-results')!.querySelector('[role="status"]')
    assert.equal(textOf(scanStatus), '')
    harness.keyClick(scanButton!)
    await harness.settle()
    assert.match(textOf(scanStatus), /repositoryConfig.scanningUnlisted/u)
    assert.equal(button('repositoryConfig.scanUnlisted')!.attributes.get('aria-disabled'), 'true')
    harness.keyDown(document.activeElement, 'Escape')
    assert.equal(scans[0].aborted, true, 'closing the settings aborts its pending scan')
    pendingScan.resolve(response({ roots: [], truncated: false }))
    assert.ok(dialog() == null)
    assert.ok(document.activeElement === gear())
    assert.ok(q('.vcs-overview'), 'dismissing management leaves the drawer open')
    await open()
    assert.match(textOf(dialog()), /repositoryConfig.scope.*\/workspace/u)
    assert.match(textOf(dialog()), /repositoryConfig.directoryHint/u)
    harness.keyClick(button('repositoryConfig.scanUnlisted')!)
    await harness.settle()
    assert.match(textOf(dialog()), /repositoryConfig.noUnlisted/u)
    harness.keyClick(button('repositoryConfig.scanUnlisted')!)
    await harness.settle()
    assert.match(textOf(dialog()!.querySelector('[role="alert"]')), /error.timeout/u)
    button('repositoryConfig.scanUnlisted')!.focus()
    harness.keyClick(button('repositoryConfig.scanUnlisted')!)
    await harness.settle()
    assert.match(textOf(dialog()), /repositoryConfig.scanCapacity.*49/u)
    assert.equal(button('repositoryConfig.addScannedAll')!.props.disabled, true, 'bulk add cannot exceed the draft limit')
    const scanDirBtn = dialog()!.querySelectorAll('[type="button"]').find(control =>
      control.attributes.get('aria-label')?.includes('repositoryConfig.addScannedDirectory'))
    assert.ok(scanDirBtn, 'multi-repo container directory is suggested for scanDirectories')
    assert.ok(document.activeElement === scanDirBtn, 'focus moves from Scan to the first container suggestion')
    const scanButtons = dialog()!.querySelectorAll('[type="button"]').filter(control =>
      control.attributes.get('aria-label')?.includes('repositoryConfig.addScannedPath'))
    assert.equal(scanButtons.length, 50)
    assert.equal(textOf(scanButtons[0]), '', 'each scanned row adds with an icon button')
    assert.equal(scanButtons[0].attributes.get('title'), scanButtons[0].attributes.get('aria-label'))
    harness.keyClick(scanButtons[0])
    await harness.settle()
    assert.ok(document.activeElement === scanButtons[1], 'focus moves to the next result')
    const removeScanned = button(t('repositoryConfig.removePath', { path: 'unlisted/repo-0' }))
    harness.keyClick(removeScanned!)
    await harness.settle()
    assert.equal(posts.length, 0)
    assert.match(textOf(dialog()), /missing\/repo.*repositoryConfig.unavailable/u)
    assert.ok(textOf(dialog()).indexOf('missing/repo') < textOf(dialog()).indexOf('repositoryConfig.path'),
      'configured rules come before the form that adds one')
    const removeMissing = button(t('repositoryConfig.removePath', { path: 'missing/repo' }))
    assert.equal(textOf(removeMissing), '', 'removing a rule is an icon button')
    assert.equal(removeMissing!.attributes.get('title'), removeMissing!.attributes.get('aria-label'), 'its tooltip names the path')
    harness.keyClick(removeMissing!)
    assert.doesNotMatch(textOf(dialog()), /missing\/repo/u)

    change('path', './deep/path/')
    await harness.settle()
    assert.equal(harness.keyDown(q('[id="ws-repo-config-path"]')!, 'Enter').prevented, true)
    await harness.settle()
    assert.match(textOf(dialog()), /deep\/path\/repo/u)
    assert.match(textOf(dialog()), /repositoryConfig.previewTruncated/u)
    assert.match(textOf(dialog()!.querySelector('[role="status"]')), /repositoryConfig.previewResult.*\(1\)/u)
    assert.equal(textOf(button('repositoryConfig.add')), '', 'adding a rule is an icon button')
    assert.equal(button('repositoryConfig.add')!.attributes.get('title'), 'repositoryConfig.add')
    harness.keyClick(button('repositoryConfig.add')!)
    await harness.settle()
    assert.match(textOf(dialog()!.querySelector('[role="status"]')), /repositoryConfig.addedDraft.*deep\/path/u)
    submit()
    await harness.settle()
    assert.ok(document.activeElement === (q('[id="ws-repo-config-title"]')))
    assert.ok(dialog()!.querySelectorAll('[role="status"]').some(status => textOf(status) === 'repositoryConfig.saving'))
    assert.equal(button('branch.cancel')!.attributes.get('aria-disabled'), 'true')
    harness.keyDown(document.activeElement, 'Escape')
    assert.ok(dialog(), 'the in-flight write cannot be dismissed')
    pendingSave.resolve()
    await harness.settle()
    assert.deepEqual(posts, [{
      scopeId, revision: 'one', scanDirectories: ['deep/path'], repositories: [], repositoryLimit: 50,
      batchConcurrency: 4,
    }])
    assert.match(textOf(dialog()), /error.repositoryConfigConflict/u)
    assert.match(textOf(dialog()), /deep\/path/u, 'conflict preserves the draft until reload')
    assert.equal(requests.filter(path => path === '/api/vcs.repositories').length, 1)

    harness.keyClick(button('repositoryConfig.discardReload')!)
    await harness.settle()
    assert.doesNotMatch(textOf(dialog()), /deep\/path/u)
    harness.mouseClick(q('[id="ws-repo-config-kind-repository"]')!)
    change('path', 'deep/path')
    await harness.settle()
    harness.keyClick(button('repositoryConfig.preview')!)
    await harness.settle()
    assert.match(textOf(dialog()), /error.repositoryPathUnavailable/u)
    assert.equal(button('repositoryConfig.add')!.props.disabled, true)
    change('path', 'deep/path/repo')
    await harness.settle()
    harness.keyClick(button('repositoryConfig.preview')!)
    await harness.settle()
    harness.keyClick(button('repositoryConfig.scanUnlisted')!)
    await harness.settle()
    assert.match(textOf(dialog()), /repositoryConfig.unlistedFound.*\(1\)/u)
    assert.match(textOf(dialog()), /repositoryConfig.scanTruncated/u)
    const scanned = dialog()!.querySelectorAll('[type="button"]').find(control =>
      control.attributes.get('aria-label')?.includes('repositoryConfig.addScannedPath'))
    assert.ok(scanned)
    harness.keyClick(scanned!)
    await harness.settle()
    assert.match(textOf(dialog()), /repositoryConfig.unlistedInDraft/u)
    assert.match(textOf(dialog()), /repositoryConfig.addedDraft/u)
    assert.match(textOf(dialog()), /repositoryConfig.previewResult/u, 'adding a scanned path preserves the independent preview')
    assert.equal(posts.length, 1, 'scanning and adding only edit the draft')
    submit()
    await harness.settle()
    assert.deepEqual(posts[1], {
      scopeId, revision: 'two', scanDirectories: [], repositories: ['deep/path/repo'], repositoryLimit: 50,
      batchConcurrency: 4,
    })
    assert.ok(dialog() == null)
    assert.equal(textOf(q('.vcs-repo-title')), 'repo deep/path')
    assert.ok(document.activeElement === gear())
    assert.equal(requests.filter(path => path === '/api/vcs.repositories').length, 2)

    await open()
    const disclosure = dialog()!.querySelector('[aria-controls="ws-repo-sources"]')
    const sources = dialog()!.querySelector('[id="ws-repo-sources"]')
    assert.equal(disclosure!.attributes.get('aria-expanded'), 'false')
    assert.equal(sources!.props.hidden, true)
    disclosure!.focus()
    harness.keyClick(disclosure!)
    assert.equal(disclosure!.attributes.get('aria-expanded'), 'true')
    assert.equal(sources!.props.hidden, false)
    assert.ok(document.activeElement === disclosure)
    assert.match(textOf(sources), /repositoryConfig.sourceRepository/u)
    assert.match(textOf(sources), /repositoryConfig.sourceDirectory/u)
    assert.ok(!sources!.querySelector('.ws-repo-backend-select'))
    assert.equal(posts.length, 2, 'inspecting repository sources cannot change the version control tool')
  })
})

test('repository management offers the load limit, keeps a hand-written count, and says where discovery stopped', async () => {
  await withHarness({ width: 700 }, async harness => {
  const scopeId = 'session-repository-limit'
  const repo = { path: '/workspace/plugins/one', name: 'one', vcs: 'git', capabilities: GIT_CAPABILITIES, sources: [{ kind: 'directory', path: 'plugins' }] }
  const posts: any[] = []
  let truncation = 'repository-limit'
  let config = { scanDirectories: [{ path: 'plugins', available: true }], repositories: [], repositoryLimit: 80, revision: 'one' }
  const response = (data: any) => ({ ok: true, status: 200, async json() { return data } })
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(url, 'http://127.0.0.1')
    if (parsed.pathname === '/api/vcs.repository-config' && options!.method === 'POST') {
      const data = JSON.parse(options!.body as string)
      posts.push(data)
      config = { ...config, repositoryLimit: data.repositoryLimit, revision: 'two' }
      truncation = 'directory-limit'
      return response(config)
    }
    switch (parsed.pathname) {
      case '/api/vcs.repositories': return response({ repositories: [repo], cwd: '/workspace', truncation })
      case '/api/vcs.overview': return overviewResponse([tileRepo(repo.path, [])], '/workspace')
      case '/api/vcs.repository-config': return response(config)
      case '/api/vcs.status': return response({ repo, vcs: 'git', capabilities: GIT_CAPABILITIES,
        branch: { name: 'main', unborn: true }, groups: { staged: [], unstaged: [], untracked: [] }, total: 0 })
      case '/api/vcs.log': return response({ commits: [] })
      default: assert.fail(`Unexpected route ${parsed.pathname}`)
    }
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const { document, react } = harness
    const q = (selector: any) => document.body.querySelector(selector)
    const dialog = () => q('[role="dialog"]')
    const limit = () => q('[id="ws-repo-config-limit"]')
    harness.mount(react.createElement(RepoAtelier, { scopeId, t }))
    await harness.settle()
    await chooseLayout(harness, document.body, 'repos')
    assert.match(textOf(q('.vcs-column-meta')), /^overview\.countUnlisted\./u)
    assert.match(textOf(q('.vcs-overview-unlisted')), /overview\.unlisted.*overview\.unlistedRepositoryLimit/u)

    harness.keyClick(q('.vcs-overview-unlisted')!)
    await harness.settle()
    assert.ok(dialog(), 'the list end opens repository management')
    assert.match(textOf(dialog()!.querySelector('.ws-repo-count')), /^\(1\+\)$/u)
    assert.match(textOf(dialog()), /repositoryConfig\.repositoryLimitReached/u)
    assert.ok(textOf(dialog()).indexOf('repositoryConfig.limit') < textOf(dialog()).indexOf('repositoryConfig.discovered'),
      'the limit sits above the list it bounds')
    assert.equal(limit()!.props.value, '80')
    assert.deepEqual(limit()!.children.map(option => (option as FakeElement)!.props.value),
      ['50', '80', '100', '200', '500', 'unlimited'], 'a hand-written count stays selectable in order')

    // Values the Host would reject never reach the draft.
    for (const value of ['0', '1001', '2.5', 'abc', '']) {
      limit()!.props.onChange({ target: { value } })
      await harness.settle()
      assert.equal(limit()!.props.value, '80', value)
      assert.equal(dialog()!.querySelector('[type="submit"]')!.props.disabled, true, value)
    }
    assert.match(textOf(dialog()), /repositoryConfig\.limitHint/u)
    limit()!.props.onChange({ target: { value: 'unlimited' } })
    await harness.settle()
    assert.match(textOf(dialog()), /repositoryConfig\.limitUnlimitedHint/u)
    assert.equal(dialog()!.querySelector('[type="submit"]')!.props.disabled, false)
    dialog()!.props.onSubmit({ preventDefault() {} })
    await harness.settle()
    assert.deepEqual(posts, [{
      scopeId, revision: 'one', scanDirectories: ['plugins'], repositories: [], repositoryLimit: 'unlimited',
      batchConcurrency: 4,
    }])
    assert.ok(dialog() == null)
    assert.match(textOf(q('.vcs-overview-unlisted')), /overview\.unlistedDirectoryLimit/u,
      'a raised limit that still stops at the directory bound advises narrowing instead')
  })
})

test('RepoAtelier edits batch concurrency with a 1-6 range slider, advises above 4, and applies it to batch sync', async () => {
  const repos = ['/fixture/r1', '/fixture/r2', '/fixture/r3', '/fixture/r4'].map(path => tileRepo(path, [], undefined, { ahead: 1, behind: 0 }))
  const gates = new Map(repos.map(repo => [repo.path, Promise.withResolvers<void>()]))
  let active = 0
  let peak = 0
  let savedConfig: any = null
  await withGitPanel(repos, {
    width: 1200,
    panelState: { layout: 'repos' },
    batchConcurrency: 4,
    async write(path, body, json, discovery) {
      if (path === '/api/vcs.repository-config') {
        savedConfig = body
        discovery.batchConcurrency = body.batchConcurrency
        discovery.configRevision = 'rev-2'
        return json({
          revision: discovery.configRevision, batchScope: discovery.batchScope, batchConcurrency: discovery.batchConcurrency,
          scanDirectories: body.scanDirectories, repositories: body.repositories, repositoryLimit: body.repositoryLimit,
        })
      }
      assert.equal(path, '/api/vcs.sync')
      active += 1
      peak = Math.max(peak, active)
      await gates.get(body.repo)!.promise
      active -= 1
      return json({ upstream: 'origin/main', pushed: 1, pulled: 0 })
    },
  }, async ({ harness, body, writes }) => {
    const q = (selector: any) => body.querySelector(selector)
    const dialog = () => q('[role="dialog"]')
    const slider = () => q('[id="vcs-repository-config-concurrency"]')
    const hint = () => q('[id="vcs-repository-config-concurrency-hint"]')

    harness.keyClick(q('.vcs-overview-manage')!)
    await harness.settle()
    assert.equal(slider()!.attributes.get('type'), 'range')
    assert.equal(slider()!.props.min, 1)
    assert.equal(slider()!.props.max, 6)
    assert.equal(slider()!.props.value, 4)
    assert.equal(textOf(hint()), 'repositoryConfig.batchConcurrencyHint')
    assert.equal(hint()!.attributes.get('data-advisory'), undefined)
    assert.match(textOf(dialog()!.querySelector('.vcs-repository-slider-value')), /repositoryConfig\.batchConcurrencyDefault/u)

    // Dragging above 4 shows the advisory note underneath.
    slider()!.props.onChange({ target: { value: '5' } })
    await harness.settle()
    assert.equal(slider()!.props.value, 5)
    assert.equal(textOf(hint()), 'repositoryConfig.batchConcurrencyHighHint')
    assert.equal(hint()!.attributes.get('data-advisory'), '')

    // Invalid slider values are ignored.
    for (const bad of ['0', '7', '2.5', 'abc']) {
      slider()!.props.onChange({ target: { value: bad } })
      await harness.settle()
      assert.equal(slider()!.props.value, 5, bad)
    }

    // Saving concurrency = 2 bounds the next batch sync to two in-flight requests.
    slider()!.props.onChange({ target: { value: '2' } })
    await harness.settle()
    assert.equal(textOf(hint()), 'repositoryConfig.batchConcurrencyHint')
    assert.equal(hint()!.attributes.get('data-advisory'), undefined)
    dialog()!.props.onSubmit({ preventDefault() {} })
    await harness.settle()
    assert.ok(dialog() == null)
    assert.equal(savedConfig.batchConcurrency, 2)

    const batchButton = q('.vcs-batch-sync')
    harness.mouseClick(batchButton!)
    await harness.settle()
    const syncWrites = () => writes.filter(([path]) => path === '/api/vcs.sync').map(([, payload]) => payload.repo)
    assert.deepEqual(syncWrites(), ['/fixture/r1', '/fixture/r2'])
    assert.equal(peak, 2)
    for (const gate of gates.values()) gate.resolve()
    await harness.settle()
    assert.equal(syncWrites().length, 4)
    assert.equal(peak, 2)
  })
})

test('RepoAtelier leaves repository configuration read-only when the Host reports invalid JSON', async () => {
  await withHarness(async harness => {
  const code = 'repository-config-invalid'
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    assert.equal(options!.method, 'GET')
    const path = new URL(url, 'http://127.0.0.1').pathname
    if (path === '/api/vcs.overview') return overviewResponse([])
    assert.ok(path === '/api/vcs.repositories' || path === '/api/vcs.repository-config')
    const data = path === '/api/vcs.repositories'
      ? { repositories: [], configError: code }
      : { scanDirectories: [], repositories: [], revision: 'invalid', error: code }
    return { ok: true, status: 200, async json() { return data } }
  }) as typeof fetch
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const { document, react } = harness
    const body = document.body
    harness.mount(react.createElement(RepoAtelier, { scopeId: 'invalid-config', t }))
    await harness.settle()
    assert.equal(textOf(body.querySelector('[role="alert"]')), 'error.repositoryConfigInvalid')
    await chooseLayout(harness, body, 'repos')
    harness.keyClick(body.querySelector('.vcs-overview-manage')!)
    await harness.settle()
    const dialog = body.querySelector('[role="dialog"]')
    assert.match(textOf(dialog), /error.repositoryConfigInvalid/u)
    assert.ok((dialog!.querySelector('[id="vcs-repository-config-path"]')) == null)
    assert.equal(dialog!.querySelector('[type="submit"]')!.props.disabled, true)
  })
})

test('RepoAtelier merges visible invalidations, keeps domains separate, and catches up after hiding', async () => {
  await withHarness(async harness => {
  const sources: any[] = []
  globalThis.EventSource = class extends EventTarget {
    url: any
    closed: boolean
    constructor(url: any) {
      super()
      this.url = url
      this.closed = false
      sources.push(this)
    }
    close() { this.closed = true }
  } as unknown as typeof EventSource
  const reads: any[] = []
  const repo = { path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }
  let file = 'before.js'
  let nestedFile = 'old.txt'
  let untrackedAdded: number | null = 27
  let pendingStatus: any = null
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const { pathname: route, searchParams } = new URL(url, 'http://127.0.0.1')
    reads.push(route)
    let data
    if (route === '/api/vcs.repositories') {
      data = { repositories: [repo] }
    } else if (route === '/api/vcs.status') {
      if (pendingStatus !== null) await pendingStatus.promise
      data = {
        repo, vcs: 'git', capabilities: GIT_CAPABILITIES, total: 2, untrackedTotal: 1, untrackedAdded,
        branch: { name: 'main', oid: null, unborn: true },
        stageHistory: { undo: null, redo: null },
        groups: {
          staged: [], unstaged: [{ path: file, status: 'M', added: 1, deleted: 0 }],
          untracked: [{ path: 'outer/', status: 'U', directory: true, untracked: true }],
        },
      }
    } else if (route === '/api/vcs.untracked') {
      const path = searchParams.get('path')
      assert.ok(path === 'outer/' || path === 'outer/inner/')
      data = { entries: path === 'outer/' ? [{ name: 'inner/', path: 'outer/inner/', type: 'directory' }]
        : [{ name: nestedFile, path: `outer/inner/${nestedFile}`, type: 'file' }] }
    } else {
      assert.equal(route, '/api/vcs.log')
      data = { commits: [] }
    }
    return { ok: true, status: 200, async json() { return data } }
  }) as typeof fetch

  try {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    const { document, react } = harness
    const mount = (visible: any, focusRequest: any) => harness.mount(react.createElement('div', null,
      react.createElement('textarea', { className: 'composer' }),
      react.createElement('section', { 'data-dockkit-pane': 'right' },
        react.createElement(RepoAtelier, { scopeId: 'session-refresh', t, visible, focusRequest })),
    ))
    const settleWatch = async () => {
      await harness.settle()
      await new Promise(resolve => { setTimeout(resolve, 180) })
      await harness.settle()
    }
    const takeReads = () => reads.splice(0).sort()
    const all = ['/api/vcs.log', '/api/vcs.repositories', '/api/vcs.status']
    const row = (path: any) => document.body.querySelector(`[data-row-key="merged|${path}"]`)
    const emit = (source: any, ...domains: any[]) => source.dispatchEvent(new MessageEvent('invalidate', { data: JSON.stringify({ domains }) }))
    const grayStat = (container: any) => container?.querySelector('.vcs-untracked-stat') ?? null
    const grayText = (container: any) => textOf(grayStat(container)?.querySelector('[aria-hidden="true"]'))
    const assertUntrackedLines = (expected: any) => {
      assert.equal(grayText(document.body.querySelector('.vcs-timeline')), expected)
    }

    mount(true, 1)
    await harness.settle()
    assert.deepEqual(takeReads(), all)
    assert.ok(row(file))
    assertUntrackedLines('+27')
    const watch = sources.at(-1)
    assert.match(watch.url, /repo=%2Frepo/u)
    document.body.querySelector('.composer')!.focus()
    pendingStatus = Promise.withResolvers<void>()
    emit(watch, 'working')
    emit(watch, 'working')
    await settleWatch()
    assert.deepEqual(takeReads(), ['/api/vcs.status'])
    assert.ok(row('before.js'), 'the previous rows stay mounted during the read')
    emit(watch, 'history')
    emit(watch, 'working')
    await settleWatch()
    assert.deepEqual(takeReads(), ['/api/vcs.log'], 'history can update while one working read is in flight')
    const finishStatus = pendingStatus.resolve
    pendingStatus = null
    file = 'after-composer.js'
    finishStatus()
    await settleWatch()
    assert.deepEqual(takeReads(), ['/api/vcs.status'], 'the working read gets one trailing request')
    assert.ok(row(file))
    assert.ok(document.activeElement === document.body.querySelector('.composer'))

    mount(false, 1)
    await harness.settle()
    assert.equal(watch.closed, true)
    harness.dispatchWindow('focus')
    await settleWatch()
    assert.deepEqual(takeReads(), [])

    file = 'after-terminal.js'
    mount(true, 2)
    await harness.settle()
    const resumed = sources.at(-1)
    resumed.dispatchEvent(new Event('ready'))
    await settleWatch()
    assert.deepEqual(takeReads(), all)
    assert.ok(row(file))

    document.visibilityState = 'hidden'
    harness.dispatchDocument('visibilitychange')
    await harness.settle()
    assert.equal(resumed.closed, true)
    harness.dispatchWindow('focus')
    await settleWatch()
    assert.deepEqual(takeReads(), [])

    file = 'after-browser-tab.js'
    document.visibilityState = 'visible'
    harness.dispatchDocument('visibilitychange')
    await harness.settle()
    const currentWatch = sources.at(-1)
    currentWatch.dispatchEvent(new Event('ready'))
    await settleWatch()
    assert.deepEqual(takeReads(), all)
    assert.ok(row(file))

    const directory = (key: any) => document.body.querySelector(`[data-row-key="unstaged|${key}"]`)
    harness.mouseClick(directory('outer')!)
    await harness.settle()
    harness.mouseClick(directory('outer/inner')!)
    await harness.settle()
    assert.ok(row('outer/inner/old.txt'))
    assertUntrackedLines('+27')
    takeReads()
    nestedFile = 'new.txt'
    untrackedAdded = 36
    emit(currentWatch, 'working')
    await settleWatch()
    assert.deepEqual(takeReads(), ['/api/vcs.status', '/api/vcs.untracked', '/api/vcs.untracked'])
    assertUntrackedLines('+36')
    assert.ok(row('outer/inner/new.txt'))
    assert.ok(row('outer/inner/old.txt') == null)
    harness.mouseClick(directory('outer/inner')!)
    await harness.settle()
    nestedFile = 'while-closed.txt'
    emit(currentWatch, 'working')
    await settleWatch()
    assert.deepEqual(takeReads(), ['/api/vcs.status', '/api/vcs.untracked'])
    harness.mouseClick(directory('outer/inner')!)
    await harness.settle()
    assert.ok(row('outer/inner/while-closed.txt'))

    untrackedAdded = null
    emit(currentWatch, 'working')
    await settleWatch()
    assertUntrackedLines('+…')
    assert.match(textOf(document.body.querySelector('.vcs-detail')), /changes\.untrackedLinesUnavailable/u)

    untrackedAdded = 0
    emit(currentWatch, 'working')
    await settleWatch()
    assert.ok(document.body.querySelector('.vcs-untracked-stat') == null)
    assert.equal(textOf(document.body.querySelector('.vcs-timeline')!.querySelector('.vcs-add')), '+1')
  } finally {
    pendingStatus?.resolve()
  }
  })
})

test('Timeline virtualization, paging, ChangeTree hunk entry, header scroll-back, diff clicks/selection, narrow empty commit, and commitCache', async () => {
  // Part A: Timeline keeps focusRow mounted across large scroll offsets and handles PageUp/PageDown/Home/End.
  await withHarness(async harness => {
    const { Timeline, ROW_HEIGHT } = await loadClientModule('src/react/history/Timeline.tsx', harness)
    const commits = Array.from({ length: 50 }, (_, i) => ({
      sha: i.toString(16).padStart(40, '1'),
      parents: [],
      refs: [],
      author: 'Ada',
      authorTime: 1_700_000_000_000 - i * 1000,
      subject: `c-${i}`,
    }))
    const rows = [
      { kind: 'worktree', node: 'worktree:/repo', head: null },
      ...commits.map(commit => ({ kind: 'commit', node: commit.sha, commit })),
    ]
    const layout = {
      paths: [], links: [],
      dots: rows.map((_, i) => ({ center: { x: 10, y: i + 0.5 }, color: 0, type: 'default' })),
    }
    let selected = 1
    const renderTimeline = () => {
      harness.mount(harness.react.createElement(Timeline, {
        rows,
        layout,
        status: null,
        worktrees: [{ id: 'worktree:/repo', path: '/repo', label: 'Working tree', status: null, statusState: 'ready', refLabel: null }],
        selectedRow: selected,
        selection: rows[selected].node,
        onSelectRow(idx: any) { selected = idx; renderTimeline() },
        onMove(delta: any) {
          selected = Math.max(0, Math.min(commits.length, selected + delta))
          renderTimeline()
        },
        onOpen() {},
        t,
        locale: 'en-US',
        loading: false,
        loadingMore: false,
        error: null,
        hasMore: false,
        truncated: false,
        onLoadMore() {},
        onRetry() {},
      }))
    }
    renderTimeline()
    const scrollEl = harness.document.body.querySelector('.vcs-timeline-scroll')
    scrollEl!.clientHeight = ROW_HEIGHT * 4
    for (const ro of harness.resizes) (ro.callback as any)()

    const row1 = scrollEl!.querySelector('[data-timeline-index="1"]')
    row1!.focus()
    const graph = () => scrollEl!.querySelector('.vcs-timeline-rows')!.querySelector('.vcs-graph')
    assert.ok(graph(), 'the browser scrolls the graph together with the rows before onScroll runs')
    scrollEl!.scrollTop = 41 * ROW_HEIGHT
    scrollEl!.props.onScroll({ currentTarget: scrollEl })
    const svg = graph()
    const dots = svg!.querySelectorAll('.vcs-graph-dot')
    assert.ok(dots.length > 4 && dots.length < rows.length, 'only the buffered window is drawn')
    const firstIndex = Number(scrollEl!.querySelectorAll('.vcs-timeline-row')[1].dataset.timelineIndex)
    assert.equal(svg!.props.style.top, firstIndex * ROW_HEIGHT)
    assert.equal(svg!.props.viewBox, `0 ${svg!.props.style.top} ${svg!.props.width} ${svg!.props.height}`)
    assert.equal(dots[0].props.cy, (firstIndex + 0.5) * ROW_HEIGHT)
    assert.equal(svg!.props.height, dots.length * ROW_HEIGHT)
    const mountedRow1 = scrollEl!.querySelector('[data-timeline-index="1"]')
    assert.ok(mountedRow1 != null, 'focused row stays mounted past overscan')
    assert.ok(harness.document.activeElement === mountedRow1)

    harness.keyDown(mountedRow1!, 'j')
    assert.ok((selected as number) === 2)
    assert.equal(scrollEl!.scrollTop, 2 * ROW_HEIGHT, 'selectedRow scrolls back into view synchronously')
    assert.equal(graph()!.props.style.top, 0)
    assert.equal(graph()!.querySelector('.vcs-graph-dot-selected')!.props.cy, 2.5 * ROW_HEIGHT)
    scrollEl!.querySelector('[data-timeline-index="2"]')!.focus()

    harness.keyDown(harness.document.activeElement, 'PageDown')
    assert.ok((selected as number) === 5)
    // `J` / `K` and Shift with the arrows page as the paging keys do.
    scrollEl!.querySelector(`[data-timeline-index="${selected}"]`)!.focus()
    harness.keyDown(harness.document.activeElement, 'J', { shiftKey: true })
    assert.ok((selected as number) === 8)
    scrollEl!.querySelector(`[data-timeline-index="${selected}"]`)!.focus()
    harness.keyDown(harness.document.activeElement, 'ArrowUp', { shiftKey: true })
    assert.ok((selected as number) === 5)
    harness.keyDown(harness.document.activeElement, 'End')
    assert.ok((selected as number) === commits.length)
    scrollEl!.querySelector(`[data-timeline-index="${selected}"]`)!.focus()
    harness.keyDown(harness.document.activeElement, 'PageUp')
    assert.ok((selected as number) === commits.length - 3)
    harness.keyDown(harness.document.activeElement, 'Home')
    assert.ok((selected as number) === 0)
  })

  // Part B: ChangeTree `→` enters hunk 0, `↑`/`{` at top row scroll header to 0, PageUp/PageDown/Home/End, diff click vs selection.
  await withHarness(async harness => {
    const { ChangeTree } = await loadClientModule('src/react/detail/ChangeTree.tsx', harness)
    const groups = [{
      id: 'unstaged',
      header: true,
      entries: [
        { path: 'a.js', status: 'M', added: 2, deleted: 2 },
        { path: 'b.js', status: 'M', added: 1, deleted: 1 },
      ],
    }]
    const rows = buildNodeRows(groups)
    const budget = budgetFolds(streamSections(groups, {}, null))
    const control: { current: any } = { current: null }
    const api = {
      async diff(_repo: any, target: any) {
        return {
          kind: 'text',
          path: target.path,
          before: true,
          after: true,
          hunks: [
            { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ['-a1', '+b1'] },
            { oldStart: 20, oldLines: 2, newStart: 20, newLines: 2, lines: ['-a2', '+b2'] },
          ],
        }
      },
    }
    harness.mountTree(harness.react.createElement(ChangeTree, {
      api,
      repo: '/repo',
      rev: null,
      rows,
      budget,
      folds: { 'unstaged|a.js': false, 'unstaged|b.js': false },
      split: false,
      wrap: false, diffStyle: 'auto',
      revision: 0,
      cache: new Map(),
      initialAnchor: null,
      onReading() {},
      onToggleRow() {},
      onBulkFold() {},
      onLeave() {},
      control,
      t,
      locale: 'en-US',
    }))
    harness.intersections[0].trigger(() => true)
    await harness.settle()

    const treeEl = harness.document.body.querySelector('.vcs-tree')
    treeEl!.offsetHeight = 1500
    const groupWrap = treeEl!.querySelector('.vcs-tree-group')
    const [fileA, fileB] = treeEl!.querySelectorAll('.vcs-tree-file')
    const headers = treeEl!.querySelectorAll('[data-diff-hunk-header]')
    groupWrap!.offsetTop = 80
    groupWrap!.offsetParent = treeEl
    fileA.offsetTop = 120
    fileA.offsetParent = treeEl
    fileB.offsetTop = 700
    fileB.offsetParent = treeEl
    headers[0].offsetTop = 44
    headers[1].offsetTop = 260
    headers[2].offsetTop = 44
    headers[3].offsetTop = 260

    // Row 0 (`group`) scrolled down -> `{` / `ArrowUp` scrolls scrollTop back to 0 for the commit header.
    const groupBtn = treeEl!.querySelector('.vcs-tree-group-head')
    groupBtn!.focus()
    scrollerOf(treeEl).scrollTop = 80
    harness.keyDown(groupBtn!, 'ArrowUp')
    assert.equal(scrollerOf(treeEl).scrollTop, 0, 'ArrowUp on top row scrolls header into view')

    // `}` onto open file a.js, then `ArrowRight` enters hunk 0 directly.
    harness.keyDown(groupBtn!, '}')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'unstaged|a.js')
    harness.keyDown(harness.document.activeElement, 'ArrowRight')
    assert.ok(harness.document.activeElement === headers[0], 'Right on open file steps into its first hunk')

    // PageDown, PageUp, End, Home.
    harness.keyDown(headers[0], 'PageDown')
    assert.equal(scrollerOf(treeEl).scrollTop > 0, true)
    harness.keyDown(harness.document.activeElement, 'End')
    assert.ok(harness.document.activeElement === ([...treeEl!.querySelectorAll('[data-diff-stop="line"]')].at(-1)))
    harness.keyDown(harness.document.activeElement, 'PageUp')
    assert.equal(scrollerOf(treeEl).scrollTop < 1000, true)
    harness.keyDown(harness.document.activeElement, 'Home')
    assert.equal(scrollerOf(treeEl).scrollTop, 0)
    assert.ok(harness.document.activeElement === groupBtn)

    // Clicking a diff line puts the cursor on that line; a non-collapsed text selection keeps selection intact.
    const diffLineA1 = fileA.querySelector('[data-diff-line]')
    harness.mouseClick(diffLineA1!)
    assert.ok(harness.document.activeElement === diffLineA1)

    harness.setSelection('copied diff text')
    const fileBLine = fileB.querySelector('[data-diff-line]')
    harness.mouseClick(fileBLine!)
    assert.ok(harness.document.activeElement === diffLineA1, 'text selection preserves focus/selection instead of jumping')
    harness.setSelection('')
  })

  // Part C: Narrow single-column 0-file commit row click -> detail (`←` returns to timeline) + DetailPane commitCache.
  {
    const c1 = '1'.repeat(40)
    const c2 = '2'.repeat(40)
    const commitCalls = new Map()
    const json = (body: any) => ({ ok: true, status: 200, async json() { return body } })
    const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const parsed = new URL(url, 'http://127.0.0.1')
      if (parsed.pathname === '/api/vcs.repositories') {
        return json({
          cwd: '/repo',
          truncated: false,
          repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }],
        })
      }
      if (parsed.pathname === '/api/vcs.status') {
        return json({
          repo: { path: '/repo', name: 'repo' },
          vcs: 'git',
          capabilities: GIT_CAPABILITIES,
          defaultNode: c1,
          branch: { name: 'main', oid: c1, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
          groups: { staged: [], unstaged: [], untracked: [] },
          total: 0,
          truncated: false,
        })
      }
      if (parsed.pathname === '/api/vcs.log') {
        return json({
          truncated: false,
          nextSkip: null,
          commits: [
            { sha: c1, parents: [c2], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'first' },
            { sha: c2, parents: [], refs: [], author: 'Ada', authorTime: 1_699_000_000_000, subject: 'empty' },
          ],
        })
      }
      if (parsed.pathname === '/api/vcs.commit') {
        const sha = parsed.searchParams.get('sha')
        commitCalls.set(sha, (commitCalls.get(sha) ?? 0) + 1)
        return json({
          truncated: false,
          commit: {
            sha,
            parents: sha === c1 ? [c2] : [],
            refs: [],
            author: 'Ada',
            authorTime: 1_700_000_000_000,
            committer: 'Ada',
            committerTime: 1_700_000_000_000,
            subject: sha === c1 ? 'first' : 'empty',
            message: '',
            files: [],
          },
        })
      }
      return json({ kind: 'text', path: 'a.js', before: true, after: true, hunks: [] })
    }) as typeof fetch

    const savedFetch = globalThis.fetch
    globalThis.fetch = fetchImpl
    await withHarness({ width: 620 }, async harnessNarrow => {
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harnessNarrow)
      harnessNarrow.mount(harnessNarrow.react.createElement(RepoAtelier, { scopeId: 'session-narrow-empty', t, locale: 'en-US', focusRequest: 1 }))
      await harnessNarrow.settle()
      const body = harnessNarrow.document.body
      harnessNarrow.mouseClick(body.querySelector('[data-timeline-index="2"]')!)
      await harnessNarrow.settle()
      assert.equal(body.querySelector('.vcs-timeline-step') !== null, true)
      assert.equal(body.querySelector('.vcs-root')!.contains(harnessNarrow.document.activeElement), true)
      harnessNarrow.keyDown(harnessNarrow.document.activeElement, 'ArrowLeft')
      await harnessNarrow.settle()
      assert.equal(harnessNarrow.document.activeElement?.dataset?.timelineIndex, '2', 'Left on 0-file commit detail returns to timeline')
    })

    // Wide layout: commitCache prevents refetching visited commits on j/k until Refresh.
    commitCalls.clear()
    try {
      await withHarness({ width: 1000 }, async harnessWide => {
        const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harnessWide)
        harnessWide.mount(harnessWide.react.createElement(RepoAtelier, { scopeId: 'session-cache', t, locale: 'en-US', focusRequest: 1 }))
        await harnessWide.settle()
        assert.equal(commitCalls.get(c1), 1)
        harnessWide.keyDown(harnessWide.document.activeElement, 'j')
        await harnessWide.settle()
        assert.equal(commitCalls.get(c2), 1)
        harnessWide.keyDown(harnessWide.document.activeElement, 'k')
        await harnessWide.settle()
        harnessWide.keyDown(harnessWide.document.activeElement, 'j')
        await harnessWide.settle()
        assert.equal(commitCalls.get(c1), 1, 'revisiting c1 hits commitCache')
        assert.equal(commitCalls.get(c2), 1, 'revisiting c2 hits commitCache')

        clickHistoryRefresh(harnessWide, harnessWide.document.body)
        await harnessWide.settle()
        assert.equal(commitCalls.get(c2), 2, 'Refresh clears commitCache and refetches selected commit')
      })
    } finally {
      globalThis.fetch = savedFetch
    }
  }
})

test('the open row names a committer or a commit time only where they say something new', async () => {
  const day = 86_400_000
  const made: Record<string, [string, number]> = { [tileMain]: ['Ada', 5 * 60_000], [tileTopic]: ['Grace', 2 * day], [tileLoose]: ['Ada', 2 * day] }
  await withGitPanel([tileRepo(tileAlpha, [])], {
    width: 1000, panelState: { layout: 'repos', repo: tileAlpha }, commits: Object.keys(made),
    read: ({ pathname, searchParams }) => {
      if (pathname !== '/api/vcs.commit') return {}
      const sha = searchParams.get('sha')!
      const [committer, later] = made[sha]
      return { commit: { sha, parents: [tileMain, tileLoose], refs: [], author: 'Ada', authorTime: 1, committer, committerTime: 1 + later, subject: sha, message: '', files: [] } }
    },
  }, async ({ harness, body }) => {
    const facts = async (index: any) => {
      const row = body.querySelector(`[data-timeline-index="${index}"]`)
      if (row!.attributes.get('aria-expanded') !== 'true') harness.mouseClick(row!)
      await harness.settle()
      assert.deepEqual(body.querySelector('.vcs-node-facts')!.children.filter(item => (item as FakeElement)!.props.hidden !== true).map(textOf), [], 'the row says it all')
      return body.querySelectorAll('.vcs-timeline-fact').map(fact => /^commit\.\w+( Grace)?/u.exec(textOf(fact))![0])
    }
    assert.deepEqual(await facts(1), [], 'an amended commit is not news')
    assert.deepEqual(await facts(2), ['commit.committer Grace', 'commit.committedAt'])
    assert.deepEqual(await facts(3), ['commit.committedAt'])
  })
})

test('a closed row is one line, and the open row names its revision in full', async () => {
  await withHarness({}, async harness => {
    const { Timeline } = await loadClientModule('src/react/history/Timeline.tsx', harness)
    const authors = ['Ada', 'Ada', 'Grace Hopper', 'Grace Hopper']
    const now = Date.now()
    const rows = authors.map((author, index) => ({ kind: 'commit', node: `c${index}`, commit: {
      sha: String(index).repeat(40), parents: [], author, authorTime: now - 3_600_000, subject: `Change ${index}`,
      refs: index === 0 ? ['main', 'next', 'later'].map(name => ({ kind: 'branch', name })) : [],
    } }))
    const render = (open: any, facts: any = null) => harness.mount(harness.react.createElement(Timeline, {
      rows, layout: { paths: [], links: [], dots: rows.map((_, y) => ({ center: { x: 10, y: y + 0.5 }, color: 0, type: 'default' })) },
      selectedRow: open, selection: rows[open].node, step: { row: open, content: null, facts, onClose() {} },
      onSelectRow() {}, onMove() {}, onOpen() {}, t, locale: 'en-US',
      loading: false, loadingMore: false, error: null, hasMore: false, truncated: false, onLoadMore() {}, onRetry() {},
    }))
    const entry = (index: any) => harness.document.body.querySelector(`[data-timeline-index="${index}"]`)!.parentElement
    const lines = (index: any) => entry(index)!.querySelectorAll('.vcs-timeline-line, .vcs-timeline-meta-open').length
    const said = (index: any, selector: any) => entry(index)!.querySelectorAll(selector).map(textOf)

    render(3, { stat: { count: 1, added: 2, deleted: 0 }, notes: ['Committed by Ada'] })
    assert.deepEqual([0, 1, 2, 3].map(lines), [1, 1, 1, 2])
    assert.deepEqual([0, 1, 2].map(index => said(index, '.vcs-avatar')), [['A'], [], ['GH']], 'an author is named where they take over')
    assert.deepEqual([0, 1, 2].flatMap(index => said(index, '.vcs-timeline-author, .vcs-copy-id, .vcs-timeline-sha')), [])
    assert.deepEqual(said(0, '.vcs-ref'), ['main', 'next', '+1'])
    assert.match(said(1, '.vcs-timeline-time')[0], /1 hr/u)
    assert.deepEqual(said(3, '.vcs-avatar, .vcs-timeline-author, .vcs-timeline-fact'), ['GH', 'Grace Hopper', 'Committed by Ada'])
    assert.match(said(3, '.vcs-copy-id')[0], /3333333/u)
    assert.match(said(3, '.vcs-timeline-time')[0], /\d:\d\d/u, 'the open row gives the exact time')

    render(0)
    assert.deepEqual(said(0, '.vcs-ref'), ['main', 'next', 'later'], 'the open row has room for more refs')
    assert.deepEqual(said(3, '.vcs-avatar'), [], 'the closed row goes back to the run of its author')
  })
})

test('the open row says how much its step changed, once all its files are known', async () => {
  const commits = [tileMain, tileTopic, tileLoose]
  const files: Record<string, number[][]> = { [tileMain]: [[3, 1], [2, 0]], [tileTopic]: [[7, 0]], [tileLoose]: [[9, 9]] }
  await withGitPanel([tileRepo(tileAlpha, [])], {
    width: 1000, panelState: { layout: 'repos', repo: tileAlpha }, commits,
    read: ({ pathname, searchParams }) => {
      if (pathname !== '/api/vcs.commit') return {}
      const sha = searchParams.get('sha')!
      return {
        truncated: sha === tileLoose,
        commit: { sha, parents: [], refs: [], author: 'Ada', authorTime: 1, committer: 'Ada', committerTime: 1, subject: sha, message: '',
          files: files[sha].map(([added, deleted], index) => ({ path: `${index}.js`, status: 'M', added, deleted })) },
      }
    },
  }, async ({ harness, body }) => {
    const said = () => body.querySelectorAll('.vcs-timeline-stat').map(stat => [
      findRow(stat).dataset.timelineIndex, stat.children.map(textOf).join(' '),
    ])
    const findRow = (element: FakeElement): FakeElement => element.dataset?.timelineIndex === undefined ? findRow(element.parentElement!) : element
    const press = async (index: any) => {
      harness.mouseClick(body.querySelector(`[data-timeline-index="${index}"]`)!)
      await harness.settle()
    }
    if (body.querySelector('[data-timeline-index="1"]')!.attributes.get('aria-expanded') !== 'true') await press(1)
    assert.deepEqual(said(), [['1', '+5 −1']])
    await press(2)
    assert.deepEqual(said(), [['2', '+7']])
    await press(3)
    assert.deepEqual(said(), [], 'a list cut short has no total')
    await press(1)
    await press(1)
    assert.deepEqual(said(), [], 'a closed row says nothing its history did not load')
  })
})

test('the Render menu sets every preference with no step open', async () => {
  await withGitPanel([tileRepo(tileAlpha, [])], {
    width: 1000, panelState: { layout: 'repos', repo: tileAlpha }, commits: [tileMain],
  }, async ({ harness, body, persisted }) => {
    const open = body.querySelector('.vcs-timeline-row[aria-expanded="true"]')
    if (open !== null) harness.mouseClick(open)
    await harness.settle()
    assert.ok(body.querySelector('.vcs-detail') === null)
    harness.mouseClick(body.querySelector('[aria-label="detail.render"]')!)
    await harness.settle()
    const names = ['mergeStaging', 'wholeFile', 'split', 'wrap', 'cursorInView', 'diffStyle']
    const before = names.map(name => persisted()[name])
    for (const id of ['staging', 'whole', 'split', 'wrap', 'cursor']) harness.mouseClick(body.querySelector(`[data-render-option="${id}"]`)!)
    harness.mouseClick(body.querySelector('[data-diff-style="lines"]')!)
    await harness.settle()
    assert.deepEqual(before, [true, false, false, true, true, 'auto'])
    assert.deepEqual(names.map(name => persisted()[name]), [false, true, true, false, false, 'lines'])
  })
})

test('a timeline row opens its changes below itself, and closes them again', async () => {
  const commits = [tileMain, tileTopic, tileLoose]
  const file = { path: 'a.js', status: 'M', added: 1, deleted: 0 }
  await withGitPanel([tileRepo(tileAlpha, [])], {
    width: 1000, panelState: { layout: 'repos', repo: tileAlpha }, commits,
    read: ({ pathname, searchParams }) => pathname === '/api/vcs.commit'
      ? { commit: { sha: searchParams.get('sha'), parents: [], refs: [], author: 'Ada', authorTime: 0, committer: 'Ada', committerTime: 0, subject: searchParams.get('sha'), message: '', files: [file] } }
      : {},
  }, async ({ harness, body, persisted }) => {
    const row = (index: any) => body.querySelector(`[data-timeline-index="${index}"]`)
    const open = () => body.querySelectorAll('.vcs-timeline-row').filter(item => item.attributes.get('aria-expanded') === 'true')
      .map(item => item.dataset.timelineIndex)
    const step = () => body.querySelector('.vcs-timeline')!.querySelector('.vcs-timeline-step')
    const active = () => harness.document.activeElement
    const press = async (key: any, target = active()) => { harness.keyDown(target, key); await harness.settle() }
    const click = async (target: FakeElement | null, extra?: Record<string, any>) => { harness.mouseClick(target!, extra); await harness.settle() }

    assert.deepEqual([open(), body.querySelectorAll('.vcs-timeline-step').length], [['1'], 1], 'the first selection starts open')
    assert.ok(step()!.querySelector('[data-row-key="commit|a.js"]') != null)
    assert.equal(step()!.querySelector('.vcs-node-title')!.props.hidden, true, 'the row already says the title')
    // The open row's second line lies beside its button and still acts as the row.
    await click(body.querySelector('.vcs-timeline-meta-open'))
    assert.deepEqual([open(), active() === row(1)], [[], true])
    await click(row(1))
    await click(row(2))
    assert.deepEqual([open(), body.querySelectorAll('.vcs-timeline-step').length], [['2'], 1], 'one step is open at a time')
    // Rejected: the second click of a double click does not close what the first one opened.
    await click(row(2), { detail: 2 })
    assert.deepEqual(open(), ['2'])
    await click(row(2))
    assert.deepEqual([open(), step()], [[], null])
    assert.equal(row(2)!.attributes.get('aria-current'), 'true', 'a closed row stays selected')
    assert.equal(persisted().expanded, false)

    // Moving keeps the timeline closed or open; Enter opens and enters.
    await press('k')
    assert.deepEqual([active(), open()], [row(1), []])
    await press('Enter')
    assert.deepEqual([active().dataset.rowKey, open(), persisted().expanded], ['commit|a.js', ['1'], true])
    await press('Escape')
    assert.deepEqual([active(), open()], [row(1), ['1']], 'the tree returns to its row')
    await press('j')
    assert.deepEqual([active(), open()], [row(2), ['2']])

    // One more step back closes the row, and the next one leaves the timeline.
    await press('ArrowLeft')
    assert.deepEqual([active(), open()], [row(2), []])
    await press('ArrowLeft')
    assert.equal(active().dataset.overviewKey, `repo:${tileAlpha}`)
  })
})

test('rows keep their place on screen while steps open, close, and grow around them', async () => {
  await withHarness(async harness => {
    const { Timeline, ROW_HEIGHT } = await loadClientModule('src/react/history/Timeline.tsx', harness)
    const { OPEN_ROW_EXTRA } = await loadClientModule('src/react/history/rows.ts', harness)
    const row = (index: any) => ({ kind: 'commit', node: `c${index}`, commit: { sha: `c${index}`, parents: [], refs: [], author: 'Ada', authorTime: 0, subject: `c-${index}` } })
    let rows = Array.from({ length: 40 }, (_, index) => row(index))
    const render = (open: any) => harness.mount(harness.react.createElement(Timeline, {
      rows, layout: { paths: [], links: [], dots: rows.map((_, y) => ({ center: { x: 10, y: y + 0.5 }, color: 0, type: 'default' })) },
      selectedRow: open, selection: rows[open].node,
      step: { row: open, content: harness.react.createElement('p'), facts: null, onClose() {} },
      onSelectRow() {}, onMove() {}, onOpen() {}, t, locale: 'en-US',
      loading: false, loadingMore: false, error: null, hasMore: false, truncated: false, onLoadMore() {}, onRetry() {},
    }))
    render(2)
    await harness.settle()
    const scroll = harness.document.body.querySelector('.vcs-timeline-scroll')
    scroll!.clientHeight = ROW_HEIGHT * 12
    const grow = (height: any) => {
      scroll!.querySelector('.vcs-timeline-step-body')!.offsetHeight = height
      for (const observer of harness.resizes) (observer.callback as any)()
    }
    grow(400)

    // Pressing row 6 closes the step above it, so the list scrolls up by that step and its row's second line.
    scroll!.scrollByUser(500)
    render(6)
    assert.equal(scroll!.scrollTop, 500 - 400 - OPEN_ROW_EXTRA, 'the pressed row stays under the pointer')

    // A step that grows below the first visible row moves nothing; one above it does.
    grow(700)
    assert.equal(scroll!.scrollTop, 500 - 400 - OPEN_ROW_EXTRA)
    scroll!.scrollByUser(ROW_HEIGHT * 10 + 700)
    grow(500)
    assert.equal(scroll!.scrollTop, ROW_HEIGHT * 10 + 500)

    // New commits arrive above: the reader keeps the place, unless the list was at its top.
    rows = [row(100), row(101), ...rows]
    render(8)
    assert.equal(scroll!.scrollTop, ROW_HEIGHT * 12 + 500)
    scroll!.scrollByUser(0)
    rows = [row(102), ...rows]
    render(9)
    assert.equal(scroll!.scrollTop, 0)
  })
})

test('overview opens the stash itself; row menu and Apply/Branch dialogs keep their keyboard and check state', async () => {
  await withHarness({ width: 1600 }, async harness => {
  const scopeId = 'stash-panel'
  let stored = JSON.stringify({ repo: tileAlpha, layout: 'repos' })
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: { getItem: () => stored, setItem: (_key: any, value: any) => { stored = value } }, configurable: true,
  })
  const stash = {
    sha: tileLoose, base: tileMain, selector: 'stash@{0}', branch: 'main', message: 'Saved changes',
    time: 1_700_000_000, index: 'a'.repeat(40), untracked: null,
  }
  const repo = tileRepo(tileAlpha, [tilePointer(stash.selector, stash.sha, {
    kind: 'stash', onto: stash.base, subject: stash.message, unique: 1,
  })])
  const checks: any[] = []
  const writes: any[] = []
  let stashReads = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const query = new URL(url, 'http://127.0.0.1')
    const commit = { sha: tileMain, refs: [], parents: [], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'The base', files: [] }
    if (init?.method === 'POST') {
      writes.push(JSON.parse(init.body as string))
      return Response.json({})
    }
    switch (query.pathname) {
      case '/api/vcs.repositories':
        return Response.json({ cwd: '/fixture', repositories: [{ ...repo, capabilities: GIT_CAPABILITIES, enclosing: true }] })
      case '/api/vcs.overview': return overviewResponse([repo])
      case '/api/vcs.status': return Response.json({
        defaultNode: tileMain, repo: { path: tileAlpha }, capabilities: GIT_CAPABILITIES, vcs: 'git',
        branch: { name: 'main', oid: tileMain }, groups: {}, total: 0, stageHistory: { undo: null, redo: null },
      })
      case '/api/vcs.log': return Response.json({ commits: [commit], stashes: [stash], stashesTruncated: false, nextSkip: null })
      case '/api/vcs.commit': return Response.json({ commit })
      case '/api/vcs.stash':
        stashReads += 1
        assert.equal(query.searchParams.get('sha'), stash.sha)
        return Response.json({ stash: { ...stash, staged: 1, files: [{ path: 'work.txt', status: 'M' }] } })
      case '/api/vcs.stash-check': {
        const { promise, resolve } = Promise.withResolvers<any>()
        checks.push({ mode: query.searchParams.get('mode'), index: query.searchParams.get('index'), signal: init!.signal, resolve })
        return promise
      }
      default: return Response.json({})
    }
  }) as typeof fetch
  try {
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US' }))
    await harness.settle()
    const body = harness.document.body
    const pointer = () => body.querySelector('.vcs-overview-pointer[data-kind="stash"]')
    const row = () => body.querySelector('.vcs-stash-row')
    const menu = () => body.querySelector('.vcs-ref-ops[data-ref-kind="stash"]')
    const modal = () => body.querySelector('.vcs-stash-dialog')
    const check = () => modal()!.querySelector('.vcs-stash-check')
    const submit = () => modal()!.querySelector('[type="submit"]')

    assert.ok(pointer())
    harness.mouseClick(pointer()!)
    await harness.settle()
    assert.equal(JSON.parse(stored).node, 'stash:' + stash.sha)
    assert.equal(pointer()!.props['aria-current'], true)
    assert.equal(row()!.props['aria-current'], 'true')
    assert.equal(stashReads, 1)
    assert.ok(body.querySelector('[data-row-key="stash|work.txt"]'))
    assert.equal(body.querySelector('.vcs-tree')!.attributes.has('data-gutter'), false)

    row()!.focus()
    assert.equal(harness.keyDown(row()!, 'F10', { shiftKey: true }).prevented, true)
    await harness.settle()
    const items = menu()!.querySelectorAll('[role="menuitem"]')
    assert.deepEqual(items.map(textOf), ['stash.apply', 'stash.branch', 'stash.drop'])
    assert.ok(items[2].classList.contains('vcs-ref-ops-danger'))
    assert.ok(harness.document.activeElement === items[0])
    harness.keyClick(items[0])
    await harness.settle()
    assert.equal(textOf(harness.document.activeElement), 'branch.cancel')
    assert.equal(check()!.dataset.state, 'checking')
    assert.equal(submit()!.props['aria-disabled'], true)
    modal()!.props.onSubmit({ preventDefault() {} })
    assert.deepEqual<any>(writes, [])
    assert.equal(checks[0].mode, 'apply')
    assert.equal(checks[0].index, '1')

    const restoreIndex = modal()!.querySelector('[type="checkbox"]')
    assert.equal(restoreIndex!.props.checked, true)
    restoreIndex!.props.onChange({ currentTarget: { checked: false } })
    await harness.settle()
    assert.equal(checks[0].signal.aborted, true)
    assert.equal(checks[1].index, '0')
    const paths = Array.from({ length: 8 }, (_, i) => 'paths/file-' + i)
    checks[1].resolve(Response.json({ head: tileTopic, baseIsHead: false, block: { reason: 'conflict', paths, pathsTruncated: false } }))
    // Even if the cancelled transport resolves later, its green result cannot win.
    checks[0].resolve(Response.json({ head: tileMain, baseIsHead: true, block: null }))
    await harness.settle()
    assert.equal(check()!.dataset.state, 'blocked')
    const displayedPaths = check()!.querySelector('.vcs-stash-paths')!.children
    assert.equal(displayedPaths.length, 6)
    assert.equal((displayedPaths[0] as FakeElement)!.props.title, paths[0])
    assert.equal(submit()!.props['aria-disabled'], true)
    assert.match(textOf(modal()), /stash\.applyMerge/u)
    const shortcut = modal()!.querySelectorAll('[type="button"]').find(button => textOf(button) === 'stash.branch')
    assert.ok(shortcut)
    harness.mouseClick(shortcut!)
    await harness.settle()
    assert.equal(harness.document.activeElement.props.id, 'vcs-stash-branch')
    assert.equal(checks[2].mode, 'branch')
    checks[2].resolve(Response.json({ head: tileTopic, baseIsHead: false, block: null }))
    await harness.settle()
    const name = modal()!.querySelector('[id="vcs-stash-branch"]')
    name!.props.onChange({ currentTarget: { value: 'bad..name' } })
    assert.equal(submit()!.props['aria-disabled'], true)
    name!.props.onChange({ currentTarget: { value: 'recover/test' } })
    assert.equal(submit()!.props['aria-disabled'], undefined)
    harness.keyDown(harness.document.activeElement, 'Escape')
    await harness.settle()
    assert.ok(modal() == null)
    assert.ok(harness.document.activeElement === row())
    assert.deepEqual<any>(writes, [])
  } finally {
    for (const check of checks) check.resolve(Response.json({}))
  }
  })
})

const activityCommit = (repo: string, sha: string, subject: string, time: number, parents: string[] = []) => ({
  kind: 'commit', repo, time,
  commit: { sha, subject, author: 'Ada', authorTime: time * 1000, refs: [{ kind: 'branch', name: 'main' }], parents },
})

test('the overview pins All repositories through filtering and hands off the activity cursor with Enter', async () => {
  const alpha = tileRepo(tileAlpha, [tilePointer('topic', tileTopic, { unique: 2 })])
  const beta = tileRepo(tileBeta, [])
  const first = activityCommit(tileAlpha, tileMain, 'alpha at midnight', 1_700_000_003)
  const older = activityCommit(tileBeta, tileTopic, 'beta previous day', first.time - 86_400)
  await withGitPanel([alpha, beta], {
    width: 1450, panelState: { layout: 'repos' },
    activity: () => ({ entries: [first, older], next: null, failures: [] }),
  }, async ({ harness, body, discovery, persisted, reads, writes }) => {
    const q = (selector: any) => body.querySelector(selector)
    const all = () => q('[data-all-repositories]')
    assert.equal(all(), q('.vcs-overview-list')!.children[0])
    assert.equal(all()!.attributes.has('aria-expanded'), false)
    assert.equal(all()!.attributes.has('aria-current'), false)
    assert.equal(q(`[data-overview-key="repo:${tileAlpha}"]`)!.attributes.get('aria-current'), 'true')
    q('[aria-label="overview.searchLabel"]')!.props.onChange({ target: { value: 'does not match any repository' } })
    await harness.settle()
    harness.mouseClick(q('.vcs-state-chip')!)
    assert.equal(all(), q('.vcs-overview-list')!.children[0], 'neither search nor state filtering hides the aggregate row')

    all()!.focus()
    assert.equal(harness.keyDown(all()!, 'Enter').prevented, true)
    await harness.settle()
    const timeline = () => q('.vcs-timeline[data-scope="all"]')
    assert.ok(timeline())
    assert.ok(timeline()!.querySelector('.vcs-timeline-rows')!.querySelector('.vcs-graph'))
    assert.equal(textOf(q('.vcs-repo-title')), 'all.title')
    assert.match(q('.vcs-repo-title')!.attributes.get('title')!, /all.count/)
    assert.equal(q('.vcs-checkout-button'), null)
    assert.equal(q('.vcs-activity-read-only')!.attributes.get('title'), 'all.readOnly')
    assert.equal(all()!.attributes.get('aria-current'), 'true')
    assert.equal(persisted().repo, tileAlpha, 'aggregate selection keeps the last single repository')
    assert.equal(persisted().timelineScope, 'all')
    assert.equal(reads.activity[0].get('limit'), '200')
    assert.equal(reads.activity[0].has('until'), false)
    let selected = timeline()!.querySelector('[aria-current="true"]')
    assert.ok(harness.document.activeElement === selected)
    assert.equal(harness.keyDown(selected!, 'ArrowDown').prevented, true)
    await harness.settle()
    selected = timeline()!.querySelector('[aria-current="true"]')
    assert.match(textOf(selected), /beta previous day/)
    assert.equal(selected!.dataset.timelineIndex, '3', 'the second date heading is not a keyboard stop')
    harness.keyDown(selected!, 'ArrowLeft')
    assert.ok(harness.document.activeElement === selected, 'left closes the open row first')
    harness.keyDown(selected!, 'ArrowLeft')
    assert.ok(harness.document.activeElement === all())

    // Clearing the search and state filter lets the previous repository show again.
    q('[aria-label="overview.searchLabel"]')!.props.onChange({ target: { value: '' } })
    await harness.settle()
    harness.mouseClick(q('.vcs-state-chip')!)
    await harness.settle()
    const sameRepo = q(`[data-overview-key="repo:${tileAlpha}"]`)
    assert.ok(sameRepo)
    assert.equal(sameRepo!.attributes.has('aria-current'), false)
    harness.mouseClick(sameRepo!)
    await harness.settle()
    assert.equal(persisted().timelineScope, 'repository', 'clicking the preserved repo still exits aggregate scope')
    assert.equal(sameRepo!.attributes.get('aria-current'), 'true')
    assert.equal(all()!.attributes.has('aria-current'), false)

    harness.mouseClick(all()!)
    await harness.settle()
    assert.match(textOf(timeline()!.querySelector('[aria-current="true"]')), /beta previous day/)
    discovery.repositories = [alpha]
    clickHistoryRefresh(harness, body)
    await harness.settle()
    assert.equal(persisted().timelineScope, 'repository')
    assert.equal(all(), null)
    assert.equal(timeline(), null)
    assert.deepEqual<any>(writes, [])
  })
})

test('activity toggles keep selection, parent links expand the right activity, and reveal opens commits and stashes in their repository', async () => {
  const bsha = '4'.repeat(40)
  const saved = {
    sha: '5'.repeat(40), base: tileMain, index: '6'.repeat(40), untracked: null,
    selector: 'stash@{0}', branch: 'main', message: 'Save work', time: 1_700_000_300,
  }
  const alpha = tileRepo(tileAlpha, [])
  const beta = tileRepo(tileBeta, [tilePointer(saved.selector, saved.sha, { kind: 'stash', onto: saved.base, subject: saved.message })])
  const start = 1_700_000_000
  const newCommit = activityCommit(tileAlpha, tileTopic, 'Read parent', start + 5000, [tileLoose, bsha])
  const burst = activityCommit(tileAlpha, tileMain, 'Burst newest', start + 1800)
  const earlier = activityCommit(tileAlpha, tileLoose, 'Earlier file', start + 1500)
  const older = activityCommit(tileBeta, bsha, 'Older page', start - 86_400)
  const stash = { kind: 'stash', repo: tileBeta, time: saved.time, stash: saved }
  const file = { path: 'file.txt', status: 'M', added: 1, deleted: 1, binary: false }
  const activityResponses = {
    first: { entries: [newCommit, burst, earlier, stash], next: stash.time - 1, failures: [] },
    older: { entries: [older], next: null, failures: [] },
  }
  const details: any[] = []
  await withGitPanel([alpha, beta], {
    width: 1450, panelState: { layout: 'repos', ref: 'HEAD' }, stashes: new Map([[tileBeta, [saved]]]),
    activity: params => params.has('until') ? activityResponses.older : activityResponses.first,
    read({ pathname, searchParams }) {
      if (pathname === '/api/vcs.commit') {
        const sha = searchParams.get('sha')
        const source = [newCommit, burst, earlier, older].find(entry => entry.commit.sha === sha)?.commit
        details.push([searchParams.get('repo'), sha])
        return { commit: source === undefined ? undefined
          : { ...source, files: [file], committer: 'Ada', committerTime: source.authorTime, message: '' } }
      }
      if (pathname === '/api/vcs.stash') return { stash: { ...saved, files: [file], staged: 0 } }
      if (pathname === '/api/vcs.diff') return { kind: 'text', path: file.path, before: true, after: true, hunks: [] }
      return {}
    },
  }, async ({ harness, body, reads, persisted, writes, current }) => {
    const q = (selector: any) => body.querySelector(selector)
    const selected = () => q('.vcs-activity-row[aria-current="true"]')
    const button = () => q('.vcs-activity-open')
    const toggle = () => q('.vcs-activity-toggle')
    const enter = async () => { harness.mouseClick(q('[data-all-repositories]')!); await harness.settle() }
    await enter()
    const initial = persisted().activitySelected
    assert.match(initial, new RegExp(tileTopic))
    assert.deepEqual(details.at(-1), [tileAlpha, tileTopic])
    assert.ok(q('.vcs-ref-button') === null, 'aggregate ref badges never open menus')
    assert.equal(q('.vcs-stash-save'), null)
    harness.keyDown(selected()!, 'ContextMenu')
    await harness.settle()
    const preview = q('[data-ref-kind="preview"]')
    assert.ok(preview)
    assert.equal(preview!.querySelectorAll('[data-ops-item]').length, 2)
    assert.ok(preview!.querySelector('[data-preview="locate"]'))
    harness.keyDown(preview!, 'Escape')
    await harness.settle()
    assert.ok(harness.document.activeElement === selected())

    harness.mouseClick(toggle()!)
    await harness.settle()
    assert.equal(persisted().activitySelected, initial, 'clicking the toggle does not select the activity')
    assert.equal(harness.document.activeElement.dataset.kind, 'burst')
    assert.ok(q('.vcs-activity-row[data-kind="child"]'))
    harness.keyDown(harness.document.activeElement, 'ArrowDown')
    await harness.settle()
    assert.equal(selected()!.dataset.kind, 'child')
    harness.keyDown(selected()!, ' ')
    await harness.settle()
    assert.equal(selected()!.dataset.kind, 'burst')
    assert.equal(q('.vcs-activity-row[data-kind="child"]'), null)

    harness.keyDown(selected()!, 'Home')
    await harness.settle()
    harness.mouseClick(toggle()!)
    await harness.settle()
    harness.mouseClick(q('.vcs-activity-row[data-kind="child"]')!)
    await harness.settle()
    assert.equal(selected()!.dataset.kind, 'child')
    assert.ok(details.some(([repo, sha]) => repo === tileAlpha && sha === tileLoose))
    assert.equal(textOf(q('.vcs-node-title')), 'Earlier file')
    const fileHead = q('[data-row-key="commit|file.txt"]')
    harness.mouseClick(fileHead!)
    await harness.settle()
    assert.notEqual(q('.vcs-tree-file[data-open]'), null)
    assert.deepEqual(persisted().folds, {}, 'activity diff toggles never enter repository storage')

    harness.keyDown(selected()!, 'o')
    await harness.settle()
    assert.equal(persisted().timelineScope, 'repository')
    assert.equal(persisted().node, tileLoose)
    assert.equal(persisted().ref, 'all')
    assert.equal(harness.document.activeElement.attributes.get('aria-current'), 'true')
    await enter()
    assert.equal(selected()!.dataset.kind, 'child')
    assert.notEqual(q('.vcs-tree-file[data-open]'), null, 'return restores reading state for the activity row')
    harness.mouseClick(q('.vcs-load-more')!)
    await harness.settle()
    assert.equal(reads.activity.at(-1)!.get('until'), String(stash.time - 1))
    assert.ok(body.querySelectorAll('.vcs-activity-row').find(row => textOf(row).includes('Older page')))
    const beforeTiles = reads.activity.length
    harness.keyDown(selected()!, 't')
    await harness.settle()
    assert.equal(persisted().timelineScope, 'all')
    assert.equal(current(), undefined, 'tiled activity carries no current repository column')
    assert.equal(reads.activity.length, beforeTiles)
    harness.keyDown(q('.vcs-root')!, 't')
    await harness.settle()
    assert.equal(selected()!.dataset.kind, 'child')
    assert.equal(reads.activity.at(-1)!.has('until'), false)
    assert.ok(body.querySelectorAll('.vcs-activity-row').some(row => textOf(row).includes('Older page')),
      're-entering splices the new first page onto already loaded older rows')
    clickHistoryRefresh(harness, body)
    await harness.settle()
    assert.ok(!body.querySelectorAll('.vcs-activity-row').some(row => textOf(row).includes('Older page')),
      'manual refresh resets to the first page')

    const stashRow = body.querySelectorAll('.vcs-activity-row').find(row => textOf(row).includes('Save work'))
    harness.mouseClick(stashRow!)
    await harness.settle()
    assert.match(button()!.attributes.get('title')!, /beta/)
    assert.equal(selected()!.querySelector('[data-kind="stash"]')!.tagName, 'SPAN')
    harness.mouseClick(button()!)
    await harness.settle()
    assert.equal(persisted().timelineScope, 'repository')
    assert.equal(persisted().repo, tileBeta)
    assert.equal(persisted().node, `stash:${saved.sha}`)
    assert.ok(q('.vcs-stash-row[aria-current="true"]'))
    await enter()
    const pointer = q('.vcs-overview-pointer[data-kind="stash"]')
    assert.equal(pointer!.attributes.get('aria-current'), 'true')
    harness.mouseClick(pointer!)
    await harness.settle()
    assert.equal(persisted().timelineScope, 'repository')
    assert.equal(persisted().node, `stash:${saved.sha}`, 'the overview pointer and activity reveal land at the same node')
    assert.deepEqual<any>(writes, [])
  })
})

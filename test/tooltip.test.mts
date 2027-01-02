import test from 'node:test'
import assert from 'node:assert/strict'

import { loadClientModule, t, withHarness } from './.helpers/keyboard-harness.mts'
import type { Harness } from './.helpers/keyboard-harness.mts'

interface HostTooltipProps {
  label?: string
  shortcutKeys?: string[]
  side?: string
  align?: string
  delayMs?: number
  focusDelayMs?: number
  disabled?: boolean
  portal?: boolean
  onlyWhenClipped?: boolean
  maxWidth?: number
  children: unknown
}

const testGlobals = globalThis as Record<string, unknown>

/** Install a recording host Tooltip primitive on `globalThis.__ATELIER_TEST_PRIMITIVES__` for the duration of `run`. */
async function withHostTooltip(harness: Harness, run: () => Promise<void> | void) {
  const previous = testGlobals.__ATELIER_TEST_PRIMITIVES__
  const HostTooltip = ({ label, shortcutKeys, side, align, delayMs, focusDelayMs, disabled, portal, onlyWhenClipped, maxWidth, children }: HostTooltipProps) =>
    harness.react.cloneElement(children, {
      'data-host-tip-label': label,
      'data-host-tip-side': side,
      'data-host-tip-align': align,
      'data-host-tip-delay': delayMs === undefined ? undefined : String(delayMs),
      'data-host-tip-focus-delay': focusDelayMs === undefined ? undefined : String(focusDelayMs),
      'data-host-tip-disabled': disabled ? 'true' : 'false',
      'data-host-tip-portal': portal ? 'true' : 'false',
      'data-host-tip-clipped': onlyWhenClipped ? 'true' : 'false',
      'data-host-tip-max': maxWidth === undefined ? undefined : String(maxWidth),
      'data-host-tip-keys': shortcutKeys?.length ? shortcutKeys.join('+') : undefined,
    })
  testGlobals.__ATELIER_TEST_PRIMITIVES__ = { Tooltip: HostTooltip }
  try {
    await run()
  } finally {
    if (previous === undefined) delete testGlobals.__ATELIER_TEST_PRIMITIVES__
    else testGlobals.__ATELIER_TEST_PRIMITIVES__ = previous
  }
}

test('Tooltip primitive delegates to host Tooltip without native title and falls back to title when absent', async () => {
  await withHarness(async harness => {
    const { Tooltip, hasHostTooltip } = await loadClientModule('src/react/primitives.ts', harness)
    const { react, document } = harness

    // Fallback mode: attaches native title when label is non-empty, omits otherwise.
    assert.equal(hasHostTooltip(), false)
    harness.mount(react.createElement('div', null,
      react.createElement(Tooltip, { label: 'Copy hash', side: 'bottom' }, react.createElement('button', { id: 'a' }, 'a')),
      react.createElement(Tooltip, { label: undefined, side: 'bottom' }, react.createElement('button', { id: 'b' }, 'b')),
    ))
    assert.equal(document.body.querySelector('[id="a"]')!.attributes.get('title'), 'Copy hash')
    assert.equal(document.body.querySelector('[id="b"]')!.attributes.get('title'), undefined)

    // Host mode: wraps in host Tooltip with portal=true, sets no native title, and keeps anchor mounted when disabled/empty.
    await withHostTooltip(harness, async () => {
      assert.equal(hasHostTooltip(testGlobals.__ATELIER_TEST_PRIMITIVES__), true)
      harness.mount(react.createElement('div', null,
        react.createElement(Tooltip, { label: 'Copy hash', shortcutKeys: ['C'], side: 'top', align: 'end', onlyWhenClipped: true },
          react.createElement('button', { id: 'c' }, 'c')),
        react.createElement(Tooltip, { label: '', side: 'bottom' },
          react.createElement('button', { id: 'd' }, 'd')),
      ))
      const c = document.body.querySelector('[id="c"]')!
      assert.equal(c.attributes.get('title'), undefined, 'no native title when host Tooltip is active')
      assert.equal(c.attributes.get('data-host-tip-label'), 'Copy hash')
      assert.equal(c.attributes.get('data-host-tip-side'), 'top')
      assert.equal(c.attributes.get('data-host-tip-align'), 'end')
      assert.equal(c.attributes.get('data-host-tip-portal'), 'true')
      assert.equal(c.attributes.get('data-host-tip-clipped'), 'true')
      assert.equal(c.attributes.get('data-host-tip-keys'), 'C')
      assert.equal(c.attributes.get('data-host-tip-disabled'), 'false')

      const d = document.body.querySelector('[id="d"]')!
      assert.equal(d.attributes.get('title'), undefined)
      assert.equal(d.attributes.get('data-host-tip-disabled'), 'true', 'empty label suppresses bubble without remounting')
    })
  })
})

test('Tooltip primitive shows only on hover: keyboard focus never raises the host bubble', async () => {
  await withHarness(async harness => {
    const { Tooltip, TOOLTIP_FOCUS_DELAY_NEVER_MS } = await loadClientModule('src/react/primitives.ts', harness)
    const { react, document } = harness

    // The focus timer outlasts any session yet stays within the 32-bit range browsers honour;
    // one millisecond more wraps to an immediate timer and would raise the bubble on focus.
    assert.equal(TOOLTIP_FOCUS_DELAY_NEVER_MS, 2 ** 31 - 1)

    await withHostTooltip(harness, async () => {
      harness.mount(react.createElement('div', null,
        react.createElement(Tooltip, { label: 'Default hover' }, react.createElement('button', { id: 'hover-default' }, 'a')),
        react.createElement(Tooltip, { label: 'Slow hover', delayMs: 450 }, react.createElement('button', { id: 'hover-slow' }, 'b')),
        // A caller cannot opt keyboard focus back in: the wrapper no longer accepts a focus delay.
        react.createElement(Tooltip, { label: 'Focus request', focusDelayMs: 0 }, react.createElement('button', { id: 'focus-request' }, 'c')),
      ))
      const never = String(TOOLTIP_FOCUS_DELAY_NEVER_MS)
      const hoverDefault = document.body.querySelector('[id="hover-default"]')!
      assert.equal(hoverDefault.attributes.get('data-host-tip-delay'), '250', 'hover keeps a default delay')
      assert.equal(hoverDefault.attributes.get('data-host-tip-focus-delay'), never)
      const hoverSlow = document.body.querySelector('[id="hover-slow"]')!
      assert.equal(hoverSlow.attributes.get('data-host-tip-delay'), '450')
      assert.equal(hoverSlow.attributes.get('data-host-tip-focus-delay'), never)
      const focusRequest = document.body.querySelector('[id="focus-request"]')!
      assert.equal(focusRequest.attributes.get('data-host-tip-focus-delay'), never, 'focusDelayMs is ignored')
      assert.equal(focusRequest.attributes.get('data-host-tip-disabled'), 'false', 'hover still shows the label')
    })
  })
})

test('HistoryHeader delegates tooltips to host primitive, suppresses open picker tooltip, and sets no native titles', async () => {
  await withHarness(async harness => {
    const { HistoryHeader } = await loadClientModule('src/react/HistoryHeader.tsx', harness)
    const { LayoutMenu } = await loadClientModule('src/react/LayoutMenu.tsx', harness)
    const { react, document } = harness

    await withHostTooltip(harness, async () => {
      harness.mount(react.createElement(HistoryHeader, {
        repository: { path: '/project/sub', name: 'sub' },
        cwd: '/project',
        status: {
          branch: { name: 'main', oid: 'aaa', detached: false, unborn: false, upstream: 'origin/main', ahead: 1, behind: 0 },
          worktree: { path: '/project/sub', name: 'sub' },
          changed: 0, staged: 0, unstaged: 0, untracked: 0,
        },
        capabilities: {
          branches: true,
          branchSwitch: true,
          branchOps: true,
          sync: true,
          worktrees: true,
          ranges: [{ value: 'all', label: 'history.all', title: 'history.allTitle' }],
        },
        worktrees: [
          { path: '/project/sub', name: 'sub', branch: 'main', head: 'aaa', primary: true },
          { path: '/project/sub-wt', name: 'sub-wt', branch: 'feat', head: 'bbb', primary: false },
        ],
        checkedPaths: ['/project/sub'],
        refMode: 'all',
        branches: [{ name: 'main', current: true }],
        branchesStatus: 'ready',
        refreshing: false,
        onRefresh: () => {},
        folded: [{ id: 'repos', label: 'project', detail: '/project' }],
        onLoadBranches: () => {},
        onSwitchBranch: () => {},
        onBranchActions: () => {},
        onSync: () => {},
        onSyncMenu: () => {},
        onToggleWorktree: () => {},
        onCreateWorktree: () => {},
        onWorktreeActions: () => {},
        onRefMode: () => {},
        t,
      }))

      // No button in the header carries a raw HTML title when host Tooltip is active.
      const buttons = document.body.querySelectorAll('[type="button"]')
      assert.deepEqual(buttons.map(button => button.props.className.split(' ').at(-1)),
        ['vcs-checkout-button', 'vcs-sync', 'vcs-history-more'])
      for (const button of buttons) {
        assert.equal(button.attributes.get('title'), undefined, `unexpected native title on ${button.props.className}`)
      }

      // The folded Repositories column is a name with its path in the tooltip, not a button.
      const context = document.body.querySelector('.vcs-column-context-name')!
      assert.equal(context.tagName, 'SPAN')
      assert.equal(context.attributes.get('data-host-tip-label'), '/project')
      assert.equal(context.attributes.get('data-host-tip-side'), 'bottom')
      const title = document.body.querySelector('.vcs-repo-title')!
      assert.equal(title.attributes.get('data-host-tip-label'), 'sub')

      // Opening the checkout menu disables its trigger tooltip so it cannot overlap the menu.
      const checkoutBtn = document.body.querySelector('.vcs-checkout-button')!
      assert.equal(checkoutBtn.attributes.get('data-host-tip-disabled'), 'false')
      checkoutBtn.props.onClick({ detail: 1 })
      await harness.settle()
      assert.equal(document.body.querySelector('.vcs-checkout-button')!.attributes.get('data-host-tip-disabled'), 'true')

      // Opening the history overflow menu disables its trigger tooltip and carries no native titles.
      const moreBtn = document.body.querySelector('.vcs-history-more')!
      assert.equal(moreBtn.attributes.get('data-host-tip-disabled'), 'false')
      moreBtn.props.onClick()
      await harness.settle()
      assert.equal(document.body.querySelector('.vcs-history-more')!.attributes.get('data-host-tip-disabled'), 'true')
      const refreshItem = document.body.querySelector('[aria-label="top.refresh"]')!
      assert.equal(refreshItem.attributes.get('title'), undefined)
      assert.equal(refreshItem.attributes.get('data-host-tip-label'), 'top.refresh')

      // The layout menu delegates its trigger and jump tooltips to host Tooltip without native titles.
      harness.mount(react.createElement(LayoutMenu, {
        layout: 'history', width: 1200, onLayout: () => {},
        jump: { direction: 'down-right', label: 'Open in session', title: 'Open in session (Chat)', onJump: () => {} },
        t,
      }))
      const layoutBtn = document.body.querySelector('.vcs-layout-button')!
      assert.equal(layoutBtn.attributes.get('title'), undefined)
      assert.equal(layoutBtn.attributes.get('data-host-tip-label'), 'layout.menu · layout.history')
      assert.equal(layoutBtn.attributes.get('data-host-tip-align'), 'end')
      layoutBtn.props.onClick()
      await harness.settle()
      assert.equal(document.body.querySelector('.vcs-layout-button')!.attributes.get('data-host-tip-disabled'), 'true')
      const jumpItem = document.body.querySelector('.vcs-view-jump')!
      assert.equal(jumpItem.attributes.get('title'), undefined)
      assert.equal(jumpItem.attributes.get('data-host-tip-label'), 'Open in session (Chat)')
    })
  })
})

test('RenderMenu suppresses trigger tooltip while open and StageHistoryButton explains itself only on hover', async () => {
  await withHarness(async harness => {
    const { RenderMenu } = await loadClientModule('src/react/detail/RenderMenu.tsx', harness)
    const { DetailPane } = await loadClientModule('src/react/detail/DetailPane.tsx', harness)
    const { createCodeFrame } = await loadClientModule('src/react/detail/CodeFrame.tsx', harness)
    const { react, document } = harness

    await withHostTooltip(harness, async () => {
      harness.mount(react.createElement(RenderMenu, {
        t,
        options: [
          { id: 'split', label: 'Split', checked: false, description: 'Too narrow', onToggle: () => {} },
        ],
        diffStyle: 'auto',
        sideBySide: false,
        onDiffStyle: () => {},
      }))
      const trigger = document.body.querySelector('.vcs-render-menu')!.querySelector('[type="button"]')!
      assert.equal(trigger.attributes.get('title'), undefined)
      assert.equal(trigger.attributes.get('data-host-tip-disabled'), 'false')
      trigger.props.onClick()
      await harness.settle()
      assert.equal(document.body.querySelector('.vcs-render-menu')!.querySelector('[type="button"]')!.attributes.get('data-host-tip-disabled'), 'true')
      const opt = document.body.querySelector('[data-render-option="split"]')!
      assert.equal(opt.attributes.get('title'), undefined)
      assert.equal(opt.attributes.get('data-host-tip-label'), 'Too narrow')
    })

    const detailProps = {
      repo: '/project',
      node: 'worktree:/project',
      worktree: { id: 'worktree:/project', path: '/project', label: 'Working tree', refLabel: 'main' },
      status: {
        branch: { name: 'main', oid: 'aaa', detached: false, unborn: false },
        changed: 1, staged: 1, unstaged: 0, untracked: 0, files: [],
        stageHistory: { undo: { id: 'u1', direction: 'stage', path: 'a.ts', fileCount: 1 }, redo: null },
      },
      statusState: 'ready',
      statusError: null,
      capabilities: { staging: true, stashOps: true, contentRead: true },
      onStageHistory: () => {},
      onSaveStash: () => {},
      api: {},
      dirChildren: {},
      loadingDirs: {},
      dirs: {},
      collapsed: {},
      onToggleDir: () => {},
      folds: {},
      onToggleFold: () => {},
      onSetFolds: () => {},
      context: {},
      onSetContext: () => {},
      display: { split: false, wrap: true, diffStyle: 'auto', wholeFile: false, cursorInView: true },
      onToggleWrap: () => {},
      revision: { status: 'idle', detail: null, truncated: false, error: null },
      cache: new Map(),
      detailCache: new Map(),
      control: { current: null },
      onReading: () => {},
      frame: createCodeFrame(),
      t,
    }

    // Fallback mode explains the target through the native hover `title`, with no focus-shown preview.
    harness.mount(react.createElement(DetailPane, detailProps))
    assert.ok(document.body.querySelector('.vcs-stage-history-preview') == null, 'no focus-shown preview')
    assert.match(document.body.querySelector('[data-stage-history="undo"]')!.attributes.get('title')!, /stage\.undoTarget/u)

    // Host Tooltip mode carries the same text in the hover-only host bubble.
    await withHostTooltip(harness, async () => {
      harness.mount(react.createElement(DetailPane, detailProps))
      assert.ok(document.body.querySelector('.vcs-stage-history-preview') == null, 'no focus-shown preview')
      const undo = document.body.querySelector('[data-stage-history="undo"]')!
      assert.equal(undo.attributes.get('title'), undefined)
      assert.match(undo.attributes.get('data-host-tip-label')!, /stage\.undoTarget/u)
    })
  })
})

test('FileDiff stamps data-vcs-tip without native title on per-line stage buttons under host Tooltip', async () => {
  await withHarness(async harness => {
    const { FileDiff } = await loadClientModule('src/react/diff/FileDiff.ts', harness)
    const { react, document } = harness
    const diff = {
      kind: 'text',
      path: 'demo.ts',
      lineStaging: true,
      fingerprint: 'fp-1',
      hunks: [{
        oldStart: 1, oldCount: 1, newStart: 1, newCount: 1,
        header: '@@ -1,1 +1,1 @@',
        lines: ['-old()', '+new()'],
      }],
    }
    const baseProps = {
      state: diff,
      split: false,
      wrap: true, diffStyle: 'auto',
      retry: () => {},
      onStageLines: async () => true,
      stageScope: 'unstaged',
      stageDisabled: false,
      t,
    }

    // Fallback mode keeps native title on line-stage button and hunk button.
    harness.mount(react.createElement(FileDiff, baseProps))
    const fallbackLineBtn = document.body.querySelector('.vcs-diff-line-stage')!
    assert.ok(fallbackLineBtn.attributes.get('title'))
    assert.equal(fallbackLineBtn.attributes.get('data-vcs-tip'), undefined)

    // Host Tooltip mode switches line-stage buttons to delegated data-vcs-tip and hunk buttons to host Tooltip.
    await withHostTooltip(harness, async () => {
      harness.mount(react.createElement(FileDiff, baseProps))
      const lineBtn = document.body.querySelector('.vcs-diff-line-stage')!
      assert.equal(lineBtn.attributes.get('title'), undefined)
      assert.ok(lineBtn.attributes.get('data-vcs-tip'))
      const hunkBtn = document.body.querySelector('.vcs-diff-hunk-btn')!
      assert.equal(hunkBtn.attributes.get('title'), undefined)
      assert.ok(hunkBtn.attributes.get('data-host-tip-label'))
    })
  })
})

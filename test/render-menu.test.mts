import test from 'node:test'
import assert from 'node:assert/strict'

import { loadClientModule, t, withHarness, type FakeElement } from './.helpers/keyboard-harness.mts'

const OPTION_IDS = ['staging', 'whole', 'split', 'wrap', 'cursor']

/** The DSH icon each option draws through the host, when the host provides it. */
const HOST_ICON: Record<string, string> = {
  staging: 'IconLayersOutlineRegular',
  split: 'IconCompareSplitOutlineRegular',
  wrap: 'IconWrapLinesOutlineRegular',
}

const globals = globalThis as { __ATELIER_TEST_PRIMITIVES__?: Record<string, unknown> }

/** Install `primitives` on `globalThis.__ATELIER_TEST_PRIMITIVES__` for the duration of `run`. */
async function withPrimitives(primitives: Record<string, unknown>, run: () => Promise<void>) {
  const previous = globals.__ATELIER_TEST_PRIMITIVES__
  globals.__ATELIER_TEST_PRIMITIVES__ = primitives
  try {
    await run()
  } finally {
    if (previous === undefined) delete globals.__ATELIER_TEST_PRIMITIVES__
    else globals.__ATELIER_TEST_PRIMITIVES__ = previous
  }
}

/** A host icon component that records its name, size and class on the SVG it draws. */
function hostIcon(react: { createElement: (...args: any[]) => unknown }, name: string) {
  return ({ size, className }: { size?: number; className?: string }) =>
    react.createElement('svg', { 'data-host-icon': name, 'data-size': size, className })
}

/** Mount the Render menu with every option, `wrap` checked, and open it. */
async function openMenu(harness: any, rewritten: Record<string, unknown> | null = {}) {
  const { RenderMenu } = await loadClientModule('src/react/detail/RenderMenu.tsx', harness)
  harness.mount(harness.react.createElement(RenderMenu, {
    t,
    options: OPTION_IDS.map(id => ({ id, label: id, checked: id === 'wrap', onToggle: () => {} })),
    rewritten: rewritten === null ? undefined : { diffStyle: 'auto', sideBySide: false, onDiffStyle: () => {}, ...rewritten },
  }))
  harness.document.body.querySelector('.vcs-render-menu').querySelector('[type="button"]').props.onClick()
  await harness.settle()
  return (id: string) => harness.document.body.querySelector(`[data-render-option="${id}"]`)
}

/** The SVG children of one menu item, in order. */
function icons(item: FakeElement) {
  return item.children.filter((child): child is FakeElement => typeof child === 'object' && child !== null && child.tagName === 'SVG')
}

test('every Render option leads with a panel icon when the host draws none', async () => {
  await withHarness(async harness => {
    await withPrimitives({}, async () => {
      const option = await openMenu(harness)
      for (const id of OPTION_IDS) {
        const item = option(id)
        assert.equal(item.children[0]?.tagName, 'SVG', `${id} starts with its icon`)
        assert.ok(item.children[0].classList.contains('vcs-icon'))
        assert.equal(item.children[0].attributes.get('data-host-icon'), undefined)
        assert.equal(icons(item).length, id === 'wrap' ? 2 : 1, 'only the checked option adds the check mark')
      }
    })
  })
})

test('Render options draw DSH product icons from the host and keep the panel icons for the rest', async () => {
  await withHarness(async harness => {
    const primitives = Object.fromEntries(Object.values(HOST_ICON).map(name => [name, hostIcon(harness.react as { createElement: (...args: any[]) => unknown }, name)]))
    await withPrimitives(primitives, async () => {
      const option = await openMenu(harness)
      for (const id of OPTION_IDS) {
        const leading = option(id).children[0]
        assert.equal(leading.attributes.get('data-host-icon'), HOST_ICON[id], `${id} draws ${HOST_ICON[id] ?? 'a panel icon'}`)
        if (HOST_ICON[id] === undefined) continue
        assert.equal(leading.attributes.get('data-size'), '16')
        assert.ok(leading.classList.contains('vcs-icon'), 'the host icon takes the menu icon size')
      }
    })
  })
})

test('a host icon member that is not a component falls back to the panel copy', async () => {
  await withHarness(async harness => {
    await withPrimitives({
      IconLayersOutlineRegular: null,
      IconCompareSplitOutlineRegular: 'compare-split-outline',
      IconWrapLinesOutlineRegular: { symbol: 'dsw-icon-wrap-lines-outline-regular' },
    }, async () => {
      const option = await openMenu(harness)
      for (const id of Object.keys(HOST_ICON)) {
        const leading = option(id).children[0]
        assert.equal(leading.tagName, 'SVG')
        assert.equal(leading.attributes.get('data-host-icon'), undefined, `${id} keeps its local artwork`)
        assert.ok(leading.children.length > 0, `${id} draws the copied artwork`)
      }
    })
  })
})

test('the Render menu offers the style of rewritten lines as one choice of three', async () => {
  await withHarness(async harness => {
    const chosen: string[] = []
    const open = async (props: Record<string, unknown>) => {
      await openMenu(harness, { onDiffStyle: (style: string) => { chosen.push(style) }, ...props })
      return harness.document.body.querySelectorAll('[role="menuitemradio"]')
    }
    const read = (items: FakeElement[], name: string) => items.map(item => item.attributes.get(name))
    const items = await open({ diffStyle: 'lines' })
    assert.deepEqual(read(items, 'data-diff-style'), ['auto', 'lines', 'inline'])
    assert.deepEqual(read(items, 'aria-checked'), ['false', 'true', 'false'])
    assert.deepEqual(read(items, 'aria-description'), ['diff.rewrittenAutoHint', undefined, undefined])

    // The arrow keys walk from the checkboxes into the group; a choice keeps the menu open.
    harness.keyDown(harness.document.activeElement, 'ArrowUp')
    assert.ok(harness.document.activeElement === items[2])
    harness.mouseClick(items[2])
    await harness.settle()
    assert.deepEqual(chosen, ['inline'])
    assert.equal(harness.document.body.querySelectorAll('[role="menuitemradio"]').length, 3)

    // Side by side, every item says that it waits for one column.
    harness.unmount()
    assert.deepEqual(read(await open({ sideBySide: true }), 'aria-description'),
      ['diff.rewrittenAutoHint\ndiff.rewrittenSplit', 'diff.rewrittenSplit', 'diff.rewrittenSplit'])

    // The file layer shows no diff, so it offers no such choice.
    harness.unmount()
    assert.ok((await openMenu(harness, null))('wrap'))
    assert.equal(harness.document.body.querySelectorAll('[role="menuitemradio"]').length, 0)
  })
})

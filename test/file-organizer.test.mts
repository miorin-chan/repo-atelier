/**
 * Organizing working-tree files from the file layer's tree in the fake DOM:
 * the commands reach the Host, and drafts, the opened file, and its reading
 * line follow each step and its undo.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import { fakeHost, withPanel } from './.helpers/file-layer.mts'
import { fakeStorage, textOf } from './.helpers/keyboard-harness.mts'
import type { FakeElement } from './.helpers/keyboard-harness.mts'

const UNDO = { metaKey: true }

function storedDraft(path: string) {
  const storage = fakeStorage()
  const key = `vcs-draft:${JSON.stringify(['/repo', path])}`
  const draft = { file: { path, text: '', version: 'v1', lineEnding: 'lf' }, text: 'destination draft' }
  storage.setItem(key, JSON.stringify(draft))
  return { storage, key, draft }
}

test('a new file is typed where the cursor is, opens in its text, and undo takes it back unless it holds edits', async () => {
  const host = fakeHost()
  const { actions, state } = host
  await withPanel(host, { scopeId: 'organize-create' }, async ({ harness, pane, treeRow, current, active, click, press, type, step, nameField, openCard, button }) => {
    await openCard('merged|src/a.js')
    await click(pane()!.querySelector('[aria-label="file.newFile"]'))
    assert.ok(active() === nameField(), 'the field has the keyboard')
    // Rejected: a taken name, and one that is no path, keep the field for another.
    await type('b.js')
    await press('Enter')
    assert.equal(textOf(step()), 'error.fileExists:{"path":"src/b.js"}')
    await type('../up.js')
    await press('Enter')
    assert.equal(textOf(step()), 'file.nameInvalid')
    assert.equal(actions.length, 1)
    await type('new.js')
    await press('Enter')
    assert.deepEqual(actions.at(-1), { action: 'create', path: 'src/new.js' })
    assert.equal(pane()!.getAttribute('aria-label'), 'src/new.js')
    assert.ok(active() === current()!.options.parent)
    assert.ok(treeRow('src/new.js') && !nameField())
    assert.match(textOf(step()), /^file\.did\.created:.*new\.js.*file\.undo/u)

    current()!.replace('typed\n')
    harness.document.activeElement = treeRow('src/new.js')!
    await press('z', UNDO)
    assert.equal(textOf(step()), 'file.undoDraft:{"path":"src/new.js"}')
    assert.ok('src/new.js' in state.disk)
    await click(button('file.revert'))
    harness.document.activeElement = treeRow('src/new.js')!
    await press('z', UNDO)
    assert.ok(!('src/new.js' in state.disk) && !treeRow('src/new.js'))
    assert.match(textOf(pane()), /file\.pick/u)

    // Esc leaves everything as it was.
    const sent = actions.length
    await press('Home')
    await click(pane()!.querySelector('[aria-label="file.newFolder"]'))
    await type('themes')
    await press('Escape')
    assert.ok(pane() && !nameField())
    assert.equal(actions.length, sent)
    await click(pane()!.querySelector('[aria-label="file.newFolder"]'))
    await type('themes')
    await press('Enter')
    assert.deepEqual(actions.at(-1), { action: 'create', path: 'src/themes/' })
    assert.equal(active().dataset.treePath, 'src/themes/', 'an empty folder is listed, though it changes no status')
    await press('z', UNDO)
    assert.ok(!treeRow('src/themes/'))
    assert.equal(active().dataset.treePath, 'src/a.js', 'the keyboard goes on to the next row')
  })
})

test('a rename takes the opened file, its draft, and its line along, and undo brings them back', async () => {
  const host = fakeHost()
  const { actions } = host
  await withPanel(host, { scopeId: 'organize-move' }, async ({ harness, pane, treeRow, current, press, type, step, nameField, openCard, arrive }) => {
    await openCard('merged|src/a.js')
    current()!.replace('mine\n')
    current()!.at = 3
    await arrive()
    harness.document.activeElement = treeRow('src/')!
    await press('Home')
    await press('F2')
    assert.equal(nameField()!.props.value, 'src')
    await type('lib/code')
    await press('Enter')
    assert.deepEqual(actions, [{ action: 'move', moves: [{ from: 'src/', to: 'lib/code/' }] }])
    assert.match(textOf(step()), /file\.did\.renamed:.*"to":"lib\/code"/u, 'a new directory is part of the new name')
    const isAt = (path: string) => {
      assert.equal(pane()!.getAttribute('aria-label'), path)
      assert.deepEqual([current()!.text(), current()!.at], ['mine\n', 3])
      assert.ok(treeRow(path)!.querySelector('.vcs-draft-dot'))
    }
    isAt('lib/code/a.js')
    assert.equal(harness.document.activeElement.dataset.treePath, 'lib/code/')
    await press('z', UNDO)
    assert.deepEqual((actions as any[]).at(-1).undo.moves, [{ from: 'lib/code/', to: 'src/' }])
    isAt('src/a.js')

    // Rejected: the name it has asks nothing.
    const sent = actions.length
    await press('F2')
    await press('Enter')
    assert.ok(!nameField())
    assert.equal(actions.length, sent)
  })
})

test('a draft anywhere under the new directory blocks a rename before the Host sees it, even without a source draft', async () => {
  const host = fakeHost()
  const { storage, key, draft } = storedDraft('lib/code/other.js')
  await withPanel(host, { scopeId: 'organize-draft-tree', storage }, async ({ harness, treeRow, press, type, step, openCard }) => {
    await openCard('merged|src/a.js')
    harness.document.activeElement = treeRow('src/')!
    await press('Home')
    await press('F2')
    await type('lib/code')
    await press('Enter')
    assert.deepEqual(host.actions, [])
    assert.ok('src/a.js' in host.state.disk)
    assert.equal(textOf(step()), 'file.moveDraft:{"path":"lib/code/other.js"}file.viewDraft')
    await type('lib/code-2')
    await press('Enter')
    assert.ok('lib/code-2/a.js' in host.state.disk)
    assert.deepEqual(JSON.parse(storage.getItem(key)!), draft)
  })
})

test('a blocked rename can open and copy a restored draft with no file on disk', async t => {
  const host = fakeHost()
  const { storage, key } = storedDraft('src/missing.js')
  const clipboard: string[] = []
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { clipboard: { writeText: async (text: string) => { clipboard.push(text) } } },
  })
  t.after(() => {
    if (saved === undefined) delete (globalThis as Record<string, unknown>).navigator
    else Object.defineProperty(globalThis, 'navigator', saved)
  })
  await withPanel(host, { scopeId: 'organize-missing-draft', storage }, async ({
    harness, treeRow, current, press, click, type, nameField, notice, button, pane, openCard, arrive,
  }) => {
    await openCard('merged|src/a.js')
    current()!.replace('source draft')
    const rename = async () => {
      harness.document.activeElement = treeRow('src/a.js')!
      await press('F2')
      await type('src/missing.js')
      await press('Enter')
    }
    await rename()
    assert.deepEqual(host.actions, [])
    assert.ok(button('file.viewDraft'))
    // Leaving the rename field must not unmount the button before its click.
    const field = nameField()!
    button('file.viewDraft')!.focus()
    field.props.onBlur({ currentTarget: field })
    await arrive()
    await click(button('file.viewDraft'))
    assert.equal(current()!.text(), 'destination draft')
    assert.match(textOf(notice()), /file\.gone/u)
    assert.ok(!button('file.revert'), 'there is no disk version to revert to')
    assert.equal(button('file.save')!.getAttribute('aria-disabled'), 'true')
    await press('s', { metaKey: true })
    assert.deepEqual(host.saves, [])
    await click(pane()!.querySelector('[aria-label="browse.copy"]'))
    assert.deepEqual(clipboard, ['destination draft'])
    await click(button('file.discard'))
    assert.equal(storage.getItem(key), null)
    await click(treeRow('src/a.js'))
    assert.equal(current()!.text(), 'source draft')
    await rename()
    assert.equal(host.actions.length, 1)
    assert.ok('src/missing.js' in host.state.disk)
    assert.equal(current()!.text(), 'source draft')
  })
})

test('a draft at the old path blocks undo without spending the step or overwriting either draft', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'organize-draft-undo' }, async ({ harness, treeRow, current, click, press, type, step, button, openCard, touched }) => {
    await openCard('merged|src/a.js')
    current()!.replace('source draft')
    harness.document.activeElement = treeRow('src/a.js')!
    await press('F2')
    await type('src/moved.js')
    await press('Enter')
    host.state.disk['src/a.js'] = ['another file', 2]
    await touched()
    await click(treeRow('src/a.js'))
    current()!.replace('another draft')
    delete host.state.disk['src/a.js']
    harness.document.activeElement = treeRow('src/a.js')!
    await press('z', UNDO)
    assert.equal(host.actions.length, 1)
    assert.ok('src/moved.js' in host.state.disk && !('src/a.js' in host.state.disk))
    assert.equal(textOf(step()), 'file.moveDraft:{"path":"src/a.js"}file.viewDraft')
    assert.equal(current()!.text(), 'another draft')
    await click(button('file.revert'))
    await click(treeRow('src/moved.js'))
    harness.document.activeElement = treeRow('src/moved.js')!
    await press('z', UNDO)
    assert.equal(host.actions.at(-1).action, 'undo')
    assert.equal(current()!.text(), 'source draft')
  })
})

test('a new destination draft while the Host moves a file leaves both drafts at their original paths', async () => {
  const host = fakeHost()
  const { fetchImpl } = host
  let editDestination!: () => void
  host.fetchImpl = async (url, init) => {
    const answer = await fetchImpl(url, init)
    const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
    if (target.includes('/api/vcs.files') && JSON.parse(String(init?.body)).action === 'move') editDestination()
    return answer
  }
  await withPanel(host, { scopeId: 'organize-draft-race' }, async ({ harness, treeRow, current, click, press, type, step, openCard }) => {
    await openCard('merged|src/a.js')
    current()!.replace('source draft')
    await click(treeRow('src/b.js'))
    delete host.state.disk['src/b.js']
    editDestination = () => current()!.replace('new destination draft')
    harness.document.activeElement = treeRow('src/b.js')!
    await press('ArrowUp')
    await press('F2')
    await type('src/b.js')
    await press('Enter')
    assert.ok('src/b.js' in host.state.disk && !('src/a.js' in host.state.disk))
    assert.equal(current()!.text(), 'new destination draft')
    assert.match(textOf(step()), /^file\.moveDraftKept:\{"path":"src\/b\.js"\}file\.viewDraftfile\.undo/u)
    harness.document.activeElement = treeRow('src/b.js')!
    await press('z', UNDO)
    assert.ok('src/a.js' in host.state.disk && !('src/b.js' in host.state.disk))
    assert.equal(current()!.text(), 'new destination draft')
    await click(treeRow('src/a.js'))
    assert.equal(current()!.text(), 'source draft')
  })
})

test('a deletion asks about unsaved and unrecorded content, and undo restores the draft and the opened file', async () => {
  const host = fakeHost({ unrecorded: ['src/deep/x.js'] })
  const { actions, state } = host
  await withPanel(host, { scopeId: 'organize-delete' }, async ({ harness, body, pane, treeRow, current, active, click, press, openCard, arrive }) => {
    const dialog = () => body.querySelector('[role="dialog"]')
    const asks = () => actions.filter(action => action.action === 'delete').map(action => action.ask)
    await openCard('merged|README.md')
    // Recorded and saved: no question.
    harness.document.activeElement = treeRow('README.md')!
    await press('Delete')
    assert.ok(!dialog() && !('README.md' in state.disk))
    assert.match(textOf(pane()), /file\.pick/u)
    await press('z', UNDO)
    assert.equal(pane()!.getAttribute('aria-label'), 'README.md')

    await click(treeRow('src/'))
    await click(treeRow('src/a.js'))
    current()!.replace('mine\n')
    await arrive()
    harness.document.activeElement = treeRow('src/')!
    await press('Home')
    await press('Delete')
    assert.match(textOf(dialog()), /file\.deleteUnrecorded.*src\/deep\/x\.js.*file\.deleteDrafts/u)
    await press('Escape')
    assert.ok(!dialog() && pane() && 'src/a.js' in state.disk, 'Esc only answers the question')
    assert.equal(active().dataset.treePath, 'src/')
    await press('Delete')
    dialog()!.props.onSubmit({ preventDefault() {} })
    await arrive()
    assert.deepEqual(asks(), ['unrecorded', 'always', 'always', 'never'])
    assert.ok(!dialog() && !('src/a.js' in state.disk))
    assert.equal(active().dataset.treePath, 'README.md')
    await press('z', UNDO)
    assert.equal(pane()!.getAttribute('aria-label'), 'src/a.js')
    assert.equal(current()!.text(), 'mine\n')
  })
})

function drag(element: FakeElement, name: string, dataTransfer: { types: string[]; setData: (type: string) => void }) {
  let prevented = false
  const event = { dataTransfer, target: element, currentTarget: element, relatedTarget: null, preventDefault() { prevented = true }, stopPropagation() {} }
  element.props[name](event)
  return prevented
}

const transfer = (types: string[]) => ({ types, setData(type: string) { types.push(type) } })

test('a draft at the second drop destination blocks the entire batch', async () => {
  const host = fakeHost()
  const { storage } = storedDraft('src/deep/b.js')
  await withPanel(host, { scopeId: 'organize-draft-drag', storage }, async ({ harness, treeRow, openCard, arrive, step }) => {
    await openCard('merged|src/a.js')
    harness.mouseClick(treeRow('src/b.js')!, { metaKey: true })
    await arrive()
    const data = transfer([])
    drag(treeRow('src/b.js')!, 'onDragStart', data)
    drag(treeRow('src/deep/')!, 'onDrop', data)
    await arrive()
    assert.equal(textOf(step()), 'file.moveDraft:{"path":"src/deep/b.js"}file.viewDraft')
    assert.deepEqual(host.actions, [])
    assert.ok('src/a.js' in host.state.disk && 'src/b.js' in host.state.disk)
  })
})

test('chosen rows are dragged onto a folder together, and a closed folder opens under a resting drag', async () => {
  const host = fakeHost()
  const { actions } = host
  await withPanel(host, { scopeId: 'organize-drag' }, async ({ harness, body, pane, treeRow, click, press, openCard, arrive, step }) => {
    await openCard('merged|src/a.js')
    harness.mouseClick(treeRow('src/b.js')!, { metaKey: true })
    await arrive()
    assert.deepEqual(pane()!.querySelectorAll('[data-picked]').map(row => row.dataset.treePath), ['src/a.js', 'src/b.js'])
    assert.equal(pane()!.getAttribute('aria-label'), 'src/a.js', 'choosing opens nothing')

    // Rejected: a drag from elsewhere, and a drop where the rows already are.
    assert.equal(drag(treeRow('src/deep/')!, 'onDragOver', transfer(['Files'])), false)
    const data = transfer([])
    drag(treeRow('src/b.js')!, 'onDragStart', data)
    assert.equal(drag(treeRow('src/')!, 'onDragOver', data), false)
    assert.equal(drag(treeRow('src/deep/')!, 'onDragOver', data), true)
    await new Promise(resolve => { setTimeout(resolve, 620) })
    await arrive()
    assert.equal(treeRow('src/deep/')!.getAttribute('aria-expanded'), 'true')
    drag(treeRow('src/deep/x.js')!, 'onDrop', data)
    await arrive()
    assert.deepEqual(actions, [{ action: 'move', moves: [{ from: 'src/a.js', to: 'src/deep/a.js' }, { from: 'src/b.js', to: 'src/deep/b.js' }] }])
    assert.match(textOf(step()), /^file\.did\.movedMany\.other:/u)
    assert.equal(pane()!.getAttribute('aria-label'), 'src/deep/a.js')

    // The menu acts on the row it opened on, and on the chosen rows only from one of them.
    treeRow('src/deep/x.js')!.props.onContextMenu({ clientX: 5, clientY: 5, preventDefault() {}, stopPropagation() {} })
    await arrive()
    const item = (action: string) => body.querySelector(`[data-file-action="${action}"]`)
    assert.ok(item('newFile') && item('rename'))
    await click(item('delete'))
    assert.deepEqual((actions as any[]).at(-1).paths, ['src/deep/x.js'])
    await press('F10', { shiftKey: true })
    assert.ok(item('delete'), 'the keyboard opens the same menu')
  })
})

test('a refused step stays undoable only while it could still work', async () => {
  const host = fakeHost()
  const { actions, state } = host
  await withPanel(host, { scopeId: 'organize-refused' }, async ({ harness, treeRow, press, step, openCard }) => {
    await openCard('merged|src/a.js')
    harness.document.activeElement = treeRow('README.md')!
    for (const path of ['src/b.js', 'README.md']) {
      harness.document.activeElement = treeRow(path)!
      await press(path === 'README.md' ? 'End' : 'ArrowUp')
      if (path === 'src/b.js') await press('ArrowDown')
      await press('Delete')
    }
    assert.equal(actions.length, 2)
    // Something took the name: the step waits until it is free again.
    state.refuseAction = ['file-exists', 'README.md']
    await press('z', UNDO)
    assert.equal(textOf(step()), 'error.fileExists:{"path":"README.md"}')
    state.refuseAction = ['file-undo-stale', 'README.md']
    await press('z', UNDO)
    // That one is spent, so the step before it is next.
    state.refuseAction = null
    await press('z', UNDO)
    const ids = actions.filter(action => action.action === 'undo').map(action => action.undo.id)
    assert.deepEqual([ids[0] === ids[1], ids[1] === ids[2]], [true, false])
    assert.deepEqual(['src/b.js' in state.disk, 'README.md' in state.disk], [true, false])
    const sent = actions.length
    await press('z', UNDO)
    assert.equal(actions.length, sent, 'nothing is left to undo')
  })
})

test('a key acts on the row that has the focus, however the focus got there', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'organize-focus' }, async ({ harness, treeRow, press, openCard, arrive }) => {
    await openCard('merged|src/a.js')
    // A screen reader focuses a row without a click or a key.
    const row = treeRow('README.md')!
    harness.document.activeElement = row
    row.parentElement!.props.onFocus({ target: row })
    await arrive()
    await press('Delete')
    assert.deepEqual(host.actions.map(action => action.paths), [['README.md']])
  })
})

test('files of a version in history cannot be organized', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'organize-read-only' }, async ({ harness, body, pane, treeRow, select, press, openCard, nameField }) => {
    await openCard('merged|src/a.js')
    await select('second')
    assert.ok(!pane()!.querySelector('.vcs-finder-create'))
    assert.equal(treeRow('src/a.js')!.props.draggable, undefined)
    harness.document.activeElement = treeRow('src/a.js')!
    const keys: Array<[string, Record<string, unknown>?]> = [['F2'], ['Delete'], ['F10', { shiftKey: true }], ['z', UNDO]]
    for (const [key, extra] of keys) await press(key, extra)
    assert.ok(!nameField() && !body.querySelector('[role="menu"]'))
    assert.deepEqual(host.actions, [])
  })
})

test('ignored files are listed on request, where the backend can tell them', async () => {
  const cases: Array<[string, Record<string, unknown> | undefined, boolean]> = [
    ['git', undefined, true],
    ['jj', { ...JUJUTSU_CAPABILITIES, workingCopy: 'index' }, false],
  ]
  for (const [name, capabilities, offered] of cases) {
    const host = fakeHost({ ignored: ['build/out.js'], ...capabilities === undefined ? {} : { capabilities } })
    await withPanel(host, { scopeId: `organize-ignored-${name}` }, async ({ pane, treeRow, press, click, head }) => {
      await click(head('merged|src/a.js') ?? head('unstaged|src/a.js'))
      await press('f')
      await click(pane()!.querySelector('.vcs-render-menu')!.querySelector('[type="button"]'))
      const option = pane()!.querySelector('[data-render-option="ignored"]')
      assert.equal(option !== null, offered, name)
      assert.ok(!treeRow('build/'))
      if (!offered) return
      await click(option)
      assert.equal(treeRow('build/')!.getAttribute('data-ignored'), '')
      assert.equal(treeRow('src/')!.getAttribute('data-ignored'), null)
    })
  }
})

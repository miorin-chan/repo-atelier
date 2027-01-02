/**
 * The file layer in the fake DOM: it opens over the whole history at the line
 * being read, finds any file of the version, stays open when the revision
 * changes, and edits the working tree in place.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { fakeHost, withPanel } from './.helpers/file-layer.mts'
import { textOf } from './.helpers/keyboard-harness.mts'

test('f opens the file at the line being read, and Esc returns to that line', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-open' }, async ({ body, head, pane, card, treeRow, current, click, press, active }) => {
    assert.ok(!pane())
    await click(head('merged|src/a.js'))
    const line = card('merged|src/a.js')!.querySelector('[data-diff-line="add"]')
    await click(line)
    await press('f')
    assert.equal(pane()!.getAttribute('aria-label'), 'src/a.js')
    assert.deepEqual([current()!.text(), current()!.options.readOnly, current()!.at], ['one\ntwo\nthree\n', false, 2])
    assert.deepEqual([[...current()!.options.marks.changed]], [[2]], 'the lines this step changed are marked')
    assert.ok(active() === current()!.options.parent, 'the text has the keyboard')
    const frame = body.querySelector('.vcs-code-frame')!
    const covered = frame.querySelector('.vcs-code-frame-base')!
    assert.deepEqual([...frame.children], [covered, pane()], 'the file takes the whole frame')
    assert.ok(covered.querySelector('.vcs-repo-title') != null && covered.querySelector('.vcs-timeline') != null)
    assert.equal(covered.props.inert, true, 'the history below takes no input')
    assert.equal(treeRow('src/a.js')!.getAttribute('aria-selected'), 'true', 'the tree opened as far as the file')

    // Rejected: Esc closes an open find bar first.
    current()!.finding = true
    await press('Escape')
    assert.ok(pane())
    await press('Escape')
    assert.ok(!pane())
    assert.equal(covered.props.inert, false)
    assert.ok(active() === line, 'the cursor is where it was')
  })
})

test('a card opens its file, a deleted line opens the line above it, and a deleted file cannot be opened', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-card' }, async ({ harness, pane, card, head, current, click, press, arrive, openCard }) => {
    await openCard('merged|src/a.js')
    assert.equal(pane()!.getAttribute('aria-label'), 'src/a.js')
    await press('Escape')

    await click(head('merged|README.md'))
    const deleted = card('merged|README.md')!.querySelectorAll('[data-diff-line="del"]')[1]!
    let node: typeof deleted | null = deleted
    while (node && node.props?.onDoubleClick === undefined) node = node.parentElement
    harness.document.activeElement = deleted
    node!.props.onDoubleClick({ target: deleted, currentTarget: node, button: 0, preventDefault() {}, stopPropagation() {} })
    await arrive()
    assert.deepEqual([pane()!.getAttribute('aria-label'), current()!.at], ['README.md', 1])
    await press('Escape')

    await click(head('merged|src/gone.js'))
    assert.ok(!card('merged|src/gone.js')!.querySelector('.vcs-card-open'))
    await press('f')
    assert.ok(!pane())
  })
})

test('/ opens the finder beside the cursor’s file: directories open one at a time, and a search opens a match', async () => {
  const host = fakeHost()
  const { reads } = host
  await withPanel(host, { scopeId: 'layer-find' }, async ({ head, pane, treeRow, active, current, press, click, type }) => {
    const search = (value: string) => type(value, 200)
    assert.deepEqual(reads.tree, [], 'the changes list no tree')
    await click(head('merged|README.md'))
    await press('/')
    assert.equal(active().tagName, 'INPUT')
    assert.equal(pane()!.getAttribute('aria-label'), 'README.md')
    assert.deepEqual(reads.tree, [['worktree', '']])
    assert.equal(treeRow('README.md')!.getAttribute('aria-selected'), 'true')

    // The arrow leaves the search for the tree, whose keys are the change tree's.
    await press('ArrowDown')
    assert.equal(active().dataset.treePath, 'README.md')
    await press('ArrowUp')
    await press('ArrowRight')
    assert.deepEqual(reads.tree.at(-1), ['worktree', 'src/'])
    await click(treeRow('src/b.js'))
    assert.equal(pane()!.getAttribute('aria-label'), 'src/b.js')
    assert.ok(active() !== current()!.options.parent, 'a click leaves the keyboard in the tree')

    // Rejected: spaces ask nothing.
    await press('/')
    await search('   ')
    assert.deepEqual(reads.search, [])
    await search('x.js')
    assert.deepEqual(reads.search, ['x.js'])
    // Esc clears the search before it leaves the layer.
    await press('Escape')
    assert.ok(pane() && !pane()!.querySelector('[data-match]'))
    await search('x.js')
    await press('Enter')
    assert.equal(pane()!.getAttribute('aria-label'), 'src/deep/x.js')
    assert.ok(treeRow('src/deep/x.js'), 'the directories above the match opened')
  })
})

test('a search lists names and lines, and a line opens its file there while the results stay', async () => {
  const names = Array.from({ length: 10 }, (_, at) => `src/one-${at}.js`)
  const host = fakeHost({ matches: names })
  const { reads, state } = host
  await withPanel(host, { scopeId: 'layer-content' }, async ({ harness, pane, active, current, press, click, type, select, openCard, arrive }) => {
    const lines = () => pane()!.querySelectorAll('[data-line]')
    const matches = () => pane()!.querySelectorAll('[data-match]')
    await openCard('merged|src/a.js')
    await click(pane()!.querySelector('.vcs-finder-name'))
    harness.document.activeElement = pane()!
    await press('/')
    // Rejected: one letter is in almost every line, so only names are searched.
    await type('o', 350)
    assert.deepEqual([reads.search, reads.content], [['o'], []])
    assert.deepEqual([matches().length, lines().length], [10, 0])
    await type('one', 350)
    assert.deepEqual(reads.content, [['worktree', 'one']])
    assert.deepEqual([matches().length, lines().map(line => line.dataset.line)], [8, ['src/a.js:1', 'src/a.js:3', 'src/b.js:7']])
    assert.deepEqual(lines().map(line => line.querySelectorAll('.vcs-finder-text')[0].children.filter(child => child !== null && typeof child === 'object' && child.tagName === 'MARK').map(textOf)),
      [['one'], ['one'], ['ONE']])

    await click(lines()[1])
    assert.deepEqual([pane()!.getAttribute('aria-label'), current()!.at], ['src/a.js', 3])
    const editor = current()!
    await click(lines()[0])
    assert.ok(current() === editor && editor.at === 1, 'the open file moves to the line')
    assert.equal(active().tagName, 'INPUT', 'the keyboard stays in the search')
    await press('ArrowDown')
    await press('ArrowDown')
    await press('Enter')
    assert.deepEqual([pane()!.getAttribute('aria-label'), current()!.at], ['src/b.js', 7])
    assert.ok(active() === current()!.options.parent)
    assert.equal(lines().length, 3)

    // The rest of the names is one step away.
    await click(pane()!.querySelector('[data-more]'))
    assert.equal(matches().length, 10)

    // Along the timeline the words stay, and the other version is searched.
    state.lines = []
    await select('second')
    await new Promise(resolve => { setTimeout(resolve, 350) })
    await arrive()
    assert.deepEqual(reads.content.at(-1), ['commit', 'one'])
    assert.equal(lines().length, 0)
  })
})

test('the layer stays on its file when another revision is chosen, carries the line, and returns to the file’s row', async () => {
  const host = fakeHost({ compare: { kind: 'text', path: '', hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+x', '+y'] }] } })
  await withPanel(host, { scopeId: 'layer-timeline' }, async ({ harness, pane, current, select, press, active, button, openCard }) => {
    await openCard('merged|src/a.js')
    current()!.at = 3
    await select('second')
    assert.equal(pane()!.getAttribute('aria-label'), 'src/a.js')
    assert.deepEqual([current()!.text(), current()!.options.readOnly], ['old one\nold two\n', true])
    assert.deepEqual(host.reads.compare, [['worktree', 'commit', 'src/a.js']])
    assert.equal(current()!.at, 5)
    assert.match(textOf(pane()), /file\.readOnly/u)
    assert.ok(!button('file.save'), 'history has nothing to save')
    harness.document.activeElement = pane()!
    await press('Escape')
    assert.ok(!pane())
    assert.equal(active().dataset?.rowKey, 'commit|src/a.js')
  })
})

test('a click on a change mark returns to that change', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-mark' }, async ({ harness, head, card, pane, current, click, arrive, active, openCard }) => {
    await openCard('merged|src/a.js')
    // The card is folded meanwhile; the change opens it.
    current()!.options.onShowChange(2)
    await arrive()
    assert.ok(!pane())
    assert.equal(active().getAttribute('data-diff-new'), '2')
    await click(head('merged|src/a.js'))
    if (card('merged|src/a.js')!.getAttribute('data-open') !== null) await click(head('merged|src/a.js'))
    harness.keyDown(head('merged|src/a.js')!, 'f')
    await arrive()
    current()!.options.onShowChange(2)
    await arrive()
    assert.equal(active().getAttribute('data-diff-new'), '2')
  })
})

test('an edit is a draft until it is saved, and each save starts from the last', async () => {
  const host = fakeHost()
  const { saves } = host
  await withPanel(host, { scopeId: 'layer-save' }, async ({ pane, treeRow, current, click, press, button, arrive, touched, openCard }) => {
    await openCard('merged|src/a.js')
    assert.equal(button('file.save')!.getAttribute('aria-disabled'), 'true')
    // Rejected: nothing to save.
    await press('s', { metaKey: true })
    assert.deepEqual(saves, [])

    current()!.replace('mine\n')
    await arrive()
    assert.ok(pane()!.querySelector('.vcs-draft-dot'))
    assert.equal(button('file.save')!.getAttribute('aria-disabled'), null)
    // The draft waits while other files, or the changes, are read.
    await click(treeRow('README.md'))
    await press('Escape')
    await openCard('merged|src/a.js')
    assert.equal(current()!.text(), 'mine\n')

    const editor = current()!
    assert.equal((await press('s', { metaKey: true })).prevented, true)
    assert.deepEqual(saves, [{ path: 'src/a.js', text: 'mine\n', lineEnding: 'crlf', version: 'v1' }])
    assert.ok(!pane()!.querySelector('.vcs-draft-dot'))
    assert.equal(button('file.save')!.getAttribute('aria-disabled'), 'true')
    await touched()
    assert.ok(current() === editor, 'the editor and its undo steps stay')

    // ⌘↵ saves and returns.
    editor.replace('again\n')
    await arrive()
    await press('Enter', { metaKey: true })
    assert.equal((saves as any[])[1].version, 'v2')
    assert.ok(!pane())
  })
})

test('a file that changed on disk under an edit is saved only after the reader chose', async () => {
  const host = fakeHost()
  const { saves, state } = host
  await withPanel(host, { scopeId: 'layer-conflict' }, async ({ current, click, press, button, notice, arrive, touched, openCard }) => {
    await openCard('merged|src/a.js')
    // Without an edit the text follows the disk.
    state.disk['src/a.js'] = ['theirs\n', 2]
    await touched()
    assert.equal(current()!.text(), 'theirs\n')
    assert.ok(!notice())

    current()!.replace('mine\n')
    state.disk['src/a.js'] = ['theirs too\n', 3]
    await touched()
    assert.match(textOf(notice()), /file\.changed/u)
    assert.equal(current()!.text(), 'mine\n')
    await press('s', { metaKey: true })
    assert.deepEqual(saves, [], 'nothing is written over the other text')
    await click(button('file.keepMine'))
    assert.ok(!notice())
    await press('s', { metaKey: true })
    assert.deepEqual((saves as any[]).map(save => [save.text, save.version]), [['mine\n', 'v3']])

    // A save the Host refuses reads the disk again and asks the same way.
    current()!.replace('late\n')
    state.disk['src/a.js'] = ['raced\n', 9]
    state.refuseSave = 'file-changed'
    await press('s', { metaKey: true })
    assert.match(textOf(notice()), /file\.changed/u)
    await click(button('file.compare'))
    assert.equal(current()!.comparing, 'raced\n')
    // Settling the last difference ends the comparison with what the text then holds.
    current()!.replace('merged\n')
    current()!.options.onCompared()
    await arrive()
    assert.ok(!notice())
    state.refuseSave = null
    await press('s', { metaKey: true })
    assert.deepEqual([(saves as any[]).at(-1).text, (saves as any[]).at(-1).version], ['merged\n', 'v9'])

    current()!.replace('typed\n')
    state.disk['src/a.js'] = ['newest\n', 20]
    await touched()
    await click(button('file.loadDisk'))
    assert.equal(current()!.text(), 'newest\n')
    assert.ok(!notice())
  })
})

test('a file deleted under an edit keeps the text until the reader drops it', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-gone' }, async ({ pane, current, click, press, button, notice, touched, openCard }) => {
    await openCard('merged|src/a.js')
    current()!.replace('mine\n')
    delete host.state.disk['src/a.js']
    await touched()
    assert.match(textOf(notice()), /file\.gone/u)
    assert.equal(current()!.text(), 'mine\n')
    await press('s', { metaKey: true })
    assert.deepEqual(host.saves, [])
    await click(button('file.discard'))
    assert.match(textOf(pane()), /browse\.missing/u)
  })
})

test('a file the panel cannot write says why and shows its text', async () => {
  const conflicted = fakeHost({ unstaged: [{ path: 'src/a.js', status: 'U', conflict: true }] })
  const { fileEdit: _, ...older } = GIT_CAPABILITIES
  const cases: Array<[string, ReturnType<typeof fakeHost>, string | undefined]> = [
    ['size', fakeHost({ refuseEdit: 'file-too-large' }), 'file.why.size'],
    ['format', fakeHost({ refuseEdit: 'file-not-editable' }), 'file.why.format'],
    ['conflict', conflicted, 'file.why.conflict'],
    ['read-only Host', fakeHost({ capabilities: older }), undefined],
  ]
  for (const [name, host, reason] of cases) {
    await withPanel(host, { scopeId: `layer-refused-${name}` }, async ({ head, pane, current, click, press, button }) => {
      await click(head('merged|src/a.js'))
      await press('f')
      assert.equal(current()!.options.readOnly, true, name)
      assert.equal(pane()!.querySelector('.vcs-file-access')!.getAttribute('aria-description') ?? undefined, reason, name)
      assert.ok(!button('file.save'), name)
      assert.ok(pane()!.querySelector('[aria-label="browse.copy"]'), name)
    })
  }
})

test('a narrow column shows the text or the finder, and keeps the editor behind the finder', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-narrow', width: 420 }, async ({ pane, treeRow, active, current, click, openCard }) => {
    await openCard('merged|src/a.js')
    assert.ok(!pane()!.querySelector('.vcs-finder'))
    const editor = current()!
    await click(pane()!.querySelector('.vcs-file-switch'))
    assert.ok(pane()!.querySelector('.vcs-finder'))
    assert.equal(active().dataset.treePath, 'src/a.js', 'the keyboard waited for the directories above the file')
    assert.equal(pane()!.querySelector('.vcs-file-text')!.getAttribute('data-hidden'), '')
    assert.equal(editor.destroyed, false)
    await click(treeRow('README.md'))
    assert.ok(!pane()!.querySelector('.vcs-finder'))
    assert.equal(current()!.text(), 'one\ntwo\n')
  })
})

test('a repository whose files cannot be read offers no way into them', async () => {
  const host = fakeHost({ capabilities: { ...GIT_CAPABILITIES, browse: false } })
  await withPanel(host, { scopeId: 'layer-absent' }, async ({ harness, body, head, pane, press }) => {
    assert.ok(!body.querySelector('.vcs-files-button') && !body.querySelector('.vcs-card-open'))
    for (const key of ['f', '/']) {
      harness.document.activeElement = head('merged|src/a.js')!
      await press(key)
      assert.ok(!pane(), key)
    }
  })
})

/**
 * The file layer in the fake DOM: it opens over the step's changes at the line
 * being read, finds any file of the version, stays open along the timeline,
 * and edits the working tree in place. A plain object stands in for the
 * editor, which needs a real layout.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { fakeStorage, loadClientModule, t, textOf, withHarness } from './.helpers/keyboard-harness.mts'

const HEAD = 'b'.repeat(40)
const ROOT = 'a'.repeat(40)

const entry = (path, name = path) => ({ name, path, type: path.endsWith('/') ? 'dir' : 'file' })
const LISTINGS = {
  '': [entry('src/', 'src'), entry('README.md')],
  'src/': [entry('src/deep/', 'deep'), entry('src/a.js', 'a.js'), entry('src/b.js', 'b.js')],
  'src/deep/': [entry('src/deep/x.js', 'x.js')],
}

/** A repository with a dirty working tree and two commits, served by a fake Host that records its reads and saves. */
function fakeHost(overrides = {}) {
  const reads = { tree: [], file: [], edit: [], search: [], compare: [] }
  const saves = []
  const state = {
    capabilities: GIT_CAPABILITIES,
    unstaged: [
      { path: 'README.md', status: 'M', added: 1, deleted: 1 }, { path: 'src/a.js', status: 'M', added: 1, deleted: 1 },
      { path: 'src/gone.js', status: 'D', added: 0, deleted: 2 },
    ],
    /** The files on disk: their text and version. */
    disk: { 'README.md': ['one\ntwo\n', 1], 'src/a.js': ['one\ntwo\nthree\n', 1], 'src/b.js': ['b\n', 1], 'src/deep/x.js': ['x\n', 1] },
    /** An error code the next reads or saves of a file for editing answer with. */
    refuseEdit: null,
    refuseSave: null,
    compare: { kind: 'text', path: '', hunks: [] },
    ...overrides,
  }
  const json = (body, status = 200) => ({ ok: status < 400, status, async json() { return body } })
  const refuse = code => json({ error: { code, message: 'refused' } }, 409)
  const fetchImpl = async (url, init) => {
    const query = new URL(url, 'http://127.0.0.1')
    const param = name => query.searchParams.get(name)
    const path = param('path')
    switch (query.pathname) {
      case '/api/vcs.repositories':
        return json({ cwd: '/repo', truncated: false, repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: state.capabilities }] })
      case '/api/vcs.status':
        return json({
          repo: { path: '/repo', name: 'repo' }, vcs: 'git', capabilities: state.capabilities, defaultNode: 'worktree',
          branch: { name: 'main', oid: HEAD, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
          groups: { staged: [], unstaged: state.unstaged, untracked: [] }, total: state.unstaged.length, truncated: false,
        })
      case '/api/vcs.log':
        return json({ truncated: false, nextSkip: null, commits: [HEAD, ROOT].map((sha, at) => ({
          sha, parents: at === 0 ? [ROOT] : [], refs: at === 0 ? [{ name: 'main', kind: 'branch', current: true }] : [],
          author: 'Ada', authorTime: 1_700_000_000_000 - at, subject: at === 0 ? 'second' : 'first',
        })) })
      case '/api/vcs.commit':
        return json({ truncated: false, commit: {
          sha: param('sha'), parents: [], refs: [], author: 'Ada', authorTime: 0, committer: 'Ada', committerTime: 0, subject: 's', message: '',
          files: [{ path: 'src/a.js', status: 'M', added: 1, deleted: 1 }],
        } })
      case '/api/vcs.tree': {
        reads.tree.push([param('scope'), path ?? ''])
        const entries = LISTINGS[path ?? '']
        return json({ kind: 'dir', path: path ?? '', total: entries.length, truncated: false, entries })
      }
      case '/api/vcs.tree-search':
        reads.search.push(param('query'))
        return json({ matches: ['src/deep/x.js', 'src/a.js'], scanned: 6, truncated: false })
      case '/api/vcs.file':
        reads.file.push([param('scope'), path])
        return json({ kind: 'text', path, text: 'old one\nold two\n', lines: 2, oid: 'f'.repeat(40) })
      case '/api/vcs.compare':
        reads.compare.push([param('baseScope'), param('scope'), path])
        return json({ ...state.compare, path })
      case '/api/vcs.edit': {
        if (init?.method !== 'POST') {
          reads.edit.push(path)
          if (state.refuseEdit !== null) return refuse(state.refuseEdit)
          const file = state.disk[path]
          return file === undefined ? json({ error: { code: 'not-found', message: 'gone' } }, 404)
            : json({ path, text: file[0], lineEnding: 'crlf', version: `v${file[1]}` })
        }
        const { scopeId, repo, ...body } = JSON.parse(init.body)
        saves.push(body)
        if (state.refuseSave !== null) return refuse(state.refuseSave)
        state.disk[body.path] = [body.text, (state.disk[body.path]?.[1] ?? 0) + 1]
        return json({ path: body.path, version: `v${state.disk[body.path][1]}` })
      }
      default:
        return json({
          kind: 'text', path, before: true, after: true,
          hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 2, lines: [' one', '-zwei', '-drei', '+two'] }],
        })
    }
  }
  return { reads, saves, state, fetchImpl }
}

/** An editor without a layout: it holds the text and records what it was told. */
function fakeEditors(harness) {
  const editors = []
  globalThis.__TEST_EDITOR__ = options => {
    let text = options.text
    const editor = {
      options, disk: options.text, comparing: null, at: 1, finding: false, destroyed: false,
      text: () => text,
      setDisk(disk) { editor.disk = disk },
      replace(next) {
        text = next
        options.onChange()
      },
      configure(settings) { Object.assign(options, settings) },
      compare(other) { editor.comparing = other },
      position: () => ({ line: editor.at, top: 40 }),
      showLine(line) { editor.at = line },
      focus() { harness.document.activeElement = options.parent },
      closeSearch() {
        const open = editor.finding
        editor.finding = false
        return open
      },
      destroy() { editor.destroyed = true },
    }
    editors.push(editor)
    return editor
  }
  return { editors, current: () => editors.filter(editor => !editor.destroyed).at(-1) }
}

/** Mount the panel, and hand out what the tests act on. */
async function withPanel(host, options, run) {
  const { scopeId, width = 1000, column = 0, storage = fakeStorage() } = options
  await withHarness({ width }, async harness => {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
    const sources = []
    globalThis.EventSource = class extends EventTarget {
      constructor() {
        super()
        sources.push(this)
      }
      close() {}
    }
    globalThis.fetch = host.fetchImpl
    const editors = fakeEditors(harness)
    try {
      harness.react.Component = class {}
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', focusRequest: 1 }))
      const arrive = async () => {
        for (let round = 0; round < 3; round += 1) {
          await harness.settle()
          for (const observer of harness.intersections) observer.trigger(() => true)
        }
        await harness.settle()
      }
      await arrive()
      const body = harness.document.body
      if (column > 0) {
        body.querySelector('.vcs-detail').clientWidth = column
        for (const observer of harness.resizes) observer.callback()
        await arrive()
      }
      const pane = () => body.querySelector('.vcs-file-pane')
      await run({
        harness, body, arrive, pane, ...editors,
        active: () => harness.document.activeElement,
        head: key => body.querySelectorAll('.vcs-tree-row').find(row => row.dataset?.rowKey === key),
        card: key => body.querySelector(`[data-file-key="${key}"]`),
        treeRow: path => pane().querySelector(`[data-tree-path="${path}"]`),
        button: name => pane().querySelectorAll('.vcs-button').find(element => textOf(element).startsWith(name)),
        notice: () => pane().querySelector('.vcs-file-notice'),
        /** Press a key on the element that has the keyboard. */
        async press(key, extra = {}) {
          const result = harness.keyDown(harness.document.activeElement, key, extra)
          await arrive()
          return result
        },
        async click(element) {
          harness.mouseClick(element)
          await arrive()
        },
        /** Expand one card and press its button to open the file. */
        async openCard(key) {
          const card = () => body.querySelector(`[data-file-key="${key}"]`)
          if (!card().querySelector('.vcs-card-open')) {
            harness.mouseClick(body.querySelectorAll('.vcs-tree-row').find(row => row.dataset?.rowKey === key))
            await arrive()
          }
          harness.mouseClick(card().querySelector('.vcs-card-open'))
          await arrive()
        },
        /** The timeline moves to its row for a node. */
        async select(text) {
          harness.mouseClick(body.querySelectorAll('.vcs-timeline-row').find(row => textOf(row).includes(text)))
          await arrive()
        },
        /** The Host reports that the working tree changed. */
        async touched() {
          sources.at(-1).dispatchEvent(new MessageEvent('invalidate', { data: JSON.stringify({ domains: ['working'] }) }))
          await new Promise(resolve => { setTimeout(resolve, 180) })
          await arrive()
        },
      })
    } finally {
      delete globalThis.__TEST_EDITOR__
    }
  })
}

test('f opens the file at the line being read, and Esc returns to that line', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-open' }, async ({ body, head, pane, card, treeRow, current, click, press, active }) => {
    assert.ok(!pane())
    await click(head('merged|src/a.js'))
    const line = card('merged|src/a.js').querySelector('[data-diff-line="add"]')
    await click(line)
    await press('f')
    assert.equal(pane().getAttribute('aria-label'), 'src/a.js')
    assert.deepEqual([current().text(), current().options.readOnly, current().at], ['one\ntwo\nthree\n', false, 2])
    assert.deepEqual([[...current().options.marks.changed]], [[2]], 'the lines this step changed are marked')
    assert.ok(active() === current().options.parent, 'the text has the keyboard')
    assert.equal(body.querySelector('.vcs-detail-changes').props.inert, true, 'the changes below take no input')
    assert.equal(treeRow('src/a.js').getAttribute('aria-selected'), 'true', 'the tree opened as far as the file')

    // Rejected: Esc closes an open find bar first.
    current().finding = true
    await press('Escape')
    assert.ok(pane())
    await press('Escape')
    assert.ok(!pane())
    assert.ok(active() === line, 'the cursor is where it was')
  })
})

test('a card opens its file, a deleted line opens the line above it, and a deleted file cannot be opened', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-card' }, async ({ harness, pane, card, head, current, click, press, arrive, openCard }) => {
    await openCard('merged|src/a.js')
    assert.equal(pane().getAttribute('aria-label'), 'src/a.js')
    await press('Escape')

    await click(head('merged|README.md'))
    const deleted = card('merged|README.md').querySelectorAll('[data-diff-line="del"]')[1]
    let node = deleted
    while (node.props?.onDoubleClick === undefined) node = node.parentElement
    harness.document.activeElement = deleted
    node.props.onDoubleClick({ target: deleted, currentTarget: node, button: 0, preventDefault() {}, stopPropagation() {} })
    await arrive()
    assert.deepEqual([pane().getAttribute('aria-label'), current().at], ['README.md', 1])
    await press('Escape')

    await click(head('merged|src/gone.js'))
    assert.ok(!card('merged|src/gone.js').querySelector('.vcs-card-open'))
    await press('f')
    assert.ok(!pane())
  })
})

test('/ opens the finder beside the cursor’s file: directories open one at a time, and a search opens a match', async () => {
  const host = fakeHost()
  const { reads } = host
  await withPanel(host, { scopeId: 'layer-find' }, async ({ head, pane, treeRow, active, current, press, click, arrive }) => {
    assert.deepEqual(reads.tree, [], 'the changes list no tree')
    await click(head('merged|README.md'))
    await press('/')
    assert.equal(active().tagName, 'INPUT')
    assert.equal(pane().getAttribute('aria-label'), 'README.md')
    assert.deepEqual(reads.tree, [['worktree', '']])
    assert.equal(treeRow('README.md').getAttribute('aria-selected'), 'true')

    // The arrow leaves the search for the tree, whose keys are the change tree's.
    await press('ArrowDown')
    assert.equal(active().dataset.treePath, 'README.md')
    await press('ArrowUp')
    await press('ArrowRight')
    assert.deepEqual(reads.tree.at(-1), ['worktree', 'src/'])
    await click(treeRow('src/b.js'))
    assert.equal(pane().getAttribute('aria-label'), 'src/b.js')
    assert.ok(active() !== current().options.parent, 'a click leaves the keyboard in the tree')

    const search = async value => {
      active().props.onChange({ currentTarget: { value } })
      await new Promise(resolve => { setTimeout(resolve, 200) })
      await arrive()
    }
    // Rejected: spaces ask nothing.
    await press('/')
    await search('   ')
    assert.deepEqual(reads.search, [])
    await search('x.js')
    assert.deepEqual(reads.search, ['x.js'])
    // Esc clears the search before it leaves the layer.
    await press('Escape')
    assert.ok(pane() && !pane().querySelector('[data-match]'))
    await search('x.js')
    await press('Enter')
    assert.equal(pane().getAttribute('aria-label'), 'src/deep/x.js')
    assert.ok(treeRow('src/deep/x.js'), 'the directories above the match opened')
  })
})

test('the layer stays on its file along the timeline, carries the line, and returns to the file’s row', async () => {
  const host = fakeHost({ compare: { kind: 'text', path: '', hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+x', '+y'] }] } })
  await withPanel(host, { scopeId: 'layer-timeline' }, async ({ harness, card, pane, current, select, press, click, active, button, openCard }) => {
    await openCard('merged|src/a.js')
    current().at = 3
    await select('second')
    assert.equal(pane().getAttribute('aria-label'), 'src/a.js')
    assert.deepEqual([current().text(), current().options.readOnly], ['old one\nold two\n', true])
    assert.deepEqual(host.reads.compare, [['worktree', 'commit', 'src/a.js']])
    assert.equal(current().at, 5)
    assert.match(textOf(pane()), /file\.readOnly/u)
    assert.ok(!button('file.save'), 'history has nothing to save')
    harness.document.activeElement = pane()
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
    current().options.onShowChange(2)
    await arrive()
    assert.ok(!pane())
    assert.equal(active().getAttribute('data-diff-new'), '2')
    await click(head('merged|src/a.js'))
    if (card('merged|src/a.js').getAttribute('data-open') !== null) await click(head('merged|src/a.js'))
    harness.keyDown(head('merged|src/a.js'), 'f')
    await arrive()
    current().options.onShowChange(2)
    await arrive()
    assert.equal(active().getAttribute('data-diff-new'), '2')
  })
})

test('an edit is a draft until it is saved, and each save starts from the last', async () => {
  const host = fakeHost()
  const { saves } = host
  await withPanel(host, { scopeId: 'layer-save' }, async ({ card, pane, treeRow, current, click, press, button, arrive, touched, openCard }) => {
    await openCard('merged|src/a.js')
    assert.equal(button('file.save').getAttribute('aria-disabled'), 'true')
    // Rejected: nothing to save.
    await press('s', { metaKey: true })
    assert.deepEqual(saves, [])

    current().replace('mine\n')
    await arrive()
    assert.ok(pane().querySelector('.vcs-draft-dot'))
    assert.equal(button('file.save').getAttribute('aria-disabled'), null)
    // The draft waits while other files, or the changes, are read.
    await click(treeRow('README.md'))
    await press('Escape')
    await openCard('merged|src/a.js')
    assert.equal(current().text(), 'mine\n')

    const editor = current()
    assert.equal((await press('s', { metaKey: true })).prevented, true)
    assert.deepEqual(saves, [{ path: 'src/a.js', text: 'mine\n', lineEnding: 'crlf', version: 'v1' }])
    assert.ok(!pane().querySelector('.vcs-draft-dot'))
    assert.equal(button('file.save').getAttribute('aria-disabled'), 'true')
    await touched()
    assert.ok(current() === editor, 'the editor and its undo steps stay')

    // ⌘↵ saves and returns.
    editor.replace('again\n')
    await arrive()
    await press('Enter', { metaKey: true })
    assert.equal(saves[1].version, 'v2')
    assert.ok(!pane())
  })
})

test('a file that changed on disk under an edit is saved only after the reader chose', async () => {
  const host = fakeHost()
  const { saves, state } = host
  await withPanel(host, { scopeId: 'layer-conflict' }, async ({ card, current, click, press, button, notice, arrive, touched, openCard }) => {
    await openCard('merged|src/a.js')
    // Without an edit the text follows the disk.
    state.disk['src/a.js'] = ['theirs\n', 2]
    await touched()
    assert.equal(current().text(), 'theirs\n')
    assert.ok(!notice())

    current().replace('mine\n')
    state.disk['src/a.js'] = ['theirs too\n', 3]
    await touched()
    assert.match(textOf(notice()), /file\.changed/u)
    assert.equal(current().text(), 'mine\n')
    await press('s', { metaKey: true })
    assert.deepEqual(saves, [], 'nothing is written over the other text')
    await click(button('file.keepMine'))
    assert.ok(!notice())
    await press('s', { metaKey: true })
    assert.deepEqual(saves.map(save => [save.text, save.version]), [['mine\n', 'v3']])

    // A save the Host refuses reads the disk again and asks the same way.
    current().replace('late\n')
    state.disk['src/a.js'] = ['raced\n', 9]
    state.refuseSave = 'file-changed'
    await press('s', { metaKey: true })
    assert.match(textOf(notice()), /file\.changed/u)
    await click(button('file.compare'))
    assert.equal(current().comparing, 'raced\n')
    // Settling the last difference ends the comparison with what the text then holds.
    current().replace('merged\n')
    current().options.onCompared()
    await arrive()
    assert.ok(!notice())
    state.refuseSave = null
    await press('s', { metaKey: true })
    assert.deepEqual([saves.at(-1).text, saves.at(-1).version], ['merged\n', 'v9'])

    current().replace('typed\n')
    state.disk['src/a.js'] = ['newest\n', 20]
    await touched()
    await click(button('file.loadDisk'))
    assert.equal(current().text(), 'newest\n')
    assert.ok(!notice())
  })
})

test('a file deleted under an edit keeps the text until the reader drops it', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-gone' }, async ({ card, pane, current, click, press, button, notice, touched, openCard }) => {
    await openCard('merged|src/a.js')
    current().replace('mine\n')
    delete host.state.disk['src/a.js']
    await touched()
    assert.match(textOf(notice()), /file\.gone/u)
    assert.equal(current().text(), 'mine\n')
    await press('s', { metaKey: true })
    assert.deepEqual(host.saves, [])
    await click(button('file.discard'))
    assert.match(textOf(pane()), /browse\.missing/u)
  })
})

test('a file the panel cannot write says why and shows its text', async () => {
  const conflicted = fakeHost({ unstaged: [{ path: 'src/a.js', status: 'U', conflict: true }] })
  const { fileEdit: _, ...older } = GIT_CAPABILITIES
  const cases = [
    ['size', fakeHost({ refuseEdit: 'file-too-large' }), 'file.why.size'],
    ['format', fakeHost({ refuseEdit: 'file-not-editable' }), 'file.why.format'],
    ['conflict', conflicted, 'file.why.conflict'],
    ['read-only Host', fakeHost({ capabilities: older }), undefined],
  ]
  for (const [name, host, reason] of cases) {
    await withPanel(host, { scopeId: `layer-refused-${name}` }, async ({ head, pane, current, click, press, button }) => {
      await click(head('merged|src/a.js'))
      await press('f')
      assert.equal(current().options.readOnly, true, name)
      assert.equal(pane().querySelector('.vcs-file-access').getAttribute('aria-description') ?? undefined, reason, name)
      assert.ok(!button('file.save'), name)
      assert.ok(pane().querySelector('[aria-label="browse.copy"]'), name)
    })
  }
})

test('a narrow column shows the text or the finder, and keeps the editor behind the finder', async () => {
  const host = fakeHost()
  await withPanel(host, { scopeId: 'layer-narrow', column: 420 }, async ({ card, pane, treeRow, active, current, click, openCard }) => {
    await openCard('merged|src/a.js')
    assert.ok(!pane().querySelector('.vcs-finder'))
    const editor = current()
    await click(pane().querySelector('.vcs-file-switch'))
    assert.ok(pane().querySelector('.vcs-finder'))
    assert.equal(active().dataset.treePath, 'src/a.js', 'the keyboard waited for the directories above the file')
    assert.equal(pane().querySelector('.vcs-file-text').getAttribute('data-hidden'), '')
    assert.equal(editor.destroyed, false)
    await click(treeRow('README.md'))
    assert.ok(!pane().querySelector('.vcs-finder'))
    assert.equal(current().text(), 'one\ntwo\n')
  })
})

test('a repository whose files cannot be read offers no way into them', async () => {
  const host = fakeHost({ capabilities: { ...GIT_CAPABILITIES, browse: false } })
  await withPanel(host, { scopeId: 'layer-absent' }, async ({ harness, body, head, pane, press }) => {
    assert.ok(!body.querySelector('.vcs-files-button') && !body.querySelector('.vcs-card-open'))
    for (const key of ['f', '/']) {
      harness.document.activeElement = head('merged|src/a.js')
      await press(key)
      assert.ok(!pane(), key)
    }
  })
})

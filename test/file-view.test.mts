/**
 * The change tree's two scopes in the fake DOM: "All files" lists the
 * version's unchanged paths beside its changes, one directory at a time;
 * jump to file finds any path; and `f` reads a changed file as its diff or
 * its source, keeping the line.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { EDIT_MAX_BYTES } from '../dist/core/edit.js'
import { loadClientModule, t, textOf, withHarness } from './.helpers/keyboard-harness.mts'

const LISTINGS = {
  '': {
    kind: 'dir', path: '', total: 4, truncated: false,
    entries: [
      { name: 'docs/guide', path: 'docs/guide/', type: 'dir' },
      { name: 'src', path: 'src/', type: 'dir' },
      { name: 'README.md', path: 'README.md', type: 'file', size: 6 },
      { name: 'link', path: 'link', type: 'symlink' },
    ],
  },
  'src/': {
    kind: 'dir', path: 'src/', total: 3, truncated: false,
    entries: [
      { name: 'deep', path: 'src/deep/', type: 'dir' },
      { name: 'a.js', path: 'src/a.js', type: 'file', size: 20 },
      { name: 'b.js', path: 'src/b.js', type: 'file', size: 4 },
    ],
  },
  'src/deep/': {
    kind: 'dir', path: 'src/deep/', total: 1, truncated: false,
    entries: [{ name: 'x.js', path: 'src/deep/x.js', type: 'file', size: 2 }],
  },
}

/** A working tree with two changed files, served by a fake Host that records its reads. */
function workingTree(overrides = {}) {
  const head = 'a'.repeat(40)
  const reads = { tree: [], file: [], search: [], edit: [] }
  const saves = []
  const state = {
    listings: overrides.listings ?? LISTINGS,
    text: overrides.text ?? 'one\ntwo\n',
    unstaged: overrides.unstaged ?? [{ path: 'README.md', status: 'M', added: 1, deleted: 1 }, { path: 'src/a.js', status: 'M', added: 1, deleted: 1 }],
    refuse: null,
    status: 0,
    log: 0,
  }
  const json = body => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = async (url, init) => {
    const query = new URL(url, 'http://127.0.0.1')
    switch (query.pathname) {
      case '/api/vcs.edit': {
        if (init?.method !== 'POST') {
          reads.edit.push([query.searchParams.get('repo'), query.searchParams.get('path')])
          return json({ path: query.searchParams.get('path'), text: state.text, lineEnding: 'crlf', version: `v${reads.edit.length}` })
        }
        const body = JSON.parse(init.body)
        saves.push(body)
        if (state.refuse !== null) return { ok: false, status: 409, async json() { return { error: { code: state.refuse, message: 'refused' } } } }
        state.text = body.text
        if (!state.unstaged.some(entry => entry.path === body.path)) {
          state.unstaged = [...state.unstaged, { path: body.path, status: 'M', added: 1, deleted: 1 }]
        }
        return json({ path: body.path })
      }
      case '/api/vcs.repositories':
        return json({ cwd: '/repo', truncated: false, repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }] })
      case '/api/vcs.status':
        state.status += 1
        return json({
          repo: { path: '/repo', name: 'repo' }, vcs: 'git', capabilities: GIT_CAPABILITIES, defaultNode: 'worktree',
          branch: { name: 'main', oid: head, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
          groups: { staged: [], unstaged: state.unstaged, untracked: [] },
          total: state.unstaged.length, truncated: false,
        })
      case '/api/vcs.log':
        state.log += 1
        return json({ truncated: false, nextSkip: null, commits: [{ sha: head, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'root' }] })
      case '/api/vcs.tree':
        reads.tree.push([query.searchParams.get('scope'), query.searchParams.get('path')])
        return json(state.listings[query.searchParams.get('path') ?? ''] ?? { kind: 'missing', path: query.searchParams.get('path') })
      case '/api/vcs.tree-search':
        reads.search.push(query.searchParams.get('query'))
        return json({ matches: ['src/deep/x.js'], scanned: 6, truncated: false })
      case '/api/vcs.file': {
        reads.file.push([query.searchParams.get('scope'), query.searchParams.get('path')])
        const lines = state.text === '' ? 0 : state.text.replace(/\n$/u, '').split('\n').length
        return json({ kind: 'text', path: query.searchParams.get('path'), text: state.text, lines, oid: 'f'.repeat(40) })
      }
      default:
        return json({
          kind: 'text', path: query.searchParams.get('path') ?? 'src/a.js', before: true, after: true,
          hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' one', '-zwei', '+two'] }],
        })
    }
  }
  return { reads, saves, fetchImpl, state }
}

/** Mount the panel on the working tree with a controllable watch stream. */
async function mountPanel(harness, fetchImpl, scopeId) {
  const sources = []
  globalThis.EventSource = class extends EventTarget {
    constructor(url) {
      super()
      this.url = url
      this.closed = false
      sources.push(this)
    }
    close() { this.closed = true }
  }
  globalThis.fetch = fetchImpl
  const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
  const { clearListingCache } = await loadClientModule('src/react/detail/listings.ts', harness)
  clearListingCache()
  harness.mount(harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', focusRequest: 1 }))
  await harness.settle()
  await harness.settle()
  return {
    invalidate(...domains) {
      sources.at(-1)?.dispatchEvent(new MessageEvent('invalidate', { data: JSON.stringify({ domains }) }))
    },
  }
}

/** Let listings and texts arrive, and bring every card into view. */
async function arrive(harness) {
  for (let round = 0; round < 3; round += 1) {
    await harness.settle()
    for (const observer of harness.intersections) observer.trigger(() => true)
  }
  await harness.settle()
}

const fileRow = (harness, key) => harness.document.body.querySelector(`[data-file-key="${key}"]`)
const headOf = (harness, key) => harness.document.body.querySelectorAll('.vcs-tree-row').find(element => element.dataset?.rowKey === key)

test('All files lists the unchanged paths beside the changes, one directory at a time, and reads them as source', async () => {
  const { reads, fetchImpl } = workingTree()
  await withHarness({ width: 1000 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-all-files')
    const body = harness.document.body
    assert.deepEqual(reads.tree, [], 'Changed lists no tree')
    assert.equal(body.querySelector('[data-unchanged]'), null)

    harness.mouseClick(body.querySelector('[data-scope="files"]'))
    await arrive(harness)
    // The root and the open changed directory; the unchanged directories wait until they open.
    assert.deepEqual(reads.tree, [['worktree', ''], ['worktree', 'src/']])
    assert.ok(fileRow(harness, 'merged|README.md') !== null && fileRow(harness, 'merged|src/a.js') !== null, 'the changes keep their rows')
    assert.ok(fileRow(harness, 'tree|src/b.js') !== null)
    assert.ok(fileRow(harness, 'tree|link') !== null)
    const guide = headOf(harness, 'tree|docs/guide')
    assert.match(textOf(guide), /docs\/guide/u, 'a folded chain reads as one row')
    assert.equal(String(guide.getAttribute('aria-expanded')), 'false')

    // Opening an unchanged directory reads its listing.
    harness.mouseClick(headOf(harness, 'tree|src/deep'))
    await arrive(harness)
    assert.deepEqual(reads.tree.at(-1), ['worktree', 'src/deep/'])
    assert.ok(fileRow(harness, 'tree|src/deep/x.js') !== null)

    // An unchanged file reads as source only, with nothing to stage.
    harness.mouseClick(headOf(harness, 'tree|src/b.js'))
    await arrive(harness)
    const card = fileRow(harness, 'tree|src/b.js')
    assert.equal(String(card.getAttribute('data-open')), 'true')
    assert.deepEqual(reads.file.at(-1), ['worktree', 'src/b.js'])
    assert.equal(card.querySelectorAll('[data-file-line]').length, 2)
    assert.equal(card.querySelector('[data-reading]'), null)
    assert.equal(card.querySelector('.vcs-stage-checkbox'), null)
    // Its head copies the text it shows.
    const copies = []
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { async writeText(text) { copies.push(text) } } } })
    harness.mouseClick(card.querySelector('[aria-label="browse.copy"]'))
    await harness.settle()
    assert.deepEqual(copies, ['one\ntwo\n'])

    // Rejected: `f` on an unchanged file has no diff to turn to.
    harness.keyDown(headOf(harness, 'tree|src/b.js'), 'f')
    await harness.settle()
    assert.equal(card.querySelectorAll('[data-file-line]').length, 2)

    // Back in Changed, the unchanged rows leave and nothing more is read.
    const listed = reads.tree.length
    harness.mouseClick(body.querySelector('[data-scope="changes"]'))
    await arrive(harness)
    assert.equal(body.querySelector('[data-unchanged]'), null)
    assert.equal(reads.tree.length, listed)
  })
})

test('jump to file opens a found path in the tree, and Escape clears the box before it returns to the tree', async () => {
  const { reads, fetchImpl } = workingTree()
  await withHarness({ width: 1000 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-jump')
    const body = harness.document.body
    const magnifier = () => body.querySelector('.vcs-detail-toolbar').querySelector('.vcs-jump-open')
    const jump = () => body.querySelector('.vcs-jump')

    // Only the magnifier stands in the Step tools row until the box opens.
    assert.ok(magnifier() !== null)
    assert.equal(jump(), null)

    // `/` from the tree opens the box over the tools row and focuses it.
    harness.keyDown(headOf(harness, 'merged|README.md'), '/')
    assert.equal(magnifier(), null)
    assert.ok(body.querySelector('.vcs-detail-toolbar').querySelector('.vcs-column-tools').contains(jump()))
    assert.equal(harness.document.activeElement?.tagName, 'INPUT')
    const field = harness.document.activeElement

    // Rejected: a query of spaces asks nothing.
    field.props.onChange({ currentTarget: { value: '   ' } })
    await new Promise(resolve => { setTimeout(resolve, 200) })
    await harness.settle()
    assert.deepEqual(reads.search, [])

    field.props.onChange({ currentTarget: { value: 'x.js' } })
    await new Promise(resolve => { setTimeout(resolve, 200) })
    await harness.settle()
    assert.deepEqual(reads.search, ['x.js'])
    const match = body.querySelector('[data-jump-match="src/deep/x.js"]')
    assert.ok(match !== null)
    assert.equal(String(match.getAttribute('aria-selected')), 'true')

    // Escape with text clears it and stays in the box.
    const cleared = harness.keyDown(field, 'Escape')
    assert.ok(cleared.prevented)
    assert.equal(harness.document.activeElement, field)
    field.props.onChange({ currentTarget: { value: 'x.js' } })
    await new Promise(resolve => { setTimeout(resolve, 200) })
    await harness.settle()

    // Enter on an unchanged path turns to All files, opens its directories and the file, and puts the cursor on it.
    harness.keyDown(field, 'Enter')
    await arrive(harness)
    await arrive(harness)
    assert.equal(String(body.querySelector('[data-scope="files"]').getAttribute('aria-checked')), 'true')
    assert.deepEqual(reads.tree.map(([, path]) => path), ['', 'src/', 'src/deep/'])
    assert.equal(String(fileRow(harness, 'tree|src/deep/x.js').getAttribute('data-open')), 'true')
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'tree|src/deep/x.js')
    assert.equal(jump(), null, 'choosing a match closes the box')
    assert.ok(magnifier() !== null)

    // The magnifier opens an empty box; Escape in it closes the box and returns to the tree.
    harness.mouseClick(magnifier())
    await harness.settle()
    const box = harness.document.activeElement
    assert.equal(box?.attributes.get('aria-label'), 'browse.jump', 'opening focuses the box')
    assert.equal(box.props.value, '')
    harness.keyDown(box, 'Escape')
    await harness.settle()
    assert.equal(jump(), null)
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'tree|src/deep/x.js')

    // Focus moving within the box keeps it open; focus leaving it closes it and forgets the query.
    harness.mouseClick(magnifier())
    await harness.settle()
    harness.document.activeElement.props.onChange({ currentTarget: { value: 'x.js' } })
    await new Promise(resolve => { setTimeout(resolve, 200) })
    await harness.settle()
    const option = jump().querySelector('[data-jump-match="src/deep/x.js"]')
    jump().props.onBlur({ currentTarget: jump(), relatedTarget: option })
    await harness.settle()
    assert.ok(jump() !== null)
    jump().props.onBlur({ currentTarget: jump(), relatedTarget: null })
    await harness.settle()
    assert.equal(jump(), null)
    harness.mouseClick(magnifier())
    await harness.settle()
    assert.equal(harness.document.activeElement.props.value, '', 'reopening starts empty')
  })
})

test('f reads the cursor file as its diff or its source, and the scope lists the changed files or all of them', async () => {
  const { reads, fetchImpl } = workingTree()
  await withHarness({ width: 1000 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-browse')

    // The tree's scope heads the tree: the files this step changed, or every file of its version.
    const filesTab = () => harness.document.body.querySelector('[data-scope="files"]')
    assert.ok(filesTab() !== null, 'the detail offers every file of the version')
    assert.equal(filesTab().attributes.get('role'), 'radio')
    assert.equal(String(filesTab().getAttribute('aria-checked')), 'false')
    assert.match(textOf(harness.document.body.querySelector('[data-scope="changes"]')), /detail\.scopeChanged/u)
    assert.deepEqual(reads.tree, [], 'the change view reads no tree')

    // `f` on a changed file reads it as source, from disk, in its own card:
    // the cursor's file, not the first row on screen, and the scope stays.
    const card = () => harness.document.body.querySelectorAll('.vcs-tree-file').find(element => /a\.js/u.test(textOf(element)))
    const changeHead = harness.document.body.querySelectorAll('.vcs-tree-file-head').find(element => /a\.js/u.test(textOf(element)))
    assert.ok(changeHead !== undefined)
    harness.mouseClick(changeHead)
    await harness.settle()
    harness.mouseClick(changeHead)
    await harness.settle()
    const reading = value => card().querySelector(`[data-reading="${value}"]`)
    assert.equal(card().getAttribute('data-open'), null)
    assert.equal(reading('diff'), null, 'a folded card shows no reading pair')
    harness.keyDown(changeHead, 'f')
    await harness.settle()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    await harness.settle()
    assert.equal(harness.document.body.querySelector('[data-unchanged]'), null)
    assert.equal(String(filesTab().getAttribute('aria-checked')), 'false')
    assert.deepEqual(reads.file, [['worktree', 'src/a.js']])
    assert.deepEqual(reads.tree, [])
    assert.equal(String(card().getAttribute('data-open')), 'true', '`f` opens a folded file')
    assert.equal(String(reading('source').getAttribute('aria-checked')), 'true')
    const lines = card().querySelectorAll('[data-file-line]')
    assert.equal(lines.length, 2)
    assert.equal(lines[1].attributes.get('data-diff-stop'), 'line', 'source lines are stops of the tree')
    assert.equal(String(lines[1].attributes.get('data-diff-new')), '2')
    assert.equal(card().querySelector('[data-diff-hunk-header]'), null)
    const readme = harness.document.body.querySelectorAll('.vcs-tree-file').find(element => /README/u.test(textOf(element)))
    assert.equal(readme.querySelector('[data-file-line]'), null, 'the other file keeps its own reading')

    // `f` again reads the diff, with the file still open.
    harness.keyDown(harness.document.activeElement, 'f')
    await harness.settle()
    assert.equal(String(reading('diff').getAttribute('aria-checked')), 'true')
    assert.equal(card().querySelector('[data-file-line]'), null)
    assert.equal(String(card().getAttribute('data-open')), 'true')

    // The card's own pair makes the same choice.
    harness.mouseClick(reading('source'))
    await harness.settle()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    assert.equal(card().querySelectorAll('[data-file-line]').length, 2)
    harness.mouseClick(reading('diff'))
    await harness.settle()
    assert.equal(card().querySelector('[data-file-line]'), null)

    // The switch keeps the line: a source line read in the diff is the same new-side line, and back.
    harness.mouseClick(reading('source'))
    await harness.settle()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    harness.mouseClick(card().querySelectorAll('[data-file-line]')[1])
    await harness.settle()
    harness.keyDown(harness.document.activeElement, 'f')
    await harness.settle()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    await harness.settle()
    assert.equal(card().querySelector('[data-file-line]'), null)
    assert.equal(String(harness.document.activeElement?.attributes?.get('data-diff-new')), '2', 'the diff opens on the line the source was on')
    harness.keyDown(harness.document.activeElement, 'f')
    await harness.settle()
    for (const observer of harness.intersections) observer.trigger(() => true)
    await harness.settle()
    await harness.settle()
    assert.equal(String(harness.document.activeElement?.attributes?.get('data-file-line')), '2', 'the source opens on the line the diff was on')
    harness.keyDown(harness.document.activeElement, 'f')
    await harness.settle()

    // The scope is a radio pair: a click picks one, an arrow key moves to the other, and the chosen one is the tab stop.
    harness.mouseClick(filesTab())
    await arrive(harness)
    assert.ok(harness.document.body.querySelector('[data-unchanged]') !== null)
    assert.equal(filesTab().props.tabIndex, 0)
    harness.keyDown(filesTab(), 'ArrowLeft')
    await arrive(harness)
    assert.equal(harness.document.body.querySelector('[data-unchanged]'), null)
    assert.equal(String(harness.document.body.querySelector('[data-scope="changes"]').getAttribute('aria-checked')), 'true')
    assert.equal(filesTab().props.tabIndex, -1)
  })
})

test('a working-tree watch invalidation rereads open All files listings and source cards without losing unchanged rows', async () => {
  const { reads, fetchImpl, state } = workingTree({
    listings: { ...LISTINGS, 'src/': { ...LISTINGS['src/'], entries: [...LISTINGS['src/'].entries] } },
  })
  await withHarness({ width: 1000 }, async harness => {
    const watch = await mountPanel(harness, fetchImpl, 'session-refresh-files')
    const body = harness.document.body

    harness.mouseClick(body.querySelector('[data-scope="files"]'))
    await arrive(harness)
    assert.deepEqual(reads.tree, [['worktree', ''], ['worktree', 'src/']])
    assert.ok(fileRow(harness, 'tree|src/b.js') !== null)

    harness.mouseClick(headOf(harness, 'tree|src/b.js'))
    await arrive(harness)
    assert.equal(fileRow(harness, 'tree|src/b.js').querySelectorAll('[data-file-line]').length, 2)
    assert.deepEqual(reads.file, [['worktree', 'src/b.js']])

    // A background working-tree invalidation bumps freshness even when the set of open directories is unchanged.
    state.listings = {
      ...state.listings,
      'src/': {
        ...LISTINGS['src/'],
        total: 4,
        entries: [...LISTINGS['src/'].entries, { name: 'c.js', path: 'src/c.js', type: 'file', size: 8 }],
      },
    }
    state.text = 'one\ntwo\nthree\n'
    watch.invalidate('working')
    await new Promise(resolve => { setTimeout(resolve, 180) })
    await arrive(harness)
    assert.deepEqual(reads.tree, [['worktree', ''], ['worktree', 'src/'], ['worktree', ''], ['worktree', 'src/']])
    assert.ok(fileRow(harness, 'tree|src/b.js') !== null, 'unchanged rows survive and reload on worktree refresh')
    assert.ok(fileRow(harness, 'tree|src/c.js') !== null, 'new files appear after the directory rereads')
    assert.equal(fileRow(harness, 'tree|src/b.js').querySelectorAll('[data-file-line]').length, 3, 'open worktree source rereads on refresh')
    assert.deepEqual(reads.file, [['worktree', 'src/b.js'], ['worktree', 'src/b.js']])

    // Back in Changed, a working-tree invalidation does not reread directory listings.
    const listed = reads.tree.length
    harness.mouseClick(body.querySelector('[data-scope="changes"]'))
    await arrive(harness)
    watch.invalidate('working')
    await new Promise(resolve => { setTimeout(resolve, 180) })
    await arrive(harness)
    assert.equal(reads.tree.length, listed)
  })
})

/** Open one unchanged file's source card. */
async function openSource(harness) {
  harness.mouseClick(harness.document.body.querySelector('[data-scope="files"]'))
  await arrive(harness)
  harness.mouseClick(headOf(harness, 'tree|src/b.js'))
  await arrive(harness)
  return fileRow(harness, 'tree|src/b.js')
}

const editButton = card => card.querySelector('[aria-label="edit.title"]')
const type = async (harness, area, value) => {
  area.props.onChange({ currentTarget: { value } })
  await harness.settle()
}

test('a source card edits its file in a dialog: the save writes the draft, refreshes the working tree, and returns to the card', async () => {
  const { reads, saves, fetchImpl, state } = workingTree()
  await withHarness({ width: 1000 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-edit')
    const body = harness.document.body
    const dialog = () => body.querySelector('.vcs-edit-dialog')
    const area = () => body.querySelector('.vcs-edit-text')
    const card = await openSource(harness)

    harness.mouseClick(editButton(card))
    await harness.settle()
    // The dialog reads the file itself and puts the cursor in it.
    assert.deepEqual(reads.edit, [['/repo', 'src/b.js']])
    assert.equal(area().props.value, 'one\ntwo\n')
    assert.equal(harness.document.activeElement, area())
    const submit = () => dialog().querySelectorAll('.vcs-button').at(-1)

    // Rejected: nothing to save yet, and an input method keeps its own keys.
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    harness.keyDown(area(), 's', { metaKey: true })
    await type(harness, area(), 'one\n2\n')
    harness.keyDown(area(), 'Escape', { nativeEvent: { isComposing: true } })
    await harness.settle()
    assert.deepEqual(saves, [])
    assert.equal(dialog().querySelector('.vcs-dialog-warning'), null)

    const [status, log] = [state.status, state.log]
    assert.equal(harness.keyDown(area(), 's', { metaKey: true }).prevented, true)
    await arrive(harness)
    assert.deepEqual(saves.map(({ scopeId, ...save }) => save), [{ repo: '/repo', path: 'src/b.js', text: 'one\n2\n', lineEnding: 'crlf', version: 'v1' }])
    assert.equal(dialog(), null)
    assert.ok(state.status > status, 'the working tree is read again')
    assert.equal(state.log, log, 'a Git edit leaves the history alone')
    assert.match(textOf(body), /edit\.saved/u)
    // The unchanged file is a change now; its card stays open as the source that was being read.
    assert.equal(fileRow(harness, 'tree|src/b.js') ?? null, null)
    const saved = fileRow(harness, 'merged|src/b.js')
    assert.equal(String(headOf(harness, 'merged|src/b.js').getAttribute('aria-expanded')), 'true')
    assert.deepEqual(saved.querySelectorAll('[data-file-line]').length, 2)
    assert.match(textOf(saved), /one2/u)
    assert.ok(editButton(saved) !== null)
  })
})

test('a refused save keeps the draft and reloads on request; leaving a draft asks first', async () => {
  const { reads, saves, fetchImpl, state } = workingTree()
  await withHarness({ width: 1000 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-edit-conflict')
    const body = harness.document.body
    const dialog = () => body.querySelector('.vcs-edit-dialog')
    const area = () => body.querySelector('.vcs-edit-text')
    const button = label => dialog().querySelectorAll('.vcs-button').find(element => textOf(element) === label)
    const card = await openSource(harness)
    harness.mouseClick(editButton(card))
    await harness.settle()

    state.refuse = 'file-changed'
    await type(harness, area(), 'mine\n')
    dialog().props.onSubmit({ preventDefault() {} })
    await harness.settle()
    assert.equal(saves.length, 1)
    assert.equal(textOf(dialog().querySelector('.vcs-dialog-error')), 'error.fileChanged')
    assert.equal(area().props.value, 'mine\n')
    // Rejected: the same stale version is not sent twice.
    dialog().props.onSubmit({ preventDefault() {} })
    await harness.settle()
    assert.equal(saves.length, 1)

    state.text = 'theirs\n'
    harness.mouseClick(button('edit.reload'))
    await harness.settle()
    assert.equal(reads.edit.length, 2)
    assert.equal(area().props.value, 'theirs\n')
    assert.equal(dialog().querySelector('.vcs-dialog-error'), null)

    // Escape with a draft asks, and Escape again returns to the draft.
    await type(harness, area(), 'draft\n')
    harness.keyDown(area(), 'Escape')
    await harness.settle()
    assert.equal(textOf(dialog().querySelector('.vcs-dialog-warning')), 'edit.unsaved')
    harness.keyDown(area(), 'Escape')
    await harness.settle()
    assert.equal(dialog().querySelector('.vcs-dialog-warning'), null)
    assert.equal(area().props.value, 'draft\n')
    harness.keyDown(area(), 'Escape')
    await harness.settle()
    harness.mouseClick(button('edit.discard'))
    await harness.settle()
    assert.equal(dialog(), null)
    assert.equal(saves.length, 1)

    // Without a draft, Escape closes at once.
    harness.mouseClick(editButton(fileRow(harness, 'tree|src/b.js')))
    await harness.settle()
    harness.keyDown(area(), 'Escape')
    await harness.settle()
    assert.equal(dialog(), null)
  })
})

test('the edit button belongs to source cards of files the panel can write', async () => {
  // A diff card and a conflicted file have none.
  const { fetchImpl } = workingTree({ unstaged: [
    { path: 'README.md', status: 'U', conflict: true }, { path: 'src/a.js', status: 'M', added: 1, deleted: 1 },
  ] })
  await withHarness({ width: 1000 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-edit-offer')
    for (const [key, offered] of [['merged|src/a.js', true], ['merged|README.md', false]]) {
      const head = headOf(harness, key)
      if (String(head.getAttribute('aria-expanded')) !== 'true') harness.mouseClick(head)
      await arrive(harness)
      const card = () => fileRow(harness, key)
      assert.equal(editButton(card()), null, `${key} reads as a diff`)
      harness.mouseClick(card().querySelector('[data-reading="source"]'))
      await arrive(harness)
      assert.ok(card().querySelectorAll('[data-file-line]').length > 0)
      assert.equal(editButton(card()) !== null, offered, key)
    }
  })

  // A long text, and a Host that does not say files can be edited, have none either.
  const long = workingTree({ text: 'x'.repeat(EDIT_MAX_BYTES + 1) })
  const { fileEdit: _, ...older } = GIT_CAPABILITIES
  const plain = workingTree()
  const olderFetch = async (url, init) => {
    const answer = await plain.fetchImpl(url, init)
    if (!/vcs\.(repositories|status)/u.test(String(url))) return answer
    const value = await answer.json()
    if (value.capabilities !== undefined) value.capabilities = older
    for (const repo of value.repositories ?? []) repo.capabilities = older
    return { ok: true, status: 200, async json() { return value } }
  }
  for (const [session, impl] of [['session-edit-long', long.fetchImpl], ['session-edit-older', olderFetch]]) {
    await withHarness({ width: 1000 }, async harness => {
      await mountPanel(harness, impl, session)
      const card = await openSource(harness)
      assert.ok(card.querySelector('[aria-label="browse.copy"]') !== null, session)
      assert.equal(editButton(card), null, session)
    })
  }
})

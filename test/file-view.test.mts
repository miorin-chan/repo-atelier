/**
 * The file view in the fake DOM: lazy listings, opening and closing with the
 * keyboard, change marks in the full text, dimmed paths a version lacks, jump
 * to file, and a reading line carried in from another version.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { EMPTY_BROWSE } from '../dist/react/detail/browse.js'
import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { loadClientModule, t, textOf, withHarness } from './.helpers/keyboard-harness.mts'

const REV = 'c'.repeat(40)
const OTHER = 'b'.repeat(40)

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

/** A fake API that records what the view asked for. */
function fakeApi() {
  const calls = { tree: [], file: [], diff: [], search: [], compare: [] }
  const api = {
    async tree(_repo, target) {
      calls.tree.push(target.path)
      return LISTINGS[target.path] ?? { kind: 'missing', path: target.path }
    },
    async treeSearch(_repo, _target, query) {
      calls.search.push(query)
      return { matches: ['src/deep/x.js'], scanned: 6, truncated: false }
    },
    async file(_repo, target) {
      calls.file.push(target.path)
      const text = target.path === 'src/a.js' ? 'one\ntwo\nthree\nfour\nfive\n' : 'x\n'
      return { kind: 'text', path: target.path, text, lines: text.split('\n').length - 1, oid: 'f'.repeat(40) }
    },
    async compare(repo, target) {
      calls.compare.push({ repo, ...target })
      // Two lines above the reading line were removed since the base version.
      return { kind: 'text', path: target.path, hunks: [{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, lines: ['-a', '-b'] }] }
    },
    async diff(_repo, target) {
      calls.diff.push(target.path)
      // Line 2 was rewritten, and a line after "four" was deleted.
      return {
        kind: 'text', path: target.path, before: true, after: true,
        hunks: [{ oldStart: 1, oldLines: 6, newStart: 1, newLines: 5, lines: [' one', '-zwei', '+two', ' three', ' four', '-gone', ' five'] }],
      }
    },
  }
  return { api, calls }
}

/** Mount a file view whose browse state lives in the test. */
async function mountFileView(harness, { browse = EMPTY_BROWSE, api } = {}) {
  const { FileView, clearListingCache } = await loadClientModule('src/react/detail/FileView.tsx', harness)
  clearListingCache()
  const state = { browse, shown: [], left: 0, anchors: [], cursorInView: true }
  const control = { current: null }
  const render = () => harness.mount(harness.react.createElement(FileView, {
    api, repo: '/repo', version: { scope: 'commit', rev: REV },
    changeSource: { cache: new Map(), revision: 0, worktreeRevision: undefined },
    changes: [{ path: 'src/a.js', status: 'M', added: 1, deleted: 2 }],
    diffTargets: entry => [{ scope: 'commit', path: entry.path, rev: REV }],
    browse: state.browse,
    onBrowse(next) { state.browse = next; render() },
    onAnchor(anchor) { state.anchors.push(anchor) },
    wrap: true, cursorInView: state.cursorInView, control,
    onLeave() { state.left += 1 },
    onShowChange(path, line) { state.shown.push([path, line]) },
    t, locale: 'en-US',
  }))
  render()
  await harness.settle()
  return { state, control, render }
}

const row = (harness, path) => harness.document.body.querySelector(`[data-browse-path="${path}"]`)

test('FileView reads one directory at a time and marks the lines the node changed', async () => {
  await withHarness(async harness => {
    const { api, calls } = fakeApi()
    const { state } = await mountFileView(harness, {
      api, browse: { ...EMPTY_BROWSE, files: ['gone.txt'] },
    })

    // Only the root is read; a folded chain is one row, and src counts its change.
    assert.deepEqual(calls.tree, [''])
    const paths = harness.document.body.querySelectorAll('[data-browse-path]').map(element => element.getAttribute('data-browse-path'))
    assert.deepEqual(paths, ['docs/guide/', 'src/', 'README.md', 'gone.txt', 'link'])
    assert.match(textOf(row(harness, 'src/')), /• 1/u)
    assert.match(textOf(row(harness, 'docs/guide/')), /docs\/guide/u)

    // A kept path this version lacks is a dimmed row that reads nothing.
    const ghost = row(harness, 'gone.txt')
    assert.match(textOf(ghost), /browse\.notInVersion/u)
    assert.ok(ghost.parentElement.parentElement.parentElement.attributes.has('data-browse-missing'))
    harness.keyDown(ghost, 'Enter')
    assert.deepEqual(state.browse.files, ['gone.txt'], 'Enter on a missing row opens nothing')
    assert.deepEqual(calls.file, [])

    // → opens a directory, which reads its listing.
    harness.keyDown(row(harness, 'src/'), 'ArrowRight')
    await harness.settle()
    assert.deepEqual(state.browse.dirs, ['src/'])
    assert.deepEqual(calls.tree, ['', 'src/'])
    assert.match(textOf(row(harness, 'src/a.js')), /M/u)

    // Enter opens a file: its text, with the rewritten line and the deletion marked.
    harness.keyDown(row(harness, 'src/a.js'), 'Enter')
    await harness.settle()
    assert.deepEqual(state.browse.files, ['gone.txt', 'src/a.js'])
    assert.deepEqual(calls.file, ['src/a.js'])
    assert.deepEqual(calls.diff, ['src/a.js'])
    const lines = harness.document.body.querySelectorAll('[data-file-line]')
    assert.equal(lines.length, 5)
    const marked = name => lines.filter(line => line.attributes.has(name)).map(line => String(line.getAttribute('data-file-line')))
    assert.deepEqual(marked('data-file-changed'), ['2'])
    assert.deepEqual(marked('data-file-deleted'), ['5'])

    // A mark leads back to the change view at its line.
    harness.mouseClick(lines[1].querySelector('.vcs-file-mark'))
    assert.deepEqual(state.shown, [['src/a.js', 2]])

    // ← closes the open file, then a second ← moves to its directory, and a
    // third closes that directory without leaving the tree.
    harness.keyDown(row(harness, 'src/a.js'), 'ArrowLeft')
    assert.deepEqual(state.browse.files, ['gone.txt'])
    harness.keyDown(row(harness, 'src/a.js'), 'ArrowLeft')
    assert.equal(state.browse.cursor, 'src/')
    harness.keyDown(row(harness, 'src/'), 'ArrowLeft')
    assert.deepEqual(state.browse.dirs, [])
    assert.equal(state.left, 0)

    // A symbolic link is a row with no card.
    harness.keyDown(row(harness, 'link'), 'Enter')
    assert.ok(!state.browse.files.includes('link'))
  })
})

test('FileView walks an open file by line, jumps between its changes, and folds it from a line', async () => {
  await withHarness(async harness => {
    const { api } = fakeApi()
    const { state, control } = await mountFileView(harness, {
      api, browse: { ...EMPTY_BROWSE, dirs: ['src/'], files: ['src/a.js'], cursor: 'src/a.js' },
    })
    await harness.settle()
    const lines = harness.document.body.querySelectorAll('[data-file-line]')
    assert.equal(lines.length, 5)
    const active = () => harness.document.activeElement
    const press = (key, extra = {}) => harness.keyDown(active(), key, extra)

    // `j` / `k` step from the file row through each line and back.
    row(harness, 'src/a.js').focus()
    press('j')
    assert.equal(active(), lines[0])
    press('ArrowDown')
    assert.equal(active(), lines[1])
    assert.deepEqual(control.current.readingLine(), { path: 'src/a.js', line: 2 }, 'the cursor line is the reading line')
    press('k')
    press('k')
    assert.equal(active(), row(harness, 'src/a.js'))

    // `]` / `[` jump to where each change starts: the rewritten line, then the deletion mark.
    press(']')
    assert.equal(active(), lines[1])
    press(']')
    assert.equal(active(), lines[4])
    assert.equal(press(']').prevented, true, 'the last change holds the cursor')
    assert.equal(active(), lines[4])
    press('[')
    assert.equal(active(), lines[1])
    press('J')
    assert.equal(active(), lines[2], 'Caps Lock keeps the line stride')

    // Past the last line is the next row, and back up is the open file's last line.
    press('j')
    press('j')
    press('j')
    assert.equal(active(), row(harness, 'src/b.js'))
    assert.equal(state.browse.cursor, 'src/b.js')
    press('k')
    assert.equal(active(), lines[4])
    assert.equal(state.browse.cursor, 'src/a.js')

    // `}` / `{` move by row from a line as from its file's row.
    press('{')
    assert.equal(active(), row(harness, 'src/deep/'))
    press('j')
    press('j')
    assert.equal(active(), lines[0])
    press('}')
    assert.equal(active(), row(harness, 'src/b.js'))
    press('k')

    // `J` / `K` and the paging keys scroll a page and move the cursor as far.
    // Rows and lines sit 28px apart in a 200px view under 68px of sticky
    // heads, so a page is 144px and the content can scroll 176px.
    const view = harness.document.body.querySelector('.vcs-browse')
    const order = ['docs/guide/', 'src/', 'src/deep/', 'src/a.js'].map(path => row(harness, path))
    order.forEach((element, at) => { element.offsetTop = 40 + 28 * at })
    lines.forEach((line, at) => { line.offsetTop = 152 + 28 * at })
    ;['src/b.js', 'README.md', 'link'].forEach((path, at) => { row(harness, path).offsetTop = 292 + 28 * at })
    view.clientHeight = 200
    view.scrollHeight = 376
    view.scrollTop = 0
    row(harness, 'src/a.js').focus()
    press('J', { shiftKey: true })
    assert.equal(active(), lines[4])
    assert.equal(view.scrollTop, 144)
    press('K', { shiftKey: true })
    assert.equal(active(), row(harness, 'src/a.js'), 'K returns to the row J left')
    assert.equal(view.scrollTop, 0)
    press('PageDown')
    press('J', { shiftKey: true })
    assert.equal(active(), row(harness, 'link'), 'at the end of the view the cursor goes the rest of the way')
    assert.equal(view.scrollTop, 176)
    press('ArrowUp', { shiftKey: true })
    assert.equal(active(), lines[2])
    assert.equal(view.scrollTop, 36, 'the page lands at 32, then shows the 4px of the line below the view')

    // `l` on a line does nothing; Enter folds the file and puts the cursor on its row.
    assert.equal(press('l').prevented, true)
    assert.equal(active(), lines[2])
    press('Enter')
    await harness.settle()
    assert.deepEqual(state.browse.files, [])
    assert.equal(active(), row(harness, 'src/a.js'))
  })
})

test('FileView leaves the focused line in place while a wheel scroll keeps it in view, and moves it only to the edge it would leave', async () => {
  await withHarness(async harness => {
    const { api } = fakeApi()
    const { state, render } = await mountFileView(harness, {
      api, browse: { ...EMPTY_BROWSE, dirs: ['src/'], files: ['src/a.js'], cursor: 'src/a.js' },
    })
    await harness.settle()
    // Rows and lines sit 28px apart in a 200px view under 68px of sticky heads.
    const view = harness.document.body.querySelector('.vcs-browse')
    const lines = harness.document.body.querySelectorAll('[data-file-line]')
    ;['docs/guide/', 'src/', 'src/deep/', 'src/a.js'].forEach((path, at) => { row(harness, path).offsetTop = 40 + 28 * at })
    lines.forEach((line, at) => { line.offsetTop = 152 + 28 * at })
    ;['src/b.js', 'README.md', 'link'].forEach((path, at) => { row(harness, path).offsetTop = 292 + 28 * at })
    view.clientHeight = 200
    view.scrollHeight = 376
    const active = () => harness.document.activeElement
    const wheel = scrollTop => {
      for (const listener of view.listeners.get('wheel') ?? []) listener({})
      view.scrollTop = scrollTop
      view.props.onScroll({ currentTarget: view })
      harness.flushFrames()
    }

    lines[0].focus()
    // Rejected: a scroll that leaves the line in view leaves the focus on it.
    wheel(60)
    assert.equal(active(), lines[0], 'the line at 92 is still below the sticky heads')
    // Scrolled past the top, the focus goes to the first line below the sticky heads.
    wheel(100)
    assert.equal(active(), lines[1])

    // Scrolled past the bottom, a row's focus goes to the last line wholly in view, in its own file.
    wheel(176)
    assert.equal(active(), lines[4], 'the first line at or below the sticky heads')
    harness.keyDown(active(), '}')
    assert.equal(active(), row(harness, 'src/b.js'))
    assert.equal(state.browse.cursor, 'src/b.js')
    wheel(60)
    assert.equal(active(), lines[2], 'the last line ending above 200')
    assert.equal(state.browse.cursor, 'src/a.js')

    // With the setting off a scroll never moves the focus, and the next key brings the view back.
    state.cursorInView = false
    render()
    wheel(176)
    assert.equal(active(), lines[2])
    harness.keyDown(active(), 'j')
    assert.equal(active(), lines[3])
    assert.equal(view.scrollTop, 168, 'the line shows right below the sticky heads')
  })
})

test('FileView carries the reading line from another version through one comparison', async () => {
  const here = { scope: 'commit', rev: REV, root: '/repo' }
  const opened = anchor => ({ ...EMPTY_BROWSE, dirs: ['src/'], files: ['src/a.js'], cursor: 'src/a.js', anchor })
  const base = { scope: 'commit', rev: OTHER, root: '/repo' }
  await withHarness(async harness => {
    const { api, calls } = fakeApi()
    const { state } = await mountFileView(harness, { api, browse: opened({ path: 'src/a.js', line: 4, version: base }) })
    await harness.settle()
    // Commits any distance apart, or another branch: one comparison carries line 4 to line 2.
    assert.deepEqual(calls.compare, [{ repo: '/repo', path: 'src/a.js', base, version: here }])
    assert.deepEqual(state.anchors.at(-1), { path: 'src/a.js', line: 2, version: here })
  })
  // Rejected: a working tree read through another checkout, and an anchor of unknown
  // version, compare nothing and keep the number.
  for (const version of [{ scope: 'worktree', rev: null, root: '/elsewhere' }, null]) {
    await withHarness(async harness => {
      const { api, calls } = fakeApi()
      const { state } = await mountFileView(harness, { api, browse: opened({ path: 'src/a.js', line: 4, version }) })
      await harness.settle()
      assert.deepEqual(calls.compare, [])
      assert.deepEqual(state.anchors.at(-1), { path: 'src/a.js', line: 4, version: here })
    })
  }
})

test('FileView opens a folded chain as every directory it passes through', async () => {
  await withHarness(async harness => {
    const { api } = fakeApi()
    const { state } = await mountFileView(harness, { api })
    harness.keyDown(row(harness, 'docs/guide/'), 'Enter')
    assert.deepEqual(state.browse.dirs, ['docs/', 'docs/guide/'])
    harness.keyDown(row(harness, 'docs/guide/'), 'Enter')
    assert.deepEqual(state.browse.dirs, [], 'closing the chain closes every directory in it')
  })
})

test('FileView jumps to a found path, and Escape clears the box before it returns to the tree', async () => {
  await withHarness(async harness => {
    const { api, calls } = fakeApi()
    const { state } = await mountFileView(harness, { api })
    const input = harness.document.body.querySelector('[role="search"]').querySelector('input') ?? null
    const box = input ?? harness.document.body.querySelectorAll('[data-browse-path]')[0]

    // `/` from the tree focuses the box.
    harness.keyDown(row(harness, 'src/'), '/')
    assert.equal(harness.document.activeElement?.tagName, 'INPUT')
    const field = harness.document.activeElement

    // Rejected: a query of spaces asks nothing.
    field.props.onChange({ currentTarget: { value: '   ' } })
    await new Promise(resolve => { setTimeout(resolve, 200) })
    await harness.settle()
    assert.deepEqual(calls.search, [])

    field.props.onChange({ currentTarget: { value: 'x.js' } })
    await new Promise(resolve => { setTimeout(resolve, 200) })
    await harness.settle()
    assert.deepEqual(calls.search, ['x.js'])
    const match = harness.document.body.querySelector('[data-browse-match="src/deep/x.js"]')
    assert.ok(match !== null)
    assert.equal(String(match.getAttribute('aria-selected')), 'true')

    // Escape with text clears it and stays in the box.
    const cleared = harness.keyDown(field, 'Escape')
    assert.ok(cleared.prevented)
    assert.equal(harness.document.activeElement, field)
    field.props.onChange({ currentTarget: { value: 'x.js' } })
    await new Promise(resolve => { setTimeout(resolve, 200) })
    await harness.settle()

    // Enter opens the match's directories and the file, with the cursor on it.
    harness.keyDown(field, 'Enter')
    await harness.settle()
    assert.deepEqual(state.browse.dirs, ['src/', 'src/deep/'])
    assert.deepEqual(state.browse.files, ['src/deep/x.js'])
    assert.equal(state.browse.cursor, 'src/deep/x.js')
    assert.deepEqual(calls.tree, ['', 'src/', 'src/deep/'])
    assert.equal(harness.document.activeElement, row(harness, 'src/deep/x.js'))

    // Escape in an empty box returns to the cursor row.
    harness.document.activeElement = field
    harness.keyDown(field, 'Escape')
    assert.equal(harness.document.activeElement, row(harness, 'src/deep/x.js'))
    assert.ok(box !== null)
  })
})

test('f reads the cursor file as its diff or its source, and the scope lists the changed files or all of them', async () => {
  const head = 'a'.repeat(40)
  const reads = { tree: [], file: [] }
  const json = body => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = async url => {
    const query = new URL(url, 'http://127.0.0.1')
    switch (query.pathname) {
      case '/api/vcs.repositories':
        return json({ cwd: '/repo', truncated: false, repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: GIT_CAPABILITIES }] })
      case '/api/vcs.status':
        return json({
          repo: { path: '/repo', name: 'repo' }, vcs: 'git', capabilities: GIT_CAPABILITIES, defaultNode: 'worktree',
          branch: { name: 'main', oid: head, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
          groups: { staged: [], unstaged: [{ path: 'README.md', status: 'M', added: 1, deleted: 1 }, { path: 'src/a.js', status: 'M', added: 1, deleted: 1 }], untracked: [] },
          total: 2, truncated: false,
        })
      case '/api/vcs.log':
        return json({ truncated: false, nextSkip: null, commits: [{ sha: head, parents: [], refs: [{ name: 'main', kind: 'branch', current: true }], author: 'Ada', authorTime: 1_700_000_000_000, subject: 'root' }] })
      case '/api/vcs.tree':
        reads.tree.push([query.searchParams.get('scope'), query.searchParams.get('path')])
        return json(LISTINGS[query.searchParams.get('path') ?? ''] ?? { kind: 'missing', path: query.searchParams.get('path') })
      case '/api/vcs.file': {
        reads.file.push([query.searchParams.get('scope'), query.searchParams.get('path')])
        return json({ kind: 'text', path: query.searchParams.get('path'), text: 'one\ntwo\n', lines: 2, oid: 'f'.repeat(40) })
      }
      default:
        return json({
          kind: 'text', path: query.searchParams.get('path') ?? 'src/a.js', before: true, after: true,
          hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' one', '-zwei', '+two'] }],
        })
    }
  }

  await withHarness({ width: 1000 }, async harness => {
    globalThis.fetch = fetchImpl
    const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
    harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'session-browse', t, locale: 'en-US', focusRequest: 1 }))
    await harness.settle()
    await harness.settle()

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
    assert.equal(harness.document.body.querySelector('.vcs-browse'), null)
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
    await harness.settle()
    assert.ok(harness.document.body.querySelector('.vcs-browse') !== null)
    assert.equal(filesTab().props.tabIndex, 0)
    harness.keyDown(filesTab(), 'ArrowLeft')
    await harness.settle()
    assert.equal(harness.document.body.querySelector('.vcs-browse'), null)
    assert.equal(String(harness.document.body.querySelector('[data-scope="changes"]').getAttribute('aria-checked')), 'true')
    assert.equal(filesTab().props.tabIndex, -1)
  })
})

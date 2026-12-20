/**
 * Following one file along the timeline in the fake DOM: the pin and `p`
 * start and stop it, the scope row names it, and the followed file stays open
 * and keeps its reading on nodes that changed it and on nodes that did not.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { fakeStorage, loadClientModule, t, textOf, withHarness } from './.helpers/keyboard-harness.mts'

const NEW = 'b'.repeat(40)
const OLD = 'a'.repeat(40)
const SUBJECTS = { [NEW]: 'theme', [OLD]: 'notes' }
// The newer commit changes `a.js` and `src/b.js`; the older one only `README.md`.
const FILES = {
  [NEW]: [{ path: 'a.js', status: 'M', added: 1, deleted: 1 }, { path: 'src/b.js', status: 'M', added: 1, deleted: 0 }],
  [OLD]: [{ path: 'README.md', status: 'M', added: 1, deleted: 1 }],
}

/** A working tree on two commits, served by a fake Host that records its reads. */
function twoCommits(capabilities = GIT_CAPABILITIES, fixture = {}) {
  const reads = { file: [], compare: [], diff: [] }
  const json = body => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = async (url, options) => {
    const query = new URL(url, 'http://127.0.0.1')
    const rev = query.searchParams.get('rev')
    const path = query.searchParams.get('path')
    const repo = query.searchParams.get('repo') ?? '/repo'
    switch (query.pathname) {
      case '/api/vcs.repositories':
        return json({ cwd: '/repo', truncated: false, repositories: (fixture.repos ?? ['/repo']).map(root => ({
          path: root, name: root.slice(1), enclosing: root === '/repo', vcs: 'git', capabilities,
        })) })
      case '/api/vcs.status':
        return json({
          repo: { path: repo, name: repo.slice(1) }, vcs: 'git', capabilities,
          branch: { name: 'main', oid: NEW, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
          groups: fixture.groups ?? { staged: [], unstaged: [], untracked: [] }, total: fixture.total ?? 0, truncated: false,
        })
      case '/api/vcs.log':
        return json({ truncated: false, nextSkip: null, commits: [NEW, OLD].map((sha, at) => ({
          sha, parents: at === 0 ? [OLD] : [], refs: at === 0 ? [{ name: 'main', kind: 'branch', current: true }] : [],
          author: 'Ada', authorTime: 1_700_000_000_000 - at, subject: SUBJECTS[sha],
        })) })
      case '/api/vcs.commit': {
        const sha = query.searchParams.get('sha')
        return json({ truncated: false, commit: {
          sha, parents: sha === NEW ? [OLD] : [], refs: [], author: 'Ada', authorTime: 1_700_000_000_000,
          committer: 'Ada', committerTime: 1_700_000_000_000, subject: SUBJECTS[sha], message: '', files: fixture.files?.[sha] ?? FILES[sha],
        } })
      }
      case '/api/vcs.tree':
        return json({ kind: 'dir', path: path ?? '', total: fixture.list?.length ?? 0, truncated: false, entries: fixture.list ?? [] })
      case '/api/vcs.file': {
        reads.file.push([rev, path])
        if (fixture.missing?.includes(rev)) return json({ kind: 'missing', path })
        const text = fixture.text ?? 'one\ntwo\nthree\n'
        return json({ kind: 'text', path, text, lines: text.trimEnd().split('\n').length, oid: 'f'.repeat(40) })
      }
      case '/api/vcs.compare':
        reads.compare.push([query.searchParams.get('baseRev'), rev, path])
        return json(await fixture.compare?.(rev, options.signal) ?? { kind: 'text', path, hunks: [] })
      default:
        if (query.pathname === '/api/vcs.diff') reads.diff.push([rev, path])
        if (fixture.diff !== undefined) return json(fixture.diff(rev, path))
        return json({
          kind: 'text', path: query.searchParams.get('path') ?? 'a.js', before: true, after: true,
          hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' one', '-zwei', '+two', ' three'] }],
        })
    }
  }
  return { reads, fetchImpl }
}

async function mountPanel(harness, fetchImpl, scopeId) {
  globalThis.fetch = fetchImpl
  // Import the public entry once so the panel and the handoff share their registry.
  // Its error boundary needs Component at definition time, but is not mounted here.
  harness.react.Component = class {}
  const { RepoAtelier, handoffReadingState } = await loadClientModule('src/react/index.ts', harness)
  harness.mount(harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', focusRequest: 1 }))
  await arrive(harness)
  return handoffReadingState
}

/** Let reads arrive, and bring every card into view. */
async function arrive(harness) {
  for (let round = 0; round < 3; round += 1) {
    await harness.settle()
    for (const observer of harness.intersections) observer.trigger(() => true)
  }
  await harness.settle()
}

/** Start at a real body stop, leaving the keyboard in History for the move. */
async function readSecondLine(harness, fixture, scope = 'follow-lines') {
  const { reads, fetchImpl } = twoCommits(GIT_CAPABILITIES, fixture)
  await mountPanel(harness, fetchImpl, scope)
  const body = harness.document.body
  harness.mouseClick(body.querySelector('[data-row-key="commit|a.js"]'))
  await arrive(harness)
  harness.mouseClick(body.querySelector('[data-diff-new="2"]'))
  harness.keyDown(harness.document.activeElement, 'p')
  await arrive(harness)
  harness.keyDown(harness.document.activeElement, 'Escape')
  await harness.settle()
  const select = async at => {
    harness.mouseClick(body.querySelectorAll('.vcs-timeline-row')[at])
    await arrive(harness)
  }
  const enter = async () => {
    assert.ok(harness.document.activeElement?.classList.contains('vcs-timeline-row'), 'arrival leaves focus in History')
    harness.keyDown(harness.document.activeElement, 'ArrowRight')
    await harness.settle()
    return harness.document.activeElement
  }
  return { reads, select, enter, body }
}

test('a single comparison moves the cursor both ways and unpinning leaves the unchanged card open here', async () => {
  await withHarness({ width: 1200 }, async harness => {
    const { reads, select, enter, body } = await readSecondLine(harness, {
      compare: rev => ({ kind: 'text', hunks: rev === OLD
        ? [{ oldStart: 0, newStart: 1, lines: ['+first'] }]
        : [{ oldStart: 1, newStart: 0, lines: ['-first'] }] }),
    })
    await select(2)
    assert.deepEqual(reads.compare, [[NEW, OLD, 'a.js']])
    assert.equal((await enter()).getAttribute('data-file-line'), '3')
    await select(1)
    assert.deepEqual(reads.compare.at(-1), [OLD, NEW, 'a.js'])
    assert.equal((await enter()).getAttribute('data-diff-new'), '2')
    await select(2)
    harness.mouseClick(body.querySelector('.vcs-follow-chip-stop'))
    await arrive(harness)
    assert.equal(body.querySelector('.vcs-follow-chip'), null)
    assert.equal(body.querySelector('[data-file-key="tree|a.js"]')?.getAttribute('data-open'), 'true')
    await select(1)
    await select(2)
    assert.equal(body.querySelector('[data-file-key="tree|a.js"]'), null)
    assert.equal(reads.compare.length, 3)
  })
})

test('a fast second move cancels the first and compares against the last line actually read', async () => {
  await withHarness({ width: 1200 }, async harness => {
    const stale = Promise.withResolvers()
    let signal
    const { reads, select, enter } = await readSecondLine(harness, {
      compare: (rev, request) => {
        if (rev === OLD) {
          signal = request
          return stale.promise
        }
        return { kind: 'text', hunks: [{ oldStart: 1, newStart: 0, lines: ['-first'] }] }
      },
    })
    await select(2)
    assert.equal(signal?.aborted, false)
    await select(0)
    assert.equal(signal.aborted, true)
    stale.resolve({ kind: 'text', hunks: [{ oldStart: 0, newStart: 1, lines: ['+stale'] }] })
    await arrive(harness)
    assert.deepEqual(reads.compare, [[NEW, OLD, 'a.js'], [NEW, null, 'a.js']])
    assert.equal((await enter()).getAttribute('data-file-line'), '1')
  })
})

test('missing and deleted versions keep the last readable base, and a failed comparison keeps its line', async () => {
  await withHarness({ width: 1200 }, async harness => {
    const { reads, select, enter, body } = await readSecondLine(harness, {
      files: { [OLD]: [{ path: 'a.js', status: 'D', added: 0, deleted: 3 }] },
      missing: [null],
      compare: () => ({ kind: 'missing' }),
      diff: rev => ({ kind: 'text', path: 'a.js', before: true, after: rev !== OLD, hunks: rev === OLD
        ? [{ oldStart: 1, oldLines: 3, newStart: 0, newLines: 0, lines: ['-one', '-two', '-three'] }]
        : [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' one', '-old', '+two'] }] }),
    })
    await select(2)
    assert.ok(body.querySelector('[data-file-key="commit|a.js"]')?.querySelector('[data-diff-line="del"]'))
    assert.equal(body.querySelector('[data-file-line]'), null)
    await select(0)
    const absent = body.querySelector('[data-file-key="tree|a.js"]')
    assert.match(textOf(absent), /browse.missing/u)
    assert.equal(absent.querySelector('[aria-label="browse.copy"]'), null)
    assert.ok(!reads.diff.some(([rev]) => rev === null), 'no diff request for a missing path on a clean checkout')
    await select(1)
    assert.deepEqual(reads.compare, [[NEW, OLD, 'a.js'], [NEW, null, 'a.js']], 'return to the base needs no third comparison')
    assert.equal((await enter()).getAttribute('data-diff-new'), '2')
  })
  await withHarness({ width: 1200 }, async harness => {
    const { select, enter } = await readSecondLine(harness, { compare: () => { throw new Error('offline') } })
    await select(2)
    assert.equal((await enter()).getAttribute('data-file-line'), '2')
  })
})

test('the saved reading stays on its own card on restore, even when another path is followed', async () => {
  await withHarness({ width: 1200 }, async harness => {
    const storage = fakeStorage()
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
    const { fetchImpl, reads } = twoCommits()
    storage.setItem('vcs:restore', JSON.stringify({
      repo: '/repo', node: NEW, nodeChosen: true, anchor: { key: 'commit|src/b.js', offset: 0 },
      follow: { path: 'a.js', reading: 'source', anchor: { line: 2, version: { root: '/repo', rev: OLD, scope: 'commit' } } },
    }))
    await mountPanel(harness, fetchImpl, 'restore')
    const body = harness.document.body
    assert.ok(body.querySelector('[data-file-key="commit|a.js"]').querySelector('[data-file-line]'))
    harness.keyDown(harness.document.activeElement, 'ArrowRight')
    await harness.settle()
    assert.equal(harness.document.activeElement.dataset.rowKey, 'commit|src/b.js')
    assert.deepEqual(reads.compare, [])
  })
})

test('separate staging opens both real cards, maps into unstaged and never lists a third copy', async () => {
  for (const mixed of [true, false]) {
    await withHarness({ width: 1200 }, async harness => {
      const storage = fakeStorage()
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
      storage.setItem('vcs:split', JSON.stringify({ repo: '/repo', node: NEW, nodeChosen: true, mergeStaging: false }))
      const changed = FILES[NEW].slice(0, 1)
      const { select, enter, body, reads } = await readSecondLine(harness, {
        groups: { staged: changed, unstaged: mixed ? changed : [], untracked: [] }, total: 1,
        list: [{ type: 'file', path: 'a.js', name: 'a.js' }],
      }, 'split')
      harness.mouseClick(body.querySelector('[data-scope="files"]'))
      await select(0)
      const card = key => body.querySelector(`[data-file-key="${key}|a.js"]`)
      assert.equal(card('tree'), null)
      assert.equal(card('staged')?.getAttribute('data-open'), 'true')
      assert.equal(card('unstaged')?.getAttribute('data-open'), mixed ? 'true' : undefined)
      const line = await enter()
      assert.equal(line.getAttribute('data-diff-new'), '2')
      assert.ok(card(mixed ? 'unstaged' : 'staged').contains(line))
      assert.equal(reads.compare.length, 1)
    })
  }
})

test('a comparison landing inside a collapsed trailing gap keeps it closed and puts the cursor on the gap', async () => {
  await withHarness({ width: 1200 }, async harness => {
    const { select, enter, body } = await readSecondLine(harness, {
      files: { [OLD]: FILES[NEW].slice(0, 1) },
      text: 'first\ntwo\nthree\nfour\nfive\nsix\n',
      compare: () => ({ kind: 'text', hunks: [{ oldStart: 0, newStart: 1, lines: ['+a', '+b', '+c', '+d'] }] }),
      diff: rev => ({ kind: 'text', path: 'a.js', before: true, after: true, newOid: 'f'.repeat(40), hunks: rev === OLD
        ? [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: ['-one', '+first', ' two', ' three', ' four'] }]
        : [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' first', '-old', '+two'] }] }),
    })
    await select(2)
    const gap = await enter()
    assert.equal(gap.getAttribute('data-gap-start'), '5')
    assert.equal(gap.getAttribute('data-gap-end'), '6')
    assert.equal(body.querySelector('[data-diff-new="5"]'), null)
  })
})

test('switching repositories keeps independent follows, even on identical commits', async () => {
  await withHarness({ width: 1350 }, async harness => {
    const { body, reads } = await readSecondLine(harness, { repos: ['/repo', '/other'] })
    const switchTo = async repo => {
      harness.mouseClick(body.querySelector(`[data-overview-key="repo:${repo}"]`))
      await arrive(harness)
    }
    const chip = () => body.querySelector('.vcs-follow-chip')
    assert.match(textOf(chip()), /a\.js/u)
    await switchTo('/other')
    assert.equal(chip(), null)
    harness.mouseClick(body.querySelector('[data-row-key="commit|src/b.js"]'))
    await arrive(harness)
    harness.mouseClick(body.querySelector('.vcs-follow-pin'))
    await arrive(harness)
    assert.match(textOf(chip()), /b\.js/u)
    await switchTo('/repo')
    assert.match(textOf(chip()), /a\.js/u)
    await switchTo('/other')
    assert.match(textOf(chip()), /b\.js/u)
    assert.deepEqual(reads.compare, [])
  })
})

test('a warm handoff restores the same node and retains the repository it replaces', async () => {
  await withHarness({ width: 1350 }, async harness => {
    const storage = fakeStorage()
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
    const { fetchImpl, reads } = twoCommits(GIT_CAPABILITIES, { repos: ['/repo', '/other'] })
    const handoff = await mountPanel(harness, fetchImpl, 'destination')
    const body = harness.document.body
    for (const [repo, path, line] of [['/repo', 'a.js', 2], ['/repo', 'a.js', 3], ['/other', 'src/b.js', 1]]) {
      storage.setItem('vcs:source', JSON.stringify({
        repo, node: NEW, nodeChosen: true, anchor: { key: `commit|${path}`, offset: 10 },
        follow: { path, reading: 'source', anchor: { line, version: { root: repo, rev: NEW, scope: 'commit' } } },
      }))
      assert.equal(handoff('source', 'destination', {}, storage), true)
      await arrive(harness)
      assert.ok(textOf(body.querySelector('.vcs-follow-chip')).includes(path.split('/').at(-1)))
      const selected = body.querySelectorAll('.vcs-timeline-row').find(row => String(row.getAttribute('aria-current')) === 'true')
      selected.focus()
      harness.keyDown(selected, 'ArrowRight')
      await harness.settle()
      const active = harness.document.activeElement
      assert.equal(active.getAttribute('data-file-line'), String(line), `${repo} ${path} ${line}: ${active.getAttribute('class')} ${active.dataset.rowKey}`)
      harness.keyDown(harness.document.activeElement, 'Escape')
    }
    harness.mouseClick(body.querySelector('[data-overview-key="repo:/repo"]'))
    await arrive(harness)
    assert.match(textOf(body.querySelector('.vcs-follow-chip')), /a\.js/u)
    assert.deepEqual(reads.compare, [])
  })
})

test('a background watch refresh after a warm handoff keeps the restored follow line', async () => {
  await withHarness({ width: 1350 }, async harness => {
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
    const storage = fakeStorage()
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
    const { fetchImpl } = twoCommits(GIT_CAPABILITIES, { repos: ['/repo', '/other'] })
    const handoff = await mountPanel(harness, fetchImpl, 'destination-watch')
    const body = harness.document.body
    storage.setItem('vcs:source', JSON.stringify({
      repo: '/repo', node: NEW, nodeChosen: true, anchor: { key: 'commit|a.js', offset: 10 },
      follow: { path: 'a.js', reading: 'source', anchor: { line: 2, version: { root: '/repo', rev: NEW, scope: 'commit' } } },
    }))
    assert.equal(handoff('source', 'destination-watch', {}, storage), true)
    await arrive(harness)
    sources.at(-1)?.dispatchEvent(new MessageEvent('invalidate', {
      data: JSON.stringify({ domains: ['working', 'history', 'repositories', 'activity'] }),
    }))
    await new Promise(resolve => { setTimeout(resolve, 180) })
    await arrive(harness)
    const selected = body.querySelectorAll('.vcs-timeline-row').find(row => String(row.getAttribute('aria-current')) === 'true')
    selected.focus()
    harness.keyDown(selected, 'ArrowRight')
    await harness.settle()
    assert.equal(harness.document.activeElement.getAttribute('data-file-line'), '2')
  })
})

test('comparison failure clamps the old line to the actual last line of a shorter source', async () => {
  await withHarness({ width: 1200 }, async harness => {
    const { select, enter } = await readSecondLine(harness, { text: 'last\n', compare: () => ({ kind: 'binary' }) })
    await select(2)
    assert.equal((await enter()).getAttribute('data-file-line'), '1')
  })
})

test('a followed file stays open and keeps its reading on every node, until the reader stops following it', async () => {
  const { reads, fetchImpl } = twoCommits()
  await withHarness({ width: 1200 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-follow')
    const body = harness.document.body
    const card = key => body.querySelector(`[data-file-key="${key}"]`)
    const head = key => body.querySelectorAll('.vcs-tree-row').find(element => element.dataset?.rowKey === key)
    const open = key => card(key) !== null && String(card(key).getAttribute('data-open')) === 'true'
    const pin = key => card(key)?.querySelector('[aria-label="follow.pin"]') ?? null
    const chip = () => body.querySelector('.vcs-follow-chip')
    const select = async subject => {
      harness.mouseClick(body.querySelectorAll('[data-timeline-index]').find(row => textOf(row).includes(subject)))
      await arrive(harness)
    }

    // A folded card offers no pin; an open one does.
    assert.equal(pin('commit|a.js'), null)
    harness.mouseClick(head('commit|a.js'))
    await arrive(harness)
    assert.ok(pin('commit|a.js') !== null)
    assert.equal(chip(), null)

    harness.mouseClick(pin('commit|a.js'))
    await arrive(harness)
    assert.equal(String(pin('commit|a.js').getAttribute('aria-pressed')), 'true')
    // The pin marks the follow, so the chip shows the bare file name and its button's name says the rest.
    assert.equal(textOf(chip().querySelector('.vcs-follow-chip-name')).trim(), 'a.js')
    assert.equal(chip().querySelector('.vcs-follow-chip-name').attributes.get('aria-label'), 'follow.chip:{"name":"a.js"}')

    // On a node that left it alone, it joins the tree as an open unchanged card read as source.
    await select('notes')
    assert.ok(open('tree|a.js'), 'the followed file is open where the node did not change it')
    assert.deepEqual(reads.file.at(-1), [OLD, 'a.js'])
    assert.equal(card('tree|a.js').querySelectorAll('[data-file-line]').length, 3)
    assert.equal(open('commit|README.md'), false, 'the node\'s own changes still start folded')
    assert.ok(chip() !== null)
    // The chip stays in the Step tools row while the tree scrolls, and its name returns to the card.
    const tree = body.querySelector('.vcs-tree')
    const tools = body.querySelector('.vcs-detail-toolbar').querySelector('.vcs-column-tools')
    tree.scrollTop = 100
    tree.props.onScroll({ currentTarget: tree })
    await harness.settle()
    assert.equal(body.querySelectorAll('.vcs-follow-chip').length, 1)
    assert.ok(tools.contains(chip()))
    assert.equal(tree.contains(chip()), false, 'the tree holds no scope row of its own')
    harness.mouseClick(chip().querySelector('.vcs-follow-chip-name'))
    await arrive(harness)
    assert.equal(harness.document.activeElement.dataset.rowKey, 'tree|a.js')
    assert.ok(tools.contains(chip()))

    // Back on a node that changed it, it is the changed row, open in its remembered reading.
    await select('theme')
    assert.ok(open('commit|a.js'))
    assert.equal(open('commit|src/b.js'), false)
    assert.equal(String(card('commit|a.js').querySelector('[data-reading="diff"]').getAttribute('aria-checked')), 'true')

    // Choosing its reading changes the follow, so the next changed node reads the same way.
    harness.mouseClick(card('commit|a.js').querySelector('[data-reading="source"]'))
    await arrive(harness)
    await select('notes')
    await select('theme')
    assert.equal(String(card('commit|a.js').querySelector('[data-reading="source"]').getAttribute('aria-checked')), 'true')

    // `p` on the cursor's file stops following and leaves the card open here; the next node no longer shows it.
    harness.mouseClick(card('commit|a.js').querySelectorAll('[data-file-line]')[1])
    await harness.settle()
    harness.keyDown(harness.document.activeElement, 'p')
    await arrive(harness)
    assert.equal(chip(), null)
    assert.ok(open('commit|a.js'), 'stopping keeps the card open on this node')
    assert.equal(String(pin('commit|a.js').getAttribute('aria-pressed')), 'false')
    assert.equal(String(card('commit|a.js').querySelector('[data-reading="source"]').getAttribute('aria-checked')), 'true',
      'and reading as it did')
    await select('notes')
    assert.equal(card('tree|a.js'), null)

    // `p` on a folded file follows it and opens it; collapsing the card stops the follow.
    await select('theme')
    harness.keyDown(head('commit|src'), 'j')
    await harness.settle()
    harness.keyDown(harness.document.activeElement, 'p')
    await arrive(harness)
    assert.ok(open('commit|src/b.js'))
    assert.equal(textOf(chip().querySelector('.vcs-follow-chip-name')).trim(), 'b.js')
    harness.mouseClick(head('commit|src/b.js'))
    await arrive(harness)
    assert.equal(chip(), null)
    assert.equal(open('commit|src/b.js'), false)

    // Collapse all stops it too.
    harness.keyDown(head('commit|src/b.js'), 'p')
    await arrive(harness)
    assert.ok(chip() !== null)
    harness.mouseClick(body.querySelector('[aria-label="tree.collapseAll"]'))
    await arrive(harness)
    assert.equal(chip(), null)
    assert.equal(open('commit|src/b.js'), false)

    // The chip's close button stops it and keeps the card open.
    harness.keyDown(head('commit|src/b.js'), 'p')
    await arrive(harness)
    harness.mouseClick(chip().querySelector('[aria-label="follow.stop"]'))
    await arrive(harness)
    assert.equal(chip(), null)
    assert.ok(open('commit|src/b.js'))

    // Following another file replaces the follow.
    harness.keyDown(head('commit|src/b.js'), 'p')
    await arrive(harness)
    harness.keyDown(head('commit|src/b.js'), '}')
    await harness.settle()
    harness.keyDown(harness.document.activeElement, 'p')
    await arrive(harness)
    assert.equal(textOf(chip().querySelector('.vcs-follow-chip-name')).trim(), 'a.js')
    assert.equal(String(pin('commit|src/b.js').getAttribute('aria-pressed')), 'false')

    // Rejected: `p` on a directory row follows nothing.
    harness.mouseClick(chip().querySelector('[aria-label="follow.stop"]'))
    await arrive(harness)
    harness.keyDown(head('commit|a.js'), 'Home')
    await harness.settle()
    assert.equal(harness.document.activeElement?.dataset?.rowKey, 'commit|src')
    harness.keyDown(harness.document.activeElement, 'p')
    await arrive(harness)
    assert.equal(chip(), null)
  })
})

test('a repository that cannot read sources offers no following', async () => {
  const { fetchImpl } = twoCommits({ ...GIT_CAPABILITIES, browse: false })
  await withHarness({ width: 1200 }, async harness => {
    await mountPanel(harness, fetchImpl, 'session-follow-none')
    const body = harness.document.body
    const head = key => body.querySelectorAll('.vcs-tree-row').find(element => element.dataset?.rowKey === key)
    harness.mouseClick(head('commit|a.js'))
    await arrive(harness)
    assert.equal(body.querySelector('[aria-label="follow.pin"]'), null)
    harness.keyDown(head('commit|a.js'), 'p')
    await arrive(harness)
    assert.equal(body.querySelector('.vcs-follow-chip'), null)
  })
})

test('a repository that cannot list files names Step by its changes, even when the Session reads all files', async () => {
  for (const [capabilities, expected] of [[GIT_CAPABILITIES, 'layout.history.files'], [{ ...GIT_CAPABILITIES, browse: false }, 'layout.history.changes']]) {
    await withHarness({ width: 1200 }, async harness => {
      const storage = fakeStorage()
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
      storage.setItem('vcs:step-name', JSON.stringify({ repo: '/repo', node: NEW, nodeChosen: true, detailView: 'files' }))
      const { fetchImpl } = twoCommits(capabilities)
      await mountPanel(harness, fetchImpl, 'step-name')
      const body = harness.document.body
      assert.equal(body.querySelector('.vcs-layout-button').attributes.get('aria-description'), expected)
      assert.equal(body.querySelector('[data-scope="files"]') !== null, capabilities.browse)
    })
  }
})

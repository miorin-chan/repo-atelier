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

/** A clean working tree on two commits, served by a fake Host that records its reads. */
function twoCommits(capabilities = GIT_CAPABILITIES, fixture = {}) {
  const reads = { file: [], compare: [], diff: [] }
  const json = body => ({ ok: true, status: 200, async json() { return body } })
  const fetchImpl = async (url, options) => {
    const query = new URL(url, 'http://127.0.0.1')
    const rev = query.searchParams.get('rev')
    const path = query.searchParams.get('path')
    switch (query.pathname) {
      case '/api/vcs.repositories':
        return json({ cwd: '/repo', truncated: false, repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities }] })
      case '/api/vcs.status':
        return json({
          repo: { path: '/repo', name: 'repo' }, vcs: 'git', capabilities,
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
      case '/api/vcs.file':
        reads.file.push([rev, path])
        if (fixture.missing?.includes(rev)) return json({ kind: 'missing', path })
        return json({ kind: 'text', path, text: fixture.text ?? 'one\ntwo\nthree\n', lines: 3, oid: 'f'.repeat(40) })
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
  const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
  const { clearListingCache } = await loadClientModule('src/react/detail/listings.ts', harness)
  clearListingCache()
  harness.mount(harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', focusRequest: 1 }))
  await arrive(harness)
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
    assert.match(textOf(chip()), /follow\.chip:\{"name":"a\.js"\}/u)

    // On a node that left it alone, it joins the tree as an open unchanged card read as source.
    await select('notes')
    assert.ok(open('tree|a.js'), 'the followed file is open where the node did not change it')
    assert.deepEqual(reads.file.at(-1), [OLD, 'a.js'])
    assert.equal(card('tree|a.js').querySelectorAll('[data-file-line]').length, 3)
    assert.equal(open('commit|README.md'), false, 'the node\'s own changes still start folded')
    assert.ok(chip() !== null)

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
    assert.match(textOf(chip()), /"name":"b\.js"/u)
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
    assert.match(textOf(chip()), /"name":"a\.js"/u)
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

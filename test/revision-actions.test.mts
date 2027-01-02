/** Revision dialogs, wire requests and readback through the mounted React panel. */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { act } from 'react'
import { JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import { mountPanel } from './.helpers/jujutsu-panel.mts'

const scopeId = 'session-revisions'
const repo = '/source tree'
const workspace = 'default'
const fingerprint = '1'.repeat(64)
const rechecked = '2'.repeat(64)

interface RevisionPoint {
  sha: string
  changeId: string
  description: string
  parents: string[]
  conflict: boolean
  empty: boolean
  immutable: boolean
  bookmarks: string[]
}

function point(hash: string, id: string, description: string, parents: RevisionPoint[], bookmarks: string[] = []): RevisionPoint {
  return { sha: hash.repeat(40), changeId: id.repeat(32), description, parents: parents.map(parent => parent.sha),
    conflict: false, empty: false, immutable: false, bookmarks }
}

const base = point('a', 'p', 'Previous work\n', [])
const source = point('b', 'q', 'Improve search\n\nHandle spaces\n', [base], ['search'])
const working = point('c', 'r', 'Continue work\n', [source])
const other = point('d', 's', 'Alternate line\n', [base])
const head = working.sha
const target = source.sha
const paths = ['src/名字 with spaces.ts', 'tests/search.ts']
const read = { method: 'GET', scopeId, repo, selected: repo, head, target }
const write = { method: 'POST', scopeId, repo, selected: [repo], head, target, workspace, fingerprint }

interface PanelResult {
  focus: RevisionPoint
  current?: RevisionPoint
  rows: RevisionPoint[]
  remainder?: RevisionPoint
  conflicts?: string[]
}

interface PanelOptions {
  inspect?: (request: Record<string, string>, signal: AbortSignal | undefined) => Record<string, unknown> | Promise<Record<string, unknown>>
  result?: PanelResult
  fail?: (request: Record<string, unknown>) => Response | Promise<Response>
  initial?: RevisionPoint
}

/** A test supplies just the graph visible after its operation, independently of the posted body. */
async function panel(context: TestContext, { inspect = () => ({}), result, fail, initial = working }: PanelOptions = {}) {
  let checkout = initial
  let history = initial === source ? [source, other, base] : [initial, source, other, base]
  const calls: Array<Record<string, unknown>> = []
  const reads: Array<string | null> = []
  const details: Array<string | null> = []
  const unexpected: unknown[] = []
  const capabilities = { ...JUJUTSU_CAPABILITIES, revisionOps: true }
  const fetch = async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    if (pathname === '/api/vcs.revision' && init.method === 'POST') {
      const request = { method: 'POST', ...JSON.parse(String(init.body)) }
      calls.push(request)
      if (fail) return fail(request)
      const { focus, current = working, rows, remainder, conflicts = [] } = result!
      checkout = current
      history = rows
      return Response.json({ action: request.action, target, head: current.sha, changeId: current.changeId,
        focus: focus.sha, focusChangeId: focus.changeId, remainder: remainder?.sha, conflicts })
    }
    const commits = history.map(item => ({ sha: item.sha, changeId: item.changeId, parents: item.parents,
      subject: item.description.split('\n')[0], refs: item.bookmarks.map(name => ({ kind: 'bookmark', name })),
      conflict: item.conflict, workingCopy: item.sha === checkout.sha, author: 'Ada', authorTime: 1700000000000 }))
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo, repositories: [{ path: repo, name: 'source tree',
        vcs: 'jujutsu', enclosing: true, capabilities, worktrees: [{ path: repo, name: workspace, head: checkout.sha }] }] })
      case '/api/vcs.status':
        reads.push(searchParams.get('readOnly'))
        return Response.json({ defaultNode: '@', capabilities, workingCopy: { node: '@', commitId: checkout.sha,
          changeId: checkout.changeId, refs: [], conflict: checkout.conflict, summary: { changed: 0, added: 0, deleted: 0 } } })
      case '/api/vcs.log': return Response.json({ commits })
      case '/api/vcs.commit': {
        const sha = searchParams.get('sha')
        details.push(sha)
        return Response.json({ commit: { parents: [], ...commits.find(row => row.sha === sha), files: [] } })
      }
      case '/api/vcs.revision': {
        const request: Record<string, string> = { method: 'GET', ...Object.fromEntries(searchParams) }
        if (searchParams.getAll('selected').length !== 1) unexpected.push(searchParams.toString())
        calls.push(request)
        const destination = history.find(item => item.sha === request.destination)
        const needsDestination = request.action === 'rebase' || request.action === 'squash'
        return Response.json({ workspace, head: initial.sha, source, destination, affected: 2, affectedWorkspaces: [], bookmarks: [],
          mayAbandon: false, files: request.action === 'split' ? paths : [], fingerprint,
          blocked: needsDestination && !destination ? 'destination' : null, ...await inspect(request, init.signal ?? undefined) })
      }
    }
    unexpected.push([init.method, pathname])
    return new Response(null, { status: 404 })
  }
  const view = await mountPanel(context, scopeId, fetch)
  context.after(() => {
    assert.deepEqual(unexpected, [])
    assert.ok(reads.length > 0 && reads.every(value => value === '1'), 'refreshes must not snapshot')
  })
  const { query, click, choose } = view
  const row = (revision: RevisionPoint) => [...document.querySelectorAll('.vcs-timeline-row')]
    .find(node => (node as HTMLElement).title.includes(revision.changeId))!
  const open = async (action: string, opened = false) => {
    if (opened) await click(row(source))
    const menu = row(source).closest('.vcs-timeline-head')!.querySelector('.vcs-change-actions')
    assert.ok(menu, 'expected a revision menu')
    await click(menu)
    assert.deepEqual(calls, [], 'opening the menu does not inspect or write')
    await choose(action)
  }
  const dialog = () => query('.vcs-revision-dialog')
  const submit = () => dialog().querySelector('[type="submit"]')
  const cancel = () => dialog().querySelector('.vcs-dialog-actions [type="button"]')
  const alert = () => dialog()?.querySelector('[role="alert"]')?.textContent
  const destination = () => query('#vcs-revision-destination')
  const description = () => query('#vcs-revision-description')
  const option = () => query('.vcs-revision-option input[type="checkbox"]')
  const checkResult = (action: string) => {
    const { focus, current = working } = result!
    assert.ok(!dialog())
    assert.deepEqual(reads, ['1', '1'])
    assert.equal(details.at(-1), focus.sha)
    assert.equal(row(focus).getAttribute('aria-current'), 'true')
    assert.ok(row(current).classList.contains('vcs-working-copy-row'))
    assert.ok(view.notice()!.includes(`revision.done.${action}`))
    assert.ok(view.notice()!.includes(`${focus.changeId.slice(0, 8)} · ${focus.sha.slice(0, 7)}`))
  }
  return { ...view, open, calls, reads, dialog, submit, cancel, alert, destination, description, option, checkResult }
}

for (const action of ['duplicate', 'revert']) {
  test(`${action} from the open row’s menu selects the new change and leaves @ in place`, async context => {
    const copy = action === 'duplicate' ? point('e', 't', source.description, [base]) : point('e', 't', 'Revert search', [working])
    const { open, calls, dialog, submit, cancel, checkResult } = await panel(context, {
      inspect: () => ({ affected: 0, source: { ...source, immutable: true } }),
      result: { focus: copy, rows: [copy, working, source, other, base] },
    })
    await open(action, true)
    assert.deepEqual(calls, [{ ...read, action }])
    assert.match(dialog().textContent, /Improve search/u)
    assert.ok(dialog().textContent.includes(`revision.hint.${action}`))
    assert.ok(document.activeElement === cancel())
    await act(async () => { submit().click(); submit().click() })
    assert.deepEqual(calls, [{ ...read, action }, { ...write, action }])
    checkResult(action)
  })
}

for (const action of ['insertBefore', 'insertAfter']) {
  test(`${action} from a row warns about leaving an empty checkout and follows the inserted @`, async context => {
    const before = action === 'insertBefore'
    const inserted = { ...point('e', 't', '', [before ? base : source]), empty: true }
    const moved = { ...source, sha: 'f'.repeat(40), parents: [inserted.sha] }
    const { open, dialog, click, submit, checkResult, calls } = await panel(context, {
      initial: { ...working, description: '', empty: true },
      inspect: () => ({ mayAbandon: true, affected: before ? 2 : 1 }),
      result: { focus: inserted, current: inserted, rows: before ? [moved, inserted, other, base] : [inserted, source, other, base] },
    })
    await open(action)
    assert.match(dialog().textContent, /change.abandon/u)
    await click(submit())
    assert.deepEqual(calls, [{ ...read, action }, { ...write, action }])
    checkResult(action)
  })
}

test('rebase checks the chosen destination and descendants together before allowing a write', async context => {
  const action = 'rebase'
  const pending = Promise.withResolvers<Record<string, unknown>>()
  const focus = { ...point('e', 'q', source.description, [other], ['search']), conflict: true }
  const current = { ...point('f', 'r', working.description, [focus]), conflict: true }
  const { open, submit, query, fill, destination, click, option, calls, checkResult, notice, dialog } = await panel(context, {
    inspect: request => request.descendants ? pending.promise : {},
    result: { focus, current, rows: [current, focus, other, base], conflicts: [focus.sha, current.sha] },
  })
  await open(action)
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  assert.ok(!option().checked)
  await fill(destination(), 'Alternate')
  assert.ok(!query(`[data-revision-destination="${base.sha}"]`))
  await click(query(`[data-revision-destination="${other.sha}"]`))
  assert.notEqual(submit().getAttribute('aria-disabled'), 'true')
  await click(option())
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  const check = { ...read, action, destination: other.sha }
  const previews = [{ ...read, action }, check, { ...check, descendants: 'true' }]
  assert.deepEqual(calls, previews)
  await act(async () => pending.resolve({ fingerprint: rechecked, bookmarks: ['release'] }))
  assert.match(dialog().textContent, /revision.bookmarks.*release/u)
  assert.match(dialog().textContent, /revision.affected.*2/u)
  await click(submit())
  assert.deepEqual(calls, [...previews, { ...write, action, destination: other.sha, descendants: true, fingerprint: rechecked }])
  checkResult(action)
  assert.match(notice()!, /revision.conflictCount.other.*2/u)
})

test('rebase cannot reuse a late approval for another destination after a cycle rejection', async context => {
  const action = 'rebase'
  const pending = Promise.withResolvers<Record<string, unknown>>()
  const { open, fill, destination, click, option, submit, calls, alert } = await panel(context, {
    inspect: request => {
      if (request.destination === other.sha) return pending.promise
      if (request.destination === head) return { blocked: 'cycle' }
      return {}
    },
  })
  await open(action)
  await click(option())
  await fill(destination(), other.sha)
  await fill(destination(), head)
  await act(async () => pending.resolve({ fingerprint: rechecked }))
  assert.equal(alert(), 'revision.blocked.cycle')
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  const check = { ...read, action, descendants: 'true' }
  assert.deepEqual(calls, [{ ...read, action }, check, { ...check, destination: other.sha }, { ...check, destination: head }])
})

test('a rebase reporting a different change id cannot announce success or replay the write', async context => {
  const action = 'rebase'
  const focus = point('e', 'z', source.description, [other], ['search'])
  const current = point('f', 'r', working.description, [base])
  const { open, fill, destination, click, submit, calls, alert, notice, reads, dialog } = await panel(context, {
    result: { focus, current, rows: [current, focus, other, base] },
  })
  await open(action)
  await fill(destination(), other.sha)
  await click(submit())
  assert.ok(dialog(), 'the original confirmation must remain open for an unverified result')
  assert.ok(!notice())
  assert.equal(alert(), 'change.unknown')
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  assert.deepEqual(calls, [{ ...read, action }, { ...read, action, destination: other.sha },
    { ...write, action, destination: other.sha }])
  assert.deepEqual(reads, ['1', '1'])
})

test('squash accepts a pasted SHA, combines both descriptions and submits the edited text verbatim', async context => {
  const action = 'squash'
  const text = 'New title\n\nKeep details\n'
  const focus = point('e', 'p', text, [], ['search'])
  const current = point('f', 'r', working.description, [focus])
  const { open, submit, fill, destination, description, click, calls, checkResult, dialog } = await panel(context, {
    inspect: request => request.destination ? { affected: 4, fingerprint: rechecked } : {},
    result: { focus, current, rows: [current, { ...other, sha: '1'.repeat(40), parents: [focus.sha] }, focus] },
  })
  await open(action)
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await fill(destination(), base.sha)
  assert.equal(description().value, 'Previous work\n\nImprove search\n\nHandle spaces')
  assert.match(dialog().textContent, /revision.squashBookmarks.*search/u)
  await fill(description(), text)
  await click(submit())
  assert.deepEqual(calls, [{ ...read, action }, { ...read, action, destination: base.sha },
    { ...write, action, destination: base.sha, description: text, fingerprint: rechecked }])
  checkResult(action)
})

test('split requires a proper file subset, preserves the source change and reports the remaining child', async context => {
  const action = 'split'
  const text = 'Extract search\n\nMove docs to the child'
  const focus = point('e', 'q', text, [base])
  const remainder = point('f', 't', source.description, [focus], ['search'])
  const current = point('1', 'r', working.description, [remainder])
  const { open, submit, description, click, fill, dialog, calls, checkResult, notice } = await panel(context, {
    result: { focus, remainder, current, rows: [current, remainder, focus, other, base] },
  })
  await open(action)
  const files = dialog().querySelectorAll('.vcs-revision-files input[type="checkbox"]')
  assert.equal(files.length, 2)
  assert.ok([...files].every(item => !item.checked))
  assert.equal(description().value, '')
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  assert.match(dialog().textContent, /revision.splitBookmarks.*search/u)
  assert.match(dialog().textContent, /revision.splitRemainder/u)
  await click(submit())
  await click(files[0])
  await click(files[1])
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  assert.match(dialog().textContent, /revision.subset/u)
  await click(submit())
  await click(files[1])
  await fill(description(), text)
  await click(submit())
  assert.deepEqual(calls, [{ ...read, action }, { ...write, action, files: [paths[0]], description: text }])
  checkResult(action)
  assert.match(notice()!, /remainder.*fffffff/u)
})

test('splitting @ keeps the rewritten original selected while the remaining child becomes @', async context => {
  const action = 'split'
  const focus = point('e', 'q', '', [base])
  const remainder = point('f', 't', source.description, [focus], ['search'])
  const { open, submit, click, dialog, calls, checkResult } = await panel(context, {
    initial: source,
    inspect: () => ({ affected: 1 }),
    result: { focus, remainder, current: remainder, rows: [remainder, focus, other, base] },
  })
  await open(action)
  assert.match(dialog().textContent, /revision.splitHead/u)
  await click(dialog().querySelector('.vcs-revision-files input'))
  await click(submit())
  assert.deepEqual(calls, [{ ...read, action, head: target },
    { ...write, action, head: target, files: [paths[0]], description: '' }])
  checkResult(action)
})

test('abandon previews moving bookmarks instead of deleting them and follows the actual checkout', async context => {
  const action = 'abandon'
  const current = point('e', 'r', working.description, [base])
  const { open, option, click, submit, dialog, calls, checkResult } = await panel(context, {
    inspect: request => request.retainBookmarks ? { fingerprint: rechecked } : {},
    result: { focus: current, current, rows: [current, other, { ...base, bookmarks: ['search'] }] },
  })
  await open(action)
  assert.ok(!option().checked)
  assert.match(dialog().textContent, /revision.deleteBookmarks.*search/u)
  await click(option())
  assert.doesNotMatch(dialog().textContent, /revision.deleteBookmarks/u)
  assert.match(dialog().textContent, /revision.moveBookmarks.*search/u)
  await click(submit())
  assert.deepEqual(calls, [{ ...read, action }, { ...read, action, retainBookmarks: 'true' },
    { ...write, action, retainBookmarks: true, fingerprint: rechecked }])
  checkResult(action)
})

test('abandoning @ warns about replacement and follows the new empty checkout', async context => {
  const action = 'abandon'
  const current = { ...point('e', 't', '', [base]), empty: true }
  const { open, click, submit, dialog, calls, checkResult } = await panel(context, {
    initial: source,
    inspect: () => ({ affected: 1 }),
    result: { focus: current, current, rows: [current, other, base] },
  })
  await open(action)
  assert.match(dialog().textContent, /revision.replaceHead/u)
  assert.match(dialog().textContent, /revision.deleteBookmarks.*search/u)
  await click(submit())
  assert.deepEqual(calls, [{ ...read, action, head: target }, { ...write, action, head: target }])
  checkResult(action)
})

const blockCases: Array<[string, string, RegExp]> = [
  ['abandon', 'shared', /revision.blocked.shared.*review/u],
  ['split', 'immutable', /revision.blocked.immutable/u],
  ['split', 'gitIndex', /revision.blocked.gitIndex/u],
  ['insertAfter', 'conflict', /revision.blocked.conflict/u],
  ['revert', 'empty', /revision.blocked.empty/u],
  ['duplicate', 'unknown', /change.unsafe/u],
]
for (const [action, blocked, message] of blockCases) {
  test(`${action} rejects ${blocked} before any write or refresh`, async context => {
    const { open, alert, submit, calls, reads, click } = await panel(context, { inspect: () => ({ blocked,
      source: { ...source, immutable: blocked === 'immutable', empty: blocked === 'empty' },
      affectedWorkspaces: blocked === 'shared' ? ['review'] : [],
    }) })
    await open(action)
    assert.match(alert(), message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.deepEqual(calls, [{ ...read, action }])
    assert.deepEqual(reads, ['1'])
  })
}

test('a changed source in a preview expires the confirmation without submitting it', async context => {
  const { open, submit, alert, click, calls } = await panel(context, { inspect: () => ({ source: other }) })
  await open('duplicate')
  assert.equal(alert(), 'revision.expired')
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  assert.deepEqual(calls, [{ ...read, action: 'duplicate' }])
})

test('canceling a pending abandon aborts its preview and ignores a late answer', async context => {
  const pending = Promise.withResolvers<Record<string, unknown>>()
  let signal: AbortSignal | undefined
  const { open, cancel, submit, click, calls, reads, dialog, notice } = await panel(context, {
    inspect: (_, incoming) => {
      signal = incoming
      return pending.promise
    },
  })
  await open('abandon')
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(cancel())
  assert.ok(signal!.aborted)
  await act(async () => pending.resolve({}))
  assert.ok(!dialog() && !notice())
  assert.deepEqual(calls, [{ ...read, action: 'abandon' }])
  assert.deepEqual(reads, ['1'])
})

const splitFailCases: Array<[string, () => Response, RegExp]> = [
  ['an expired confirmation', () => Response.json({ error: { code: 'worktree-stale' } }, { status: 409 }), /revision.expired/u],
  ['a late Git index change', () => Response.json({ error: { code: 'worktree-dirty' } }, { status: 409 }), /revision.blocked.gitIndex/u],
  ['a missing remainder', () => Response.json({ action: 'split', target, head, changeId: working.changeId,
    focus: 'e'.repeat(40), focusChangeId: source.changeId, conflicts: [] }), /change.unknown/u],
  ['a lost reply', () => { throw new TypeError('network') }, /change.unknown/u],
]
for (const [reason, fail, message] of splitFailCases) {
  test(`split after ${reason} keeps the file selection and draft without replaying the write`, async context => {
    const action = 'split'
    const text = 'Still editing\n\nDo not lose this'
    const { open, description, fill, query, submit, click, alert, notice, calls, reads } = await panel(context, { fail })
    const first = () => query('.vcs-revision-files input[type="checkbox"]')
    await open(action)
    await click(first())
    await fill(description(), text)
    await click(submit())
    assert.match(alert(), message)
    assert.ok(!notice())
    assert.ok(first().checked)
    assert.equal(description().value, text)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.deepEqual(calls, [{ ...read, action }, { ...write, action, files: [paths[0]], description: text }])
    assert.deepEqual(reads, ['1', '1'])
  })
}

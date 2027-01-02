/** Exercise the real panel, including the read/write boundary and the selected workspaces. */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { act } from 'react'
import { JUJUTSU_CAPABILITIES as capabilities } from '../dist/core/capabilities.js'
import { mountPanel } from './.helpers/jujutsu-panel.mts'

const scopeId = 'session-snapshot'
const repo = '/source tree'
const workspace = 'default'
const changeId = 'p'.repeat(32)
const head = 'a'.repeat(40)
const updated = 'b'.repeat(40)
const base = 'c'.repeat(40)
const fingerprint = '1'.repeat(64)
const impact = { workspace, head, changeId, fingerprint }
const success = { workspace, head: updated, changeId, changed: true }
const unchanged = { workspace, head, changeId, changed: false }
const request = { scopeId, repo, selected: [repo], head }
const record = { ...request, workspace, fingerprint }
const reject = (code: string) => Response.json({ error: { code } }, { status: 409 })

interface PanelOptions {
  initial?: Record<string, unknown>
  enclosing?: boolean
  configError?: string
  colocated?: string[]
  diverged?: () => boolean
  inspect?: (signal: AbortSignal | undefined, sha: string | undefined) => Response | Promise<Response>
  write?: (sha: string | undefined) => Response | Promise<Response>
}

interface ManualPanelOptions {
  inspect?: (signal: AbortSignal | undefined) => Response | Promise<Response>
  write?: () => Response | Promise<Response>
}

async function panel(context: TestContext, { initial, enclosing = true, configError, colocated = [repo], diverged = () => false,
  inspect = () => Response.json(impact), write = () => Response.json(unchanged) }: PanelOptions = {}) {
  const reads: Array<[string | undefined, string | undefined]> = []
  const inspections: Array<Record<string, unknown>> = []
  const posts: Array<Record<string, unknown>> = []
  const unexpected: Array<[string, string]> = []
  let current = head
  const view = await mountPanel(context, scopeId, async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    const params = Object.fromEntries(searchParams)
    const worktrees = [{ path: repo, name: workspace, head: current }, { path: '/review', name: 'review', head: base }]
    const commits = worktrees.map(({ head: sha }, i) => ({ sha, changeId: i ? 'q'.repeat(32) : changeId, parents: i ? [] : [base],
      subject: i ? 'Earlier work' : 'Current work', workingCopy: !i, refs: [], author: 'Ada', authorTime: 1700000000000 }))
    if (pathname === '/api/vcs.snapshot' && init.method === 'POST') {
      const body = JSON.parse(init.body) as { head?: string; [key: string]: unknown }
      posts.push(body)
      const result = await write(body.head)
      if (result.ok) current = (await result.clone().json()).head
      return result
    }
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo, configError,
        repositories: [{ path: repo, name: 'source tree', vcs: 'jujutsu', enclosing, capabilities, worktrees }] })
      case '/api/vcs.repository-config': return Response.json({ cwd: repo, revision: 'config', scanDirectories: [],
        repositories: [], repositoryLimit: 200 })
      case '/api/vcs.status': {
        if (params.view === 'git-readonly') return Response.json({ error: { code: 'not-a-repo' } }, { status: 400 })
        const path = params.worktree ?? params.repo
        reads.push([path, params.readOnly])
        if (diverged()) return reject('diverged')
        const copy = commits[path === repo ? 0 : 1]!
        return Response.json({ capabilities, defaultNode: '@', workingCopy: { node: '@', commitId: copy.sha,
          changeId: copy.changeId, refs: [], conflict: false,
          summary: copy.sha === updated ? { changed: 1, added: 1, deleted: 0 } : { changed: 0, added: 0, deleted: 0 },
          colocated: colocated.includes(path) || undefined } })
      }
      case '/api/vcs.log': return diverged() ? reject('diverged') : Response.json({ commits })
      case '/api/vcs.commit': return Response.json({ commit: { ...commits.find(row => row.sha === params.sha), files: [] } })
      case '/api/vcs.snapshot':
        inspections.push({ ...params, selected: searchParams.getAll('selected') })
        return inspect(init.signal, params.head)
    }
    unexpected.push([init.method, pathname])
    return new Response(null, { status: 404 })
  }, undefined, initial)
  context.after(() => {
    assert.deepEqual(unexpected, [])
    assert.ok(reads.every(([path, readOnly]) => (path === undefined || !colocated.includes(path)) || readOnly === '1'))
  })
  const { query, click } = view
  const refresh = async (label: string) => {
    await click(query('.vcs-history-more'))
    const item = query('.vcs-history-more-menu [role="menuitem"]')
    assert.equal(item.getAttribute('aria-label'), label)
    await click(item)
  }
  const button = () => query('button[data-snapshot]')
  const fromMenu = async () => {
    await click(query('.vcs-history-more'))
    await click(query('[data-snapshot-menu]'))
  }
  const submit = () => query('[role="dialog"] [type="submit"]')
  const alert = () => query('[role="dialog"] [role="alert"]')?.textContent
  return { ...view, reads, inspections, posts, button, submit, alert, refresh, fromMenu,
    moveHead: (sha: string) => { current = sha } }
}

// Make the opening request distinct from any later manual confirmation.
async function manualPanel(context: TestContext, { inspect = () => Response.json(impact), write = () => Response.json(success) }: ManualPanelOptions = {}) {
  let opened = false
  const view = await panel(context, {
    inspect: signal => opened ? inspect(signal) : Response.json(impact),
    write: () => opened ? write() : Response.json(unchanged),
  })
  assert.deepEqual(view.inspections, [request])
  assert.deepEqual(view.posts, [record])
  opened = true
  view.inspections.length = view.posts.length = 0
  context.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await view.invalidate(['working'])
    await act(async () => context.mock.timers.tick(500))
  } finally { context.mock.timers.reset() }
  view.reads.length = 0
  return view
}

test('opening records disk once, follows the new @ and silently checks it again on reopen', async context => {
  const pending = Promise.withResolvers<Response>()
  const { mount, query, notice, inspections, posts, fromMenu } = await panel(context, {
    inspect: (_signal, sha) => sha === head ? pending.promise : Response.json({ ...impact, head: sha }),
    write: sha => Response.json(sha === head ? success : { ...unchanged, head: sha }),
  })
  assert.deepEqual(inspections, [request])
  assert.deepEqual(posts, [])
  assert.ok(!query('[data-snapshot], [data-snapshot-read], [role="dialog"]'))
  await act(async () => pending.resolve(Response.json(impact)))
  assert.deepEqual(posts, [record])
  assert.ok(!query('.vcs-worktree-mask, .vcs-detail-changes[inert]'))
  assert.equal(notice(), undefined)
  assert.match(query('.vcs-working-copy-row[aria-current="true"]').closest('.vcs-timeline-head').textContent, /timeline[.]changes/u)
  await mount({ visible: false })
  assert.equal(inspections.length, 1)
  assert.equal(posts.length, 1)
  await mount()
  assert.deepEqual(inspections, [request, { ...request, head: updated }])
  assert.deepEqual(posts, [record, { ...record, head: updated }])
  assert.ok(!query('.vcs-worktree-mask, .vcs-detail-changes[inert]'))
  assert.equal(notice(), undefined)
  await fromMenu()
  assert.equal(inspections.at(-1)!.head, updated)
})

test('reopening after an external jj command checks the new working copy, not the hidden one', async context => {
  const { mount, moveHead, inspections, posts, query } = await panel(context, {
    inspect: (_signal, sha) => Response.json({ ...impact, head: sha }),
    write: sha => Response.json({ ...unchanged, head: sha }),
  })
  await mount({ visible: false })
  moveHead(updated)
  await mount()
  assert.deepEqual(inspections, [request, { ...request, head: updated }])
  assert.deepEqual(posts, [record, { ...record, head: updated }])
  assert.match(query('.vcs-working-copy-row').closest('.vcs-timeline-head').textContent, /timeline[.]changes/u)
  assert.ok(!query('.vcs-worktree-mask'))
})

test('a rejected opening write rereads @ once and offers a choice without resubmitting', async context => {
  const { query, inspections, posts, reads } = await panel(context, { write: () => reject('worktree-dirty') })
  assert.deepEqual(inspections, [request])
  assert.deepEqual(posts, [record])
  assert.deepEqual(reads, [[repo, '1'], [repo, '1']])
  assert.ok(query('.vcs-worktree-mask')?.textContent.includes('snapshot.dirty'))
  assert.ok(query('[data-snapshot-read]'))
})

test('an unchanged opening snapshot keeps a menu opened on @ during inspection', async context => {
  const pending = Promise.withResolvers<Response>()
  let signal: AbortSignal | undefined
  const { query, posts, inspections } = await panel(context, { inspect: s => { signal = s; return pending.promise } })
  const row = query('.vcs-working-copy-row')
  await act(async () => {
    row.dispatchEvent(new window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true }))
  })
  assert.ok(query('[data-ref-kind="change"]'))
  assert.equal(signal!.aborted, false)
  assert.deepEqual(inspections, [request])
  assert.deepEqual(posts, [])
  await act(async () => pending.resolve(Response.json(impact)))
  assert.deepEqual(posts, [record])
  assert.ok(query('[data-ref-kind="change"]'))
})

test('an opening inspection cannot write after the session becomes hidden', async context => {
  const pending = Promise.withResolvers<Response>()
  let signal: AbortSignal | undefined
  const { mount, posts, inspections } = await panel(context, {
    initial: { visible: false }, inspect: s => { signal = s; return pending.promise },
  })
  assert.deepEqual([...inspections, ...posts], [])
  await mount()
  assert.deepEqual(inspections, [request])
  await mount({ visible: false })
  assert.ok(signal!.aborted)
  await act(async () => pending.resolve(Response.json(impact)))
  assert.deepEqual(posts, [])
})

test('manual refresh reads colocated @ and keeps pure Jujutsu snapshot behavior in mixed selections', async context => {
  const { query, reads, inspections, posts, refresh, toggleWorkspaces, button } = await manualPanel(context)
  assert.match(query('.vcs-timeline-step .vcs-worktree-mask').textContent, /snapshot.note/u)
  assert.ok(query('.vcs-detail-changes[inert]'))
  const prompt = button()
  await refresh('top.refresh')
  assert.ok(prompt && button() === prompt)
  assert.deepEqual(reads, [[repo, '1']])
  await toggleWorkspaces('review')
  assert.ok(!button())
  assert.match(query('.vcs-snapshot-note').textContent, /snapshot.mixed/u)
  await refresh('snapshot.refreshMixed')
  assert.deepEqual(reads.slice(-2), [[repo, '1'], ['/review', undefined]])
  await toggleWorkspaces('default')
  assert.ok(!query('.vcs-snapshot-note'))
  await refresh('top.refreshSnapshots')
  assert.deepEqual(reads.at(-1), ['/review', undefined])
  assert.deepEqual([...inspections, ...posts], [])
})

test('reading the recorded copy dismisses only its prompt and never inspects or writes disk', async context => {
  const { query, click, refresh, inspections, posts, invalidate } = await manualPanel(context)
  await click(query('[data-snapshot-read]'))
  assert.ok(!query('.vcs-worktree-mask, .vcs-detail-changes[inert]'))
  await refresh('top.refresh')
  assert.ok(!query('.vcs-worktree-mask'))
  await invalidate(['working', 'history'])
  assert.ok(query('.vcs-worktree-mask'))
  assert.deepEqual([...inspections, ...posts], [])
})

test('a global panel can manually record the entry checkout but cannot write a sibling preview', async context => {
  const { query, button, click, submit, toggleWorkspaces, inspections, posts } = await panel(context, {
    initial: { sessionScope: false }, colocated: [repo, '/review'],
  })
  assert.match(query('.vcs-worktree-mask').textContent, /snapshot.note/u)
  assert.deepEqual([...inspections, ...posts], [])
  await click(button())
  assert.deepEqual(inspections, [request])
  assert.equal(query('[role="dialog"] code').textContent, repo)
  assert.deepEqual(posts, [])
  await click(submit())
  assert.deepEqual(posts, [record])
  await toggleWorkspaces('review', 'default')
  assert.ok(query('.vcs-snapshot-note'))
  assert.ok(!button())
  assert.equal(query('.vcs-repo-title').textContent, 'source tree · Jujutsu · review')
  assert.deepEqual(inspections, [request])
  assert.deepEqual(posts, [record])
})

test('an outer session opens the recorded copy and offers manual recording from history', async context => {
  const { query, fromMenu, inspections, posts } = await panel(context, { enclosing: false })
  assert.match(query('.vcs-worktree-mask').textContent, /snapshot.note/u)
  assert.deepEqual([...inspections, ...posts], [])
  await fromMenu()
  assert.deepEqual(inspections, [request])
  assert.deepEqual(posts, [])
})

test('an invalid discovery configuration suppresses opening snapshots', async context => {
  const { query, inspections, posts } = await panel(context, { configError: 'repository-config-invalid' })
  assert.match(query('[role="alert"]').textContent, /error.repositoryConfigInvalid/u)
  assert.deepEqual([...inspections, ...posts], [])
})

test('diverged reads explain the operation heads and never suggest a branch merge', async context => {
  const { query, button, inspections, refresh, reads } = await panel(context, { diverged: () => true })
  const text = query('.vcs-sidebar').textContent
  assert.match(text, /snapshot.diverged/u)
  assert.doesNotMatch(text, /error.diverged/u)
  assert.ok(!button())
  await refresh('top.refresh')
  assert.deepEqual(reads, [[repo, '1'], [repo, '1']])
  assert.deepEqual(inspections, [])
})

test('pure Jujutsu resumes manual snapshots after a read confirms the fork was resolved', async context => {
  let fork = true
  const { refresh, reads } = await panel(context, { colocated: [], diverged: () => fork })
  fork = false
  await refresh('top.refresh')
  await refresh('top.refreshSnapshots')
  assert.deepEqual(reads, [[repo, '1'], [repo, '1'], [repo, undefined]])
})

test('Escape aborts a pending inspection and late answers cannot submit', async context => {
  const pending = Promise.withResolvers<Response>()
  let signal: AbortSignal | undefined
  const { query, escape, button, submit, posts, click } = await manualPanel(context, {
    inspect: s => { signal = s; return pending.promise },
  })
  await click(button())
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  await escape(submit())
  assert.ok(signal!.aborted)
  await act(async () => pending.resolve(Response.json(impact)))
  assert.ok(!query('[role="dialog"]'))
  assert.ok(document.activeElement === button())
  assert.deepEqual(posts, [])
})

test('confirmation uses a fresh inspection once and rereads @ without losing the selected revision', async context => {
  const { fromMenu, submit, click, query, reads, inspections, posts, notice, alert } = await manualPanel(context)
  const earlier = () => [...document.querySelectorAll('.vcs-timeline-row')].find(row => row.textContent?.includes('Earlier work'))
  await click(earlier())
  assert.ok(!query('.vcs-worktree-mask'))
  await fromMenu()
  assert.ok(document.activeElement === query('.vcs-dialog-actions [type="button"]'))
  await click(document.activeElement)
  assert.deepEqual(posts, [])
  await fromMenu()
  assert.deepEqual(inspections, [request, request])
  assert.match(query('[role="dialog"]').textContent, /default.*pppppppp.*aaaaaaa/u)
  await act(async () => { submit().click(); submit().click() })
  assert.deepEqual(posts, [record])
  assert.ok(!submit())
  assert.equal(notice(), 'snapshot.done')
  assert.deepEqual(reads, [[repo, '1']])
  assert.equal(earlier()!.getAttribute('aria-current'), 'true')
  await click(query('.vcs-working-copy-row'))
  assert.ok(!query('.vcs-worktree-mask'))
  await fromMenu()
  assert.equal(inspections.at(-1)!.head, updated)
  assert.equal(alert(), 'snapshot.stale')
})

test('hiding the panel invalidates an open inspection even if the panel returns', async context => {
  const { button, submit, click, mount, alert, posts } = await manualPanel(context)
  await click(button())
  await mount({ visible: false })
  await mount()
  assert.equal(alert(), 'snapshot.stale')
  await click(submit())
  assert.deepEqual(posts, [])
})

test('an unchanged snapshot reports no change and stays on the same working copy', async context => {
  const { button, submit, click, notice, inspections, fromMenu } = await manualPanel(context, {
    write: () => Response.json(unchanged),
  })
  await click(button())
  await click(submit())
  assert.equal(notice(), 'snapshot.unchanged')
  assert.ok(!button())
  await fromMenu()
  assert.equal(inspections.at(-1)!.head, head)
})

for (const [code, message] of [['worktree-dirty', 'snapshot.dirty'], ['worktree-protected', 'snapshot.protected'],
  ['diverged', 'snapshot.diverged'], ['busy', 'error.busy']]) {
  test(`preflight ${code} does not permit a snapshot`, async context => {
    const { query, click, button, submit, alert, posts, inspections } = await panel(context, { inspect: () => reject(code) })
    assert.deepEqual(inspections, [request])
    assert.deepEqual(posts, [])
    assert.ok(query('.vcs-worktree-mask')?.textContent.includes(message))
    await click(button())
    assert.equal(alert(), message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.deepEqual(posts, [])
  })
}

const writeCases: Array<[string, () => Response, string]> = [
  ['late staging', () => reject('worktree-dirty'), 'snapshot.dirty'],
  ['stale checkout', () => reject('worktree-stale'), 'snapshot.stale'],
  ['verified snapshot with uncertain checkout', () => Response.json({ error: { code: 'worktree-partial', snapshotRecorded: true } },
    { status: 409 }), 'change.snapshotRecorded change.checkoutUnknown'],
  ['lost response', () => { throw new Error('offline') }, 'change.unknown'],
  ['mismatched result', () => Response.json({ ...success, changeId: 's'.repeat(32) }), 'change.unknown'],
]
for (const [name, write, message] of writeCases) {
  test(`${name} retires the confirmation and rereads without retrying`, async context => {
    const { click, button, submit, alert, reads, posts } = await manualPanel(context, { write })
    await click(button())
    await click(submit())
    assert.equal(alert(), message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.equal(posts.length, 1)
    assert.deepEqual(reads, [[repo, '1']])
  })
}

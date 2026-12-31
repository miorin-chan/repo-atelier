/** Exercise the real panel, including the read/write boundary and the selected workspaces. */
import assert from 'node:assert/strict'
import test from 'node:test'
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
const reject = code => Response.json({ error: { code } }, { status: 409 })

async function panel(context, { colocated = [repo], diverged = () => false,
  inspect = () => Response.json(impact), write = () => Response.json(success) } = {}) {
  const reads = []
  const inspections = []
  const posts = []
  const unexpected = []
  let current = head
  const view = await mountPanel(context, scopeId, async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    const params = Object.fromEntries(searchParams)
    const worktrees = [{ path: repo, name: workspace, head: current }, { path: '/review', name: 'review', head: base }]
    const commits = worktrees.map(({ head: sha }, i) => ({ sha, changeId: i ? 'q'.repeat(32) : changeId, parents: i ? [] : [base],
      subject: i ? 'Earlier work' : 'Current work', workingCopy: !i, refs: [], author: 'Ada', authorTime: 1700000000000 }))
    if (pathname === '/api/vcs.snapshot' && init.method === 'POST') {
      posts.push(JSON.parse(init.body))
      const result = await write()
      if (result.ok) current = (await result.clone().json()).head
      return result
    }
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo,
        repositories: [{ path: repo, name: 'source tree', enclosing: true, capabilities, worktrees }] })
      case '/api/vcs.status': {
        const path = params.worktree ?? params.repo
        reads.push([path, params.readOnly])
        if (diverged()) return reject('diverged')
        const copy = commits[path === repo ? 0 : 1]
        return Response.json({ capabilities, defaultNode: '@', workingCopy: { node: '@', commitId: copy.sha,
          changeId: copy.changeId, refs: [], conflict: false, summary: { changed: 0, added: 0, deleted: 0 },
          colocated: colocated.includes(path) || undefined } })
      }
      case '/api/vcs.log': return diverged() ? reject('diverged') : Response.json({ commits })
      case '/api/vcs.commit': return Response.json({ commit: { ...commits.find(row => row.sha === params.sha), files: [] } })
      case '/api/vcs.snapshot':
        inspections.push({ ...params, selected: searchParams.getAll('selected') })
        return inspect(init.signal)
    }
    unexpected.push([init.method, pathname])
    return new Response(null, { status: 404 })
  })
  context.after(() => {
    assert.deepEqual(unexpected, [])
    assert.ok(reads.every(([path, readOnly]) => !colocated.includes(path) || readOnly === '1'))
  })
  const { query, click } = view
  const refresh = async label => {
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
  return { ...view, reads, inspections, posts, button, submit, alert, refresh, fromMenu }
}

test('manual refresh reads colocated @ and keeps pure Jujutsu snapshot behavior in mixed selections', async context => {
  const { query, reads, inspections, posts, refresh, toggleWorkspaces, button } = await panel(context)
  assert.ok(!query('.vcs-sidebar .vcs-snapshot-note'))
  assert.match(query('.vcs-content .vcs-worktree-mask').textContent, /snapshot.note/u)
  assert.ok(query('.vcs-detail-changes[inert]'))
  assert.deepEqual(reads, [[repo, '1']])
  const prompt = button()
  await refresh('top.refresh')
  assert.ok(prompt && button() === prompt)
  assert.deepEqual(reads, [[repo, '1'], [repo, '1']])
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
  const { query, click, refresh, inspections, posts, invalidate } = await panel(context)
  await click(query('[data-snapshot-read]'))
  assert.ok(!query('.vcs-worktree-mask, .vcs-detail-changes[inert]'))
  await refresh('top.refresh')
  assert.ok(!query('.vcs-worktree-mask'))
  await invalidate(['working', 'history'])
  assert.ok(query('.vcs-worktree-mask'))
  assert.deepEqual([...inspections, ...posts], [])
})

test('a global panel and a sibling preview show the recorded-state note without offering a write', async context => {
  const { query, button, mount, toggleWorkspaces, inspections } = await panel(context, { colocated: [repo, '/review'] })
  await mount({ sessionScope: false })
  assert.ok(query('.vcs-snapshot-note'))
  assert.ok(!button())
  await mount()
  assert.ok(button())
  await toggleWorkspaces('review', 'default')
  assert.ok(query('.vcs-snapshot-note'))
  assert.ok(!button())
  assert.deepEqual(inspections, [])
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
  const pending = Promise.withResolvers()
  let signal
  const { query, escape, button, submit, posts, click } = await panel(context, { inspect: s => { signal = s; return pending.promise } })
  await click(button())
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  await escape(submit())
  assert.ok(signal.aborted)
  await act(async () => pending.resolve(Response.json(impact)))
  assert.ok(!query('[role="dialog"]'))
  assert.ok(document.activeElement === button())
  assert.deepEqual(posts, [])
})

test('confirmation uses a fresh inspection once and rereads @ without losing the selected revision', async context => {
  const { fromMenu, submit, click, query, reads, inspections, posts, notice, alert } = await panel(context)
  const earlier = () => [...document.querySelectorAll('.vcs-timeline-row')].find(row => row.textContent.includes('Earlier work'))
  await click(earlier())
  assert.ok(!query('.vcs-worktree-mask'))
  await fromMenu()
  assert.ok(document.activeElement === query('.vcs-dialog-actions [type="button"]'))
  await click(document.activeElement)
  assert.deepEqual(posts, [])
  await fromMenu()
  assert.deepEqual(inspections, Array(2).fill({ scopeId, repo, selected: [repo], head }))
  assert.match(query('[role="dialog"]').textContent, /default.*pppppppp.*aaaaaaa/u)
  await act(async () => { submit().click(); submit().click() })
  assert.deepEqual(posts, [{ scopeId, repo, selected: [repo], head, workspace, fingerprint }])
  assert.ok(!submit())
  assert.equal(notice(), 'snapshot.done')
  assert.deepEqual(reads, [[repo, '1'], [repo, '1']])
  assert.equal(earlier().getAttribute('aria-current'), 'true')
  await click(query('.vcs-working-copy-row'))
  assert.ok(!query('.vcs-worktree-mask'))
  await fromMenu()
  assert.equal(inspections.at(-1).head, updated)
  assert.equal(alert(), 'snapshot.stale')
})

test('losing the session scope invalidates an open inspection even if the session returns', async context => {
  const { button, submit, click, mount, alert, posts } = await panel(context)
  await click(button())
  await mount({ sessionScope: false })
  await mount()
  assert.equal(alert(), 'snapshot.stale')
  await click(submit())
  assert.deepEqual(posts, [])
})

test('an unchanged snapshot reports no change and stays on the same working copy', async context => {
  const { button, submit, click, notice, inspections, fromMenu } = await panel(context, {
    write: () => Response.json({ workspace, head, changeId, changed: false }),
  })
  await click(button())
  await click(submit())
  assert.equal(notice(), 'snapshot.unchanged')
  assert.ok(!button())
  await fromMenu()
  assert.equal(inspections.at(-1).head, head)
})

for (const [code, message] of [['worktree-dirty', 'snapshot.dirty'], ['worktree-protected', 'snapshot.protected'],
  ['diverged', 'snapshot.diverged'], ['busy', 'error.busy']]) {
  test(`preflight ${code} does not permit a snapshot`, async context => {
    const { click, button, submit, alert, posts } = await panel(context, { inspect: () => reject(code) })
    await click(button())
    assert.equal(alert(), message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.deepEqual(posts, [])
  })
}

for (const [name, write, message] of [
  ['late staging', () => reject('worktree-dirty'), 'snapshot.dirty'],
  ['stale checkout', () => reject('worktree-stale'), 'snapshot.stale'],
  ['verified snapshot with uncertain checkout', () => Response.json({ error: { code: 'worktree-partial', snapshotRecorded: true } },
    { status: 409 }), 'change.snapshotRecorded change.checkoutUnknown'],
  ['lost response', () => { throw new Error('offline') }, 'change.unknown'],
  ['mismatched result', () => Response.json({ ...success, changeId: 's'.repeat(32) }), 'change.unknown'],
]) {
  test(`${name} retires the confirmation and rereads without retrying`, async context => {
    const { click, button, submit, alert, reads, posts } = await panel(context, { write })
    await click(button())
    await click(submit())
    assert.equal(alert(), message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.equal(posts.length, 1)
    assert.deepEqual(reads, [[repo, '1'], [repo, '1']])
  })
}

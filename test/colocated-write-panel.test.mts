/** A failed checkout guard must leave the reader, draft and original selection intact. */
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { act } from 'react'
import { JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import { mountPanel } from './.helpers/jujutsu-panel.mts'

const scopeId = 'colocated-write'
const repo = '/source tree'
const workspace = 'default'
const head = 'a'.repeat(40)
const target = 'b'.repeat(40)
const changeId = 'p'.repeat(32)
const targetChangeId = 'q'.repeat(32)
const fingerprint = 'f'.repeat(64)
const capabilities = { ...JUJUTSU_CAPABILITIES, newChange: true, changeTargets: true, naming: true, revisionOps: true,
  worktreeCreate: true, operationHistory: 'jj' }
const impact = { head, workspace, changeId, conflict: false, immutable: false, affectedWorkspaces: [], fingerprint }
const source = { sha: target, changeId: targetChangeId, description: 'Initial title\n', parents: [], conflict: false,
  immutable: false, empty: false, bookmarks: [] }
const draft = 'Draft\n\nKeep the exact line breaks.'
const files = ['one.txt', 'two.txt']
const refusal = (code: string, snapshotRecorded?: boolean | string) => Response.json({ error: { code, snapshotRecorded } }, { status: 409 })

interface PanelOptions {
  preview?: (params: Record<string, string>) => Response | null | undefined
  write?: (body: any) => Response
  blocked?: string | null
}

async function panel(context: TestContext, { preview, write = () => refusal('worktree-dirty'), blocked = null }: PanelOptions = {}) {
  const reads: (string | undefined)[] = []
  const inspections: Record<string, any>[] = []
  const posts: Record<string, any>[] = []
  const unexpected: [string, string][] = []
  const commits = [head, target].map((sha, i) => ({ sha, changeId: i ? targetChangeId : changeId, workingCopy: !i,
    subject: i ? 'Initial title' : 'Session work', parents: i ? [] : [target], refs: [], author: 'Ada', authorTime: 1700000000000 }))
  const view = await mountPanel(context, scopeId, async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    const params = Object.fromEntries(searchParams)
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo, repositories: [{ path: repo, name: 'source tree',
        vcs: 'jujutsu', enclosing: true, capabilities, worktrees: [{ path: repo, name: workspace, head }] }] })
      case '/api/vcs.snapshot': return refusal('worktree-dirty')
      case '/api/vcs.status':
        if (params.view === 'git-readonly') return Response.json({ error: { code: 'not-a-repo' } }, { status: 400 })
        reads.push(params.readOnly)
        return Response.json({ capabilities, defaultNode: '@', workingCopy: { node: '@', commitId: head, colocated: true,
          changeId, refs: [], conflict: false, summary: { changed: 0, added: 0, deleted: 0 } } })
      case '/api/vcs.log': return Response.json({ commits })
      case '/api/vcs.tree': return Response.json({ kind: 'dir', path: '', total: 0, truncated: false, entries: [] })
      case '/api/vcs.commit': return Response.json({ commit: { ...commits.find(row => row.sha === params.sha), files: [] } })
      case '/api/vcs.operations': return Response.json({ entries: [{ kind: 'jj', id: '3'.repeat(128), parents: ['4'.repeat(128)],
        workspace, current: true, snapshot: false, description: 'prior operation', user: 'Ada', time: 1700000000 }],
        filters: [workspace], next: null, anchor: fingerprint, truncated: false })
      case '/api/vcs.operation': return Response.json({ from: null, to: head, diff: '', next: null, commits })
      case '/api/vcs.change': case '/api/vcs.revision': case '/api/vcs.name': {
        inspections.push(params)
        const failure = preview?.(params)
        if (failure) return failure
        if (pathname === '/api/vcs.name') return Response.json({ ...impact, target: head, targetChangeId: changeId,
          subject: 'Session work', targetEmpty: false, targetConflict: false, existing: [], candidates: [],
          protectedCommits: [head], movesHead: true, blocked: params.name ? null : 'missing' })
        if (pathname === '/api/vcs.revision') return Response.json({ ...impact, source, affected: 1, bookmarks: [],
          files, blocked, mayAbandon: false })
        return Response.json(params.target ? { ...impact, target, targetChangeId, targetConflict: false,
          headSubject: 'Session work', headEmpty: false, headMerge: false, relation: 'ancestor', description: source.description,
          targetImmutable: false, descendants: 1, rewriteWorkspaces: [], mayAbandon: false } : impact)
      }
    }
    if (init.method === 'POST' && ['/api/vcs.change', '/api/vcs.name', '/api/vcs.revision', '/api/vcs.worktree',
      '/api/vcs.recovery', '/api/vcs.files'].includes(pathname)) {
      const body = JSON.parse(init.body)
      if (pathname === '/api/vcs.recovery' && !body.fingerprint) {
        inspections.push(body)
        return Response.json({ action: body.action, name: body.name, to: body.sha, from: null, diff: '', fingerprint })
      }
      posts.push(body)
      return write(body)
    }
    unexpected.push([init.method, pathname])
    return new Response(null, { status: 404 })
  })
  context.after(() => {
    assert.deepEqual(unexpected, [])
    assert.deepEqual(reads, ['1', '1'], 'one read-only refresh, no implicit snapshot or duplicate readback')
  })
  const { query, click, choose, fill } = view
  const historical = () => query('.vcs-timeline-row:not(.vcs-working-copy-row)')
  const open = async (kind: string, current = false) => {
    const row = current ? query('.vcs-working-copy-row') : historical()
    await click(row.closest('.vcs-timeline-head').querySelector('.vcs-change-actions'))
    await choose(kind)
  }
  const submit = () => query('[role="dialog"] [type="submit"]')
  const alert = () => query('[role="dialog"] [role="alert"]')?.textContent
  const blockedAgain = async (count: number) => {
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.equal(posts.length, count)
  }
  const tag = async () => {
    await open('tag', true)
    context.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      await fill(query('#vcs-name'), 'release/v2')
      await act(async () => context.mock.timers.tick(250))
    } finally { context.mock.timers.reset() }
  }
  return { ...view, inspections, posts, historical, submit, alert, blockedAgain, open, tag }
}

test('child creation explains a blocked preflight and never posts', async context => {
  const { query, click, notice, posts } = await panel(context, { preview: () => refusal('worktree-dirty') })
  await click(query('.vcs-new-change'))
  assert.equal(notice(), 'revision.blocked.gitIndex')
  assert.equal(posts.length, 0)
})

test('child creation discloses a completed snapshot even when the child was refused', async context => {
  const { query, click, notice, posts } = await panel(context, { write: () => refusal('worktree-stale', true) })
  await click(query('.vcs-new-change'))
  assert.equal(notice(), 'change.snapshotRecorded change.stale')
  assert.equal(posts.length, 1)
})

for (const [action, code, expected] of [['describe', 'worktree-dirty', 'revision.blocked.gitIndex'],
  ['merge', 'worktree-protected', 'change.unsafe'], ['edit', 'diverged', 'snapshot.diverged']]) {
  test(`${action} preflight keeps the specific refusal through readback`, async context => {
    const { open, inspections, alert, blockedAgain } = await panel(context, { preview: () => refusal(code, true) })
    await open(action)
    assert.deepEqual(inspections, [{ scopeId, repo, selected: repo, head, target, ...(action === 'describe' ? { action } : {}) }])
    assert.equal(alert(), expected)
    await blockedAgain(0)
  })
}

for (const [flag, prefix] of [[true, 'change.snapshotRecorded '], ['true', '']]) {
  test(`late staging preserves description and selection with a ${typeof flag} snapshot flag`, async context => {
    const { open, query, fill, historical, click, submit, alert, blockedAgain, posts } = await panel(context,
      { write: () => refusal('worktree-dirty', flag) })
    await click(historical())
    await open('describe')
    const field = query('#vcs-change-description')
    await fill(field, draft)
    field.setSelectionRange(2, 9)
    await act(async () => { submit().click(); submit().click() })
    assert.equal(alert(), `${prefix}revision.blocked.gitIndex change.draft`)
    assert.ok(field === query('#vcs-change-description') && field.readOnly)
    assert.deepEqual([field.value, field.selectionStart, field.selectionEnd], [draft, 2, 9])
    assert.equal(historical().getAttribute('aria-current'), 'true')
    assert.equal(posts[0].description, draft)
    await blockedAgain(1)
  })
}

test('a protected revision preview shows the index guard even after background reads', async context => {
  const { open, alert, blockedAgain } = await panel(context, { blocked: 'gitIndex' })
  await open('split')
  assert.equal(alert(), 'revision.blocked.gitIndex')
  await blockedAgain(0)
})

test('a split retains file choices and draft after a snapshot and an uncertain rewrite', async context => {
  const { open, alert, query, click, fill, submit, blockedAgain } = await panel(context, { write: () => refusal('worktree-partial', true) })
  await open('split')
  await click(query('.vcs-revision-files input'))
  await fill(query('#vcs-revision-description'), draft)
  await click(submit())
  assert.equal(alert(), 'change.snapshotRecorded change.unknown change.draft')
  assert.ok(query('.vcs-revision-files input').checked)
  assert.equal(query('#vcs-revision-description').value, draft)
  await blockedAgain(1)
})

for (const check of ['inspection', 'write']) {
  test(`a tag moving @ keeps the name after a dirty ${check}`, async context => {
    const { tag, query, click, submit, alert, blockedAgain } = await panel(context, {
      preview: params => check === 'inspection' && params.name ? refusal('worktree-dirty') : null,
    })
    await tag()
    if (check === 'write') await click(submit())
    assert.equal(alert(), 'revision.blocked.gitIndex change.draft')
    assert.equal(query('#vcs-name').value, 'release/v2')
    await blockedAgain(check === 'write' ? 1 : 0)
  })
}

for (const [code, message] of [['worktree-dirty', 'change.checkoutDirty'], ['worktree-partial', 'change.checkoutUnknown']]) {
  test(`workspace creation preserves entered fields and retires the form after ${code}`, async context => {
    const { query, click, fill, alert, submit, blockedAgain } = await panel(context, { write: () => refusal(code, true) })
    await click(query('.vcs-checkout-button'))
    await click(query('.vcs-worktree-create'))
    const fields = { path: '../next', name: 'next', revision: target }
    for (const [key, value] of Object.entries(fields)) await fill(query(`#vcs-worktree-${key}`), value)
    await click(submit())
    assert.equal(alert(), `change.snapshotRecorded ${message} change.draft`)
    for (const [key, value] of Object.entries(fields)) assert.equal(query(`#vcs-worktree-${key}`).value, value)
    await blockedAgain(1)
  })
}

test('a lost file creation response keeps a copyable name without resubmitting on Enter', async context => {
  const { query, click, fill, posts } = await panel(context, { write: () => { throw new Error('connection closed') } })
  // The row offers no actions on files until its working copy is read.
  assert.ok(query('.vcs-files-button') === null)
  await click(query('[data-snapshot-read]'))
  await click(query('.vcs-files-button'))
  await click(query('.vcs-finder-create'))
  const input = () => query('.vcs-finder-naming input')
  const enter = () => act(async () => { input().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await fill(input(), 'new.txt')
  await enter()
  assert.equal(query('.vcs-finder-step').textContent, 'change.checkoutUnknown')
  assert.ok(input().readOnly)
  assert.equal(input().value, 'new.txt')
  await enter()
  assert.equal(posts.length, 1)
})

for (const [message, write] of [
  ['change.checkoutDirty', () => refusal('worktree-dirty')],
  ['recovery.unknown', body => Response.json({ action: body.action, name: 'wrong bookmark', to: body.sha })],
] as [string, (body: any) => Response][]) test(`recovery keeps the bookmark name and retires its fingerprint after ${message}`, async context => {
  const { query, click, fill, alert, submit, blockedAgain } = await panel(context, { write })
  await click(query('[data-operation-history]'))
  await click(query('.vcs-operation-row'))
  await click(query('.vcs-operation-detail button[data-view="before"]'))
  await click(query('.vcs-operation-commit [data-recovery="bookmark"]'))
  await fill(query('#vcs-recovery-name'), 'saved')
  await click(submit())
  await click(submit())
  assert.equal(query('#vcs-recovery-name').value, 'saved')
  assert.equal(alert(), `${message} change.draft`)
  await blockedAgain(1)
})

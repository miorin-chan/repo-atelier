/** Exercise the operation log through the mounted panel and its HTTP client. */
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { act } from 'react'
import { GIT_CAPABILITIES, JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import type { OperationDetail, OperationEntry, OperationPage, RecoveryQuery } from '../src/core/operations.ts'
import { mountPanel } from './.helpers/jujutsu-panel.mts'

const scopeId = 'session-operations'
const repo = '/source tree'
const head = 'a'.repeat(40)
const lost = 'b'.repeat(40)
const base = 'c'.repeat(40)
const fingerprint = 'e'.repeat(64)
const actor = { user: 'Ada', time: 1700000000 }
const reset = { ...actor, kind: 'git', id: '1'.repeat(64), selector: 'HEAD@{0}', ref: 'HEAD',
  before: lost, after: head, description: 'reset: moving to main' } satisfies OperationEntry
const local = { ...reset, id: '2'.repeat(64), ref: 'refs/heads/topic', selector: 'refs/heads/topic@{0}',
  description: 'reset: moving to release' }
const abandon = { ...actor, kind: 'jj', id: '3'.repeat(128), parents: ['4'.repeat(128)], workspace: 'default',
  current: true, snapshot: false, description: 'abandon draft' } satisfies OperationEntry
const merge = { ...abandon, id: '5'.repeat(128), parents: [abandon.id, '6'.repeat(128)], description: 'merge operations' }
const write = { scopeId, repo, selected: [repo] }
const branch = { ...write, id: reset.id, selector: reset.selector, action: 'branch', side: 'before', name: 'saved/topic' }

const anchor = '7'.repeat(64)
function page(entries: OperationEntry[], next: number | null = null): OperationPage {
  return { entries, filters: entries[0]?.kind === 'jj' ? ['default', 'review'] : ['HEAD', local.ref],
    anchor, next, truncated: false }
}

type Params = Record<string, string>
interface Host {
  enabled?: boolean
  enclosing?: boolean
  list?: (query: Params) => OperationPage | Promise<OperationPage>
  detail?: (query: Params) => Partial<OperationDetail> | Promise<Partial<OperationDetail>>
  recover?: (body: RecoveryQuery & { fingerprint?: string }) => Response | Promise<Response>
}

async function panel(context: TestContext, entry: OperationEntry = reset, {
  enabled = true, enclosing = true, list = () => page([entry]), detail = () => ({}), recover,
}: Host = {}) {
  const jj = entry.kind === 'jj'
  const capabilities = { ...(jj ? JUJUTSU_CAPABILITIES : GIT_CAPABILITIES), operationHistory: enabled ? entry.kind : undefined }
  const worktrees = [{ path: repo, name: 'default', head }, { path: '/review', name: 'review', head: base }]
  const commits = [head, base].map((sha, index) => ({ sha, parents: index ? [] : [base], refs: [],
    subject: index ? 'Earlier work' : 'Current work', author: 'Ada', authorTime: actor.time * 1000,
    ...(jj && { workingCopy: !index, changeId: (index ? 'q' : 'p').repeat(32) }) }))
  const pages: Params[] = []
  const views: Params[] = []
  const posts: any[] = []
  const reads: (string | undefined)[] = []
  const unexpected: [string, string][] = []
  const fetch = async (url: string | URL, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    const request = Object.fromEntries(searchParams)
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo,
        repositories: [{ path: repo, name: 'source tree', vcs: jj ? 'jujutsu' : 'git', enclosing, capabilities, worktrees }] })
      case '/api/vcs.status': {
        reads.push(request.readOnly)
        const copy = commits[request.worktree === '/review' ? 1 : 0]
        return Response.json(jj ? { capabilities, defaultNode: '@', workingCopy: { node: '@', commitId: copy.sha,
          changeId: copy.changeId, refs: [], conflict: false, summary: { changed: 0, added: 0, deleted: 0 } } }
          : { capabilities, defaultNode: null, total: 0, branch: { name: 'main', oid: head },
            groups: { staged: [], unstaged: [], untracked: [] } })
      }
      case '/api/vcs.log': return Response.json({ commits })
      case '/api/vcs.commit': return Response.json({ commit: { ...commits.find(row => row.sha === request.sha), files: [] } })
      case '/api/vcs.operations':
        pages.push(request)
        return Response.json(await list(request))
      case '/api/vcs.operation': {
        views.push(request)
        const before = request.view === 'before'
        const preview = before || request.view === 'after'
        const from = entry.kind === 'jj' ? request.parent ?? entry.parents[0] : entry.before
        const to = entry.kind === 'jj' ? request.id : entry.after
        return Response.json({ from: preview ? null : from, to: before ? from : to,
          diff: preview ? '' : `native ${request.view}`, next: null, truncated: false,
          commits: [{ sha: before ? lost : head, parents: [base], subject: before ? 'Discarded draft' : 'Current work' }],
          ...await detail(request) })
      }
    }
    if (init.method === 'POST' && pathname === '/api/vcs.recovery') {
      const body = JSON.parse(String(init.body))
      posts.push(body)
      if (recover) return recover(body)
    }
    unexpected.push([init.method ?? 'GET', pathname])
    return new Response(null, { status: 404 })
  }
  const ui = await mountPanel(context, scopeId, fetch)
  context.after(() => {
    assert.deepEqual(unexpected, [])
    if (jj) assert.ok(reads.length && reads.every(value => value === '1'), 'reading history must not snapshot')
  })
  const { click, query } = ui
  const press = (selector: string) => {
    const button = query(selector)
    assert.ok(button, `expected ${selector}`)
    return click(button)
  }
  const open = () => press('[data-operation-history]')
  const row = (item = entry) => query(`.vcs-operation-row[data-id="${item.id}"]`)
  const menu = async (keyboard = false) => {
    const event = keyboard ? new window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })
      : new window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true })
    await act(async () => { row().focus(); row().dispatchEvent(event) })
    assert.ok(event.defaultPrevented)
    assert.ok(query('[data-ref-kind="operation"]'))
  }
  const view = (mode: string) => press(`.vcs-operation-detail button[data-view="${mode}"]`)
  const dialog = () => query('.vcs-recovery-dialog')
  const submit = () => dialog().querySelector('button[type="submit"]')
  const name = (value: string) => ui.fill(query('#vcs-recovery-name'), value)
  return { ...ui, open, press, row, menu, view, dialog, submit, name, pages, views, posts, reads }
}

test('a host without operation history keeps the commit timeline only', async context => {
  const { query, press, pages } = await panel(context, reset, { enabled: false })
  await press('.vcs-timeline-row:not(.vcs-worktree-row)')
  await press('.vcs-history-more')
  assert.ok(!query('[data-operation-history], [data-operation-related]'))
  assert.deepEqual(pages, [])
})

test('Git reads the reflog on demand and returns to the selected commit after a read-only comparison', async context => {
  const { query, click, press, open, row, pages, views, view, posts } = await panel(context)
  const previous = [...document.querySelectorAll('.vcs-timeline-row')].find(node => node.textContent?.includes('Earlier work'))
  await click(previous)
  assert.deepEqual(pages, [])
  await open()
  assert.ok(query('.vcs-operations[data-kind="git"]'))
  assert.equal(query('.vcs-operation-list .vcs-timeline-rows').style.height, '44px', 'an operation keeps the room for its two lines')
  assert.equal((pages as Params[])[0].filter ?? 'HEAD', 'HEAD')
  assert.equal((pages as Params[])[0].search ?? '', '')
  assert.match(row().textContent, /reset: moving to main/u)
  assert.match(row().textContent, /HEAD@\{0\}/u)
  assert.deepEqual(views, [])
  await click(row())
  assert.match(query('.vcs-operation-diff').textContent, /native diff/u)
  await view('before')
  assert.match(query(`.vcs-operation-commit[data-sha="${lost}"]`).textContent, /Discarded draft/u)
  assert.ok(!query('.vcs-operation-commit .vcs-change-actions'))
  const preview = query(`.vcs-operation-commit[data-sha="${lost}"]`)
  const copied: string[] = []
  clipboard(context, async value => { copied.push(value) })
  await act(async () => { preview.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
  assert.equal(document.querySelectorAll('[data-ref-kind="preview"] [data-ops-item]').length, 2)
  await press('[data-preview="sha"]')
  assert.deepEqual(copied, [lost])
  await view('compareBefore')
  assert.match(query('.vcs-operation-diff').textContent, /native compareBefore/u)
  assert.deepEqual(views.map(({ scopeId, repo, selector, id, view }) => ({ scopeId, repo, selector, id, view })),
    ['diff', 'before', 'compareBefore'].map(view => ({ scopeId, repo, selector: reset.selector, id: reset.id, view })))
  await press('.vcs-operation-close')
  assert.ok(!query('.vcs-operations'))
  assert.match(query('.vcs-timeline-row[aria-current="true"]').textContent, /Earlier work/u)
  assert.deepEqual(posts, [])
})

test('a selected commit starts a related search and the preview locates a different commit in live history', async context => {
  const { press, query, menu, pages, views } = await panel(context, reset, {
    detail: request => request.skip === '0' ? { next: 1 } : { commits: [{ sha: base, parents: [], subject: 'Earlier work' }] },
  })
  await press('.vcs-timeline-row:not(.vcs-worktree-row)')
  await press('.vcs-history-more')
  await press('[data-operation-related]')
  assert.equal(pages[0].search, head)
  assert.equal(pages[0].filter, '*')
  await menu(true)
  await press('[data-ref-kind="operation"] [data-view="after"]')
  assert.equal(views[0].view, 'after')
  await press('.vcs-operation-detail .vcs-operation-more')
  assert.deepEqual(views[1], { ...views[0], skip: '1' })
  assert.ok(query(`.vcs-operation-commit[data-sha="${head}"]`))
  await press(`.vcs-operation-commit[data-sha="${base}"] .vcs-operation-locate`)
  assert.ok(!query('.vcs-operations'))
  assert.match(query('.vcs-timeline-row[aria-current="true"]').textContent, /Earlier work/u)
})

function clipboard(context: TestContext, writeText: (text: string) => Promise<void>) {
  const saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  context.after(() => {
    if (saved) Object.defineProperty(navigator, 'clipboard', saved)
    else delete (navigator as { clipboard?: Clipboard }).clipboard
  })
}

test('the operation menu copies the reflog selector and description without reading detail or offering a move of HEAD', async context => {
  const copied: string[] = []
  clipboard(context, async text => { copied.push(text) })
  const { open, query, menu, press, views } = await panel(context)
  await open()
  await menu()
  assert.ok(!query('[data-recovery="moveBranch"]'))
  await press('[data-copy="id"]')
  await menu(true)
  await press('[data-copy="description"]')
  assert.deepEqual(copied, [reset.selector, reset.description])
  assert.deepEqual(views, [])
})

test('a search replaces the paged log even if an earlier anchored page arrives last', async context => {
  const pending = Promise.withResolvers<OperationPage>()
  const old = { ...local, id: '9'.repeat(64), selector: 'refs/heads/topic@{1}', description: 'previous tip' }
  const { open, press, pages, query, fill, row } = await panel(context, reset, {
    list: request => {
      if (request.anchor) return pending.promise
      if (request.search) return page([old])
      return request.filter === local.ref ? page([local], 9) : page([reset])
    },
  })
  await open()
  await press('.vcs-operation-filter')
  await press(`[data-filter="${local.ref}"]`)
  assert.ok(row(local) && !row(reset))
  await press('.vcs-operation-more')
  assert.deepEqual(pages.at(-1), { ...pages[1], skip: '9', anchor })
  context.mock.timers.enable({ apis: ['setTimeout'] })
  await fill(query('.vcs-operation-search input'), 'previous')
  await fill(query('.vcs-operation-search input'), 'previous tip')
  await act(async () => context.mock.timers.tick(500))
  assert.equal(pages.length, 4)
  assert.deepEqual(pages.at(-1), { ...pages[1], skip: '0', search: 'previous tip' })
  assert.ok(row(old))
  await act(async () => pending.resolve(page([local])))
  assert.ok(row(old) && !row(local))
})

test('refreshing a scrolled operation log can replace all virtual rows with an empty result', async context => {
  const rows = Array.from({ length: 50 }, (_, index) => ({ ...reset, id: index.toString(16).padStart(64, '0'),
    selector: `HEAD@{${index}}` }))
  let entries = rows
  const { open, press, query, row } = await panel(context, reset, { list: () => page(entries) })
  await open()
  const list = query('.vcs-operation-list')
  await act(async () => {
    list.scrollTop = 1000
    list.dispatchEvent(new window.Event('scroll'))
  })
  assert.ok(row(rows[40]))
  entries = []
  await press('.vcs-operation-refresh')
  assert.ok(!query('.vcs-operation-row'))
  assert.match(query('.vcs-operation-list').textContent, /operations.empty/u)
  entries = rows.slice(0, 3)
  await press('.vcs-operation-refresh')
  assert.ok(entries.every(entry => row(entry)))
})

test('a jj merge has no implicit comparison parent and a late diff cannot replace another parent', async context => {
  const pending = Promise.withResolvers<Partial<OperationDetail>>()
  const [left, right] = merge.parents
  const { query, open, menu, press, views } = await panel(context, merge, {
    detail: request => request.parent === left ? pending.promise : { diff: 'right parent' },
  })
  await open()
  assert.ok(query('.vcs-operations[data-kind="jj"]'))
  await menu()
  assert.ok(!query('[data-recovery]'), 'a current merge has no single parent and is already the current state')
  await press('[data-ref-kind="operation"] [data-view="diff"]')
  assert.deepEqual(views, [])
  await press(`[data-parent="${left}"]`)
  await press(`[data-parent="${right}"]`)
  assert.deepEqual(views.map(({ id, parent, view }) => ({ id, parent, view })),
    [left, right].map(parent => ({ id: merge.id, parent, view: 'diff' })))
  await act(async () => pending.resolve({ diff: 'left parent' }))
  assert.equal(query('.vcs-operation-diff').textContent, 'right parent')
})

test('the jj root has no synthetic actor, time or recovery action and opens its only historical state', async context => {
  const root = { ...abandon, id: '0'.repeat(128), parents: [], user: '@', time: 0, workspace: '', current: false, description: '' }
  const { open, row, menu, query, press, views } = await panel(context, root, { detail: () => ({ commits: [] }) })
  await open()
  assert.equal(row().querySelector('.vcs-timeline-title').textContent, 'operations.root')
  assert.ok(!row().querySelector('.vcs-timeline-author, .vcs-timeline-time'))
  await menu()
  assert.ok(!query('[data-recovery], [data-view="diff"], [data-view="before"]'))
  await press('[data-ref-kind="operation"] [data-view="after"]')
  assert.equal(views[0].id, root.id)
  assert.equal(views[0].view, 'after')
})

test('a jj workspace filter keeps a historical snapshot visible while Escape steps back from comparison', async context => {
  const snapshot = { ...abandon, id: abandon.parents[0], parents: ['9'.repeat(128)], workspace: 'review',
    description: 'snapshot working copy', snapshot: true, current: false }
  const { open, press, query, pages, row, view, escape, posts, views } = await panel(context, abandon, {
    list: request => page(request.filter === 'review' ? [snapshot] : [abandon, snapshot]),
  })
  await open()
  assert.equal(pages[0].filter, '*')
  assert.ok(row() && row(snapshot))
  await press('.vcs-operation-filter')
  await press('[data-filter="review"]')
  assert.ok(!row())
  assert.match(row(snapshot).textContent, /operations.snapshot/u)
  await act(async () => {
    row(snapshot).focus()
    row(snapshot).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  assert.equal(views[0].id, snapshot.id)
  await view('after')
  await view('compareAfter')
  const detail = () => query('.vcs-operation-detail')
  assert.equal(detail().dataset.view, 'compareAfter')
  await act(async () => { detail().focus() })
  await escape(detail())
  assert.equal(detail().dataset.view, 'after')
  await escape(detail())
  assert.equal(detail().dataset.view, 'diff')
  await escape(detail())
  assert.ok(!detail() && row(snapshot) && !row())
  assert.ok(document.activeElement === row(snapshot))
  assert.deepEqual(posts, [])
})

test('a jj comparison keeps its original graph if the current operation changes before the next page', async context => {
  const historical = { ...abandon, current: false }
  const { open, menu, press, view, query, views } = await panel(context, historical, {
    detail: request => {
      if (request.view !== 'compareAfter') return {}
      return request.skip === '0' ? { from: historical.id, to: merge.id, next: 1 }
        : { from: historical.id, to: '7'.repeat(128), commits: [{ sha: base, parents: [], subject: 'Different graph' }] }
    },
  })
  await open()
  await menu()
  await press('[data-ref-kind="operation"] [data-view="after"]')
  await view('compareAfter')
  await press('.vcs-operation-detail .vcs-operation-more')
  assert.deepEqual(views[2], { ...views[1], skip: '1' })
  assert.equal(query('.vcs-operation-detail [role="alert"]').textContent, 'recovery.stale')
  assert.equal(query('.vcs-operation-detail .vcs-operation-more').textContent, 'error.retry')
  assert.ok(query(`.vcs-operation-commit[data-sha="${head}"]`))
  assert.ok(!query(`.vcs-operation-commit[data-sha="${base}"]`))
  await press('.vcs-operation-detail .vcs-operation-more')
  assert.deepEqual(views[3], views[1], 'retry must restart the comparison from the first page')
  assert.ok(!query('.vcs-operation-detail [role="alert"]'))
})

for (const scope of ['workbench', 'outside session', 'multiple workspaces', 'sibling only']) {
  test(`jj operation history remains read-only for ${scope}`, async context => {
    const { open, menu, press, query, mount, toggleWorkspaces, pages, views, posts } = await panel(context, abandon, {
      enclosing: scope !== 'outside session',
    })
    if (scope === 'workbench') await mount({ sessionScope: false })
    if (scope === 'multiple workspaces') await toggleWorkspaces('review')
    if (scope === 'sibling only') await toggleWorkspaces('review', 'default')
    await open()
    await menu()
    assert.ok(!query('[data-recovery]'))
    await press('[data-ref-kind="operation"] [data-view="before"]')
    assert.ok(query(`.vcs-operation-commit[data-sha="${lost}"]`))
    assert.ok(!query('[data-recovery]'))
    for (const request of [pages[0], views[0]]) {
      assert.equal(request.repo, repo)
      assert.equal(request.worktree, scope === 'sibling only' ? '/review' : undefined)
    }
    assert.deepEqual(posts, [])
  })
}

test('an unverifiable old Git value offers only the recorded destination for recovery', async context => {
  const { open, menu, query } = await panel(context, { ...reset, before: null })
  await open()
  await menu()
  assert.ok(!query('[data-view="before"], [data-recovery][data-side="before"]'))
  assert.ok(query('[data-recovery="branch"][data-side="after"]'))
})

test('an unchanged Git tip offers each kind of recovery only once', async context => {
  const { open, menu } = await panel(context, { ...local, before: local.after })
  await open()
  await menu()
  const choices = [...document.querySelectorAll<HTMLElement>('[data-recovery]')]
  assert.deepEqual(choices.map(item => item.dataset.recovery).sort(), ['branch', 'moveBranch'])
  assert.ok(choices.every(item => item.dataset.side === 'after'))
})

test('renaming a branch invalidates an in-flight preview and only the displayed impact can be confirmed once', async context => {
  const pending = Promise.withResolvers<Response>()
  const result = { action: 'branch', name: branch.name, to: lost }
  const impact = { ...result, from: null, fingerprint, diff: 'create saved/topic' }
  const { open, menu, press, name, click, submit, dialog, posts, pages, query } = await panel(context, reset, {
    recover: request => 'name' in request && request.name === 'earlier' ? pending.promise : Response.json(request.fingerprint ? result : impact),
  })
  await open()
  await menu()
  await press('[data-recovery="branch"][data-side="before"]')
  await name('bad..ref')
  await click(submit())
  assert.equal(dialog().querySelector('[role="alert"]').textContent, 'error.branchInvalid')
  assert.deepEqual(posts, [])
  await name('earlier')
  await click(submit())
  await name(branch.name)
  await click(submit())
  await act(async () => pending.resolve(Response.json({ ...impact, name: 'earlier', fingerprint: '9'.repeat(64), diff: 'earlier' })))
  const previews = [{ ...branch, name: 'earlier' }, branch]
  assert.deepEqual(posts, previews)
  assert.equal(query('.vcs-recovery-diff').textContent, impact.diff)
  assert.ok(dialog().textContent.includes(lost))
  await act(async () => { submit().click(); submit().click() })
  assert.deepEqual(posts, [...previews, { ...branch, fingerprint }])
  assert.ok(!dialog())
  assert.equal(pages.length, 2)
  assert.ok(query('.vcs-operation-notice').textContent.includes(branch.name))
})

test('the bookmark preview and confirmation name the selected commit in the chosen jj parent graph', async context => {
  const parent = merge.parents[1]
  const bookmark = { ...write, id: merge.id, parent, action: 'bookmark', side: 'before', sha: lost, name: 'saved' }
  const result = { action: 'bookmark', name: bookmark.name, to: lost }
  const { open, row, click, press, view, name, submit, query, posts } = await panel(context, merge, {
    detail: () => ({ commits: [
      { sha: head, subject: 'Other commit', parents: [lost] },
      { sha: lost, subject: 'Lost change', parents: [base], changeId: 's'.repeat(32), conflict: true },
    ] }),
    recover: request => Response.json(request.fingerprint ? result : { ...result, from: null, fingerprint, diff: 'save bookmark' }),
  })
  await open()
  await click(row())
  await press(`[data-parent="${parent}"]`)
  assert.ok(!query('[data-recovery="bookmark"]'))
  await view('before')
  await press(`.vcs-operation-commit[data-sha="${lost}"] [data-recovery="bookmark"]`)
  await name(bookmark.name)
  await click(submit())
  assert.deepEqual(posts, [bookmark])
  await click(submit())
  assert.deepEqual(posts, [bookmark, { ...bookmark, fingerprint }])
})

test('an expired Git move refreshes the shifted selector without replaying the old confirmation', async context => {
  const copied = Promise.withResolvers<void>()
  clipboard(context, () => copied.promise)
  const next = { ...local, id: '9'.repeat(64), before: base, description: 'another reset' }
  const move = { ...write, id: local.id, selector: local.selector, action: 'moveBranch', side: 'before' }
  const impact = { action: 'moveBranch', name: 'topic', from: head, to: lost, fingerprint, diff: 'move only topic' }
  let latest = local
  const { open, menu, click, press, row, query, posts, dialog, submit } = await panel(context, local, {
    list: request => page([request.filter === local.ref ? latest : reset]),
    recover: request => {
      if (!request.fingerprint) return Response.json(impact)
      latest = next
      return Response.json({ error: { code: 'ref-stale' } }, { status: 409 })
    },
  })
  await open()
  await press('.vcs-operation-filter')
  await press(`[data-filter="${local.ref}"]`)
  await menu()
  await press('[data-copy="id"]')
  await menu()
  await press('[data-recovery="moveBranch"][data-side="before"]')
  await click(submit())
  assert.ok(document.activeElement === dialog().querySelector('[data-autofocus]'))
  for (const text of ['topic', head, lost, 'recovery.moveRisk']) assert.ok(dialog().textContent.includes(text))
  await click(submit())
  assert.deepEqual(posts, [move, { ...move, fingerprint }])
  assert.ok(!dialog() && row(next) && !row(local))
  assert.match(query('.vcs-operation-notice').textContent, /recovery.stale/u)
  await act(async () => copied.resolve())
  assert.match(query('.vcs-operation-notice').textContent, /recovery.stale/u)
})

test('a valid fingerprint for the wrong Git commit cannot reach confirmation', async context => {
  const { open, menu, press, name, click, submit, dialog, posts, pages, query } = await panel(context, reset, {
    recover: () => Response.json({ action: 'branch', name: branch.name, from: null, to: base, fingerprint, diff: 'wrong tip' }),
  })
  await open()
  await menu()
  await press('[data-recovery="branch"][data-side="before"]')
  await name(branch.name)
  await click(submit())
  assert.ok(!dialog())
  assert.match(query('.vcs-operation-notice').textContent, /recovery.stale/u)
  assert.deepEqual(posts, [branch])
  assert.equal(pages.length, 2)
})

test('a protected jj restore never advances from preview to a write', async context => {
  const { open, menu, press, click, submit, dialog, posts, pages, query } = await panel(context, { ...abandon, current: false }, {
    recover: () => Response.json({ error: { code: 'worktree-protected' } }, { status: 409 }),
  })
  await open()
  await menu()
  assert.ok(!query('[data-recovery="undo"], [data-recovery="redo"]'))
  await press('[data-recovery="restore"]')
  await click(submit())
  assert.equal(dialog().querySelector('[role="alert"]').textContent, 'error.worktreeProtected')
  assert.equal(submit().textContent, 'recovery.preview')
  assert.deepEqual(posts, [{ ...write, id: abandon.id, action: 'restore' }])
  assert.equal(pages.length, 1)
})

test('redo without an undo explains why the preview failed and never confirms', async context => {
  const { open, menu, press, click, submit, dialog, posts } = await panel(context, abandon, {
    recover: () => Response.json({ error: { code: 'worktree-failed' } }, { status: 409 }),
  })
  await open()
  await menu()
  await press('[data-recovery="redo"]')
  await click(submit())
  assert.equal(dialog().querySelector('[role="alert"]').textContent, 'recovery.noRedo')
  assert.equal(submit().textContent, 'recovery.preview')
  assert.deepEqual(posts, [{ ...write, id: abandon.id, action: 'redo' }])
})

test('a canceled undo preview cannot open a confirmation for a later action', async context => {
  const pending = Promise.withResolvers<Response>()
  const { open, menu, press, submit, posts, click, dialog, escape, query } = await panel(context, abandon, {
    recover: () => pending.promise,
  })
  await open()
  await menu()
  assert.ok(!query('[data-recovery="restore"]'))
  await press('[data-recovery="undo"]')
  await click(submit())
  await escape(dialog())
  await menu()
  await press('[data-recovery="revert"]')
  await act(async () => pending.resolve(Response.json({ action: 'undo', name: 'default', from: head, to: lost,
    fingerprint, diff: 'abandoned preview' })))
  assert.match(dialog().textContent, /recovery.revert/u)
  assert.ok(!query('.vcs-recovery-diff'))
  assert.deepEqual(posts, [{ ...write, id: abandon.id, action: 'undo' }])
})

for (const action of ['undo', 'redo']) {
  test(`jj ${action} reports an uncertain result and refreshes once without retrying`, async context => {
    const pending = Promise.withResolvers<Response>()
    const preview = { ...write, id: abandon.id, action }
    const impact = { action, name: 'default', from: head, to: lost, fingerprint, diff: 'working copy changes' }
    const { open, menu, press, submit, posts, click, pages, query, dialog, mount } = await panel(context, abandon, {
      recover: request => request.fingerprint ? pending.promise : Response.json(impact),
    })
    await open()
    await menu()
    await press(`[data-recovery="${action}"]`)
    await click(submit())
    assert.ok(dialog().textContent.includes(`recovery.${action}Risk`))
    await click(submit())
    if (action === 'undo') {
      // A manual refresh during the write must not clear the outcome when the response is lost.
      await mount({ refresh: { revision: 1, reason: 'manual' } })
      await act(async () => pending.reject(new TypeError('lost reply')))
    } else {
      await act(async () => pending.resolve(Response.json({ action, name: 'default', to: base })))
    }
    assert.deepEqual(posts, [preview, { ...preview, fingerprint }])
    assert.ok(!dialog())
    assert.equal(query('.vcs-operation-notice')?.textContent, 'recovery.unknown')
    assert.equal(pages.length, 2)
  })
}

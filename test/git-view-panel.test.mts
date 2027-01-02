/** Exercise the temporary reader through the full panel, including its return to Jujutsu. */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { act } from 'react'
import { GIT_VIEW_CAPABILITIES, JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import { mountPanel } from './.helpers/jujutsu-panel.mts'

const scopeId = 'session-git-view'
const repo = '/source tree'
const sibling = '/review'
const workspace = 'default'
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const changeId = 'p'.repeat(32)
const indexVersion = '1'.repeat(64)
const fileVersion = '2'.repeat(64)
const worktrees = [{ path: repo, name: workspace, head }, { path: sibling, name: 'review', head: base }]
const gitCommit = { sha: base, parents: [], subject: 'Git base', refs: [], author: 'Ada', authorTime: 1700000000000 }
const commits = [{ ...gitCommit, sha: head, parents: [base], subject: 'Current work', workingCopy: true, changeId },
  { ...gitCommit, subject: 'Earlier work', changeId: 'q'.repeat(32) }]

interface ReadEntry extends Record<string, string | undefined> {
  name: string
}

interface PanelOptions {
  width?: number
  initial?: Record<string, unknown>
  colocated?: string[]
  update?: string
  indexOnly?: boolean
  missingJj?: boolean
  status?: (signal: AbortSignal | undefined, answer: Response) => Response | Promise<Response>
}

async function panel(context: TestContext, { width, initial, colocated = [repo], update = 'staged', indexOnly = false, missingJj = false,
  status = (_signal, answer) => answer }: PanelOptions = {}) {
  const reads: ReadEntry[] = []
  const inspections: Array<Record<string, unknown>> = []
  const posts: Array<Record<string, unknown>> = []
  const unexpected: Array<[string, string, Record<string, string>]> = []
  const view = await mountPanel(context, scopeId, async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    const params = Object.fromEntries(searchParams)
    const path = params.worktree ?? params.repo
    const target = { path, name: path === repo ? 'source tree' : 'review' }
    const name = pathname.slice('/api/vcs.'.length)
    const get = init.method === 'GET'
    if (get) reads.push({ name, ...params })
    if (get && params.view === 'git-readonly') {
      const viewKey = (path === repo ? 'a' : 'b').repeat(64)
      const json = (data: Record<string, unknown>) => Response.json({ ...data, viewKey })
      if (!colocated.includes(path)) return Response.json({ error: { code: 'not-a-repo' } }, { status: 404 })
      switch (name) {
        case 'status': {
          if (params.probe === '1') return json({ repo: target })
          const file = indexOnly ? { path: 'story', status: 'A', added: 1, deleted: 0 }
            : { path: 'story', status: 'M', added: 1, deleted: 1, partiallyStaged: update === 'staged' }
          return status(init.signal, json({ repo: target, vcs: 'git', capabilities: GIT_VIEW_CAPABILITIES,
            defaultNode: 'worktree', gitUpdate: update, updateHead: update === 'ready' ? head : undefined,
            branch: { name: null, oid: base, detached: true, unborn: false, upstream: null, ahead: 0, behind: 0 },
            groups: { staged: update === 'staged' ? [file] : [], unstaged: indexOnly ? [] : [file], untracked: [] },
            indexVersion, fileVersions: { story: fileVersion }, total: 1, untrackedTotal: 0, truncated: false }))
        }
        case 'log': return json({ commits: [gitCommit], historyVersion: '3'.repeat(64), nextSkip: null, truncated: false })
        case 'commit': return json({ commit: { ...gitCommit, files: [] }, truncated: false })
        case 'tree': return json({ kind: 'dir', path: '', total: 1, truncated: false, indexVersion,
          entries: [{ name: 'story', path: 'story', type: 'file' }] })
        case 'file': return json({ kind: 'text', path: 'story', text: params.scope === 'index' ? '30\n' : '60\n', lines: 1, indexVersion })
        case 'diff': {
          if (indexOnly) return json({ kind: 'text', path: 'story', before: false, after: true, indexVersion,
            hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+30'] }] })
          const lines = params.scope === 'staged' ? ['-10', '+30'] : ['-30', '+60']
          return json({ kind: 'text', path: 'story', before: true, after: true, indexVersion, indexOid: 'c'.repeat(40),
            hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }] })
        }
      }
    } else if (get && !params.view) {
      switch (name) {
        case 'repositories': return Response.json({ cwd: repo, repositories: [{ path: repo, name: 'source tree',
          enclosing: true, vcs: 'jujutsu', availableVcs: colocated.includes(repo) ? ['jujutsu', 'git'] : ['jujutsu'],
          capabilities: JUJUTSU_CAPABILITIES, worktrees }] })
        case 'status': {
          if (missingJj) return Response.json({ error: { code: 'vcs-missing' } }, { status: 503 })
          const copy = commits[path === repo ? 0 : 1]!
          return Response.json({ repo: target, vcs: 'jujutsu', capabilities: JUJUTSU_CAPABILITIES, defaultNode: '@',
            workingCopy: { node: '@', commitId: copy.sha, changeId: copy.changeId, refs: [], conflict: false,
              summary: { changed: 0, added: 0, deleted: 0 }, colocated: colocated.includes(path) || undefined } })
        }
        case 'log': return Response.json({ commits })
        case 'commit': return Response.json({ commit: { ...commits.find(row => row.sha === params.sha), files: [] } })
        case 'snapshot':
          inspections.push({ ...params, selected: searchParams.getAll('selected') })
          if (update === 'staged') return Response.json({ error: { code: 'worktree-dirty' } }, { status: 409 })
          return Response.json({ workspace, head, changeId, fingerprint: String(inspections.length).repeat(64) })
      }
    } else if (!params.view && init.method === 'POST' && name === 'snapshot') {
      posts.push(JSON.parse(init.body))
      return Response.json({ workspace, head, changeId, changed: false })
    }
    unexpected.push([init.method, pathname, params])
    return new Response(null, { status: 404 })
  }, width, initial)
  // Only count traffic from the temporary reader and its handoff below.
  if (!missingJj && colocated.includes(repo) && initial?.sessionScope !== false) {
    const request = { scopeId, repo, selected: [repo], head }
    assert.deepEqual(inspections, [request])
    assert.deepEqual(posts, update === 'staged' ? [] : [{ ...request, workspace, fingerprint: '1'.repeat(64) }])
    inspections.length = posts.length = 0
  }
  context.after(() => {
    assert.deepEqual(unexpected, [])
    assert.ok(reads.every(read => read.name !== 'status' || read.view || read.readOnly === '1'))
  })
  const { query, click } = view
  const press = async (action: string) => {
    const button = query(`[data-git-view-${action}]`)
    assert.ok(button, `expected ${action} button`)
    await click(button)
  }
  const expand = async (group: string) => {
    const file = query(`[data-git-view] [data-file-key="${group}|story"]`)
    assert.ok(file, `expected ${group} comparison`)
    const row = file.querySelector('.vcs-tree-file-head')
    if (row.getAttribute('aria-expanded') === 'false') await click(row)
    return file
  }
  const submit = () => query('[role="dialog"] [type="submit"]')
  return { ...view, press, expand, submit, reads, inspections, posts, setUpdate: (next: string) => { update = next } }
}

// mountPanel restores EventSource after unmount. Observe only the temporary subscriptions.
function observeGit() {
  const streams = new Set<EventTarget>()
  globalThis.EventSource = class extends window.EventTarget {
    constructor(url: string | URL) {
      super()
      if (new URL(String(url), window.location.href).searchParams.get('view') === 'git-readonly') streams.add(this)
    }
    close() { streams.delete(this) }
  } as unknown as typeof EventSource
  return () => {
    assert.equal(streams.size, 1)
    const [stream] = streams
    stream!.dispatchEvent(new window.MessageEvent('invalidate', { data: JSON.stringify({ domains: ['working'] }) }))
  }
}

test('a missing JJ command leaves verified Git comparisons read-only', async context => {
  const { query, press, reads, inspections, posts } = await panel(context, { missingJj: true, update: 'blocked' })
  assert.match(query('.vcs-empty-title').textContent, /error.toolMissing.*Jujutsu/u)
  assert.ok(reads.some(read => read.view === 'git-readonly' && read.probe === '1'))
  await press('open')
  await press('inspect')
  assert.ok(query('[data-git-view] [data-file-key="unstaged|story"]'))
  assert.ok(!query('[data-git-view-update], [data-stage-hunk], [data-snapshot]'))
  assert.deepEqual([...inspections, ...posts], [])
})

test('a pure anchor offers Git only when its colocated sibling is selected alone', async context => {
  const { query, toggleWorkspaces, press, reads, inspections, posts } = await panel(context,
    { colocated: [sibling], update: 'unavailable' })
  assert.ok(!query('[data-git-view-open]'))
  await toggleWorkspaces('review')
  assert.ok(!query('[data-git-view-open]'))
  await toggleWorkspaces('default')
  reads.length = 0
  await press('open')
  await press('inspect')
  assert.ok(query('[data-git-view] [data-file-key="unstaged|story"]'))
  assert.ok(!query('[data-git-view-update]'))
  assert.ok(reads.every(read => read.view === 'git-readonly' && read.repo === repo && read.worktree === sibling))
  await press('back')
  assert.ok(!query('[data-snapshot]'))
  assert.deepEqual([...inspections, ...posts], [])
})

test('the first Git refresh opens the pending worktree under its row, even one that was closed', async context => {
  const { query, click, press } = await panel(context, { width: 360 })
  const row = () => query('[data-git-view] .vcs-worktree-row')
  const step = () => query('[data-git-view] .vcs-timeline-step')
  await press('open')
  assert.match(row().textContent, /gitView.pendingRow/u)
  assert.equal(query('[data-git-view-refresh]').getAttribute('aria-label'), 'gitView.inspect')
  await click(row())
  assert.ok(!step(), 'the open row closes')
  await press('refresh')
  assert.ok(step().querySelector('[data-file-key="unstaged|story"]'), 'the first read shows what it found')
})

test('manual host refresh reads two Git comparisons and returning restores the Jujutsu selection', async context => {
  const { query, click, mount, press, expand, reads, inspections, posts } = await panel(context)
  const earlier = () => [...document.querySelectorAll('.vcs-timeline-row')].find(row => row.textContent?.includes('Earlier work'))
  await click(earlier())
  assert.ok(reads.every(read => !read.view || read.probe === '1'))
  reads.length = 0
  await press('open')
  assert.ok(query('[data-git-view] .vcs-worktree-mask [data-git-view-inspect]'))
  assert.ok(!query('[data-git-view] .vcs-snapshot-note'))
  assert.ok(reads.every(read => read.probe === '1' || read.name === 'log'))
  await mount({ refresh: { reason: 'manual', revision: 1 } })
  assert.ok(!query('[data-git-view] .vcs-worktree-mask'))
  assert.ok(!query('[data-git-view-update]'))
  await press('staged')
  assert.match(query('[data-git-view] [data-file-key="staged|story"]').textContent, /10.*30/su)
  assert.match((await expand('unstaged')).textContent, /30.*60/su)
  assert.ok(!query('[data-git-view] :is(.vcs-stage-gutter button, [data-stage-hunk], [data-snapshot])'))
  const diffs = reads.filter(read => read.name === 'diff')
  assert.deepEqual(diffs.map(read => read.scope).sort(), ['staged', 'unstaged'])
  assert.ok(diffs.every(read => read.indexVersion === indexVersion && read.path === 'story'))
  assert.equal(diffs.find(read => read.scope === 'unstaged')!.fileVersion, fileVersion)
  const row = [...document.querySelectorAll('[data-git-view] .vcs-timeline-row')].find(row => row.textContent?.includes('Git base'))
  assert.ok(row)
  await click(row)
  assert.ok(reads.some(read => read.name === 'commit' && read.sha === base), 'Git must not reuse the Jujutsu detail at the same SHA')
  assert.ok(reads.every(read => read.view === 'git-readonly' && read.scopeId === scopeId && read.repo === repo && !read.worktree))
  await press('back')
  assert.ok(!query('[data-git-view]'))
  assert.equal(earlier()!.getAttribute('aria-current'), 'true')
  assert.deepEqual([...inspections, ...posts], [])
})

test('inspecting from the keyboard keeps a navigation stop after the wide panel removes its prompt', async context => {
  const { query, press } = await panel(context)
  await press('open')
  await act(async () => query('[data-git-view-inspect]').focus())
  await press('inspect')
  assert.ok(document.activeElement!.matches('[data-git-view] .vcs-worktree-row[aria-current="true"]'))
})

for (const group of ['staged', 'unstaged']) test(`refreshing ${group} text keeps focus only while the reader owns it`, async context => {
  const pending = Promise.withResolvers<void>()
  let pause = false
  const { query, press, mount, expand, click } = await panel(context, { status: async (_signal, answer) => {
    if (pause) await pending.promise
    return answer
  } })
  const create = globalThis.__TEST_EDITOR__!
  globalThis.__TEST_EDITOR__ = options => {
    options.parent.tabIndex = -1
    return create(options)
  }
  const text = () => query('[data-git-view] .vcs-editor')
  const refresh = (revision: number) => mount({ refresh: { reason: 'manual', revision } })
  await press('open')
  await press('inspect')
  await click((await expand(group)).querySelector('.vcs-card-open'))
  const before = text()
  assert.ok(before && document.activeElement === before)
  await refresh(1)
  assert.ok(!before.isConnected && text() && document.activeElement === text(), 'return the keyboard to the replacement text')
  pause = true
  await refresh(2)
  const other = query('[data-git-view-back]')
  await act(async () => { other.focus(); pending.resolve() })
  assert.ok(text() && document.activeElement === other, 'a delayed response must not reclaim focus')
})

test('the same path opens read-only from the index or disk according to its Git comparison', async context => {
  const { query, press, expand, click, editors, reads, inspections, posts } = await panel(context)
  assert.ok(query('[data-snapshot]'))
  await press('open')
  await press('inspect')
  await click((await expand('staged')).querySelector('.vcs-card-open'))
  const staged = reads.filter(read => read.name === 'file')
  assert.deepEqual(staged.map(read => read.scope), ['index'])
  assert.equal(staged[0].view, 'git-readonly')
  assert.equal(staged[0].indexVersion, indexVersion)
  assert.equal(staged[0].path, 'story')
  assert.deepEqual(editors.at(-1), { text: '30\n', readOnly: true })
  assert.match(query('[data-git-view] .vcs-file-access').textContent, /changes.staged.*file.readOnly/u)
  assert.ok(!reads.some(read => read.name === 'tree'))
  assert.ok(!query('[data-git-view] :is(.vcs-file-save, .vcs-file-revert, .vcs-finder-create)'))
  await click(query('[data-git-view] .vcs-file-back'))
  await click((await expand('unstaged')).querySelector('.vcs-card-open'))
  assert.deepEqual(editors.at(-1), { text: '60\n', readOnly: true })
  assert.ok(!query('[data-git-view] :is(.vcs-file-save, .vcs-file-revert, .vcs-finder-create)'))
  assert.ok(reads.some(read => read.view === 'git-readonly' && read.name === 'file' && read.scope === 'worktree'
    && read.path === 'story' && read.indexVersion === indexVersion && read.fileVersion === fileVersion))
  assert.deepEqual([...inspections, ...posts], [])
})

for (const gesture of ['f', 'double click']) test(`${gesture} opens a staged addition from the index`, async context => {
  const { press, expand, click, editors, reads, inspections, posts } = await panel(context, { indexOnly: true })
  await press('open')
  await press('inspect')
  const line = (await expand('staged')).querySelector('[data-diff-line="add"]')
  assert.ok(line)
  await click(line)
  await act(async () => {
    line.dispatchEvent(gesture === 'f' ? new window.KeyboardEvent('keydown', { key: 'f', bubbles: true })
      : new window.MouseEvent('dblclick', { bubbles: true }))
  })
  assert.deepEqual(reads.filter(read => read.name === 'file').map(read => read.scope), ['index'])
  assert.deepEqual(editors.at(-1), { text: '30\n', readOnly: true })
  assert.deepEqual([...inspections, ...posts], [])
})

test('a global Git view offers JJ confirmation for a ready hint and does not refresh while hidden', async context => {
  const { query, mount, press, reads, inspections, posts, escape, submit } = await panel(context, {
    initial: { sessionScope: false }, update: 'ready',
  })
  await press('open')
  await press('inspect')
  assert.ok(query('[data-git-view] [data-file-key="unstaged|story"]'))
  assert.deepEqual([...inspections, ...posts], [])
  await press('update')
  assert.ok(!query('[data-git-view]'))
  assert.deepEqual(inspections, [{ scopeId, repo, selected: [repo], head }])
  assert.deepEqual(posts, [])
  await escape(submit())
  await press('open')
  assert.ok(query('[data-git-view]'))
  await mount({ sessionScope: false, visible: false })
  reads.length = inspections.length = 0
  await mount({ sessionScope: false, visible: false, refresh: { reason: 'manual', revision: 1 } })
  assert.deepEqual([...reads, ...inspections, ...posts], [])
})

test('a late identity failure cannot evict a newly opened view of the same tree', async context => {
  const pending = Promise.withResolvers<Response>()
  let first: AbortSignal | undefined
  const { query, press, inspections, posts } = await panel(context, { status: (signal, answer) => {
    if (first) return answer
    first = signal
    return pending.promise
  } })
  await press('open')
  await press('inspect')
  await press('back')
  assert.ok(first!.aborted)
  await press('open')
  if (query('[data-git-view-inspect]')) await press('inspect')
  assert.ok(query('[data-git-view-staged]'))
  await act(async () => pending.resolve(Response.json({ error: { code: 'not-a-repo' } }, { status: 404 })))
  assert.ok(query('[data-git-view-staged]'))
  assert.deepEqual([...inspections, ...posts], [])
})

test('repeated notifications during a status read retire its hint and schedule one follow-up', async context => {
  const pending = Promise.withResolvers<Response>()
  let first: Response | undefined
  const { query, press, reads, inspections, posts } = await panel(context, { update: 'ready', status: (_signal, answer) => {
    if (first) return answer
    first = answer
    return pending.promise
  } })
  const invalidate = observeGit()
  const count = () => reads.filter(read => read.view && read.name === 'status' && !read.probe).length
  await press('open')
  await press('inspect')
  await press('refresh')
  assert.equal(count(), 1)
  context.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await act(async () => { invalidate(); invalidate(); pending.resolve(first!) })
    assert.ok(!query('[data-git-view-update]'))
    assert.ok(!query('[data-git-view] [data-file-key]'), 'the superseded file list must not become visible')
    await act(async () => context.mock.timers.tick(500))
    assert.ok(query('[data-git-view-update]'))
    await act(async () => context.mock.timers.tick(500))
    assert.equal(count(), 2)
  } finally { context.mock.timers.reset() }
  assert.deepEqual([...inspections, ...posts], [])
})

test('revoking the current checkout clears the displayed Git state and reruns discovery', async context => {
  const colocated = [repo]
  const { query, press, reads, inspections, posts } = await panel(context, { colocated })
  await press('open')
  await press('inspect')
  assert.ok(query('[data-git-view-staged]'))
  colocated.length = 0
  reads.length = 0
  await press('refresh')
  assert.ok(!query('[data-git-view]'))
  assert.ok(!query('[data-git-view-open]'))
  assert.equal(query('.vcs-panel-result[role="alert"]')?.textContent, 'gitView.gone')
  assert.ok(reads.some(read => read.name === 'repositories'))
  assert.deepEqual([...inspections, ...posts], [])
})

test('return is read-only and only the latest Jujutsu inspection can authorize a snapshot', async context => {
  const { query, press, escape, mount, submit, inspections, posts } = await panel(context, { update: 'ready' })
  await press('open')
  await mount({ visible: false })
  await mount()
  await press('inspect')
  assert.ok(query('[data-git-view-update]'))
  await press('back')
  assert.deepEqual([...inspections, ...posts], [])
  for (let count = 1; count <= 2; count++) {
    await press('open')
    if (query('[data-git-view-inspect]')) await press('inspect')
    await press('update')
    assert.ok(!query('[data-git-view]'))
    assert.ok(submit())
    assert.deepEqual(inspections, Array(count).fill({ scopeId, repo, selected: [repo], head }))
    assert.deepEqual(posts, [])
    if (count === 1) await escape(submit())
  }
  await act(async () => { submit().click(); submit().click() })
  assert.deepEqual(posts, [{ scopeId, repo, selected: [repo], head, workspace, fingerprint: '2'.repeat(64) }])
  assert.ok(!submit())
})

test('staging while confirming in Jujutsu disables submission and offers the new Git comparison', async context => {
  const { query, click, press, submit, setUpdate, inspections, posts } = await panel(context, { update: 'ready' })
  const invalidate = observeGit()
  await press('open')
  await press('inspect')
  await press('update')
  assert.equal(inspections.length, 1)
  assert.ok(submit() && submit().getAttribute('aria-disabled') !== 'true')
  setUpdate('staged')
  await act(async () => invalidate())
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  await press('staged')
  assert.ok(!submit())
  assert.match(query('[data-git-view] [data-file-key="staged|story"]').textContent, /10.*30/su)
  assert.deepEqual(posts, [])
})

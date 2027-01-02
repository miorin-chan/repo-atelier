import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { RepoAtelier, createWorkspaceCache } from '../dist/react/index.js'
import { defaultState, saveState, worktreeNode } from '../dist/react/state.js'
import { loadClientModule, t, withHarness } from './.helpers/keyboard-harness.mts'
import type { WorkspaceCacheOptions } from '../dist/react/index.js'

// This fixture has one canonical directory per panel. Aliasing, capacity,
// coalescing and disposal of requests are tested by the host store.
const createStore: WorkspaceCacheOptions['createStore'] = ({ create }) => {
  const values = new Map<string, ReturnType<typeof create>>()
  return {
    resolve: (_, key) => values.get(key ?? '') ?? null,
    bind(_, _hint, key) {
      const entry = values.get(key) ?? create(key)
      values.set(key, entry)
      return entry
    },
    request: (_, _key, _resource, read, signal) => read(signal),
    forEach: run => values.forEach(run),
    cancel() {},
    drop(_, key) { if (key) values.delete(key) },
    dispose() { values.clear() },
  }
}

function makeRepo(name: string, path = `/ws/${name}`) {
  return { path, name, enclosing: false, vcs: 'git', capabilities: GIT_CAPABILITIES }
}

function makeCommit(sha: string, subject = `commit ${sha}`, time = 1_700_000_000) {
  return { sha, parents: [], refs: [], author: 'Ada', authorTime: time, subject, workingCopy: false }
}

function makeOverviewRepo(path: string, name: string, { ahead = 0, behind = 0, dirty = 0 } = {}) {
  return {
    path,
    name,
    vcs: 'git',
    registered: true,
    supported: true,
    remotes: ['origin'],
    fetchedAt: 1_700_000_000,
    drift: [],
    baselines: [{ name: 'origin/main', sha: '0'.repeat(40) }],
    checkouts: [{ path, primary: true, branch: 'main', head: '1'.repeat(40), dirty }],
    pointers: [{
      id: `branch:main`,
      kind: 'branch',
      name: 'main',
      sha: '1'.repeat(40),
      time: 1_700_000_000,
      upstream: 'origin/main',
      track: { ahead, behind, gone: false },
      base: 'origin/main',
      ahead,
      behind,
      unique: ahead,
      published: 0,
      levelRemotes: ahead === 0 && behind === 0 ? ['origin'] : [],
      state: ahead > 0 ? 'ahead' : behind > 0 ? 'behind' : 'synced',
      occupant: { path, primary: true },
    }],
  }
}

function makeStatus(repo: ReturnType<typeof makeRepo>, file = 'a.js') {
  return {
    repo,
    vcs: 'git',
    capabilities: GIT_CAPABILITIES,
    total: 1,
    untrackedTotal: 0,
    branch: { name: 'main', oid: '1'.repeat(40), unborn: false },
    stageHistory: { undo: null, redo: null },
    groups: { staged: [], unstaged: [{ path: file, status: 'M', added: 1, deleted: 0 }], untracked: [] },
  }
}

function installEventSources() {
  const sources: Array<{ url: string; closed: boolean; dispatchEvent: (e: Event) => boolean }> = []
  const OriginalEventSource = globalThis.EventSource
  globalThis.EventSource = class extends EventTarget {
    static CLOSED = 2
    readyState = 0
    url: string
    closed = false
    constructor(url: string) {
      super()
      this.url = url
      sources.push(this)
    }
    close() { this.closed = true }
  } as unknown as typeof EventSource
  return {
    sources,
    latest: () => sources.at(-1),
    restore() {
      if (OriginalEventSource === undefined) delete (globalThis as Record<string, unknown>).EventSource
      else globalThis.EventSource = OriginalEventSource
    },
  }
}

test('repo snapshots bound each domain, keep readings scope-local and advance dirty marks monotonically', async () => {
  await withHarness({ fakeWindow: true }, async harness => {
    const {
      WORKSPACE_ACTIVITY_ENTRIES_MAX,
      WORKSPACE_LOG_COMMITS_MAX,
      boundCachedActivity,
      boundCachedLog,
      createWorkspaceCache,
    } = await loadClientModule('src/react/workspace-cache.ts', harness)

    const clock = 1_000
    const cache = createWorkspaceCache({ createStore, maxRepos: 2, now: () => clock })
    const a = cache.bind('s-1', '/real/a', '/real/a')
    a.sweptAt = clock
    cache.saveReading(a, 's-1', 'r1', { ref: 'HEAD' }, 150)
    cache.saveReading(a, 'ws:id', 'r1', { ref: 'all' }, 42)
    assert.equal(a.readings.get('s-1')!.get('r1')!.timelineScroll, 150)
    assert.equal(a.readings.get('ws:id')!.get('r1')!.ref, 'all')
    assert.ok(!a.readings.has('other'))

    // Per-repo LRU bound inside one workspace.
    cache.saveRepo(a, '/real/a/r1', { statusSettledAt: 10 })
    cache.saveRepo(a, '/real/a/r2', { statusSettledAt: 20 })
    cache.saveRepo(a, '/real/a/r3', { statusSettledAt: 30 })
    assert.equal(a.repos.has('/real/a/r1'), false, 'oldest repo evicted')
    assert.equal(a.repos.has('/real/a/r2'), true)
    assert.equal(a.repos.has('/real/a/r3'), true)

    // Log and activity entry bounds preserve pagination cursors.
    const bigLog = boundCachedLog({
      status: 'ready',
      commits: Array.from({ length: WORKSPACE_LOG_COMMITS_MAX + 25 }, (_, i) => makeCommit(`${i}`)),
      stashes: [],
      stashesTruncated: false,
      worktreeHeads: null,
      error: null,
      truncated: false,
      hasMore: false,
      loadingMore: true,
    })
    assert.equal(bigLog.commits.length, WORKSPACE_LOG_COMMITS_MAX)
    assert.equal(bigLog.hasMore, true)
    assert.equal(bigLog.loadingMore, false)

    const bigActivity = boundCachedActivity({
      entries: Array.from({ length: WORKSPACE_ACTIVITY_ENTRIES_MAX + 15 }, (_, i) => ({
        repo: '/real/a/r1',
        time: 10_000 - i,
        commit: makeCommit(`${i}`, `c${i}`, 10_000 - i),
      })),
      next: null,
      failures: [],
    })
    assert.equal(bigActivity.entries.length, WORKSPACE_ACTIVITY_ENTRIES_MAX)
    assert.equal(bigActivity.next, 10_000 - (WORKSPACE_ACTIVITY_ENTRIES_MAX - 1))

    cache.markAllDirty()
    assert.ok(a.dirtyAt > a.sweptAt)
    const afterBlur = a.dirtyAt
    cache.markDirty('/real/a')
    assert.ok(a.dirtyAt > afterBlur)
    cache.dispose()
  })
})

test('RepoAtelier shares warm workspace cache across scopes, tiers revalidation, keeps dirty state on early unmount, preserves revisions, and evicts on no-cwd', async () => {
  await withHarness({ width: 1280, fakeWindow: true }, async harness => {
    const es = installEventSources()
    harness.react.Component ??= class {}
    const {
      RepoAtelier,
      createWorkspaceCache,
      handoffReadingState,
    } = await loadClientModule('src/react/index.ts', harness)
    const {
      SINGLE_REPO_FRESH_MS,
      WORKSPACE_SWEEP_FRESH_MS,
    } = await loadClientModule('src/react/workspace-cache.ts', harness)

    let clock = 10_000
    const cache = createWorkspaceCache({ createStore, now: () => clock })
    const repoA = makeRepo('repo-a')
    const repoB = makeRepo('repo-b')
    const reads: string[] = []
    let failNoCwd = false
    const holdRepos: { resolve: (() => void) | null } = { resolve: null }
    let holdReposGate: Promise<void> | null = null

    globalThis.fetch = (async (url: string) => {
      const parsed = new URL(url, 'http://127.0.0.1')
      reads.push(parsed.pathname)
      if (parsed.pathname === '/api/vcs.repositories') {
        if (holdReposGate !== null) await holdReposGate
        if (failNoCwd) {
          return {
            ok: false,
            status: 400,
            async json() { return { error: { code: 'no-cwd', message: 'missing cwd' } } },
          }
        }
        return { ok: true, status: 200, async json() { return { cwd: '/ws', repositories: [repoA, repoB] } } }
      }
      if (parsed.pathname === '/api/vcs.status') {
        const repoPath = parsed.searchParams.get('repo')
        return { ok: true, status: 200, async json() { return makeStatus(repoPath === repoB.path ? repoB : repoA) } }
      }
      if (parsed.pathname === '/api/vcs.log') {
        return { ok: true, status: 200, async json() { return { commits: [makeCommit('1'.repeat(40), 'initial')], truncated: false } } }
      }
      if (parsed.pathname === '/api/vcs.overview') {
        const lines = [
          { type: 'scope', cwd: '/ws', repositories: 2 },
          { type: 'repository', repository: makeOverviewRepo(repoA.path, 'repo-a', { ahead: 1 }) },
          { type: 'repository', repository: makeOverviewRepo(repoB.path, 'repo-b', { ahead: 2 }) },
          { type: 'done' },
        ].map(line => JSON.stringify(line)).join('\n') + '\n'
        const encoded = new TextEncoder().encode(lines)
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) { controller.enqueue(encoded); controller.close() },
          }),
          async text() { return lines },
        }
      }
      if (parsed.pathname === '/api/vcs.activity') {
        return { ok: true, status: 200, async json() { return { entries: [], next: null, failures: [] } } }
      }
      return { ok: true, status: 200, async json() { return { kind: 'text', path: 'a.js', before: true, after: true, hunks: [] } } }
    }) as unknown as typeof fetch

    const settleWatch = async () => {
      await harness.settle()
      await new Promise(resolve => { setTimeout(resolve, 190) })
      await harness.settle()
    }
    const takeReads = () => reads.splice(0).sort()
    const mount = (scopeId: string, activityAt: number | null = null, refresh: object | null = null) => harness.mount(
      harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', cache, workspaceKey: '/ws', activityAt, refresh }),
    )

    try {
      // 1. Cold mount populates shared workspace cache.
      mount('session-1')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.ok(reads.length > 0, 'cold mount fetches data')
      assert.ok(harness.document.body.querySelector('.vcs-skeleton-timeline') == null)
      const entry = cache.resolve('session-1', '/ws')
      assert.notEqual(entry, null)
      // Pre-populate a diff entry tied to repoA's current revision to verify monotonic revision preservation.
      entry.diffCache.set('sentinel', { status: 'ready', diff: { kind: 'text', path: 'a.js', before: true, after: true, hunks: [] }, error: null })
      takeReads()

      // 2. Full unmount + brand-new scope within 1.5s renders frame-0 with 0 skeletons and 0 requests.
      clock += 500
      harness.unmount()
      mount('ws:default')
      assert.ok(harness.document.body.querySelector('.vcs-skeleton-timeline') == null, 'frame 0 skips timeline skeleton on remount')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.deepEqual(takeReads(), [], 'fresh cross-scope remount performs zero reads inside 1.5s')

      // 2b. In-place scopeId swap (without unmount) also skips skeleton and performs 0 reads inside 1.5s.
      mount('ws:in-place')
      assert.ok(harness.document.body.querySelector('.vcs-skeleton-timeline') == null, 'frame 0 skips timeline skeleton on in-place swap')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.deepEqual(takeReads(), [], 'fresh in-place scopeId swap performs zero reads inside 1.5s')

      // 3. Between 1.5s and 20s (!dirty), only single-repo status + log revalidate (no repositories/overview/activity sweep).
      clock += SINGLE_REPO_FRESH_MS + 100
      mount('session-2')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.deepEqual(takeReads(), ['/api/vcs.log', '/api/vcs.status'], 'tier-1 revalidation reads focused repo only')
      assert.ok(entry.background.working >= 1 && entry.background.history >= 1, 'background revisions persist on cache entry')

      // 4. Mid-debounce unmount preserves dirty mark (activityAt > sweptAt or blur).
      cache.markAllDirty()
      mount('session-3')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      // Unmount immediately before the 160ms debounce elapses.
      harness.unmount()
      assert.ok(entry.dirtyAt > entry.sweptAt, 'dirtyAt remains set when unmounted mid-debounce')
      takeReads()

      // 5. Next mount past dirty state runs full background SWR sweep and shows ProgressLine busy state.
      holdReposGate = new Promise<void>(resolve => { holdRepos.resolve = resolve })
      mount('session-4', entry.sweptAt + 1)
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      const progress = harness.document.body.querySelector('.vcs-progress')!
      assert.equal(progress.attributes.get('data-busy'), 'true', 'background catch-up drives ProgressLine')
      assert.ok(reads.includes('/api/vcs.repositories'))
      holdRepos.resolve?.()
      holdReposGate = null
      await harness.settle()
      assert.equal(progress.attributes.get('data-busy'), undefined, 'ProgressLine clears once catch-up settles')

      // 6. Cross-view handoff across repositories keeps shared diffCache intact and hydrates target repo on frame 0.
      const prevScope = 'session-4'
      const nextScope = 'ws:handoff'
      // First switch session-4 to repoB so its status & log are cached, then hand off into a panel seated on repoA.
      const repoBRow = harness.document.body.querySelector(`[data-repository="${repoB.path}"]`)
      assert.ok(repoBRow != null)
      repoBRow.props.onClick({ stopPropagation() {}, target: repoBRow, currentTarget: repoBRow })
      await harness.settle()
      assert.equal(entry.repos.has(repoB.path), true, 'repoB status/log cached after switch')
      handoffReadingState(prevScope, nextScope, { preserveTiled: true })
      // Seed a separate mounted panel on repoA, then hand off repoB reading state into it.
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId: 'ws:handoff-live', t, locale: 'en-US', cache, workspaceKey: '/ws' }))
      await harness.settle()
      handoffReadingState(prevScope, 'ws:handoff-live', { preserveTiled: true })
      await harness.settle()
      assert.equal(entry.diffCache.has('sentinel'), true, 'shared diffCache survives cross-repo handoff')
      assert.ok(harness.document.body.querySelector('.vcs-skeleton-timeline') == null, 'handed-off repo hydrates without timeline skeleton')
      assert.ok(entry.background.working >= 1, 'background revisions remain monotonic across mounts')

      // 7. Advancing beyond 20s also triggers a workspace sweep.
      takeReads()
      clock += WORKSPACE_SWEEP_FRESH_MS + 100
      mount('session-5')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.ok(takeReads().includes('/api/vcs.repositories'), 'stale >=20s mount triggers workspace sweep')

      // 7b. Explicit refresh while All repositories/Overview is inactive marks the workspace dirty.
      const beforeRefreshDirty = entry.dirtyAt
      holdReposGate = new Promise<void>(resolve => { holdRepos.resolve = resolve })
      mount('session-5', null, { reason: 'manual', revision: 1 })
      await harness.settle()
      assert.ok(entry.dirtyAt > beforeRefreshDirty && entry.dirtyAt > entry.sweptAt,
        'explicit refresh with inactive overview or activity marks entry dirty')
      holdRepos.resolve?.()
      holdReposGate = null
      await harness.settle()

      // 8. no-cwd error evicts the cached entry.
      failNoCwd = true
      clock += WORKSPACE_SWEEP_FRESH_MS + 100
      mount('session-6')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.equal(cache.resolve('session-6', '/ws'), null, 'no-cwd drops stale workspace cache entry')
    } finally {
      es.restore()
      cache.dispose()
    }
  })
})

interface StagingContext {
  a: string
  b: string
  primary: string
  entry: any
  reads: Array<string | null>
  writes: Array<[string, string]>
  statuses: string[]
  hold: { overview: Promise<void> | null; stage: Promise<void> | null; status: Promise<void> | null }
  render: (refresh: unknown) => Promise<void>
  disk: { operation: string | null; dirty: number; primary: number; other: number; branch: string; staged: boolean; failStatus: boolean }
  forced: string[]
  invalidate: (worktrees?: string[]) => Promise<void>
  toggle: () => Promise<void>
  select: (path: string) => Promise<void>
  remount: () => Promise<void>
  ready: () => Promise<void>
  tick: () => Promise<void>
}

// Keep the real panel effects and the host's response ordering independent. No watch
// events are needed to refresh the originating panel after its own index write.
async function stagingPanel(context: TestContext, run: (ctx: StagingContext) => Promise<void>, multiple = false) {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost', pretendToBeVisual: true })
  const { document } = window
  const es = installEventSources()
  const cache = createWorkspaceCache({ createStore, now: () => 10_000 })
  const a = makeRepo('linked'), b = makeRepo('other'), primary = '/ws/main'
  const tree = (path: string, primary: boolean) => ({ path, name: path.split('/').at(-1)!, primary, branch: primary ? 'main' : 'topic', head: '1'.repeat(40) })
  const repositories = [{ ...a, worktrees: [tree(a.path, false), tree(primary, true)] }, b]
  const reads: Array<string | null> = [], writes: Array<[string, string]> = [], statuses: string[] = []
  const hold: StagingContext['hold'] = { overview: null, stage: null, status: null }
  const disk: StagingContext['disk'] = { operation: null, dirty: 1, primary: 7, other: 0, branch: 'topic', staged: false, failStatus: false }
  const forced: string[] = []
  let staged = false
  const fetch = async (url: string, init?: RequestInit) => {
    const query = new URL(url, window.location.href)
    const repo = query.searchParams.get('repo')
    if (query.searchParams.get('fresh') === '1') forced.push(query.pathname)
    switch (query.pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: '/ws', repositories })
      case '/api/vcs.log': return Response.json({ commits: [], truncated: false })
      case '/api/vcs.status': {
        const path = query.searchParams.get('worktree') ?? repo ?? ''
        statuses.push(path)
        if (disk.failStatus) return Response.json({ error: { code: 'internal' } }, { status: 500 })
        const status: Record<string, any> = makeStatus(path === a.path ? a : path === primary ? makeRepo('main', primary) : b)
        if (path === primary) status.checkout = { dirty: disk.primary, operation: null }
        if (path === a.path) {
          status.branch.name = disk.branch
          status.checkout = { dirty: disk.dirty, operation: disk.operation }
          if (staged || disk.staged) status.groups.staged = status.groups.unstaged.splice(0)
        }
        await hold.status
        return Response.json(status)
      }
      case '/api/vcs.stage': {
        const body = JSON.parse(String(init?.body))
        writes.push([body.repo, body.scope])
        await hold.stage
        staged = body.scope === 'unstaged'
        disk.dirty++
        return Response.json({})
      }
      case '/api/vcs.overview': {
        reads.push(repo)
        const linked: Record<string, any> = makeOverviewRepo(a.path, a.name)
        linked.checkouts = [{ ...tree(a.path, false), branch: disk.branch, dirty: disk.dirty, operation: disk.operation }, { ...tree(primary, true), dirty: disk.primary }]
        const rows = [linked, makeOverviewRepo(b.path, b.name, { dirty: disk.other })].filter(row => !repo || row.path === repo)
        await hold.overview // Deliberately let superseded responses arrive after cancellation.
        return new Response([...rows.map(repository => ({ type: 'repository', repository })), { type: 'done' }]
          .map(line => JSON.stringify(line)).join('\n'))
      }
      default: throw new Error(query.pathname)
    }
  }
  const winRecord = window as unknown as Record<string, unknown>
  const globals: Record<string, unknown> = { window, document, fetch, IS_REACT_ACT_ENVIRONMENT: true }
  for (const key of ['sessionStorage', 'HTMLElement', 'Element', 'Node', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    globals[key] = winRecord[key]
  }
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 1600 })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else delete (globalThis as Record<string, unknown>)[key]
    })
  }
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const root = createRoot(document.querySelector('main')!)
  const scopeId = 'stage'
  saveState(scopeId, { ...defaultState(), repo: a.path, node: worktreeNode(a.path), nodeChosen: true, layout: 'repos',
    worktrees: multiple ? [a.path, primary] : [a.path] })
  const render = (refresh: unknown) => act(async () => { root.render(createElement(RepoAtelier, { scopeId, t, cache, workspaceKey: '/ws', refresh } as any)) })
  const click = (selector: string) => act(async () => {
    const button = document.querySelector<HTMLElement>(selector)
    assert.ok(button, selector)
    button.click()
  })
  try {
    await render(null)
    assert.deepEqual(reads.splice(0), [null])
    const entry = cache.resolve(scopeId, '/ws')
    await run({ a: a.path, b: b.path, primary, entry, reads, writes, statuses, hold, render, disk, forced,
      invalidate: (worktrees?: string[]) => act(async () => {
        es.latest()!.dispatchEvent(new MessageEvent('invalidate', { data: JSON.stringify({ domains: ['working'], worktrees }) }))
      }),
      toggle: () => click('.vcs-stage-file'), select: (path: string) => click(`[data-repository="${path}"]`),
      remount: async () => {
        await act(async () => { root.render(null) })
        await render(null)
      },
      ready: () => act(async () => { es.latest()!.dispatchEvent(new Event('ready')) }),
      tick: () => act(async () => { context.mock.timers.tick(500) }),
    })
  } finally {
    await act(async () => { root.unmount() })
    cache.dispose()
    es.restore()
    window.close()
  }
}

test('a slow save and queued index replacements share one detail read per round, even for a linked anchor', async context => {
  await stagingPanel(context, async ({ a, primary, entry, reads, statuses, hold, disk, invalidate, tick }) => {
    const row = () => entry.overview.repositories.get(a)
    const original = row()
    const slow = Promise.withResolvers<void>()
    statuses.length = 0
    hold.status = slow.promise
    disk.dirty = 2 // The moved file still occupies one detail row.
    await invalidate()
    await tick()
    disk.staged = true
    disk.dirty = 1
    disk.operation = 'merge'
    await invalidate()
    await invalidate()
    await tick()
    assert.deepEqual(reads, [], 'a slow status must not race a second overview scan')
    assert.deepEqual(statuses, [a])
    hold.status = null
    await act(async () => { slow.resolve() })
    assert.equal(row().checkouts[0].dirty, 2)
    assert.equal(original.checkouts[0].dirty, 1)
    await tick()
    await tick()
    assert.deepEqual(statuses, [a, a])
    assert.deepEqual(reads, [])
    assert.equal(entry.repos.get(a).statuses[a].data.groups.staged.length, 1)
    assert.equal(row().checkouts[0].operation, 'merge')
    assert.deepEqual(row().checkouts.map((tree: { path: string; dirty: number }) => [tree.path, tree.dirty]), [[a, 1], [primary, 7]])
    assert.equal(row().pointers, original.pointers)
  })
})

test('a multi-selection reads only changed worktrees and widens the batch on an unscoped signal', async context => {
  await stagingPanel(context, async ({ a, primary, entry, reads, statuses, disk, invalidate, tick }) => {
    assert.deepEqual(statuses.splice(0), [a, primary])
    const original = entry.repos.get(a).statuses[a].data
    disk.primary++
    await invalidate([primary])
    await tick()
    await tick()
    assert.deepEqual(statuses.splice(0), [primary])
    assert.equal(entry.repos.get(a).statuses[a].data, original)
    assert.deepEqual(entry.overview.repositories.get(a).checkouts.map((tree: { dirty: number }) => tree.dirty), [1, 8])
    for (const extra of [[a], undefined, ['/unknown']]) {
      await invalidate([primary])
      await invalidate(extra)
      await tick()
      assert.deepEqual(statuses.splice(0).sort(), [a, primary].sort())
    }
    await tick()
    assert.deepEqual(reads, [])
  }, true)
})

test('manual refresh recovers a missed change in both repositories and ignores late detail', async context => {
  await stagingPanel(context, async ({ a, b, entry, reads, hold, disk, forced, invalidate, tick, render }) => {
    const old = Promise.withResolvers<void>()
    hold.status = old.promise
    await invalidate()
    await tick()
    disk.dirty = 2
    disk.other = 3 // No watch event for either change.
    hold.status = null
    await render({ revision: 1, reason: 'manual' })
    await act(async () => { old.resolve() })
    await tick()
    assert.deepEqual(forced.sort(), ['/api/vcs.overview', '/api/vcs.status'])
    assert.deepEqual(reads, [null])
    assert.equal(entry.repos.get(a).statuses[a].data.checkout.dirty, 2)
    assert.deepEqual([a, b].map(repo => entry.overview.repositories.get(repo).checkouts[0].dirty), [2, 3])
  })
})

test('a failed background detail cannot supply its retained count to the overview', async context => {
  await stagingPanel(context, async ({ a, entry, reads, disk, invalidate, tick }) => {
    disk.dirty = 4
    disk.failStatus = true
    await invalidate()
    await tick()
    await tick()
    assert.deepEqual(reads, [a])
    assert.equal(entry.overview.repositories.get(a).checkouts[0].dirty, 4)
    assert.equal(entry.repos.get(a).statuses[a].data.checkout.dirty, 1)
  })
})

test('a changed branch in a working-only response requires the current repository pointers', async context => {
  await stagingPanel(context, async ({ a, entry, reads, disk, invalidate, tick }) => {
    disk.branch = 'another'
    await invalidate()
    await tick()
    await tick()
    assert.deepEqual(reads, [a])
    assert.equal(entry.overview.repositories.get(a).checkouts[0].branch, 'another')
  })
})

test('stage and unstage refresh the linked entry and its checkouts without sweeping other repositories', async context => {
  await stagingPanel(context, async ({ a, primary, entry, reads, writes, toggle, tick }) => {
    for (const [scope, dirty] of [['unstaged', 2], ['staged', 3]]) {
      await toggle()
      await tick()
      assert.deepEqual(writes.splice(0), [[a, scope]])
      assert.deepEqual(reads.splice(0), [a])
      assert.deepEqual(entry.overview.repositories.get(a).checkouts.map((tree: { path: string; dirty: number }) => [tree.path, tree.dirty]), [[a, dirty], [primary, 7]])
    }
  })
})

test('switching away during staging still updates the written repository and expires its cached status', async context => {
  await stagingPanel(context, async ({ a, b, entry, reads, statuses, hold, toggle, select, tick }) => {
    const write = Promise.withResolvers<void>()
    hold.stage = write.promise
    await toggle()
    await select(b)
    await tick()
    assert.deepEqual(reads.splice(0), [b])
    statuses.length = 0
    await act(async () => { write.resolve() })
    await tick()
    assert.deepEqual(reads, [a])
    assert.deepEqual(statuses, [])
    assert.equal(entry.overview.repositories.get(a).checkouts[0].dirty, 2)
    await select(a)
    assert.deepEqual(statuses, [a])
    assert.equal(entry.repos.get(a).statuses[a].data.groups.staged.length, 1)
  })
})

test('switching before the overview debounce preserves both targets without making the workspace stale', async context => {
  await stagingPanel(context, async ({ a, b, entry, reads, toggle, select, ready, tick }) => {
    await toggle()
    await select(b)
    await ready()
    await tick()
    await tick()
    assert.deepEqual(reads.sort(), [a, b].sort())
    assert.equal(entry.overview.repositories.get(a).checkouts[0].dirty, 2)
  })
})

test('a warm remount resumes only outstanding index reads and forgets settled ones', async context => {
  await stagingPanel(context, async ({ a, entry, reads, toggle, remount, tick }) => {
    await toggle()
    await remount()
    await tick()
    assert.deepEqual(reads.splice(0), [a])
    assert.equal(entry.overview.repositories.get(a).checkouts[0].dirty, 2)
    await remount()
    await tick()
    assert.deepEqual(reads, [])
  })
})

test('a pending manual sweep is followed by a targeted read and supersedes a late single-row response', async context => {
  await stagingPanel(context, async ({ a, entry, reads, hold, render, toggle, tick }) => {
    const sweep = Promise.withResolvers<void>()
    hold.overview = sweep.promise
    await render({ revision: 1, reason: 'manual' })
    await toggle()
    await tick()
    assert.deepEqual(reads, [null])
    hold.overview = null
    await act(async () => { sweep.resolve() })
    await tick()
    assert.deepEqual(reads.splice(0), [null, a])
    assert.equal(entry.overview.repositories.get(a).checkouts[0].dirty, 2)

    const late = Promise.withResolvers<void>()
    hold.overview = late.promise
    await toggle()
    await tick()
    assert.deepEqual(reads, [a])
    hold.overview = null
    await toggle()
    await render({ revision: 2, reason: 'manual' })
    await act(async () => { late.resolve() })
    await tick()
    assert.deepEqual(reads, [a, null])
    assert.equal(entry.overview.repositories.get(a).checkouts[0].dirty, 4)
  })
})

test('OverviewPane freezes attention order and section membership while hovered during background loading', async () => {
  await withHarness({ width: 900 }, async harness => {
    const { OverviewPane } = await loadClientModule('src/react/overview/OverviewPane.tsx', harness)
    const { NO_LIST_FILTERS, repositoryView } = await loadClientModule('src/react/overview/model.ts', harness)

    const repoA = makeRepo('alpha')
    const repoB = makeRepo('beta')
    const rawA1 = makeOverviewRepo(repoA.path, 'alpha', { ahead: 3 })
    const rawB1 = makeOverviewRepo(repoB.path, 'beta', { ahead: 1 })
    const rawA2 = makeOverviewRepo(repoA.path, 'alpha', { ahead: 0 }) // would become quiet
    const rawB2 = makeOverviewRepo(repoB.path, 'beta', { ahead: 5 })

    const renderPane = (status: 'ready' | 'loading', rawA: ReturnType<typeof makeOverviewRepo>, rawB: ReturnType<typeof makeOverviewRepo>) => {
      const views = [repositoryView(rawA, '/ws'), repositoryView(rawB, '/ws')]
      const data = {
        status,
        cwd: '/ws',
        repositories: new Map([[repoA.path, rawA], [repoB.path, rawB]]),
        failures: new Map(),
        error: null,
      }
      harness.mount(harness.react.createElement(OverviewPane, {
        data,
        order: 'attention',
        repositories: [repoA, repoB],
        unlisted: null,
        views,
        cwd: '/ws',
        currentRepo: repoA.path,
        allRepositories: null,
        onSelectAll() {},
        filters: NO_LIST_FILTERS,
        onFilters() {},
        selected: null,
        onSelectRepository() {},
        onSelectPointer() {},
        onPointerActions() {},
        onManageRepositories() {},
        onFocusManage() {},
        writes: new Map(),
        notices: new Map(),
        fetchUpdates: new Map(),
        onSync() {},
        onSyncMenu() {},
        control: { current: null },
        t,
        locale: 'en-US',
      }))
    }
    const repoOrder = () => harness.document.body.querySelectorAll('[data-repository]').map(el => el.attributes.get('data-repository'))
    const quietHeading = () => harness.document.body.querySelector('.vcs-overview-quiet, .vcs-overview-quiet-heading')

    renderPane('ready', rawA1, rawB1)
    assert.deepEqual(repoOrder(), [repoA.path, repoB.path])
    assert.ok(quietHeading() == null, 'both repos start in attention section')

    // Hover the list, then start background loading with flipped metrics.
    const list = harness.document.body.querySelector('.vcs-overview-list')!
    list.props.onPointerEnter()
    await harness.settle()
    renderPane('loading', rawA2, rawB2)
    assert.deepEqual(repoOrder(), [repoA.path, repoB.path], 'row order stays frozen while pointer hovers during loading')
    assert.ok(quietHeading() == null, 'section membership stays frozen while pointer hovers during loading')

    // Leaving loading settles immediately to the new attention order and quiet group.
    renderPane('ready', rawA2, rawB2)
    assert.deepEqual(repoOrder(), [repoB.path, repoA.path], 'order settles once loading finishes')
    assert.ok(quietHeading() != null, 'clean repo moves to quiet section once settled')

    // Verify pointer leave during loading also unfreezes.
    const list2 = harness.document.body.querySelector('.vcs-overview-list')!
    list2.props.onPointerEnter()
    await harness.settle()
    renderPane('loading', rawA1, rawB1)
    assert.deepEqual(repoOrder(), [repoB.path, repoA.path], 'held while hovered')
    list2.props.onPointerLeave()
    await harness.settle()
    assert.deepEqual(repoOrder(), [repoA.path, repoB.path], 'unfreezes when pointer leaves during loading')
  })
})

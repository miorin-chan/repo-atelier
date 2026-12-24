import test from 'node:test'
import assert from 'node:assert/strict'

import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { loadClientModule, t, withHarness } from './.helpers/keyboard-harness.mts'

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

test('workspace cache enforces capacity LRU bounds, alias resolution, dirty marks, and listener cleanup', async () => {
  await withHarness({ fakeWindow: true }, async harness => {
    const {
      WORKSPACE_ACTIVITY_ENTRIES_MAX,
      WORKSPACE_LOG_COMMITS_MAX,
      boundCachedActivity,
      boundCachedLog,
      createWorkspaceCache,
    } = await loadClientModule('src/react/workspace-cache.ts', harness)

    let clock = 1_000
    const cache = createWorkspaceCache({ maxWorkspaces: 2, maxRepos: 2, now: () => clock })
    const a = cache.bind('s-1', '/alias/a', '/real/a')
    a.sweptAt = clock
    const b = cache.bind('s-2', '/alias/b', '/real/b')
    b.sweptAt = clock

    // Resolving a via its alias promotes it over b before inserting c.
    assert.equal(cache.resolve('brand-new', '/alias/a'), a)
    const c = cache.bind('s-3', '/alias/c', '/real/c')
    c.sweptAt = clock
    assert.equal(cache.resolve('s-2', '/alias/b'), null, 'LRU workspace b was evicted')
    assert.equal(cache.resolve('s-1', '/alias/a'), a)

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

    // Frozen clock still advances dirtyAt monotonically on blur and hidden visibility, not visible.
    harness.document.visibilityState = 'visible'
    harness.dispatchDocument('visibilitychange')
    assert.equal(a.dirtyAt, 0, 'visible visibilitychange does not mark dirty')
    harness.fakeWindow.dispatch('blur')
    assert.ok(a.dirtyAt > a.sweptAt, 'window blur marks cached workspace dirty even with frozen clock')
    const afterBlur = a.dirtyAt
    harness.document.visibilityState = 'hidden'
    harness.dispatchDocument('visibilitychange')
    assert.ok(a.dirtyAt > afterBlur, 'hidden visibilitychange advances dirtyAt monotonically')

    // drop() clears entry and aliases; dispose() removes listeners and clears everything.
    cache.drop('/alias/c')
    assert.equal(cache.resolve('s-3', '/alias/c'), null)
    cache.dispose()
    assert.equal(cache.resolve('s-1', '/alias/a'), null)
    const disposedBefore = a.dirtyAt
    harness.fakeWindow.dispatch('blur')
    assert.equal(a.dirtyAt, disposedBefore, 'disposed cache stops listening to blur events')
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
      sendPanelCommand,
    } = await loadClientModule('src/react/index.ts', harness)
    const {
      SINGLE_REPO_FRESH_MS,
      WORKSPACE_SWEEP_FRESH_MS,
    } = await loadClientModule('src/react/workspace-cache.ts', harness)

    let clock = 10_000
    const cache = createWorkspaceCache({ now: () => clock })
    const repoA = makeRepo('repo-a')
    const repoB = makeRepo('repo-b')
    const reads: string[] = []
    let failNoCwd = false
    let holdRepos: { resolve: () => void } | null = null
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
    const mount = (scopeId: string, activityAt: number | null = null) => harness.mount(
      harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', cache, workspaceKey: '/ws', activityAt }),
    )

    try {
      // 1. Cold mount populates shared workspace cache.
      mount('session-1')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.ok(reads.length > 0, 'cold mount fetches data')
      assert.equal(harness.document.body.querySelector('.vcs-skeleton-timeline'), null)
      const entry = cache.resolve('session-1', '/ws')
      assert.notEqual(entry, null)
      // Pre-populate a diff entry tied to repoA's current revision to verify monotonic revision preservation.
      entry.diffCache.set('sentinel', { status: 'ready', diff: { kind: 'text', path: 'a.js', before: true, after: true, hunks: [] }, error: null })
      takeReads()

      // 2. Full unmount + brand-new scope within 1.5s renders frame-0 with 0 skeletons and 0 requests.
      clock += 500
      harness.unmount()
      mount('ws:default')
      assert.equal(harness.document.body.querySelector('.vcs-skeleton-timeline'), null, 'frame 0 skips timeline skeleton on remount')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      assert.deepEqual(takeReads(), [], 'fresh cross-scope remount performs zero reads inside 1.5s')

      // 2b. In-place scopeId swap (without unmount) also skips skeleton and performs 0 reads inside 1.5s.
      mount('ws:in-place')
      assert.equal(harness.document.body.querySelector('.vcs-skeleton-timeline'), null, 'frame 0 skips timeline skeleton on in-place swap')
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
      harness.fakeWindow.dispatch('blur')
      mount('session-3')
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      // Unmount immediately before the 160ms debounce elapses.
      harness.unmount()
      assert.ok(entry.dirtyAt > entry.sweptAt, 'dirtyAt remains set when unmounted mid-debounce')
      takeReads()

      // 5. Next mount past dirty state runs full background SWR sweep and shows ProgressLine busy state.
      holdReposGate = new Promise<void>(resolve => { holdRepos = { resolve } })
      mount('session-4', entry.sweptAt + 1)
      await harness.settle()
      es.latest()?.dispatchEvent(new Event('ready'))
      await settleWatch()
      const progress = harness.document.body.querySelector('.vcs-progress')
      assert.equal(progress.attributes.get('data-busy'), 'true', 'background catch-up drives ProgressLine')
      assert.ok(reads.includes('/api/vcs.repositories'))
      holdRepos?.resolve()
      holdReposGate = null
      await harness.settle()
      assert.equal(progress.attributes.get('data-busy'), undefined, 'ProgressLine clears once catch-up settles')

      // 6. Cross-view handoff across repositories keeps shared diffCache intact and hydrates target repo on frame 0.
      const prevScope = 'session-4'
      const nextScope = 'ws:handoff'
      // First switch session-4 to repoB so its status & log are cached, then hand off into a panel seated on repoA.
      const repoBRow = harness.document.body.querySelector(`[data-repository="${repoB.path}"]`)
      assert.notEqual(repoBRow, null)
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
      assert.equal(harness.document.body.querySelector('.vcs-skeleton-timeline'), null, 'handed-off repo hydrates without timeline skeleton')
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
      holdReposGate = new Promise<void>(resolve => { holdRepos = { resolve } })
      sendPanelCommand('session-5', 'refresh')
      await harness.settle()
      assert.ok(entry.dirtyAt > beforeRefreshDirty && entry.dirtyAt > entry.sweptAt,
        'explicit refresh with inactive overview or activity marks entry dirty')
      holdRepos?.resolve()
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
    assert.equal(quietHeading(), null, 'both repos start in attention section')

    // Hover the list, then start background loading with flipped metrics.
    const list = harness.document.body.querySelector('.vcs-overview-list')
    list.props.onPointerEnter()
    await harness.settle()
    renderPane('loading', rawA2, rawB2)
    assert.deepEqual(repoOrder(), [repoA.path, repoB.path], 'row order stays frozen while pointer hovers during loading')
    assert.equal(quietHeading(), null, 'section membership stays frozen while pointer hovers during loading')

    // Leaving loading settles immediately to the new attention order and quiet group.
    renderPane('ready', rawA2, rawB2)
    assert.deepEqual(repoOrder(), [repoB.path, repoA.path], 'order settles once loading finishes')
    assert.notEqual(quietHeading(), null, 'clean repo moves to quiet section once settled')

    // Verify pointer leave during loading also unfreezes.
    const list2 = harness.document.body.querySelector('.vcs-overview-list')
    list2.props.onPointerEnter()
    await harness.settle()
    renderPane('loading', rawA1, rawB1)
    assert.deepEqual(repoOrder(), [repoB.path, repoA.path], 'held while hovered')
    list2.props.onPointerLeave()
    await harness.settle()
    assert.deepEqual(repoOrder(), [repoA.path, repoB.path], 'unfreezes when pointer leaves during loading')
  })
})

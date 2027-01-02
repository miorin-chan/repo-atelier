/**
 * Repository discovery, working-tree status reading, paged history loading,
 * branch-menu loading, batch-scope persistence, workspace cache hydration,
 * and repository-switching lifecycle for one `RepoAtelierSession`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import { BATCH_CONCURRENCY_DEFAULT, parseBatchConcurrency, parseDiscoveryTruncation } from '../core/repository-config-limits.js'
import { CONCURRENCY } from '../core/concurrency.js'
import type { StashEntry } from '../core/stash-types.js'
import { ApiError, failureOf } from './api.js'
import type {
  Api, ApiFailure, BranchesAnswer, CommitNode, LogAnswer, RepositoryCapabilities, RepositoryInfo, WorktreeInfo,
} from './api.js'
import type { DiffFetchResult } from './detail/ChangeTree.jsx'
import type { RevisionState } from './detail/DetailPane.jsx'
import { errorMessage } from './format.js'
import { pickRepository } from './history/timeline-model.js'
import { stashSha } from './stash.js'
import {
  isRecord, loadState, nodePatch, resolveLayoutDefault, resolveTimelineScope, WORKING_COPY, WORKTREE, worktreeNode, worktreePath,
} from './state.js'
import type { PanelState, ReadingAnchor } from './state.js'
import { isBatchScope } from './sync.js'
import type { BatchScope } from './sync.js'
import type { Translate } from './translate.js'
import type { Notice } from './useRepoActions.js'
import type { CatchUpReason, WatchDomain } from './useVcsWatch.js'
import { SINGLE_REPO_FRESH_MS, WORKSPACE_SWEEP_FRESH_MS } from './workspace-cache.js'
import type {
  CachedHistoryLog as HistoryLog,
  CachedRepoEntry,
  CachedRepoSelection as PerRepoSelection,
  CachedRepositoryListing as RepositoryListingState,
  CachedRevisions as Revisions,
  CachedStatusEntry as StatusEntry,
  WorkspaceCache,
  WorkspaceCacheEntry,
} from './workspace-cache.js'
import {
  checkedWorktrees, preferredViewNode, repositoryWorktrees, toggleWorktree,
} from './worktrees.js'
import type { WorktreeChoice } from './worktrees.js'
import type { ColumnId } from './columns.js'

/** Rows per history page. */
export const PAGE_SIZE = 300

/** The status reads of the selected checkouts, by on-demand node path. */
export type StatusMap = Record<string, StatusEntry>

/** One local branch as the header menu lists it. */
export type BranchRow = BranchesAnswer['branches'][number]

/** One checkout's head as a history page reported it. */
type WorktreeHeadRow = NonNullable<LogAnswer['worktreeHeads']>[number]

/** The local-branch menu's listing state. */
export interface BranchListingState {
  status: string
  list: BranchRow[]
  truncated: boolean
  error: ApiFailure | null
}

/** Parsed representation of `PanelState.node`. */
export type SelectedNode =
  | { kind: 'none' }
  | { kind: 'legacy-worktree' }
  | { kind: 'working-copy' }
  | { kind: 'worktree'; path: string }
  | { kind: 'stash'; sha: string }
  | { kind: 'commit'; sha: string }

export function parseSelectedNode(node: string | null): SelectedNode {
  if (node === null) return { kind: 'none' }
  if (node === WORKTREE) return { kind: 'legacy-worktree' }
  if (node === WORKING_COPY) return { kind: 'working-copy' }
  const wt = worktreePath(node)
  if (wt !== null) return { kind: 'worktree', path: wt }
  const stash = stashSha(node)
  if (stash !== null) return { kind: 'stash', sha: stash }
  return { kind: 'commit', sha: node }
}

/** Empty status answer. */
export const IDLE_STATUS: StatusEntry = Object.freeze({ status: 'idle', data: null, error: null })
export const INITIAL_REVISIONS: Revisions = Object.freeze({ working: 0, history: 0, repositories: 0, activity: 0 })
const ALL_WATCH_DOMAINS: readonly WatchDomain[] = ['working', 'history', 'repositories', 'activity']
const EMPTY_REPOSITORIES: RepositoryListingState = Object.freeze({
  status: 'loading', list: [], truncation: null, worktreesTruncated: false, error: null,
  batchScope: 'all', batchConcurrency: BATCH_CONCURRENCY_DEFAULT, configRevision: null,
})

function maxRevisions(a: Revisions, b: Revisions): Revisions {
  return {
    working: Math.max(a.working, b.working),
    history: Math.max(a.history, b.history),
    repositories: Math.max(a.repositories, b.repositories),
    activity: Math.max(a.activity, b.activity),
  }
}

function sameRevisions(a: Revisions, b: Revisions): boolean {
  return a.working === b.working && a.history === b.history
    && a.repositories === b.repositories && a.activity === b.activity
}

function advanceRevisions(previous: Revisions, domains: readonly string[]): Revisions {
  const next: Revisions = { ...previous }
  for (const domain of domains) {
    if (domain === 'working' || domain === 'history' || domain === 'repositories' || domain === 'activity') next[domain] += 1
  }
  return next
}

export function idleLog(): HistoryLog {
  return {
    status: 'idle', commits: [], stashes: [], stashesTruncated: false, worktreeHeads: null, error: null,
    truncated: false, hasMore: false, loadingMore: false,
  }
}

export function historyOnlyRefresh(requester: string | null): boolean {
  return requester === 'tag' || requester === 'stash-drop'
}

export function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path, index) => path === b[index])
}

export function statusReadKey(scope: string, working: number, fetch: number) {
  return JSON.stringify([scope, working, fetch])
}

export function computeReadKeys(
  scopeId: string,
  state: PanelState,
  repoInfo: RepositoryInfo | null,
  manual: Revisions,
  background: Revisions,
  graphRevision: number,
  fetchRevision = 0,
  preCheckedTrees?: readonly WorktreeInfo[],
  fallbackCapabilities?: RepositoryCapabilities | null,
) {
  const checkedTrees = preCheckedTrees ?? checkedWorktrees(repositoryWorktrees(repoInfo), state.worktrees)
  const checkedPaths = checkedTrees.map(tree => tree.path)
  const statusPaths = checkedPaths.length > 0 ? checkedPaths : state.repo === null ? [] : [state.repo]
  const statusPathsKey = JSON.stringify(statusPaths)
  const capabilities = repoInfo?.capabilities ?? fallbackCapabilities ?? null
  const tileAnchorActions = state.layout === 'tiles' && capabilities?.workingCopy === 'row'
  const statusReadPaths = tileAnchorActions && state.repo !== null && !statusPaths.includes(state.repo)
    ? [state.repo, ...statusPaths]
    : statusPaths
  const statusReadPathsKey = statusReadPaths === statusPaths ? statusPathsKey : JSON.stringify(statusReadPaths)
  const showCurrentHead = checkedPaths.length === 0 || (checkedPaths.length === 1 && checkedPaths[0] === state.repo)
  const snapshots = capabilities?.snapshots === true
  const historyPaths = !showCurrentHead && (state.ref !== 'all' || snapshots) ? statusPaths : []
  const historyPathsKey = historyPaths.length === 0 ? '[]' : statusPathsKey
  const historyWorktrees = historyPaths
  const historyScope = JSON.stringify([state.repo, state.ref, state.ref === 'all' ? [] : historyPaths])
  const statusScope = JSON.stringify([scopeId, state.repo, manual.working, statusReadPathsKey])
  const statusKey = statusReadKey(statusScope, background.working, fetchRevision)
  const repositoriesScope = JSON.stringify([scopeId, manual.repositories, graphRevision])
  const repositoriesKey = JSON.stringify([repositoriesScope, background.repositories])
  const historyReadScope = JSON.stringify([scopeId, historyScope, manual.history, snapshots ? statusPathsKey : null])
  const historyKey = JSON.stringify([historyReadScope, background.history, fetchRevision])
  return {
    checkedTrees, checkedPaths, tileAnchorActions, statusPaths, statusReadPaths, statusReadPathsKey,
    showCurrentHead, historyPaths, historyPathsKey, historyWorktrees, historyScope, historyReadScope, historyKey,
    statusScope, statusKey, repositoriesScope, repositoriesKey,
  }
}

export interface HydratedPanel {
  entry: WorkspaceCacheEntry | null
  state: PanelState
  repositories: RepositoryListingState
  statuses: StatusMap
  log: HistoryLog
  manual: Revisions
  background: Revisions
  historyScope: string
  discoveryScope: string | null
  settledRepositoriesKey: string | null
  statusScope: string | null
  settledStatusKey: string | null
  historyReadScope: string | null
  settledHistoryKey: string | null
}

/** Build the frame-0 state from `sessionStorage` plus any warm workspace snapshot. */
export function hydrateFromWorkspace(
  scopeId: string,
  cache: WorkspaceCache | undefined,
  workspaceKey: string | null | undefined,
  graphRevision: number,
): HydratedPanel {
  let state = loadState(scopeId)
  const entry = cache?.resolve(scopeId, workspaceKey) ?? null
  const manual: Revisions = entry === null ? INITIAL_REVISIONS : { ...entry.manual }
  const background: Revisions = entry === null ? INITIAL_REVISIONS : { ...entry.background }
  const repositories = entry?.repositories?.status === 'ready' ? entry.repositories : EMPTY_REPOSITORIES
  const hasRepoCache = repositories.status === 'ready' && graphRevision === 0
  let repoInfo: RepositoryInfo | null = null
  let statuses: StatusMap = {}
  let log: HistoryLog = idleLog()
  let cachedRepo: CachedRepoEntry | undefined
  if (repositories.status === 'ready') {
    const nextEntry = pickRepository(repositories.list, state.repo)
    repoInfo = nextEntry
    state = resolveLayoutDefault({
      ...state,
      timelineScope: resolveTimelineScope(state.timelineScope, repositories.list.length),
      repo: nextEntry?.path ?? null,
    }, repositories.list.length)
    if (nextEntry !== null) {
      const catalog = repositoryWorktrees(nextEntry)
      const savedSel = entry?.readings.get(scopeId)?.get(nextEntry.path)
      const worktreeSelection = state.repo === nextEntry.path && state.worktrees.length > 0
        ? state.worktrees : savedSel?.worktrees ?? state.worktrees
      state = { ...state, worktrees: checkedWorktrees(catalog, worktreeSelection).map(tree => tree.path) }
      cachedRepo = entry?.repos.get(nextEntry.path)
      const ranges = Array.isArray(nextEntry.capabilities.ranges) ? nextEntry.capabilities.ranges : null
      if (ranges !== null && ranges.length > 0 && !ranges.some(range => range.value === state.ref)) {
        state = { ...state, ref: nextEntry.capabilities.defaultRange ?? ranges[0].value }
      }
    }
  }
  const keys = computeReadKeys(scopeId, state, repoInfo, manual, background, graphRevision)
  let hasStatusCache = false
  let hasHistoryCache = false
  if (cachedRepo !== undefined && repoInfo !== null) {
    if (cachedRepo.statusPathsKey === keys.statusReadPathsKey && Object.keys(cachedRepo.statuses).length > 0) {
      statuses = cachedRepo.statuses
      hasStatusCache = true
      if (state.node === null) {
        const statusPath = keys.checkedTrees[0]?.path ?? state.repo
        const primaryStatus = statusPath === null ? null : statuses[statusPath]?.data ?? null
        const commitBased = repoInfo.capabilities.workingCopy === 'commit'
        const choices: WorktreeChoice[] = keys.checkedTrees.map(tree => ({
          ...tree,
          id: worktreeNode(tree.path),
          status: statuses[tree.path]?.data ?? undefined,
        }))
        const preferred = preferredViewNode(state, choices, primaryStatus, commitBased)
        if (preferred !== null) state = { ...state, node: preferred }
      }
    }
    if (cachedRepo.log?.status === 'ready' && cachedRepo.historyScope === keys.historyScope) {
      log = cachedRepo.log
      hasHistoryCache = true
    }
  }
  return {
    entry, state, repositories, statuses, log, manual, background,
    historyScope: keys.historyScope,
    discoveryScope: hasRepoCache ? keys.repositoriesScope : null,
    settledRepositoriesKey: hasRepoCache ? keys.repositoriesKey : null,
    statusScope: hasStatusCache ? keys.statusScope : null,
    settledStatusKey: hasStatusCache ? keys.statusKey : null,
    historyReadScope: hasHistoryCache ? keys.historyReadScope : null,
    settledHistoryKey: hasHistoryCache ? keys.historyKey : null,
  }
}

export interface RepositoryDataCallbacks {
  resetDirectories: () => void
  abortDirectoryRequests: () => void
  resetActionsUi: () => void
  clearOpened: () => void
  setNotice: (notice: Notice | null, repo?: string | null) => void
  setReading: (column: ColumnId) => void
  clearDetailFocusIntent: () => void
  navZoneRef: MutableRefObject<'timeline' | 'tree'>
}

export interface UseRepositoryDataParams {
  initial: HydratedPanel
  scopeId: string
  sessionRef: MutableRefObject<string>
  api: Api
  siblingApi: Api
  cache: WorkspaceCache | undefined
  workspaceKey: string | null | undefined
  activityAt: number | null | undefined
  graphRevision: number
  state: PanelState
  setState: Dispatch<SetStateAction<PanelState>>
  stateRef: MutableRefObject<PanelState>
  update: (patch: Partial<PanelState>) => void
  persisted: () => PanelState
  anchorRef: MutableRefObject<ReadingAnchor | null>
  timelineScrollRef: MutableRefObject<number>
  callbacksRef: MutableRefObject<RepositoryDataCallbacks>
  t: Translate
}

export function useRepositoryData({
  initial, scopeId, sessionRef, api, siblingApi, cache, workspaceKey, activityAt, graphRevision,
  state, setState, stateRef, update, persisted, anchorRef, timelineScrollRef, callbacksRef, t,
}: UseRepositoryDataParams) {
  const cacheRef = useRef(cache)
  cacheRef.current = cache
  const workspaceEntryRef = useRef<WorkspaceCacheEntry | null>(initial.entry)
  const workspaceKeyRef = useRef(workspaceKey)
  workspaceKeyRef.current = workspaceKey
  const activityAtRef = useRef(activityAt)
  activityAtRef.current = activityAt

  const sharedRead = useCallback(<R,>(resource: string, signal: AbortSignal, read: (signal: AbortSignal) => Promise<R>) => {
    const key = workspaceEntryRef.current?.cwd ?? workspaceKeyRef.current
    return cacheRef.current?.request(scopeId, key, resource, read, signal) ?? read(signal)
  }, [scopeId])

  const [repositories, setRepositories] = useState<RepositoryListingState>(initial.repositories)
  const repositoriesRef = useRef(repositories)
  repositoriesRef.current = repositories
  const [pendingBatchScope, setPendingBatchScope] = useState<BatchScope | null>(null)
  const pendingBatchScopeRef = useRef<BatchScope | null>(null)
  const savingBatchScopeRef = useRef(false)
  const [statuses, setStatuses] = useState<StatusMap>(initial.statuses)
  const statusesRef = useRef(statuses)
  statusesRef.current = statuses
  const [settledStatusKey, setSettledStatusKey] = useState<string | null>(initial.settledStatusKey)
  const [log, setLog] = useState<HistoryLog>(initial.log)
  const [manual, setManual] = useState<Revisions>(initial.manual)
  const [background, setBackground] = useState<Revisions>(initial.background)
  const manualRef = useRef<Revisions>(manual)
  manualRef.current = manual
  const backgroundRef = useRef<Revisions>(background)
  backgroundRef.current = background

  const advanceManual = useCallback((domains: readonly string[]) => {
    setManual(previous => {
      const next = advanceRevisions(previous, domains)
      if (workspaceEntryRef.current !== null) workspaceEntryRef.current.manual = { ...next }
      return next
    })
  }, [])

  const advanceBackground = useCallback((domains: readonly string[]) => {
    setBackground(previous => {
      const next = advanceRevisions(previous, domains)
      if (workspaceEntryRef.current !== null) workspaceEntryRef.current.background = { ...next }
      return next
    })
  }, [])

  const [overviewWriteRevision, setOverviewWriteRevision] = useState(0)
  const [editRevision, setEditRevision] = useState(0)
  const [overviewUpdates, setOverviewUpdates] = useState<ReadonlyMap<string, symbol>>(() => new Map(initial.entry?.pendingOverview))
  const invalidateRepo = useCallback((repo: string) => {
    const entry = workspaceEntryRef.current
    const cached = entry?.repos.get(repo)
    if (cached) cached.statusSettledAt = Number.NEGATIVE_INFINITY
    const revision = Symbol()
    entry?.pendingOverview.set(repo, revision)
    setOverviewUpdates(previous => new Map(previous).set(repo, revision))
  }, [])

  const [fetchUpdates, setFetchUpdates] = useState<ReadonlyMap<string, number>>(() => new Map())
  const fetchUpdatesRef = useRef(fetchUpdates)
  fetchUpdatesRef.current = fetchUpdates
  const onFetched = useCallback((repo: string) => {
    invalidateRepo(repo)
    const cached = workspaceEntryRef.current?.repos.get(repo)
    if (cached) cached.historySettledAt = Number.NEGATIVE_INFINITY
    setFetchUpdates(previous => new Map(previous).set(repo, (previous.get(repo) ?? 0) + 1))
  }, [invalidateRepo])

  const [settledRepositoriesKey, setSettledRepositoriesKey] = useState<string | null>(initial.settledRepositoriesKey)
  const [settledHistoryKey, setSettledHistoryKey] = useState<string | null>(initial.settledHistoryKey)
  const [refreshing, setRefreshing] = useState<string | null>(null)
  const refreshingRef = useRef(refreshing)
  refreshingRef.current = refreshing
  const [branches, setBranches] = useState<BranchListingState>({ status: 'idle', list: [], truncated: false, error: null })
  const [targeted, setTargeted] = useState<{ key: string; paths: readonly string[] } | null>(null)

  const logKeyRef = useRef(initial.settledHistoryKey ?? '')
  const perRepoRef = useRef(new Map<string, PerRepoSelection>())
  const createdWorktreesRef = useRef(new Map<string, Set<string>>())
  const repositoryScrollRef = useRef(new Map<string, number>())
  const historyResumeRef = useRef<{ repo: string; ref: string; length: number } | null>(null)
  const repositoryVcsRef = useRef(new Map(initial.repositories.list.map((entry): [string, string] => [entry.path, entry.vcs])))
  const pageControllerRef = useRef<AbortController | null>(null)
  const branchesControllerRef = useRef<AbortController | null>(null)
  const loadingBranchesRef = useRef(false)
  const diffCacheRef = useRef(initial.entry?.diffCache ?? new Map<string, DiffFetchResult>())
  const detailCacheRef = useRef(initial.entry?.detailCache ?? new Map<string, RevisionState>())
  const lastDiscoveryScope = useRef<string | null>(initial.discoveryScope)
  const lastStatusScope = useRef<string | null>(initial.statusScope)
  const lastHistoryScope = useRef<string | null>(initial.historyReadScope)
  const mountedHistoryScopeRef = useRef(initial.historyScope)
  const loadedHistoryLength = useRef(initial.log.commits.length)
  loadedHistoryLength.current = log.commits.length

  const repoInfo = repositories.list.find(entry => entry.path === state.repo) ?? null
  const repositoryReady = repositories.status === 'ready' && repoInfo !== null && sessionRef.current === scopeId
  const worktrees = useMemo(() => repositoryWorktrees(repoInfo), [repoInfo])
  const checkedTrees = useMemo(() => checkedWorktrees(worktrees, state.worktrees), [worktrees, state.worktrees])
  const checkedPaths = useMemo(() => checkedTrees.map(tree => tree.path), [checkedTrees])
  const statusPath = checkedPaths[0] ?? state.repo
  const status = statuses[statusPath] ?? IDLE_STATUS
  const baseCapabilities = repoInfo?.capabilities ?? status.data?.capabilities ?? null
  const snapshots = baseCapabilities?.snapshots === true
  const fetchRevision = state.repo === null ? 0 : fetchUpdates.get(state.repo) ?? 0

  const readKeys = computeReadKeys(scopeId, state, repoInfo, manual, background, graphRevision, fetchRevision, checkedTrees, baseCapabilities)
  const {
    statusReadPathsKey,
    historyScope, historyReadScope, historyKey, historyPathsKey,
    statusScope, statusKey, repositoriesScope, repositoriesKey,
  } = readKeys
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const statusReadPaths = useMemo(() => readKeys.statusReadPaths, [statusReadPathsKey])
  const targetedKey = targeted?.key === statusKey ? JSON.stringify(targeted.paths) : statusReadPathsKey
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const changedPaths = useMemo(() => (targeted?.key === statusKey ? targeted.paths : statusReadPaths), [targetedKey, statusReadPaths])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const historyWorktrees = useMemo(() => readKeys.historyWorktrees, [historyPathsKey, state.ref])
  const historyKeyRef = useRef(historyKey)
  historyKeyRef.current = historyKey
  const currentHistory = logKeyRef.current === historyKey
  const waitingForRepositories = (refreshing === 'refresh' || refreshing === 'worktree' || refreshing === 'change')
    && settledRepositoriesKey !== repositoriesKey
  const waitingForSnapshots = snapshots && refreshing === 'refresh' && settledStatusKey !== statusKey
  const validHistoryRange = baseCapabilities === null || !Array.isArray(baseCapabilities.ranges)
    || baseCapabilities.ranges.some(range => range.value === state.ref)

  const clearBranches = useCallback(() => {
    setBranches({ status: 'idle', list: [], truncated: false, error: null })
  }, [])

  const abortBranches = useCallback(() => {
    branchesControllerRef.current?.abort()
    branchesControllerRef.current = null
    loadingBranchesRef.current = false
  }, [])

  const applyBatchScope = useCallback((batchScope: BatchScope, configRevision: string) => {
    const next = { ...repositoriesRef.current, batchScope, configRevision }
    repositoriesRef.current = next
    setRepositories(previous => ({ ...previous, batchScope, configRevision }))
    const entry = workspaceEntryRef.current
    if (entry !== null && entry.repositories !== null) {
      entry.repositories = { ...entry.repositories, batchScope, configRevision }
    }
  }, [])

  const changeBatchScope = useCallback((next: BatchScope) => {
    pendingBatchScopeRef.current = next
    setPendingBatchScope(next)
    if (savingBatchScopeRef.current) return
    savingBatchScopeRef.current = true
    void (async () => {
      try {
        let retried = false
        for (;;) {
          const desired = pendingBatchScopeRef.current
          if (desired === null) break
          const listing = repositoriesRef.current
          if (listing.configRevision === null) {
            const fresh = await api.repositoryConfig()
            applyBatchScope(isBatchScope(fresh.batchScope) ? fresh.batchScope : 'all', fresh.revision)
            continue
          }
          if (listing.batchScope === desired) {
            if (pendingBatchScopeRef.current === desired) {
              pendingBatchScopeRef.current = null
              setPendingBatchScope(null)
            }
            continue
          }
          try {
            const answer = await api.saveBatchScope(listing.configRevision, desired)
            applyBatchScope(answer.batchScope, answer.revision)
            retried = false
          } catch (error) {
            const failure = failureOf(error)
            if (failure.code === 'repository-config-conflict' && !retried) {
              retried = true
              const fresh = await api.repositoryConfig()
              applyBatchScope(isBatchScope(fresh.batchScope) ? fresh.batchScope : 'all', fresh.revision)
              continue
            }
            throw error
          }
          if (pendingBatchScopeRef.current === desired) {
            pendingBatchScopeRef.current = null
            setPendingBatchScope(null)
          }
        }
      } catch (error) {
        const failure = failureOf(error)
        pendingBatchScopeRef.current = null
        setPendingBatchScope(null)
        if (failure.name !== 'AbortError') {
          callbacksRef.current.setNotice({ tone: 'error', text: errorMessage(t, failure) })
          advanceBackground(['repositories'])
        }
      } finally {
        savingBatchScopeRef.current = false
      }
    })()
  }, [advanceBackground, api, applyBatchScope, callbacksRef, t])

  const refresh = useCallback((requester = 'refresh', targetRepo = stateRef.current.repo, keepNotice = false): void => {
    if (!keepNotice) callbacksRef.current.setNotice(null, targetRepo)
    if (requester !== 'stage' && workspaceEntryRef.current !== null && cacheRef.current !== undefined) {
      cacheRef.current.markDirty(workspaceEntryRef.current.cwd)
    }
    if (targetRepo !== stateRef.current.repo) {
      setOverviewWriteRevision(previous => previous + 1)
      if (requester === 'worktree' || requester === 'change' || requester === 'name' || requester === 'readback') advanceBackground(['repositories'])
      return
    }
    if (requester === 'name' || requester === 'readback') {
      advanceBackground(['repositories', 'history', 'working'])
      return
    }
    if (requester === 'edit' && baseCapabilities?.workingCopy === 'row') setEditRevision(previous => previous + 1)
    const domains = requester === 'stage' || (requester === 'edit' && baseCapabilities?.workingCopy !== 'commit') ? ['working']
      : historyOnlyRefresh(requester) ? ['history']
        : requester === 'repositories' ? ['repositories']
          : requester === 'refresh' || requester === 'worktree' || requester === 'change'
            ? ['working', 'history', 'repositories'] : ['working', 'history']
    setRefreshing(requester)
    if (domains.includes('working')) {
      callbacksRef.current.resetDirectories()
      diffCacheRef.current.clear()
    }
    if (domains.includes('history')) {
      pageControllerRef.current?.abort()
      pageControllerRef.current = null
      detailCacheRef.current.clear()
    }
    advanceManual(domains)
  }, [advanceBackground, advanceManual, baseCapabilities?.workingCopy, callbacksRef, stateRef])

  const onWorktreeChange = useCallback((repo: string, createdPath?: string) => {
    if (createdPath !== undefined) {
      const pending = createdWorktreesRef.current.get(repo) ?? new Set<string>()
      pending.add(createdPath)
      createdWorktreesRef.current.set(repo, pending)
    }
    refresh('worktree', repo)
  }, [refresh])

  const resetReadingForNewHead = useCallback((node: string | null = null) => {
    anchorRef.current = null
    timelineScrollRef.current = 0
    callbacksRef.current.navZoneRef.current = 'timeline'
    callbacksRef.current.resetDirectories()
    diffCacheRef.current.clear()
    detailCacheRef.current.clear()
    update({
      node, nodeChosen: node !== null, anchor: null, folds: {}, context: {}, collapsed: {}, dirs: {},
      ...(node !== null && worktreePath(node) === null && { ref: 'all' }),
    })
  }, [anchorRef, callbacksRef, timelineScrollRef, update])

  const selectDiscoveredWorktrees = useCallback((entry: RepositoryInfo | null, previous: readonly string[]) => {
    const catalog = repositoryWorktrees(entry)
    const pending = entry === null ? undefined : createdWorktreesRef.current.get(entry.path)
    const selected = [...checkedWorktrees(catalog, previous).map(tree => tree.path), ...(pending ?? [])]
    if (entry !== null && pending !== undefined) {
      for (const tree of catalog) pending.delete(tree.path)
      if (pending.size === 0) createdWorktreesRef.current.delete(entry.path)
    }
    return checkedWorktrees(catalog, selected).map(tree => tree.path)
  }, [])

  const clearRepoReadState = useCallback((keepSharedCaches = false) => {
    setStatuses({})
    setLog(idleLog())
    logKeyRef.current = ''
    pageControllerRef.current?.abort()
    pageControllerRef.current = null
    callbacksRef.current.resetDirectories()
    if (!keepSharedCaches) {
      diffCacheRef.current.clear()
      detailCacheRef.current.clear()
    }
    abortBranches()
    clearBranches()
    callbacksRef.current.resetActionsUi()
  }, [abortBranches, callbacksRef, clearBranches])

  const cacheStatuses = useCallback((repo: string, pathsKey: string, map: StatusMap) => {
    if (workspaceEntryRef.current === null || cacheRef.current === undefined) return
    cacheRef.current.saveRepo(workspaceEntryRef.current, repo, {
      statuses: map,
      statusPathsKey: pathsKey,
      statusSettledAt: cacheRef.current.now(),
    })
  }, [])

  const rememberRepository = useCallback((current: PanelState) => {
    if (current.repo === null) return
    const resume = historyResumeRef.current
    const selection: PerRepoSelection = {
      node: current.node,
      nodeChosen: current.nodeChosen,
      worktrees: current.worktrees,
      dirs: current.dirs,
      collapsed: current.collapsed,
      ref: current.ref,
      anchor: current.anchor,
      folds: current.folds,
      context: current.context,
      treeDirs: current.treeDirs,
      historyLength: resume?.repo === current.repo && resume.ref === current.ref ? resume.length : loadedHistoryLength.current,
    }
    repositoryScrollRef.current.set(current.repo, current.timelineScroll)
    perRepoRef.current.set(current.repo, selection)
    if (workspaceEntryRef.current !== null && cacheRef.current !== undefined) {
      cacheRef.current.saveReading(workspaceEntryRef.current, sessionRef.current, current.repo, selection, current.timelineScroll)
    }
  }, [sessionRef])

  const hydrateRepoReadState = useCallback((nextState: PanelState, entry: RepositoryInfo | null) => {
    const cacheEntry = workspaceEntryRef.current
    const repoPath = entry?.path ?? null
    const savedRepo = repoPath === null ? undefined : cacheEntry?.repos.get(repoPath)
    if (cacheEntry === null || savedRepo === undefined || entry === null || repoPath === null) return
    const repoFetchRevision = fetchUpdatesRef.current.get(repoPath) ?? 0
    const keys = computeReadKeys(scopeId, nextState, entry, manualRef.current, backgroundRef.current, 0, repoFetchRevision)
    const now = cacheRef.current?.now() ?? 0
    const staleDomains: WatchDomain[] = []
    if (savedRepo.statusPathsKey === keys.statusReadPathsKey && Object.keys(savedRepo.statuses).length > 0) {
      setStatuses(savedRepo.statuses)
      lastStatusScope.current = keys.statusScope
      setSettledStatusKey(keys.statusKey)
      if (now - savedRepo.statusSettledAt >= SINGLE_REPO_FRESH_MS) staleDomains.push('working')
    }
    if (savedRepo.log?.status === 'ready' && savedRepo.historyScope === keys.historyScope) {
      setLog(savedRepo.log)
      mountedHistoryScopeRef.current = keys.historyScope
      lastHistoryScope.current = keys.historyReadScope
      logKeyRef.current = keys.historyKey
      setSettledHistoryKey(keys.historyKey)
      if (now - savedRepo.historySettledAt >= SINGLE_REPO_FRESH_MS) staleDomains.push('history')
    }
    if (staleDomains.length > 0) advanceBackground(staleDomains)
  }, [advanceBackground, scopeId])

  const switchRepo = useCallback((entry: RepositoryInfo | null, node?: string) => {
    const nextRepo = entry?.path ?? null
    const nextCapabilities = entry?.capabilities
    callbacksRef.current.clearDetailFocusIntent()
    callbacksRef.current.navZoneRef.current = 'timeline'
    const current = stateRef.current
    if (current.repo !== nextRepo) rememberRepository(persisted())
    const cacheEntry = workspaceEntryRef.current
    const savedRepo = nextRepo === null ? undefined : cacheEntry?.readings.get(sessionRef.current)?.get(nextRepo)
    const saved = nextRepo === null ? undefined : perRepoRef.current.get(nextRepo) ?? savedRepo
    const reading = node === undefined || node === saved?.node ? saved : undefined
    const ranges = Array.isArray(nextCapabilities?.ranges) ? nextCapabilities.ranges : null
    const ref = saved !== undefined && ranges?.some(range => range.value === saved.ref)
      ? saved.ref
      : (nextCapabilities?.defaultRange ?? 'all')
    historyResumeRef.current = node === undefined && nextRepo !== null && saved !== undefined && saved.ref === ref
      ? { repo: nextRepo, ref, length: saved.historyLength }
      : null
    clearRepoReadState(cacheEntry !== null)
    if (current.layout !== 'tiles') callbacksRef.current.setNotice(null, nextRepo)
    anchorRef.current = reading?.anchor ?? null
    callbacksRef.current.clearOpened()
    timelineScrollRef.current = node === undefined && nextRepo !== null
      ? repositoryScrollRef.current.get(nextRepo) ?? savedRepo?.timelineScroll ?? 0 : 0
    const nextWorktrees = selectDiscoveredWorktrees(entry, saved?.worktrees ?? [])
    const patch: Partial<PanelState> = {
      repo: nextRepo,
      worktrees: nextWorktrees,
      node: node ?? saved?.node ?? null,
      nodeChosen: node !== undefined || (saved?.nodeChosen ?? false),
      dirs: reading?.dirs ?? {},
      collapsed: reading?.collapsed ?? {},
      folds: reading?.folds ?? {},
      context: reading?.context ?? {},
      anchor: anchorRef.current,
      treeDirs: saved?.treeDirs ?? [],
      ref,
    }
    hydrateRepoReadState({ ...current, ...patch }, entry)
    update(patch)
  }, [anchorRef, callbacksRef, clearRepoReadState, hydrateRepoReadState, persisted, rememberRepository, selectDiscoveredWorktrees, sessionRef, stateRef, timelineScrollRef, update])

  const toggleCheckedWorktree = useCallback((path: string) => {
    const current = stateRef.current
    const next = toggleWorktree(worktrees, current.worktrees, path)
    if (samePaths(next, checkedPaths)) return
    abortBranches()
    clearBranches()
    callbacksRef.current.resetActionsUi()
    callbacksRef.current.setNotice(null)
    if (current.ref !== 'all' && worktreePath(current.node) === null
      && current.node !== null && current.node !== WORKTREE && current.node !== WORKING_COPY) {
      const patch = nodePatch(current, worktreeNode(next[0]), false)
      if ('anchor' in patch) anchorRef.current = null
      if ('dirs' in patch) callbacksRef.current.resetDirectories()
      update({ ...patch, worktrees: next })
      return
    }
    update({ worktrees: next })
  }, [abortBranches, anchorRef, callbacksRef, checkedPaths, clearBranches, stateRef, update, worktrees])

  // Rediscover repositories independently of working-tree and history reads.
  useEffect(() => {
    if (sessionRef.current !== scopeId) return undefined
    if (lastDiscoveryScope.current === repositoriesScope && settledRepositoriesKey === repositoriesKey) return undefined
    const controller = new AbortController()
    const foreground = lastDiscoveryScope.current !== repositoriesScope
    const observedDirtyAt = workspaceEntryRef.current?.dirtyAt ?? 0
    let settledReposScope = repositoriesScope
    let settledReposKey = repositoriesKey
    if (foreground) setRepositories(previous => ({ ...previous, status: previous.list.length === 0 ? 'loading' : 'ready', error: null }))
    sharedRead('repositories', controller.signal, signal => api.repositories(signal)).then(answer => {
      if (controller.signal.aborted) return
      if (!isRecord(answer) || !Array.isArray(answer.repositories)
        || !answer.repositories.every(entry => isRecord(entry)
          && typeof entry.path === 'string' && entry.path !== ''
          && typeof entry.vcs === 'string' && entry.vcs !== '')) {
        throw new ApiError('internal', 'The repository list could not be read.', 500)
      }
      const list: RepositoryInfo[] = answer.repositories
      if (stateRef.current.layout === null && list.length >= 2) callbacksRef.current.setReading('repos')
      setState(previous => resolveLayoutDefault({
        ...previous, timelineScope: resolveTimelineScope(previous.timelineScope, list.length),
      }, list.length))
      const nextListing: RepositoryListingState = {
        status: 'ready', list, truncation: parseDiscoveryTruncation(answer?.truncation),
        unlistedHint: Array.isArray(answer?.unlistedHint) ? answer.unlistedHint.filter((d): d is string => typeof d === 'string' && d !== '') : [],
        worktreesTruncated: answer?.worktreesTruncated === true,
        avatars: answer?.avatars === true,
        error: null, cwd: typeof answer?.cwd === 'string' ? answer.cwd : null,
        configError: typeof answer?.configError === 'string' ? answer.configError : null,
        batchScope: isBatchScope(answer?.batchScope) ? answer.batchScope : 'all',
        batchConcurrency: parseBatchConcurrency(answer?.batchConcurrency) ?? BATCH_CONCURRENCY_DEFAULT,
        configRevision: typeof answer?.configRevision === 'string' ? answer.configRevision : null,
      }
      repositoriesRef.current = nextListing
      setRepositories(nextListing)
      if (cacheRef.current !== undefined && nextListing.cwd != null && nextListing.cwd !== '') {
        const entry = cacheRef.current.bind(scopeId, workspaceKeyRef.current, nextListing.cwd)
        workspaceEntryRef.current = entry
        const mergedManual = maxRevisions(entry.manual, manualRef.current)
        const mergedBackground = maxRevisions(entry.background, backgroundRef.current)
        entry.manual = mergedManual
        entry.background = mergedBackground
        if (!sameRevisions(mergedManual, manualRef.current)) setManual(mergedManual)
        if (!sameRevisions(mergedBackground, backgroundRef.current)) setBackground(mergedBackground)
        settledReposScope = JSON.stringify([scopeId, mergedManual.repositories, graphRevision])
        settledReposKey = JSON.stringify([settledReposScope, mergedBackground.repositories])
        entry.repositories = nextListing
        entry.sweptAt = cacheRef.current.now()
        if (entry.dirtyAt === observedDirtyAt) entry.dirtyAt = 0
        diffCacheRef.current = entry.diffCache
        detailCacheRef.current = entry.detailCache
      }
      const previousRepo = stateRef.current.repo
      const previousVcs = previousRepo === null ? undefined : repositoryVcsRef.current.get(previousRepo)
      repositoryVcsRef.current = new Map(list.map((entry): [string, string] => [entry.path, entry.vcs]))
      const nextEntry = pickRepository(list, previousRepo)
      const nextRepo = nextEntry?.path ?? null
      if (nextRepo !== previousRepo) switchRepo(nextEntry)
      else if (previousVcs !== undefined && previousVcs !== nextEntry?.vcs) {
        if (nextRepo !== null) {
          perRepoRef.current.delete(nextRepo)
          repositoryScrollRef.current.delete(nextRepo)
          workspaceEntryRef.current?.repos.delete(nextRepo)
          workspaceEntryRef.current?.readings.forEach(readings => readings.delete(nextRepo))
        }
        switchRepo(nextEntry)
      } else {
        const previous = stateRef.current.worktrees
        const checked = selectDiscoveredWorktrees(nextEntry, previous)
        if (!samePaths(checked, previous)) update({ worktrees: checked })
      }
      if (foreground && list.length === 0) setRefreshing(null)
    }).catch(error => {
      const failure = failureOf(error)
      if (failure.name === 'AbortError' || controller.signal.aborted) return
      if (failure.code === 'no-cwd' && cacheRef.current !== undefined) {
        const dropKey = workspaceEntryRef.current?.cwd ?? workspaceKeyRef.current
        if (dropKey != null) cacheRef.current.drop(dropKey)
        workspaceEntryRef.current = null
      }
      if (failure.code !== 'no-cwd' && repositoriesRef.current.status === 'ready') {
        setRepositories(previous => ({ ...previous, error: failure }))
      } else {
        const failed: RepositoryListingState = {
          status: 'error', list: [], truncation: null, worktreesTruncated: false, error: failure,
          batchScope: 'all', batchConcurrency: BATCH_CONCURRENCY_DEFAULT, configRevision: null,
        }
        repositoriesRef.current = failed
        setRepositories(failed)
      }
      if (foreground) setRefreshing(null)
    }).finally(() => {
      if (controller.signal.aborted) return
      lastDiscoveryScope.current = settledReposScope
      setSettledRepositoriesKey(settledReposKey)
      if (foreground) setRefreshing(action => action === 'repositories' ? null : action)
    })
    return () => { controller.abort() }
  }, [api, callbacksRef, graphRevision, repositoriesKey, repositoriesScope, scopeId, selectDiscoveredWorktrees, sessionRef, setState, settledRepositoriesKey, sharedRead, stateRef, switchRepo, update])

  // Read status for the selected checkout paths.
  useEffect(() => {
    if (!repositoryReady || waitingForRepositories) return undefined
    if (lastStatusScope.current === statusScope && settledStatusKey === statusKey) return undefined
    const controller = new AbortController()
    const foreground = lastStatusScope.current !== statusScope
    const paths = foreground ? statusReadPaths : changedPaths
    const known = statusesRef.current
    const fresh = !snapshots && foreground && refreshingRef.current === 'refresh'
    const snapshot = snapshots && foreground && refreshingRef.current === 'refresh'
      && !paths.some(path => known[path]?.error?.code === 'diverged')
    if (foreground) setStatuses(previous => Object.fromEntries(paths.map((path): [string, StatusEntry] => {
      const data = previous[path]?.data ?? null
      return [path, { status: data === null ? 'loading' : 'refreshing', data, error: null, backgroundRevision: previous[path]?.backgroundRevision }]
    })))
    let cursor = 0
    const backgroundResults: StatusMap = {}
    const foregroundResults: StatusMap = {}
    async function readStatus() {
      while (!controller.signal.aborted && cursor < paths.length) {
        const path = paths[cursor++]
        const reader: Api = path === state.repo ? api : siblingApi
        try {
          const data = snapshot || fresh
            ? await reader.status(path, controller.signal, { readOnly: known[path]?.data?.workingCopy?.colocated === true, fresh })
            : await sharedRead(JSON.stringify(['status', state.repo, path, snapshots, manual.working, background.working]), controller.signal,
              signal => reader.status(path, signal, { readOnly: snapshots }))
          if (controller.signal.aborted) return
          const next: StatusEntry = { status: 'ready', data, error: null }
          if (foreground) {
            foregroundResults[path] = next
            setStatuses(previous => ({ ...previous, [path]: { ...next, backgroundRevision: previous[path]?.backgroundRevision } }))
          } else backgroundResults[path] = { ...next, backgroundRevision: background.working }
        } catch (error) {
          if (failureOf(error).name === 'AbortError' || controller.signal.aborted) return
          const next: StatusEntry = { status: 'error', data: null, error: failureOf(error) }
          if (foreground) setStatuses(previous => ({
            ...previous, [path]: { ...previous[path], ...next, data: previous[path]?.data ?? null },
          }))
          else backgroundResults[path] = next
        }
      }
    }
    const concurrency = snapshot ? 1 : CONCURRENCY.worktreeStatus
    Promise.all(Array.from({ length: Math.min(paths.length, concurrency) }, readStatus)).then(() => {
      if (controller.signal.aborted) return
      lastStatusScope.current = statusScope
      setSettledStatusKey(statusKey)
      if (foreground) {
        if (state.repo !== null && Object.keys(foregroundResults).length === paths.length) {
          cacheStatuses(state.repo, statusReadPathsKey, foregroundResults)
        }
        setRefreshing(action => historyOnlyRefresh(action) || action === 'repositories' ? action : null)
      } else {
        setStatuses(previous => {
          const next = { ...previous }
          for (const [path, result] of Object.entries(backgroundResults)) {
            next[path] = result.status === 'ready' ? result : { ...result, data: previous[path]?.data ?? null }
          }
          if (state.repo !== null && Object.keys(backgroundResults).length === paths.length
            && Object.values(backgroundResults).every(result => result.status === 'ready')) {
            cacheStatuses(state.repo, statusReadPathsKey, next)
          }
          return next
        })
      }
    })
    return () => { controller.abort() }
  }, [api, background.working, cacheStatuses, changedPaths, manual.working, repositoryReady, settledStatusKey, sharedRead, siblingApi, snapshots, state.repo, statusKey, statusReadPaths, statusReadPathsKey, statusScope, waitingForRepositories])

  useEffect(() => {
    pageControllerRef.current?.abort()
    pageControllerRef.current = null
  }, [historyKey])

  useEffect(() => {
    if (mountedHistoryScopeRef.current === historyScope) return
    mountedHistoryScopeRef.current = historyScope
    setLog(idleLog())
    logKeyRef.current = ''
  }, [historyScope])

  useEffect(() => () => {
    pageControllerRef.current?.abort()
    branchesControllerRef.current?.abort()
    callbacksRef.current.abortDirectoryRequests()
  }, [callbacksRef])

  // Paged history read, keeping loaded pages across background refreshes.
  useEffect(() => {
    if (!repositoryReady || waitingForRepositories || waitingForSnapshots || !validHistoryRange || logKeyRef.current === historyKey) return undefined
    const repo = state.repo
    if (repo === null) return undefined
    const controller = new AbortController()
    const signal = controller.signal
    const foreground = lastHistoryScope.current !== historyReadScope
    const resume = historyResumeRef.current
    const restoredLength = resume?.repo === repo && resume.ref === state.ref ? resume.length : 0
    const targetLength = Math.max(PAGE_SIZE, restoredLength, foreground ? 0 : loadedHistoryLength.current)
    setLog(previous => ({ ...previous, ...(foreground ? { status: 'loading', error: null } : {}), loadingMore: false }))
    async function readHistory(repoRoot: string) {
      const commits: CommitNode[] = []
      let stashes: StashEntry[] = []
      let stashesTruncated = false
      let worktreeHeads: WorktreeHeadRow[] | null = null
      let truncated = false
      let hasMore = false
      do {
        const boundary = commits.at(-1)
        const remaining = targetLength - commits.length
        const limit = boundary === undefined ? PAGE_SIZE : Math.min(PAGE_SIZE, remaining + 2)
        const query = { ref: state.ref, worktrees: [...historyWorktrees], skip: boundary === undefined ? 0 : commits.length - 1, limit }
        const page = await sharedRead(JSON.stringify(['log', repoRoot, query]), signal, shared => api.log(repoRoot, query, shared))
        if (signal.aborted) return
        const heads: WorktreeHeadRow[] | null = Array.isArray(page?.worktreeHeads) ? page.worktreeHeads : null
        const rows: CommitNode[] = Array.isArray(page?.commits) ? page.commits : []
        if (boundary === undefined) {
          worktreeHeads = heads
          stashes = Array.isArray(page?.stashes) ? page.stashes : []
          stashesTruncated = page?.stashesTruncated === true
        } else if (rows[0]?.sha !== boundary.sha || JSON.stringify(heads) !== JSON.stringify(worktreeHeads)) {
          throw new ApiError('internal', 'The repository changed while reading history.', 409)
        }
        const results = boundary === undefined ? rows : rows.slice(1)
        commits.push(...results.slice(0, remaining))
        truncated = page?.truncated === true && results.length <= remaining
        hasMore = results.length > remaining || (rows.length >= limit && !truncated)
      } while (hasMore && commits.length < targetLength)
      if (historyResumeRef.current === resume) historyResumeRef.current = null
      logKeyRef.current = historyKey
      const nextLog: HistoryLog = { status: 'ready', commits, stashes, stashesTruncated, worktreeHeads, error: null, truncated, hasMore, loadingMore: false }
      setLog(nextLog)
      if (workspaceEntryRef.current !== null && cacheRef.current !== undefined) {
        cacheRef.current.saveRepo(workspaceEntryRef.current, repoRoot, {
          log: nextLog,
          historyScope,
          historySettledAt: cacheRef.current.now(),
        })
      }
    }
    readHistory(repo).catch(error => {
      if (failureOf(error).name === 'AbortError' || signal.aborted) return
      setLog(previous => ({ ...previous, status: 'error', error: failureOf(error) }))
    }).finally(() => {
      if (signal.aborted) return
      lastHistoryScope.current = historyReadScope
      setSettledHistoryKey(historyKey)
      if (foreground) setRefreshing(action => historyOnlyRefresh(action) ? null : action)
    })
    return () => { controller.abort() }
  }, [api, historyKey, historyReadScope, historyScope, historyWorktrees, repositoryReady, sharedRead, state.repo, state.ref, validHistoryRange, waitingForRepositories, waitingForSnapshots])

  const catchUpDomains = useCallback((reason: CatchUpReason): readonly WatchDomain[] => {
    const repo = stateRef.current.repo
    if (cacheRef.current === undefined || reason === 'focus' || reason === 'reconnect') {
      return repo === null ? ['repositories'] : ALL_WATCH_DOMAINS
    }
    const entry = workspaceEntryRef.current
    const now = cacheRef.current.now()
    const latestActivity = activityAtRef.current
    const dirty = entry === null || entry.dirtyAt !== 0
      || (typeof latestActivity === 'number' && latestActivity > entry.sweptAt)
    const domains: WatchDomain[] = []
    if (repo !== null) {
      const cachedRepo = entry?.repos.get(repo)
      const statusStale = dirty || cachedRepo === undefined || (now - cachedRepo.statusSettledAt >= SINGLE_REPO_FRESH_MS)
      const historyStale = dirty || cachedRepo === undefined || (now - cachedRepo.historySettledAt >= SINGLE_REPO_FRESH_MS)
      if (statusStale) domains.push('working')
      if (historyStale) domains.push('history')
    }
    if (dirty || entry === null || (now - entry.sweptAt >= WORKSPACE_SWEEP_FRESH_MS)) {
      domains.push('repositories', 'activity')
    }
    return domains
  }, [stateRef])

  const loadBranches = useCallback(() => {
    const repo = stateRef.current.repo
    if (repo === null || loadingBranchesRef.current) return
    loadingBranchesRef.current = true
    branchesControllerRef.current?.abort()
    const controller = new AbortController()
    branchesControllerRef.current = controller
    setBranches(previous => ({ ...previous, status: 'loading', error: null }))
    api.branches(repo, controller.signal).then(answer => {
      if (controller.signal.aborted) return
      if (stateRef.current.repo !== repo) return
      if (!isRecord(answer) || !Array.isArray(answer.branches)
        || !answer.branches.every(entry => isRecord(entry)
          && typeof entry.name === 'string' && entry.name !== '')) {
        throw new ApiError('internal', 'The branch list could not be read.', 500)
      }
      const list: BranchRow[] = answer.branches
      setBranches({
        status: 'ready',
        list,
        truncated: answer?.truncated === true,
        error: null,
      })
    }).catch(error => {
      if (failureOf(error).name === 'AbortError' || controller.signal.aborted) return
      if (stateRef.current.repo !== repo) return
      setBranches(previous => ({ status: 'error', list: previous.list, truncated: false, error: failureOf(error) }))
    }).finally(() => {
      if (branchesControllerRef.current === controller) {
        branchesControllerRef.current = null
        loadingBranchesRef.current = false
      }
    })
  }, [api, stateRef])

  const loadMore = useCallback(async () => {
    if (state.repo === null || log.loadingMore || !log.hasMore || !currentHistory || waitingForSnapshots) return
    const repo = state.repo
    const ref = state.ref
    pageControllerRef.current?.abort()
    const controller = new AbortController()
    pageControllerRef.current = controller
    setLog(previous => ({ ...previous, loadingMore: true }))
    try {
      const page = await api.log(repo, { ref, worktrees: [...historyWorktrees], skip: log.commits.length, limit: PAGE_SIZE }, controller.signal)
      if (controller.signal.aborted || historyKeyRef.current !== historyKey) return
      if (JSON.stringify(page?.worktreeHeads ?? null) !== JSON.stringify(log.worktreeHeads)) {
        setLog(previous => ({ ...previous, loadingMore: false }))
        advanceBackground(['history'])
        return
      }
      const nextCommits = Array.isArray(page?.commits) ? page.commits : []
      setLog(previous => ({
        ...previous,
        loadingMore: false,
        commits: [...previous.commits, ...nextCommits],
        truncated: page?.truncated === true,
        hasMore: nextCommits.length >= PAGE_SIZE && page?.truncated !== true,
      }))
    } catch (error) {
      if (failureOf(error).name === 'AbortError' || controller.signal.aborted) return
      if (historyKeyRef.current !== historyKey) return
      setLog(previous => ({ ...previous, loadingMore: false }))
      callbacksRef.current.setNotice({ tone: 'error', text: errorMessage(t, failureOf(error)) })
    } finally {
      if (pageControllerRef.current === controller) pageControllerRef.current = null
    }
  }, [advanceBackground, api, callbacksRef, currentHistory, historyKey, historyWorktrees, log.commits.length, log.worktreeHeads, log.hasMore, log.loadingMore, state.repo, state.ref, t, waitingForSnapshots])

  return {
    workspaceEntryRef,
    repositories,
    pendingBatchScope,
    statuses,
    settledStatusKey,
    log,
    manual,
    background,
    advanceBackground,
    overviewWriteRevision,
    editRevision,
    overviewUpdates,
    invalidateRepo,
    fetchUpdates,
    onFetched,
    settledRepositoriesKey,
    settledHistoryKey,
    refreshing,
    branches,
    targeted,
    setTargeted,
    diffCacheRef,
    detailCacheRef,
    repoInfo,
    repositoryReady,
    worktrees,
    checkedTrees,
    checkedPaths,
    statusPath,
    status,
    baseCapabilities,
    snapshots,
    fetchRevision,
    readKeys,
    changedPaths,
    currentHistory,
    waitingForRepositories,
    waitingForSnapshots,
    validHistoryRange,
    clearBranches,
    abortBranches,
    changeBatchScope,
    refresh,
    onWorktreeChange,
    resetReadingForNewHead,
    clearRepoReadState,
    rememberRepository,
    hydrateRepoReadState,
    switchRepo,
    toggleCheckedWorktree,
    catchUpDomains,
    loadBranches,
    loadMore,
  }
}

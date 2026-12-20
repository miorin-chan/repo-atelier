/**
 * Bounded, timer-free workspace data cache shared across panel mounts and
 * scopes pointing at the same canonical working directory.
 *
 * Only plain read snapshots live here; DOM trees, SSE streams, OS watches, and
 * auto-fetch timers still tear down whenever a surface hides or unmounts.
 */

import type { ActivityAnswer } from '../core/activity.js'
import type { DiscoveryTruncation } from '../core/repository-config-limits.js'
import type { StashEntry } from '../core/stash-types.js'
import type { ApiFailure, CommitNode, LogAnswer, RepositoryInfo, StatusData } from './api.js'
import type { DiffFetchResult } from './detail/ChangeTree.js'
import type { RevisionState } from './detail/DetailPane.jsx'
import type { OverviewData } from './overview/useOverview.js'
import type { ColumnHistory } from './overview/useTileHistories.js'
import type { PanelState } from './state.js'

/** Most recently visited workspaces kept in memory (no time-based eviction). */
export const WORKSPACE_CACHE_MAX = 10
/** Most recently visited repositories cached inside one workspace. */
export const WORKSPACE_REPO_CACHE_MAX = 16
/** Commits retained per cached repository log; deeper pages re-read on demand. */
export const WORKSPACE_LOG_COMMITS_MAX = 600
/** Cross-repository activity entries retained in memory per workspace. */
export const WORKSPACE_ACTIVITY_ENTRIES_MAX = 300
/** Skip repeating a single-repository read inside this short navigation window. */
export const SINGLE_REPO_FRESH_MS = 1_500
/** Skip re-sweeping every repository when nothing went dirty inside this window. */
export const WORKSPACE_SWEEP_FRESH_MS = 20_000

const SCOPE_INDEX_MAX = 128
const ALIAS_INDEX_MAX = 64

export interface CachedRevisions {
  working: number
  history: number
  repositories: number
  activity: number
}

export interface CachedStatusEntry {
  status: string
  data: StatusData | null
  error: ApiFailure | null
  backgroundRevision?: number
}

export interface CachedHistoryLog {
  status: string
  commits: CommitNode[]
  stashes: StashEntry[]
  stashesTruncated: boolean
  worktreeHeads: NonNullable<LogAnswer['worktreeHeads']> | null
  error: ApiFailure | null
  truncated: boolean
  hasMore: boolean
  loadingMore: boolean
}

export interface CachedRepositoryListing {
  status: string
  list: RepositoryInfo[]
  truncation: DiscoveryTruncation | null
  worktreesTruncated: boolean
  error: ApiFailure | null
  cwd?: string | null
  configError?: string | null
}

export type CachedRepoSelection = Pick<
  PanelState,
  'node' | 'nodeChosen' | 'worktrees' | 'dirs' | 'collapsed' | 'ref' | 'anchor' | 'folds' | 'context' | 'wholeFiles' | 'browse' | 'follow'
> & {
  historyLength: number
}

export interface CachedRepoEntry {
  statuses: Record<string, CachedStatusEntry>
  statusPathsKey: string
  statusSettledAt: number
  log: CachedHistoryLog | null
  historyScope: string
  historySettledAt: number
  selection?: CachedRepoSelection
  timelineScroll?: number
}

export interface WorkspaceCacheEntry {
  cwd: string
  manual: CachedRevisions
  background: CachedRevisions
  repositories: CachedRepositoryListing | null
  sweptAt: number
  overview: OverviewData | null
  activity: ActivityAnswer | null
  tileHistories: ReadonlyMap<string, ColumnHistory>
  repos: Map<string, CachedRepoEntry>
  diffCache: Map<string, DiffFetchResult>
  detailCache: Map<string, RevisionState>
  dirtyAt: number
}

export interface WorkspaceCacheOptions {
  maxWorkspaces?: number
  maxRepos?: number
  now?: () => number
}

export interface WorkspaceCache {
  readonly now: () => number
  resolve(scopeId: string, workspaceKey?: string | null): WorkspaceCacheEntry | null
  bind(scopeId: string, workspaceKey: string | null | undefined, cwd: string): WorkspaceCacheEntry
  saveRepo(entry: WorkspaceCacheEntry, repo: string, patch: Partial<CachedRepoEntry>): CachedRepoEntry
  saveActivity(entry: WorkspaceCacheEntry, answer: ActivityAnswer): void
  markDirty(keyOrCwd: string): void
  markAllDirty(): void
  drop(keyOrCwd: string): void
  dispose(): void
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): V {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return value
}

/** Trim a cached log to its bounded head without dropping pagination reachability. */
export function boundCachedLog(log: CachedHistoryLog): CachedHistoryLog {
  if (log.commits.length <= WORKSPACE_LOG_COMMITS_MAX) return log
  return { ...log, commits: log.commits.slice(0, WORKSPACE_LOG_COMMITS_MAX), hasMore: true, loadingMore: false }
}

/** Trim a cached activity page while keeping a cursor to load older entries. */
export function boundCachedActivity(answer: ActivityAnswer): ActivityAnswer {
  if (answer.entries.length <= WORKSPACE_ACTIVITY_ENTRIES_MAX) return answer
  const entries = answer.entries.slice(0, WORKSPACE_ACTIVITY_ENTRIES_MAX)
  const tail = entries.at(-1)
  const next = tail === undefined ? answer.next : Math.max(tail.time, 0)
  return { ...answer, entries, next }
}

function emptyEntry(cwd: string): WorkspaceCacheEntry {
  return {
    cwd,
    manual: { working: 0, history: 0, repositories: 0, activity: 0 },
    background: { working: 0, history: 0, repositories: 0, activity: 0 },
    repositories: null,
    sweptAt: 0,
    overview: null,
    activity: null,
    tileHistories: new Map(),
    repos: new Map(),
    diffCache: new Map(),
    detailCache: new Map(),
    dirtyAt: 0,
  }
}

/** Create one shared cache, tracking external window blur/hide as zero-cost dirty marks. */
export function createWorkspaceCache({
  maxWorkspaces = WORKSPACE_CACHE_MAX,
  maxRepos = WORKSPACE_REPO_CACHE_MAX,
  now = Date.now,
}: WorkspaceCacheOptions = {}): WorkspaceCache {
  const entries = new Map<string, WorkspaceCacheEntry>()
  const scopeToCwd = new Map<string, string>()
  const aliasToCwd = new Map<string, string>()

  const bumpDirty = (entry: WorkspaceCacheEntry) => {
    entry.dirtyAt = Math.max(now(), entry.dirtyAt + 1, entry.sweptAt + 1)
  }
  const markAllDirty = () => {
    for (const entry of entries.values()) bumpDirty(entry)
  }
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') markAllDirty()
  }

  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  const hasDocument = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
  if (hasWindow) window.addEventListener('blur', markAllDirty)
  if (hasDocument) document.addEventListener('visibilitychange', onVisibilityChange)

  function canonicalKey(keyOrCwd: string): string {
    return aliasToCwd.get(keyOrCwd) ?? keyOrCwd
  }

  function lookup(scopeId: string, workspaceKey?: string | null): string | null {
    if (workspaceKey != null && workspaceKey !== '') {
      const mapped = aliasToCwd.get(workspaceKey)
      if (mapped !== undefined && entries.has(mapped)) return mapped
      if (entries.has(workspaceKey)) return workspaceKey
    }
    const fromScope = scopeToCwd.get(scopeId)
    if (fromScope !== undefined && entries.has(fromScope)) return fromScope
    return null
  }

  function bind(scopeId: string, workspaceKey: string | null | undefined, cwd: string): WorkspaceCacheEntry {
    const existing = entries.get(cwd) ?? emptyEntry(cwd)
    touchLru(entries, cwd, existing, maxWorkspaces)
    touchLru(scopeToCwd, scopeId, cwd, SCOPE_INDEX_MAX)
    if (workspaceKey != null && workspaceKey !== '' && workspaceKey !== cwd) {
      touchLru(aliasToCwd, workspaceKey, cwd, ALIAS_INDEX_MAX)
    }
    return existing
  }

  return {
    now,
    resolve(scopeId, workspaceKey) {
      const key = lookup(scopeId, workspaceKey)
      if (key === null) return null
      const entry = entries.get(key)
      return entry === undefined ? null : touchLru(entries, key, entry, maxWorkspaces)
    },
    bind,
    saveRepo(entry, repo, patch) {
      const current = entry.repos.get(repo) ?? {
        statuses: {}, statusPathsKey: '', statusSettledAt: 0, log: null, historyScope: '', historySettledAt: 0,
      }
      const next: CachedRepoEntry = {
        ...current,
        ...patch,
        ...(patch.log !== undefined && patch.log !== null ? { log: boundCachedLog(patch.log) } : {}),
      }
      return touchLru(entry.repos, repo, next, maxRepos)
    },
    saveActivity(entry, answer) {
      entry.activity = boundCachedActivity(answer)
    },
    markDirty(keyOrCwd) {
      const entry = entries.get(canonicalKey(keyOrCwd))
      if (entry !== undefined) bumpDirty(entry)
    },
    markAllDirty,
    drop(keyOrCwd) {
      const target = canonicalKey(keyOrCwd)
      entries.delete(target)
      for (const [scope, cwd] of scopeToCwd) if (cwd === target) scopeToCwd.delete(scope)
      for (const [alias, cwd] of aliasToCwd) if (cwd === target || alias === keyOrCwd) aliasToCwd.delete(alias)
    },
    dispose() {
      if (hasWindow) window.removeEventListener('blur', markAllDirty)
      if (hasDocument) document.removeEventListener('visibilitychange', onVisibilityChange)
      entries.clear()
      scopeToCwd.clear()
      aliasToCwd.clear()
    },
  }
}

/**
 * The version control panel, drawn as a right-Sidebar tab.
 *
 * One Session, a repository or activity timeline, and one detail pane for
 * the selected node. Host data is read
 * through `api.js`; this component owns request lifecycle, selection, paging,
 * layout, and the sessionStorage-backed state. `focusRequest` signals that the
 * Sidebar opened or revealed the pane, so it can prepare keyboard navigation.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { Translate } from './translate.js'
import { ApiError, createApi, failureOf } from './api.js'
import type {
  Api, ApiFailure, BranchesAnswer, CommitNode, LogAnswer, RepositoryCapabilities, RepositoryInfo, StatusData, WorktreeInfo,
} from './api.js'
import type { ActivityEntry } from '../core/activity.js'
import type { StashEntry } from '../core/stash-types.js'
import { stashNode, stashSha } from './stash.js'
import type { StashTarget } from './stash.js'
import {
  expandActivity, isTiled, LAYOUT_FOLDS, loadState, nodePatch, OVERVIEW_MAX, OVERVIEW_MIN, panelLayout, resolveReposDefault,
  resolveTimelineScope, saveState, SIDEBAR_MAX, SIDEBAR_MIN, tilePatch, WORKING_COPY, WORKTREE, worktreeNode, worktreePath,
} from './state.js'
import type { PanelState, ReadingAnchor } from './state.js'
import type { FileAccess, OpenFile } from './detail/FilePane.jsx'
import type { FileSteps } from './detail/organize.js'
import type { ReadingLines } from './detail/reading-line.js'
import { withContext } from './diff/context.js'
import type { LineRange } from './diff/context.js'
import type { DirRow, GroupRow, UntrackedChild } from './detail/tree.js'
import type { RevisionState, DetailPaneControl, DetailStatusState, FileLayer } from './detail/DetailPane.jsx'
import type { DiffFetchResult } from './detail/ChangeTree.jsx'
import type { CommitActionsHandler, RefActionsHandler, StashActionsHandler } from './history/Timeline.jsx'
import type { TimelineControl } from './history/useTimelineNavigation.js'
import type { MenuPoint, Notice, RepoWrite } from './useRepoActions.js'
import type { WorktreeChoice } from './worktrees.js'
import {
  attachWorkingCopies, checkedWorktrees, preferredViewNode, repositoryWorktrees, sharedRefs,
  toggleWorktree, workingCopyLabel, worktreeRefLabel,
} from './worktrees.js'
import {
  errorMessage, formatPlural, sessionRelativePath, shortChangeId,
} from './format.js'
import {
  BACK, canClaimFocusFrom, changeStep, findAncestor, hasClass, isDiscreteActionButton, isEditableTarget,
  isNavigationStop, isOverlayOrMenuTarget, isOverlayTarget, movement, rowStep, zoneOf,
} from './keys.js'
import { dirKey } from './detail/tree.js'
import { buildGraph } from './history/layout.js'
import { indexCommits } from './history/commits.js'
import { graphInput, indexTimelineRows, nodeAt, pickRepository, rowOf, timelineRows } from './history/timeline-model.js'
import type { WorktreeHead } from './history/timeline-model.js'
import { ROW_HEIGHT, Timeline } from './history/Timeline.jsx'
import { ActivityTimeline, activityRepositories } from './history/ActivityTimeline.jsx'
import { ActivityDetail } from './history/ActivityDetail.jsx'
import type { ActivityReading } from './history/ActivityDetail.jsx'
import { activityCommitKey, activityNode, activitySelection, buildActivity, entryKey } from './history/activity-model.js'
import type { ActivityStop } from './history/activity-model.js'
import { useActivity } from './history/useActivity.js'
import { isBatchScope } from './sync.js'
import type { BatchScope } from './sync.js'
import { DetailPane, detailCacheKey } from './detail/DetailPane.jsx'
import { HistoryHeader } from './HistoryHeader.jsx'
import { OperationHistory } from './OperationHistory.jsx'
import { ColumnHeader, ProgressLine } from './ColumnHeader.jsx'
import type { FoldedColumn } from './ColumnHeader.jsx'
import { RepositoryPath } from './RepositoryName.jsx'
import { LayoutMenu } from './LayoutMenu.jsx'
import type { ViewJump } from './LayoutMenu.jsx'
import type { ShortcutHint } from './primitives.js'
import { columnLayout, isShown, LAYOUT_COLUMNS } from './columns.js'
import type { ColumnId, PanelLayout } from './columns.js'
import { RefActionsMenu } from './RefActionsMenu.jsx'
import { BranchDialog } from './BranchDialogs.jsx'
import { PublishDialog } from './PublishDialog.jsx'
import { Dialog } from './Dialog.jsx'
import { RefBrowser } from './RefBrowser.jsx'
import { RefOperationDialog } from './RefOperationDialog.jsx'
import { CommitDialog } from './CommitDialog.jsx'
import { ChangeTargetDialog } from './ChangeTargetDialog.jsx'
import { RevisionDialog } from './RevisionDialog.jsx'
import { SnapshotDialog, snapshotFailure } from './SnapshotDialog.jsx'
import { withSnapshot } from './writeProtection.js'
import { GitViewPanel, useGitSelection } from './GitViewPanel.jsx'
import { NameDialog } from './NameDialog.jsx'
import { NameBrowser } from './NameBrowser.jsx'
import { StashDialog } from './StashDialog.jsx'
import { WorktreeDialog } from './WorktreeDialog.jsx'
import { RepositoryConfigDialog } from './RepositoryConfigDialog.jsx'
import { BATCH_CONCURRENCY_DEFAULT, parseBatchConcurrency, parseDiscoveryTruncation } from '../core/repository-config-limits.js'
import { useRepoActions } from './useRepoActions.js'
import { useVcsWatch } from './useVcsWatch.js'
import type { CatchUpReason, PanelRefresh, WatchDomain } from './useVcsWatch.js'
import { useElementWidth } from './useElementWidth.js'
import { useAutoFetch } from './useAutoFetch.js'
import {
  SINGLE_REPO_FRESH_MS,
  WORKSPACE_SWEEP_FRESH_MS,
} from './workspace-cache.js'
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
import { TimelineSkeleton, TreeSkeleton } from './skeleton.jsx'
import { Button, ChangeActionsButton, PaneResizer } from './ui.jsx'
import { onPanelCommand } from './commands.js'
import {
  applyReadingSnapshot, extractReadingSnapshot, onReadingHandoff, pendingRevealNode, registerReadingReader,
} from './handoff.js'
import type { FilterId, ListFilters, PointerView, SkeletonTag } from './overview/model.js'
import {
  FILTERS, TURN_LIST_FILTERS,
  buildSkeleton, columnOrder, filterCounts, pointerTarget, repositoryView, selectedPointerId, stashPointerTarget, stepIndex, orderTiles, traversal,
  withoutTurnFilter,
} from './overview/model.js'
import { tileDirectActions, writeReason } from './overview/directActions.js'
import type { TileDirectAction } from './overview/directActions.js'
import { useOverview } from './overview/useOverview.js'
import { historyOf, useTileHistories } from './overview/useTileHistories.js'
import { OverviewPane } from './overview/OverviewPane.jsx'
import { ReposHeader, scopeName } from './overview/ReposHeader.jsx'
import type { OverviewControl } from './overview/OverviewPane.jsx'
import { TiledView } from './overview/TiledView.jsx'
import type { TileColumn, TiledControl } from './overview/TiledView.jsx'
import { StateChips } from './overview/StateChips.jsx'
import { clearMotionGhosts, copyTiles, enterTiles, fadeOutInPlace, leaveTiles, reducedMotion, slideIn } from './overview/motion.js'
import type { LeavingTile } from './overview/motion.js'
import { buildTabTitleSnapshot } from './tab-title.js'
import type { TabTitleSnapshot } from './tab-title.js'
import { CONCURRENCY } from '../core/concurrency.js'

/** Rows per history page. */
const PAGE_SIZE = 300
/** Below this width the tiles draw one column of pointers at a time. */
const NARROW_WIDTH = 760
/** The width the tiled layout asks the Sidebar for before requesting fullscreen. */
const TILE_ROOM = 900
/** How long the tiles take to move into place before automatic fetches sample the rows on show. */
const LAYOUT_MOTION_MS = 280

/** Row-key prefix of the unstaged group, where untracked directories load. */
const UNSTAGED_PREFIX = 'unstaged|'

/** The status reads of the selected checkouts, by on-demand node path. */
type StatusMap = Record<string, StatusEntry>

/** One local branch as the header menu lists it. */
type BranchRow = BranchesAnswer['branches'][number]

/** One checkout's head as a history page reported it. */
type WorktreeHeadRow = NonNullable<LogAnswer['worktreeHeads']>[number]

/** The local-branch menu's listing state. */
interface BranchListingState {
  status: string
  list: BranchRow[]
  truncated: boolean
  error: ApiFailure | null
}

/** The open repository-management dialog and the focus it restores. */
interface RepositoryManagement {
  scopeId: string
  restoreFocus: () => void
}

/** One checkout row as the panel renders it: the catalog row plus its reading. */
interface ViewWorktree extends WorktreeInfo {
  id: string
  label: string
  refLabel: string | null
  status: StatusData | null
  statusState: string
}

/** One commit row with the checkout rows the timeline shows. */
type ViewCommit = Omit<CommitNode, 'workingCopies'> & {
  workingCopies?: ViewWorktree[]
}

/** Empty status answer. */
const IDLE_STATUS: StatusEntry = Object.freeze({ status: 'idle', data: null, error: null })
const NO_WORKTREE_ROWS: readonly ViewWorktree[] = Object.freeze([])
const NO_STASHES: readonly StashEntry[] = Object.freeze([])
const INITIAL_REVISIONS: Revisions = Object.freeze({ working: 0, history: 0, repositories: 0, activity: 0 })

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

/** Advance the revision of every domain in one refresh request. */
function advanceRevisions(previous: Revisions, domains: readonly string[]): Revisions {
  const next: Revisions = { ...previous }
  for (const domain of domains) {
    if (domain === 'working' || domain === 'history' || domain === 'repositories' || domain === 'activity') next[domain] += 1
  }
  return next
}

/** Empty history answer. */
function idleLog(): HistoryLog {
  return { status: 'idle', commits: [], stashes: [], stashesTruncated: false, worktreeHeads: null, error: null,
    truncated: false, hasMore: false, loadingMore: false }
}

/** Writes that only invalidate the history and overview, not the worktree. */
function historyOnlyRefresh(requester: string | null): boolean {
  return requester === 'tag' || requester === 'stash-drop'
}

/** Whether two path lists name the same paths in the same order. */
function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path, index) => path === b[index])
}

/** Copy a record without one key. */
function omit<TValue>(record: Readonly<Record<string, TValue>>, key: string): Record<string, TValue> {
  const next = { ...(record ?? {}) }
  delete next[key]
  return next
}

/**
 * Read commit rows as the panel's rows.
 *
 * `attachWorkingCopies` declares only the catalog fields on the checkout rows
 * it attaches, while the panel hands it checkout views that also carry the
 * timeline's `label` and `statusState`; the timeline rows read those.
 */
function viewCommits(rows: readonly CommitNode[]): ViewCommit[] {
  return rows as unknown as ViewCommit[]
}

/**
 * Read checkout views as the default-node rule's choices.
 *
 * That rule declares only the status count it reads; the view holds the full
 * status answer, absent or present.
 */
function viewChoices(rows: readonly ViewWorktree[]): readonly WorktreeChoice[] {
  return rows as unknown as readonly WorktreeChoice[]
}

/** Decode a JSON value the panel itself serialized. */
function parseJson<T>(text: string): T {
  return JSON.parse(text) as T
}

/** How the Sidebar presents the panel, and the one presentation change it may ask for. */
export interface PanelPresentation {
  fullscreen: boolean
  floating: boolean
  /** Toggle the Sidebar's own fullscreen presentation for the pane holding `element`. */
  toggleFullscreen: (element: HTMLElement | null) => boolean
}

type TurnGraphNavigation = import('./turn-summary.js').TurnGraphTarget & {
  revision: number
  /** The host can stop replaying this request on future mounts. */
  onConsumed?(): void
}
type TurnGraphs = TurnGraphNavigation['graphs']

/** Standard Sidebar tab props plus locale, visibility, and one-shot navigation requests. */
export interface RepoAtelierProps {
  scopeId: string
  /** A conversation can automatically snapshot its own checkout and restore operation history. */
  sessionScope?: boolean
  t: Translate
  locale?: string
  visible?: boolean
  focusRequest?: number
  presentation?: PanelPresentation
  turnGraph?: TurnGraphNavigation
  /** Optional host-supplied control that stands as the Repositories header's subject. */
  headerLeading?: ReactNode
  /** Optional cross-view jump, offered at the end of the layout menu. */
  viewJump?: ViewJump | undefined
  /** The host shortcut that sends this panel `refresh`, named beside the History menu's refresh item. */
  refreshShortcut?: ShortcutHint | undefined
  /** Optional bounded cache shared across mounts and scopes of the same workspace. */
  cache?: WorkspaceCache | undefined
  /** Hint identifying the workspace directory before discovery completes. */
  workspaceKey?: string | null | undefined
  /** Latest known activity timestamp across sessions sharing this workspace. */
  activityAt?: number | null | undefined
  /** null opts into host-managed visibility and refresh. Background refreshes stay read-only. */
  refresh?: PanelRefresh | null
  onTitleChange?: (snapshot: TabTitleSnapshot) => void
}

type CopyReview =
  | { kind: 'opening'; cached: boolean }
  | { kind: 'checking'; repo: string; head: string; config: string | null }
  | { kind: 'reviewed'; repo: string; head: string }
  | { kind: 'prompt' }
  | { kind: 'blocked'; repo: string; head: string; error: ApiFailure; submitted: boolean }

const OPENING: CopyReview = { kind: 'opening', cached: false }
const REOPENING: CopyReview = { kind: 'opening', cached: true }
const PROMPT: CopyReview = { kind: 'prompt' }

/** Where the tiled layout's state traversal stands. */
interface TileTraversal {
  filter: FilterId | null
  index: number
  focus: string | null
}

const NO_TRAVERSAL: TileTraversal = Object.freeze({ filter: null, index: -1, focus: null })

type TileTransition =
  | { into: 'tile'; sources: ReadonlyMap<string, DOMRect> }
  | { into: 'timeline'; tiles: readonly LeavingTile[] }

/** A pointer's request waiting for its repository to become current and readable. */
type PointerActionRequest = { pointer: PointerView } & (
  | { kind: 'menu'; point: MenuPoint; element: HTMLElement | null }
  | { kind: 'direct'; action: TileDirectAction['action']; restore: () => void }
)

interface HydratedPanel {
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

const EMPTY_REPOSITORIES: RepositoryListingState = Object.freeze({
  status: 'loading', list: [], truncation: null, worktreesTruncated: false, error: null,
  batchScope: 'all', batchConcurrency: BATCH_CONCURRENCY_DEFAULT, configRevision: null,
})

function statusReadKey(scope: string, working: number, fetch: number) {
  return JSON.stringify([scope, working, fetch])
}

function computeReadKeys(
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
  const tileAnchorActions = isTiled(state) && capabilities?.workingCopy === 'row'
  const statusReadPathsKey = tileAnchorActions && state.repo !== null && !statusPaths.includes(state.repo)
    ? JSON.stringify([state.repo, ...statusPaths]) : statusPathsKey
  const showCurrentHead = checkedPaths.length === 0 || (checkedPaths.length === 1 && checkedPaths[0] === state.repo)
  const snapshots = capabilities?.snapshots === true
  const historyPathsKey = !showCurrentHead && (state.ref !== 'all' || snapshots) ? statusPathsKey : '[]'
  const historyScope = JSON.stringify([state.repo, state.ref, state.ref === 'all' ? [] : parseJson<string[]>(historyPathsKey)])
  const statusScope = JSON.stringify([scopeId, state.repo, manual.working, statusReadPathsKey])
  const statusKey = statusReadKey(statusScope, background.working, fetchRevision)
  const repositoriesScope = JSON.stringify([scopeId, manual.repositories, graphRevision])
  const repositoriesKey = JSON.stringify([repositoriesScope, background.repositories])
  const historyReadScope = JSON.stringify([scopeId, historyScope, manual.history, snapshots ? statusPathsKey : null])
  const historyKey = JSON.stringify([historyReadScope, background.history, fetchRevision])
  return {
    checkedTrees, checkedPaths, tileAnchorActions, statusReadPathsKey,
    showCurrentHead, historyPathsKey, historyScope, historyReadScope, historyKey,
    statusScope, statusKey, repositoriesScope, repositoriesKey,
  }
}

/** Build the frame-0 state from `sessionStorage` plus any warm workspace snapshot. */
function hydrateFromWorkspace(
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
    state = resolveReposDefault({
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

const ALL_WATCH_DOMAINS: readonly WatchDomain[] = ['working', 'history', 'repositories', 'activity']

/** Render the version control panel for one Session. */
export function RepoAtelier({
  scopeId, sessionScope, t, locale, visible = true, focusRequest = 0, presentation, turnGraph, headerLeading, viewJump, refreshShortcut,
  cache, workspaceKey, activityAt, refresh: hostRefresh, onTitleChange,
}: RepoAtelierProps) {
  const initialGraphRevision = turnGraph?.scopeId === scopeId ? turnGraph.revision : 0
  const [initial] = useState(() => hydrateFromWorkspace(scopeId, cache, workspaceKey, initialGraphRevision))
  const [state, setState] = useState<PanelState>(initial.state)
  const stateRef = useRef<PanelState>(state)
  stateRef.current = state
  // Active workspace entry and latest cache inputs for async callbacks.
  const cacheRef = useRef(cache)
  cacheRef.current = cache
  const workspaceEntryRef = useRef<WorkspaceCacheEntry | null>(initial.entry)
  const workspaceKeyRef = useRef(workspaceKey)
  workspaceKeyRef.current = workspaceKey
  const sharedRead = useCallback(<R,>(resource: string, signal: AbortSignal, read: (signal: AbortSignal) => Promise<R>) => {
    const key = workspaceEntryRef.current?.cwd ?? workspaceKeyRef.current
    return cacheRef.current?.request(scopeId, key, resource, read, signal) ?? read(signal)
  }, [scopeId])
  const activityAtRef = useRef(activityAt)
  activityAtRef.current = activityAt
  // Live reading positions: written on every scroll, persisted lazily.
  const anchorRef = useRef<ReadingAnchor | null>(state.anchor)
  // The open file stays open as the timeline moves; each file's line outlives its closing.
  const [opened, setOpened] = useState<{ repo: string | null, file: OpenFile } | null>(null)
  const [operations, setOperations] = useState<{ key: string; search: string; refresh: number } | null>(null)
  const [readingLines] = useState<ReadingLines>(() => new Map())
  const [fileSteps] = useState<FileSteps>(() => new Map())
  const fileSearch = useRef('')
  const handoff = useRef(0)
  const timelineScrollRef = useRef(state.timelineScroll)
  const overviewScrollRef = useRef(state.overviewScroll)
  const activityScrollRef = useRef(state.activityScroll)
  const [activityScrollRequest, setActivityScrollRequest] = useState(0)
  const activityScrollOnReturn = useRef(false)
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [clientId] = useState(() => globalThis.crypto.randomUUID?.()
    ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''))
  const api = useMemo(() => createApi(scopeId, { clientId }), [clientId, scopeId])
  const [repositories, setRepositories] = useState<RepositoryListingState>(initial.repositories)
  const repositoriesRef = useRef(repositories)
  repositoriesRef.current = repositories
  const [pendingBatchScope, setPendingBatchScope] = useState<BatchScope | null>(null)
  const pendingBatchScopeRef = useRef<BatchScope | null>(null)
  const savingBatchScopeRef = useRef(false)
  const [repositoryManagement, setRepositoryManagement] = useState<RepositoryManagement | null>(null)
  const [turnGraphs, setTurnGraphs] = useState<TurnGraphs>([])
  const { listFilters } = state
  const setListFilters = useCallback((change: ListFilters | ((filters: ListFilters) => ListFilters)) => {
    setState(previous => {
      const next = typeof change === 'function' ? change(previous.listFilters) : change
      return previous.listFilters === next ? previous : { ...previous, listFilters: next }
    })
  }, [])
  const turnFilter = listFilters.kind === 'turn'
  const [turnGraphUnavailable, setTurnGraphUnavailable] = useState(false)
  const consumedGraph = useRef<TurnGraphNavigation | null>(null)
  const manageCurrentRepositories = repositoryManagement?.scopeId === scopeId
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
  const [detailInteracting, setDetailInteracting] = useState(false)
  // The toolbar action whose foreground read is in progress.
  const [refreshing, setRefreshing] = useState<string | null>(null)
  const refreshingRef = useRef(refreshing)
  refreshingRef.current = refreshing
  // The column being read: it always shows, and a narrow panel folds the columns to its left.
  const [reading, setReading] = useState<ColumnId>('history')
  const [dirChildren, setDirChildren] = useState<Record<string, readonly UntrackedChild[]>>({})
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({})
  // Results stay with their repository when a write outlives its selection.
  const [notices, setNotices] = useState<ReadonlyMap<string | null, Notice>>(new Map())
  const notice = notices.get(state.repo) ?? null
  const conflicts = notice?.domain === 'change' ? notice.conflicts : undefined
  const setNotice = useCallback((next: Notice | null, repo: string | null = stateRef.current.repo) => {
    setNotices(previous => {
      if (next === null && !previous.has(repo)) return previous
      const updated = new Map(previous)
      if (next === null) updated.delete(repo)
      else updated.set(repo, next)
      return updated
    })
  }, [])
  /** Apply a committed workspace configuration revision and batch scope to state and cache. */
  const applyBatchScope = useCallback((batchScope: BatchScope, configRevision: string) => {
    const next = { ...repositoriesRef.current, batchScope, configRevision }
    repositoriesRef.current = next
    setRepositories(previous => ({ ...previous, batchScope, configRevision }))
    const entry = workspaceEntryRef.current
    if (entry !== null && entry.repositories !== null) {
      entry.repositories = { ...entry.repositories, batchScope, configRevision }
    }
  }, [])
  /**
   * Show the next batch scope immediately and persist the latest click through
   * the workspace configuration. Saves run one at a time; clicks made while a
   * save is in flight coalesce into the target sent after it.
   */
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
          setNotice({ tone: 'error', text: errorMessage(t, failure) })
          advanceBackground(['repositories'])
        }
      } finally {
        savingBatchScopeRef.current = false
      }
    })()
  }, [advanceBackground, api, applyBatchScope, setNotice, t])
  // Local branches for the header menu, loaded when the menu opens.
  const [branches, setBranches] = useState<BranchListingState>({ status: 'idle', list: [], truncated: false, error: null })
  // Bumped after the Sidebar host focuses its pane, so the settle effect retries.
  const [focusTick, setFocusTick] = useState(0)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const width = useElementWidth(rootRef)
  const sessionRef = useRef(scopeId)
  const logKeyRef = useRef(initial.settledHistoryKey ?? '')
  const attemptedDirsRef = useRef(new Map<string, number>())
  const directoryRequestsRef = useRef(new Map<string, AbortController>())
  const perRepoRef = useRef(new Map<string, PerRepoSelection>())
  const createdWorktreesRef = useRef(new Map<string, Set<string>>())
  const repositoryScrollRef = useRef(new Map<string, number>())
  // A restored offset may need more than the first page of history.
  const historyResumeRef = useRef<{ repo: string; ref: string; length: number } | null>(null)
  // The backend each discovered repository used on the last answer.
  const repositoryVcsRef = useRef(new Map(initial.repositories.list.map((entry): [string, string] => [entry.path, entry.vcs])))
  const pageControllerRef = useRef<AbortController | null>(null)
  const branchesControllerRef = useRef<AbortController | null>(null)
  const loadingBranchesRef = useRef(false)
  const diffCacheRef = useRef(initial.entry?.diffCache ?? new Map<string, DiffFetchResult>())
  const detailCacheRef = useRef(initial.entry?.detailCache ?? new Map<string, RevisionState>())
  const activityReading = useRef<ActivityReading>(new Map())
  const activityDiffCache = useRef(new Map<string, DiffFetchResult>())
  const activityDetailCache = useRef(new Map<string, RevisionState>())
  const timelineControl = useRef<TimelineControl | null>(null)
  const detailControl = useRef<DetailPaneControl | null>(null)
  const navZoneRef = useRef<'timeline' | 'tree'>('timeline')
  const panelOwnsFocusRef = useRef(false)
  const pendingReadyFocusRef = useRef(false)
  const pendingRestoreFocusRef = useRef(false)
  const pendingDetailFocusRef = useRef(false)
  const restoreNavFocusRef = useRef<() => boolean>(() => false)
  // A focus request waits for the Sidebar host to focus its pane first.
  const hostFocusPendingRef = useRef(false)

  // Folding and the width decide the columns on show; tiling is Repositories
  // left open while History is folded, and the tiles then fill the panel alone.
  const allScope = state.timelineScope === 'all'
  const tiled = isTiled(state)
  const narrow = width > 0 && width < NARROW_WIDTH
  const openColumns = useMemo(() => new Set<ColumnId>([
    ...(state.reposFolded === false ? ['repos' as const] : []),
    ...(state.historyFolded ? [] : ['history' as const]),
  ]), [state.historyFolded, state.reposFolded])
  const columns = columnLayout({
    width, open: openColumns, reading, widths: { repos: state.overviewWidth, history: state.sidebarWidth }, alone: tiled ? 'repos' : null,
  })
  const reposShown = isShown(columns, 'repos')
  const showTimeline = isShown(columns, 'history')
  const panelResult = !tiled && notice && (notice.domain === 'merge-pending' || notice.domain === 'change' || notice.domain === 'name'
    || notice.domain === 'git-view'
    || (!showTimeline && (notice.domain === undefined || !reposShown || notice.domain === 'worktree')))
  const showDetail = isShown(columns, 'step')
  // The changes on show without the timeline beside them.
  const detailAlone = showDetail && !showTimeline
  // History and Step side by side: the keyboard moves between them instead of the reading.
  const beside = showTimeline && showDetail
  const layoutRef = useRef({ reposShown, showTimeline, showDetail })
  layoutRef.current = { reposShown, showTimeline, showDetail }
  const repoInfo = repositories.list.find(entry => entry.path === state.repo) ?? null
  const repositoryReady = repositories.status === 'ready' && repoInfo !== null && sessionRef.current === scopeId
  const worktrees = useMemo(() => repositoryWorktrees(repoInfo), [repoInfo])
  const checkedTrees = useMemo(() => checkedWorktrees(worktrees, state.worktrees), [worktrees, state.worktrees])
  const checkedPaths = useMemo(() => checkedTrees.map(tree => tree.path), [checkedTrees])
  const statusPath = checkedPaths[0] ?? state.repo
  const status = statuses[statusPath] ?? IDLE_STATUS
  const baseCapabilities = repoInfo?.capabilities ?? status.data?.capabilities ?? null
  const commitBased = baseCapabilities?.workingCopy === 'commit'
  const snapshots = baseCapabilities?.snapshots === true
  const divergedOperations = commitBased && checkedPaths.some(path => statuses[path]?.error?.code === 'diverged')
  const fetchRevision = state.repo === null ? 0 : fetchUpdates.get(state.repo) ?? 0
  const graphRevision = turnGraph?.scopeId === scopeId ? turnGraph.revision : 0
  const {
    tileAnchorActions, statusReadPathsKey, showCurrentHead,
    historyPathsKey, historyScope, historyReadScope, historyKey,
    statusScope, statusKey, repositoriesScope, repositoriesKey,
  } = computeReadKeys(scopeId, state, repoInfo, manual, background, graphRevision, fetchRevision, checkedTrees, baseCapabilities)
  const [targeted, setTargeted] = useState<{ key: string, paths: string } | null>(null)
  const changedPathsKey = targeted?.key === statusKey ? targeted.paths : statusReadPathsKey
  const actionStatus = tileAnchorActions && state.repo !== null ? statuses[state.repo] ?? IDLE_STATUS : status
  const missingTool = !allScope && status.data === null && status.status === 'error' && status.error?.code === 'vcs-missing'
  const waitingForRepositories = (refreshing === 'refresh' || refreshing === 'worktree' || refreshing === 'change')
    && settledRepositoriesKey !== repositoriesKey
  const waitingForSnapshots = snapshots && refreshing === 'refresh' && settledStatusKey !== statusKey
  const capabilities = useMemo(() => showCurrentHead || baseCapabilities === null ? baseCapabilities : {
    ...baseCapabilities, sync: false, branchSwitch: false, branchOps: false, tagOps: false, commitOps: false, stageOps: false, fileEdit: false,
  }, [baseCapabilities, showCurrentHead])
  const siblingApi = useMemo(() => createApi(scopeId, { worktreeOf: state.repo }), [scopeId, state.repo])
  // In selected scope send the full checked set, except for the anchor alone.
  // Snapshotting backends also send it in all scope so the request doesn't
  // snapshot an unchecked anchor in order to read the repository-wide graph.
  const historyWorktrees = useMemo<string[]>(() => parseJson<string[]>(historyPathsKey), [historyPathsKey])
  const revision = manual.working
  const historyKeyRef = useRef(historyKey)
  historyKeyRef.current = historyKey
  const currentHistory = logKeyRef.current === historyKey
  const treeViews = useMemo<ViewWorktree[]>(() => {
    const heads = new Map<string, string | null>((log.worktreeHeads ?? []).map(tree => [tree.path, tree.head]))
    const anchorCopy = commitBased ? log.commits.find(commit => commit.workingCopy === true)?.sha : undefined
    return checkedTrees.map((tree): ViewWorktree => {
      const reading = statuses[tree.path] ?? IDLE_STATUS
      const branch = reading.data?.branch
      let head: string | null | undefined
      if (commitBased) {
        const observed = reading.data?.workingCopy?.commitId
        const recorded = heads.get(tree.path) ?? (tree.path === state.repo ? anchorCopy : undefined)
        head = (currentHistory ? recorded : undefined) ?? observed ?? recorded ?? tree.head
      } else {
        head = heads.has(tree.path) ? heads.get(tree.path)
          : branch !== undefined ? branch?.oid ?? null
            : showCurrentHead && state.ref === 'HEAD' ? log.commits[0]?.sha ?? tree.head : tree.head
      }
      return {
        ...tree,
        head: head ?? null,
        id: worktreeNode(tree.path),
        label: commitBased ? workingCopyLabel(tree, worktrees.length > 1)
          : worktrees.length > 1 ? t('timeline.worktreeNamed', { name: tree.name }) : t('timeline.worktree'),
        refLabel: !commitBased && worktrees.length > 1
          ? worktreeRefLabel({ branch: branch === undefined ? tree.branch : branch?.name, head }, t) : null,
        status: reading.data,
        statusState: reading.status,
      }
    })
  }, [checkedTrees, commitBased, currentHistory, log.commits, log.worktreeHeads, showCurrentHead, state.ref, state.repo, statuses, t, worktrees.length])
  const workspaceViews = commitBased ? treeViews : NO_WORKTREE_ROWS
  const commits = useMemo<ViewCommit[]>(() => {
    if (commitBased) return viewCommits(attachWorkingCopies(log.commits, workspaceViews))
    if (showCurrentHead) return viewCommits(log.commits)
    return viewCommits(log.commits.map(commit => ({ ...commit, refs: sharedRefs(commit.refs ?? []) })))
  }, [commitBased, log.commits, showCurrentHead, workspaceViews])
  const worktreeRows = commitBased ? NO_WORKTREE_ROWS : treeViews
  const stashes = baseCapabilities?.stashOps === true ? log.stashes : NO_STASHES
  const selectedStashSha = stashSha(state.node)
  const selectedStash = selectedStashSha === null ? undefined : stashes.find(stash => stash.sha === selectedStashSha)
  const stashRevision = manual.history + background.history
  const selectedTree = treeViews.find(tree => tree.id === state.node) ?? null
  const selectedWorktree = commitBased ? null : selectedTree
  // Jujutsu commit contents live in the shared store. Use the same immutable
  // revision for both detail and diff, without reading another checkout.
  const detailNode = commitBased && selectedTree !== null ? selectedTree.head : state.node
  const detailRoot = selectedWorktree?.path ?? state.repo
  const detailApi = detailRoot === state.repo ? api : siblingApi
  const detailStatus = selectedTree === null ? status : statuses[selectedTree.path] ?? IDLE_STATUS
  const backgroundDiffRevision = detailStatus.backgroundRevision ?? 0
  const canStage = capabilities?.stageOps === true && selectedWorktree?.path === state.repo
  // Only the entry checkout is written to; its files on disk are what this node shows.
  const canEdit = capabilities?.fileEdit === true && selectedTree?.path === state.repo
  const anchorHead = showCurrentHead ? worktreeRows[0]?.head ?? null : null
  const graphWorktreesKey = JSON.stringify(worktreeRows.map(({ id, head }) => ({ id, head })))
  const rows = useMemo(() => timelineRows(commits, parseJson<WorktreeHead[]>(graphWorktreesKey), stashes), [commits, graphWorktreesKey, stashes])
  const rowIndex = useMemo(() => indexTimelineRows(rows), [rows])
  const layout = useMemo(() => buildGraph(graphInput(rows)), [rows])
  const commitIndex = useMemo(
    () => indexCommits(commits),
    [commits],
  )

  const titleSnapshot = useMemo(() => buildTabTitleSnapshot({
    repositoriesStatus: repositories.status,
    repositoryCount: repositories.list.length,
    tiled,
    allScope,
    repoInfo,
    checkedTrees,
    worktrees,
    status: checkedPaths.length > 1 ? null : status.data,
  }), [allScope, checkedPaths.length, checkedTrees, repoInfo, repositories.list.length, repositories.status, status.data, tiled, worktrees])

  useEffect(() => {
    if (onTitleChange !== undefined && titleSnapshot !== null) onTitleChange(titleSnapshot)
  }, [onTitleChange, titleSnapshot])

  /** The state as it should be stored, including the live reading positions. */
  const persisted = useCallback(() => ({
    ...stateRef.current,
    anchor: anchorRef.current,
    timelineScroll: timelineScrollRef.current,
    overviewScroll: overviewScrollRef.current,
    activityScroll: activityScrollRef.current,
  }), [])

  /** Persist reading positions a moment after the last scroll event. */
  const persistSoon = useCallback(() => {
    if (persistTimer.current !== null) return
    persistTimer.current = setTimeout(() => {
      persistTimer.current = null
      saveState(scopeId, persisted())
    }, 300)
  }, [persisted, scopeId])

  // Claim focus into the panel when opened, revealed, or visibly mounted
  // without an external owner (wait two frames for the Sidebar host's pane focus).
  useEffect(() => {
    if (!visible) {
      pendingReadyFocusRef.current = false
      hostFocusPendingRef.current = false
      return undefined
    }
    if (focusRequest === 0 && stateRef.current.reposFolded === false) return undefined
    pendingReadyFocusRef.current = true
    hostFocusPendingRef.current = true
    if (focusRequest > 0) {
      navZoneRef.current = detailAlone ? 'tree' : 'timeline'
    }
    let second: number | undefined
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        // The host's pane focus is in place by now; let the settle effect
        // move on from it.
        hostFocusPendingRef.current = false
        setFocusTick(value => value + 1)
      })
    })
    return () => {
      cancelAnimationFrame(first)
      if (second !== undefined) cancelAnimationFrame(second)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest, visible])

  // Clicking outside the panel relinquishes panel focus ownership so background
  // updates never pull focus back out of Chat or Terminal.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    const onPointerDown = (event: PointerEvent) => {
      // A pointer event's target is a Node; the DOM typings only promise an
      // EventTarget.
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node | null)) {
        panelOwnsFocusRef.current = false
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => { document.removeEventListener('pointerdown', onPointerDown, true) }
  }, [])

  useEffect(() => () => {
    if (persistTimer.current !== null) clearTimeout(persistTimer.current)
    saveState(scopeId, persisted())
  }, [persisted, scopeId])

  useEffect(() => {
    if (sessionRef.current === scopeId) saveState(scopeId, persisted())
  }, [persisted, scopeId, state])

  /** Update a slice of persisted state. */
  const update = useCallback((patch: Partial<PanelState>) => {
    setState(previous => ({ ...previous, ...patch }))
  }, [])

  const abortDirectoryRequests = useCallback(() => {
    for (const controller of directoryRequestsRef.current.values()) controller.abort()
    directoryRequestsRef.current.clear()
  }, [])

  const resetDirectories = useCallback(() => {
    abortDirectoryRequests()
    setDirChildren({})
    setLoadingDirs({})
    attemptedDirsRef.current.clear()
  }, [abortDirectoryRequests])

  /** Move the selection; checkout-relative directories must never cross roots. */
  const selectNode = useCallback((node: string | null, chosen: boolean) => {
    if (chosen) pendingDetailFocusRef.current = false
    // A null node is the repository root; `nodePatch` handles it although its
    // declared parameter narrows to timeline nodes.
    const patch = nodePatch(stateRef.current, node as string, chosen)
    if ('anchor' in patch) anchorRef.current = null
    if ('dirs' in patch) resetDirectories()
    if (Object.keys(patch).length > 0) update(patch)
  }, [resetDirectories, update])

  /** Refresh the domains affected by the explicit action. */
  const refresh = useCallback((requester = 'refresh', targetRepo = stateRef.current.repo, keepNotice = false): void => {
    if (!keepNotice) setNotice(null, targetRepo)
    if (requester !== 'stage' && workspaceEntryRef.current !== null && cacheRef.current !== undefined) {
      cacheRef.current.markDirty(workspaceEntryRef.current.cwd)
    }
    if (targetRepo !== stateRef.current.repo) {
      // The existing foreground refresh already rereads both tile models. A
      // write in another repository needs those reads without resetting this timeline.
      setOverviewWriteRevision(previous => previous + 1)
      if (requester === 'worktree' || requester === 'change' || requester === 'name' || requester === 'readback') advanceBackground(['repositories'])
      return
    }
    // Keep the loaded pages, immutable diffs and reading anchors. Background reads never snapshot a workspace.
    if (requester === 'name' || requester === 'readback') {
      advanceBackground(['repositories', 'history', 'working'])
      return
    }
    // A Jujutsu edit also moves its commit and already refreshes history.
    if (requester === 'edit' && baseCapabilities?.workingCopy === 'row') setEditRevision(previous => previous + 1)
    const domains = requester === 'stage' || (requester === 'edit' && baseCapabilities?.workingCopy !== 'commit') ? ['working']
      : historyOnlyRefresh(requester) ? ['history']
        : requester === 'repositories' ? ['repositories']
          : requester === 'refresh' || requester === 'worktree' || requester === 'change'
            ? ['working', 'history', 'repositories'] : ['working', 'history']
    setRefreshing(requester)
    if (domains.includes('working')) {
      resetDirectories()
      diffCacheRef.current.clear()
    }
    if (domains.includes('history')) {
      pageControllerRef.current?.abort()
      pageControllerRef.current = null
      detailCacheRef.current.clear()
    }
    advanceManual(domains)
  }, [advanceBackground, advanceManual, baseCapabilities?.workingCopy, resetDirectories, setNotice])

  const onWorktreeChange = useCallback((repo: string, createdPath?: string) => {
    if (createdPath !== undefined) {
      const pending = createdWorktreesRef.current.get(repo) ?? new Set<string>()
      pending.add(createdPath)
      createdWorktreesRef.current.set(repo, pending)
    }
    refresh('worktree', repo)
  }, [refresh])

  /**
   * Drop everything that described the old HEAD after a checkout: selection,
   * folds, directory expansions, reading position, and the diff cache. Follow
   * the requested workspace, or let status pick the checkout's default node.
   */
  const resetReadingForNewHead = useCallback((node: string | null = null) => {
    anchorRef.current = null
    timelineScrollRef.current = 0
    navZoneRef.current = 'timeline'
    resetDirectories()
    diffCacheRef.current.clear()
    detailCacheRef.current.clear()
    // A duplicate or a rewritten branch may lie outside the ancestors of @.
    update({ node, nodeChosen: node !== null, anchor: null, folds: {}, context: {}, collapsed: {}, dirs: {},
      ...(node !== null && worktreePath(node) === null && { ref: 'all' }) })
  }, [resetDirectories, update])

  const clearBranches = useCallback(() => {
    setBranches({ status: 'idle', list: [], truncated: false, error: null })
  }, [])

  const abortBranches = useCallback(() => {
    branchesControllerRef.current?.abort()
    branchesControllerRef.current = null
    loadingBranchesRef.current = false
  }, [])

  const getStashDetail = useCallback(({ repo, sha }: StashTarget) => {
    const reading = detailCacheRef.current.get(detailCacheKey(repo, stashNode(sha), stashRevision))
    return reading?.detail?.kind === 'stash' ? reading.detail.stash : undefined
  }, [stashRevision])
  const selectStashResult = useCallback((node: string | null) => {
    selectNode(node, node !== null)
    if (stashSha(node) !== null) pendingRevealRef.current = node
  }, [selectNode])
  const refreshMissingStash = useCallback((repo: string) => { refresh('stash-drop', repo) }, [refresh])

  // Revision commands target the selected repository. Only a single entry checkout supplies @.
  const workingCopy = status.data?.workingCopy
  const workingCopyId = workingCopy?.commitId
  const revisionMenus = visible && !allScope && !tiled && repositoryReady && commitBased && state.repo !== null
  const entryCheckout = revisionMenus && checkedPaths.length === 1 && checkedPaths[0] === state.repo
  const openingCheckout = entryCheckout && sessionScope === true && repoInfo.enclosing === true && !repoInfo.pendingGitMigration
  const entryHead = entryCheckout && status.status === 'ready'
    && !waitingForRepositories && settledStatusKey === statusKey && workingCopyId && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(workingCopyId)
    ? workingCopyId : null
  const newChangeHead = repoInfo?.capabilities?.newChange === true ? entryHead : null
  const revisionHead = repoInfo?.capabilities?.revisionOps === true ? entryHead : null
  const snapshotHead = workingCopy?.colocated === true ? entryHead : null
  const [review, setReview] = useState<CopyReview>(initial.settledStatusKey ? REOPENING : OPENING)
  const invalidateCopy = useCallback(() => setReview(PROMPT), [])
  const acceptCopy = (head: string) => {
    if (state.repo !== null) setReview({ kind: 'reviewed', repo: state.repo, head })
  }
  // A failed or pending read cannot establish that the conflicts were resolved.
  useEffect(() => {
    if (!conflicts || !entryHead || !workingCopy || notice?.domain !== 'change') return
    if (workingCopy.conflict === false) setNotice(null)
    else if (entryHead !== conflicts.head) {
      // A snapshot may leave fewer conflicts on the same change. Never reuse its old paths.
      const sameChange = conflicts.changeId === workingCopy.changeId
      setNotice(sameChange && workingCopy.conflict ? {
        ...notice, text: '', conflicts: { head: entryHead, changeId: conflicts.changeId },
      } : null)
    }
  }, [conflicts, notice, entryHead, setNotice, workingCopy])
  const nameRoot = revisionMenus && repoInfo.capabilities?.naming === true && checkedPaths.length ? state.repo : null
  const naming = useMemo(() => nameRoot ? { repo: nameRoot, selected: checkedPaths, head: entryHead } : null,
    [nameRoot, checkedPaths, entryHead])
  const changeTargets = naming !== null || (newChangeHead !== null && repoInfo?.capabilities?.changeTargets === true)
  function locateName(sha: string) {
    const index = rowIndex.get(sha)
    if (index === selectedRow) timelineControl.current?.revealSelection()
    pendingRevealRef.current = index === undefined ? sha : null
    activateTimelineNode(index === undefined || !currentHistory ? sha : rows[index].node)
  }
  const actions = useRepoActions({
    api,
    scopeId,
    historyBlocked: log.status === 'error' ? errorMessage(t, log.error)
      : currentHistory && log.status === 'ready' ? undefined : t('top.refreshing'),
    newChangeHead,
    revisionHead,
    snapshotHead,
    onSnapshotRecorded: acceptCopy,
    naming,
    locateName,
    pinReading: sha => {
      // A protected @ can move to a new child. Keep reading the exact old revision, with the same folds and anchor.
      if (selectedTree?.path === state.repo && detailNode === sha) update({ node: sha, nodeChosen: true })
    },
    selectChangedTarget: target => {
      selectNode(target, true)
      pendingRevealRef.current = target
    },
    followRevision: (focus, head) => {
      const repo = stateRef.current.repo
      if (!repo) return
      const node = focus === head ? worktreeNode(repo) : focus
      setOpened(null)
      resetReadingForNewHead(node)
      pendingRevealRef.current = node
    },
    repo: showCurrentHead || tileAnchorActions ? state.repo : null,
    stateRef,
    sessionRef,
    statusData: actionStatus.data,
    worktrees,
    capabilities: tileAnchorActions ? baseCapabilities : capabilities,
    commits,
    commitIndex,
    getStashDetail,
    selectStashResult,
    head: anchorHead,
    rootRef,
    onRestoreFocus: () => {
      if (!restoreNavFocusRef.current()) pendingReadyFocusRef.current = true
    },
    t,
    locale,
    refresh,
    batchConcurrency: repositories.batchConcurrency,
    onBatchMode: batchMode => { update({ batchMode }) },
    onFetched,
    onIndexChange: invalidateRepo,
    onWorktreeChange,
    resetReadingForNewHead,
    setNotice,
    clearBranches,
    abortBranches,
  })
  const { resetActionsUi } = actions
  // HEAD belongs to one worktree. A single sibling uses its own read-only API,
  // while a multi-selection keeps the repository entry as the log anchor.
  const operationRoot = checkedPaths.length === 1 ? checkedPaths[0] : state.repo
  const operationKind = !allScope && !tiled && operationRoot ? baseCapabilities?.operationHistory : undefined
  const operationKey = JSON.stringify([scopeId, state.repo, operationRoot, operationKind, graphRevision])
  const showingOperations = operations?.key === operationKey && !!operationKind
  useEffect(() => {
    if (operations && !showingOperations) setOperations(null)
  }, [operations, showingOperations])
  const openOperations = (search: string) => {
    if (!repositoryReady || actions.repoBusy || !operationKind) return
    pendingReadyFocusRef.current = false
    setOperations({ key: operationKey, search, refresh: 0 })
  }
  const gitRoot = repositoryReady && commitBased && repoInfo.vcs === 'jujutsu' && !allScope && !tiled
    && checkedPaths.length === 1 && !repositories.configError && (workingCopy?.colocated || status.error)
    ? checkedPaths[0] : null
  const gitKey = JSON.stringify([scopeId, state.repo, gitRoot, graphRevision, repositories.configRevision])
  const [gitPage, setGitPage] = useState<{
    key: string; mode: 'reading' | 'review' | 'confirming' | 'stale'; refresh: number
  } | null>(null)
  const gitSelection = useGitSelection(scopeId, state.repo, gitRoot, gitKey, visible && !gitPage, background.repositories + manual.repositories)
  const gitCurrent = gitSelection && gitPage?.key === gitKey ? gitPage : null
  const confirmingGit = gitPage?.mode === 'confirming' || gitPage?.mode === 'stale'
  const showingGitView = !!gitCurrent && !confirmingGit
  const snapshotOpen = actions.dialog?.domain === 'change' && actions.dialog.kind === 'snapshot'
  const openSnapshot = (trigger: HTMLButtonElement) => {
    pendingReadyFocusRef.current = false
    actions.openSnapshot(trigger)
  }
  useEffect(() => {
    if (gitPage && (confirmingGit ? !snapshotOpen : !gitCurrent)) setGitPage(null)
  }, [gitPage, gitCurrent, confirmingGit, snapshotOpen])
  const closeGitView = (gone: boolean) => {
    setGitPage(null)
    if (gone) setNotice({ domain: 'git-view', tone: 'error', text: t('gitView.gone') })
    advanceBackground(['repositories', 'working', 'history'])
    setFocusTick(value => value + 1)
  }
  const hasOpenDialog = showingGitView || showingOperations || actions.dialog !== null || manageCurrentRepositories
  const hasOpenOverlay = hasOpenDialog || actions.menu !== null

  // Consume one opening, even if it lands in Git or a read-only selection.
  // Returning from those views and background reads must never arm another write.
  const { snapshotOnOpen } = actions
  useLayoutEffect(() => {
    if (!visible || sessionRef.current !== scopeId) {
      if (review !== REOPENING) setReview(REOPENING)
      return
    }
    if (review.kind !== 'opening' && review.kind !== 'checking') return
    // A revision menu can stay open while the inspection completes.
    if (gitPage || hasOpenDialog || graphRevision || !sessionScope) return setReview(PROMPT)
    if (review.kind === 'checking') {
      if (!openingCheckout || state.repo !== review.repo || workingCopyId !== review.head
        || repositories.configRevision !== review.config || repositories.configError) setReview(PROMPT)
      return
    }
    if (settledRepositoriesKey !== repositoriesKey || repositories.status === 'loading') return
    if (!openingCheckout || !state.repo || repositories.configError || repositories.error) return setReview(PROMPT)
    // A terminal may have moved @ while the panel was hidden. Never authorize
    // an opening snapshot against a cached working copy or discovery result.
    if (review.cached && workingCopy?.colocated) {
      setReview(OPENING)
      advanceBackground(['repositories', 'working', 'history'])
      return
    }
    if (settledStatusKey !== statusKey) return
    if (!snapshotHead || actions.repoBusy) return setReview(PROMPT)
    setReview({ kind: 'checking', repo: state.repo, head: snapshotHead, config: repositories.configRevision })
  })
  useEffect(() => {
    if (review.kind !== 'checking') return
    const controller = new AbortController()
    const { repo, head } = review
    void snapshotOnOpen(repo, head, controller.signal).then(({ result, submitted }) => {
      if (controller.signal.aborted) return
      if (!result.started) return setReview({ kind: 'blocked', repo, head, error: { code: 'busy' }, submitted })
      if (!result.ok) return setReview({ kind: 'blocked', repo, head, error: result.error, submitted })
      setReview(result.value ? { kind: 'reviewed', repo, head: result.value } : PROMPT)
    })
    return () => controller.abort()
  }, [review, snapshotOnOpen])

  // The timeline hands over its structural row and anchor types; the actions
  // controller holds the same objects as the panel's rows.
  const openChangeActions = (sha: string, point: MenuPoint, element: HTMLElement | null) => {
    pendingReadyFocusRef.current = false
    actions.openChangeActions(sha, point, element)
  }
  const timelineChangeActions: CommitActionsHandler | undefined = revisionMenus
    ? (commit, point, anchor) => openChangeActions(commit.sha, point, anchor as HTMLElement | null) : undefined
  const timelineRefActions: RefActionsHandler | undefined = changeTargets ? (reference, event, anchor) => {
    if (reference.kind !== 'bookmark' && reference.kind !== 'tag' && reference.kind !== 'remote') return
    event.preventDefault()
    event.stopPropagation()
    if (!naming) {
      if (reference.kind === 'remote' || reference.remote || reference.conflict) return
      // Before the name browser is available, a badge also locates its attached revision.
      if (detailNode !== reference.sha) selectNode(reference.sha, true)
    }
    pendingReadyFocusRef.current = false
    actions.openChangeActions(reference.sha, event, anchor as HTMLElement | null, { ...reference, kind: reference.kind })
  } : capabilities?.branchOps === true || capabilities?.tagOps === true
    ? (reference, event, anchor) => { actions.onRefActions(reference, event, anchor as unknown as HTMLElement | null) } : undefined
  const timelineCommitActions: CommitActionsHandler | undefined = capabilities?.commitOps === true
    ? (commit, point, anchor) => { actions.openCommitActions(commit as unknown as CommitNode, point, anchor as unknown as HTMLElement | null) }
    : undefined
  const timelineStashActions: StashActionsHandler | undefined = capabilities?.stashOps === true && showCurrentHead && state.repo !== null
    ? (stash, point, anchor) => {
      actions.openStashActions({ ...stash, repo: state.repo! }, point, anchor as HTMLElement | null)
    }
    : undefined

  const closeRepositoryManagement = () => {
    if (repositoryManagement !== null) repositoryManagement.restoreFocus()
    setRepositoryManagement(null)
  }

  // Snapshot live focus ownership before reconciliation so layout recovery sees
  // when a render unmounted the currently focused stop.
  const activeDuringRender = typeof document === 'undefined' ? null : document.activeElement
  if (rootRef.current !== null && activeDuringRender !== null && rootRef.current.contains(activeDuringRender)) {
    panelOwnsFocusRef.current = true
    if (!pendingRestoreFocusRef.current && !pendingDetailFocusRef.current) {
      const activeZone = zoneOf(activeDuringRender, rootRef.current)
      if (activeZone !== null) navZoneRef.current = activeZone
    }
  }

  /** Select newly created paths once the refreshed catalog can read them. */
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

  /** Drop repository-scoped read state, caches, and in-flight sub-requests. */
  const clearRepoReadState = useCallback((keepSharedCaches = false) => {
    setStatuses({})
    setLog(idleLog())
    logKeyRef.current = ''
    pageControllerRef.current?.abort()
    pageControllerRef.current = null
    // Another repository's step was not chosen yet: read its history.
    setReading(previous => (previous === 'step' ? 'history' : previous))
    resetDirectories()
    if (!keepSharedCaches) {
      diffCacheRef.current.clear()
      detailCacheRef.current.clear()
    }
    abortBranches()
    clearBranches()
    resetActionsUi()
  }, [abortBranches, clearBranches, resetActionsUi, resetDirectories])

  /** Persist one completed status map into the shared workspace cache. */
  const cacheStatuses = useCallback((repo: string, pathsKey: string, map: StatusMap) => {
    if (workspaceEntryRef.current === null || cacheRef.current === undefined) return
    cacheRef.current.saveRepo(workspaceEntryRef.current, repo, {
      statuses: map,
      statusPathsKey: pathsKey,
      statusSettledAt: cacheRef.current.now(),
    })
  }, [])

  /** A repository can be left through the list or through a handoff from another view. */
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
  }, [])

  /** Hydrate cached status and history for a repository entering view. */
  const hydrateRepoReadState = useCallback((nextState: PanelState, entry: RepositoryInfo | null) => {
    const cacheEntry = workspaceEntryRef.current
    const repoPath = entry?.path ?? null
    const savedRepo = repoPath === null ? undefined : cacheEntry?.repos.get(repoPath)
    if (cacheEntry === null || savedRepo === undefined || entry === null || repoPath === null) return
    const fetchRevision = fetchUpdatesRef.current.get(repoPath) ?? 0
    const keys = computeReadKeys(scopeId, nextState, entry, manualRef.current, backgroundRef.current, 0, fetchRevision)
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

  /** Remember one repository's selection and restore the next one's. */
  const switchRepo = useCallback((entry: RepositoryInfo | null, node?: string) => {
    const nextRepo = entry?.path ?? null
    const nextCapabilities = entry?.capabilities
    pendingDetailFocusRef.current = false
    navZoneRef.current = 'timeline'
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
    if (!isTiled(current)) setNotice(null, nextRepo)
    anchorRef.current = reading?.anchor ?? null
    setOpened(null)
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
      // The file tree belongs to the repository, whichever node opens.
      treeDirs: saved?.treeDirs ?? [],
      ref,
    }
    hydrateRepoReadState({ ...current, ...patch }, entry)
    update(patch)
  }, [clearRepoReadState, hydrateRepoReadState, persisted, rememberRepository, selectDiscoveredWorktrees, setNotice, update])

  /** Change only the timeline within the current repository. */
  const toggleCheckedWorktree = (path: string) => {
    const current = stateRef.current
    const next = toggleWorktree(worktrees, current.worktrees, path)
    if (samePaths(next, checkedPaths)) return
    abortBranches()
    clearBranches()
    resetActionsUi()
    setNotice(null)
    if (current.ref !== 'all' && worktreePath(current.node) === null
      && current.node !== null && current.node !== WORKTREE && current.node !== WORKING_COPY) {
      selectNode(worktreeNode(next[0]), false)
    }
    update({ worktrees: next })
  }


  // Overview column and tiled layout -------------------------------------------
  const overviewControl = useRef<OverviewControl | null>(null)
  const overviewFocusRequestRef = useRef<{ from: Element | null } | null>(null)
  const tiledControl = useRef<TiledControl | null>(null)
  const [tileTraversal, setTileTraversal] = useState<TileTraversal>(NO_TRAVERSAL)
  const [pointerRequestTick, setPointerRequestTick] = useState(0)
  const pendingPointerActionRef = useRef<{ scopeId: string; request: PointerActionRequest } | null>(null)
  const pendingRefs = useRef<{ scopeId: string; path: string; element: HTMLElement; tags?: readonly SkeletonTag[] } | null>(null)
  const pendingRevealRef = useRef<string | null>(null)
  const fullscreenRequestedRef = useRef(false)
  const motionRef = useRef<TileTransition | null>(null)
  const tileTransition = motionRef.current
  const presentationRef = useRef(presentation)
  presentationRef.current = presentation
  const widthRef = useRef(width)
  widthRef.current = width

  const activity = useActivity(api, {
    active: allScope && !tiled && visible && repositories.status === 'ready' && repositories.list.length >= 2
      && sessionRef.current === scopeId,
    revalidateKey: JSON.stringify([background.history, background.repositories, background.activity]),
    cached: workspaceEntryRef.current?.activity ?? null,
    onCache: answer => {
      if (workspaceEntryRef.current !== null && cacheRef.current !== undefined) {
        cacheRef.current.saveActivity(workspaceEntryRef.current, answer)
      }
    },
  })
  const activityBusy = activity.status === 'loading' || activity.loadingMore
  const activityRepos = useMemo(() => activityRepositories(repositories.list, repositories.cwd), [repositories.list, repositories.cwd])
  const activityEntries = useMemo(() => activity.entries.filter(entry => activityRepos.has(entry.repo)), [activity.entries, activityRepos])
  const activityModel = useMemo(() => buildActivity(activityEntries, new Set(state.activityExpanded), [...activityRepos.keys()]),
    [activityEntries, activityRepos, state.activityExpanded])
  const activityIndex = activitySelection(activityModel, state.activitySelected, state.activityEntry)
  const activityRow = activityModel.rows[activityIndex]
  const selectedActivity = allScope && activityRow !== undefined && activityRow.kind !== 'day' ? activityRow : null
  const activityRepo = selectedActivity === null ? undefined : activityRepos.get(selectedActivity.entry.repo)

  const refreshPanel = () => {
    if (showingGitView || confirmingGit) {
      if (showingGitView) setGitPage(current => current && { ...current, refresh: current.refresh + 1 })
      return
    }
    if (showingOperations) {
      setOperations(current => current && { ...current, refresh: current.refresh + 1 })
      return
    }
    if (allScope) {
      // Discovery and activity are both read-only. The one-repository manual
      // refresh can snapshot Jujutsu and resets its reading state.
      refresh('repositories')
      if (!tiled) {
        activityDiffCache.current.clear()
        activityDetailCache.current.clear()
        activity.refresh('reset')
      }
    } else refresh('refresh', state.repo, conflicts !== undefined)
  }
  const refreshPanelRef = useRef(refreshPanel)
  refreshPanelRef.current = refreshPanel
  const lastManual = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!visible || hostRefresh?.reason !== 'manual' || hostRefresh.revision === lastManual.current) return
    lastManual.current = hostRefresh.revision
    refreshPanelRef.current()
  }, [hostRefresh, visible])

  useEffect(() => {
    if (!allScope || activity.status !== 'ready') return
    const key = selectedActivity?.key ?? null
    const identity = selectedActivity === null ? null : entryKey(selectedActivity.entry)
    if (state.activitySelected !== key || state.activityEntry !== identity) {
      update({ activitySelected: key, activityEntry: identity })
    }
  }, [activity.status, allScope, selectedActivity, state.activityEntry, state.activitySelected, update])

  // Only hand off the selected paths once this exact status read has settled.
  // A failed read can still display an old detail, never use it as a new count.
  const checkoutStatuses = useMemo(() => {
    if (repoInfo?.vcs !== 'git') return []
    if (!repositoryReady || settledStatusKey !== statusKey) return null
    const results: StatusData[] = []
    for (const path of parseJson<string[]>(changedPathsKey)) {
      const result = statuses[path]
      if (result?.status !== 'ready' || !result.data?.checkout || result.data.repo?.path !== path) return []
      results.push(result.data)
    }
    return results
  }, [repoInfo?.vcs, repositoryReady, settledStatusKey, statusKey, changedPathsKey, statuses])
  const overviewData = useOverview(api, {
    active: reposShown && !waitingForSnapshots && !showingGitView,
    reloadKey: JSON.stringify([scopeId, manual.repositories, background.repositories, manual.history, overviewWriteRevision]),
    repo: state.repo,
    repoKey: JSON.stringify([state.repo, background.history]),
    workingKey: JSON.stringify([background.working, editRevision]),
    checkoutStatuses,
    fresh: refreshing === 'refresh' || refreshing === 'repositories',
    repoUpdates: overviewUpdates,
    cached: workspaceEntryRef.current?.overview ?? null,
    onCache: (data, covered) => {
      const entry = workspaceEntryRef.current
      if (!entry) return
      entry.overview = data
      for (const [path, revision] of covered) {
        if (entry.pendingOverview.get(path) === revision) entry.pendingOverview.delete(path)
      }
    },
  })
  const overviewCwd = repositories.cwd ?? overviewData.cwd ?? null
  const overviewViews = useMemo(
    () => [...overviewData.repositories.values()].map(repository => repositoryView(repository, overviewCwd)),
    [overviewCwd, overviewData.repositories],
  )
  const viewByPath = useMemo(() => new Map(overviewViews.map(view => [view.path, view])), [overviewViews])

  const tilePathsKey = JSON.stringify(repositories.list.map(entry => entry.path))
  const tilePaths = useMemo(() => parseJson<string[]>(tilePathsKey), [tilePathsKey])
  const tileHistories = useTileHistories(
    api,
    tilePaths,
    tiled && reposShown,
    JSON.stringify([scopeId, manual.history, background.repositories, overviewWriteRevision, allScope ? manual.repositories : null]),
    waitingForSnapshots,
    fetchUpdates,
    {
      cached: workspaceEntryRef.current?.tileHistories ?? null,
      currentRepo: state.repo,
      repoKey: String(background.history),
      onCache: map => {
        if (workspaceEntryRef.current !== null) workspaceEntryRef.current.tileHistories = map
      },
    },
  )
  const skeletons = useMemo(() => {
    const result = new Map<string, ReturnType<typeof buildSkeleton>>()
    for (const [path, history] of tileHistories) {
      const view = viewByPath.get(path)
      if (view === undefined || history.status !== 'ready') continue
      const tags = history.commits.flatMap(commit => (commit.refs ?? [])
        .filter(reference => reference.kind === 'tag').map(reference => ({ name: reference.name, sha: commit.sha })))
      result.set(path, buildSkeleton(history.commits, view.pointers, tags))
    }
    return result
  }, [tileHistories, viewByPath])
  const tileColumns = useMemo<TileColumn[]>(() => orderTiles(
    repositories.list, viewByPath, state.reposOrder,
  ).map(entry => ({
    entry,
    view: viewByPath.get(entry.path) ?? null,
    skeleton: skeletons.get(entry.path) ?? null,
    history: historyOf(tileHistories, entry.path),
  })), [repositories.list, skeletons, state.reposOrder, tileHistories, viewByPath])
  const tileCounts = useMemo(
    () => filterCounts(tileColumns.flatMap(column => column.view === null ? [] : [column.view])),
    [tileColumns],
  )
  const orderedTilePointers = useMemo(
    () => tileColumns.flatMap(column => column.view === null ? [] : [{ repo: column.entry.path, pointers: columnOrder(column.skeleton, column.view) }]),
    [tileColumns],
  )
  const tileHits = useMemo(
    () => tileTraversal.filter === null ? [] : traversal(orderedTilePointers, tileTraversal.filter),
    [orderedTilePointers, tileTraversal.filter],
  )

  // The pointer the timeline's selection names, marked in the overview.
  const pointerRepo = allScope ? selectedActivity?.entry.repo ?? null : state.repo
  const pointerNode = allScope ? (selectedActivity === null ? null : activityNode(selectedActivity.entry)) : state.node
  const selectedPointer = selectedPointerId(pointerRepo === null ? undefined : viewByPath.get(pointerRepo), pointerNode)

  /** Ask the Sidebar for its fullscreen presentation when the panel is narrower than `needed`. */
  const requestRoom = useCallback((needed: number) => {
    const current = presentationRef.current
    if (current === undefined || current.fullscreen || current.floating || widthRef.current >= needed) return
    if (current.toggleFullscreen(rootRef.current)) fullscreenRequestedRef.current = true
  }, [])
  /** Give back the fullscreen presentation this panel asked for. */
  const releaseRoom = useCallback(() => {
    if (!fullscreenRequestedRef.current) return
    fullscreenRequestedRef.current = false
    const current = presentationRef.current
    if (current?.fullscreen === true) current.toggleFullscreen(rootRef.current)
  }, [])
  const measured = width > 0
  useEffect(() => {
    if (!visible || !measured) return
    if (tiled) requestRoom(TILE_ROOM)
    else releaseRoom()
  }, [measured, releaseRoom, requestRoom, tiled, visible])

  /**
   * Tile the repositories or return them to the list, recording the boxes that
   * will be gone after the render. Tiling folds History beside an open
   * Repositories column; leaving the tiles unfolds History.
   */
  const setTiled = useCallback((on: boolean) => {
    const current = stateRef.current
    if (isTiled(current) === on) return
    const root = rootRef.current
    clearMotionGhosts(root)
    const animate = typeof root?.animate === 'function' && !reducedMotion()
    if (on) {
      const sources = (animate ? overviewControl.current?.repositoryRects() : undefined) ?? new Map()
      if (animate) {
        const sidebar = root?.querySelector<HTMLElement>('.vcs-sidebar')
        if (current.timelineScope === 'all') fadeOutInPlace(root, sidebar ?? null, 0)
        else if (current.repo !== null && sidebar != null) sources.set(current.repo, sidebar.getBoundingClientRect())
        fadeOutInPlace(root, root?.querySelector<HTMLElement>('.vcs-content') ?? null, current.timelineScope === 'all' ? 0 : undefined)
      }
      motionRef.current = { into: 'tile', sources }
      update(tilePatch(true))
      setReading('repos')
    } else {
      const boxes = animate ? tiledControl.current?.columnRects() : undefined
      motionRef.current = { into: 'timeline', tiles: boxes === undefined ? [] : copyTiles(root, boxes) }
      setTileTraversal(NO_TRAVERSAL)
      update(tilePatch(false))
      setReading('history')
    }
  }, [update])
  useLayoutEffect(() => {
    if (tileTransition === null || (tileTransition.into === 'tile') !== tiled) return
    motionRef.current = null
    const root = rootRef.current
    if (tileTransition.into === 'tile') {
      enterTiles(root, tileTransition.sources)
      // The timeline or overview that held focus is gone; the columns take it.
      if (panelOwnsFocusRef.current) tiledControl.current?.focus()
    } else {
      leaveTiles(root, tileTransition.tiles, allScope ? null : state.repo, overviewControl.current?.repositoryRects() ?? new Map())
      slideIn(root?.querySelector<HTMLElement>('.vcs-content') ?? null, allScope ? 0 : undefined)
      if (panelOwnsFocusRef.current && overviewFocusRequestRef.current === null) {
        navZoneRef.current = 'timeline'
        pendingReadyFocusRef.current = true
        if (!restoreNavFocus()) rootRef.current?.focus({ preventScroll: true })
      }
    }
  })

  /** Unfold a column, if the user folded it, and read it: the layout menu, `←`, or the overview shortcut. */
  const openColumn = useCallback((id: ColumnId) => {
    const current = stateRef.current
    if (id === 'repos') {
      overviewFocusRequestRef.current = { from: rootRef.current?.ownerDocument.activeElement ?? null }
      if (current.reposFolded !== false) update({ reposFolded: false })
    } else if (id === 'history') {
      if (isTiled(current)) setTiled(false)
      else if (current.historyFolded) update({ historyFolded: false })
      navZoneRef.current = 'timeline'
      panelOwnsFocusRef.current = true
      pendingRestoreFocusRef.current = true
    }
    setReading(id)
  }, [setTiled, update])

  /** The overview shortcut: fold Repositories while it shows, else unfold it. */
  const toggleRepos = useCallback(() => {
    if (!layoutRef.current.reposShown) {
      openColumn('repos')
      return
    }
    update({ reposFolded: true })
    setReading(previous => (previous === 'repos' ? 'history' : previous))
    navZoneRef.current = 'timeline'
    if (panelOwnsFocusRef.current) pendingRestoreFocusRef.current = true
  }, [openColumn, update])

  /**
   * Apply a layout from the layout menu. Tiling and returning the tiles to the
   * list keep their motion; the reading moves to the first column the layout
   * opens, and that column takes focus. Choosing the current layout again
   * reads its first column, which a narrow panel may have scrolled past.
   */
  const chooseLayout = useCallback((next: PanelLayout) => {
    const from = panelLayout(stateRef.current)
    if (next === 'tiles') {
      setTiled(true)
      return
    }
    const first = LAYOUT_COLUMNS[next][0]
    // Leaving the tiles for a list brings the timeline back with the tiles' motion and reads it, as `T` does.
    const untile = from === 'tiles' && first !== 'step'
    if (untile) setTiled(false)
    else if (from === 'tiles') setTileTraversal(NO_TRAVERSAL)
    update(LAYOUT_FOLDS[next])
    if (untile) return
    if (first !== 'step') openColumn(first)
    else {
      setReading('step')
      navZoneRef.current = 'tree'
      if (panelOwnsFocusRef.current) pendingRestoreFocusRef.current = true
    }
  }, [openColumn, setTiled, update])

  /** A choice in Repositories moves the reading to History, with focus there for the keyboard. */
  const finishOverviewChoice = useCallback((keyboard: boolean, toTimeline: boolean) => {
    if (toTimeline || keyboard) {
      navZoneRef.current = 'timeline'
      pendingDetailFocusRef.current = false
    }
    setReading('history')
    if (keyboard) {
      // Hand focus to the timeline now, and to the selected row once it is read.
      panelOwnsFocusRef.current = true
      pendingRestoreFocusRef.current = true
      pendingReadyFocusRef.current = true
    }
    if (keyboard) setFocusTick(value => value + 1)
  }, [])

  /** Reveal any node in its repository, extending the loaded history if necessary. */
  const revealInRepository = useCallback((repo: string, node: string, keyboard: boolean, occupant?: string) => {
    const entry = repositories.list.find(item => item.path === repo)
    if (entry === undefined || (stashSha(node) !== null && entry.capabilities.stashOps !== true)) return
    if (stateRef.current.repo !== entry.path) switchRepo(entry, node)
    else selectNode(node, true)
    const worktree = worktreePath(node) !== null
    update({ timelineScope: 'repository', ...(!worktree && { ref: 'all' }) })
    if (occupant !== undefined) {
      setState(previous => {
        const catalog = repositoryWorktrees(entry)
        if (!catalog.some(tree => tree.path === occupant)) return previous
        const checked = checkedWorktrees(catalog, previous.worktrees).map(tree => tree.path)
        return checked.includes(occupant) ? previous : { ...previous, worktrees: [...checked, occupant] }
      })
    }
    pendingRevealRef.current = worktree ? null : node
    finishOverviewChoice(keyboard, true)
  }, [finishOverviewChoice, repositories.list, selectNode, switchRepo, update])

  const consumeTurnNavigation = useCallback(() => {
    if (turnGraph?.scopeId !== scopeId || turnGraph.revision === 0
      || (consumedGraph.current?.scopeId === scopeId && consumedGraph.current.revision === turnGraph.revision)) return false
    consumedGraph.current = turnGraph
    turnGraph.onConsumed?.()
    return true
  }, [scopeId, turnGraph])

  /**
   * An explicit choice overrides a turn navigation still waiting for discovery.
   * The list's filters stay, the turn's included, until the user changes them.
   */
  const cancelTurnNavigation = useCallback(() => {
    consumeTurnNavigation()
    setTurnGraphUnavailable(false)
  }, [consumeTurnNavigation])

  const revealPointer = useCallback((pointer: PointerView, keyboard: boolean) => {
    cancelTurnNavigation()
    const target = pointerTarget(pointer)
    const node = 'worktree' in target ? worktreeNode(target.worktree) : 'stash' in target ? target.stash : target.commit
    revealInRepository(pointer.repo, node, keyboard, pointer.occupant?.path)
  }, [cancelTurnNavigation, revealInRepository])

  const revealActivity = useCallback((entry: ActivityEntry, keyboard: boolean) => {
    cancelTurnNavigation()
    revealInRepository(entry.repo, activityNode(entry), keyboard)
  }, [cancelTurnNavigation, revealInRepository])

  const selectOverviewRepository = useCallback((path: string, keyboard: boolean) => {
    const entry = repositories.list.find(item => item.path === path)
    if (entry === undefined) return
    const fromAll = stateRef.current.timelineScope === 'all'
    if (stateRef.current.repo !== path) switchRepo(entry)
    if (fromAll) update({ timelineScope: 'repository' })
    finishOverviewChoice(keyboard, fromAll || turnFilter)
    cancelTurnNavigation()
  }, [cancelTurnNavigation, finishOverviewChoice, repositories.list, switchRepo, turnFilter, update])

  const selectAllRepositories = useCallback((keyboard: boolean) => {
    if (repositories.list.length < 2) return
    const switching = stateRef.current.timelineScope !== 'all'
    pendingRevealRef.current = null
    if (switching) update({ timelineScope: 'all' })
    finishOverviewChoice(keyboard, switching)
    cancelTurnNavigation()
  }, [cancelTurnNavigation, finishOverviewChoice, repositories.list.length, update])

  /** Both menu and direct actions first bring the pointer's repository into scope. */
  const requestPointerAction = useCallback((request: PointerActionRequest) => {
    const { pointer } = request
    const entry = repositories.list.find(item => item.path === pointer.repo)
    if (entry === undefined || (pointer.kind === 'stash' && entry.capabilities.stashOps !== true)) return
    pendingPointerActionRef.current = null
    // Opening actions is not navigation: keep the drawer and its opener visible.
    pendingRefs.current = null
    if (stateRef.current.repo !== pointer.repo) switchRepo(entry)
    if (!isTiled(stateRef.current) && stateRef.current.timelineScope === 'all') update({ timelineScope: 'repository' })
    pendingPointerActionRef.current = { scopeId, request }
    setPointerRequestTick(value => value + 1)
  }, [repositories.list, scopeId, switchRepo, update])

  const openPointerActions = useCallback((pointer: PointerView, point: MenuPoint, element: HTMLElement | null) => {
    requestPointerAction({ kind: 'menu', pointer, point: { clientX: point.clientX, clientY: point.clientY }, element })
  }, [requestPointerAction])

  const browseRepositoryRefs = useCallback((path: string, element: HTMLElement, tags?: readonly SkeletonTag[]) => {
    const entry = repositories.list.find(item => item.path === path)
    if (!entry?.capabilities.branchOps) return
    pendingPointerActionRef.current = null
    if (stateRef.current.repo !== path) switchRepo(entry)
    if (!isTiled(stateRef.current) && stateRef.current.timelineScope === 'all') update({ timelineScope: 'repository' })
    pendingRefs.current = { scopeId, path, element, tags }
    setPointerRequestTick(value => value + 1)
  }, [repositories.list, scopeId, switchRepo, update])

  /** Step to the next or previous pointer of one state; a spine holding it opens. */
  const stepTraversal = useCallback((filter: FilterId, direction: 1 | -1) => {
    const hits = traversal(orderedTilePointers, filter)
    if (hits.length === 0) return
    const index = tileTraversal.filter === filter ? stepIndex(hits.length, tileTraversal.index, direction) : direction > 0 ? 0 : hits.length - 1
    const hit = hits[index]
    setTileTraversal({ filter, index, focus: hit.id })
    if (viewByPath.get(hit.repo)?.quiet === true && !stateRef.current.tileExpanded.includes(hit.repo)) {
      update({ tileExpanded: [...stateRef.current.tileExpanded, hit.repo] })
    }
  }, [orderedTilePointers, tileTraversal.filter, tileTraversal.index, update, viewByPath])

  const focusTilePointer = useCallback((id: string | null) => {
    setTileTraversal(previous => {
      const index = previous.filter === null ? -1 : tileHits.findIndex(hit => hit.id === id)
      return { filter: previous.filter, index: index >= 0 ? index : Math.min(previous.index, tileHits.length - 1), focus: id }
    })
  }, [tileHits])

  /** Leave the tiled layout and read a pointer, or a repository, in the stacked timeline. */
  const openFromTile = useCallback((path: string, pointer: PointerView | null) => {
    setTiled(false)
    if (pointer !== null) revealPointer(pointer, true)
    else selectOverviewRepository(path, true)
  }, [revealPointer, selectOverviewRepository, setTiled])

  // A traversal step brings its chip into view once the columns rendered it.
  useEffect(() => {
    if (!tiled || tileTraversal.focus === null) return
    tiledControl.current?.reveal(tileTraversal.focus)
  }, [tiled, tileTraversal.focus, tileTraversal.index])

  // The application shortcuts and host tab refresh binding.
  useEffect(() => onPanelCommand(scopeId, command => {
    if (command !== 'refresh') setGitPage(current => current?.mode === 'reading' || current?.mode === 'review' ? null : current)
    if (command === 'overview') toggleRepos()
    else if (command === 'refresh') refreshPanelRef.current()
    else setTiled(!isTiled(stateRef.current))
  }), [scopeId, setTiled, toggleRepos])

  // Expose live reading state for cross-view handoff and accept incoming handoffs.
  useEffect(() => registerReadingReader(scopeId, () => extractReadingSnapshot(persisted())), [persisted, scopeId])
  useEffect(() => onReadingHandoff(scopeId, ({ snapshot, preserveTiled }) => {
    setGitPage(current => current?.mode === 'reading' || current?.mode === 'review' ? null : current)
    const current = persisted()
    const next = applyReadingSnapshot(current, snapshot, { preserveTiled })
    const repoChanged = current.repo !== next.repo
    const nodeChanged = current.node !== next.node
    const discovered = repositoriesRef.current
    if (repoChanged) {
      rememberRepository(current)
      clearRepoReadState(workspaceEntryRef.current !== null)
      if (discovered.status === 'ready') {
        hydrateRepoReadState(next, discovered.list.find(item => item.path === next.repo) ?? null)
      }
      if (!isTiled(next)) setNotice(null, next.repo)
    } else if (nodeChanged) {
      resetDirectories()
    }
    anchorRef.current = next.anchor
    timelineScrollRef.current = next.timelineScroll
    overviewScrollRef.current = next.overviewScroll
    activityScrollRef.current = next.activityScroll
    pendingRevealRef.current = pendingRevealNode(snapshot)
    cancelTurnNavigation()
    // A warm handoff can name the same node but a different reading position.
    // Change the key with the snapshot. A separate render would restore the
    // previous node's cursor before the new snapshot reached the tree.
    setOpened(null)
    handoff.current += 1
    setState(next)
    saveState(scopeId, next)
    if (discovered.status === 'ready') {
      if (next.repo !== null && !discovered.list.some(item => item.path === next.repo)) {
        advanceBackground(['repositories'])
      } else if (next.timelineScope === 'all' && discovered.list.length < 2) {
        advanceBackground(['repositories'])
      }
    }
    pendingReadyFocusRef.current = true
  }), [
    advanceBackground, cancelTurnNavigation, clearRepoReadState, hydrateRepoReadState, persisted, rememberRepository,
    resetDirectories, scopeId, setNotice,
  ])

  // The persisted range belongs to one backend; a Jujutsu selection must not
  // start on `HEAD`, and a Git selection must not start on `@`.
  useEffect(() => {
    if (capabilities === null) return
    const ranges = Array.isArray(capabilities.ranges) ? capabilities.ranges : []
    if (ranges.length === 0 || ranges.some(range => range.value === state.ref)) return
    update({ ref: capabilities.defaultRange ?? ranges[0].value })
  }, [capabilities, state.ref, update])

  const lastDiscoveryScope = useRef<string | null>(initial.discoveryScope)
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
      const list: RepositoryInfo[] = Array.isArray(answer?.repositories) ? answer.repositories : []
      // A first listing with a choice to make starts where the choice is.
      if (stateRef.current.reposFolded === null && list.length >= 2) setReading('repos')
      setState(previous => resolveReposDefault({
        ...previous, timelineScope: resolveTimelineScope(previous.timelineScope, list.length),
      }, list.length))
      const nextListing: RepositoryListingState = {
        status: 'ready', list, truncation: parseDiscoveryTruncation(answer?.truncation),
        unlistedHint: Array.isArray(answer?.unlistedHint) ? answer.unlistedHint.filter((d): d is string => typeof d === 'string' && d !== '') : [],
        worktreesTruncated: answer?.worktreesTruncated === true,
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
        // The same path now reads through another backend: drop the old
        // backend's selection, folds, and caches instead of reusing them.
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
  }, [api, graphRevision, repositoriesKey, repositoriesScope, scopeId, selectDiscoveredWorktrees, settledRepositoriesKey, sharedRead, switchRepo, update])

  const lastStatusScope = useRef<string | null>(initial.statusScope)
  // Only a manual refresh can snapshot a pure Jujutsu workspace. Classify each
  // path separately in mixed selections. The host rechecks the live checkout.
  useEffect(() => {
    if (!repositoryReady || waitingForRepositories) return undefined
    if (lastStatusScope.current === statusScope && settledStatusKey === statusKey) return undefined
    const controller = new AbortController()
    const foreground = lastStatusScope.current !== statusScope
    const paths = parseJson<string[]>(foreground ? statusReadPathsKey : changedPathsKey)
    // When a previous read could not identify a unique operation, first read
    // back the resolved state. Subsequent pure-workspace refreshes snapshot again.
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
  }, [api, background.working, cacheStatuses, changedPathsKey, manual.working, repositoryReady, settledStatusKey, sharedRead, siblingApi, snapshots, state.repo, statusKey, statusReadPathsKey, statusScope, waitingForRepositories])

  useEffect(() => {
    if (!repositoryReady || detailInteracting || allScope) return
    const current = stateRef.current
    const node = preferredViewNode(current, viewChoices(treeViews), status.data, commitBased)
    if (node !== null && node !== current.node) {
      selectNode(node, current.nodeChosen && (current.node === WORKTREE || current.node === WORKING_COPY))
    }
  }, [allScope, commitBased, detailInteracting, repositoryReady, selectNode, status.data, treeViews])

  // Keep an all-range timeline in place when only its working states change.
  useEffect(() => {
    pageControllerRef.current?.abort()
    pageControllerRef.current = null
  }, [historyKey])
  const mountedHistoryScopeRef = useRef(historyScope)
  useEffect(() => {
    if (mountedHistoryScopeRef.current === historyScope) return
    mountedHistoryScopeRef.current = historyScope
    setLog(idleLog())
    logKeyRef.current = ''
  }, [historyScope])

  useEffect(() => () => {
    pageControllerRef.current?.abort()
    branchesControllerRef.current?.abort()
    abortDirectoryRequests()
  }, [abortDirectoryRequests])

  const lastHistoryScope = useRef<string | null>(initial.historyReadScope)
  const loadedHistoryLength = useRef(initial.log.commits.length)
  loadedHistoryLength.current = log.commits.length
  const validHistoryRange = baseCapabilities === null || !Array.isArray(baseCapabilities.ranges)
    || baseCapabilities.ranges.some(range => range.value === state.ref)
  // A background history read keeps the previous graph usable and replaces all
  // loaded pages together, so readers beyond the first page keep their place.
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
        const query = { ref: state.ref, worktrees: historyWorktrees, skip: boundary === undefined ? 0 : commits.length - 1, limit }
        const page = await sharedRead(JSON.stringify(['log', repoRoot, query]), signal, shared => api.log(repoRoot, query, shared))
        if (signal.aborted) return
        const heads: WorktreeHeadRow[] | null = Array.isArray(page?.worktreeHeads) ? page.worktreeHeads : null
        const rows: CommitNode[] = Array.isArray(page?.commits) ? page.commits : []
        if (boundary === undefined) {
          worktreeHeads = heads
          stashes = Array.isArray(page?.stashes) ? page.stashes : []
          stashesTruncated = page?.stashesTruncated === true
        }
        else if (rows[0]?.sha !== boundary.sha || JSON.stringify(heads) !== JSON.stringify(worktreeHeads)) {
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
    // A blur or write during discovery remains dirty even if the response arrives later.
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
  }, [])

  const currentGitRepo = repositoryReady && !allScope && repoInfo.vcs === 'git' ? state.repo : null
  const onWatchReconnect = useAutoFetch({
    api,
    visible: visible && !showingGitView && sessionRef.current === scopeId,
    current: currentGitRepo,
    currentBusy: showingOperations || actions.repoBusy || refreshing !== null,
    repositories: repositories.status === 'ready' ? repositories.list : null,
    layout: !reposShown ? null : tiled ? 'tiled' : 'overview',
    layoutReady: measured,
    openingDelay: reducedMotion() ? 0 : LAYOUT_MOTION_MS,
    rootRef,
    isRepoWriting: actions.isRepoWriting,
    onFetched,
  })
  useVcsWatch({
    api,
    repo: repositoryReady ? state.repo : null,
    vcs: repositoryReady ? repoInfo?.vcs ?? null : null,
    pathsKey: repositoryReady ? statusReadPathsKey : '[]',
    refresh: hostRefresh,
    visible: visible && !showingGitView && settledRepositoriesKey !== null && sessionRef.current === scopeId,
    blocked: actions.repoBusy || hasOpenOverlay || refreshing !== null,
    repositories: settledRepositoriesKey !== repositoriesKey,
    working: repositoryReady && settledStatusKey !== statusKey,
    history: activityBusy || repositoryReady && validHistoryRange && settledHistoryKey !== historyKey,
    activity: activityBusy,
    catchUpDomains,
    onWorkingChange: commitBased ? invalidateCopy : undefined,
    onRefresh: (domains, paths) => {
      // A partial read is valid only for the next revision of this exact selection.
      if (domains.includes('working')) {
        setTargeted(paths && repoInfo?.vcs === 'git' && settledStatusKey === statusKey
          ? { key: statusReadKey(statusScope, background.working + 1, fetchRevision), paths: JSON.stringify(paths) }
          : null)
      }
      advanceBackground(domains)
    },
    onReconnect: onWatchReconnect,
  })

  // A different Session may reuse this component instance; reload its state.
  useEffect(() => {
    if (sessionRef.current === scopeId) return
    sessionRef.current = scopeId
    const nextHydrated = hydrateFromWorkspace(scopeId, cacheRef.current, workspaceKeyRef.current, graphRevision)
    workspaceEntryRef.current = nextHydrated.entry
    diffCacheRef.current = nextHydrated.entry?.diffCache ?? new Map()
    detailCacheRef.current = nextHydrated.entry?.detailCache ?? new Map()
    anchorRef.current = nextHydrated.state.anchor
    timelineScrollRef.current = nextHydrated.state.timelineScroll
    overviewScrollRef.current = nextHydrated.state.overviewScroll
    activityScrollRef.current = nextHydrated.state.activityScroll
    activityScrollOnReturn.current = false
    fileSearch.current = ''
    activityReading.current.clear()
    activityDiffCache.current.clear()
    activityDetailCache.current.clear()
    setOpened(null)
    setState(nextHydrated.state)
    setManual(nextHydrated.manual)
    setBackground(nextHydrated.background)
    repositoriesRef.current = nextHydrated.repositories
    setRepositories(nextHydrated.repositories)
    pendingBatchScopeRef.current = null
    setPendingBatchScope(null)
    savingBatchScopeRef.current = false
    setStatuses(nextHydrated.statuses)
    setLog(nextHydrated.log)
    logKeyRef.current = nextHydrated.settledHistoryKey ?? ''
    lastDiscoveryScope.current = nextHydrated.discoveryScope
    lastStatusScope.current = nextHydrated.statusScope
    lastHistoryScope.current = nextHydrated.historyReadScope
    mountedHistoryScopeRef.current = nextHydrated.historyScope
    setSettledRepositoriesKey(nextHydrated.settledRepositoriesKey)
    setSettledStatusKey(nextHydrated.settledStatusKey)
    setSettledHistoryKey(nextHydrated.settledHistoryKey)
    pageControllerRef.current?.abort()
    pageControllerRef.current = null
    resetDirectories()
    abortBranches()
    clearBranches()
    resetActionsUi()
    setNotices(new Map())
    setFetchUpdates(new Map())
    setOverviewUpdates(new Map(nextHydrated.entry?.pendingOverview))
    setRepositoryManagement(null)
    setTurnGraphs([])
    setTurnGraphUnavailable(false)
    consumedGraph.current = null
    overviewFocusRequestRef.current = null
    pendingPointerActionRef.current = null
    setTileTraversal(NO_TRAVERSAL)
    setReading('history')
    navZoneRef.current = 'timeline'
    pendingReadyFocusRef.current = false
    pendingRestoreFocusRef.current = false
    pendingDetailFocusRef.current = false
    perRepoRef.current.clear()
    createdWorktreesRef.current.clear()
    repositoryScrollRef.current.clear()
    historyResumeRef.current = null
    repositoryVcsRef.current = new Map(nextHydrated.repositories.list.map((entry): [string, string] => [entry.path, entry.vcs]))
  }, [abortBranches, clearBranches, graphRevision, resetActionsUi, resetDirectories, scopeId])

  const availableTurnGraphs = useMemo(
    () => turnGraphs.filter(graph => repositories.list.some(entry => entry.path === graph.path)),
    [turnGraphs, repositories.list],
  )
  useEffect(() => {
    if (graphRevision !== 0) return
    setTurnGraphs(previous => previous.length === 0 ? previous : [])
    setListFilters(withoutTurnFilter)
    setTurnGraphUnavailable(false)
  }, [graphRevision])

  // A new tab navigation waits for fresh discovery, then consumes that revision
  // once. A background refresh must not undo any later manual repository choice.
  useEffect(() => {
    if (!visible || turnGraph === undefined || sessionRef.current !== scopeId
      || settledRepositoriesKey !== repositoriesKey || repositories.status !== 'ready' || !consumeTurnNavigation()) return
    const graphs = turnGraph.graphs.filter(graph => repositories.list.some(entry => entry.path === graph.path))
    setTurnGraphUnavailable(graphs.length < turnGraph.graphs.length)
    const choose = turnGraph.graphs.length > 1 && graphs.length > 0
    setTurnGraphs(choose ? turnGraph.graphs : [])
    setListFilters(choose ? TURN_LIST_FILTERS : withoutTurnFilter)
    if (choose) {
      pendingReadyFocusRef.current = true
      if (isTiled(stateRef.current)) setTiled(false)
      update({ reposFolded: false })
      setReading('repos')
    } else if (graphs.length === 1) {
      const entry = repositories.list.find(item => item.path === graphs[0].path)
      if (isTiled(stateRef.current)) setTiled(false)
      if (entry !== undefined && stateRef.current.repo !== entry.path) switchRepo(entry)
      update({ timelineScope: 'repository' })
      finishOverviewChoice(false, true)
      pendingReadyFocusRef.current = true
    }
  }, [consumeTurnNavigation, finishOverviewChoice, repositories, repositoriesKey, scopeId,
    settledRepositoriesKey, setTiled, switchRepo, turnGraph, update, visible])

  const selectedRow = rowOf(rowIndex, state.node)
  const summaryIndex = detailNode === null ? undefined : commitIndex.get(detailNode)
  const summary = summaryIndex === undefined ? null : commits[summaryIndex] ?? null
  const detailChange = revisionMenus ? summary : null
  const hasTimelineRows = rows.length > 0
  const activeSelectedRow = allScope ? activityIndex : selectedRow
  const timelineSettled = allScope ? selectedActivity !== null || activity.status === 'ready' || activity.status === 'error'
    : hasTimelineRows || log.status === 'ready' || log.status === 'error'

  /**
   * Restore keyboard focus to the panel's active navigation stop without
   * scrolling the viewport.
   */
  const restoreNavFocus = useCallback((): boolean => {
    if (!visible || repositories.status !== 'ready' || stateRef.current.repo === null || missingTool) {
      return false
    }
    if (!showTimeline && !showDetail) {
      // Repositories is the one column on show.
      if (tiled) {
        tiledControl.current?.focus()
        return tiledControl.current !== null
      }
      return overviewControl.current?.focus() === true
    }
    const wantTree = showTimeline ? navZoneRef.current === 'tree' : showDetail
    if (wantTree) {
      if (detailControl.current?.restoreFocus() === true) {
        panelOwnsFocusRef.current = true
        navZoneRef.current = 'tree'
        return true
      }
      if (!showTimeline || pendingDetailFocusRef.current) {
        if (rootRef.current === null) return false
        rootRef.current.focus({ preventScroll: true })
        panelOwnsFocusRef.current = true
        return true
      }
    }
    if (!showTimeline) return false
    if (timelineControl.current?.restoreFocus() !== true) return false
    panelOwnsFocusRef.current = true
    navZoneRef.current = 'timeline'
    return true
  }, [missingTool, repositories.status, showDetail, showTimeline, tiled, visible])
  restoreNavFocusRef.current = restoreNavFocus

  // An explicit opening requests focus on the current repository. Discovery
  // is enough to land on that row; the pointer stream can still be pending.
  useLayoutEffect(() => {
    const request = overviewFocusRequestRef.current
    if (request === null || !reposShown || overviewControl.current === null
      || !visible || hasOpenOverlay || repositories.status === 'loading') return
    overviewFocusRequestRef.current = null
    const root = rootRef.current
    const active = root?.ownerDocument.activeElement
    if (active !== request.from && !canClaimFocusFrom(active, root)) return
    pendingRestoreFocusRef.current = false
    pendingReadyFocusRef.current = false
    overviewControl.current?.focusCurrent()
  })

  // Apply deferred navigation focus and recover synchronously when a render
  // unmounted the currently focused stop while the panel owned focus.
  useLayoutEffect(() => {
    if (pendingRestoreFocusRef.current) {
      pendingRestoreFocusRef.current = false
      if (visible && !hasOpenOverlay) restoreNavFocus()
      return
    }
    if (!visible || !panelOwnsFocusRef.current || hasOpenOverlay) return
    const doc = typeof document === 'undefined' ? null : document
    const active = doc?.activeElement ?? null
    if (active === null || active === doc?.body || active === doc?.documentElement) {
      if (canClaimFocusFrom(active, rootRef.current)) restoreNavFocus()
    }
  })

  // Keep timeline DOM focus aligned with the active row whenever a timeline
  // row holds focus (such as after range switches or status default updates).
  useLayoutEffect(() => {
    if (!visible || activeSelectedRow < 0 || !showTimeline || hasOpenOverlay) return
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (active === null) return
    // A focused timeline row is an element carrying the row's `data-` index; the
    // DOM typings only promise an Element.
    const index = (active as HTMLElement).dataset.timelineIndex
    if (index === undefined) return
    if (!rootRef.current?.contains(active)) return
    if (index === String(activeSelectedRow)) return
    timelineControl.current?.restoreFocus()
  }, [activeSelectedRow, allScope, hasOpenOverlay, showTimeline, visible])

  // Once the panel settles after becoming visible or receiving an open
  // request, land focus on its active navigation stop unless another control owns it.
  useEffect(() => {
    if (!visible || !pendingReadyFocusRef.current) return
    // A Sidebar request waits two frames for the host to focus its pane.
    if (hostFocusPendingRef.current) return
    if (repositories.status === 'loading') return
    if (repositories.status === 'ready' && state.repo === null && repositories.list.length > 0) return
    // The turn filter outlives the choice, which moves the reading on to History.
    const readingRepos = reading === 'repos' && reposShown && !tiled
    const chooseTurnGraph = turnFilter && availableTurnGraphs.length > 0 && readingRepos
    if (repositories.status !== 'ready' || (!chooseTurnGraph && (state.repo === null || missingTool))) {
      pendingReadyFocusRef.current = false
      return
    }
    // Reading Repositories takes focus first.
    const reposFirst = readingRepos || (reposShown && !tiled && !showTimeline && !showDetail)
    if (!reposFirst && showTimeline && !timelineSettled) return
    pendingReadyFocusRef.current = false
    if (hasOpenOverlay) return
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (!canClaimFocusFrom(active, rootRef.current)) return
    if (reposFirst) {
      if (overviewControl.current?.focus() === true) panelOwnsFocusRef.current = true
    } else restoreNavFocus()
  }, [
    availableTurnGraphs.length, focusRequest, focusTick, hasOpenOverlay, missingTool, reading, reposShown,
    repositories.list.length, repositories.status, restoreNavFocus, showDetail, showTimeline, state.repo,
    tiled, timelineSettled, graphRevision, turnFilter, visible,
  ])

  // Switching back to this window or browser tab finds keyboard navigation ready.
  useEffect(() => {
    if (!visible) return undefined
    const ensureReadyFocus = () => {
      if (hasOpenOverlay) return
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (findAncestor(active, rootRef.current, node => hasClass(node, 'vcs-overview')) !== null) return
      if (!canClaimFocusFrom(active, rootRef.current)) return
      if (!restoreNavFocus()) pendingReadyFocusRef.current = true
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') ensureReadyFocus()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', ensureReadyFocus)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', ensureReadyFocus)
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [hasOpenOverlay, restoreNavFocus, visible])

  /**
   * Load the local branches behind the header menu. Opening the menu again
   * reloads: branches are created and renamed outside the panel, and the
   * current one is part of the answer. The previous list stays visible while
   * the reload runs.
   */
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
      const list: BranchRow[] = Array.isArray(answer?.branches)
        ? answer.branches.filter(entry => entry !== null && typeof entry === 'object'
          && typeof entry.name === 'string' && entry.name !== '')
        : []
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
  }, [api])

  /** Load the direct children of one untracked directory. */
  const expandUntracked = useCallback(async (key: string, path: string, silent = false) => {
    if (!repositoryReady || detailRoot === null || directoryRequestsRef.current.has(key)) return
    const controller = new AbortController()
    directoryRequestsRef.current.set(key, controller)
    attemptedDirsRef.current.set(key, backgroundDiffRevision)
    if (!silent) setLoadingDirs(previous => ({ ...previous, [key]: true }))
    try {
      const answer = await detailApi.untracked(detailRoot, path, controller.signal)
      if (controller.signal.aborted) return
      const entries: UntrackedChild[] = Array.isArray(answer.entries) ? answer.entries : []
      setDirChildren(previous => ({ ...previous, [key]: entries }))
      if (!silent && answer.truncated === true) {
        setNotice({ tone: 'error', text: formatPlural(t, 'changes.untrackedTruncated', entries.length, locale) })
      }
    } catch (error) {
      if (failureOf(error).name === 'AbortError' || controller.signal.aborted) return
      if (!silent) {
        update({ dirs: omit(stateRef.current.dirs, key) })
        setNotice({ tone: 'error', text: errorMessage(t, failureOf(error)) })
      }
    } finally {
      if (directoryRequestsRef.current.get(key) === controller) {
        directoryRequestsRef.current.delete(key)
        if (!silent) setLoadingDirs(previous => omit(previous, key))
      }
    }
  }, [backgroundDiffRevision, detailApi, detailRoot, repositoryReady, t, locale, update])

  // Revalidate visible untracked folders, including descendants from previously
  // loaded listings. A cached collapsed folder is revalidated when expanded.
  useEffect(() => {
    if (allScope || !showDetail || selectedWorktree === null || detailStatus.data === null) return
    const loadable = (detailStatus.data.groups?.untracked ?? [])
      .filter(entry => entry.directory === true).map(entry => dirKey('unstaged', entry.path))
    for (const key of Object.keys(state.dirs)) {
      if (!key.startsWith(UNSTAGED_PREFIX) || attemptedDirsRef.current.get(key) === backgroundDiffRevision) continue
      const ancestor = loadable.find(root => key === root || key.startsWith(`${root}/`))
      if (ancestor === undefined || state.dirs[ancestor] !== true) continue
      const cached = dirChildren[key] !== undefined
      const parent = key.slice(0, key.lastIndexOf('/'))
      if (!cached && key !== ancestor && !dirChildren[parent]?.some(entry => dirKey('unstaged', entry.path) === key)) continue
      const segments = key.slice(ancestor.length + 1).split('/').slice(0, -1)
      if (segments.some((_, index) => state.dirs[`${ancestor}/${segments.slice(0, index + 1).join('/')}`] !== true)) continue
      void expandUntracked(key, `${key.slice(UNSTAGED_PREFIX.length)}/`, cached)
    }
  }, [allScope, backgroundDiffRevision, detailStatus.data, dirChildren, expandUntracked, loadingDirs, selectedWorktree, showDetail, state.dirs])

  /** Toggle a group or directory row; an untracked directory loads on open. */
  const toggleRow = useCallback((row: DirRow | GroupRow) => {
    const key = row.key
    if (row.kind === 'dir' && row.loadable === true) {
      if (row.expanded) {
        update({ dirs: omit(stateRef.current.dirs, key) })
        return
      }
      update({ dirs: { ...stateRef.current.dirs, [key]: true } })
      if (dirChildren[key] === undefined && loadingDirs[key] !== true) void expandUntracked(key, row.path)
      return
    }
    if (row.expanded) update({ collapsed: { ...stateRef.current.collapsed, [key]: true } })
    else update({ collapsed: omit(stateRef.current.collapsed, key) })
  }, [dirChildren, expandUntracked, loadingDirs, update])

  /** Fold or unfold one diff section against its default. */
  const toggleFold = useCallback((key: string, folded: boolean) => {
    update({ folds: { ...stateRef.current.folds, [key]: folded } })
  }, [update])

  /** Replace the context one diff section expanded. */
  const setContext = useCallback((key: string, ranges: LineRange[]) => {
    update({ context: withContext(stateRef.current.context, key, ranges) })
  }, [update])

  /** Show open files whole, or only their changes. */
  const toggleWholeFile = useCallback((wholeFile: boolean) => { update({ wholeFile }) }, [update])

  /** Focus and select one timeline node; without Step beside the timeline, read it in Step. */
  const activateTimelineNode = useCallback((node: string) => {
    panelOwnsFocusRef.current = true
    pendingRestoreFocusRef.current = true
    navZoneRef.current = beside ? 'timeline' : 'tree'
    selectNode(node, true)
    if (!beside) {
      pendingDetailFocusRef.current = true
      setReading('step')
    }
  }, [beside, selectNode])

  /** Choose the node on one timeline row. */
  const selectRow = useCallback((index: number) => {
    const node = nodeAt(rows, index)
    if (node !== null) activateTimelineNode(node)
  }, [activateTimelineNode, rows])

  /** Keyboard movement along the timeline; the selection follows the cursor. */
  const moveTimeline = useCallback((delta: number) => {
    const maxIndex = rows.length - 1
    if (maxIndex < 0) return
    const base = selectedRow < 0 ? 0 : selectedRow
    const next = Math.max(0, Math.min(maxIndex, base + delta))
    const node = nodeAt(rows, next)
    if (node === null) return
    panelOwnsFocusRef.current = true
    navZoneRef.current = 'timeline'
    const sameNode = node === stateRef.current.node && stateRef.current.nodeChosen
    pendingRestoreFocusRef.current = !sameNode
    selectNode(node, true)
    if (sameNode) timelineControl.current?.restoreFocus()
  }, [rows, selectNode, selectedRow])

  const selectActivity = useCallback((row: ActivityStop) => {
    panelOwnsFocusRef.current = true
    pendingDetailFocusRef.current = false
    pendingRestoreFocusRef.current = true
    navZoneRef.current = 'timeline'
    update({ activitySelected: row.key, activityEntry: entryKey(row.entry) })
    setActivityScrollRequest(value => value + 1)
  }, [update])

  const toggleActivity = useCallback((key: string, returnToEvent: boolean) => {
    const index = activityModel.rowIndex.get(key)
    const event = index === undefined ? undefined : activityModel.rows[index]
    if (event?.kind !== 'burst' && event?.kind !== 'batch') return
    setState(previous => ({
      ...previous,
      activityExpanded: previous.activityExpanded.includes(key)
        ? previous.activityExpanded.filter(value => value !== key) : expandActivity(previous.activityExpanded, key),
    }))
    if (returnToEvent) selectActivity(event)
  }, [activityModel, selectActivity])

  /** Move the keyboard into the selected node's files, or wait while they load. */
  const openDetail = useCallback((activityStop?: ActivityStop) => {
    panelOwnsFocusRef.current = true
    if (!allScope && selectedRow < 0 && hasTimelineRows) {
      const first = nodeAt(rows, 0)
      if (first !== null) selectNode(first, true)
    }
    const newActivity = activityStop !== undefined && activityStop.key !== selectedActivity?.key
    if (newActivity) update({ activitySelected: activityStop.key, activityEntry: entryKey(activityStop.entry) })
    pendingDetailFocusRef.current = true
    setReading('step')
    if (!showDetail) {
      navZoneRef.current = 'tree'
      pendingRestoreFocusRef.current = true
      return
    }
    if (newActivity) return
    if (detailControl.current?.focusNav() === true) {
      pendingDetailFocusRef.current = false
      navZoneRef.current = 'tree'
      return
    }
    if (detailControl.current?.isSettled() === true) {
      pendingDetailFocusRef.current = false
      return
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!pendingDetailFocusRef.current) return
        if (detailControl.current?.focusNav() === true) {
          pendingDetailFocusRef.current = false
          navZoneRef.current = 'tree'
        } else if (detailControl.current?.isSettled() === true) {
          pendingDetailFocusRef.current = false
        }
      })
    })
  }, [allScope, rows, hasTimelineRows, selectNode, selectedActivity?.key, selectedRow, showDetail, update])

  /** Complete a deferred detail focus once the selected node's rows arrive. */
  const onDetailSettled = useCallback((hasRows: boolean) => {
    if (!pendingDetailFocusRef.current) return
    pendingDetailFocusRef.current = false
    if (!hasRows) {
      if (beside) navZoneRef.current = 'timeline'
      return
    }
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (!canClaimFocusFrom(active, rootRef.current)) return
    if (detailControl.current?.focusNav() === true) {
      panelOwnsFocusRef.current = true
      navZoneRef.current = 'tree'
    }
  }, [beside])

  /** Return the keyboard to the timeline, unfolding it when the changes showed alone. */
  const leaveDetail = useCallback(() => {
    pendingDetailFocusRef.current = false
    panelOwnsFocusRef.current = true
    navZoneRef.current = 'timeline'
    if (!showTimeline) {
      openColumn('history')
      return
    }
    setReading('history')
    if (!restoreNavFocus()) pendingRestoreFocusRef.current = true
  }, [openColumn, restoreNavFocus, showTimeline])

  /** Jump to a loaded commit named in the detail, such as a parent. */
  const selectCommit = activateTimelineNode

  const selectedActivityRepo = selectedActivity?.entry.repo
  const isActivityCommitLoaded = (sha: string) => selectedActivityRepo !== undefined
    && activityModel.eventOfEntry(activityCommitKey(selectedActivityRepo, sha)) !== undefined
  const selectActivityParent = (sha: string) => {
    if (selectedActivityRepo === undefined) return
    const entry = activityCommitKey(selectedActivityRepo, sha)
    const event = activityModel.eventOfEntry(entry)
    if (event === undefined) return
    const index = activityModel.rowIndex.get(event)
    const row = index === undefined ? undefined : activityModel.rows[index]
    panelOwnsFocusRef.current = true
    pendingRestoreFocusRef.current = true
    pendingDetailFocusRef.current = !beside
    navZoneRef.current = beside ? 'timeline' : 'tree'
    setState(previous => ({
      ...previous, activitySelected: entry, activityEntry: entry,
      activityExpanded: row?.kind === 'batch' || row?.kind === 'burst'
        ? expandActivity(previous.activityExpanded, event) : previous.activityExpanded,
    }))
    if (showTimeline) setActivityScrollRequest(value => value + 1)
    else activityScrollOnReturn.current = true
  }

  useEffect(() => {
    if (!allScope || !showTimeline || tiled || !activityScrollOnReturn.current) return
    activityScrollOnReturn.current = false
    setActivityScrollRequest(value => value + 1)
  }, [allScope, showTimeline, tiled])

  // Read through a ref so the detail's request effects do not restart on every status answer.
  const fallbackNodeRef = useRef<string | null>(null)
  fallbackNodeRef.current = preferredViewNode(
    { ...state, node: null, nodeChosen: false },
    viewChoices(treeViews),
    status.data,
    commitBased,
  ) ?? treeViews[0]?.id ?? null

  /** A selected commit or stash vanished: fall back to the default. */
  const onMissing = useCallback(() => {
    if (stashSha(stateRef.current.node) !== null) advanceBackground(['history'])
    selectNode(fallbackNodeRef.current, false)
  }, [advanceBackground, selectNode])

  useEffect(() => {
    if (allScope || selectedStashSha === null || !repositoryReady || hasOpenOverlay || detailInteracting) return
    if (baseCapabilities?.stashOps !== true
      || (currentHistory && log.status === 'ready' && !log.stashesTruncated && selectedStash === undefined)) {
      selectNode(fallbackNodeRef.current, false)
    }
  }, [allScope, baseCapabilities, currentHistory, detailInteracting, hasOpenOverlay, log.stashesTruncated, log.status,
    repositoryReady, selectedStash, selectedStashSha, selectNode])

  const onReading = useCallback((anchor: ReadingAnchor | null) => {
    anchorRef.current = anchor
    persistSoon()
  }, [persistSoon])

  // The file layer covers one repository's steps; the activity of every repository keeps its own.
  const openFile = !allScope && opened?.repo === state.repo ? opened.file : null
  useEffect(() => { if (allScope) setOpened(null) }, [allScope])
  const canShowConflicts = conflicts && entryHead === conflicts.head && treeViews[0]?.head === conflicts.head
    && capabilities?.browse === true && capabilities.contentRead === true && !actions.repoBusy
  const showConflicts = () => {
    if (!canShowConflicts || !state.repo || !conflicts || hasOpenOverlay) return
    // A just-dismissed confirmation must not take focus back from the conflict file.
    resetActionsUi()
    const node = worktreeNode(state.repo)
    const path = conflicts.files?.[0] ?? null
    selectNode(node, true)
    setReading('step')
    navZoneRef.current = 'tree'
    fileSearch.current = ''
    setOpened({ repo: state.repo, file: { node, path, focus: path === null ? 'search' : 'text' } })
  }
  const { repo: fileRepo, node: fileNode, treeDirs, showIgnored } = state
  const { saveFile, organizeFiles } = actions
  const canIgnore = capabilities?.ignoredFiles === true
  const previewed = selectedTree !== null && selectedTree.path !== state.repo
  const fileAccess = useMemo<FileAccess>(() => (
    canEdit ? { kind: 'write', onSave: saveFile, onOrganize: organizeFiles, steps: fileSteps } : { kind: previewed ? 'other-worktree' : 'read' }
  ), [canEdit, fileSteps, organizeFiles, previewed, saveFile])
  const files = useMemo<FileLayer>(() => ({
    open: openFile,
    onOpen: file => {
      setOpened(file === null ? null : { repo: fileRepo, file })
      // Reading a file is a choice of its node: a working tree that turns clean must not move on to HEAD.
      if (file !== null && !stateRef.current.nodeChosen) update({ nodeChosen: true })
    },
    node: fileNode ?? '',
    dirs: treeDirs,
    onDirs: dirs => { update({ treeDirs: dirs }) },
    lines: readingLines,
    search: fileSearch,
    access: fileAccess,
    ignored: canIgnore ? { shown: showIgnored, onToggle: shown => { update({ showIgnored: shown }) } } : undefined,
  }), [canIgnore, fileAccess, fileNode, fileRepo, openFile, readingLines, showIgnored, treeDirs, update])

  /** Load the next history page. */
  const loadMore = useCallback(async () => {
    if (state.repo === null || log.loadingMore || !log.hasMore || !currentHistory || waitingForSnapshots) return
    const repo = state.repo
    const ref = state.ref
    pageControllerRef.current?.abort()
    const controller = new AbortController()
    pageControllerRef.current = controller
    setLog(previous => ({ ...previous, loadingMore: true }))
    try {
      const page = await api.log(repo, { ref, worktrees: historyWorktrees, skip: log.commits.length, limit: PAGE_SIZE }, controller.signal)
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
      setNotice({ tone: 'error', text: errorMessage(t, failureOf(error)) })
    } finally {
      if (pageControllerRef.current === controller) pageControllerRef.current = null
    }
  }, [advanceBackground, api, currentHistory, historyKey, historyWorktrees, log.commits.length, log.worktreeHeads, log.hasMore, log.loadingMore, state.repo, state.ref, t, waitingForSnapshots])

  // Follow a pointer, workspace or restored stash beyond the loaded history.
  useEffect(() => {
    if (allScope) return
    const node = pendingRevealRef.current
      ?? (selectedStash !== undefined && log.hasMore && selectedRow < 0 ? state.node : null)
    if (node === null) return
    // The first page may still show the old @ until status identifies the new, deeper ancestor.
    const followWorkspace = worktreePath(node) !== null
    if (followWorkspace && (!currentHistory || settledStatusKey !== statusKey)) return
    if (state.node !== node || rowIndex.has(node)) {
      if (node === state.node && followWorkspace) timelineControl.current?.revealSelection()
      pendingRevealRef.current = null
      return
    }
    if (!currentHistory || log.status !== 'ready' || log.loadingMore) return
    if (log.hasMore) {
      pendingRevealRef.current = node
      void loadMore()
      return
    }
    pendingRevealRef.current = null
    if (!followWorkspace) setNotice({ tone: 'info', text: t('overview.beyondHistory') })
  }, [allScope, currentHistory, loadMore, log.hasMore, log.loadingMore, log.status, rowIndex, selectedRow, selectedStash,
    settledStatusKey, state.node, statusKey, setNotice, t])

  // Open the menu or act directly once the pointer's repository is current and read.
  useEffect(() => {
    const requestRefs = pendingRefs.current
    if (requestRefs) {
      if (requestRefs.scopeId !== scopeId || requestRefs.path !== state.repo) pendingRefs.current = null
      else if (actionStatus.status === 'error' && (showCurrentHead || tileAnchorActions)) {
        pendingRefs.current = null
        setNotice({ tone: 'error', text: errorMessage(t, actionStatus.error) }, requestRefs.path)
      } else if ((!showCurrentHead && !tileAnchorActions)
        || (actionStatus.status === 'ready' && actionStatus.data?.repo?.path === requestRefs.path)) {
        pendingRefs.current = null
        actions.browseRefs({ kind: requestRefs.tags ? 'tag' : 'branch', initialTags: requestRefs.tags }, requestRefs.element)
      }
      return
    }
    const pending = pendingPointerActionRef.current
    if (pending === null) return
    const { request } = pending
    const { pointer } = request
    if (pending.scopeId !== scopeId || state.repo !== pointer.repo
      || (request.kind === 'direct' && (!tiled || tileTraversal.focus !== pointer.id))) {
      pendingPointerActionRef.current = null
      return
    }
    if (actionStatus.status === 'error') {
      pendingPointerActionRef.current = null
      setNotice({ tone: 'error', text: errorMessage(t, actionStatus.error) }, pointer.repo)
      return
    }
    const actionPath = tileAnchorActions ? state.repo : statusPath
    if (actionStatus.status !== 'ready' || actionStatus.data?.repo?.path !== actionPath || baseCapabilities === null) return
    pendingPointerActionRef.current = null
    if (request.kind === 'direct') {
      const view = viewByPath.get(pointer.repo)
      const latest = view?.pointers.find(item => item.id === pointer.id)
      const offered = view === undefined || latest === undefined ? undefined
        : tileDirectActions(latest, view, baseCapabilities, actions.inFlight.get(pointer.repo), repoInfo ?? undefined)
          .find(item => item.action.kind === request.action.kind)
      const original = request.action
      const checked = offered?.action
      if (original.domain === 'branch' && (checked?.domain !== 'branch' || checked.expectedTip !== original.expectedTip
        || checked.expectedUpstream !== original.expectedUpstream || checked.receiver !== original.receiver)) {
        setNotice({ tone: 'error', text: errorMessage(t, { code: 'ref-stale' }) }, pointer.repo)
        return
      }
      if (offered === undefined || offered.disabledReason !== undefined || !actions.openAction(original, request.restore)) {
        setNotice({ tone: 'info', text: t(offered?.disabledReason ?? 'tile.actionUnavailable') }, pointer.repo)
        return
      }
      // A write can turn a loud column quiet. Keep it open for the result and
      // for the pointer (or header) that will receive keyboard focus.
      const expanded = stateRef.current.tileExpanded
      if (!expanded.includes(pointer.repo)) update({ tileExpanded: [...expanded, pointer.repo] })
      return
    }
    const { point, element } = request
    if (pointer.kind === 'stash') {
      const stash = stashPointerTarget(pointer)
      if (stash !== null) actions.openStashActions(stash, point, element)
    } else if (pointer.kind === 'detached' || baseCapabilities.workingCopy === 'commit') {
      const tree = worktrees.find(item => item.path === pointer.occupant?.path)
      if (tree !== undefined) {
        actions.openWorktreeActions(tree, repoInfo?.enclosing === true ? state.repo : null, point, () => { element?.focus({ preventScroll: true }) })
      }
    } else if (pointer.kind === 'branch') {
      actions.openBranchActions({ kind: 'branch', name: pointer.name, sha: pointer.sha, checkout: pointer.checkout,
        upstream: pointer.upstream, current: actionStatus.data.branch?.name === pointer.name }, point, element)
    } else if (pointer.kind === 'remote' && typeof pointer.remote === 'string' && typeof pointer.branch === 'string') {
      actions.openBranchActions({ kind: 'remote', name: pointer.name, remote: pointer.remote, branch: pointer.branch, sha: pointer.sha }, point, element)
    }
  }, [actions, actionStatus, baseCapabilities, pointerRequestTick, repoInfo, scopeId, setNotice, state.repo, tiled,
    showCurrentHead, statusPath, t, tileAnchorActions, tileTraversal.focus, update, viewByPath, worktrees])

  /** Keep focus on the active navigation stop across primary clicks on discrete buttons. */
  const onMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== undefined && event.button !== 0) return
    if (hasOpenOverlay) return
    if (!isDiscreteActionButton(event.target, rootRef.current)) return
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (active !== null && rootRef.current?.contains(active)) {
      event.preventDefault()
    }
  }

  /** Restore navigation focus after pointer clicks on non-editable panel controls or blank space. */
  const onClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || hasOpenOverlay) return
    if (event.detail === 0) return
    if (isEditableTarget(event.target)) return
    if (isOverlayOrMenuTarget(event.target, rootRef.current)) return
    if (isNavigationStop(event.target, rootRef.current)) {
      if (zoneOf(event.target, rootRef.current) === 'tree') navZoneRef.current = 'tree'
      return
    }
    if (isDiscreteActionButton(event.target, rootRef.current)) {
      restoreNavFocus()
      return
    }
    const selection = typeof window === 'undefined' ? null : window.getSelection?.()
    if (selection !== null && selection !== undefined && selection.isCollapsed === false && String(selection) !== '') {
      panelOwnsFocusRef.current = true
      const zone = zoneOf(event.target, rootRef.current)
      if (zone !== null) navZoneRef.current = zone
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (active === null || !rootRef.current?.contains(active)) {
        rootRef.current?.focus({ preventScroll: true })
      }
      return
    }
    const zone = zoneOf(event.target, rootRef.current)
    if (zone !== null) navZoneRef.current = zone
    else if (findAncestor(event.target, rootRef.current, node => hasClass(node, 'vcs-sidebar')) !== null) {
      navZoneRef.current = 'timeline'
    }
    restoreNavFocus()
  }

  /**
   * Keys of Repositories and the tiles: `T` tiles, `/` searches the
   * repository list, `←` in the timeline moves the reading to Repositories;
   * in the tiles, `1`–`7` step through a state (Shift steps back), `n`
   * continues, `←`/`→` move along the columns, `Enter` opens the focused
   * pointer in History, and `Esc` first clears the traversal, then returns
   * the tiles to the list.
   */
  const handleLayoutKey = (event: ReactKeyboardEvent<HTMLDivElement>): boolean => {
    if (event.metaKey || event.ctrlKey || event.altKey) return false
    const handled = () => {
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    if (event.key === 't' || event.key === 'T') {
      setTiled(!tiled)
      return handled()
    }
    if (event.key === '/' && reposShown && !tiled) {
      overviewControl.current?.focusSearch()
      return handled()
    }
    const inStep = findAncestor(event.target, rootRef.current, node => hasClass(node, 'vcs-content')) !== null
    if (tiled && reposShown && !inStep) {
      const digit = /^Digit([1-7])$/u.exec(event.code ?? '')
      const insideList = findAncestor(event.target, rootRef.current, node => hasClass(node, 'vcs-tile-body')) !== null
      if (digit !== null) {
        stepTraversal(FILTERS[Number(digit[1]) - 1], event.shiftKey ? -1 : 1)
        return handled()
      }
      if ((event.key === 'n' || event.key === 'N') && tileTraversal.filter !== null) {
        stepTraversal(tileTraversal.filter, event.shiftKey ? -1 : 1)
        return handled()
      }
      if (event.key === 'Escape') {
        if (tileTraversal.filter !== null) setTileTraversal(previous => ({ ...previous, filter: null, index: -1 }))
        else setTiled(false)
        return handled()
      }
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !insideList) {
        tiledControl.current?.scrollColumns(event.key === 'ArrowRight' ? 1 : -1)
        return handled()
      }
      if (event.key === 'Enter' && tileTraversal.focus !== null) {
        const onOtherButton = findAncestor(event.target, rootRef.current, node => (
          typeof node?.tagName === 'string' && node.tagName.toUpperCase() === 'BUTTON' && !hasClass(node, 'vcs-pointer-chip')
        )) !== null
        if (onOtherButton) return false
        const pointer = tileColumns.flatMap(column => column.view?.pointers ?? []).find(item => item.id === tileTraversal.focus)
        if (pointer !== undefined) openFromTile(pointer.repo, pointer)
        return handled()
      }
      // History is folded while tiled; the tiles take the keys.
      return event.key !== 'Tab'
    }
    if (showTimeline && movement(event) === BACK && zoneOf(event.target, rootRef.current) !== 'tree'
      && navZoneRef.current === 'timeline') {
      if (!reposShown) {
        openColumn('repos')
        return handled()
      }
      if (overviewControl.current?.focus() === true) {
        pendingReadyFocusRef.current = false
        return handled()
      }
    }
    return false
  }

  /** Route navigation keys from the panel root, buttons, or divider back to the active zone. */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // React's synthetic keyboard event carries `isComposing` at runtime although
    // its declaration does not expose it.
    const composing = (event as ReactKeyboardEvent<HTMLDivElement> & { isComposing?: boolean }).isComposing
    if (event.defaultPrevented || composing === true || isEditableTarget(event.target) || hasOpenOverlay) return
    if (isOverlayTarget(event.target, rootRef.current)) return
    if (handleLayoutKey(event)) return
    if (isOverlayOrMenuTarget(event.target, rootRef.current)) {
      if (event.key === 'Escape') {
        event.preventDefault()
        restoreNavFocus()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return
      if (movement(event) === null && rowStep(event) === 0 && changeStep(event) === 0) return
    }
    if (zoneOf(event.target, rootRef.current) !== null) {
      if (detailAlone && (event.key === 'Escape' || movement(event) === BACK)) {
        event.preventDefault()
        leaveDetail()
      }
      return
    }
    const onButton = findAncestor(event.target, rootRef.current, node => (
      typeof node?.tagName === 'string' && node.tagName.toUpperCase() === 'BUTTON'
    )) !== null
    if (onButton && (event.key === 'Enter' || event.key === ' ')) return
    if (event.key === 'Escape' && event.target !== rootRef.current && !detailAlone) {
      event.preventDefault()
      restoreNavFocus()
      return
    }
    if (detailAlone) {
      if (detailControl.current?.handleKeyDown(event) === true) return
      if (event.key === 'Escape' || movement(event) === BACK) {
        event.preventDefault()
        leaveDetail()
      }
      return
    }
    const wantTree = beside && navZoneRef.current === 'tree'
    if (wantTree) {
      if (detailControl.current?.handleKeyDown(event) === true) return
      if (showTimeline && timelineControl.current?.handleKeyDown(event) === true) return
      return
    }
    if (showTimeline && timelineControl.current?.handleKeyDown(event) === true) return
    if (beside) detailControl.current?.handleKeyDown(event)
  }

  const discoveryToolMissing = repositories.error?.code === 'vcs-missing'

  const missingToolMessage = missingTool ? (
    <div className="vcs-center">
      <p className="vcs-empty-title">
        {baseCapabilities ? t('error.toolMissing', { tool: baseCapabilities.name }) : t('error.vcsMissing')}
      </p>
      {status.error?.message && <p className="vcs-note">{status.error.message}</p>}
      <button type="button" className="vcs-button" onClick={() => { refresh() }}>{t('error.retry')}</button>
    </div>
  ) : null

  const activeTimeline = allScope ? (
    <ActivityTimeline
      onCopy={actions.copyText}
      key={scopeId} model={activityModel} entries={activityEntries} repositories={activityRepos} selectedRow={activityIndex}
      onSelect={selectActivity} onOpen={openDetail} onReveal={revealActivity} onToggle={toggleActivity} openOnClick={!showDetail}
      control={timelineControl} t={t} locale={locale}
      loading={activity.status === 'idle' || activity.status === 'loading'} loadingMore={activity.loadingMore}
      error={activity.error} failures={activity.failures} hasMore={activity.next !== null} capped={activity.capped}
      onLoadMore={activity.loadMore} onRetry={() => { activity.refresh() }}
      initialScrollTop={activityScrollRef.current} scrollRequest={activityScrollRequest}
      onScrollOffset={top => { activityScrollRef.current = top; persistSoon() }}
    />
  ) : missingToolMessage ?? (
    <Timeline
      key={historyScope}
      rows={rows}
      layout={layout}
      worktrees={worktreeRows}
      selectedRow={selectedRow}
      onSelectRow={selectRow}
      onMove={moveTimeline}
      onOpen={openDetail}
      control={timelineControl}
      t={t}
      locale={locale}
      loading={log.status === 'loading' || waitingForSnapshots || (log.error !== null && settledHistoryKey !== historyKey)}
      loadingMore={log.loadingMore}
      error={log.error}
      hasMore={log.hasMore}
      truncated={log.truncated}
      stashesTruncated={baseCapabilities?.stashOps === true && log.stashesTruncated}
      onLoadMore={() => { void loadMore() }}
      canLoadMore={currentHistory && !waitingForSnapshots}
      onRetry={() => { advanceBackground(['history']) }}
      onRefActions={timelineRefActions}
      onCommitActions={timelineCommitActions}
      onChangeActions={timelineChangeActions}
      onStashActions={timelineStashActions}
      initialScrollTop={timelineScrollRef.current}
      onScrollOffset={top => {
        timelineScrollRef.current = top
        persistSoon()
      }}
    />
  )

  const headerWrite: RepoWrite | null = actions.activeWrite
    ?? (refreshing === 'worktree' ? { domain: 'worktree', action: 'create' }
      : refreshing === 'sync' ? { domain: 'sync', action: 'sync' }
      : refreshing === 'stage' ? { domain: 'stage', action: 'stage' }
      : refreshing === 'edit' ? { domain: 'edit', action: 'save' }
      : null)
  const panelRefreshing = allScope ? activity.status === 'loading' || refreshing === 'repositories'
    : refreshing === 'refresh' || refreshing === 'change'
  // Work on data already on screen shows as one thin bar under the headers,
  // whether the user asked for it (refresh, sync, switch, a branch, tag, or
  // commit action) or the panel did (a refresh on becoming visible); the
  // content stays put.
  const cachedEntry = workspaceEntryRef.current
  const cacheCatchingUp = cachedEntry?.repositories?.status === 'ready' && (
    (settledRepositoriesKey !== null && settledRepositoriesKey !== repositoriesKey)
    || (repositoryReady && settledStatusKey !== null && settledStatusKey !== statusKey)
    || (repositoryReady && validHistoryRange && settledHistoryKey !== null && settledHistoryKey !== historyKey)
    || (reposShown && cachedEntry.overview !== null && overviewData.status === 'loading')
  )
  const progressBusy = panelRefreshing || headerWrite !== null || cacheCatchingUp
    || Object.values(statuses).some(entry => entry.status === 'refreshing')
  const dialogCommon = {
    error: actions.dialogError,
    busy: actions.dialogWriting,
    blocked: actions.repoBusy && !actions.dialogWriting,
    onCancel: actions.cancelDialog,
    t,
  }
  const actionsMenu = actions.menu && (
    <RefActionsMenu
      target={actions.menu}
      busy={actions.menu.domain === 'sync'
        ? actions.menu.scope === 'all' ? actions.batchSyncing
          : actions.menu.repo !== null && actions.inFlight.has(actions.menu.repo)
        : actions.repoBusy}
      t={t}
      onChoose={actions.chooseMenuAction}
      onClose={actions.closeMenu}
    />
  )

  // A folded column is named by its subject: the discovery scope, or the repository.
  const folded = (id: ColumnId): FoldedColumn => (id === 'repos' ? {
    id, label: scopeName(repositories.cwd) || t('overview.title'), detail: repositories.cwd ?? undefined,
  } : {
    id,
    label: allScope ? t('all.title')
      : repoInfo === null ? t('top.noRepository') : <RepositoryPath repository={repoInfo} cwd={repositories.cwd} />,
    detail: allScope || repoInfo === null ? undefined : repoInfo.path,
  })
  // A repository at the scope's root is the scope: naming the folded Repositories column before it would say the name twice.
  const scopeIsRepository = !allScope && repoInfo !== null && sessionRelativePath(repositories.cwd, repoInfo.path) === '.'
  const foldedBefore = (id: ColumnId): FoldedColumn[] => (columns.find(column => column.id === id)?.folded ?? [])
    .filter(column => !(column === 'repos' && scopeIsRepository)).map(folded)
  const stepFolded = foldedBefore('step')
  const chosenLayout = panelLayout(state)
  const layoutColumns = LAYOUT_COLUMNS[chosenLayout]
  const layoutMenu = (
    <LayoutMenu
      layout={chosenLayout}
      width={width}
      onLayout={chooseLayout}
      // A panel narrower than its layout shows the layout's columns in turn.
      reading={columns.length < layoutColumns.length ? {
        current: columns[columns.length - 1]?.id ?? 'step',
        columns: layoutColumns,
        onRead: column => {
          if (column === 'step') openDetail()
          else openColumn(column)
        },
      } : null}
      jump={viewJump}
      t={t}
      locale={locale}
    />
  )
  // The layout button ends the rightmost shown title row: Step's whenever two columns show, Repositories' while tiled.
  const layoutAt = (id: ColumnId) => (columns[columns.length - 1]?.id === id ? layoutMenu : null)
  const bareStepHeader = <ColumnHeader column="step" folded={stepFolded} subject={null} layout={layoutAt('step')} />

  const colocatedCount = !allScope && commitBased
    ? checkedPaths.filter(path => statuses[path]?.data?.workingCopy?.colocated === true).length : 0
  const mixed = colocatedCount > 0 && colocatedCount < checkedPaths.length
  const notes = (
    <>
      {repositories.status === 'ready' && repositories.error ? (
        <p className="vcs-note" role="alert">
          {errorMessage(t, repositories.error)}{' '}
          <button type="button" className="vcs-button" onClick={() => advanceBackground(['repositories'])}>{t('error.retry')}</button>
        </p>
      ) : null}
      {!missingTool && !allScope && status.error ? (
        <p className="vcs-note" role="alert">
          {errorMessage(t, status.error)}{' '}
          <button type="button" className="vcs-button" onClick={() => advanceBackground(['working'])}>{t('error.retry')}</button>
        </p>
      ) : null}
      {revisionMenus && repoInfo.pendingGitMigration ? (
        <p className="vcs-note" data-snapshot-migration="">
          {t('snapshot.migration')}{' '}
          <Button size="sm" variant="outline" onClick={event => {
            const trigger = event.currentTarget
            setRepositoryManagement({ scopeId, restoreFocus: () => trigger.focus({ preventScroll: true }) })
          }}>{t('repositoryConfig.manage')}</Button>
        </p>
      ) : null}
      {colocatedCount > 0 && !entryCheckout ? (
        <p className="vcs-note vcs-snapshot-note">
          {t('snapshot.note')}{mixed ? ` ${t('snapshot.mixed')}` : null}
        </p>
      ) : null}
      {!tiled && notice?.domain === 'worktree' ? (
        <p className="vcs-note vcs-worktree-path" role="status">{notice.text}</p>
      ) : null}
      {graphRevision > 0 && consumedGraph.current?.revision !== graphRevision
        && settledRepositoriesKey !== repositoriesKey && repositories.status === 'ready' ? (
        <p className="vcs-note" role="status">{t('loading.repositories')}</p>
      ) : null}
      {(turnGraphUnavailable || (turnFilter && availableTurnGraphs.length < turnGraphs.length)) && repositories.status === 'ready' ? (
        <p className="vcs-note" role="status">{t('turn.graphUnavailable')}</p>
      ) : null}
      {repositories.worktreesTruncated ? <p className="vcs-note">{t('repositories.worktreesTruncated')}</p> : null}
      {repositories.configError ? (
        <p className="vcs-note" role="alert">{errorMessage(t, { code: repositories.configError })}</p>
      ) : null}
    </>
  )

  const batchScope = pendingBatchScope ?? repositories.batchScope
  const reposColumn = (width: number | null) => (
    <section
      key="repos"
      className="vcs-column vcs-repos-column"
      data-column="repos"
      data-flex={width === null ? '' : undefined}
      style={width === null ? undefined : { width: `${width}px` }}
      aria-label={t('overview.title')}
    >
      <div className="vcs-column-head-wrap" onMouseDown={event => { event.stopPropagation() }} onClick={event => { event.stopPropagation() }}>
        <ReposHeader
          leading={headerLeading}
          cwd={overviewCwd}
          repositories={repositories.list}
          unlisted={repositories.truncation}
          views={overviewViews}
          layout={layoutAt('repos')}
          onManageRepositories={restoreFocus => { setRepositoryManagement({ scopeId, restoreFocus }) }}
          batchSync={repositories.list.length < 2 ? null : {
            data: overviewData,
            repositories: repositories.list,
            views: overviewViews,
            scope: batchScope,
            mode: state.batchMode,
            syncing: actions.batchSyncing,
            action: actions.batchAction,
            range: actions.batchRange,
            result: actions.batchSyncResult,
            onScope: changeBatchScope,
            onSync: (mode, paths, total) => {
              void (mode === 'fetch' ? actions.fetchRepositories(paths, total, batchScope)
                : actions.syncRepositories(paths, total, mode, batchScope))
            },
            onMenu: (target, point, restore) => { actions.openSyncActions(target, point, { restore }) },
            t,
            locale,
          }}
          order={state.reposOrder}
          onOrder={reposOrder => { update({ reposOrder }) }}
          t={t}
          locale={locale}
        />
      </div>
      {tiled && repositories.status === 'ready' && state.repo !== null ? (
        <div className="vcs-main-tiled">
          {/* The same chips as the list's filters; here they step through the tiles' pointers. */}
          <div className="vcs-overview-head">
            <StateChips
              counts={tileCounts}
              active={tileTraversal.filter}
              mode={{ kind: 'step', index: tileTraversal.index, total: tileHits.length, onStep: stepTraversal }}
              t={t}
              locale={locale}
            />
          </div>
          <TiledView
            columns={tileColumns}
            overviewData={overviewData}
            fetchUpdates={fetchUpdates}
            cwd={overviewCwd}
            currentRepo={allScope ? null : state.repo}
            expanded={state.tileExpanded}
            filter={tileTraversal.filter}
            focus={tileTraversal.focus}
            narrow={narrow}
            inFlight={actions.inFlight}
            notices={notices}
            onFocusPointer={focusTilePointer}
            onOpenTimeline={(path, pointer) => { openFromTile(path, pointer) }}
            onExpand={path => { update({ tileExpanded: [...state.tileExpanded.filter(item => item !== path), path] }) }}
            onCollapse={path => { update({ tileExpanded: state.tileExpanded.filter(item => item !== path) }) }}
            onSync={path => { void actions.syncRepository(path) }}
            onSyncMenu={(target, point, restore) => { actions.openSyncActions(target, point, { restore }) }}
            onPointerActions={openPointerActions}
            onBrowseRefs={browseRepositoryRefs}
            onDirectAction={(pointer, action, restore) => { requestPointerAction({ kind: 'direct', pointer, action, restore }) }}
            unlisted={repositories.truncation}
            unlistedHint={repositories.unlistedHint}
            onManageRepositories={restoreFocus => { setRepositoryManagement({ scopeId, restoreFocus }) }}
            control={tiledControl}
            t={t}
            locale={locale}
          />
        </div>
      ) : (
        <OverviewPane
          key={scopeId}
          onFocusManage={() => {
            rootRef.current?.querySelector<HTMLElement>('.vcs-overview-manage')?.focus({ preventScroll: true })
          }}
          data={overviewData}
          order={state.reposOrder}
          repositories={repositories.list}
          unlisted={repositories.truncation}
          unlistedHint={repositories.unlistedHint}
          views={overviewViews}
          cwd={overviewCwd}
          currentRepo={allScope ? null : state.repo}
          turnGraphs={availableTurnGraphs}
          turnRevision={consumedGraph.current?.revision}
          filters={availableTurnGraphs.length > 0 ? listFilters : withoutTurnFilter(listFilters)}
          onFilters={setListFilters}
          initialScrollTop={overviewScrollRef.current}
          scrollRequest={handoff.current}
          onScrollOffset={top => { overviewScrollRef.current = top; persistSoon() }}
          allRepositories={repositories.list.length >= 2 ? { active: allScope, count: repositories.list.length } : null}
          onSelectAll={selectAllRepositories}
          selected={selectedPointer}
          onSelectRepository={selectOverviewRepository}
          onBrowseRefs={browseRepositoryRefs}
          onSelectPointer={revealPointer}
          onPointerActions={openPointerActions}
          onManageRepositories={restoreFocus => { setRepositoryManagement({ scopeId, restoreFocus }) }}
          writes={actions.inFlight}
          notices={notices}
          fetchUpdates={fetchUpdates}
          onSync={path => { void actions.syncRepository(path) }}
          onSyncMenu={(target, point, restore) => { actions.openSyncActions(target, point, { restore }) }}
          control={overviewControl}
          t={t}
          locale={locale}
        />
      )}
    </section>
  )

  const historyColumn = (width: number | null) => (
    <section
      key="history"
      className={repositories.status === 'loading' ? 'vcs-column vcs-sidebar vcs-sidebar-loading' : 'vcs-column vcs-sidebar'}
      data-column="history"
      data-flex={width === null ? '' : undefined}
      style={width === null ? undefined : { width: `${width}px` }}
    >
      <HistoryHeader
        folded={foldedBefore('history')}
        layout={layoutAt('history')}
        gitView={gitSelection && <Button size="sm" variant="outline" data-git-view-open=""
          disabled={hasOpenOverlay || actions.repoBusy || refreshing !== null} onClick={() => {
            pendingReadyFocusRef.current = false
            setGitPage({ key: gitKey, mode: 'reading', refresh: 0 })
          }}>{t('gitView.open')}</Button>}
        repository={repoInfo}
        cwd={repositories.cwd}
        worktrees={worktrees}
        checkedPaths={checkedPaths}
        onToggleWorktree={toggleCheckedWorktree}
        onOperations={operationKind ? () => openOperations('') : undefined}
        onRelated={operationKind && detailNode && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(detailNode)
          ? () => openOperations(detailNode) : undefined}
        onNewChange={newChangeHead ? element => {
          // A late pane-open focus request must not override dialog cancellation.
          pendingReadyFocusRef.current = false
          actions.newChange(element)
        } : undefined}
        onCreateWorktree={actions.openWorktreeCreate}
        onWorktreeActions={actions.openWorktreeActions}
        repoBusy={actions.repoBusy}
        activeWrite={headerWrite}
        sessionPath={repoInfo?.enclosing === true ? state.repo : null}
        status={checkedPaths.length > 1 ? null : status.data}
        capabilities={capabilities}
        refMode={state.ref}
        onRefMode={ref => { update({ ref }) }}
        onRefresh={refreshPanel}
        onSnapshot={snapshotHead && !actions.repoBusy ? openSnapshot : undefined}
        refreshSnapshots={divergedOperations ? 'none' : mixed ? 'pure' : colocatedCount ? 'none' : 'all'}
        refreshing={panelRefreshing}
        refreshShortcut={refreshShortcut}
        onManageRepositories={reposShown ? undefined : restoreFocus => { setRepositoryManagement({ scopeId, restoreFocus }) }}
        onSync={() => { void actions.sync() }}
        onSyncMenu={currentGitRepo === null || repoInfo === null ? undefined : (point, element) => {
          const branch = status.data?.branch
          const view = viewByPath.get(currentGitRepo)
          actions.openSyncActions({
            scope: 'repository',
            repo: currentGitRepo,
            name: branch?.name ?? repoInfo.name,
            detail: branch?.upstream ?? repoInfo.name,
            upstream: branch?.upstream ?? null,
            hasRemotes: view === undefined ? undefined : view.remotes.length > 0,
          }, point, { element })
        }}
        branches={branches.list}
        branchesStatus={branches.status}
        branchesError={branches.error}
        branchesTruncated={branches.truncated}
        onLoadBranches={loadBranches}
        onSwitchBranch={actions.switchBranch}
        onBranchActions={actions.openBranchActions}
        onBrowseRefs={naming ? element => {
          pendingReadyFocusRef.current = false
          actions.browseNames(element)
        } : baseCapabilities?.branchOps ? element => actions.browseRefs({ kind: 'branch' }, element) : undefined}
        onWorkingCopyRef={naming ? timelineRefActions : undefined}
        onRestoreFocus={() => { if (!restoreNavFocus()) pendingReadyFocusRef.current = true }}
        notice={panelResult || notice?.domain === 'worktree' ? null : notice}
        allRepositoryCount={allScope ? repositories.list.length : null}
        t={t}
        locale={locale}
      />
      {notes}
      {repositories.status === 'error' ? (
        <div className="vcs-center">
          <p className="vcs-empty-title">{discoveryToolMissing ? t('error.vcsMissing') : t('repositories.error')}</p>
          <p className="vcs-note">{discoveryToolMissing ? t('error.vcsMissingHint') : errorMessage(t, repositories.error)}</p>
          <button type="button" className="vcs-button" onClick={refreshPanel}>{t('error.retry')}</button>
        </div>
      ) : repositories.status === 'loading' ? (
        // Nothing is known yet, not even the backend: draw the columns as they
        // will be, so the panel settles in place instead of popping in.
        <TimelineSkeleton rowHeight={ROW_HEIGHT} label={t('loading.repositories')} />
      ) : state.repo === null ? (
        <div className="vcs-center">
          <p className="vcs-empty-title">{t('empty.repository')}</p>
          <p className="vcs-note">{t('empty.repositoryHint')}</p>
        </div>
      ) : activeTimeline}
    </section>
  )

  const currentCopy = entryCheckout && workingCopy?.colocated && status.status !== 'error'
    && selectedTree?.path === state.repo && detailNode === workingCopyId
  const reviewed = review.kind === 'reviewed' && review.repo === state.repo
  const openingCopy = review.kind === 'opening' || review.kind === 'checking'
    || (reviewed && review.head !== workingCopyId && settledStatusKey !== statusKey)
  const blockedCopy = review.kind === 'blocked' && review.repo === state.repo && review.head === workingCopyId ? review : null

  const stepBody = repositories.status === 'loading' ? (
    <>{bareStepHeader}<TreeSkeleton /></>
  ) : repositories.status === 'error' || state.repo === null ? bareStepHeader : allScope ? (
    selectedActivity === null || activityRepo === undefined
      ? <>{bareStepHeader}{activityBusy || activity.status === 'idle' ? <TreeSkeleton label={t('changes.loading')} /> : null}</>
      : <ActivityDetail
        key={selectedActivity.key} row={selectedActivity} repository={activityRepo} memory={activityReading.current}
        onReveal={revealActivity} api={api} split={state.split} wrap={state.wrap}
        onToggleSplit={split => { update({ split }) }} onToggleWrap={wrap => { update({ wrap }) }}
        diffStyle={state.diffStyle} onSetDiffStyle={diffStyle => { update({ diffStyle }) }}
        cursorInView={state.cursorInView} onToggleCursorInView={cursorInView => { update({ cursorInView }) }}
        wholeFile={state.wholeFile} onToggleWholeFile={toggleWholeFile}
        folded={stepFolded} layout={layoutAt('step')} onLeaveNav={leaveDetail}
        onSelectCommit={selectActivityParent} isLoaded={isActivityCommitLoaded} onSettled={onDetailSettled}
        revision={activity.revision} cache={activityDiffCache.current} detailCache={activityDetailCache.current}
        control={detailControl} t={t} locale={locale}
        />
  ) : missingTool ? <>{bareStepHeader}{showTimeline ? null : missingToolMessage}</>
    : detailNode === null || state.node === WORKTREE || state.node === WORKING_COPY
    || (currentCopy && openingCopy && !openFile)
    || (selectedStashSha !== null && baseCapabilities?.stashOps !== true)
    || (worktreePath(state.node) !== null && selectedTree === null) ? (
      <>
        {bareStepHeader}
        {commitBased && selectedTree !== null && detailStatus.status === 'error'
          ? <p className="vcs-note" role="alert">{t('changes.error')} {errorMessage(t, detailStatus.error)}</p>
          : <TreeSkeleton label={t('changes.loading')} />}
      </>
    ) : (
      <DetailPane
        key={`${state.repo}|${state.node}|${handoff.current}`}
        api={detailApi}
        repo={detailRoot as string}
        node={detailNode}
        worktree={selectedWorktree}
        workingCopies={summary?.workingCopies ?? (commitBased && selectedTree !== null ? [selectedTree] : NO_WORKTREE_ROWS)}
        snapshotError={commitBased && selectedTree !== null && detailStatus.status === 'error' ? detailStatus.error : null}
        worktreePrompt={currentCopy && (!reviewed || review.head !== workingCopyId) && <>
            {blockedCopy ? <p role="alert">{withSnapshot(t, blockedCopy.error,
              snapshotFailure(blockedCopy.error, blockedCopy.submitted, t, locale))}</p> : <p role="status">{t('snapshot.note')}</p>}
            <Button size="sm" variant="outline" data-snapshot-read="" onClick={() => {
              acceptCopy(workingCopyId)
              pendingRestoreFocusRef.current = true
            }}>{t('snapshot.read')}</Button>
            <Button size="sm" data-snapshot="" disabled={!snapshotHead || actions.repoBusy}
              onClick={event => openSnapshot(event.currentTarget)}>{t('snapshot.action')}</Button>
          </>}
        showCurrentHead={showCurrentHead}
        summary={summary}
        stashEntry={selectedStash ?? null}
        status={detailStatus.data}
        statusState={detailStatus.status as DetailStatusState}
        statusError={detailStatus.error}
        dirChildren={dirChildren}
        loadingDirs={loadingDirs}
        dirs={state.dirs}
        collapsed={state.collapsed}
        onToggleDir={toggleRow}
        folds={state.folds}
        onToggleFold={toggleFold}
        onSetFolds={folds => { update({ folds }) }}
        context={state.context}
        onSetContext={setContext}
        wholeFile={state.wholeFile}
        onToggleWholeFile={toggleWholeFile}
        split={state.split}
        wrap={state.wrap}
        onToggleSplit={split => { update({ split }) }}
        onToggleWrap={wrap => { update({ wrap }) }}
        diffStyle={state.diffStyle}
        onSetDiffStyle={diffStyle => { update({ diffStyle }) }}
        cursorInView={state.cursorInView}
        onToggleCursorInView={cursorInView => { update({ cursorInView }) }}
        files={files}
        mergeStaging={state.mergeStaging}
        onToggleStageLayout={(mergeStaging, anchor, folds) => {
          anchorRef.current = anchor
          update({ mergeStaging, anchor, folds })
        }}
        folded={stepFolded}
        layout={layoutAt('step')}
        onLeaveNav={leaveDetail}
        onSelectCommit={selectCommit}
        isLoaded={sha => commitIndex.has(sha)}
        onMissing={onMissing}
        onSettled={onDetailSettled}
        revision={selectedStashSha !== null ? stashRevision : selectedTree === null ? manual.history : revision}
        backgroundDiffRevision={selectedTree === null ? undefined : backgroundDiffRevision}
        onInteractionChange={setDetailInteracting}
        cache={diffCacheRef.current}
        detailCache={detailCacheRef.current}
        initialAnchor={anchorRef.current}
        onReading={onReading}
        control={detailControl}
        capabilities={capabilities}
        onStage={canStage ? actions.stage : undefined}
        onStageHistory={canStage ? actions.stageHistory : undefined}
        onSaveStash={canStage && capabilities?.stashOps === true ? actions.openStashSave : undefined}
        onStashActions={timelineStashActions}
        stageDisabled={actions.repoBusy || refreshing !== null || detailStatus.status !== 'ready'}
        toolsStart={detailChange?.changeId ? (
          <ChangeActionsButton label={t('change.actions', { id: shortChangeId(detailChange.changeId) })}
            open={(point, element) => openChangeActions(detailChange.sha, point, element)} />
        ) : undefined}
        onRefActions={timelineRefActions}
        t={t}
        locale={locale}
      />
    )

  const stepColumn = (width: number | null) => (
    <section
      key="step"
      className="vcs-column vcs-content"
      data-column="step"
      data-flex={width === null ? '' : undefined}
      style={width === null ? undefined : { width: `${width}px` }}
    >
      {stepBody}
    </section>
  )

  /** The divider after a column: it resizes a fixed Repositories or History column. */
  const dividerAfter = (id: ColumnId, width: number | null) => (width === null ? (
    <span key={`${id}-divider`} className="vcs-divider" aria-hidden="true" />
  ) : id === 'repos' ? (
    <PaneResizer
      key="repos-resizer" className="vcs-resizer" label={t('overview.resize')} value={width} min={OVERVIEW_MIN} max={OVERVIEW_MAX}
      onResize={overviewWidth => { update({ overviewWidth }) }}
    />
  ) : id === 'history' ? (
    <PaneResizer
      key="history-resizer" className="vcs-resizer" label={t('panel.resize')} value={width} min={SIDEBAR_MIN} max={SIDEBAR_MAX}
      onResize={sidebarWidth => { update({ sidebarWidth }) }}
    />
  ) : <span key={`${id}-divider`} className="vcs-divider" aria-hidden="true" />)

  return (
    <div
      ref={rootRef}
      className="vcs-root"
      data-narrow={narrow ? 'true' : undefined}
      data-columns={columns.map(column => column.id).join(' ')}
      data-tiled={tiled ? 'true' : undefined}
      tabIndex={-1}
      onFocus={event => {
        panelOwnsFocusRef.current = true
        if (showingGitView) return
        const zone = zoneOf(event.target, rootRef.current)
        if (zone !== null) navZoneRef.current = zone
      }}
      onBlur={event => {
        if (event.relatedTarget !== null && event.relatedTarget !== undefined && !rootRef.current?.contains(event.relatedTarget)) {
          panelOwnsFocusRef.current = false
        }
      }}
      onMouseDown={onMouseDown}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      {gitSelection && gitCurrent && (
        <GitViewPanel key={gitSelection.target.viewKey} selection={gitSelection} scopeId={scopeId}
          name={[...new Set([repoInfo?.name, checkedTrees[0].name])].filter(Boolean).join(' · ')}
          initial={state} visible={visible} width={width} t={t} locale={locale}
          refresh={gitCurrent.refresh} hostRefresh={hostRefresh} confirming={confirmingGit} reviewStaged={gitCurrent.mode === 'review'}
          snapshotHead={actions.repoBusy || refreshing !== null ? null : snapshotHead}
          onBack={() => closeGitView(false)}
          onGone={() => {
            if (confirmingGit) setGitPage(current => current && { ...current, mode: 'stale' })
            else closeGitView(true)
          }}
          onInvalidate={() => setGitPage(current => current?.mode === 'confirming' ? { ...current, mode: 'stale' } : current)}
          onUpdate={head => {
            if (actions.repoBusy || snapshotHead !== head || gitRoot !== state.repo) return closeGitView(true)
            setGitPage({ ...gitCurrent, mode: 'confirming' })
            actions.openSnapshot(rootRef.current?.querySelector<HTMLButtonElement>('[data-git-view-open]') ?? null)
          }} />
      )}
      {showingOperations && operationRoot && operationKind && (
        <OperationHistory key={operationKey} api={operationRoot === state.repo ? api : siblingApi}
          repo={operationRoot} kind={operationKind} t={t} locale={locale}
          initialSearch={operations.search} refreshKey={operations.refresh}
          writable={sessionScope === true && visible && repositoryReady && repoInfo.enclosing === true
            && checkedPaths.length === 1 && operationRoot === state.repo && !actions.repoBusy}
          onChanged={refused => { refresh(refused && operationKind === 'jj' ? 'readback' : 'change', operationRoot) }}
          onClose={() => { setOperations(null); setFocusTick(value => value + 1) }}
          onLocate={sha => {
            setOperations(null)
            update({ ref: 'all' })
            locateName(sha)
          }} />
      )}
      <div className="vcs-columns" hidden={showingOperations || showingGitView}>
        {columns.flatMap((column, index) => [
          column.id === 'repos' ? reposColumn(column.width)
            : column.id === 'history' ? historyColumn(column.width) : stepColumn(column.width),
          ...(index < columns.length - 1 ? [dividerAfter(column.id, column.width)] : []),
        ])}
      </div>
      {showingOperations || showingGitView ? null : panelResult && notice.domain === 'name' ? (
        <div className="vcs-notice vcs-panel-result vcs-notice-info" data-name-result="" role="status">
          {notice.text}
          {notice.moved && <>
            {' '}<Button size="sm" data-name-locate="target" onClick={() => { if (notice.moved) locateName(notice.moved.target) }}>
              {t(notice.moved.tag ? 'name.locateTag' : 'name.locateBookmark')}
            </Button>
            {' '}<Button size="sm" data-name-locate="head" onClick={() => { if (notice.moved) locateName(notice.moved.head) }}>
              {t('name.locateHead')}
            </Button>
          </>}
        </div>
      ) : panelResult && conflicts ? (
        <div className="vcs-notice vcs-panel-result vcs-notice-info" role="status">
          {notice.text}{' '}{conflicts.files?.length ? formatPlural(t, 'change.conflictFiles', conflicts.files.length, locale)
            : t('change.hasConflicts')}
          {' '}<Button size="sm" data-change-conflicts="" aria-disabled={!canShowConflicts || undefined} onClick={showConflicts}>
            {t('change.viewConflicts')}
          </Button>
        </div>
      ) : panelResult ? (
        <p className={`vcs-notice vcs-panel-result${notice.tone === 'info' ? ' vcs-notice-info' : ''}`}
          role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.text}</p>
      ) : null}
      {!showingGitView && <ProgressLine busy={progressBusy} label={headerWrite !== null ? t(writeReason(headerWrite)) : t('top.refreshing')} />}
      {manageCurrentRepositories ? (
        <RepositoryConfigDialog
          api={api}
          cwd={repositories.cwd}
          repositories={repositories.list}
          truncation={repositories.truncation}
          onCancel={closeRepositoryManagement}
          onSaved={() => {
            closeRepositoryManagement()
            refresh('repositories')
          }}
          t={t}
          locale={locale}
        />
      ) : null}
      {actionsMenu && actions.browser?.domain === 'name' ? (
        <div className="vcs-ref-browser-menu" onKeyDown={event => {
          if (event.key !== 'Tab') return
          event.preventDefault()
          event.stopPropagation()
          actions.closeMenu(true)
        }}>{actionsMenu}</div>
      ) : actionsMenu}
      {actions.dialog === null ? null : actions.dialog.domain === 'branch' ? (
        <BranchDialog
          key={`${actions.dialog.kind}:${actions.dialog.branch}`}
          {...dialogCommon}
          api={api}
          request={actions.dialog}
          branches={branches.list}
          loadBranches={(tileAnchorActions ? baseCapabilities : capabilities)?.branchSwitch === true ? loadBranches : undefined}
          onClearError={actions.clearDialogError}
          onConfirm={actions.confirmDialog}
        />
      ) : actions.dialog.domain === 'sync' ? (
        <PublishDialog
          key={actions.dialog.repo}
          {...dialogCommon}
          blocked={actions.inFlight.has(actions.dialog.repo) && !actions.dialogWriting}
          api={api}
          repo={actions.dialog.repo}
          onConfirm={actions.confirmPublish}
        />
      ) : actions.dialog.domain === 'refs' ? (
        actions.dialog.kind === 'browse' ? null : actions.dialog.kind === 'form' ? (
          <RefOperationDialog {...dialogCommon} key={`${actions.dialog.action}:${actions.dialog.target.name}`}
            api={api} repo={actions.dialog.repo} target={actions.dialog.target} expected={actions.dialog.expected}
            created={actions.dialog.created} action={actions.dialog.action} onClearError={actions.clearDialogError} onConfirm={actions.confirmRef} />
        ) : (
          <Dialog titleId="vcs-ref-lookup" title={actions.dialog.target.name} busy={false}
            onCancel={actions.cancelDialog} onSubmit={() => {}}>
            {actions.dialogError ? <p role="alert" className="vcs-dialog-error">{errorMessage(t, actions.dialogError)}</p>
              : <p role="status" className="vcs-dialog-busy">{t('branch.working')}</p>}
            <div className="vcs-dialog-actions"><Button onClick={actions.cancelDialog}>{t('branch.cancel')}</Button></div>
          </Dialog>
        )
      ) : actions.dialog.domain === 'name' ? (
        actions.dialog.kind === 'browse' ? null : (
          <NameDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale} onRefusal={actions.onGuardRefusal}
            onConfirm={actions.confirmName} onClearError={actions.clearDialogError} onDraft={actions.saveNameDraft} />
        )
      ) : actions.dialog.domain === 'revision' ? (
        <RevisionDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale}
          onRefusal={workingCopy?.colocated ? actions.onGuardRefusal : undefined}
          commits={commits} onConfirm={actions.confirmRevision} />
      ) : actions.dialog.domain === 'change' && actions.dialog.kind === 'snapshot' ? (
        <SnapshotDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale}
          invalidated={confirmingGit && (!gitCurrent || gitCurrent.mode === 'stale')}
          onReviewGit={gitCurrent && confirmingGit ? () => {
            actions.cancelDialog()
            setGitPage({ ...gitCurrent, mode: 'review' })
          } : undefined}
          onConfirm={actions.confirmSnapshot} />
      ) : actions.dialog.domain === 'change' && actions.dialog.kind !== 'new' ? (
        <ChangeTargetDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale} onRefusal={actions.onGuardRefusal}
          onConfirm={actions.confirmChangeTarget} />
      ) : actions.dialog.domain === 'change' ? (
        <Dialog {...dialogCommon} titleId="vcs-new-change-title" title={t('change.new')} repo={actions.dialog.repo}
          canSubmit={newChangeHead === actions.dialog.impact.head} cancelAutofocus
          busyLabel={t('change.working')} confirmLabel={t('change.new')} onSubmit={actions.confirmChange}>
          <p className="vcs-dialog-text">{t('change.conflict', {
            workspace: actions.dialog.impact.workspace, id: shortChangeId(actions.dialog.impact.changeId),
          })}</p>
        </Dialog>
      ) : actions.dialog.domain === 'worktree' ? (
        <WorktreeDialog
          key={`${actions.dialog.repo}:${actions.dialog.kind}:${actions.dialog.kind === 'create' ? actions.dialog.detach ?? '' : ''}`}
          {...dialogCommon}
          request={actions.dialog}
          branches={branches.list.filter(branch => !branch.current && !branch.occupied
            && !worktrees.some(tree => tree.branch === branch.name))}
          branchesStatus={branches.status}
          branchesError={branches.error}
          branchesTruncated={branches.truncated}
          loadBranches={loadBranches}
          onConfirm={actions.confirmWorktree}
        />
      ) : actions.dialog.domain === 'stash' ? (
        <StashDialog
          key={actions.dialog.kind === 'push' ? actions.dialog.repo : `${actions.dialog.kind}:${actions.dialog.stash.sha}`}
          {...dialogCommon}
          api={api}
          request={actions.dialog}
          onConfirm={actions.confirmStash}
          onBranch={actions.branchFromStash}
          onClearError={actions.clearDialogError}
          onMissing={refreshMissingStash}
          locale={locale}
        />
      ) : (
        <CommitDialog
          key={`${actions.dialog.kind}:${actions.dialog.sha}`}
          {...dialogCommon}
          request={actions.dialog}
          onClearError={actions.clearDialogError}
          onConfirm={actions.confirmDialog}
        />
      )}
      {actions.browser?.domain === 'name' ? (
        <div hidden={actions.browser !== actions.dialog}>
          <NameBrowser repo={actions.browser.repo} commits={commits} t={t} onCancel={actions.cancelDialog}
            suspended={actions.browser !== actions.dialog || actions.menu !== null} open={actions.openChangeActions}
            onLocate={sha => { resetActionsUi(); locateName(sha) }}
            hasMore={log.hasMore} loading={log.loadingMore} loadMore={() => { void loadMore() }} />
        </div>
      ) : actions.browser && (
        <div key="ref-browser" hidden={actions.browser !== actions.dialog}>
          <RefBrowser {...actions.browser.options} repo={actions.browser.repo} api={api} busy={actions.repoBusy}
            suspended={actions.browser !== actions.dialog} readOnly={!showCurrentHead && !tileAnchorActions}
            choices={actions.choices} onChoose={actions.chooseRef} t={t} onCancel={actions.cancelDialog}
            onLocate={sha => {
              if (!state.repo) return
              resetActionsUi()
              cancelTurnNavigation()
              if (tiled) setTiled(false)
              revealInRepository(state.repo, sha, true)
            }} />
        </div>
      )}
    </div>
  )
}

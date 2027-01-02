/**
 * The version control panel, drawn as a right-Sidebar tab.
 *
 * `RepoAtelier` keys `RepoAtelierSession` by `scopeId` so switching scopes
 * remounts cleanly and hydrates frame 0 synchronously from `sessionStorage`
 * and the warm `WorkspaceCache`. Data reads live in `useRepositoryData`, focus
 * intents in `usePanelFocus`, tile layout/motion in `useTileController`,
 * untracked-directory expansion in `useUntrackedDirectories`, and dialogs/menus
 * in `RepoDialogs`.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { PaneResizer } from '@miorin/workbench-ui/layout'
import { withContext } from '@miorin/workbench-ui/diff'
import type { LineRange } from '@miorin/workbench-ui/diff'
import type { ActivityEntry } from '../core/activity.js'
import type { StashEntry } from '../core/stash-types.js'
import { createApi } from './api.js'
import type { ApiFailure, CommitNode, StatusData, WorktreeInfo } from './api.js'
import { columnLayout, isShown, LAYOUT_COLUMNS } from './columns.js'
import type { ColumnId, PanelLayout } from './columns.js'
import { ProgressLine } from './ColumnHeader.jsx'
import type { FoldedColumn } from './ColumnHeader.jsx'
import { onPanelCommand } from './commands.js'
import type { DiffFetchResult } from './detail/ChangeTree.jsx'
import { CodeFrame, createCodeFrame } from './detail/CodeFrame.jsx'
import { DetailPane, detailCacheKey } from './detail/DetailPane.jsx'
import type { DetailPaneControl, DetailStatusState, FileLayer, RevisionState, StepFacts } from './detail/DetailPane.jsx'
import { DiffRenderMenu } from './detail/DiffRenderMenu.jsx'
import type { FileAccess, OpenFile } from './detail/FilePane.jsx'
import type { FileSteps } from './detail/organize.js'
import type { ReadingLines } from './detail/reading-line.js'
import type { CreateEditor } from './editor/editor.js'
import { errorMessage, formatPlural, sessionRelativePath } from './format.js'
import { GitViewPanel, useGitSelection } from './GitViewPanel.jsx'
import {
  applyReadingSnapshot, extractReadingSnapshot, onReadingHandoff, pendingRevealNode, registerReadingReader,
} from './handoff.js'
import { ActivityDetail } from './history/ActivityDetail.jsx'
import type { ActivityReading } from './history/ActivityDetail.jsx'
import { activityNode, activitySelection, buildActivity, entryKey } from './history/activity-model.js'
import type { ActivityStop } from './history/activity-model.js'
import { ActivityTimeline, activityRepositories } from './history/ActivityTimeline.jsx'
import { allowPictures, createAuthorPictures, usePicturesAllowed } from './history/author-pictures.js'
import { indexCommits } from './history/commits.js'
import { buildGraph } from './history/layout.js'
import { graphInput, indexTimelineRows, nodeAt, rowOf, timelineRows } from './history/timeline-model.js'
import type { WorktreeHead } from './history/timeline-model.js'
import { ROW_HEIGHT, Timeline } from './history/Timeline.jsx'
import type { CommitActionsHandler, RefActionsHandler, StashActionsHandler } from './history/Timeline.jsx'
import type { OpenStep } from './history/TimelineRows.jsx'
import { useActivity } from './history/useActivity.js'
import type { TimelineControl } from './history/useTimelineNavigation.js'
import { HistoryHeader } from './HistoryHeader.jsx'
import {
  changeStep, findAncestor, isEditableTarget, isOverlayOrMenuTarget, isOverlayTarget, movement, rowStep, zoneOf,
} from './keys.js'
import { LayoutMenu } from './LayoutMenu.jsx'
import type { ViewJump } from './LayoutMenu.jsx'
import { OperationHistory } from './OperationHistory.jsx'
import { tileDirectActions, writeReason } from './overview/directActions.js'
import type { TileDirectAction } from './overview/directActions.js'
import {
  pointerTarget, repositoryView, selectedPointerId, stashPointerTarget, TURN_LIST_FILTERS, withoutTurnFilter,
} from './overview/model.js'
import type { ListFilters, PointerView, SkeletonTag } from './overview/model.js'
import { reducedMotion } from './overview/motion.js'
import { OverviewPane } from './overview/OverviewPane.jsx'
import type { OverviewControl } from './overview/OverviewPane.jsx'
import { ReposHeader, scopeName } from './overview/ReposHeader.jsx'
import { StateChips } from './overview/StateChips.jsx'
import { TiledView } from './overview/TiledView.jsx'
import type { TiledControl } from './overview/TiledView.jsx'
import { useOverview } from './overview/useOverview.js'
import { useTileHistories } from './overview/useTileHistories.js'
import type { AtelierPrimitives, ShortcutHint } from './primitives.js'
import { AtelierProvider } from './provider.js'
import { RepoDialogs } from './RepoDialogs.jsx'
import { RepositoryPath } from './RepositoryName.jsx'
import { TimelineSkeleton, TreeSkeleton } from './skeleton.jsx'
import { snapshotFailure } from './SnapshotDialog.jsx'
import { stashNode, stashSha } from './stash.js'
import type { StashTarget } from './stash.js'
import {
  expandActivity, nodePatch, OVERVIEW_MAX, OVERVIEW_MIN, OVERVIEW_WIDTH, saveState, WORKING_COPY, WORKTREE, worktreeNode, worktreePath,
} from './state.js'
import type { PanelState, ReadingAnchor } from './state.js'
import { buildTabTitleSnapshot } from './tab-title.js'
import type { TabTitleSnapshot } from './tab-title.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'
import { useAutoFetch } from './useAutoFetch.js'
import { useElementWidth } from './useElementWidth.js'
import { usePanelFocus } from './usePanelFocus.js'
import { useRepoActions } from './useRepoActions.js'
import type { MenuPoint, Notice, RepoWrite } from './useRepoActions.js'
import {
  hydrateFromWorkspace, IDLE_STATUS, parseSelectedNode, statusReadKey, useRepositoryData,
} from './useRepositoryData.js'
import type { RepositoryDataCallbacks } from './useRepositoryData.js'
import { useTileController } from './useTileController.js'
import { useUntrackedDirectories } from './useUntrackedDirectories.js'
import { useVcsWatch } from './useVcsWatch.js'
import type { PanelRefresh } from './useVcsWatch.js'
import type { WorkspaceCache } from './workspace-cache.js'
import { attachWorkingCopies, checkedWorktrees, preferredViewNode, repositoryWorktrees, sharedRefs, workingCopyLabel, worktreeRefLabel } from './worktrees.js'
import { withSnapshot } from './writeProtection.js'

/** Below this width the tiles draw one column of pointers at a time. */
const NARROW_WIDTH = 760
/** How long the tiles take to move into place before automatic fetches sample the rows on show. */
const LAYOUT_MOTION_MS = 280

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

const NO_WORKTREE_ROWS: readonly ViewWorktree[] = Object.freeze([])
const NO_STASHES: readonly StashEntry[] = Object.freeze([])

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

/** Minimal repository identity handed to host-supplied title-row actions. */
export interface RepositoryActionTarget {
  readonly name: string
  readonly path: string
}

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
  /** Optional host-supplied actions at the end of a single repository's title row, before the layout control. */
  repositoryActions?: ((repository: RepositoryActionTarget) => ReactNode) | undefined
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
  /** CSS custom property prefix supplied to the panel subtree (e.g. `'--dsw-'`). */
  tokenPrefix?: string | undefined
  /** Host UI primitives supplied to the panel subtree; `null` uses local fallbacks. */
  primitives?: AtelierPrimitives | null | undefined
  /** Lazy loader for the file-layer text editor factory; defaults to importing CodeMirror on demand. */
  loadEditor?: (() => Promise<CreateEditor>) | undefined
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

/** A pointer's request waiting for its repository to become current and readable. */
type PointerActionRequest = { pointer: PointerView } & (
  | { kind: 'menu'; point: MenuPoint; element: HTMLElement | null }
  | { kind: 'direct'; action: TileDirectAction['action']; restore: () => void }
)

/** Render the version control panel for one Session, keying state per `scopeId`. */
export function RepoAtelier(props: RepoAtelierProps) {
  const { tokenPrefix, primitives } = props
  const session = <RepoAtelierSession key={props.scopeId} {...props} />
  return tokenPrefix !== undefined || primitives !== undefined
    ? <AtelierProvider tokenPrefix={tokenPrefix} primitives={primitives}>{session}</AtelierProvider>
    : session
}

function RepoAtelierSession({
  scopeId, sessionScope, t, locale, visible = true, focusRequest = 0, presentation, turnGraph, headerLeading, repositoryActions, viewJump, refreshShortcut,
  cache, workspaceKey, activityAt, refresh: hostRefresh, loadEditor, onTitleChange,
}: RepoAtelierProps) {
  const graphRevision = turnGraph?.scopeId === scopeId ? turnGraph.revision : 0
  const [initial] = useState(() => hydrateFromWorkspace(scopeId, cache, workspaceKey, graphRevision))
  const [state, setState] = useState<PanelState>(initial.state)
  const stateRef = useRef<PanelState>(state)
  stateRef.current = state
  const sessionRef = useRef(scopeId)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const width = useElementWidth(rootRef)

  // Live reading positions: written on every scroll, persisted lazily.
  const anchorRef = useRef<ReadingAnchor | null>(state.anchor)
  const timelineScrollRef = useRef(state.timelineScroll)
  const overviewScrollRef = useRef(state.overviewScroll)
  const activityScrollRef = useRef(state.activityScroll)
  const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [opened, setOpened] = useState<{ repo: string | null; file: OpenFile } | null>(null)
  const [operations, setOperations] = useState<{ key: string; search: string; refresh: number } | null>(null)
  const [readingLines] = useState<ReadingLines>(() => new Map())
  const [fileSteps] = useState<FileSteps>(() => new Map())
  const fileSearch = useRef('')
  const handoff = useRef(0)
  const [activityScrollRequest, setActivityScrollRequest] = useState(0)
  const [repositoryManagement, setRepositoryManagement] = useState<RepositoryManagement | null>(null)
  const [turnGraphs, setTurnGraphs] = useState<TurnGraphs>([])
  const [turnGraphUnavailable, setTurnGraphUnavailable] = useState(false)
  const consumedGraph = useRef<TurnGraphNavigation | null>(null)
  const [detailInteracting, setDetailInteracting] = useState(false)
  const [reading, setReading] = useState<ColumnId>('history')
  const [notices, setNotices] = useState<ReadonlyMap<string | null, Notice>>(new Map())
  const [splitFits, setSplitFits] = useState(true)
  const [stepFacts, setStepFacts] = useState<StepFacts | null>(null)
  const [pointerRequestTick, setPointerRequestTick] = useState(0)
  const pendingPointerActionRef = useRef<{ scopeId: string; request: PointerActionRequest } | null>(null)
  const pendingRefs = useRef<{ scopeId: string; path: string; element: HTMLElement; tags?: readonly SkeletonTag[] } | null>(null)
  const pendingRevealRef = useRef<string | null>(null)
  const [codeFrame] = useState(createCodeFrame)
  const covered = useSyncExternalStore(codeFrame.subscribe, codeFrame.covered)
  const activityReading = useRef<ActivityReading>(new Map())
  const activityDiffCache = useRef(new Map<string, DiffFetchResult>())
  const activityDetailCache = useRef(new Map<string, RevisionState>())
  const timelineControl = useRef<TimelineControl | null>(null)
  const detailControl = useRef<DetailPaneControl | null>(null)
  const overviewControl = useRef<OverviewControl | null>(null)
  const tiledControl = useRef<TiledControl | null>(null)

  const [clientId] = useState(() => globalThis.crypto.randomUUID?.()
    ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''))
  const api = useMemo(() => createApi(scopeId, { clientId }), [clientId, scopeId])
  const siblingApi = useMemo(() => createApi(scopeId, { worktreeOf: state.repo }), [scopeId, state.repo])

  const update = useCallback((patch: Partial<PanelState>) => {
    setState(previous => ({ ...previous, ...patch }))
  }, [])

  const persisted = useCallback(() => ({
    ...stateRef.current,
    anchor: anchorRef.current,
    timelineScroll: timelineScrollRef.current,
    overviewScroll: overviewScrollRef.current,
    activityScroll: activityScrollRef.current,
  }), [])

  const persistSoon = useCallback(() => {
    if (persistTimer.current !== null) return
    persistTimer.current = setTimeout(() => {
      persistTimer.current = null
      saveState(scopeId, persisted())
    }, 300)
  }, [persisted, scopeId])

  useEffect(() => () => {
    if (persistTimer.current !== null) clearTimeout(persistTimer.current)
    saveState(scopeId, persisted())
  }, [persisted, scopeId])

  useEffect(() => {
    saveState(scopeId, persisted())
  }, [persisted, scopeId, state])

  const setNotice = useCallback((next: Notice | null, repo: string | null = stateRef.current.repo) => {
    setNotices(previous => {
      if (next === null && !previous.has(repo)) return previous
      const updated = new Map(previous)
      if (next === null) updated.delete(repo)
      else updated.set(repo, next)
      return updated
    })
  }, [])

  const clearOpened = useCallback(() => { setOpened(null) }, [])
  const dataCallbacksRef = useRef<RepositoryDataCallbacks>({
    resetDirectories: () => undefined,
    abortDirectoryRequests: () => undefined,
    resetActionsUi: () => undefined,
    clearOpened,
    setNotice,
    setReading,
    clearDetailFocusIntent: () => undefined,
    navZoneRef: { current: 'timeline' },
  })

  const data = useRepositoryData({
    initial, scopeId, sessionRef, api, siblingApi, cache, workspaceKey, activityAt, graphRevision,
    state, setState, stateRef, update, persisted, anchorRef, timelineScrollRef, callbacksRef: dataCallbacksRef, t,
  })
  const {
    workspaceEntryRef, repositories, pendingBatchScope, statuses, settledStatusKey, log, manual, background,
    advanceBackground, overviewWriteRevision, editRevision, overviewUpdates, invalidateRepo, fetchUpdates, onFetched,
    settledRepositoriesKey, settledHistoryKey, refreshing, branches, setTargeted, diffCacheRef, detailCacheRef,
    repoInfo, repositoryReady, worktrees, checkedTrees, checkedPaths, statusPath, status, baseCapabilities,
    fetchRevision, readKeys, changedPaths, currentHistory, waitingForRepositories, waitingForSnapshots,
    validHistoryRange, clearBranches, abortBranches, changeBatchScope, refresh, onWorktreeChange,
    resetReadingForNewHead, clearRepoReadState, rememberRepository, hydrateRepoReadState, switchRepo,
    toggleCheckedWorktree, catchUpDomains, loadBranches, loadMore,
  } = data
  const {
    tileAnchorActions, statusReadPathsKey, showCurrentHead,
    historyScope, historyKey, statusScope, statusKey, repositoriesKey,
  } = readKeys

  const notice = notices.get(state.repo) ?? null
  const conflicts = notice?.domain === 'change' ? notice.conflicts : undefined
  const { listFilters } = state
  const setListFilters = useCallback((change: ListFilters | ((filters: ListFilters) => ListFilters)) => {
    setState(previous => {
      const next = typeof change === 'function' ? change(previous.listFilters) : change
      return previous.listFilters === next ? previous : { ...previous, listFilters: next }
    })
  }, [])
  const turnFilter = listFilters.kind === 'turn'
  const manageCurrentRepositories = repositoryManagement?.scopeId === scopeId
  const allScope = state.timelineScope === 'all'
  const panelLayout: PanelLayout = state.layout ?? 'history'
  const tiled = panelLayout === 'tiles'
  const narrow = width > 0 && width < NARROW_WIDTH
  const measured = width > 0
  const columns = columnLayout({ width, layout: panelLayout, reading, reposWidth: state.overviewWidth })
  const reposShown = isShown(columns, 'repos')
  const showTimeline = isShown(columns, 'history')
  const panelResult = !tiled && notice && (notice.domain === 'merge-pending' || notice.domain === 'change' || notice.domain === 'name'
    || notice.domain === 'git-view'
    || ((!showTimeline || covered) && (notice.domain === undefined || !reposShown || notice.domain === 'worktree')))

  const commitBased = baseCapabilities?.workingCopy === 'commit'
  const divergedOperations = commitBased && checkedPaths.some(path => statuses[path]?.error?.code === 'diverged')
  const actionStatus = tileAnchorActions && state.repo !== null ? statuses[state.repo] ?? IDLE_STATUS : status
  const missingTool = !allScope && status.data === null && status.status === 'error' && status.error?.code === 'vcs-missing'
  const capabilities = useMemo(() => showCurrentHead || baseCapabilities === null ? baseCapabilities : {
    ...baseCapabilities, sync: false, branchSwitch: false, branchOps: false, tagOps: false, commitOps: false, stageOps: false, fileEdit: false,
  }, [baseCapabilities, showCurrentHead])

  const canPicture = repositories.avatars === true
  const picturesOn = usePicturesAllowed()
  const pictures = useMemo(() => (canPicture && picturesOn ? createAuthorPictures((repo, sha) => api.avatar(repo, sha)) : null), [api, canPicture, picturesOn])
  const repoPictures = pictures !== null && state.repo !== null ? { pictures, repo: state.repo } : null
  const picturesChoice = canPicture ? { on: picturesOn, onToggle: () => { allowPictures(!picturesOn) } } : undefined

  const treeViews = useMemo<ViewWorktree[]>(() => {
    const heads = new Map<string, string | null>((log.worktreeHeads ?? []).map(tree => [tree.path, tree.head]))
    const anchorCopy = commitBased ? log.commits.find(commit => commit.workingCopy === true)?.sha : undefined
    return checkedTrees.map((tree): ViewWorktree => {
      const readingStatus = statuses[tree.path] ?? IDLE_STATUS
      const branch = readingStatus.data?.branch
      let head: string | null | undefined
      if (commitBased) {
        const observed = readingStatus.data?.workingCopy?.commitId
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
        status: readingStatus.data,
        statusState: readingStatus.status,
      }
    })
  }, [checkedTrees, commitBased, currentHistory, log.commits, log.worktreeHeads, showCurrentHead, state.ref, state.repo, statuses, t, worktrees.length])

  const workspaceViews = commitBased ? treeViews : NO_WORKTREE_ROWS
  const commits = useMemo<ViewCommit[]>(() => {
    if (commitBased) return attachWorkingCopies(log.commits, workspaceViews)
    if (showCurrentHead) return log.commits.map(commit => ({ ...commit, workingCopies: undefined }))
    return log.commits.map(commit => ({ ...commit, refs: sharedRefs(commit.refs ?? []), workingCopies: undefined }))
  }, [commitBased, log.commits, showCurrentHead, workspaceViews])
  const worktreeRows = commitBased ? NO_WORKTREE_ROWS : treeViews
  const stashes = baseCapabilities?.stashOps === true ? log.stashes : NO_STASHES
  const parsedNode = parseSelectedNode(state.node)
  const selectedStashSha = parsedNode.kind === 'stash' ? parsedNode.sha : null
  const selectedStash = selectedStashSha === null ? undefined : stashes.find(stash => stash.sha === selectedStashSha)
  const stashRevision = manual.history + background.history
  const selectedTree = treeViews.find(tree => tree.id === state.node) ?? null
  const selectedWorktree = commitBased ? null : selectedTree
  const detailNode = commitBased && selectedTree !== null ? selectedTree.head : state.node
  const detailRoot = selectedWorktree?.path ?? state.repo
  const detailApi = detailRoot === state.repo ? api : siblingApi
  const detailStatus = selectedTree === null ? status : statuses[selectedTree.path] ?? IDLE_STATUS
  const backgroundDiffRevision = detailStatus.backgroundRevision ?? 0
  const canStage = capabilities?.stageOps === true && selectedWorktree?.path === state.repo
  const canEdit = capabilities?.fileEdit === true && selectedTree?.path === state.repo
  const anchorHead = showCurrentHead ? worktreeRows[0]?.head ?? null : null
  const graphWorktreesKey = JSON.stringify(worktreeRows.map(({ id, head }) => ({ id, head })))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const worktreeHeads = useMemo<WorktreeHead[]>(() => worktreeRows.map(({ id, head }) => ({ id, head })), [graphWorktreesKey])
  const rows = useMemo(() => timelineRows(commits, worktreeHeads, stashes), [commits, worktreeHeads, stashes])
  const rowIndex = useMemo(() => indexTimelineRows(rows), [rows])
  const layout = useMemo(() => buildGraph(graphInput(rows)), [rows])
  const commitIndex = useMemo(() => indexCommits(commits), [commits])

  const foundRow = rowOf(rowIndex, state.node)
  const heldRow = useRef({ node: state.node, row: foundRow })
  if (foundRow >= 0 || heldRow.current.node !== state.node) heldRow.current = { node: state.node, row: foundRow }
  const historySettled = currentHistory && log.status !== 'loading' && settledHistoryKey === historyKey
  const selectedRow = foundRow >= 0 || historySettled ? foundRow : Math.min(heldRow.current.row, rows.length - 1)
  const summaryIndex = detailNode === null ? undefined : commitIndex.get(detailNode)
  const summary = summaryIndex === undefined ? null : commits[summaryIndex] ?? null
  const hasTimelineRows = rows.length > 0

  const activity = useActivity(api, {
    active: allScope && !tiled && visible && repositories.status === 'ready' && repositories.list.length >= 2,
    revalidateKey: JSON.stringify([background.history, background.repositories, background.activity]),
    cached: workspaceEntryRef.current?.activity ?? null,
    onCache: answer => {
      if (workspaceEntryRef.current !== null && cache !== undefined) {
        cache.saveActivity(workspaceEntryRef.current, answer)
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

  const activeSelectedRow = allScope ? activityIndex : selectedRow
  const stepOpen = showTimeline && state.expanded && activeSelectedRow >= 0
  const timelineSettled = allScope ? selectedActivity !== null || activity.status === 'ready' || activity.status === 'error'
    : hasTimelineRows || log.status === 'ready' || log.status === 'error'

  const availableTurnGraphs = useMemo(
    () => turnGraphs.filter(graph => repositories.list.some(entry => entry.path === graph.path)),
    [turnGraphs, repositories.list],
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

  const directories = useUntrackedDirectories({
    api: detailApi,
    root: detailRoot,
    repositoryReady,
    active: !allScope && stepOpen && selectedWorktree !== null,
    backgroundDiffRevision,
    statusData: detailStatus.data,
    dirs: state.dirs,
    stateRef,
    update,
    setNotice,
    t,
    locale,
  })

  // Revision commands target the selected repository. Only a single entry checkout supplies @.
  const workingCopy = status.data?.workingCopy
  const workingCopyId = workingCopy?.commitId
  const revisionMenus = visible && !allScope && !tiled && repositoryReady && commitBased && state.repo !== null
  const entryCheckout = revisionMenus && checkedPaths.length === 1 && checkedPaths[0] === state.repo
  const openingCheckout = entryCheckout && sessionScope === true && repoInfo?.enclosing === true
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

  useEffect(() => {
    if (!conflicts || !entryHead || !workingCopy || notice?.domain !== 'change') return
    if (workingCopy.conflict === false) setNotice(null)
    else if (entryHead !== conflicts.head) {
      const sameChange = conflicts.changeId === workingCopy.changeId
      setNotice(sameChange && workingCopy.conflict ? {
        ...notice, text: '', conflicts: { head: entryHead, changeId: conflicts.changeId },
      } : null)
    }
  }, [conflicts, notice, entryHead, setNotice, workingCopy])

  const nameRoot = revisionMenus && repoInfo?.capabilities?.naming === true && checkedPaths.length ? state.repo : null
  const naming = useMemo(() => nameRoot ? { repo: nameRoot, selected: checkedPaths, head: entryHead } : null,
    [nameRoot, checkedPaths, entryHead])
  const changeTargets = naming !== null || (newChangeHead !== null && repoInfo?.capabilities?.changeTargets === true)

  const focusStateRef = useRef<{
    clearDetail: () => void
    claimOwnership: () => void
    restoreNavFocus: () => boolean
    requestReady: (waitForHost?: boolean) => void
    requestRestore: () => void
    navZoneRef: { current: 'timeline' | 'tree' }
  }>({
    clearDetail: () => undefined,
    claimOwnership: () => undefined,
    restoreNavFocus: () => false,
    requestReady: () => undefined,
    requestRestore: () => undefined,
    navZoneRef: { current: 'timeline' },
  })

  const selectNode = useCallback((node: string | null, chosen: boolean) => {
    if (chosen) focusStateRef.current.clearDetail()
    const patch = nodePatch(stateRef.current, node as string, chosen)
    if ('anchor' in patch) anchorRef.current = null
    if ('dirs' in patch) directories.resetDirectories()
    if (Object.keys(patch).length > 0) update(patch)
  }, [directories.resetDirectories, update])

  const activateTimelineNode = useCallback((node: string) => {
    focusStateRef.current.claimOwnership()
    focusStateRef.current.navZoneRef.current = 'timeline'
    focusStateRef.current.requestRestore()
    selectNode(node, true)
    update({ expanded: true })
  }, [selectNode, update])

  function locateName(sha: string) {
    const index = rowIndex.get(sha)
    if (index === selectedRow) timelineControl.current?.revealSelection()
    pendingRevealRef.current = index === undefined ? sha : null
    activateTimelineNode(index === undefined || !currentHistory ? sha : rows[index].node)
  }

  const getStashDetail = useCallback(({ repo, sha }: StashTarget) => {
    const readingCache = detailCacheRef.current.get(detailCacheKey(repo, stashNode(sha), stashRevision))
    return readingCache?.detail?.kind === 'stash' ? readingCache.detail.stash : undefined
  }, [detailCacheRef, stashRevision])
  const selectStashResult = useCallback((node: string | null) => {
    selectNode(node, node !== null)
    if (stashSha(node) !== null) pendingRevealRef.current = node
  }, [selectNode])
  const refreshMissingStash = useCallback((repo: string) => { refresh('stash-drop', repo) }, [refresh])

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
      if (!focusStateRef.current.restoreNavFocus()) focusStateRef.current.requestReady(false)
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

  const operationRoot = checkedPaths.length === 1 ? checkedPaths[0] : state.repo
  const operationKind = !allScope && !tiled && operationRoot ? baseCapabilities?.operationHistory : undefined
  const operationKey = JSON.stringify([scopeId, state.repo, operationRoot, operationKind, graphRevision])
  const showingOperations = operations?.key === operationKey && !!operationKind
  useEffect(() => {
    if (operations && !showingOperations) setOperations(null)
  }, [operations, showingOperations])

  const gitRoot = repositoryReady && commitBased && repoInfo?.vcs === 'jujutsu' && !allScope && !tiled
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
  useEffect(() => {
    if (gitPage && (confirmingGit ? !snapshotOpen : !gitCurrent)) setGitPage(null)
  }, [gitPage, gitCurrent, confirmingGit, snapshotOpen])

  const hasOpenDialog = showingGitView || showingOperations || actions.dialog !== null || manageCurrentRepositories
  const hasOpenOverlay = hasOpenDialog || actions.menu !== null

  const focus = usePanelFocus({
    rootRef,
    stateRef,
    timelineControl,
    detailControl,
    overviewControl,
    tiledControl,
    visible,
    focusRequest,
    repositoriesStatus: repositories.status,
    repositoryCount: repositories.list.length,
    repo: state.repo,
    missingTool,
    reposShown,
    showTimeline,
    tiled,
    stepOpen,
    covered,
    hasOpenOverlay,
    activeSelectedRow,
    allScope,
    reading,
    turnFilter,
    availableTurnGraphCount: availableTurnGraphs.length,
    timelineSettled,
    graphRevision,
  })
  const {
    navZoneRef, panelOwnsFocusRef, focusIntentRef, bumpFocusTick, clearFocusIntent,
    requestReadyFocus, requestRestoreFocus, requestDetailFocus, requestOverviewFocus,
    restoreNavFocus, onDetailSettled, leaveDetail, onMouseDown, onClick,
  } = focus

  focusStateRef.current = {
    clearDetail: () => { if (focusIntentRef.current.kind === 'detail') clearFocusIntent() },
    claimOwnership: () => { panelOwnsFocusRef.current = true },
    restoreNavFocus,
    requestReady: requestReadyFocus,
    requestRestore: requestRestoreFocus,
    navZoneRef,
  }

  dataCallbacksRef.current = {
    resetDirectories: directories.resetDirectories,
    abortDirectoryRequests: directories.abortDirectoryRequests,
    resetActionsUi,
    clearOpened,
    setNotice,
    setReading,
    clearDetailFocusIntent: focusStateRef.current.clearDetail,
    navZoneRef,
  }

  const openOperations = (search: string) => {
    if (!repositoryReady || actions.repoBusy || !operationKind) return
    if (focusIntentRef.current.kind === 'ready') clearFocusIntent()
    setOperations({ key: operationKey, search, refresh: 0 })
  }

  const openSnapshot = (trigger: HTMLButtonElement) => {
    if (focusIntentRef.current.kind === 'ready') clearFocusIntent()
    actions.openSnapshot(trigger)
  }

  const closeGitView = (gone: boolean) => {
    setGitPage(null)
    if (gone) setNotice({ domain: 'git-view', tone: 'error', text: t('gitView.gone') })
    advanceBackground(['repositories', 'working', 'history'])
    bumpFocusTick()
  }

  // Consume one opening, even if it lands in Git or a read-only selection.
  const { snapshotOnOpen } = actions
  useLayoutEffect(() => {
    if (!visible) {
      if (review !== REOPENING) setReview(REOPENING)
      return
    }
    if (review.kind !== 'opening' && review.kind !== 'checking') return
    if (gitPage || hasOpenDialog || graphRevision || !sessionScope) return setReview(PROMPT)
    if (review.kind === 'checking') {
      if (!openingCheckout || state.repo !== review.repo || workingCopyId !== review.head
        || repositories.configRevision !== review.config || repositories.configError) setReview(PROMPT)
      return
    }
    if (settledRepositoriesKey !== repositoriesKey || repositories.status === 'loading') return
    if (!openingCheckout || !state.repo || repositories.configError || repositories.error) return setReview(PROMPT)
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

  const openChangeActions = (sha: string, point: MenuPoint, element: HTMLElement | null) => {
    if (focusIntentRef.current.kind === 'ready') clearFocusIntent()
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
      if (detailNode !== reference.sha) selectNode(reference.sha, true)
    }
    if (focusIntentRef.current.kind === 'ready') clearFocusIntent()
    actions.openChangeActions(reference.sha, event, anchor as HTMLElement | null, { ...reference, kind: reference.kind })
  } : capabilities?.branchOps === true || capabilities?.tagOps === true
    ? (reference, event, anchor) => { actions.onRefActions(reference, event, anchor as HTMLElement | null) } : undefined
  const timelineCommitActions: CommitActionsHandler | undefined = capabilities?.commitOps === true
    ? (commit, point, anchor) => { actions.openCommitActions(commit as CommitNode, point, anchor as HTMLElement | null) }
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

  const checkoutStatuses = useMemo(() => {
    if (repoInfo?.vcs !== 'git') return []
    if (!repositoryReady || settledStatusKey !== statusKey) return null
    const results: StatusData[] = []
    for (const path of changedPaths) {
      const result = statuses[path]
      if (result?.status !== 'ready' || !result.data?.checkout || result.data.repo?.path !== path) return []
      results.push(result.data)
    }
    return results
  }, [repoInfo?.vcs, repositoryReady, settledStatusKey, statusKey, changedPaths, statuses])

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
    onCache: (nextOverview, coveredPaths) => {
      const entry = workspaceEntryRef.current
      if (!entry) return
      entry.overview = nextOverview
      for (const [path, rev] of coveredPaths) {
        if (entry.pendingOverview.get(path) === rev) entry.pendingOverview.delete(path)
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
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tilePaths = useMemo(() => repositories.list.map(entry => entry.path), [tilePathsKey])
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

  const pointerRepo = allScope ? selectedActivity?.entry.repo ?? null : state.repo
  const pointerNode = allScope ? (selectedActivity === null ? null : activityNode(selectedActivity.entry)) : state.node
  const selectedPointer = selectedPointerId(pointerRepo === null ? undefined : viewByPath.get(pointerRepo), pointerNode)

  const finishOverviewChoice = useCallback((keyboard: boolean, toTimeline: boolean) => {
    if (toTimeline || keyboard) {
      navZoneRef.current = 'timeline'
      if (focusIntentRef.current.kind === 'detail') clearFocusIntent()
    }
    setReading('history')
    if (keyboard) {
      panelOwnsFocusRef.current = true
      requestRestoreFocus(true)
      bumpFocusTick()
    }
  }, [bumpFocusTick, clearFocusIntent, focusIntentRef, navZoneRef, panelOwnsFocusRef, requestRestoreFocus])

  const revealInRepository = useCallback((repo: string, node: string, keyboard: boolean, occupant?: string) => {
    const entry = repositories.list.find(item => item.path === repo)
    if (entry === undefined || (stashSha(node) !== null && entry.capabilities.stashOps !== true)) return
    if (stateRef.current.repo !== entry.path) switchRepo(entry, node)
    else selectNode(node, true)
    const isWorktree = worktreePath(node) !== null
    update({ timelineScope: 'repository', ...(!isWorktree && { ref: 'all' }) })
    if (occupant !== undefined) {
      setState(previous => {
        const catalog = repositoryWorktrees(entry)
        if (!catalog.some(tree => tree.path === occupant)) return previous
        const checked = checkedWorktrees(catalog, previous.worktrees).map(tree => tree.path)
        return checked.includes(occupant) ? previous : { ...previous, worktrees: [...checked, occupant] }
      })
    }
    pendingRevealRef.current = isWorktree ? null : node
    finishOverviewChoice(keyboard, true)
  }, [finishOverviewChoice, repositories.list, selectNode, switchRepo, update])

  const consumeTurnNavigation = useCallback(() => {
    if (turnGraph?.scopeId !== scopeId || turnGraph.revision === 0
      || (consumedGraph.current?.scopeId === scopeId && consumedGraph.current.revision === turnGraph.revision)) return false
    consumedGraph.current = turnGraph
    turnGraph.onConsumed?.()
    return true
  }, [scopeId, turnGraph])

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

  const tiles = useTileController({
    rootRef,
    stateRef,
    overviewControl,
    tiledControl,
    panelOwnsFocusRef,
    focusIntentRef,
    navZoneRef,
    visible,
    measured,
    width,
    presentation,
    tiled,
    reposShown,
    showTimeline,
    stepOpen,
    allScope,
    repo: state.repo,
    reposOrder: state.reposOrder,
    tileExpanded: state.tileExpanded,
    repositoriesList: repositories.list,
    viewByPath,
    tileHistories,
    update,
    setReading,
    requestReadyFocus,
    requestRestoreFocus,
    requestOverviewFocus,
    clearFocusIntent,
    restoreNavFocus,
    revealPointer,
    selectOverviewRepository,
  })

  const requestPointerAction = useCallback((request: PointerActionRequest) => {
    const { pointer } = request
    const entry = repositories.list.find(item => item.path === pointer.repo)
    if (entry === undefined || (pointer.kind === 'stash' && entry.capabilities.stashOps !== true)) return
    pendingPointerActionRef.current = null
    pendingRefs.current = null
    if (stateRef.current.repo !== pointer.repo) switchRepo(entry)
    if (stateRef.current.layout !== 'tiles' && stateRef.current.timelineScope === 'all') update({ timelineScope: 'repository' })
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
    if (stateRef.current.layout !== 'tiles' && stateRef.current.timelineScope === 'all') update({ timelineScope: 'repository' })
    pendingRefs.current = { scopeId, path, element, tags }
    setPointerRequestTick(value => value + 1)
  }, [repositories.list, scopeId, switchRepo, update])

  useEffect(() => onPanelCommand(scopeId, command => {
    if (command !== 'refresh') setGitPage(current => current?.mode === 'reading' || current?.mode === 'review' ? null : current)
    if (command === 'overview') tiles.toggleRepos()
    else if (command === 'refresh') refreshPanelRef.current()
    else tiles.setTiled(stateRef.current.layout !== 'tiles')
  }), [scopeId, tiles.setTiled, tiles.toggleRepos])

  useEffect(() => registerReadingReader(scopeId, () => extractReadingSnapshot(persisted())), [persisted, scopeId])
  useEffect(() => onReadingHandoff(scopeId, ({ snapshot, preserveTiled }) => {
    setGitPage(current => current?.mode === 'reading' || current?.mode === 'review' ? null : current)
    const current = persisted()
    const next = applyReadingSnapshot(current, snapshot, { preserveTiled })
    const repoChanged = current.repo !== next.repo
    const nodeChanged = current.node !== next.node
    if (repoChanged) {
      rememberRepository(current)
      clearRepoReadState(workspaceEntryRef.current !== null)
      if (repositories.status === 'ready') {
        hydrateRepoReadState(next, repositories.list.find(item => item.path === next.repo) ?? null)
      }
      if (next.layout !== 'tiles') setNotice(null, next.repo)
    } else if (nodeChanged) {
      directories.resetDirectories()
    }
    anchorRef.current = next.anchor
    timelineScrollRef.current = next.timelineScroll
    overviewScrollRef.current = next.overviewScroll
    activityScrollRef.current = next.activityScroll
    pendingRevealRef.current = pendingRevealNode(snapshot)
    cancelTurnNavigation()
    setOpened(null)
    handoff.current += 1
    setState(next)
    saveState(scopeId, next)
    if (repositories.status === 'ready') {
      if (next.repo !== null && !repositories.list.some(item => item.path === next.repo)) {
        advanceBackground(['repositories'])
      } else if (next.timelineScope === 'all' && repositories.list.length < 2) {
        advanceBackground(['repositories'])
      }
    }
    requestReadyFocus(false)
  }), [
    advanceBackground, cancelTurnNavigation, clearRepoReadState, directories.resetDirectories, hydrateRepoReadState, persisted,
    rememberRepository, repositories.list, repositories.status, requestReadyFocus, scopeId, setNotice, workspaceEntryRef,
  ])

  useEffect(() => {
    if (capabilities === null) return
    const ranges = Array.isArray(capabilities.ranges) ? capabilities.ranges : []
    if (ranges.length === 0 || ranges.some(range => range.value === state.ref)) return
    update({ ref: capabilities.defaultRange ?? ranges[0].value })
  }, [capabilities, state.ref, update])

  useEffect(() => {
    if (!repositoryReady || detailInteracting || allScope) return
    const current = stateRef.current
    const node = preferredViewNode(current, treeViews, status.data, commitBased)
    if (node !== null && node !== current.node) {
      selectNode(node, current.nodeChosen && (current.node === WORKTREE || current.node === WORKING_COPY))
    }
  }, [allScope, commitBased, detailInteracting, repositoryReady, selectNode, status.data, treeViews])

  const currentGitRepo = repositoryReady && !allScope && repoInfo?.vcs === 'git' ? state.repo : null
  const onWatchReconnect = useAutoFetch({
    api,
    visible: visible && !showingGitView,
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
    visible: visible && !showingGitView && settledRepositoriesKey !== null,
    blocked: actions.repoBusy || hasOpenOverlay || refreshing !== null,
    repositories: settledRepositoriesKey !== repositoriesKey,
    working: repositoryReady && settledStatusKey !== statusKey,
    history: activityBusy || repositoryReady && validHistoryRange && settledHistoryKey !== historyKey,
    activity: activityBusy,
    catchUpDomains,
    onWorkingChange: commitBased ? invalidateCopy : undefined,
    onRefresh: (domains, paths) => {
      if (domains.includes('working')) {
        setTargeted(paths && repoInfo?.vcs === 'git' && settledStatusKey === statusKey
          ? { key: statusReadKey(statusScope, background.working + 1, fetchRevision), paths }
          : null)
      }
      advanceBackground(domains)
    },
    onReconnect: onWatchReconnect,
  })

  useEffect(() => {
    if (graphRevision !== 0) return
    setTurnGraphs(previous => previous.length === 0 ? previous : [])
    setListFilters(withoutTurnFilter)
    setTurnGraphUnavailable(false)
  }, [graphRevision, setListFilters])

  useEffect(() => {
    if (!visible || turnGraph === undefined || settledRepositoriesKey !== repositoriesKey
      || repositories.status !== 'ready' || !consumeTurnNavigation()) return
    const graphs = turnGraph.graphs.filter(graph => repositories.list.some(entry => entry.path === graph.path))
    setTurnGraphUnavailable(graphs.length < turnGraph.graphs.length)
    const choose = turnGraph.graphs.length > 1 && graphs.length > 0
    setTurnGraphs(choose ? turnGraph.graphs : [])
    setListFilters(choose ? TURN_LIST_FILTERS : withoutTurnFilter)
    if (choose) {
      requestReadyFocus(false)
      if (stateRef.current.layout === 'tiles') tiles.setTiled(false)
      else update({ layout: 'repos' })
      setReading('repos')
    } else if (graphs.length === 1) {
      const entry = repositories.list.find(item => item.path === graphs[0].path)
      if (stateRef.current.layout === 'tiles') tiles.setTiled(false)
      if (entry !== undefined && stateRef.current.repo !== entry.path) switchRepo(entry)
      update({ timelineScope: 'repository' })
      finishOverviewChoice(false, true)
      requestReadyFocus(false)
    }
  }, [consumeTurnNavigation, finishOverviewChoice, repositories, repositoriesKey, requestReadyFocus, setListFilters,
    settledRepositoriesKey, switchRepo, tiles.setTiled, turnGraph, update, visible])

  const toggleFold = useCallback((key: string, folded: boolean) => {
    update({ folds: { ...stateRef.current.folds, [key]: folded } })
  }, [update])

  const setContext = useCallback((key: string, ranges: LineRange[]) => {
    update({ context: withContext(stateRef.current.context, key, ranges) })
  }, [update])

  const closeStep = useCallback(() => {
    panelOwnsFocusRef.current = true
    navZoneRef.current = 'timeline'
    requestRestoreFocus()
    anchorRef.current = null
    update({ expanded: false })
  }, [navZoneRef, panelOwnsFocusRef, requestRestoreFocus, update])

  const pressRow = useCallback((index: number) => {
    const node = nodeAt(rows, index)
    if (node === null) return
    if (index === selectedRow && stepOpen) {
      selectNode(node, true)
      closeStep()
    } else activateTimelineNode(node)
  }, [activateTimelineNode, closeStep, rows, selectNode, selectedRow, stepOpen])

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
    if (!sameNode) requestRestoreFocus()
    selectNode(node, true)
    if (sameNode) timelineControl.current?.restoreFocus()
  }, [navZoneRef, panelOwnsFocusRef, requestRestoreFocus, rows, selectNode, selectedRow])

  const moveActivity = useCallback((row: ActivityStop) => {
    panelOwnsFocusRef.current = true
    navZoneRef.current = 'timeline'
    requestRestoreFocus()
    update({ activitySelected: row.key, activityEntry: entryKey(row.entry) })
    setActivityScrollRequest(value => value + 1)
  }, [navZoneRef, panelOwnsFocusRef, requestRestoreFocus, update])

  const pressActivity = useCallback((row: ActivityStop) => {
    if (row.key === selectedActivity?.key && stepOpen) {
      closeStep()
      return
    }
    moveActivity(row)
    update({ expanded: true })
  }, [closeStep, moveActivity, selectedActivity?.key, stepOpen, update])

  const toggleActivity = useCallback((key: string, returnToEvent: boolean) => {
    const index = activityModel.rowIndex.get(key)
    const event = index === undefined ? undefined : activityModel.rows[index]
    if (event?.kind !== 'burst' && event?.kind !== 'batch') return
    setState(previous => ({
      ...previous,
      activityExpanded: previous.activityExpanded.includes(key)
        ? previous.activityExpanded.filter(value => value !== key) : expandActivity(previous.activityExpanded, key),
    }))
    if (returnToEvent) moveActivity(event)
  }, [activityModel, moveActivity])

  const openDetail = useCallback((activityStop?: ActivityStop) => {
    panelOwnsFocusRef.current = true
    if (!allScope && selectedRow < 0 && hasTimelineRows) {
      const first = nodeAt(rows, 0)
      if (first !== null) selectNode(first, true)
    }
    const newActivity = activityStop !== undefined && activityStop.key !== selectedActivity?.key
    if (newActivity) update({ activitySelected: activityStop.key, activityEntry: entryKey(activityStop.entry) })
    requestDetailFocus()
    if (!stepOpen) {
      update({ expanded: true })
      return
    }
    if (newActivity) return
    if (detailControl.current?.focusNav() === true) {
      clearFocusIntent()
      navZoneRef.current = 'tree'
      return
    }
    if (detailControl.current?.isSettled() === true) {
      clearFocusIntent()
      return
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (focusIntentRef.current.kind !== 'detail') return
        if (detailControl.current?.focusNav() === true) {
          clearFocusIntent()
          navZoneRef.current = 'tree'
        } else if (detailControl.current?.isSettled() === true) {
          clearFocusIntent()
        }
      })
    })
  }, [allScope, clearFocusIntent, focusIntentRef, hasTimelineRows, navZoneRef, panelOwnsFocusRef, requestDetailFocus, rows, selectNode, selectedActivity?.key, selectedRow, stepOpen, update])

  const fallbackNodeRef = useRef<string | null>(null)
  fallbackNodeRef.current = preferredViewNode(
    { ...state, node: null, nodeChosen: false },
    treeViews,
    status.data,
    commitBased,
  ) ?? treeViews[0]?.id ?? null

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

  const openFile = !allScope && opened?.repo === state.repo ? opened.file : null
  useEffect(() => { if (allScope) setOpened(null) }, [allScope])
  const canShowConflicts = conflicts && entryHead === conflicts.head && treeViews[0]?.head === conflicts.head
    && capabilities?.browse === true && capabilities.contentRead === true && !actions.repoBusy
  const showConflicts = () => {
    if (!canShowConflicts || !state.repo || !conflicts || hasOpenOverlay) return
    resetActionsUi()
    const node = worktreeNode(state.repo)
    const path = conflicts.files?.[0] ?? null
    selectNode(node, true)
    update({ expanded: true })
    setReading('history')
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
      if (file !== null && !stateRef.current.nodeChosen) update({ nodeChosen: true })
    },
    node: fileNode ?? '',
    dirs: treeDirs,
    onDirs: dirs => { update({ treeDirs: dirs }) },
    lines: readingLines,
    search: fileSearch,
    access: fileAccess,
    loadEditor,
    ignored: canIgnore ? { shown: showIgnored, onToggle: shown => { update({ showIgnored: shown }) } } : undefined,
  }), [canIgnore, fileAccess, fileNode, fileRepo, loadEditor, openFile, readingLines, showIgnored, treeDirs, update])

  useEffect(() => {
    if (allScope) return
    const node = pendingRevealRef.current
      ?? (selectedStash !== undefined && log.hasMore && selectedRow < 0 ? state.node : null)
    if (node === null) return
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
      || (request.kind === 'direct' && (!tiled || tiles.tileTraversal.focus !== pointer.id))) {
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
      actions.openBranchActions({
        kind: 'branch', name: pointer.name, sha: pointer.sha, checkout: pointer.checkout,
        upstream: pointer.upstream, current: actionStatus.data.branch?.name === pointer.name,
      }, point, element)
    } else if (pointer.kind === 'remote' && typeof pointer.remote === 'string' && typeof pointer.branch === 'string') {
      actions.openBranchActions({ kind: 'remote', name: pointer.name, remote: pointer.remote, branch: pointer.branch, sha: pointer.sha }, point, element)
    }
  }, [actions, actionStatus, baseCapabilities, pointerRequestTick, repoInfo, scopeId, setNotice, showCurrentHead,
    state.repo, statusPath, t, tileAnchorActions, tiled, tiles.tileTraversal.focus, update, viewByPath, worktrees])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const composing = (event as ReactKeyboardEvent<HTMLDivElement> & { isComposing?: boolean }).isComposing
    if (event.defaultPrevented || composing === true || isEditableTarget(event.target) || hasOpenOverlay) return
    if (isOverlayTarget(event.target, rootRef.current)) return
    if (tiles.handleLayoutKey(event)) return
    if (isOverlayOrMenuTarget(event.target, rootRef.current)) {
      if (event.key === 'Escape') {
        event.preventDefault()
        restoreNavFocus()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return
      if (movement(event) === null && rowStep(event) === 0 && changeStep(event) === 0) return
    }
    if (zoneOf(event.target, rootRef.current) !== null) return
    const onButton = findAncestor(event.target, rootRef.current, node => (
      typeof node?.tagName === 'string' && node.tagName.toUpperCase() === 'BUTTON'
    )) !== null
    if (onButton && (event.key === 'Enter' || event.key === ' ')) return
    if (event.key === 'Escape' && event.target !== rootRef.current) {
      event.preventDefault()
      restoreNavFocus()
      return
    }
    if (stepOpen && (covered || navZoneRef.current === 'tree')) {
      if (detailControl.current?.handleKeyDown(event) !== true && !covered) timelineControl.current?.handleKeyDown(event)
      return
    }
    if (showTimeline && timelineControl.current?.handleKeyDown(event) === true) return
    if (stepOpen) detailControl.current?.handleKeyDown(event)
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

  const headerWrite: RepoWrite | null = actions.activeWrite
    ?? (refreshing === 'worktree' ? { domain: 'worktree', action: 'create' }
      : refreshing === 'sync' ? { domain: 'sync', action: 'sync' }
        : refreshing === 'stage' ? { domain: 'stage', action: 'stage' }
          : refreshing === 'edit' ? { domain: 'edit', action: 'save' }
            : null)
  const panelRefreshing = allScope ? activity.status === 'loading' || refreshing === 'repositories'
    : refreshing === 'refresh' || refreshing === 'change'
  const cachedEntry = workspaceEntryRef.current
  const cacheCatchingUp = cachedEntry?.repositories?.status === 'ready' && (
    (settledRepositoriesKey !== null && settledRepositoriesKey !== repositoriesKey)
    || (repositoryReady && settledStatusKey !== null && settledStatusKey !== statusKey)
    || (repositoryReady && validHistoryRange && settledHistoryKey !== null && settledHistoryKey !== historyKey)
    || (reposShown && cachedEntry.overview !== null && overviewData.status === 'loading')
  )
  const progressBusy = panelRefreshing || headerWrite !== null || cacheCatchingUp
    || Object.values(statuses).some(entry => entry.status === 'refreshing')

  const scopeIsRepository = !allScope && repoInfo !== null && sessionRelativePath(repositories.cwd, repoInfo.path) === '.'
  const reposContext: FoldedColumn[] = reposShown || scopeIsRepository ? []
    : [{ id: 'repos', label: scopeName(repositories.cwd) || t('overview.title'), detail: repositories.cwd ?? undefined }]
  const fileContext: FoldedColumn[] = [...reposContext, {
    id: 'history',
    label: allScope ? t('all.title')
      : repoInfo === null ? t('top.noRepository') : <RepositoryPath repository={repoInfo} cwd={repositories.cwd} />,
    detail: allScope || repoInfo === null ? undefined : repoInfo.path,
  }]
  const layoutMenu = (
    <LayoutMenu
      layout={panelLayout}
      width={width}
      onLayout={tiles.chooseLayout}
      reading={columns.length < LAYOUT_COLUMNS[panelLayout].length ? { current: columns[0].id, onRead: tiles.openColumn } : null}
      jump={viewJump}
      t={t}
      locale={locale}
    />
  )
  const layoutAt = (id: ColumnId) => (columns[columns.length - 1]?.id === id ? layoutMenu : null)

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
  const reposColumn = (columnWidth: number | null) => (
    <section
      key="repos"
      className="vcs-column vcs-repos-column"
      data-column="repos"
      data-flex={columnWidth === null ? '' : undefined}
      style={columnWidth === null ? undefined : { width: `${columnWidth}px` }}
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
          <div className="vcs-overview-head">
            <StateChips
              counts={tiles.tileCounts}
              active={tiles.tileTraversal.filter}
              mode={{ kind: 'step', index: tiles.tileTraversal.index, total: tiles.tileHits.length, onStep: tiles.stepTraversal }}
              t={t}
              locale={locale}
            />
          </div>
          <TiledView
            columns={tiles.tileColumns}
            overviewData={overviewData}
            fetchUpdates={fetchUpdates}
            cwd={overviewCwd}
            currentRepo={allScope ? null : state.repo}
            expanded={state.tileExpanded}
            filter={tiles.tileTraversal.filter}
            focus={tiles.tileTraversal.focus}
            narrow={narrow}
            inFlight={actions.inFlight}
            notices={notices}
            onFocusPointer={tiles.focusTilePointer}
            onOpenTimeline={(path, pointer) => { tiles.openFromTile(path, pointer) }}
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
  const reposDivider = columns[0].width === null ? null : (
    <PaneResizer
      key="repos-resizer"
      className="vcs-resizer"
      label={t('overview.resize')}
      width={columns[0].width}
      min={OVERVIEW_MIN}
      max={OVERVIEW_MAX}
      onResize={overviewWidth => { update({ overviewWidth }) }}
      onReset={() => { update({ overviewWidth: OVERVIEW_WIDTH }) }}
    />
  )

  const currentCopy = entryCheckout && workingCopy?.colocated && status.status !== 'error'
    && selectedTree?.path === state.repo && detailNode === workingCopyId
  const reviewed = review.kind === 'reviewed' && review.repo === state.repo
  const openingCopy = review.kind === 'opening' || review.kind === 'checking'
    || (reviewed && review.head !== workingCopyId && settledStatusKey !== statusKey)
  const blockedCopy = review.kind === 'blocked' && review.repo === state.repo && review.head === workingCopyId ? review : null

  const stepBody = allScope ? (
    selectedActivity === null || activityRepo === undefined ? null
      : (
        <ActivityDetail
          key={selectedActivity.key} row={selectedActivity} repository={activityRepo} memory={activityReading.current}
          loadEditor={loadEditor}
          onReveal={revealActivity} api={api}
          display={state} onToggleWrap={wrap => { update({ wrap }) }} onSplitFits={setSplitFits} onFacts={setStepFacts}
          frame={codeFrame} folded={fileContext} layout={layoutMenu} onLeaveNav={leaveDetail}
          onSettled={onDetailSettled}
          revision={activity.revision} cache={activityDiffCache.current} detailCache={activityDetailCache.current}
          control={detailControl} t={t} locale={locale}
        />
      )
  ) : detailNode === null || parsedNode.kind === 'legacy-worktree' || parsedNode.kind === 'working-copy'
    || (currentCopy && openingCopy && !openFile)
    || (selectedStashSha !== null && baseCapabilities?.stashOps !== true)
    || (parsedNode.kind === 'worktree' && selectedTree === null) ? (
      commitBased && selectedTree !== null && detailStatus.status === 'error'
        ? <p className="vcs-note" role="alert">{t('changes.error')} {errorMessage(t, detailStatus.error)}</p>
        : <TreeSkeleton label={t('changes.loading')} />
    ) : (
      <DetailPane
        key={`${state.repo}|${state.node}|${handoff.current}`}
        api={detailApi}
        repo={detailRoot as string}
        node={detailNode}
        worktree={selectedWorktree}
        snapshotError={commitBased && selectedTree !== null && detailStatus.status === 'error' ? detailStatus.error : null}
        worktreePrompt={currentCopy && (!reviewed || review.head !== workingCopyId) && (
          <>
            {blockedCopy ? <p role="alert">{withSnapshot(t, blockedCopy.error,
              snapshotFailure(blockedCopy.error, blockedCopy.submitted, t, locale))}</p> : <p role="status">{t('snapshot.note')}</p>}
            <Button size="sm" variant="outline" data-snapshot-read="" onClick={() => {
              acceptCopy(workingCopyId)
              requestRestoreFocus()
            }}>{t('snapshot.read')}</Button>
            <Button size="sm" data-snapshot="" disabled={!snapshotHead || actions.repoBusy}
              onClick={event => openSnapshot(event.currentTarget)}>{t('snapshot.action')}</Button>
          </>
        )}
        showCurrentHead={showCurrentHead}
        summary={summary}
        stashEntry={selectedStash ?? null}
        status={detailStatus.data}
        statusState={detailStatus.status as DetailStatusState}
        statusError={detailStatus.error}
        dirChildren={directories.dirChildren}
        loadingDirs={directories.loadingDirs}
        dirs={state.dirs}
        collapsed={state.collapsed}
        onToggleDir={directories.toggleRow}
        folds={state.folds}
        onToggleFold={toggleFold}
        onSetFolds={folds => { update({ folds }) }}
        context={state.context}
        onSetContext={setContext}
        display={state}
        onToggleWrap={wrap => { update({ wrap }) }}
        onSplitFits={setSplitFits}
        onFacts={setStepFacts}
        files={files}
        mergeStaging={state.mergeStaging}
        onToggleStageLayout={(mergeStaging, anchor, folds) => {
          anchorRef.current = anchor
          update({ mergeStaging, anchor, folds })
        }}
        frame={codeFrame}
        folded={fileContext}
        layout={layoutMenu}
        onLeaveNav={leaveDetail}
        onMissing={onMissing}
        onSettled={onDetailSettled}
        revision={selectedStashSha !== null ? stashRevision : selectedTree === null ? manual.history : manual.working}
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
        stageDisabled={actions.repoBusy || refreshing !== null || detailStatus.status !== 'ready'}
        onRefActions={timelineRefActions}
        t={t}
        locale={locale}
      />
    )

  const step: OpenStep | null = stepOpen ? { row: activeSelectedRow, content: stepBody, facts: stepFacts, onClose: closeStep } : null
  const activeTimeline = allScope ? (
    <ActivityTimeline
      onCopy={actions.copyText} pictures={pictures}
      key={scopeId} model={activityModel} entries={activityEntries} repositories={activityRepos} selectedRow={activityIndex}
      onSelect={pressActivity} onMove={moveActivity} onOpen={openDetail} step={step} onReveal={revealActivity} onToggle={toggleActivity}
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
      selection={state.node}
      onSelectRow={pressRow}
      onMove={moveTimeline}
      onOpen={openDetail}
      step={step}
      pictures={repoPictures}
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
      remoteBookmarks={naming !== null}
      onStashActions={timelineStashActions}
      initialScrollTop={timelineScrollRef.current}
      onScrollOffset={top => {
        timelineScrollRef.current = top
        persistSoon()
      }}
    />
  )

  const historyColumn = (
    <section
      key="history"
      className={repositories.status === 'loading' ? 'vcs-column vcs-sidebar vcs-sidebar-loading' : 'vcs-column vcs-sidebar'}
      data-column="history"
      data-flex=""
    >
      <CodeFrame slot={codeFrame}>
        <HistoryHeader
          folded={reposContext}
          repositoryActions={!allScope && !showingOperations && !showingGitView && !covered && repositories.status === 'ready' && repoInfo !== null && repositoryActions !== undefined
            ? repositoryActions({ name: repoInfo.name, path: repoInfo.path })
            : null}
          layout={layoutAt('history')}
          render={!allScope && state.repo === null ? null : (
            <DiffRenderMenu
              display={state}
              onDisplay={update}
              staging={!allScope && capabilities?.staging === true
                ? { merged: state.mergeStaging, onMerged: mergeStaging => { update({ mergeStaging }) } } : undefined}
              canWhole={allScope ? [...activityRepos.values()].some(repo => repo.capabilities?.contentRead === true)
                : capabilities?.contentRead === true}
              splitFits={splitFits}
              pictures={picturesChoice}
              step={detailControl}
              t={t}
            />
          )}
          gitView={gitSelection && (
            <Button size="sm" variant="outline" data-git-view-open=""
              disabled={hasOpenOverlay || actions.repoBusy || refreshing !== null} onClick={() => {
                if (focusIntentRef.current.kind === 'ready') clearFocusIntent()
                setGitPage({ key: gitKey, mode: 'reading', refresh: 0 })
              }}>{t('gitView.open')}</Button>
          )}
          repository={repoInfo}
          cwd={repositories.cwd}
          worktrees={worktrees}
          checkedPaths={checkedPaths}
          onToggleWorktree={toggleCheckedWorktree}
          onOperations={operationKind ? () => openOperations('') : undefined}
          onRelated={operationKind && detailNode && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(detailNode)
            ? () => openOperations(detailNode) : undefined}
          onNewChange={newChangeHead ? element => {
            if (focusIntentRef.current.kind === 'ready') clearFocusIntent()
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
            if (focusIntentRef.current.kind === 'ready') clearFocusIntent()
            actions.browseNames(element)
          } : baseCapabilities?.branchOps ? element => actions.browseRefs({ kind: 'branch' }, element) : undefined}
          onWorkingCopyRef={naming ? timelineRefActions : undefined}
          onRestoreFocus={() => { if (!restoreNavFocus()) requestReadyFocus(false) }}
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
          <TimelineSkeleton rowHeight={ROW_HEIGHT} label={t('loading.repositories')} />
        ) : state.repo === null ? (
          <div className="vcs-center">
            <p className="vcs-empty-title">{t('empty.repository')}</p>
            <p className="vcs-note">{t('empty.repositoryHint')}</p>
          </div>
        ) : activeTimeline}
      </CodeFrame>
    </section>
  )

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
          initial={state} visible={visible} pictures={repoPictures} picturesChoice={picturesChoice} loadEditor={loadEditor} t={t} locale={locale}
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
          writable={sessionScope === true && visible && repositoryReady && repoInfo?.enclosing === true
            && checkedPaths.length === 1 && operationRoot === state.repo && !actions.repoBusy}
          onChanged={refused => { refresh(refused && operationKind === 'jj' ? 'readback' : 'change', operationRoot) }}
          onClose={() => { setOperations(null); bumpFocusTick() }}
          onLocate={sha => {
            setOperations(null)
            update({ ref: 'all' })
            locateName(sha)
          }} />
      )}
      <div className="vcs-columns" hidden={showingOperations || showingGitView}>
        {columns.map(({ id, width: fixed }) => (id === 'history' ? historyColumn : [reposColumn(fixed), reposDivider]))}
      </div>
      {showingOperations || showingGitView ? null : panelResult && notice.domain === 'name' ? (
        <div className="vcs-notice vcs-panel-result vcs-notice-info" data-name-result="" role="status">
          {notice.text}
          {notice.moved && (
            <>
              {' '}<Button size="sm" data-name-locate="target" onClick={() => { if (notice.moved) locateName(notice.moved.target) }}>
                {t(notice.moved.tag ? 'name.locateTag' : 'name.locateBookmark')}
              </Button>
              {' '}<Button size="sm" data-name-locate="head" onClick={() => { if (notice.moved) locateName(notice.moved.head) }}>
                {t('name.locateHead')}
              </Button>
            </>
          )}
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
      <RepoDialogs
        api={api}
        actions={actions}
        repositoriesCwd={repositories.cwd}
        repositoriesList={repositories.list}
        repositoriesTruncation={repositories.truncation}
        manageCurrentRepositories={manageCurrentRepositories}
        onCloseRepositoryManagement={closeRepositoryManagement}
        onRepositoriesSaved={() => {
          closeRepositoryManagement()
          refresh('repositories')
        }}
        branches={branches.list}
        branchesStatus={branches.status}
        branchesError={branches.error}
        branchesTruncated={branches.truncated}
        loadBranches={loadBranches}
        worktrees={worktrees}
        commits={commits}
        repo={state.repo}
        tileAnchorActions={tileAnchorActions}
        showCurrentHead={showCurrentHead}
        baseCapabilities={baseCapabilities}
        capabilities={capabilities}
        newChangeHead={newChangeHead}
        colocatedWorkingCopy={workingCopy?.colocated === true}
        confirmingGit={confirmingGit}
        gitReviewAvailable={!!gitCurrent}
        gitStale={!gitCurrent || gitCurrent.mode === 'stale'}
        onReviewGit={() => {
          if (!gitCurrent) return
          actions.cancelDialog()
          setGitPage({ ...gitCurrent, mode: 'review' })
        }}
        onRefreshMissingStash={refreshMissingStash}
        onLocateName={locateName}
        onLocateFromRefBrowser={sha => {
          if (!state.repo) return
          cancelTurnNavigation()
          if (tiled) tiles.setTiled(false)
          revealInRepository(state.repo, sha, true)
        }}
        hasMoreLog={log.hasMore}
        loadingMoreLog={log.loadingMore}
        loadMoreLog={() => { void loadMore() }}
        t={t}
        locale={locale}
      />
    </div>
  )
}

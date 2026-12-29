/**
 * Unified repository write, context-menu, and confirmation-dialog controller.
 *
 * Replaces the parallel branch/tag/commit menu states, dialog states, and
 * cross-slice busy flags in `RepoAtelier` with:
 * - one per-repository single-flight lock (`inFlightRef` / `inFlight`) matching
 *   the Host's per-repo lock, so a write in one repository never blocks another
 * - one active `menu` (`RefActionsMenu`) and one active `dialog`
 * - shared focus restoration to the opener or domain fallback
 * - graph-aware commit action pruning and upstream-aware Push disabling
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject, RefObject } from 'react'
import type { Translate } from './translate.js'

import {
  failureOf, type Api, type BranchOpTarget, type CommitNode, type CommitOpTarget, type FetchAnswer,
  type RepositoryCapabilities, type StageRequest, type StatusData, type SyncAnswer, type TagOpTarget,
  type WorktreeCreateRequest, type WorktreeInfo, type WorktreeRemovalAction, type WorktreeRequest,
} from './api.js'
import { worktreeActionReason } from './worktrees.js'
import { branchActions, remoteBranchActions, remoteDeletionExpired, type BranchMenuAction, type BranchOpAction } from './branch.js'
import { COMMIT_ACTION_META, commitActions, type CommitAction, type CommitDialogKind } from './commit.js'
import {
  BATCH_RULE_KEYS, BATCH_SYNC_MODES, isBatchSyncMode, SYNC_BUSY_KEYS, SYNC_MENU_ACTIONS,
  type BatchScope, type BatchSyncAction, type BatchSyncMode, type SyncMode,
} from './sync.js'
import { tagActions, type TagAction } from './tag.js'
import { commitBranchRelation, reachableCommits } from './history/commits.js'
import {
  branchOpMessage, commitOpMessage, errorMessage, formatPlural, shortSha, switchMessage, syncMessage, tagOpMessage,
} from './format.js'
import { hasClass } from './keys.js'
import type { PanelState } from './state.js'
import { worktreeNode } from './state.js'
import { worktreeSummary } from './history/timeline-model.js'
import type { WorktreeSummary } from './history/timeline-model.js'
import { stashActions, stashNode, stashSaveReason } from './stash.js'
import type { StashMenuAction, StashTarget } from './stash.js'
import type { StashDetail, StashRequest } from '../core/stash-types.js'
import { runBatchFetch, runBatchSync, type BatchSyncResult } from './overview/batchSync.js'
import { writeReason } from './overview/directActions.js'
import type { EditableFile } from '../core/edit.js'
import type { ExpectedCheckout, PublishTarget } from '../core/protocol.js'
import type { FileAction } from '../core/files.js'
import type { SaveOutcome } from './detail/FileView.jsx'
import type { OrganizeOutcome } from './detail/organize.js'

/** One write domain under the per-repository lock. */
export type RepoWriteDomain = 'sync' | 'switch' | 'branch' | 'tag' | 'commit' | 'stage' | 'worktree' | 'stash' | 'fetch' | 'edit'

/** One write in flight for one repository. */
export interface RepoWrite {
  domain: RepoWriteDomain
  action: string
}

/**
 * A result notice under the History header, or in a tile's column header for
 * another repository. A worktree path stays below the header; a sync outcome
 * also shows under its repository row.
 */
export interface Notice {
  tone: 'error' | 'info'
  text: string
  domain?: 'worktree' | 'sync' | 'fetch'
}

/** The outcome of one write that was under the lock. */
export type RepoWriteSettled<T> =
  | { started: true; ok: true; value: T }
  | { started: true; ok: false; error: ReturnType<typeof failureOf> }

/** The outcome of one write: refused, or settled. */
export type RepoWriteResult<T> = { started: false } | RepoWriteSettled<T>

/** The three destinations of the tag push dialog's remote list. */
export interface TagRemotesState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  list: string[]
  truncated: boolean
  error: ReturnType<typeof failureOf> | null
}

/** The pointer origin a menu opens at. */
export interface MenuPoint {
  readonly clientX: number
  readonly clientY: number
}

/** The reference event the menu opens from; it cancels the browser's own menu. */
export interface RefActionEvent extends MenuPoint {
  preventDefault(): void
  stopPropagation(): void
}

/** One reference as the menus classify it. */
export interface RefEntry {
  kind: string
  name: string
  sha?: string
  current?: boolean
  remote?: string
  branch?: string
}

/** The target the shared ref and commit actions menu paints. */
export interface RefMenuTargetBase {
  name: string
  detail?: string
  current?: boolean
  disabledActions?: Record<string, string>
  x: number
  y: number
}

/** One branch or remote-branch menu. */
export interface BranchMenuTarget extends RefMenuTargetBase {
  domain: 'branch'
  kind: 'branch' | 'remote'
  actions: BranchMenuAction[]
  remote?: string
  shortBranch?: string
  expectedTip?: string
}

/** One tag menu. */
export interface TagMenuTarget extends RefMenuTargetBase {
  domain: 'tag'
  kind: 'tag'
  actions: TagAction[]
}

/** One commit menu. */
export interface CommitMenuTarget extends RefMenuTargetBase {
  domain: 'commit'
  kind: 'commit'
  actions: CommitAction[]
  sha: string
  subject: string
}

export interface StashMenuTarget extends RefMenuTargetBase {
  domain: 'stash'
  kind: 'stash'
  stash: StashTarget
  actions: StashMenuAction[]
}

/** Open request for a Sync context menu. */
export type SyncMenuOpenRequest =
  | {
    scope: 'repository'
    repo: string
    name: string
    detail?: string
    upstream: string | null
    hasRemotes?: boolean
  }
  | {
    scope: 'all'
    /** The left-click action the menu marks as chosen. */
    mode: BatchSyncMode
    /** The batch scope the paths and total were taken from. */
    range: BatchScope
    total: number
    fetchPaths: readonly string[]
    syncPaths: readonly string[]
    pendingFetch: boolean
    pendingSync: boolean
  }

/** One Sync context menu (single repository or All repositories). */
export interface SyncMenuTarget extends RefMenuTargetBase {
  domain: 'sync'
  kind: 'sync'
  scope: 'repository' | 'all'
  repo: string | null
  unpublished?: boolean
  batch?: {
    /** The chosen left-click action; the menu lists the modes as radio items. */
    mode: BatchSyncMode
    range: BatchScope
    total: number
    syncPaths: readonly string[]
  }
  actions: BatchSyncAction[]
}

/** The open actions menu. */
export type RefMenuTarget = BranchMenuTarget | TagMenuTarget | CommitMenuTarget | WorktreeMenuTarget | StashMenuTarget | SyncMenuTarget

interface WorktreeMenuTarget extends RefMenuTargetBase {
  domain: 'worktree'
  kind: 'worktree'
  tree: WorktreeInfo
  commitBased: boolean
  actions: WorktreeRemovalAction[]
}

/** An existing action and its explicit target, independent of menu placement. */
export type RepoAction =
  | { domain: 'sync'; kind: 'sync'; branch: string }
  | { domain: 'branch'; kind: BranchMenuAction; branch: string; remote?: string; local?: string; receiver?: string; expectedTip?: string }
  | { domain: 'tag'; kind: TagAction; tag: string }
  | { domain: 'commit'; kind: CommitAction; sha: string; subject: string }
  | { domain: 'stash'; kind: StashMenuAction; stash: StashTarget }
  | { domain: 'worktree'; kind: WorktreeRemovalAction; tree: WorktreeInfo }

/** One branch confirmation dialog. */
export interface BranchDialogRequest {
  domain: 'branch'
  repo: string
  expected?: ExpectedCheckout
  expectedTip?: string
  kind: BranchOpAction
  branch: string
  current: string | null
  remote?: string
  local?: string
}

/** One tag confirmation dialog. */
export interface TagDialogRequest {
  domain: 'tag'
  kind: TagAction
  tag: string
}

/** One commit confirmation dialog. */
export interface CommitDialogRequest {
  domain: 'commit'
  repo: string
  expected?: ExpectedCheckout
  kind: CommitDialogKind
  sha: string
  shortSha: string
  current: string | null
  subject: string
}

export type StashDialogRequest = { domain: 'stash'; repo: string; current: string | null } & (
  | { kind: 'push'; summary: WorktreeSummary }
  | { kind: StashMenuAction; stash: StashTarget; detail?: StashDetail }
)

/** The open confirmation dialog. */
export type RepoDialogRequest = BranchDialogRequest | TagDialogRequest | CommitDialogRequest | WorktreeDialogRequest | StashDialogRequest
  | { domain: 'sync'; kind: 'push'; repo: string }

export type WorktreeDialogRequest = { domain: 'worktree'; repo: string; commitBased: boolean } & (
  | { kind: 'create'; detach?: string }
  | { kind: WorktreeRemovalAction; tree: WorktreeInfo }
)

/** The extra fields one branch action takes. */
export type BranchActionOptions = Omit<BranchOpTarget, 'branch'>

/** The extra fields one tag action takes. */
export type TagActionOptions = Omit<TagOpTarget, 'tag'>

/** The extra fields one commit action takes. */
export type CommitActionOptions = Omit<CommitOpTarget, 'sha'>

/** What one confirmation dialog reports on submit. */
export type DialogConfirmValues = Omit<BranchActionOptions & CommitActionOptions & TagActionOptions, 'expected' | 'expectedTip'>

/** Where focus returns after a menu closes. */
interface MenuReturn {
  element: HTMLElement | null
  domain: RepoDialogRequest['domain']
  restore?: () => void
}

/** The commits' reachability from HEAD, as the action pruning reads it. */
export interface CommitReachability {
  reachable: Set<string>
  complete: boolean
}

/** The panel state and callbacks the action controller reads. */
export interface UseRepoActionsParams {
  /** The Session-scoped API client. */
  api: Api
  /** The open Conversation Session. */
  scopeId: string
  /** The repository writes act on, or null while it is not writable. */
  repo: string | null
  /** The live panel state. */
  stateRef: MutableRefObject<PanelState>
  /** The live Session id. */
  sessionRef: MutableRefObject<string>
  /** The working-tree answer of the shown repository. */
  statusData: StatusData | null
  /** Its backend's capabilities. */
  capabilities: RepositoryCapabilities | null
  /** The loaded commit rows. */
  commits: CommitNode[]
  /** Commit id to loaded row index. */
  commitIndex: Map<string, number>
  getStashDetail: (target: StashTarget) => StashDetail | undefined
  selectStashResult: (node: string | null) => void
  /** The HEAD commit id of the shown checkout. */
  head: string | null
  /** The panel's root element, for focus fallbacks. */
  rootRef: RefObject<HTMLElement | null>
  /** Restore focus through the panel's own navigation. */
  onRestoreFocus?: () => void
  /** The panel's translate function. */
  t: Translate
  /** The active BCP 47 locale. */
  locale?: string
  onFetched: (repo: string) => void
  /** Ask the panel to re-read after a write. */
  refresh: (requester: string, repo: string | null, keepNotice?: boolean) => void
  /** Repositories a batch sync or fetch runs at once. */
  batchConcurrency?: number
  /** Remember the batch sync's left-click action chosen from its menu. */
  onBatchMode: (mode: BatchSyncMode) => void
  onWorktreeChange: (repo: string, createdPath?: string) => void
  /** Reset the reading position after the checked-out commit moved. */
  resetReadingForNewHead: () => void
  /** State one notice, or clear it. */
  setNotice: (notice: Notice | null, repo: string) => void
  /** Drop the header's branch listing. */
  clearBranches: () => void
  /** Cancel the header's branch read. */
  abortBranches: () => void
}

/** The controller the panel calls into. */
export interface RepoActions {
  menu: RefMenuTarget | null
  dialog: RepoDialogRequest | null
  dialogError: ReturnType<typeof failureOf> | null
  tagRemotes: TagRemotesState
  inFlight: ReadonlyMap<string, RepoWrite>
  activeWrite: RepoWrite | null
  repoBusy: boolean
  dialogWriting: boolean
  openWorktreeCreate: (restore: () => void) => void
  openWorktreeActions: (tree: WorktreeInfo, sessionPath: string | null | undefined, point: MenuPoint, restore: () => void) => void
  confirmWorktree: (request?: WorktreeCreateRequest) => void
  resetActionsUi: () => void
  sync: () => Promise<void>
  isRepoWriting: (repo: string) => boolean
  fetchRepository: (repo: string) => Promise<RepoWriteResult<FetchAnswer>>
  fetchRepositories: (repos: readonly string[], total: number, range?: BatchScope) => Promise<void>
  openSyncActions: (target: SyncMenuOpenRequest, point: MenuPoint, options?: { element?: HTMLElement | null; restore?: () => void }) => void
  /** Sync, pull, pull-rebase, or push any discovered repository's checked-out branch. */
  syncRepository: (repo: string, mode?: SyncMode) => Promise<RepoWriteResult<SyncAnswer>>
  batchSyncing: boolean
  batchAction: BatchSyncAction | null
  /** The scope the running or last batch reached. */
  batchRange: BatchScope | null
  batchSyncResult: BatchSyncResult | null
  syncRepositories: (repos: readonly string[], total: number, mode?: SyncMode, range?: BatchScope) => Promise<void>
  stage: (target: StageRequest) => Promise<boolean>
  stageHistory: (action: string, id: string) => Promise<boolean>
  switchBranch: (branch: string) => Promise<void>
  openBranchActions: (entry: RefEntry, point: MenuPoint, returnElement?: HTMLElement | null) => void
  openCommitActions: (commit: CommitNode, point: MenuPoint, returnElement?: HTMLElement | null) => void
  openStashActions: (stash: StashTarget, point: MenuPoint, returnElement: HTMLElement | null) => void
  openStashSave: (returnElement: HTMLElement) => void
  confirmStash: (request: StashRequest) => void
  branchFromStash: () => void
  /** Save one edited file of the current repository's checkout, and read the repository again. */
  saveFile: (file: EditableFile) => Promise<SaveOutcome>
  /** Create, move, delete, or put back files of the current repository's checkout, and read the repository again. */
  organizeFiles: (action: FileAction) => Promise<OrganizeOutcome>
  clearDialogError: () => void
  onRefActions: (reference: RefEntry, event: RefActionEvent, returnElement?: HTMLElement | null) => void
  closeMenu: (restoreFocus: boolean) => void
  chooseMenuAction: (action: string) => void
  openAction: (action: RepoAction, restore?: () => void) => boolean
  confirmDialog: (values: DialogConfirmValues) => void
  confirmPublish: (target: PublishTarget) => void
  cancelDialog: () => void
}

/** Empty remote listing for the tag push dialog. */
function idleRemotes(): TagRemotesState {
  return { status: 'idle', list: [], truncated: false, error: null }
}

/** Extract the checked-out branch name from status data, or null when detached/unborn. */
function checkedOutBranch(statusData: StatusData | null): string | null {
  const info = statusData?.branch
  return info !== undefined && info !== null
    && info.detached !== true && info.unborn !== true && typeof info.name === 'string'
    ? info.name
    : null
}

/** Manage repository writes, shared ref/commit menus, and action dialogs. */
export function useRepoActions({
  api, scopeId, repo, stateRef, sessionRef, statusData, capabilities,
  commits, commitIndex, head, rootRef, onRestoreFocus, t, locale,
  refresh, batchConcurrency, onBatchMode, onFetched, onWorktreeChange, resetReadingForNewHead, setNotice, clearBranches, abortBranches, getStashDetail, selectStashResult,
}: UseRepoActionsParams): RepoActions {
  const [inFlight, setInFlight] = useState<ReadonlyMap<string, RepoWrite>>(new Map())
  const inFlightRef = useRef<Map<string, RepoWrite>>(new Map())
  const batchRunning = useRef(false)
  const batchActionRef = useRef<BatchSyncAction | null>(null)
  const [batch, setBatch] = useState<{
    scopeId: string; action: BatchSyncAction; range: BatchScope; result: BatchSyncResult | null
  } | null>(null)
  const [menu, setMenu] = useState<RefMenuTarget | null>(null)
  const [dialog, setDialog] = useState<RepoDialogRequest | null>(null)
  const [dialogError, setDialogError] = useState<ReturnType<typeof failureOf> | null>(null)
  const [tagRemotes, setTagRemotes] = useState<TagRemotesState>(idleRemotes)

  const menuReturnRef = useRef<MenuReturn | null>(null)
  const tagRemotesControllerRef = useRef<AbortController | null>(null)
  const writeRootRef = useRef<string | null>(repo)
  writeRootRef.current = repo

  useEffect(() => () => {
    tagRemotesControllerRef.current?.abort()
  }, [])

  const reachability = useMemo<CommitReachability>(() => reachableCommits(commits, head), [commits, head])

  const selectedRepo = stateRef.current.repo
  const activeWrite = selectedRepo === null ? null : (inFlight.get(selectedRepo) ?? null)
  const repoBusy = activeWrite !== null
  const dialogWrite = dialog?.domain === 'sync' ? inFlight.get(dialog.repo) : activeWrite
  const dialogWriting = dialogWrite != null && dialog !== null
    && dialogWrite.domain === dialog.domain && dialogWrite.action === dialog.kind
  const isRepoWriting = useCallback((repo: string) => inFlightRef.current.has(repo), [])

  /** Clear menu/dialog UI when switching repositories or sessions without disturbing in-flight locks. */
  const resetActionsUi = useCallback((): void => {
    tagRemotesControllerRef.current?.abort()
    tagRemotesControllerRef.current = null
    setMenu(null)
    setDialog(null)
    setDialogError(null)
    setTagRemotes(idleRemotes())
    menuReturnRef.current = null
  }, [])

  /** Restore focus to a cancelled keyboard/badge opener or back to panel navigation. */
  const restoreFocus = useCallback((cancelled = false): void => {
    const entry = menuReturnRef.current
    menuReturnRef.current = null
    const domain = entry?.domain
    requestAnimationFrame(() => {
      if (entry?.restore !== undefined) {
        entry.restore()
        return
      }
      if (
        (cancelled === true || domain === 'sync')
        && entry?.element !== null
        && entry?.element !== undefined
        && entry.element.isConnected === true
        && (
          hasClass(entry.element, 'vcs-checkout-button')
          || hasClass(entry.element, 'vcs-ref-button')
          || hasClass(entry.element, 'vcs-timeline-row')
          || hasClass(entry.element, 'vcs-sync')
          || domain === 'stash'
        )
      ) {
        entry.element.focus({ preventScroll: true })
        return
      }
      if (typeof onRestoreFocus === 'function') {
        onRestoreFocus()
        return
      }
      const root = rootRef.current
      if (domain === 'branch') {
        root?.querySelector<HTMLElement>('.vcs-checkout-button')?.focus()
        return
      }
      const row = root?.querySelector<HTMLElement>('.vcs-timeline-row[aria-current="true"]')
        ?? root?.querySelector<HTMLElement>('.vcs-timeline-row')
      row?.focus({ preventScroll: true })
    })
  }, [onRestoreFocus, rootRef])

  /**
   * Run one write operation under the repository's client-side single-flight guard.
   * Calls `onSettled` before releasing the in-flight entry so follow-up state (such
   * as the transition from sync to refresh) commits in the same render.
   * Returns `{ started: false }` if the repo is missing or already busy.
   */
  const runRepoWrite = useCallback(async <T,>(
    repo: string | null,
    domain: RepoWriteDomain,
    action: string,
    fn: () => Promise<T>,
    onSettled?: (result: RepoWriteSettled<T>) => void,
  ): Promise<RepoWriteResult<T>> => {
    if (repo === null || inFlightRef.current.has(repo)) return { started: false }
    const entry: RepoWrite = { domain, action }
    inFlightRef.current.set(repo, entry)
    setInFlight(prev => new Map(prev).set(repo, entry))
    try {
      let result: RepoWriteSettled<T>
      try {
        const value = await fn()
        result = { started: true, ok: true, value }
      } catch (error) {
        result = { started: true, ok: false, error: failureOf(error) }
      }
      onSettled?.(result)
      return result
    } finally {
      inFlightRef.current.delete(repo)
      setInFlight(prev => {
        const next = new Map(prev)
        next.delete(repo)
        return next
      })
    }
  }, [])

  /** Load configured remotes for the tag push dialog. */
  const loadTagRemotes = useCallback((): void => {
    const repo = writeRootRef.current
    if (repo === null) return
    tagRemotesControllerRef.current?.abort()
    const controller = new AbortController()
    tagRemotesControllerRef.current = controller
    setTagRemotes({ status: 'loading', list: [], truncated: false, error: null })
    api.remotes(repo, controller.signal).then(answer => {
      if (controller.signal.aborted || stateRef.current.repo !== repo) return
      const list = Array.isArray(answer?.remotes)
        ? answer.remotes.filter(name => typeof name === 'string' && name !== '')
        : []
      setTagRemotes({
        status: 'ready',
        list,
        truncated: answer?.truncated === true,
        error: null,
      })
    }).catch(error => {
      if (failureOf(error).name === 'AbortError' || controller.signal.aborted) return
      if (stateRef.current.repo !== repo) return
      setTagRemotes({ status: 'error', list: [], truncated: false, error: failureOf(error) })
    }).finally(() => {
      if (tagRemotesControllerRef.current === controller) tagRemotesControllerRef.current = null
    })
  }, [api, stateRef])

  /**
   * Sync, pull, pull-rebase, or push one repository's checked-out branch, then refresh.
   * The overview rows and tiled headers name their repository; the Host enforces safety rules.
   */
  const syncRepository = useCallback(async (
    repo: string,
    mode: SyncMode = 'sync',
    batch = false,
    publish?: PublishTarget,
  ): Promise<RepoWriteResult<SyncAnswer>> => {
    if (sessionRef.current !== scopeId || inFlightRef.current.has(repo)) return { started: false }
    setNotice(null, repo)
    return runRepoWrite(repo, 'sync', mode, () => api.sync(repo, mode, publish), run => {
      const outcome: Notice = run.ok
        ? { tone: 'info', text: syncMessage(t, run.value, locale, mode), domain: 'sync' }
        : { tone: 'error', text: errorMessage(t, run.error), domain: 'sync' }
      if (sessionRef.current === scopeId) {
        if (!batch) refresh('sync', repo)
        if (publish === undefined || run.ok) setNotice(outcome, repo)
      }
    })
  }, [api, locale, refresh, runRepoWrite, scopeId, sessionRef, setNotice, t])

  const confirmPublish = useCallback((target: PublishTarget): void => {
    if (dialog?.domain !== 'sync' || dialogError !== null) return
    const opener = menuReturnRef.current
    void syncRepository(dialog.repo, 'push', false, target).then(run => {
      if (!run.started || sessionRef.current !== scopeId || menuReturnRef.current !== opener) return
      if (!run.ok) {
        setDialogError(run.error)
        return
      }
      setDialog(null)
      restoreFocus()
    })
  }, [dialog, dialogError, restoreFocus, scopeId, sessionRef, syncRepository])

  /** Run one batch action under the overview's shared single-flight batch guard. */
  const runBatchAction = useCallback(async (
    action: BatchSyncAction,
    range: BatchScope,
    repos: readonly string[],
    execute: (targets: string[]) => Promise<BatchSyncResult>,
  ): Promise<void> => {
    if (sessionRef.current !== scopeId || batchRunning.current || repos.length === 0) return
    batchRunning.current = true
    batchActionRef.current = action
    setBatch({ scopeId, action, range, result: null })
    let result: BatchSyncResult | null = null
    try {
      // A repository already writing when the user clicks stays skipped even if its turn comes later.
      result = await execute(repos.filter(repo => !inFlightRef.current.has(repo)))
    } finally {
      batchRunning.current = false
      batchActionRef.current = null
      setBatch(result === null ? null : { scopeId, action, range, result })
    }
  }, [scopeId, sessionRef])

  /** Run the overview's batch independently of the overview's mount or selection. */
  const syncRepositories = useCallback(async (
    repos: readonly string[],
    total: number,
    mode: SyncMode = 'sync',
    range: BatchScope = 'all',
  ): Promise<void> => runBatchAction(mode, range, repos, async targets => {
    const result = await runBatchSync(targets, total, repo => syncRepository(repo, mode, true), batchConcurrency)
    // One reread settles the whole batch, without clearing the per-repository outcomes.
    if (sessionRef.current === scopeId && result.skipped < total) refresh('sync', stateRef.current.repo, true)
    return result
  }), [batchConcurrency, refresh, runBatchAction, scopeId, sessionRef, stateRef, syncRepository])

  /** Sync the chosen repository's branch from the header. */
  const sync = useCallback(async (): Promise<void> => {
    const repo = writeRootRef.current
    if (capabilities?.sync !== true || repo === null) return
    await syncRepository(repo)
  }, [capabilities, syncRepository])

  /** Fetch all usable remotes for one Git repository without integrating commits. */
  const fetchRepository = useCallback(async (repo: string): Promise<RepoWriteResult<FetchAnswer>> => {
    if (sessionRef.current !== scopeId || inFlightRef.current.has(repo)) return { started: false }
    setNotice(null, repo)
    return runRepoWrite(repo, 'fetch', 'fetch', () => api.fetch(repo, { mode: 'manual' }), run => {
      if (sessionRef.current !== scopeId) return
      if (!run.ok) {
        setNotice({ tone: 'error', domain: 'fetch', text: errorMessage(t, run.error) }, repo)
        return
      }
      if (run.value.outcome === 'fetched') onFetched(repo)
      const remoteLabel = run.value.remotes && run.value.remotes.length > 1
        ? run.value.remotes.join(', ')
        : (run.value.remote ?? '')
      setNotice({
        tone: 'info',
        domain: 'fetch',
        text: run.value.outcome === 'fetched'
          ? t('fetch.fetched', { remote: remoteLabel })
          : t('fetch.skipped'),
      }, repo)
    })
  }, [api, onFetched, runRepoWrite, scopeId, sessionRef, setNotice, t])

  /** Fetch remotes across eligible overview repositories with bounded concurrency. */
  const fetchRepositories = useCallback(async (repos: readonly string[], total: number, range: BatchScope = 'all'): Promise<void> => (
    runBatchAction('fetch', range, repos, targets => runBatchFetch(targets, total, repo => fetchRepository(repo), batchConcurrency))
  ), [batchConcurrency, fetchRepository, runBatchAction])

  /** Open the context menu for one Sync button (repository or All repositories). */
  const openSyncActions = useCallback((
    target: SyncMenuOpenRequest,
    point: MenuPoint,
    options?: { element?: HTMLElement | null; restore?: () => void },
  ): void => {
    if (sessionRef.current !== scopeId) return
    const disabledActions: Record<string, string> = {}
    if (target.scope === 'repository') {
      const active = inFlightRef.current.get(target.repo)
      if (active !== undefined) {
        const reason = t(writeReason(active))
        for (const action of SYNC_MENU_ACTIONS) disabledActions[action] = reason
      } else {
        if (target.hasRemotes === false) {
          disabledActions.fetch = t('error.noRemote')
          disabledActions.push = t('error.noRemote')
        }
        if (target.upstream === null) {
          disabledActions.pull = t('top.syncNoUpstream')
          disabledActions['pull-rebase'] = t('top.syncNoUpstream')
        }
      }
      menuReturnRef.current = { element: options?.element ?? null, domain: 'sync', restore: options?.restore }
      setMenu({
        domain: 'sync',
        kind: 'sync',
        scope: 'repository',
        repo: target.repo,
        unpublished: target.upstream === null,
        name: target.name,
        detail: target.detail,
        actions: [...SYNC_MENU_ACTIONS],
        disabledActions,
        x: point.clientX,
        y: point.clientY,
      })
      return
    }
    // The modes only change what a left click does, so only the one-off rebase can be unavailable.
    if (batchRunning.current) {
      const action = batchActionRef.current
      disabledActions['pull-rebase'] = t(action !== null && SYNC_BUSY_KEYS[action] !== undefined ? SYNC_BUSY_KEYS[action] : 'top.syncing')
    } else if (target.pendingSync) disabledActions['pull-rebase'] = t('loading.repositories')
    else if (target.syncPaths.length === 0) {
      disabledActions['pull-rebase'] = t(target.range === 'all' ? 'all.syncUnavailable' : BATCH_RULE_KEYS[target.range].empty)
    }
    menuReturnRef.current = { element: options?.element ?? null, domain: 'sync', restore: options?.restore }
    setMenu({
      domain: 'sync',
      kind: 'sync',
      scope: 'all',
      repo: null,
      name: t('all.title'),
      detail: target.range === 'all' ? undefined : formatPlural(t, BATCH_RULE_KEYS[target.range].menu, target.total, locale),
      batch: { mode: target.mode, range: target.range, total: target.total, syncPaths: target.syncPaths },
      actions: [...BATCH_SYNC_MODES, 'pull-rebase'],
      disabledActions,
      x: point.clientX,
      y: point.clientY,
    })
  }, [locale, scopeId, sessionRef, t])

  /** Check out one local branch, resetting reading state on success. */
  const switchBranch = useCallback(async (branch: string): Promise<void> => {
    const repo = writeRootRef.current
    if (capabilities?.branchSwitch !== true || repo === null || inFlightRef.current.has(repo)) return
    setNotice(null, repo)
    abortBranches()
    const run = await runRepoWrite(repo, 'switch', 'switch', () => api.switchBranch(repo, branch))
    if (!run.started || sessionRef.current !== scopeId) return
    if (!run.ok) {
      refresh('switch', repo)
      setNotice({ tone: 'error', text: errorMessage(t, run.error) }, repo)
      return
    }
    if (writeRootRef.current === repo) resetReadingForNewHead()
    if (stateRef.current.repo === repo) clearBranches()
    refresh('switch', repo)
    setNotice({ tone: 'info', text: switchMessage(t, run.value, branch) }, repo)
  }, [abortBranches, api, capabilities, clearBranches, refresh, resetReadingForNewHead, runRepoWrite, scopeId, sessionRef, setNotice, stateRef, t])

  /** Open the local or remote branch actions menu. */
  const openBranchActions = useCallback((entry: RefEntry, point: MenuPoint, returnElement?: HTMLElement | null): void => {
    if (capabilities?.branchOps !== true) return
    const currentBranch = checkedOutBranch(statusData)
    const remote = entry.kind === 'remote'
    if (remote && (typeof entry.remote !== 'string' || typeof entry.branch !== 'string')) return
    menuReturnRef.current = { element: returnElement ?? null, domain: 'branch' }
    const isCurrent = remote ? false : entry.current === true
    const hasUpstream = statusData?.branch?.upstream !== null && statusData?.branch?.upstream !== undefined
    const disabledActions = isCurrent && statusData?.branch !== undefined && statusData?.branch !== null && !hasUpstream
      ? { push: t('top.syncNoUpstream') }
      : undefined
    setMenu({
      domain: 'branch',
      kind: remote ? 'remote' : 'branch',
      name: entry.name,
      remote: remote ? entry.remote : undefined,
      shortBranch: remote ? entry.branch : undefined,
      expectedTip: remote ? entry.sha : undefined,
      current: isCurrent,
      actions: remote
        ? remoteBranchActions({ currentBranch })
        : branchActions({ current: isCurrent, currentBranch }),
      disabledActions,
      x: point.clientX,
      y: point.clientY,
    })
  }, [capabilities, statusData, t])

  /** Open the tag actions menu. */
  const openTagActions = useCallback((reference: RefEntry, point: MenuPoint, returnElement?: HTMLElement | null): void => {
    if (capabilities?.tagOps !== true) return
    menuReturnRef.current = { element: returnElement ?? null, domain: 'tag' }
    setMenu({
      domain: 'tag',
      kind: 'tag',
      name: reference.name,
      actions: tagActions(),
      x: point.clientX,
      y: point.clientY,
    })
  }, [capabilities])

  /** Open the commit actions menu for one timeline commit. */
  const openCommitActions = useCallback((commit: CommitNode, point: MenuPoint, returnElement?: HTMLElement | null): void => {
    if (capabilities?.commitOps !== true) return
    const currentBranch = checkedOutBranch(statusData)
    const oid = statusData?.branch?.oid
    const currentHead = typeof oid === 'string' && oid !== '' ? oid : null
    const relation = commitBranchRelation(commits, commitIndex, head, commit.sha, reachability)
    menuReturnRef.current = { element: returnElement ?? null, domain: 'commit' }
    setMenu({
      domain: 'commit',
      kind: 'commit',
      name: shortSha(commit.sha),
      detail: commit.subject ?? '',
      sha: commit.sha,
      subject: commit.subject ?? '',
      actions: commitActions({
        commit, currentBranch, head: currentHead, relation,
        worktree: capabilities.worktreeCreate === true && capabilities.workingCopy !== 'commit',
      }),
      x: point.clientX,
      y: point.clientY,
    })
  }, [capabilities, commitIndex, commits, head, reachability, statusData])

  const openStashActions = useCallback((stash: StashTarget, point: MenuPoint, element: HTMLElement | null): void => {
    const offered = stashActions(capabilities?.stashOps === true && writeRootRef.current === stash.repo)
    if (offered.length === 0) return
    menuReturnRef.current = { element, domain: 'stash' }
    setMenu({
      domain: 'stash', kind: 'stash', name: stash.selector, stash, actions: offered,
      x: point.clientX, y: point.clientY,
    })
  }, [capabilities])

  const openStashSave = useCallback((element: HTMLElement): void => {
    const repo = writeRootRef.current
    if (repo === null || capabilities?.stashOps !== true || capabilities.stageOps !== true
      || stashSaveReason(statusData, inFlightRef.current.has(repo)) !== undefined) return
    menuReturnRef.current = { element, domain: 'stash' }
    setDialogError(null)
    setDialog({ domain: 'stash', kind: 'push', repo, current: statusData?.branch?.name ?? null, summary: worktreeSummary(statusData) })
  }, [capabilities, statusData])

  const openWorktreeCreate = useCallback((restore: () => void): void => {
    const repo = stateRef.current.repo
    if (repo === null || capabilities?.worktreeCreate !== true || inFlightRef.current.has(repo)) return
    menuReturnRef.current = { element: null, domain: 'worktree', restore }
    setDialogError(null)
    setDialog({ domain: 'worktree', kind: 'create', repo, commitBased: capabilities.workingCopy === 'commit' })
  }, [capabilities, stateRef])

  const openWorktreeActions = useCallback((
    tree: WorktreeInfo, sessionPath: string | null | undefined, point: MenuPoint, restore: () => void,
  ): void => {
    if (capabilities === null) return
    const commitBased = capabilities.workingCopy === 'commit'
    const actions: WorktreeRemovalAction[] = commitBased ? ['forget', 'remove'] : ['remove']
    const disabledActions = Object.fromEntries(actions.flatMap(action => {
      const reason = worktreeActionReason(action, tree, sessionPath, capabilities)
      return reason === undefined ? [] : [[action, t(reason)]]
    }))
    menuReturnRef.current = { element: null, domain: 'worktree', restore }
    setMenu({
      domain: 'worktree', kind: 'worktree', name: tree.name, detail: tree.path,
      tree, commitBased, actions, disabledActions, x: point.clientX, y: point.clientY,
    })
  }, [capabilities, t])

  /** Dispatch a right-click or activated branch/remote/tag badge. */
  const onRefActions = useCallback((reference: RefEntry, event: RefActionEvent, returnElement?: HTMLElement | null): void => {
    if (reference.kind === 'branch' && capabilities?.branchOps === true) {
      event.preventDefault()
      event.stopPropagation()
      openBranchActions(reference, event, returnElement)
    } else if (reference.kind === 'remote' && capabilities?.branchOps === true) {
      if (typeof reference.remote !== 'string' || typeof reference.branch !== 'string') return
      event.preventDefault()
      event.stopPropagation()
      openBranchActions(reference, event, returnElement)
    } else if (reference.kind === 'tag' && capabilities?.tagOps === true) {
      event.preventDefault()
      event.stopPropagation()
      openTagActions(reference, event, returnElement)
    }
  }, [capabilities, openBranchActions, openTagActions])

  /** Close the open actions menu. */
  const closeMenu = useCallback((restore: boolean): void => {
    setMenu(null)
    if (restore) restoreFocus(true)
    else menuReturnRef.current = null
  }, [restoreFocus])

  /** Run one dialog-backed branch, tag, or commit write under the single-flight lock. */
  const runDialogWrite = useCallback(async <T,>(
    allowed: boolean,
    domain: 'branch' | 'tag' | 'commit',
    action: string,
    execute: (repo: string) => Promise<T>,
    onSuccess: (repo: string, value: T, current: boolean) => void,
    onFailure?: (repo: string, error: ReturnType<typeof failureOf>, current: boolean) => void,
  ): Promise<void> => {
    const repo = writeRootRef.current
    if (!allowed || repo === null || inFlightRef.current.has(repo)) return
    setDialogError(null)
    setNotice(null, repo)
    const run = await runRepoWrite(repo, domain, action, () => execute(repo))
    if (!run.started || sessionRef.current !== scopeId) return
    const current = stateRef.current.repo === repo
    if (!run.ok) {
      if (run.error.code === 'checkout-stale' || remoteDeletionExpired(action, run.error.code)) refresh(domain, repo)
      if (onFailure !== undefined) onFailure(repo, run.error, current)
      else if (current) setDialogError(run.error)
      return
    }
    onSuccess(repo, run.value, current)
  }, [refresh, runRepoWrite, scopeId, sessionRef, setNotice, stateRef])

  /** Execute one branch action (`rename`, `delete`, `merge`, `rebase`, `push`, or remote actions). */
  const runBranchAction = useCallback(async (action: BranchOpAction, branch: string, options: BranchActionOptions = {}): Promise<void> => (
    runDialogWrite(
      capabilities?.branchOps === true,
      'branch',
      action,
      repo => api.branchOp(repo, action, { branch, ...options }),
      (repo, value, current) => {
        if (current) {
          setDialog(null)
          setDialogError(null)
          clearBranches()
          if (
            action === 'checkout-remote'
            && writeRootRef.current === repo
            && !(value?.result === 'up-to-date' && value?.switched === false)
          ) resetReadingForNewHead()
        }
        refresh('branch', repo)
        setNotice({ tone: 'info', text: branchOpMessage(t, action, branch, value) }, repo)
        if (current && action !== 'push') restoreFocus(false)
      },
      action === 'push' ? (repo, error) => {
        refresh('branch', repo)
        setNotice({ tone: 'error', text: errorMessage(t, error) }, repo)
      } : undefined,
    )
  ), [api, capabilities, clearBranches, refresh, resetReadingForNewHead, restoreFocus, runDialogWrite, setNotice, t])

  /** Execute one tag action (`delete` or `push`). */
  const runTagAction = useCallback(async (action: TagAction, tag: string, options: TagActionOptions = {}): Promise<void> => (
    runDialogWrite(
      capabilities?.tagOps === true,
      'tag',
      action,
      repo => api.tagOp(repo, action, { tag, ...options }),
      (repo, value, current) => {
        if (!current) return
        setDialog(null)
        setDialogError(null)
        setTagRemotes(idleRemotes())
        refresh('tag', repo)
        setNotice({ tone: 'info', text: tagOpMessage(t, action, tag, value) }, repo)
        restoreFocus(false)
      },
    )
  ), [api, capabilities, refresh, restoreFocus, runDialogWrite, setNotice, t])

  /** Execute one commit action (`tag`, `branch`, `checkout`, `cherry-pick`, `revert`, `drop`, `merge`, `rebase`, `reset`). */
  const runCommitAction = useCallback(async (action: CommitDialogKind, target: { sha: string }, values: CommitActionOptions = {}): Promise<void> => (
    runDialogWrite(
      capabilities?.commitOps === true,
      'commit',
      action,
      repo => api.commitOp(repo, action, { sha: target.sha, ...values }),
      (repo, value, current) => {
        if (current) {
          setDialog(null)
          setDialogError(null)
          clearBranches()
          if (writeRootRef.current === repo && (
            action === 'checkout' || (action === 'reset' && values.mode === 'hard') || (action === 'branch' && values.checkout === true)
          )) resetReadingForNewHead()
        }
        refresh('commit', repo)
        setNotice({ tone: 'info', text: commitOpMessage(t, action, target, value) }, repo)
        if (current) restoreFocus(false)
      },
    )
  ), [api, capabilities, clearBranches, refresh, resetReadingForNewHead, restoreFocus, runDialogWrite, setNotice, t])

  /** Run any index action under the same guard and refresh both staging groups. */
  const runStageWrite = useCallback(async (
    action: string,
    execute: (repo: string) => Promise<unknown>,
    successKey: string,
  ): Promise<boolean> => {
    const repo = writeRootRef.current
    if (capabilities?.stageOps !== true || repo === null || inFlightRef.current.has(repo)) return false
    const needsRefresh = (run: RepoWriteSettled<unknown>): boolean => (
      run.ok || ['stale-diff', 'stage-history-stale', 'stage-history-unavailable'].includes(run.error.code ?? '')
    )
    setNotice(null, repo)
    const result = await runRepoWrite(repo, 'stage', action, () => execute(repo), run => {
      if (sessionRef.current !== scopeId || writeRootRef.current !== repo) return
      if (needsRefresh(run)) refresh('stage', repo)
      setNotice(run.ok
        ? { tone: 'info', text: t(successKey) }
        : { tone: 'error', text: errorMessage(t, run.error) }, repo)
    })
    return result.started && needsRefresh(result)
  }, [capabilities, refresh, runRepoWrite, scopeId, sessionRef, setNotice, t])

  const stage = useCallback((target: StageRequest): Promise<boolean> => runStageWrite(target.scope, repo => api.stage(repo, target),
    target.scope === 'staged' ? 'stage.unstaged' : 'stage.staged'), [api, runStageWrite])

  const stageHistory = useCallback((action: string, id: string): Promise<boolean> => runStageWrite(action, repo => api.stageHistory(repo, action, id),
    action === 'undo' ? 'stage.undone' : 'stage.redone'), [api, runStageWrite])

  /** Open the existing confirmation or run the action directly, with or without a menu. */
  const openAction = useCallback((action: RepoAction, restore?: () => void): boolean => {
    const repo = stateRef.current.repo
    // A write already in flight only disables the dialog's confirm button, as
    // the menu always did; direct buttons are disabled before they get here.
    if (repo === null || capabilities === null
      || (action.domain !== 'worktree' && writeRootRef.current !== repo)) return false
    const current = checkedOutBranch(statusData)
    const expected: ExpectedCheckout | undefined = current !== null && statusData?.repo?.path === repo && statusData.branch?.oid
      ? { worktree: repo, ref: `refs/heads/${current}`, head: statusData.branch.oid } : undefined
    const missingCheckout = (domain: 'commit' | 'branch') => {
      setMenu(null)
      restoreFocus(true)
      refresh(domain, repo)
      setNotice({ tone: 'error', text: t('error.checkoutStale') }, repo)
      return false
    }
    let request: RepoDialogRequest | undefined
    let run: (() => Promise<void>) | undefined
    switch (action.domain) {
      case 'sync':
        if (capabilities.sync !== true || current !== action.branch || statusData?.branch?.upstream == null) return false
        run = sync
        break
      case 'branch': {
        const { kind, branch, remote, local, receiver } = action
        if (capabilities.branchOps !== true || (receiver !== undefined && receiver !== current)) return false
        if (kind === 'checkout') {
          if (capabilities.branchSwitch !== true) return false
          run = () => switchBranch(branch)
        } else if (kind === 'push') run = () => runBranchAction(kind, branch)
        else {
          const integrates = kind === 'merge' || kind === 'rebase' || kind === 'merge-remote' || kind === 'pull-remote'
          if (integrates && expected === undefined) return missingCheckout('branch')
          request = { domain: 'branch', repo, kind, branch, current, remote, local,
            expected: integrates ? expected : undefined, expectedTip: kind === 'delete-remote' ? action.expectedTip : undefined }
        }
        break
      }
      case 'tag':
        if (capabilities.tagOps !== true) return false
        request = { domain: 'tag', kind: action.kind, tag: action.tag }
        break
      case 'commit': {
        if (capabilities.commitOps !== true) return false
        const kind = COMMIT_ACTION_META[action.kind].dialogKind
        if (kind === null) {
          // The worktree form opens filled in: this commit, with a detached HEAD.
          if (capabilities.worktreeCreate !== true) return false
          request = { domain: 'worktree', kind: 'create', repo, commitBased: false, detach: action.sha }
          break
        }
        const changesHistory = kind !== 'checkout' && kind !== 'tag' && kind !== 'branch'
        if (changesHistory && expected === undefined) return missingCheckout('commit')
        request = {
          domain: 'commit', repo, kind, expected: changesHistory ? expected : undefined,
          sha: action.sha, shortSha: shortSha(action.sha), current, subject: action.subject,
        }
        break
      }
      case 'stash':
        if (capabilities.stashOps !== true || action.stash.repo !== repo) return false
        request = { domain: 'stash', kind: action.kind, repo, current, stash: action.stash, detail: getStashDetail(action.stash) }
        break
      case 'worktree':
        if ((action.kind === 'remove' ? capabilities.worktreeRemove : capabilities.worktreeForget) !== true) return false
        request = { domain: 'worktree', kind: action.kind, repo, tree: action.tree, commitBased: capabilities.workingCopy === 'commit' }
        break
    }
    setMenu(null)
    setDialogError(null)
    if (run !== undefined) {
      // Direct controls already hold focus; only the closed menu needs to return it.
      if (restore === undefined) restoreFocus(false)
      else menuReturnRef.current = null
      void run()
    } else if (request !== undefined) {
      if (restore !== undefined) menuReturnRef.current = { element: null, domain: request.domain, restore }
      setDialog(request)
      if (request.domain === 'tag') {
        setTagRemotes(idleRemotes())
        if (request.kind === 'push') loadTagRemotes()
      }
    }
    return true
  }, [capabilities, getStashDetail, loadTagRemotes, refresh, restoreFocus, runBranchAction, setNotice, stateRef, statusData, switchBranch, sync, t])

  /** Translate one enabled menu item into the same explicit target used by direct buttons. */
  const chooseMenuAction = useCallback((action: string): void => {
    if (menu === null || menu.disabledActions?.[action] !== undefined) return
    const chosen = <T extends string,>(kinds: readonly T[]) => kinds.find(kind => kind === action)
    switch (menu.domain) {
      case 'branch': {
        const kind = chosen(menu.actions)
        if (kind !== undefined) openAction({
          domain: 'branch', kind, branch: menu.name, remote: menu.remote, local: kind === 'checkout-remote' ? menu.shortBranch : undefined,
          expectedTip: menu.expectedTip,
        })
        break
      }
      case 'tag': {
        const kind = chosen(menu.actions)
        if (kind !== undefined) openAction({ domain: 'tag', kind, tag: menu.name })
        break
      }
      case 'commit': {
        const kind = chosen(menu.actions)
        if (kind !== undefined) openAction({ domain: 'commit', kind, sha: menu.sha, subject: menu.subject })
        break
      }
      case 'stash': {
        const kind = chosen(menu.actions)
        if (kind !== undefined) openAction({ domain: 'stash', kind, stash: menu.stash })
        break
      }
      case 'worktree': {
        const kind = chosen(menu.actions)
        if (kind !== undefined) openAction({ domain: 'worktree', kind, tree: menu.tree })
        break
      }
      case 'sync': {
        const kind = chosen(menu.actions)
        if (kind === undefined) break
        setMenu(null)
        if (menu.scope === 'all' && menu.batch !== undefined) {
          // A mode only becomes the next left click; the button's new icon is the feedback.
          if (isBatchSyncMode(kind)) {
            restoreFocus(true)
            onBatchMode(kind)
          } else {
            restoreFocus(false)
            void syncRepositories(menu.batch.syncPaths, menu.batch.total, kind, menu.batch.range)
          }
        } else if (menu.repo !== null && kind === 'push' && menu.unpublished) {
          setDialogError(null)
          setDialog({ domain: 'sync', kind, repo: menu.repo })
        } else if (menu.repo !== null && kind !== 'sync') {
          restoreFocus(false)
          if (kind === 'fetch') void fetchRepository(menu.repo)
          else void syncRepository(menu.repo, kind)
        }
        break
      }
    }
  }, [fetchRepository, menu, onBatchMode, openAction, restoreFocus, syncRepositories, syncRepository])

  /** Submit the open confirmation dialog. */
  const confirmDialog = useCallback((values: DialogConfirmValues): void => {
    if (dialog === null) return
    if ((dialog.domain === 'branch' || dialog.domain === 'commit') && dialog.repo !== writeRootRef.current) return
    if (dialog.domain === 'branch') {
      void runBranchAction(dialog.kind, dialog.branch, dialog.kind === 'delete-remote'
        ? { remote: dialog.remote, expectedTip: dialog.expectedTip } : { ...values, expected: dialog.expected })
    } else if (dialog.domain === 'tag') {
      void runTagAction(dialog.kind, dialog.tag, values)
    } else if (dialog.domain === 'commit') {
      void runCommitAction(dialog.kind, dialog, { ...values, expected: dialog.expected })
    }
  }, [dialog, runBranchAction, runCommitAction, runTagAction])

  const clearDialogError = useCallback(() => { setDialogError(null) }, [])

  const branchFromStash = useCallback(() => {
    if (dialog?.domain !== 'stash' || dialog.kind !== 'apply' || dialogWriting) return
    setDialogError(null)
    setDialog({ ...dialog, kind: 'branch' })
  }, [dialog, dialogWriting])

  const confirmStash = useCallback((request: StashRequest): void => {
    if (dialog?.domain !== 'stash' || dialog.kind !== request.action || capabilities?.stashOps !== true
      || writeRootRef.current !== dialog.repo) return
    if (request.action !== 'push' && (dialog.kind === 'push' || dialog.stash.sha !== request.sha)) return
    const { repo } = dialog
    if (inFlightRef.current.has(repo)) return
    const base = dialog.kind === 'push' ? null : dialog.stash.base
    setDialogError(null)
    setNotice(null, repo)
    void runRepoWrite(repo, 'stash', request.action, () => api.stashOp(repo, request), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === repo
      if (!run.ok) {
        const { error } = run
        if (error.code === 'stash-missing') refresh('stash-drop', repo)
        if (error.code === 'stash-failed') refresh('stash', repo)
        if (error.code === 'stash-conflict') {
          if (current) setDialog(null)
          refresh('stash', repo)
          const paths = error.stashPaths?.paths ?? []
          const list = paths.join(', ') + (error.stashPaths?.pathsTruncated ? ', …' : '')
          setNotice({ tone: 'error', text: paths.length > 0 ? t('stash.applyConflicted', { paths: list }) : errorMessage(t, error) }, repo)
          if (current) restoreFocus()
        } else if (current) setDialogError(error)
        return
      }
      const { value } = run
      if (current) {
        setDialog(null)
        if (request.action === 'push') selectStashResult(stashNode(value.sha))
        else if (request.action === 'apply') selectStashResult(worktreeNode(repo))
        else if (request.action === 'branch') {
          abortBranches()
          clearBranches()
          resetReadingForNewHead()
        } else if (stateRef.current.node === stashNode(value.sha)) {
          selectStashResult(base !== null && commitIndex.has(base) ? base : null)
        }
      }
      refresh(request.action === 'drop' ? 'stash-drop' : 'stash', repo)
      const params = { selector: value.selector, branch: 'branch' in value ? value.branch : '' }
      const key = request.action === 'push' ? 'stash.saved' : request.action === 'branch' ? 'stash.branched'
        : request.action === 'drop' ? 'stash.dropped' : 'dropped' in value && value.dropped ? 'stash.popped'
          : request.drop ? 'stash.appliedKept' : 'stash.applied'
      setNotice({ tone: 'info', text: t(key, params) }, repo)
      if (current) restoreFocus()
    })
  }, [abortBranches, api, capabilities, clearBranches, commitIndex, dialog, refresh, resetReadingForNewHead, restoreFocus,
    runRepoWrite, selectStashResult, scopeId, sessionRef, setNotice, stateRef, t])

  /** Save one edited working-tree file. The file layer shows a refused save beside the draft it keeps. */
  const saveFile = useCallback(async (file: EditableFile): Promise<SaveOutcome> => {
    const repo = writeRootRef.current
    if (repo === null || capabilities?.fileEdit !== true) return { status: 'busy' }
    const run = await runRepoWrite(repo, 'edit', 'save', () => api.saveFile(repo, file), result => {
      if (result.ok && sessionRef.current === scopeId) refresh('edit', repo)
    })
    if (!run.started) return { status: 'busy' }
    return run.ok ? { status: 'saved', version: run.value.version } : { status: 'failed', error: run.error }
  }, [api, capabilities, refresh, runRepoWrite, scopeId, sessionRef])

  /** Organize working-tree files. The file layer reports what was done, and what was refused. */
  const organizeFiles = useCallback(async (action: FileAction): Promise<OrganizeOutcome> => {
    const repo = writeRootRef.current
    if (repo === null || capabilities?.fileEdit !== true) return { status: 'busy' }
    const run = await runRepoWrite(repo, 'edit', 'organize', () => api.organizeFiles(repo, action), result => {
      if (result.ok && result.value.outcome !== 'confirm' && sessionRef.current === scopeId) refresh('edit', repo)
    })
    if (!run.started) return { status: 'busy' }
    return run.ok ? { status: 'answered', answer: run.value } : { status: 'failed', error: run.error }
  }, [api, capabilities, refresh, runRepoWrite, scopeId, sessionRef])

  const confirmWorktree = useCallback((create?: WorktreeCreateRequest): void => {
    if (dialog?.domain !== 'worktree' || stateRef.current.repo !== dialog.repo) return
    const request: WorktreeRequest | undefined = dialog.kind === 'create'
      ? create
      : {
        action: dialog.kind,
        worktree: dialog.tree.path,
        ...(dialog.commitBased ? { expectedName: dialog.tree.name } : {
          expectedBranch: dialog.tree.branch,
          expectedHead: dialog.tree.branch === null ? dialog.tree.head ?? undefined : undefined,
        }),
      }
    const repo = dialog.repo
    if (request === undefined || inFlightRef.current.has(repo)) return
    setDialogError(null)
    setNotice(null, repo)
    void runRepoWrite(repo, 'worktree', request.action, () => api.worktree(repo, request), run => {
      if (sessionRef.current !== scopeId) return
      if (run.ok || ['worktree-partial', 'worktree-stale'].includes(run.error.code ?? '')) {
        onWorktreeChange(repo, run.ok && request.action === 'create' ? run.value.path : undefined)
      }
      const current = stateRef.current.repo === repo
      if (!run.ok) {
        if (current) setDialogError(run.error)
        return
      }
      if (current) {
        abortBranches()
        clearBranches()
        setDialog(null)
      }
      const key = request.action === 'create' ? 'worktree.created'
        : request.action === 'forget' ? 'worktree.forgotten' : 'worktree.removed'
      setNotice({ tone: 'info', text: t(key, { path: run.value.path }), domain: 'worktree' }, repo)
      if (current) restoreFocus()
    })
  }, [abortBranches, api, clearBranches, dialog, onWorktreeChange, restoreFocus, runRepoWrite, scopeId, sessionRef, setNotice, stateRef, t])

  /** Close the open confirmation dialog unless its own write is running. */
  const cancelDialog = useCallback((): void => {
    if (dialogWriting) return
    if (dialog?.domain === 'tag') {
      tagRemotesControllerRef.current?.abort()
      tagRemotesControllerRef.current = null
      setTagRemotes(idleRemotes())
    }
    setDialog(null)
    setDialogError(null)
    restoreFocus(true)
  }, [dialog, dialogWriting, restoreFocus])

  return {
    menu,
    dialog,
    dialogError,
    tagRemotes,
    inFlight,
    activeWrite,
    repoBusy,
    dialogWriting,
    openWorktreeCreate,
    openWorktreeActions,
    confirmWorktree,
    resetActionsUi,
    sync,
    isRepoWriting,
    fetchRepository,
    fetchRepositories,
    openSyncActions,
    syncRepository,
    batchSyncing: batch !== null && batch.result === null,
    batchAction: batch?.scopeId === scopeId ? batch.action : null,
    batchRange: batch?.scopeId === scopeId ? batch.range : null,
    batchSyncResult: batch?.scopeId === scopeId ? batch.result : null,
    syncRepositories,
    stage,
    stageHistory,
    switchBranch,
    openBranchActions,
    openCommitActions,
    openStashActions,
    openStashSave,
    confirmStash,
    branchFromStash,
    saveFile,
    organizeFiles,
    clearDialogError,
    onRefActions,
    closeMenu,
    chooseMenuAction,
    openAction,
    confirmDialog,
    confirmPublish,
    cancelDialog,
  }
}

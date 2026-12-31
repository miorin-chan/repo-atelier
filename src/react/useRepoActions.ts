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

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject, RefObject } from 'react'
import type { Translate } from './translate.js'

import {
  failureOf, type Api, type ApiFailure, type BranchOpTarget, type ChangeCommand, type CommitNode, type CommitOpTarget, type FetchAnswer,
  type RepositoryCapabilities, type StageRequest, type StatusData, type SyncAnswer,
  type WorktreeCreateRequest, type WorktreeInfo, type WorktreeRemovalAction, type WorktreeRequest,
} from './api.js'
import { worktreeActionReason, worktreeNeedsRefresh } from './worktrees.js'
import { refusedInspection, retiredWrite, uncertainWrite, withSnapshot } from './writeProtection.js'
import { remoteDeletionExpired, type BranchMenuAction, type BranchOpAction } from './branch.js'
import { COMMIT_ACTION_META, commitActions, type CommitAction, type CommitDialogKind } from './commit.js'
import {
  BATCH_RULE_KEYS, BATCH_SYNC_MODES, isBatchSyncMode, SYNC_BUSY_KEYS, SYNC_MENU_ACTIONS,
  type BatchScope, type BatchSyncAction, type BatchSyncMode, type SyncMode,
} from './sync.js'
import { executeRefCommand, refChoices, refConfirmationExpired } from './ref-management.js'
import type { BrowseRefs, MergeAction, RefAction, RefBadgeTarget, RefChoice, RefCommand, RefDialog, RefOutcome, RefTarget } from './ref-management.js'
import type { RefIdentity } from '../core/refs.js'
import { commitBranchRelation, reachableCommits } from './history/commits.js'
import {
  branchOpMessage, commitOpMessage, errorMessage, formatCount, formatPlural, shortChangeId, shortSha, switchMessage, syncMessage,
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
import type { MergeReference } from '../core/change.js'
import { REVISION_ACTIONS, type RevisionAction, type RevisionImpact, type RevisionWrite } from '../core/revision.js'
import type { EditableFile } from '../core/edit.js'
import type { ChangeImpact, ChangeTargetImpact, ExpectedCheckout, NameAction, NameImpact, PublishTarget, SnapshotImpact } from '../core/protocol.js'
import { useRead } from './useRefReads.js'
import type { FileAction } from '../core/files.js'
import type { SaveOutcome } from './detail/FileView.jsx'
import type { OrganizeOutcome } from './detail/organize.js'

/** One write domain under the per-repository lock. */
export type RepoWriteDomain = 'sync' | 'switch' | 'branch' | 'tag' | 'commit' | 'change' | 'revision' | 'name' | 'stage' | 'worktree' | 'stash' | 'fetch' | 'edit'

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
export type Notice = {
  tone: 'error' | 'info'
  text: string
  domain?: 'worktree' | 'sync' | 'fetch' | 'merge-pending' | 'git-view'
} | {
  domain: 'change'
  tone: 'error' | 'info'
  text: string
  conflicts?: { head: string; changeId: string; files?: string[] }
} | {
  domain: 'name'
  tone: 'info'
  text: string
  moved: { target: string; head: string; tag: boolean } | null
}

/** The outcome of one write that was under the lock. */
export type RepoWriteSettled<T> =
  | { started: true; ok: true; value: T }
  | { started: true; ok: false; error: ReturnType<typeof failureOf> }

/** The outcome of one write: refused, or settled. */
export type RepoWriteResult<T> = { started: false } | RepoWriteSettled<T>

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

/** Timeline badges can also name non-Git refs. Narrow the kind before opening a menu. */
export type RefEntry = Omit<RefBadgeTarget, 'kind'> & { kind: string }

/** The target the shared ref and commit actions menu paints. */
export interface RefMenuTargetBase {
  name: string
  detail?: string
  current?: boolean
  disabledActions?: Record<string, string>
  x: number
  y: number
}

/** Menus opened on a badge resolve its exact identity before showing a write form. */
export interface BranchMenuTarget extends RefMenuTargetBase {
  domain: 'refs'
  kind: RefBadgeTarget['kind']
  target: RefBadgeTarget
  choices: RefChoice<RefAction | 'details'>[]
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
export type RefMenuTarget = BranchMenuTarget | CommitMenuTarget | WorktreeMenuTarget | StashMenuTarget | SyncMenuTarget | ChangeMenuTarget

type ChangeAction = ChangeCommand['action'] | RevisionAction | NameAction | 'advance-head' | 'locate' | 'copy-name' | 'copy-id' | 'copy-change-id'

function isRevisionAction(action: ChangeAction): action is RevisionAction {
  return REVISION_ACTIONS.some(kind => kind === action)
}

function canMergeChange(head: string, target: string): boolean {
  return head !== target && !/^0+$/u.test(head) && !/^0+$/u.test(target)
}

export interface ChangeReference {
  kind: 'bookmark' | 'remote' | 'tag'
  name: string
  conflict?: boolean
  remote?: string
}

interface ChangeMenuSource extends RefMenuTargetBase {
  domain: 'change'
  kind: 'change'
  repo: string
  target: string
  changeId?: string
  reference?: ChangeReference
}

interface ChangeMenuTarget extends ChangeMenuSource {
  actions: ChangeAction[]
  hint?: string
  locate?: string
}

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
  | { domain: 'branch'; kind: BranchMenuAction; branch: string; remote?: string; local?: string; receiver?: string;
      expectedTip?: string; expectedUpstream?: string }
  | { domain: 'commit'; kind: CommitAction; sha: string; subject: string; source?: RefIdentity }
  | { domain: 'stash'; kind: StashMenuAction; stash: StashTarget }
  | { domain: 'worktree'; kind: WorktreeRemovalAction; tree: WorktreeInfo }

/** One branch confirmation dialog. */
export interface BranchDialogRequest {
  domain: 'branch'
  repo: string
  expected?: ExpectedCheckout
  expectedTip?: string
  kind: Exclude<BranchOpAction, 'push' | MergeAction | 'delete'>
  branch: string
  current: string | null
  remote?: string
  local?: string
}

/** One commit confirmation dialog. */
export interface CommitDialogRequest {
  domain: 'commit'
  repo: string
  expected?: ExpectedCheckout
  kind: Exclude<CommitDialogKind, 'tag' | 'merge'>
  source?: RefIdentity
  sha: string
  shortSha: string
  current: string | null
  subject: string
}

export type StashDialogRequest = { domain: 'stash'; repo: string; current: string | null } & (
  | { kind: 'push'; summary: WorktreeSummary }
  | { kind: StashMenuAction; stash: StashTarget; detail?: StashDetail }
)

export type ChangeTargetRequest = {
  domain: 'change'
  repo: string
  head: string
  target: string
} & ({ kind: 'merge'; reference?: MergeReference } | { kind: 'from' | 'describe' | 'edit'; reference?: never })

export interface SnapshotRequest {
  domain: 'change'
  kind: 'snapshot'
  repo: string
  head: string
}

export interface RevisionRequest {
  domain: 'revision'
  kind: RevisionAction
  repo: string
  head: string
  target: string
}

/** A name always pins a commit in the selected repository, even when only a sibling is checked. */
interface NameScope {
  repo: string
  selected: string[]
  head: string | null
}

export type NameRequest = {
  domain: 'name'
  repo: string
  selected: string[]
  target: string
  targetWorkspaces: string[]
  draft?: string
} & ({ kind: 'advance'; fixedName: string; fixedCommit: string }
  | { kind: NameAction; fixedName?: never; fixedCommit?: never })

interface NameBrowserRequest {
  domain: 'name'
  kind: 'browse'
  repo: string
}

/** The open confirmation dialog. */
export type RepoDialogRequest = BranchDialogRequest | RefDialog | CommitDialogRequest | WorktreeDialogRequest | StashDialogRequest
  | { domain: 'sync'; kind: 'push'; repo: string }
  | { domain: 'change'; kind: 'new'; repo: string; impact: ChangeImpact }
  | ChangeTargetRequest | SnapshotRequest | RevisionRequest | NameRequest | NameBrowserRequest

export type WorktreeDialogRequest = { domain: 'worktree'; repo: string; commitBased: boolean } & (
  | { kind: 'create'; detach?: string; source?: RefIdentity }
  | { kind: WorktreeRemovalAction; tree: WorktreeInfo }
)

/** Only editable fields come back from the branch and commit dialogs. */
export type DialogConfirmValues = Pick<BranchOpTarget, 'name' | 'local' | 'fastForward' | 'localTip' | 'localCurrent'>
  & Pick<CommitOpTarget, 'checkout' | 'mode'>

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
  /** The full working-copy commit id while the selected workspace may create a child. */
  newChangeHead: string | null
  /** The full working-copy commit id while the selected workspace may operate on revisions. */
  revisionHead: string | null
  /** The recorded head of the single selected colocated workspace. */
  snapshotHead: string | null
  onSnapshotRecorded: (head: string) => void
  naming: NameScope | null
  locateName: (sha: string) => void
  pinReading: (sha: string) => void
  selectChangedTarget: (sha: string) => void
  followRevision: (focus: string, head: string) => void
  worktrees?: readonly WorktreeInfo[]
  /** Its backend's capabilities. */
  capabilities: RepositoryCapabilities | null
  /** The refresh or failure message while commands cannot rely on the displayed history. */
  historyBlocked: string | undefined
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
  onIndexChange: (repo: string) => void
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
  setNotice: (notice: Notice | null, repo: string | null) => void
  /** Drop the header's branch listing. */
  clearBranches: () => void
  /** Cancel the header's branch read. */
  abortBranches: () => void
}

type RefBrowserRequest = Extract<RefDialog, { kind: 'browse' }> | NameBrowserRequest
interface DialogStack {
  dialog: RepoDialogRequest | null
  browser: RefBrowserRequest | null
}

/** The controller the panel calls into. */
export interface RepoActions {
  menu: RefMenuTarget | null
  dialog: RepoDialogRequest | null
  browser: RefBrowserRequest | null
  dialogError: ReturnType<typeof failureOf> | null
  browseRefs: (options: BrowseRefs, element?: HTMLElement | null) => void
  choices: (target: RefTarget) => RefChoice[]
  chooseRef: (action: RefAction, target: RefTarget) => void
  confirmRef: (command: RefCommand) => void
  inFlight: ReadonlyMap<string, RepoWrite>
  activeWrite: RepoWrite | null
  repoBusy: boolean
  dialogWriting: boolean
  onGuardRefusal: (error: ApiFailure) => void
  newChange: (element: HTMLButtonElement) => void
  snapshotOnOpen: (root: string, head: string, signal: AbortSignal) => Promise<{ result: RepoWriteResult<string | null>; submitted: boolean }>
  openSnapshot: (element: HTMLButtonElement | null) => void
  confirmSnapshot: (impact: SnapshotImpact) => void
  confirmChange: () => void
  openChangeActions: (sha: string, point: MenuPoint, element: HTMLElement | null, reference?: ChangeReference) => void
  confirmChangeTarget: (impact: ChangeTargetImpact, command: ChangeCommand) => void
  confirmRevision: (write: RevisionWrite, impact: RevisionImpact) => void
  browseNames: (element: HTMLElement) => void
  saveNameDraft: (value: string) => void
  confirmName: (impact: NameImpact, name: string) => void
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
  switchBranch: (branch: string, expectedTip?: string) => Promise<void>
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
  copyText: (text: string) => void
  openAction: (action: RepoAction, restore?: () => void) => boolean
  confirmDialog: (values: DialogConfirmValues) => void
  confirmPublish: (target: PublishTarget) => void
  cancelDialog: () => void
}

/** Extract the checked-out branch name from status data, or null when detached/unborn. */
function checkedOutBranch(statusData: StatusData | null): string | null {
  const info = statusData?.branch
  return info !== undefined && info !== null
    && info.detached !== true && info.unborn !== true && typeof info.name === 'string'
    ? info.name
    : null
}

function expectedCheckout(status: StatusData | null, repo: string): ExpectedCheckout | undefined {
  const current = checkedOutBranch(status)
  if (current !== null && status?.repo?.path === repo && status.branch?.oid) {
    return { worktree: repo, ref: `refs/heads/${current}`, head: status.branch.oid }
  }
}

/** Manage repository writes, shared ref/commit menus, and action dialogs. */
export function useRepoActions({
  api, scopeId, repo, stateRef, sessionRef, statusData, capabilities, worktrees, newChangeHead, selectChangedTarget,
  naming, locateName, pinReading, revisionHead, snapshotHead, onSnapshotRecorded, followRevision,
  historyBlocked, commits, commitIndex, head, rootRef, onRestoreFocus, t, locale,
  refresh, batchConcurrency, onBatchMode, onFetched, onIndexChange, onWorktreeChange, resetReadingForNewHead, setNotice, clearBranches, abortBranches, getStashDetail, selectStashResult,
}: UseRepoActionsParams): RepoActions {
  const [inFlight, setInFlight] = useState<ReadonlyMap<string, RepoWrite>>(new Map())
  const inFlightRef = useRef<Map<string, RepoWrite>>(new Map())
  const batchRunning = useRef(false)
  const batchActionRef = useRef<BatchSyncAction | null>(null)
  const [batch, setBatch] = useState<{
    scopeId: string; action: BatchSyncAction; range: BatchScope; result: BatchSyncResult | null
  } | null>(null)
  const [menu, setMenu] = useState<Exclude<RefMenuTarget, ChangeMenuTarget> | ChangeMenuSource | null>(null)
  // Keep the browser mounted behind a confirmation. Escape restores the filter, page and explicit remote snapshot.
  const [{ dialog, browser }, setStack] = useState<DialogStack>({ dialog: null, browser: null })
  const setDialog = useCallback((next: RepoDialogRequest | null) => {
    setStack(previous => ({ dialog: next, browser: next === null ? null
      : next.kind === 'browse' ? next
      : previous.browser?.repo === next.repo ? previous.browser : null }))
  }, [])
  const [dialogError, setDialogError] = useState<ReturnType<typeof failureOf> | null>(null)
  // Switching to a single workspace closes the form. Keep the draft only for its exact action and revision.
  const nameDraft = useRef<{ scopeId: string; repo: string; kind: NameAction; target: string; value: string } | null>(null)
  const saveNameDraft = useCallback((value: string) => {
    if (dialog?.domain !== 'name' || dialog.kind === 'browse' || dialog.fixedName !== undefined) return
    const { repo, kind, target } = dialog
    nameDraft.current = value ? { scopeId, repo, kind, target, value } : null
  }, [dialog, scopeId])
  const menuReturnRef = useRef<MenuReturn | null>(null)
  const restoreFrame = useRef<number | null>(null)
  const cancelRestore = useCallback(() => {
    if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current)
    restoreFrame.current = null
  }, [])
  const lookupRef = useRef<AbortController | null>(null)
  const writeRootRef = useRef<string | null>(repo)
  writeRootRef.current = repo

  useEffect(() => () => {
    cancelRestore()
    lookupRef.current?.abort()
  }, [cancelRestore])

  const reachability = useMemo<CommitReachability>(() => reachableCommits(commits, head), [commits, head])

  const selectedRepo = stateRef.current.repo
  const activeWrite = selectedRepo === null ? null : (inFlight.get(selectedRepo) ?? null)
  const repoBusy = activeWrite !== null
  const dialogWrite = dialog?.domain === 'sync' ? inFlight.get(dialog.repo) : activeWrite
  const dialogWriting = dialogWrite != null && dialog !== null
    && (dialog.domain === 'refs' ? dialog.kind === 'form' && dialogWrite.action === `refs:${dialog.action}`
      : dialogWrite.domain === dialog.domain && dialogWrite.action === dialog.kind)
  const isRepoWriting = useCallback((repo: string) => inFlightRef.current.has(repo), [])

  /** Clear menu/dialog UI when switching repositories or sessions without disturbing in-flight locks. */
  const resetActionsUi = useCallback((): void => {
    cancelRestore()
    lookupRef.current?.abort()
    setMenu(null)
    setDialog(null)
    setDialogError(null)
    menuReturnRef.current = null
  }, [cancelRestore])

  /** Restore focus to a cancelled keyboard/badge opener or back to panel navigation. */
  const restoreFocus = useCallback((cancelled = false): void => {
    cancelRestore()
    const entry = menuReturnRef.current
    menuReturnRef.current = null
    const domain = entry?.domain
    restoreFrame.current = requestAnimationFrame(() => {
      restoreFrame.current = null
      if (menuReturnRef.current !== null) return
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
          || domain === 'change'
          || domain === 'name'
          || domain === 'refs'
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
  }, [cancelRestore, onRestoreFocus, rootRef])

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

  // Leaving the checkout cancels the inspection, never a submitted write.
  const snapshotOnOpen = useCallback(async (root: string, head: string, signal: AbortSignal) => {
    let submitted = false
    const result = await runRepoWrite(root, 'change', 'snapshot', async () => {
      const impact = await api.snapshotImpact(root, head, signal)
      if (signal.aborted || root !== writeRootRef.current || scopeId !== sessionRef.current) return null
      submitted = true
      return (await api.writeSnapshot(root, impact)).head
    }, run => {
      if (submitted && scopeId === sessionRef.current && (!run.ok || run.value !== head)) {
        refresh('readback', root, true)
      }
    })
    return { result, submitted }
  }, [api, refresh, runRepoWrite, scopeId, sessionRef])

  const browseRefs = useCallback((options: BrowseRefs, element?: HTMLElement | null) => {
    const root = stateRef.current.repo
    if (!root) return
    if (element) menuReturnRef.current = { domain: 'refs', element }
    setMenu(null)
    setDialogError(null)
    setDialog({ domain: 'refs', kind: 'browse', repo: root, options })
  }, [stateRef])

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
        : { tone: 'error', text: run.error.code === 'diverged' ? t('error.diverged') : errorMessage(t, run.error), domain: 'sync' }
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
  const switchBranch = useCallback(async (branch: string, expectedTip?: string): Promise<void> => {
    const repo = writeRootRef.current
    if (capabilities?.branchSwitch !== true || repo === null || inFlightRef.current.has(repo)) return
    setNotice(null, repo)
    abortBranches()
    const run = await runRepoWrite(repo, 'switch', 'switch', () => api.switchBranch(repo, branch, expectedTip))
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

  const choices = useCallback((target: RefTarget | RefBadgeTarget) => refChoices(target, checkedOutBranch(statusData),
    capabilities?.worktreeCreate === true, t), [capabilities, statusData, t])

  /** Open the local, remote-tracking branch or tag menu from a badge. */
  const openBranchActions = useCallback((entry: RefEntry, point: MenuPoint, returnElement?: HTMLElement | null) => {
    const kind = entry.kind
    if (kind !== 'branch' && kind !== 'remote' && kind !== 'tag') return
    if (kind === 'tag' ? !capabilities?.tagOps : !capabilities?.branchOps) return
    if (kind === 'remote' && (!entry.remote || !entry.branch)) return
    const current = kind === 'branch' && entry.name === checkedOutBranch(statusData)
    const target: RefBadgeTarget = { ...entry, kind, current,
      checkout: entry.checkout ?? (kind === 'branch' ? worktrees?.find(tree => tree.branch === entry.name)?.path : undefined),
      upstream: current ? statusData?.branch?.upstream ?? null : entry.upstream,
      sha: entry.sha ?? (current ? statusData?.branch?.oid : undefined) }
    const rows = choices(target)
    menuReturnRef.current = { element: returnElement ?? null, domain: 'refs' }
    setMenu({
      domain: 'refs', kind, target, current, name: entry.name,
      choices: kind === 'tag' ? [{ id: 'details', label: t('refs.tagDetails') }, ...rows] : rows,
      x: point.clientX,
      y: point.clientY,
    })
    return true
  }, [capabilities, choices, statusData, t, worktrees])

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

  const canTarget = newChangeHead !== null && capabilities?.changeTargets === true
  const browseNames = (element: HTMLElement) => {
    if (!naming) return
    menuReturnRef.current = { element, domain: 'name' }
    setDialogError(null)
    setDialog({ domain: 'name', kind: 'browse', repo: naming.repo })
  }
  const openChangeActions: RepoActions['openChangeActions'] = (sha, point, element, reference) => {
    if (!selectedRepo) return
    const index = commitIndex.get(sha)
    const commit = index === undefined ? undefined : commits[index]
    // Header badges may already have an exact SHA before their history page arrives.
    if (!reference && !commit?.changeId) return
    if (!browser) menuReturnRef.current = { element, domain: 'change' }
    setMenu({
      domain: 'change', kind: 'change', repo: selectedRepo, target: sha, reference, changeId: commit?.changeId ?? undefined,
      name: naming && reference ? reference.name : shortChangeId(commit?.changeId ?? sha),
      detail: reference?.conflict ? `${t('overview.operation.bookmarkConflict')} · ${shortSha(sha)}`
        : commit ? commit.subject || t('commit.noDescription') : shortSha(sha),
      x: point.clientX, y: point.clientY,
    })
  }

  // A filtered or paged graph cannot prove ancestry. The unnamed inspection checks the entire store.
  const shortcut = useMemo(() => {
    if (historyBlocked || repoBusy || !naming?.head || menu?.domain !== 'change' || menu.repo !== naming.repo || menu.target === naming.head
      || menu.reference?.kind !== 'bookmark' || menu.reference.conflict || menu.reference.remote) return null
    const { repo, selected, head } = naming
    const { reference, target } = menu
    return async (signal: AbortSignal) => {
      const impact = await api.nameImpact(repo, selected, head, 'advance', '', signal)
      return impact.blocked === 'missing' && impact.head === head && impact.target === head
        && impact.candidates.some(candidate => candidate.name === reference.name && candidate.commit === target)
    }
  }, [api, historyBlocked, repoBusy, menu, naming])
  const eligibility = useRead(shortcut)
  const eligible = eligibility.status === 'ready' && eligibility.data
  // Pin the clicked revision. Recompute commands from the current checkout after each refresh.
  const offeredMenu = useMemo<RefMenuTarget | null>(() => {
    if (menu?.domain !== 'change') return menu
    if (menu.repo !== selectedRepo) return null
    const { target, reference, changeId } = menu
    const expired = !historyBlocked && changeId !== undefined && !commitIndex.has(target)
    const actions: ChangeAction[] = []
    const local = reference?.kind !== 'remote' && !reference?.remote && !reference?.conflict
    if (!expired) {
      if (canTarget && local) {
        actions.push('new')
        if (!reference && target !== newChangeHead) actions.push('edit')
        if (!reference || !naming) actions.push('describe')
      }
      if (!reference && naming) actions.push('bookmark', 'advance', 'tag')
      if (canTarget && local && canMergeChange(newChangeHead, target)) actions.push('merge')
      if (!reference && revisionHead && !/^0+$/u.test(target)) actions.push(...REVISION_ACTIONS)
      if (eligible) actions.push('advance-head')
    }
    const blocked = activeWrite ? t(activeWrite.action === 'snapshot' ? 'snapshot.working' : 'error.busy')
      : historyBlocked
    const disabledActions = blocked ? Object.fromEntries(actions.map(action => [action, blocked])) : undefined
    const workspace = local && naming && (naming.selected.length !== 1 || naming.selected[0] !== menu.repo)
      ? worktrees?.find(tree => tree.path === menu.repo)?.name : undefined
    const hint = expired ? t('change.expired') : blocked ?? (workspace ? t('change.single', { workspace })
      : !actions.length && !reference ? t('file.readOnly') : undefined)
    // A change can have divergent revisions. Only navigate to a unique replacement, never write to it.
    const matches = expired ? commits.filter(commit => commit.changeId === changeId) : []
    const locate = !expired ? target : matches.length === 1 ? matches[0].sha : undefined
    if (locate) actions.push('locate')
    if (reference) actions.push('copy-name')
    actions.push('copy-id')
    if (changeId && !reference) actions.push('copy-change-id')
    return { ...menu, actions, locate, hint, disabledActions }
  }, [menu, selectedRepo, historyBlocked, commitIndex, commits, canTarget, newChangeHead, naming, revisionHead, eligible, activeWrite, t, worktrees])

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

  /** Leave the native context menu alone when the badge has no actions. */
  const onRefActions = useCallback((reference: RefEntry, event: RefActionEvent, returnElement?: HTMLElement | null): void => {
    if (openBranchActions(reference, event, returnElement)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, [openBranchActions])

  /** Close the open actions menu. */
  const closeMenu = useCallback((restore: boolean): void => {
    setMenu(null)
    if (browser?.domain === 'name') return
    if (restore) restoreFocus(true)
    else menuReturnRef.current = null
  }, [browser, restoreFocus])

  /** Settle badge, browser and commit writes before releasing the repository lock. */
  const runDialogWrite = useCallback(async (
    domain: RefCommand['domain'],
    source: BranchOpAction | CommitDialogRequest['kind'] | Extract<RefDialog, { kind: 'form' }>,
    execute: (repo: string) => Promise<RefOutcome>,
  ): Promise<void> => {
    const repo = writeRootRef.current
    if (repo === null || inFlightRef.current.has(repo)) return
    const action = typeof source === 'string' ? source : `refs:${source.action}`
    const direct = action === 'push'
    setDialogError(null)
    setNotice(null, repo)
    await runRepoWrite(repo, domain, action, () => execute(repo), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === repo
      if (!run.ok) {
        if (direct || refConfirmationExpired(run.error) || remoteDeletionExpired(action, run.error.code)) refresh(domain, repo)
        if (direct || (!current && run.error.fetched !== undefined)) setNotice({ tone: 'error', text: errorMessage(t, run.error) }, repo)
        else if (current) setDialogError(run.error)
        return
      }
      refresh(domain, repo)
      const outcome = run.value
      if ('created' in outcome) {
        if (current && typeof source !== 'string') {
          setDialog({ ...source, created: outcome.created })
          setDialogError(outcome.error)
        } else setNotice({ tone: 'error', text: t('refForm.created', { remote: outcome.created.remote }) }, repo)
        return
      }
      if (current) {
        abortBranches()
        clearBranches()
        setDialog(null)
        if (outcome.switched && writeRootRef.current === repo) resetReadingForNewHead()
        if (!direct) restoreFocus(false)
      }
      setNotice({ tone: outcome.partial ? 'error' : 'info', text: outcome.text, domain: outcome.domain }, repo)
    })
  }, [abortBranches, clearBranches, refresh, resetReadingForNewHead, restoreFocus, runRepoWrite, scopeId, sessionRef, setDialog, setNotice, stateRef, t])

  const confirmRef = useCallback((command: RefCommand) => {
    if (dialog?.domain !== 'refs' || dialog.kind !== 'form' || dialog.repo !== writeRootRef.current) return
    void runDialogWrite(command.domain, dialog, repo => executeRefCommand(api, repo, command, t))
  }, [api, dialog, runDialogWrite, t])

  const runBranchAction = useCallback((action: BranchDialogRequest['kind'] | 'push', target: BranchOpTarget) =>
    runDialogWrite('branch', action, async repo => {
      const result = await api.branchOp(repo, action, target)
      const switched = action === 'checkout-remote' && !(result?.result === 'up-to-date' && result.switched === false)
      return { text: branchOpMessage(t, action, target.branch, result), switched }
    }), [api, runDialogWrite, t])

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
      if (sessionRef.current !== scopeId) return
      // The row belongs to the written checkout even if the user has moved on.
      const reread = needsRefresh(run)
      if (reread) onIndexChange(repo)
      if (writeRootRef.current !== repo) return
      if (reread) refresh('stage', repo)
      setNotice(run.ok
        ? { tone: 'info', text: t(successKey) }
        : { tone: 'error', text: errorMessage(t, run.error) }, repo)
    })
    return result.started && needsRefresh(result)
  }, [capabilities, onIndexChange, refresh, runRepoWrite, scopeId, sessionRef, setNotice, t])

  const stage = useCallback((target: StageRequest): Promise<boolean> => runStageWrite(target.scope, repo => api.stage(repo, target),
    target.scope === 'staged' ? 'stage.unstaged' : 'stage.staged'), [api, runStageWrite])

  const stageHistory = useCallback((action: string, id: string): Promise<boolean> => runStageWrite(action, repo => api.stageHistory(repo, action, id),
    action === 'undo' ? 'stage.undone' : 'stage.redone'), [api, runStageWrite])

  /** Resolve a badge once, before the confirmation opens. No changed identity can replace it afterwards. */
  const resolveRef = useCallback((target: RefBadgeTarget, accept: (entry: RefTarget) => void) => {
    const root = writeRootRef.current
    if (root === null) return
    lookupRef.current?.abort()
    const controller = new AbortController()
    lookupRef.current = controller
    setMenu(null)
    setDialogError(null)
    setDialog({ domain: 'refs', kind: 'lookup', repo: root, target })
    void api.refs(root, { kind: target.kind, name: target.name }, controller.signal).then(({ entries }) => {
      if (controller.signal.aborted || root !== writeRootRef.current || sessionRef.current !== scopeId) return
      const entry = entries.find(row => row.kind === target.kind && row.name === target.name)
      if (!entry || (target.sha && target.sha !== entry.sha)) {
        setDialogError({ code: 'ref-stale' })
        return
      }
      accept(entry)
    }).catch(error => {
      if (!controller.signal.aborted) setDialogError(failureOf(error))
    })
  }, [api, scopeId, sessionRef])

  /** Open the existing confirmation or run the action directly, with or without a menu. */
  const openAction = useCallback((action: RepoAction, restore?: () => void): boolean => {
    const repo = stateRef.current.repo
    // A write already in flight only disables the dialog's confirm button, as
    // the menu always did; direct buttons are disabled before they get here.
    if (repo === null || capabilities === null
      || (action.domain !== 'worktree' && writeRootRef.current !== repo)) return false
    const current = checkedOutBranch(statusData)
    const expected = expectedCheckout(statusData, repo)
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
          run = () => switchBranch(branch, action.expectedTip)
        } else if (kind === 'push') {
          if (!action.expectedUpstream || !action.expectedTip) return false
          run = () => runBranchAction(kind, { branch, expectedTip: action.expectedTip, expectedUpstream: action.expectedUpstream })
        } else if (kind === 'merge' || kind === 'merge-remote' || kind === 'pull-remote' || kind === 'delete') {
          if (kind !== 'delete' && !expected) return missingCheckout('branch')
          if (restore !== undefined) menuReturnRef.current = { element: null, domain: 'refs', restore }
          const source = kind === 'merge' || kind === 'delete' ? 'branch' : 'remote'
          resolveRef({ kind: source, name: branch, sha: action.expectedTip }, target => {
            setDialog({ domain: 'refs', kind: 'form', action: kind, target, expected, repo })
          })
          return true
        } else {
          if (kind === 'rebase' && expected === undefined) return missingCheckout('branch')
          request = { domain: 'branch', repo, kind, branch, current, remote, local,
            expected: kind === 'rebase' ? expected : undefined, expectedTip: action.expectedTip }
        }
        break
      }
      case 'commit': {
        if (capabilities.commitOps !== true) return false
        const kind = COMMIT_ACTION_META[action.kind].dialogKind
        if (kind === null) {
          // The worktree form opens filled in: this commit, with a detached HEAD.
          if (capabilities.worktreeCreate !== true) return false
          request = { domain: 'worktree', kind: 'create', repo, commitBased: false, detach: action.sha, source: action.source }
          break
        }
        const changesHistory = kind !== 'checkout' && kind !== 'branch' && kind !== 'tag'
        if (changesHistory && expected === undefined) return missingCheckout('commit')
        if (kind === 'tag' || kind === 'merge') {
          request = { domain: 'refs', kind: 'form', repo, action: kind === 'tag' ? 'create-tag' : 'merge',
            expected: kind === 'merge' ? expected : undefined,
            target: { kind: 'commit', name: action.subject || shortSha(action.sha), sha: action.sha } }
          break
        }
        request = {
          domain: 'commit', repo, kind, expected: changesHistory ? expected : undefined,
          sha: action.sha, shortSha: shortSha(action.sha), current, subject: action.subject, source: action.source,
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
      setDialog(null)
      // Direct controls already hold focus; only the closed menu needs to return it.
      if (restore === undefined) restoreFocus(false)
      else menuReturnRef.current = null
      void run()
    } else if (request !== undefined) {
      if (restore !== undefined) menuReturnRef.current = { element: null, domain: request.domain, restore }
      setDialog(request)
    }
    return true
  }, [capabilities, getStashDetail, refresh, resolveRef, restoreFocus, runBranchAction, setNotice, stateRef, statusData, switchBranch, sync, t])

  const copyText = useCallback(async (text: string) => {
    const repo = stateRef.current.repo
    const report = (ok: boolean) => {
      if (sessionRef.current === scopeId) setNotice({ tone: ok ? 'info' : 'error', text: t(ok ? 'status.copied' : 'refs.copyError') }, repo)
    }
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      return report(false)
    }
    report(true)
  }, [scopeId, sessionRef, setNotice, stateRef, t])

  const copyRef = useCallback((text: string) => {
    setMenu(null)
    setDialog(null)
    restoreFocus(true)
    void copyText(text)
  }, [copyText, restoreFocus, setDialog])

  const chooseRef = useCallback(function choose(action: RefAction, target: RefTarget | RefBadgeTarget): void {
    const badge = target.kind !== 'commit' && !('oid' in target)
    if (action === 'copy-name' || action === 'copy-id') {
      const text = action === 'copy-name' ? target.name : target.kind === 'remote-tag' ? target.oid : target.sha
      if (text) copyRef(text)
      else if (badge) resolveRef(target, entry => choose(action, entry))
      return
    }
    const root = writeRootRef.current
    if (!root || stateRef.current.repo !== root) return
    setMenu(null)
    setDialogError(null)
    if (action === 'checkout' || action === 'rename' || action === 'push' || action === 'rebase'
      || action === 'checkout-remote' || action === 'delete-remote') {
      if (target.kind !== 'branch' && target.kind !== 'remote') return
      if (action === 'push' && (target.kind !== 'branch' || !target.upstream)) {
        if (badge) browseRefs({ kind: 'branch', initialName: target.name, initialSha: target.sha ?? undefined, openMenu: true })
        else setDialogError({ code: 'no-upstream' })
        return
      }
      if (badge && !target.sha) return resolveRef(target, entry => choose(action, entry))
      const expectedTip = badge ? target.sha ?? undefined : target.oid
      openAction({ domain: 'branch', kind: action, branch: target.name, expectedTip,
        expectedUpstream: target.kind === 'branch' ? target.upstream ?? undefined : undefined,
        ...(target.kind === 'remote' ? { remote: target.remote, local: target.branch } : {}) })
      return
    }
    if (badge) return resolveRef(target, entry => choose(action, entry))
    if (action === 'create-branch' || action === 'worktree' || action === 'detach') {
      if (target.kind === 'remote-tag' || !target.sha) return
      const source = target.kind === 'commit' ? undefined : { ref: target.ref, oid: target.oid }
      openAction({ domain: 'commit', kind: action === 'worktree' ? 'checkout-worktree' : action === 'detach' ? 'checkout' : action,
        sha: target.sha, subject: target.name, source })
      return
    }
    setDialog({ domain: 'refs', kind: 'form', action, repo: root, target, expected: expectedCheckout(statusData, root) })
  }, [browseRefs, copyRef, openAction, resolveRef, stateRef, statusData])

  /** Translate one enabled menu item into the same explicit target used by direct buttons. */
  const chooseMenuAction = (action: string): void => {
    const menu = offeredMenu
    if (menu === null || menu.disabledActions?.[action] !== undefined) return
    const chosen = <T extends string,>(kinds: readonly T[]) => kinds.find(kind => kind === action)
    switch (menu.domain) {
      case 'change': {
        const kind = chosen(menu.actions)
        if (!kind || menu.repo !== stateRef.current.repo || sessionRef.current !== scopeId) return
        if (kind === 'locate') {
          if (!menu.locate) return
          resetActionsUi()
          locateName(menu.locate)
          return
        }
        if (kind === 'copy-id' || kind === 'copy-change-id' || kind === 'copy-name') {
          const value = kind === 'copy-id' ? menu.target : kind === 'copy-change-id' ? menu.changeId : menu.reference?.name
          if (value) copyRef(value)
          return
        }
        if (isRepoWriting(menu.repo)) return
        setMenu(null)
        // Opening a confirmation must leave the last conflict result available after cancellation.
        setDialogError(null)
        if (kind === 'bookmark' || kind === 'advance' || kind === 'tag' || kind === 'advance-head') {
          if (!naming) return
          const target = kind === 'advance-head' ? naming.head : menu.target
          if (!target) return
          const commit = commits[commitIndex.get(target) ?? -1]
          const targetWorkspaces = commit?.workingCopies?.map(tree => tree.name) ?? []
          const request = { repo: naming.repo, selected: naming.selected, target, targetWorkspaces }
          if (kind === 'advance-head') {
            if (!menu.reference) return
            setDialog({ domain: 'name', kind: 'advance', ...request, fixedName: menu.reference.name, fixedCommit: menu.target })
          } else {
            const saved = nameDraft.current
            const draft = saved?.scopeId === scopeId && saved.repo === naming.repo && saved.target === target && saved.kind === kind
              ? saved.value : undefined
            setDialog({ domain: 'name', kind, ...request, draft })
          }
          return
        }
        if (isRevisionAction(kind)) {
          if (!repo || !revisionHead || menu.repo !== repo || menu.reference) return
          setDialog({ domain: 'revision', kind, repo, head: revisionHead, target: menu.target })
          return
        }
        if (!repo || !canTarget || menu.repo !== repo) return
        if (kind === 'new' && menu.target === newChangeHead) {
          if (browser) setDialog(null)
          runChange({ element: menuReturnRef.current?.element ?? null })
          return
        }
        const target = { repo, head: newChangeHead, target: menu.target }
        if (kind === 'merge' && menu.reference) {
          const { kind: source, name, remote, conflict } = menu.reference
          if (source === 'remote' || remote || conflict) return
          setDialog({ domain: 'change', kind, ...target, reference: { kind: source, name } })
        } else setDialog({ domain: 'change', kind: kind === 'new' ? 'from' : kind, ...target })
        break
      }
      case 'refs': {
        const choice = menu.choices.find(row => row.id === action)
        if (!choice || choice.disabled) return
        const target = menu.target
        if (choice.id === 'details') browseRefs({ kind: 'tag', initialName: target.name, initialSha: target.sha ?? undefined })
        else chooseRef(choice.id, target)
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
  }

  /** Submit the open confirmation dialog. */
  const confirmDialog = useCallback((values: DialogConfirmValues): void => {
    if (!dialog || dialog.repo !== writeRootRef.current) return
    if (dialog.domain === 'branch' && capabilities?.branchOps) {
      const { kind, branch, expectedTip, expected, remote } = dialog
      void runBranchAction(kind, kind === 'delete-remote' ? { branch, expectedTip, remote } : { ...values, branch, expectedTip, expected })
    } else if (dialog.domain === 'commit' && capabilities?.commitOps) {
      const { kind, sha, expected, source } = dialog
      void runDialogWrite('commit', kind, async repo => {
        const result = await api.commitOp(repo, kind, { ...values, sha, expected, source })
        const switched = kind === 'checkout' || (kind === 'reset' && values.mode === 'hard') || (kind === 'branch' && values.checkout)
        return { text: commitOpMessage(t, kind, dialog, result), switched }
      })
    }
  }, [api, capabilities, dialog, runBranchAction, runDialogWrite, t])

  const clearDialogError = useCallback(() => { setDialogError(null) }, [])

  // Preserve the actual refusal during readback. The temporary absence of a settled
  // head must not turn a blocked index into an expired confirmation.
  const onGuardRefusal = useCallback((error: ApiFailure) => {
    if (!refusedInspection(error) || scopeId !== sessionRef.current) return
    setDialogError(error)
    refresh('readback', stateRef.current.repo, true)
  }, [refresh, scopeId, sessionRef, stateRef])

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
      if (sessionRef.current !== scopeId) return
      if (result.ok) refresh('edit', repo)
      else if (capabilities.workingCopy === 'commit' && retiredWrite(result.error)) refresh('readback', repo, true)
    })
    if (!run.started) return { status: 'busy' }
    return run.ok ? { status: 'saved', version: run.value.version } : { status: 'failed', error: run.error }
  }, [api, capabilities, refresh, runRepoWrite, scopeId, sessionRef])

  /** Organize working-tree files. The file layer reports what was done, and what was refused. */
  const organizeFiles = useCallback(async (action: FileAction): Promise<OrganizeOutcome> => {
    const repo = writeRootRef.current
    if (repo === null || capabilities?.fileEdit !== true) return { status: 'busy' }
    const run = await runRepoWrite(repo, 'edit', 'organize', () => api.organizeFiles(repo, action), result => {
      if (sessionRef.current !== scopeId) return
      if (result.ok && result.value.outcome !== 'confirm') refresh('edit', repo)
      else if (!result.ok && capabilities.workingCopy === 'commit' && retiredWrite(result.error)) refresh('readback', repo, true)
    })
    if (!run.started) return { status: 'busy' }
    return run.ok ? { status: 'answered', answer: run.value } : { status: 'failed', error: run.error }
  }, [api, capabilities, refresh, runRepoWrite, scopeId, sessionRef])

  // Only the inspection is cancellable. A change of context, even one that is
  // subsequently undone, invalidates both that lookup and any confirmation.
  useLayoutEffect(() => {
    if (newChangeHead === null) return
    return () => { lookupRef.current?.abort() }
  }, [scopeId, repo, newChangeHead])

  const staleName = dialog?.domain === 'name' && dialog.kind !== 'browse' && (
    !naming || naming.repo !== dialog.repo || naming.selected.length !== dialog.selected.length
    || naming.selected.some((path, i) => dialog.selected[i] !== path)
    || (dialog.fixedName !== undefined && naming.head !== dialog.target)
  )
  useEffect(() => {
    if (menu?.domain === 'change' && menu.repo !== selectedRepo) closeMenu(true)
    if (dialogWriting || dialogError) return
    if (staleName || (dialog?.domain === 'revision' && (dialog.head !== revisionHead || dialog.repo !== repo))
      || (dialog?.domain === 'change' && dialog.kind !== 'new' && (dialog.repo !== repo
        || (dialog.kind === 'snapshot' ? dialog.head !== snapshotHead : !canTarget || dialog.head !== newChangeHead)))) {
      // Keep the mounted editor and its draft, but retire the inspected target.
      setDialogError({ code: 'worktree-stale' })
    }
  }, [canTarget, closeMenu, dialog, dialogError, dialogWriting, menu, newChangeHead, repo, revisionHead, selectedRepo, snapshotHead, staleName])

  useEffect(() => {
    if (dialog?.domain !== 'change' || dialog.kind !== 'new' || dialogWriting || dialog.impact.head === newChangeHead) return
    setDialog(null)
    if (dialog.repo === repo && scopeId === sessionRef.current) {
      setNotice({ domain: 'change', tone: 'error', text: t('change.stale') }, repo)
      restoreFocus()
    }
  }, [dialog, dialogWriting, newChangeHead, repo, restoreFocus, scopeId, sessionRef, setDialog, setNotice, t])

  const runChange = (source: { element: HTMLElement | null } | { impact: ChangeImpact }): void => {
    if (!repo || !newChangeHead || repo !== writeRootRef.current || sessionRef.current !== scopeId || isRepoWriting(repo)) return
    const confirmed = 'impact' in source
    if (confirmed && source.impact.head !== newChangeHead) return
    const controller = new AbortController()
    lookupRef.current?.abort()
    lookupRef.current = controller
    setDialogError(null)
    let submitted = false
    const warnShared = (workspaces: string[], error: ApiFailure | null = null) => {
      const names = new Intl.ListFormat(locale).format(workspaces)
      setNotice({ domain: 'change', tone: 'error', text: withSnapshot(t, error, t('change.shared', { names })) }, repo)
      refresh('readback', repo, true)
    }
    void runRepoWrite(repo, 'change', 'new', async () => {
      const impact = confirmed ? source.impact : await api.changeImpact(repo, newChangeHead, controller.signal)
      if (controller.signal.aborted || repo !== writeRootRef.current || sessionRef.current !== scopeId) return
      if (impact.affectedWorkspaces.length > 0) return warnShared(impact.affectedWorkspaces)
      if (impact.conflict && !confirmed) {
        menuReturnRef.current = { domain: 'change', element: source.element }
        setDialog({ domain: 'change', kind: 'new', repo, impact })
        return
      }
      submitted = true
      return api.newChange(repo, impact)
    }, run => {
      if (sessionRef.current !== scopeId || (!submitted && controller.signal.aborted)) return
      const current = stateRef.current.repo === repo
      if (confirmed && current) {
        setDialog(null)
        if (!controller.signal.aborted) restoreFocus()
      }
      if (!run.ok) {
        const { code, affectedWorkspaces } = run.error
        if (affectedWorkspaces?.length) return warnShared(affectedWorkspaces, run.error)
        const key = code === 'worktree-dirty' ? 'revision.blocked.gitIndex'
          : code === 'diverged' ? 'snapshot.diverged' : code === 'worktree-stale' ? 'change.stale'
          : code === 'worktree-protected' ? 'change.protected'
          : code === 'worktree-partial' || (submitted && uncertainWrite(run.error)) ? 'change.partial'
          : code === 'busy' ? 'error.busy' : 'change.failed'
        setNotice({ domain: 'change', tone: 'error', text: withSnapshot(t, submitted ? run.error : null, t(key)) }, repo)
        if (submitted || refusedInspection(run.error)) refresh('readback', repo, true)
        return
      }
      if (!run.value) return
      if (current && !controller.signal.aborted) resetReadingForNewHead()
      setNotice({ domain: 'change', tone: 'info', text: t('change.created', { id: shortChangeId(run.value.changeId) }) }, repo)
      refresh('change', repo, true)
    })
  }

  /** Refresh even after an uncertain outcome. Only the original dialog may move the reader. */
  const writeTarget = <T,>(
    request: ChangeTargetRequest | RevisionRequest | SnapshotRequest,
    execute: (repo: string) => Promise<T>,
    select: (value: T) => void,
    result: (value: T) => Extract<Notice, { domain: 'change' }>,
  ) => {
    const { repo, domain, kind } = request
    if (dialogError || repo !== writeRootRef.current || sessionRef.current !== scopeId) return
    const opener = menuReturnRef.current
    void runRepoWrite(repo, domain, kind, () => execute(repo), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === repo && menuReturnRef.current === opener
      // Read back even after an uncertain result. Snapshots preserve the selected workspace and reading anchors.
      refresh(!run.ok || kind === 'snapshot' ? 'readback' : 'change', repo, true)
      if (!run.ok) {
        if (current) setDialogError(run.error)
        return
      }
      if (current) {
        setDialog(null)
        select(run.value)
        restoreFocus()
      }
      setNotice(result(run.value), repo)
    })
  }

  const confirmChangeTarget = (impact: ChangeTargetImpact, command: ChangeCommand) => {
    if (!canTarget || dialog?.domain !== 'change' || dialog.kind === 'new' || dialog.kind === 'snapshot'
      || impact.target !== dialog.target || impact.head !== newChangeHead || dialog.head !== newChangeHead
      || impact.affectedWorkspaces.length || command.action !== (dialog.kind === 'from' ? 'new' : dialog.kind)
      || ((command.action === 'edit' || command.action === 'merge') && impact.uncertainWorkspaces?.length)
      || ((command.action === 'describe' || command.action === 'edit') && (impact.targetImmutable || impact.rewriteWorkspaces.length))
      || (command.action === 'edit' && impact.target === impact.head)
      || (command.action === 'merge' && (!canMergeChange(impact.head, impact.target)
        || command.reference?.kind !== dialog.reference?.kind || command.reference?.name !== dialog.reference?.name))) return
    const follow = command.action === 'edit' || command.action === 'merge'
    writeTarget(dialog, root => api.changeTarget(root, impact, command), ({ target, head }) => {
      if (command.action === 'describe') selectChangedTarget(target)
      else if (follow) followRevision(head, head)
      else resetReadingForNewHead()
    }, ({ target, changeId, descendants, head, conflict, conflictFiles }) => {
      const text = command.action === 'describe'
        ? t('change.saved', { sha: shortSha(target), number: formatCount(descendants, locale) })
        : command.action === 'new' ? t('change.created', { id: shortChangeId(changeId) })
          : t(command.action === 'edit' ? 'change.edited' : 'change.merged', { id: `${shortChangeId(changeId)} · ${shortSha(head)}` })
      const conflicts = follow && conflict ? { head, changeId, files: conflictFiles } : undefined
      return { domain: 'change', tone: 'info', text, conflicts }
    })
  }

  const confirmRevision = (write: RevisionWrite, impact: RevisionImpact) => {
    if (!revisionHead || dialog?.domain !== 'revision'
      || dialog.head !== revisionHead || write.head !== revisionHead || write.target !== dialog.target
      || write.action !== dialog.kind || /^0+$/u.test(write.target) || impact.blocked !== null || impact.affectedWorkspaces.length
      || impact.head !== write.head || impact.source.sha !== write.target || impact.destination?.sha !== write.destination
      || impact.workspace !== write.workspace || impact.fingerprint !== write.fingerprint) return
    writeTarget(dialog, root => api.writeRevision(root, write, impact), ({ focus, head }) => {
      followRevision(focus, head)
    }, ({ action, focus, focusChangeId, remainder, conflicts }) => {
      const message = t(`revision.done.${action}`, {
        id: `${shortChangeId(focusChangeId)} · ${shortSha(focus)}`,
        ...(remainder && { remainder: shortSha(remainder) }),
      })
      const text = conflicts.length ? `${message} ${formatPlural(t, 'revision.conflictCount', conflicts.length, locale)}` : message
      return { domain: 'change', tone: 'info', text }
    })
  }

  const confirmName = (impact: NameImpact, name: string) => {
    if (dialog?.domain !== 'name' || dialog.kind === 'browse' || dialogError || !naming || staleName
      || stateRef.current.repo !== dialog.repo || sessionRef.current !== scopeId
      || !name || impact.target !== dialog.target || impact.blocked !== null || impact.affectedWorkspaces.length
      || (impact.movesHead && (naming.selected.length !== 1 || naming.selected[0] !== naming.repo))
      || (dialog.fixedName !== undefined && (name !== dialog.fixedName || impact.head !== dialog.target
        || !impact.candidates.some(row => row.name === name && row.commit === dialog.fixedCommit)))) return
    const { repo, selected, kind } = dialog
    const opener = menuReturnRef.current
    void runRepoWrite(repo, 'name', kind, () => api.writeName(repo, selected, kind, name, impact), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === repo && menuReturnRef.current === opener
      if (!run.ok) {
        if (current) setDialogError(run.error)
        refresh('name', repo, true)
        return
      }
      const result = run.value
      const tag = kind === 'tag'
      const moved = result.head !== impact.head ? { target: result.target, head: result.head, tag } : null
      if (current) {
        if (dialog.draft) saveNameDraft('')
        setDialog(null)
        if (moved) pinReading(impact.head)
        restoreFocus(true)
      }
      const text = t(tag ? 'name.tagResult' : 'name.bookmarkResult', {
        name: result.name, workspace: result.workspace,
        target: `${shortChangeId(result.targetChangeId)} · ${shortSha(result.target)}`,
        head: `${shortChangeId(result.changeId)} · ${shortSha(result.head)}`,
      })
      setNotice({ domain: 'name', tone: 'info', text, moved }, repo)
      refresh('name', repo, true)
    })
  }

  const confirmWorktree = useCallback((create?: WorktreeCreateRequest): void => {
    if (dialog?.domain !== 'worktree' || stateRef.current.repo !== dialog.repo || (dialog.commitBased && retiredWrite(dialogError))) return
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
      if (!run.ok && dialog.commitBased && retiredWrite(run.error)) refresh('readback', repo, true)
      else if (run.ok || worktreeNeedsRefresh(run.error.code)) {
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
  }, [abortBranches, api, clearBranches, dialog, dialogError, onWorktreeChange, refresh, restoreFocus, runRepoWrite, scopeId, sessionRef, setNotice, stateRef, t])

  /** Close the open confirmation dialog unless its own write is running. */
  const cancelDialog = useCallback((): void => {
    if (dialogWriting) return
    lookupRef.current?.abort()
    setDialogError(null)
    const expiredListing = browser?.domain === 'refs' && ((dialog?.domain === 'refs' && dialog.kind === 'form' && dialog.created)
      || worktreeNeedsRefresh(dialogError?.code) || refConfirmationExpired(dialogError))
    if (browser && browser !== dialog && !expiredListing) {
      setDialog(browser)
      return
    }
    setDialog(null)
    restoreFocus(true)
  }, [browser, dialog, dialogError, dialogWriting, restoreFocus, setDialog])

  return {
    menu: offeredMenu,
    dialog,
    browser,
    browseNames,
    saveNameDraft,
    confirmName,
    dialogError,
    browseRefs,
    choices,
    chooseRef,
    confirmRef,
    inFlight,
    activeWrite,
    repoBusy,
    dialogWriting,
    onGuardRefusal,
    newChange: element => { runChange({ element }) },
    snapshotOnOpen,
    openSnapshot: element => {
      if (!repo || !snapshotHead || isRepoWriting(repo)) return
      menuReturnRef.current = { domain: 'change', element }
      setDialogError(null)
      setDialog({ domain: 'change', kind: 'snapshot', repo, head: snapshotHead })
    },
    confirmSnapshot: impact => {
      if (dialog?.domain !== 'change' || dialog.kind !== 'snapshot' || dialog.repo !== repo
        || dialog.head !== snapshotHead || impact.head !== snapshotHead) return
      writeTarget(dialog, root => api.writeSnapshot(root, impact), result => onSnapshotRecorded(result.head), result => ({
        domain: 'change', tone: 'info', text: t(result.changed ? 'snapshot.done' : 'snapshot.unchanged'),
      }))
    },
    confirmChange: () => { if (dialog?.domain === 'change' && dialog.kind === 'new') runChange(dialog) },
    openChangeActions,
    confirmChangeTarget,
    confirmRevision,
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
    copyText,
    openAction,
    confirmDialog,
    confirmPublish,
    cancelDialog,
  }
}

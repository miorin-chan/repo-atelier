/**
 * Shared types and pure helpers for the repository action controller hooks.
 */

import type { MutableRefObject, RefObject } from 'react'
import type { MergeReference } from '../../core/change.js'
import type { EditableFile } from '../../core/edit.js'
import type { FileAction } from '../../core/files.js'
import type {
  ChangeImpact,
  ChangeTargetImpact,
  ExpectedCheckout,
  NameAction,
  NameImpact,
  PublishTarget,
  SnapshotImpact,
} from '../../core/protocol.js'
import type { RefIdentity } from '../../core/refs.js'
import { REVISION_ACTIONS } from '../../core/revision.js'
import type { RevisionAction, RevisionImpact, RevisionWrite } from '../../core/revision.js'
import type { StashDetail, StashRequest } from '../../core/stash-types.js'
import type {
  Api,
  ApiFailure,
  ChangeCommand,
  CommitNode,
  FetchAnswer,
  RepositoryCapabilities,
  ResetMode,
  StageHistoryAction,
  StageRequest,
  StatusData,
  SyncAnswer,
  WorktreeCreateRequest,
  WorktreeInfo,
  WorktreeRemovalAction,
} from '../api.js'
import type { BranchMenuAction, BranchOpAction } from '../branch.js'
import type { CommitAction, CommitDialogKind } from '../commit.js'
import type { SaveOutcome } from '../detail/FileView.jsx'
import type { OrganizeOutcome } from '../detail/organize.js'
import type { WorktreeSummary } from '../history/timeline-model.js'
import type { BatchSyncResult } from '../overview/batchSync.js'
import type { BrowseRefs, MergeAction, RefAction, RefBadgeTarget, RefChoice, RefCommand, RefDialog, RefTarget } from '../ref-management.js'
import type { StashMenuAction, StashTarget } from '../stash.js'
import type { PanelState } from '../state.js'
import type { BatchScope, BatchSyncAction, BatchSyncMode, SyncMode } from '../sync.js'
import type { Translate } from '../translate.js'

export type RepoWriteDomain =
  | 'sync' | 'switch' | 'branch' | 'tag' | 'commit' | 'change'
  | 'revision' | 'name' | 'stage' | 'worktree' | 'stash' | 'fetch' | 'edit'

export interface RepoWrite {
  domain: RepoWriteDomain
  action: string
}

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

export type RepoWriteSettled<T> =
  | { started: true; ok: true; value: T }
  | { started: true; ok: false; error: ApiFailure }

export type RepoWriteResult<T> = { started: false } | RepoWriteSettled<T>

export interface MenuPoint {
  readonly clientX: number
  readonly clientY: number
}

export interface RefActionEvent extends MenuPoint {
  preventDefault(): void
  stopPropagation(): void
}

export type RefEntry = Omit<RefBadgeTarget, 'kind'> & { kind: string }

export interface RefMenuTargetBase {
  name: string
  detail?: string
  current?: boolean
  disabledActions?: Record<string, string>
  x: number
  y: number
}

export interface BranchMenuTarget extends RefMenuTargetBase {
  domain: 'refs'
  kind: RefBadgeTarget['kind']
  target: RefBadgeTarget
  choices: RefChoice<RefAction | 'details'>[]
}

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
    mode: BatchSyncMode
    range: BatchScope
    total: number
    fetchPaths: readonly string[]
    syncPaths: readonly string[]
    pendingFetch: boolean
    pendingSync: boolean
  }

export interface SyncMenuTarget extends RefMenuTargetBase {
  domain: 'sync'
  kind: 'sync'
  scope: 'repository' | 'all'
  repo: string | null
  unpublished?: boolean
  batch?: {
    mode: BatchSyncMode
    range: BatchScope
    total: number
    syncPaths: readonly string[]
  }
  actions: BatchSyncAction[]
}

export interface ChangeReference {
  kind: 'bookmark' | 'remote' | 'tag'
  name: string
  conflict?: boolean
  remote?: string
}

export type ChangeAction = ChangeCommand['action'] | RevisionAction | NameAction | 'advance-head' | 'locate' | 'copy-name' | 'copy-id' | 'copy-change-id'

export interface ChangeMenuSource extends RefMenuTargetBase {
  domain: 'change'
  kind: 'change'
  repo: string
  target: string
  changeId?: string
  reference?: ChangeReference
}

export interface ChangeMenuTarget extends ChangeMenuSource {
  actions: ChangeAction[]
  hint?: string
  locate?: string
}

export interface WorktreeMenuTarget extends RefMenuTargetBase {
  domain: 'worktree'
  kind: 'worktree'
  tree: WorktreeInfo
  commitBased: boolean
  actions: WorktreeRemovalAction[]
}

export type RefMenuTarget = BranchMenuTarget | CommitMenuTarget | WorktreeMenuTarget | StashMenuTarget | SyncMenuTarget | ChangeMenuTarget

export type RepoAction =
  | { domain: 'sync'; kind: 'sync'; branch: string }
  | { domain: 'branch'; kind: BranchMenuAction; branch: string; remote?: string; local?: string; receiver?: string;
      expectedTip?: string; expectedUpstream?: string }
  | { domain: 'commit'; kind: CommitAction; sha: string; subject: string; source?: RefIdentity }
  | { domain: 'stash'; kind: StashMenuAction; stash: StashTarget }
  | { domain: 'worktree'; kind: WorktreeRemovalAction; tree: WorktreeInfo }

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

export interface NameScope {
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

export interface NameBrowserRequest {
  domain: 'name'
  kind: 'browse'
  repo: string
}

export type WorktreeDialogRequest = { domain: 'worktree'; repo: string; commitBased: boolean } & (
  | { kind: 'create'; detach?: string; source?: RefIdentity }
  | { kind: WorktreeRemovalAction; tree: WorktreeInfo }
)

export type RepoDialogRequest = BranchDialogRequest | RefDialog | CommitDialogRequest | WorktreeDialogRequest | StashDialogRequest
  | { domain: 'sync'; kind: 'push'; repo: string }
  | { domain: 'change'; kind: 'new'; repo: string; impact: ChangeImpact }
  | ChangeTargetRequest | SnapshotRequest | RevisionRequest | NameRequest | NameBrowserRequest

export type RefBrowserRequest = Extract<RefDialog, { kind: 'browse' }> | NameBrowserRequest

export interface DialogStack {
  dialog: RepoDialogRequest | null
  browser: RefBrowserRequest | null
}

/** Discriminated payload emitted by branch and commit confirmation dialogs. */
export type DialogConfirmValues =
  | { domain: 'branch'; kind: 'rename'; name: string }
  | { domain: 'branch'; kind: 'checkout-remote'; local: string; fastForward?: boolean; localTip?: string; localCurrent?: boolean }
  | { domain: 'branch'; kind: 'rebase' | 'delete-remote' }
  | { domain: 'commit'; kind: 'branch'; name: string; checkout: boolean }
  | { domain: 'commit'; kind: 'reset'; mode: ResetMode }
  | { domain: 'commit'; kind: 'checkout' | 'cherry-pick' | 'revert' | 'drop' | 'rebase' }

export interface MenuReturn {
  element: HTMLElement | null
  domain: RepoDialogRequest['domain']
  restore?: () => void
}

export interface CommitReachability {
  reachable: Set<string>
  complete: boolean
}

export type RunRepoWrite = <T>(
  repo: string | null,
  domain: RepoWriteDomain,
  action: string,
  fn: () => Promise<T>,
  onSettled?: (result: RepoWriteSettled<T>) => void,
) => Promise<RepoWriteResult<T>>

export interface UseRepoActionsParams {
  api: Api
  scopeId: string
  repo: string | null
  stateRef: MutableRefObject<PanelState>
  sessionRef: MutableRefObject<string>
  statusData: StatusData | null
  newChangeHead: string | null
  revisionHead: string | null
  snapshotHead: string | null
  onSnapshotRecorded: (head: string) => void
  naming: NameScope | null
  locateName: (sha: string) => void
  pinReading: (sha: string) => void
  selectChangedTarget: (sha: string) => void
  followRevision: (focus: string, head: string) => void
  worktrees?: readonly WorktreeInfo[]
  capabilities: RepositoryCapabilities | null
  historyBlocked: string | undefined
  commits: CommitNode[]
  commitIndex: Map<string, number>
  getStashDetail: (target: StashTarget) => StashDetail | undefined
  selectStashResult: (node: string | null) => void
  head: string | null
  rootRef: RefObject<HTMLElement | null>
  onRestoreFocus?: () => void
  t: Translate
  locale?: string
  onFetched: (repo: string) => void
  onIndexChange: (repo: string) => void
  refresh: (requester: string, repo: string | null, keepNotice?: boolean) => void
  batchConcurrency?: number
  onBatchMode: (mode: BatchSyncMode) => void
  onWorktreeChange: (repo: string, createdPath?: string) => void
  resetReadingForNewHead: () => void
  setNotice: (notice: Notice | null, repo: string | null) => void
  clearBranches: () => void
  abortBranches: () => void
}

export interface RepoActions {
  menu: RefMenuTarget | null
  dialog: RepoDialogRequest | null
  browser: RefBrowserRequest | null
  dialogError: ApiFailure | null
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
  syncRepository: (repo: string, mode?: SyncMode) => Promise<RepoWriteResult<SyncAnswer>>
  batchSyncing: boolean
  batchAction: BatchSyncAction | null
  batchRange: BatchScope | null
  batchSyncResult: BatchSyncResult | null
  syncRepositories: (repos: readonly string[], total: number, mode?: SyncMode, range?: BatchScope) => Promise<void>
  stage: (target: StageRequest) => Promise<boolean>
  stageHistory: (action: StageHistoryAction, id: string) => Promise<boolean>
  switchBranch: (branch: string, expectedTip?: string) => Promise<void>
  openBranchActions: (entry: RefEntry, point: MenuPoint, returnElement?: HTMLElement | null) => void
  openCommitActions: (commit: CommitNode, point: MenuPoint, returnElement?: HTMLElement | null) => void
  openStashActions: (stash: StashTarget, point: MenuPoint, returnElement: HTMLElement | null) => void
  openStashSave: (returnElement: HTMLElement) => void
  confirmStash: (request: StashRequest) => void
  branchFromStash: () => void
  saveFile: (file: EditableFile) => Promise<SaveOutcome>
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

export function isRevisionAction(action: ChangeAction): action is RevisionAction {
  return REVISION_ACTIONS.some(kind => kind === action)
}

export function canMergeChange(head: string, target: string): boolean {
  return head !== target && !/^0+$/u.test(head) && !/^0+$/u.test(target)
}

export function checkedOutBranch(statusData: StatusData | null): string | null {
  const info = statusData?.branch
  return info !== undefined && info !== null
    && info.detached !== true && info.unborn !== true && typeof info.name === 'string'
    ? info.name
    : null
}

export function expectedCheckout(status: StatusData | null, repo: string): ExpectedCheckout | undefined {
  const current = checkedOutBranch(status)
  if (current !== null && status?.repo?.path === repo && status.branch?.oid) {
    return { worktree: repo, ref: `refs/heads/${current}`, head: status.branch.oid }
  }
}

/**
 * Browser data layer for the Host routes: the reads and the writes behind
 * sync, branch switching, the branch actions menu, the tag actions menu, and
 * the commit actions menu.
 *
 * One instance serves one Session: every request carries the Session identity
 * and the repository the panel currently shows. Requests are cancellable with
 * an AbortSignal, and a non-2xx answer becomes an {@link ApiError} carrying the
 * Host's stable code so views can distinguish "missing" from "failed".
 */

import { validateRelPath, type SaveRepositoriesPayload, type UnlistedDirectoryGroup } from '@miorin/workspace-repositories/core'
import type { BranchOpAction } from './branch.js'
import type { BatchScope, SyncMode } from './sync.js'
import type { ActivityAnswer, ActivityRequest } from '../core/activity.js'
import type { ChangeCommand } from '../core/change.js'
import type {
  OperationDetail, OperationPage, OperationQuery, OperationView, RecoveryImpact, RecoveryQuery, RecoveryResult, RecoveryWrite,
} from '../core/operations.js'
import type { MergeReason } from '../core/errors.js'
import { REVISION_BLOCKS, type RevisionImpact, type RevisionPoint, type RevisionQuery, type RevisionResult, type RevisionWrite } from '../core/revision.js'
import type {
  BranchManagementRequest, BranchManagementResult, MergeChoice, MergeOutcome, RefIdentity, RefListing, RefQuery,
  RemoteTagListing, TagRequest, TagResult, TagType,
} from '../core/refs.js'
import type {
  AvatarAnswer,
  BranchListing as BranchesAnswer,
  ChangeImpact,
  ChangeTargetImpact,
  ChangeTargetResult,
  CommitFile,
  ConfigPathEntry as RepositoryConfigPath,
  ContentTarget,
  ExpectedCheckout,
  FileContent,
  GitCheckoutStatus,
  CommitNode as HistoryCommit,
  NameAction,
  NameImpact,
  NameResult,
  NewChangeResult,
  PublishTarget,
  RemoteListing as RemotesAnswer,
  RepositoryConfigDescription as RepositoryConfigAnswer,
  RepositorySource,
  SnapshotImpact,
  SnapshotResult,
  StageSummary,
  SyncAnswer,
  UntrackedListing as UntrackedAnswer,
  VcsRef,
  WorkingCopySummary,
} from '../core/protocol.js'
import type {
  TreeEntry, TreeListing, TreeSearchAnswer, TreeTarget, TreeVersion, VersionComparison,
} from '../core/tree.js'
import type { DiffHunk } from '../core/diff.js'
import type { EditableFile, SavedFile } from '../core/edit.js'
import type { FileAction, FileAnswer } from '../core/files.js'
import { UNRECORDED_SAMPLE_MAX } from '../core/files.js'
import type { ContentSearchAnswer } from '../core/content-search.js'
import type { FetchAnswer } from '../core/fetch-schedule.js'
import type { OverviewRepository } from './overview/model.js'
import type { DiscoveryTruncation } from '../core/repository-config-limits.js'
import type { StashBlockInfo, StashCheck, StashDetailAnswer, StashEntry, StashMode, StashPaths, StashRequest, StashResult } from '../core/stash-types.js'
import type { FileEntry, StatusBranch, StatusGroups as LibStatusGroups } from '../core/status.js'
import type { GitUpdate, VcsCapabilities, VcsRange } from '../core/capabilities.js'
import { stashFailureFields } from './stash.js'
import { isRecord } from './state.js'

export type {
  BranchesAnswer,
  CommitFile,
  DiffHunk,
  FetchAnswer,
  FileEntry,
  RemotesAnswer,
  RepositoryConfigAnswer,
  RepositoryConfigPath,
  RepositorySource,
  StatusBranch,
  SyncAnswer,
  UntrackedAnswer,
  VcsRef,
}

export type { ChangeCommand }

/** The parts of a thrown failure the panel reads. */
export interface ApiFailure {
  readonly name?: string
  readonly code?: string
  readonly message?: string
  readonly status?: number
  readonly currentRef?: string | null
  readonly currentHead?: string | null
  readonly mergeReason?: MergeReason
  /** Present when a targeted pull fetched the branch but did not confirm a successful merge. */
  readonly fetched?: string | null
  /** The file or directory the Host names as the reason. */
  readonly path?: string
  /** Original relative paths of retained deletions, when available. */
  readonly paths?: string[]
  readonly affectedWorkspaces?: string[]
  /** The host verified a completed snapshot before a later step failed. */
  readonly snapshotRecorded?: true
  readonly stashBlock?: StashBlockInfo
  readonly stashPaths?: StashPaths
}

/**
 * Read a caught value as a failure.
 *
 * The value is thrown by the transport, a JSON decode, or the Host's error
 * response; the panel only ever inspects these fields.
 */
export function failureOf(error: unknown): ApiFailure {
  return typeof error === 'object' && error !== null ? error as ApiFailure : {}
}

/** A failed Host request with its stable error code. */
export class ApiError extends Error {
  /** Host error code. */
  readonly code: string
  /** HTTP status. */
  readonly status: number
  readonly currentRef?: string | null
  readonly currentHead?: string | null
  readonly mergeReason?: MergeReason
  readonly fetched?: string | null
  readonly path?: string
  readonly paths?: string[]
  readonly affectedWorkspaces?: string[]
  readonly snapshotRecorded?: true
  readonly stashBlock?: StashBlockInfo
  readonly stashPaths?: StashPaths

  constructor(code: string, message: string, status: number, error?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    if (error?.snapshotRecorded === true) this.snapshotRecorded = true
    if (code === 'worktree-protected' && Array.isArray(error?.affectedWorkspaces)) {
      this.affectedWorkspaces = error.affectedWorkspaces.filter(name => typeof name === 'string' && name !== '')
    }
    if (typeof error?.path === 'string') this.path = error.path
    if (code === 'worktree-trash' && Array.isArray(error?.paths)) {
      this.paths = error.paths.slice(0, UNRECORDED_SAMPLE_MAX).filter((path): path is string => typeof path === 'string' && path !== '')
    }
    if (typeof error?.currentRef === 'string' || error?.currentRef === null) this.currentRef = error.currentRef
    if (typeof error?.currentHead === 'string' || error?.currentHead === null) this.currentHead = error.currentHead
    const reason = error?.mergeReason
    if (reason === 'conflict' || reason === 'ff-only' || reason === 'verify-signatures') this.mergeReason = reason
    if (typeof error?.fetched === 'string' || error?.fetched === null) this.fetched = error.fetched
    Object.assign(this, stashFailureFields(error))
  }
}

/** One query value a request may carry. */
export type QueryParam = string | number | string[] | undefined | null

/** Query values by name. */
export type QueryParams = Record<string, QueryParam>

/** Injection seams and the Session identity a request scope uses. */
export interface ApiOptions {
  /** fetch implementation. */
  fetchImpl?: typeof fetch
  /** URL prefix; empty means relative to the app. */
  base?: string
  /** allowed repository anchoring a worktree preview. */
  worktreeOf?: string | null
  /** Identifies writes made by this panel subscription. */
  clientId?: string | null
  /** Subscription transport. */
  EventSourceImpl?: typeof EventSource
}

/** One history range the panel may ask for. */
export type HistoryRange = Readonly<VcsRange>

/** What the client may assume about one version control model. */
export type RepositoryCapabilities =
  & Readonly<Omit<VcsCapabilities, 'worktreeCreate' | 'worktreeRemove' | 'worktreeForget'>>
  & { readonly worktreeCreate?: boolean; readonly worktreeRemove?: boolean; readonly worktreeForget?: boolean }

/** One checkout of a repository. */
export interface WorktreeInfo {
  /** Absolute path of the checkout. */
  path: string
  /** Display name. */
  name: string
  /** The commit it has checked out, or null. */
  head: string | null
  /** The branch it has checked out, or null when detached. */
  branch: string | null
  primary?: boolean
  canRemove?: boolean
  canForget?: boolean
  locked?: boolean
  inUse?: boolean
}

export type WorktreeRemovalAction = 'remove' | 'forget'
export type WorktreeCreateMode = 'new' | 'existing' | 'detach'

export type WorktreeCreateRequest = { action: 'create'; path: string; source?: RefIdentity } & (
  | { mode: 'new'; name?: string; revision?: string }
  | { mode: 'existing'; name: string }
  | { mode: 'detach'; revision?: string }
  | { mode?: undefined; name?: string; revision?: string }
)

export type WorktreeRequest = WorktreeCreateRequest | ({ action: WorktreeRemovalAction; worktree: string } & (
  | { expectedName: string }
  | { expectedBranch: string | null; expectedHead?: string }
))

/** One repository the Session may show. */
export interface RepositoryInfo {
  /** Absolute repository root. */
  path: string
  /** Display name. */
  name: string
  /** Backend id that reads it. */
  vcs: string
  /** What that backend promises. */
  capabilities: RepositoryCapabilities
  /** Whether this repository contains the session directory. */
  enclosing?: boolean
  /** Legacy Git selection awaiting explicit migration before automatic snapshots. */
  pendingGitMigration?: true
  /** Backends whose markers are present, and the rules that found the root. */
  availableVcs?: string[]
  sources?: RepositorySource[]
  /** Checkouts, when the backend can list them. */
  worktrees?: WorktreeInfo[]
}

/** The discovery configuration one save writes; the Host validates every field. */
export interface RepositoryConfigRules extends SaveRepositoriesPayload {
  batchConcurrency?: number
}

/** The batch scope a save committed and the configuration revision it produced. */
export interface BatchScopeAnswer {
  batchScope: BatchScope
  revision: string
}

/** The repositories a Session may show. */
export interface RepositoriesAnswer {
  repositories: RepositoryInfo[]
  cwd: string
  /** The workspace's saved batch scope; absent answers read as `all`. */
  batchScope?: BatchScope
  /** The workspace's saved batch concurrency; absent answers read as the default. */
  batchConcurrency?: number
  /** The workspace configuration revision the batch scope saves against. */
  configRevision?: string
  /** The bound that stopped discovery before it listed every repository. */
  truncation: DiscoveryTruncation | null
  /** Unconfigured depth-1 folders that hold at least one unlisted depth-2 repository. */
  unlistedHint?: string[]
  worktreesTruncated: boolean
  /** Whether this host can look up author pictures on the web. */
  avatars?: boolean
  /** Set when the discovery configuration could not be read. */
  configError?: string
}

/** The three groups a Git status serves; backends without staging omit them. */
export type StatusGroups = Partial<LibStatusGroups>

/** The working-copy commit a snapshotting backend reports. */
export type WorkingCopyStatus = Omit<WorkingCopySummary, 'changeId' | 'refs'> & {
  changeId: string | null | undefined
  refs: VcsRef[]
}

/** One staging write the undo and redo controls name. */
export type StageHistoryEntry = Omit<StageSummary, 'scope'> & { scope: string }

/** The staging writes the undo and redo controls can replay. */
export interface StageHistoryAnswer {
  undo: StageHistoryEntry | null
  redo: StageHistoryEntry | null
}

/** The answer to one staging-history replay. */
export interface StageHistoryWriteAnswer {
  action: string
  stageHistory: StageHistoryAnswer
}

/** The answer to one status read. */
export interface StatusData {
  branch: StatusBranch | null
  groups: StatusGroups
  total: number
  checkout?: GitCheckoutStatus
  untrackedTotal?: number
  untrackedAdded?: number | null
  truncated: boolean
  defaultNode: string
  stageHistory: StageHistoryAnswer
  repo: {
    path: string
    name: string
  }
  vcs: string
  capabilities: RepositoryCapabilities
  workingCopy?: WorkingCopyStatus
  /** The background revision this read belongs to, attached by the view. */
  backgroundRevision?: number
}

/** The comparison one file asks `vcs.diff` for. */
export interface DiffTarget {
  scope: string
  path: string
  oldPath?: string | null
  rev?: string | null
}

/** A text comparison as the Host serves it. */
export interface TextComparison {
  kind: 'text'
  path: string
  hunks: DiffHunk[]
  before: boolean
  after: boolean
  /** Whether selected lines can be staged from this comparison. */
  lineStaging?: boolean
  /** Identifies the exact comparison a line write was selected from. */
  fingerprint?: string
  /** The index object one side of the comparison names. */
  indexOid?: string
  /** The new side's object id, possibly abbreviated; a full text fills gaps only when its id starts with it. */
  newOid?: string
}

export type { ContentTarget, FileContent }
export type { TreeEntry, TreeListing, TreeSearchAnswer, TreeTarget, TreeVersion, VersionComparison }

/** A comparison the Host declines to send in text form. */
export interface BinaryComparison {
  kind: 'binary'
  path: string
}

/** A comparison too large to send. */
export interface OversizedComparison {
  kind: 'oversized'
  path: string
}

/** One file comparison. */
export type FileComparison = TextComparison | BinaryComparison | OversizedComparison

/** One commit row of a history page. */
export interface CommitNode extends HistoryCommit {
  /** The checkouts whose working copy sits on this commit. */
  workingCopies?: WorktreeInfo[]
}

/** One commit's metadata and changed files. */
export interface CommitDetail extends CommitNode {
  committer: string
  committerTime: number
  message: string
  files: CommitFile[]
  /** A complete conflict listing, independent of the diff against the parents. */
  conflictFiles?: string[]
}

/** The answer to one commit read. */
export interface CommitAnswer {
  commit: CommitDetail
  truncated: boolean
}

/** One page of history. */
export interface LogPage {
  commits: CommitNode[]
  truncated: boolean
  nextSkip: number | null
  stashes?: StashEntry[]
  stashesTruncated?: boolean
}

/** One page of history with the checkouts it was scoped to. */
export interface LogAnswer extends LogPage {
  worktreeHeads?: Array<{
    path: string
    head: string | null
  }>
}

/** The pagination and range one history read uses. */
export interface LogQuery {
  ref?: string
  skip?: number
  limit?: number
  worktrees?: string[]
  /** The local tips captured by the first temporary Git page. */
  historyVersion?: string
}

export type FetchRequest = { mode: 'auto' } | { mode: 'manual'; remote?: string }

/** The checked-out branch a switch landed on. */
export interface SwitchAnswer {
  branch: string
}

/** One file a group or folder write names. */
export interface StageTargetFile {
  path: string
  oldPath?: string
}

/** One staging write, or one selection of a comparison's lines. */
export interface StageRequest {
  scope: string
  path?: string
  oldPath?: string | null
  rev?: string | null
  /** Identifies the comparison the selected lines came from. */
  fingerprint?: string
  lines?: ReadonlyArray<{
    hunk: number
    line: number
  }>
  files?: ReadonlyArray<StageTargetFile>
}

/** The paths one staging write changed. */
export interface StageAnswer {
  paths?: string[]
}

/** One repository a candidate path would contribute. */
export interface RepositoryPreviewEntry {
  path: string
  name: string
  vcs: string
  availableVcs: string[]
}

/** What one candidate path would contribute to the configuration. */
export interface RepositoryPreviewAnswer {
  repositories: RepositoryPreviewEntry[]
  truncated: boolean
}

/** The paths found by an explicit scan, relative to the Session directory. */
export interface RepositoryScanAnswer {
  roots: Array<{ path: string, vcs: string }>
  directories?: UnlistedDirectoryGroup[]
  truncated: boolean
}

/** The target one branch action acts on. */
export interface BranchOpTarget {
  branch: string
  expectedUpstream?: string
  localTip?: string
  localCurrent?: boolean
  strategy?: MergeChoice
  base?: RefIdentity
  expected?: ExpectedCheckout
  remote?: string
  expectedTip?: string
  name?: string
  local?: string
  force?: boolean
  fastForward?: boolean
}

/** The answer to one branch action, matching the copy format.ts renders. */
export interface BranchOpAnswer {
  current?: string
  branch?: string
  from?: string
  local?: string
  upstream?: string
  pushed?: boolean
  fetched?: string
  result?: MergeOutcome
  switched?: boolean
}

/** One commit action the menu can run. */
export type CommitMenuAction =
  | 'tag' | 'branch' | 'checkout' | 'cherry-pick' | 'revert' | 'drop' | 'merge' | 'rebase' | 'reset'

/** The target one commit action acts on. */
export interface CommitOpTarget {
  sha: string
  source?: RefIdentity
  tagType?: TagType
  strategy?: MergeChoice
  expected?: ExpectedCheckout
  name?: string
  message?: string
  checkout?: boolean
  mode?: string
}

/** The answer to one commit action, matching the copy format.ts renders. */
export interface CommitOpAnswer {
  sha?: string
  tag?: string
  oid?: string
  branch?: string
  checkedOut?: boolean
  current?: string
  mode?: string
  result?: MergeOutcome
}

/** The route methods one Session-scoped client exposes. */
/** One line of the overview stream. */
export type OverviewLine =
  | { type: 'scope', cwd: string, repositories: number }
  | { type: 'repository', repository: OverviewRepository }
  | { type: 'error', path: string, vcs?: string, registered?: boolean, error: { code: string, message?: string } }
  | { type: 'done', failed?: boolean }

export interface Api {
  /** Skip cross-panel file caches for temporary, version-bound reads. */
  readonly gitView?: true
  /** Repositories the Session may show. */
  repositories(signal?: AbortSignal): Promise<RepositoriesAnswer>
  /**
   * Stream every repository's pointers, one line per repository as the Host
   * finishes it; `repo` reads only that discovered repository.
   */
  overview(onLine: (line: OverviewLine) => void, options?: { repo?: string, signal?: AbortSignal, fresh?: boolean }): Promise<void>
  /** Subscribe while the panel is visible. Returns the unsubscribe function. */
  watch(
    repo: string | null,
    worktrees: string[],
    onReady: () => void,
    onInvalidate: (domains: unknown[], worktrees?: string[]) => void,
    onReconnect?: () => void,
  ): () => void
  /** The discovery configuration of the Session directory. */
  repositoryConfig(signal?: AbortSignal): Promise<RepositoryConfigAnswer>
  /** What one candidate path would contribute. */
  repositoryPreview(path: string, kind: 'directory' | 'repository', signal?: AbortSignal): Promise<RepositoryPreviewAnswer>
  /** Explicitly look for repositories outside the current discovery rules. */
  repositoryScan(signal?: AbortSignal): Promise<RepositoryScanAnswer>
  /** Persist one discovery configuration. */
  saveRepositoryConfig(revision: string, rules: RepositoryConfigRules): Promise<RepositoryConfigAnswer>
  /** Persist the batch scope in the workspace configuration. */
  saveBatchScope(revision: string, batchScope: BatchScope): Promise<BatchScopeAnswer>
  /** Branch facts and the working-tree groups. */
  status(repo: string, signal?: AbortSignal, options?: { readOnly?: boolean, fresh?: boolean }): Promise<StatusData>
  /** Direct children of one untracked directory. */
  untracked(repo: string, path: string, signal?: AbortSignal): Promise<UntrackedAnswer>
  /** One file comparison. */
  diff(repo: string, target: DiffTarget, signal?: AbortSignal): Promise<FileComparison>
  /** One file's full text at one version. */
  file(repo: string, target: ContentTarget, signal?: AbortSignal): Promise<FileContent>
  /** One working-tree file opened for editing. */
  editableFile(repo: string, path: string, signal?: AbortSignal): Promise<EditableFile>
  /** Write one edit back, unless the file changed since it was opened. */
  saveFile(repo: string, file: EditableFile): Promise<SavedFile>
  /** Create, move, or delete working-tree files, or take one such step back. */
  organizeFiles(repo: string, action: FileAction): Promise<FileAnswer>
  /** One directory's direct children at one version. */
  tree(repo: string, target: TreeTarget, signal?: AbortSignal): Promise<TreeListing>
  /** The paths of one version that match a query. */
  treeSearch(repo: string, target: TreeVersion, query: string, signal?: AbortSignal): Promise<TreeSearchAnswer>
  /** The lines of one version's files that contain a query. */
  contentSearch(repo: string, target: TreeVersion, query: string, signal?: AbortSignal): Promise<ContentSearchAnswer>
  /** One file's changes from the `base` version to `version`, enough to carry a line number across. */
  compare(repo: string, target: { path: string, base: TreeVersion, version: TreeVersion }, signal?: AbortSignal): Promise<VersionComparison>
  /** One page of commits. */
  log(repo: string, page?: LogQuery, signal?: AbortSignal): Promise<LogAnswer>
  /** One page of local history from all discovered repositories. */
  activity(page?: Partial<Pick<ActivityRequest, 'until' | 'limit'>>, signal?: AbortSignal): Promise<ActivityAnswer>
  /** One commit's metadata and changed files. */
  commit(repo: string, sha: string, signal?: AbortSignal): Promise<CommitAnswer>
  /** The picture of one commit's author, which the engine looks up on the web. */
  avatar(repo: string, sha: string, signal?: AbortSignal): Promise<AvatarAnswer>
  stash(repo: string, sha: string, signal?: AbortSignal): Promise<StashDetailAnswer>
  stashCheck(repo: string, sha: string, mode: StashMode, index: boolean, signal?: AbortSignal): Promise<StashCheck>
  stashOp<T extends StashRequest>(repo: string, request: T): Promise<StashResult<T>>
  /** One completed turn's recorded repository head and change totals. */
  turn(turn: number, seq?: number | null, signal?: AbortSignal): Promise<unknown>
  /** Bring the checked-out branch level with its upstream, or run one pull/push mode. */
  sync(repo: string, mode?: SyncMode, publish?: PublishTarget): Promise<SyncAnswer>
  previewPublish(repo: string, signal?: AbortSignal): Promise<PublishTarget>
  /** Fetch Git remote refs without synchronizing the checkout. */
  fetch(repo: string, request: FetchRequest): Promise<FetchAnswer>
  /** Stage or unstage a file, selected lines, or the files of a group or folder. */
  stage(repo: string, target: StageRequest): Promise<StageAnswer>
  /** Undo or redo the entry currently shown in the working tree toolbar. */
  stageHistory(repo: string, action: string, id: string): Promise<StageHistoryWriteAnswer>
  /** Local branches a switch can target, newest commit first. */
  branches(repo: string, signal?: AbortSignal): Promise<BranchesAnswer>
  refs(repo: string, query: RefQuery, signal?: AbortSignal): Promise<RefListing>
  remoteTags(repo: string, remote: string, signal?: AbortSignal): Promise<RemoteTagListing>
  /** Remotes a tag can be pushed to. */
  remotes(repo: string, signal?: AbortSignal): Promise<RemotesAnswer>
  /** Check out one existing local branch. */
  switchBranch(repo: string, branch: string, expectedTip?: string): Promise<SwitchAnswer>
  /** Run one branch action on an existing local or remote-tracking branch. */
  branchOp(repo: string, action: BranchOpAction, target: BranchOpTarget): Promise<BranchOpAnswer>
  manageBranch(repo: string, request: BranchManagementRequest): Promise<BranchManagementResult>
  tagOp(repo: string, request: TagRequest): Promise<TagResult>
  /** Run one commit action on an existing commit. */
  commitOp(repo: string, action: CommitMenuAction, target: CommitOpTarget): Promise<CommitOpAnswer>
  /** Inspect the session's current working copy without taking a snapshot. */
  changeImpact(repo: string, head: string, signal: AbortSignal): Promise<ChangeImpact>
  snapshotImpact(repo: string, head: string, signal: AbortSignal): Promise<SnapshotImpact>
  writeSnapshot(repo: string, impact: SnapshotImpact): Promise<SnapshotResult>
  /** Start editing a child of the exact working copy that was inspected. */
  newChange(repo: string, target: Pick<ChangeImpact, 'head' | 'workspace'>): Promise<NewChangeResult>
  changeTargetImpact(repo: string, head: string, target: string, signal: AbortSignal, action?: 'describe'): Promise<ChangeTargetImpact>
  changeTarget(repo: string, impact: ChangeTargetImpact, command: ChangeCommand): Promise<ChangeTargetResult>
  revisionImpact(repo: string, query: RevisionQuery, signal: AbortSignal): Promise<RevisionImpact>
  operations(repo: string, query: OperationQuery, signal: AbortSignal): Promise<OperationPage>
  operationDetail(repo: string, view: OperationView, signal: AbortSignal): Promise<OperationDetail>
  previewRecovery(repo: string, query: RecoveryQuery, signal: AbortSignal): Promise<RecoveryImpact>
  recover(repo: string, input: RecoveryWrite): Promise<RecoveryResult>
  writeRevision(repo: string, write: RevisionWrite, impact: RevisionImpact): Promise<RevisionResult>
  /** Inspect the exact revision and local name without taking a snapshot. */
  nameImpact(repo: string, selected: string[], target: string, action: NameAction, name: string, signal: AbortSignal): Promise<NameImpact>
  writeName(repo: string, selected: string[], action: NameAction, name: string, impact: NameImpact): Promise<NameResult>
  /** Create, remove, or forget a checkout of the selected repository. */
  worktree(repo: string, request: WorktreeRequest): Promise<{ path: string }>
}

/** Build the query string for one request. */
export function queryString(params: QueryParams): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, item)
    } else search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : `?${text}`
}

/** Whether an async failure came from an AbortSignal cancellation. */
function isAborted(error: unknown, signal?: AbortSignal): boolean {
  return failureOf(error).name === 'AbortError' || signal?.aborted === true
}

/** Normalize a cancelled request to an `AbortError`. */
function toAbortError(error: unknown): unknown {
  if (failureOf(error).name === 'AbortError') return error
  return new DOMException('The request was aborted.', 'AbortError')
}

function workspaceNames(names: unknown): boolean {
  return Array.isArray(names) && names.every(name => typeof name === 'string' && name !== '')
}

function verifyWorkingCopy(impact: ChangeImpact, head: string) {
  if (impact.head !== head) throw new ApiError('worktree-stale', 'The working copy changed.', 409)
  if (typeof impact.workspace !== 'string' || !impact.workspace || typeof impact.changeId !== 'string' || !impact.changeId
    || typeof impact.conflict !== 'boolean' || typeof impact.immutable !== 'boolean' || !workspaceNames(impact.affectedWorkspaces)) {
    throw new ApiError('worktree-protected', 'Could not verify the working copy.', 409)
  }
}

const FULL_COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

function fullCommit(id: unknown): boolean {
  return typeof id === 'string' && FULL_COMMIT.test(id)
}

function fullChange(id: unknown): boolean {
  return typeof id === 'string' && /^[k-z]{32}$/u.test(id)
}

function validFileList(paths: unknown): boolean {
  return Array.isArray(paths) && paths.length > 0 && new Set(paths).size === paths.length
    && paths.every(path => validateRelPath(path) === path)
}

function matchesChange(impact: ChangeTargetImpact, command: ChangeCommand, result: ChangeTargetResult): boolean {
  const { head, target, changeId, targetChangeId } = impact
  const { parents, conflictFiles } = result
  if (!fullCommit(result.head) || !fullCommit(result.target) || typeof result.changeId !== 'string' || !result.changeId
    || typeof result.conflict !== 'boolean' || result.targetChangeId !== targetChangeId || result.descendants !== impact.descendants
    || (conflictFiles !== undefined && (!result.conflict || !validFileList(conflictFiles)))) return false
  switch (command.action) {
    case 'describe':
      return result.target !== target && result.changeId === changeId && (target !== head || result.target === result.head)
    case 'new':
      return result.target === target && result.head !== head && result.head !== target
    case 'edit':
      return result.target === target && result.head === target && result.changeId === targetChangeId
        && result.conflict === impact.targetConflict && Array.isArray(parents) && parents.length > 0
        && parents.every(parent => fullCommit(parent) && parent !== target) && new Set(parents).size === parents.length
    case 'merge':
      return result.target === target && result.head !== head && result.head !== target
        && result.changeId !== changeId && result.changeId !== targetChangeId
        && Array.isArray(parents) && parents.length === 2 && parents[0] === head && parents[1] === target
  }
}

function validRevision(point: RevisionPoint): boolean {
  return isRecord(point) && fullCommit(point.sha) && fullChange(point.changeId) && typeof point.description === 'string'
    && Array.isArray(point.parents) && point.parents.every(fullCommit) && workspaceNames(point.bookmarks)
    && typeof point.conflict === 'boolean' && typeof point.immutable === 'boolean' && typeof point.empty === 'boolean'
}

function verifyRevisionImpact(impact: RevisionImpact, query: RevisionQuery) {
  if (!isRecord(impact) || !validRevision(impact.source) || !fullCommit(impact.head)
    || (impact.destination !== undefined && !validRevision(impact.destination))
    || typeof impact.workspace !== 'string' || !impact.workspace || !workspaceNames(impact.affectedWorkspaces)
    || !Number.isSafeInteger(impact.affected) || impact.affected < 0 || !workspaceNames(impact.bookmarks)
    || typeof impact.mayAbandon !== 'boolean' || (impact.blocked !== null && !REVISION_BLOCKS.includes(impact.blocked))
    || !Array.isArray(impact.files) || (impact.files.length && !validFileList(impact.files))
    || typeof impact.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(impact.fingerprint)) {
    throw new ApiError('worktree-protected', 'Could not verify the revision preview.', 409)
  }
  if (impact.head !== query.head || impact.source.sha !== query.target || (impact.destination?.sha !== query.destination
    && !(impact.blocked === 'destination' && !impact.destination))) {
    throw new ApiError('worktree-stale', 'A revision changed.', 409)
  }
}

function matchesRevision(write: RevisionWrite, impact: RevisionImpact, result: RevisionResult): boolean {
  if (!isRecord(result) || result.action !== write.action || result.target !== write.target
    || !fullCommit(result.head) || !fullChange(result.changeId) || !fullCommit(result.focus) || !fullChange(result.focusChangeId)
    || (result.head === result.focus && result.changeId !== result.focusChangeId)
    || !Array.isArray(result.conflicts) || !result.conflicts.every(fullCommit)
    || (result.remainder !== undefined && write.action !== 'split')) return false
  const sameChange = result.focusChangeId === impact.source.changeId
  const working = write.head === write.target
  switch (write.action) {
    case 'duplicate': case 'revert':
      return result.head === write.head && result.focus !== write.head && result.focus !== write.target && !sameChange
        && (!working || result.changeId === impact.source.changeId)
    case 'insertBefore': case 'insertAfter':
      return result.head === result.focus && result.head !== write.head && result.head !== write.target && !sameChange
    case 'abandon': return result.head === result.focus && result.head !== write.target
    case 'split':
      return sameChange && result.focus !== write.target && fullCommit(result.remainder) && result.remainder !== result.focus
        && result.remainder !== write.target && (!working || result.head === result.remainder)
    case 'rebase': return sameChange && result.focus !== write.target && (!working || result.focus === result.head)
    case 'squash': return result.focusChangeId === impact.destination?.changeId && result.focus !== write.target
      && result.focus !== write.destination && (!working || result.head !== write.head)
  }
}

const nameBlocks: readonly NameImpact['blocked'][] = [
  null, 'missing', 'invalid', 'duplicate', 'ineligible', 'shared', 'single', 'unknown',
]

function verifyNameImpact(impact: NameImpact, target: string, action: NameAction, name: string) {
  if (impact.target !== target) throw new ApiError('worktree-stale', 'The target changed.', 409)
  if (!fullCommit(impact.head) || !fullCommit(impact.target) || !fullChange(impact.changeId) || !fullChange(impact.targetChangeId)
    || typeof impact.workspace !== 'string' || !impact.workspace || typeof impact.subject !== 'string'
    || typeof impact.conflict !== 'boolean' || typeof impact.targetConflict !== 'boolean'
    || typeof impact.targetEmpty !== 'boolean' || typeof impact.movesHead !== 'boolean'
    || (impact.target === impact.head && (impact.targetChangeId !== impact.changeId || impact.conflict !== impact.targetConflict))
    || !workspaceNames(impact.affectedWorkspaces) || !nameBlocks.includes(impact.blocked)
    || !Array.isArray(impact.existing) || !impact.existing.every(fullCommit)
    || !Array.isArray(impact.protectedCommits) || !impact.protectedCommits.every(fullCommit)
    || impact.movesHead !== impact.protectedCommits.includes(impact.head)
    || !Array.isArray(impact.candidates) || !impact.candidates.every(candidate => isRecord(candidate)
      && typeof candidate.name === 'string' && candidate.name !== '' && typeof candidate.subject === 'string'
      && fullCommit(candidate.commit) && candidate.commit !== target && fullChange(candidate.changeId))
    || new Set(impact.candidates.map(candidate => candidate.name)).size !== impact.candidates.length
    || typeof impact.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(impact.fingerprint)) {
    throw new ApiError('worktree-protected', 'Could not verify the local name and its impact.', 409)
  }
  if (impact.blocked !== null) return
  const matches = action === 'advance'
    ? impact.existing.length === 1 && impact.candidates.find(candidate => candidate.name === name)?.commit === impact.existing[0]
    : impact.existing.length === 0
  if (!name || !matches || impact.affectedWorkspaces.length) {
    throw new ApiError('worktree-protected', 'Could not verify the local name.', 409, { affectedWorkspaces: impact.affectedWorkspaces })
  }
}

export interface GitViewTarget {
  anchor: string
  root: string
  viewKey?: string
}

export interface GitViewStatus extends StatusData {
  viewKey: string
  indexVersion: string
  fileVersions: Record<string, string>
  gitUpdate: GitUpdate
  updateHead?: string
}

/** The shared file and detail components take Api. The transport admits only local reads. */
export interface GitViewApi extends Api {
  probe(signal: AbortSignal): Promise<{ viewKey: string; repo: { path: string; name: string } }>
  status(repo: string, signal?: AbortSignal): Promise<GitViewStatus>
  log(repo: string, page?: LogQuery, signal?: AbortSignal): Promise<LogAnswer & { historyVersion: string }>
}

interface GitViewOptions extends Pick<ApiOptions, 'fetchImpl' | 'EventSourceImpl'> {
  status?: GitViewStatus
  onFailure?: (code: string) => void
  onManual?: (manual: boolean) => void
}

function unavailableView() {
  return new ApiError('forbidden', 'This request is unavailable in the temporary Git view.', 403)
}

/** Bind even the ordinary file reader's requests to the same verified checkout. */
function gitViewQuery(target: GitViewTarget, status: GitViewStatus | undefined, path: string, params: QueryParams): QueryParams {
  const { anchor, root, viewKey } = target
  if (params.repo !== root) throw unavailableView()
  const trees = params.worktree
  if (trees !== undefined && (!Array.isArray(trees) || trees.length > 1 || trees.some(tree => tree !== root))) throw unavailableView()
  const query: QueryParams = { ...params, view: 'git-readonly', repo: anchor, worktree: anchor === root ? undefined : root, viewKey }
  switch (path) {
    case '/api/vcs.watch': case '/api/vcs.status': case '/api/vcs.commit': return query
    case '/api/vcs.log':
      if (params.ref !== undefined && params.ref !== 'all' && params.ref !== 'HEAD') throw unavailableView()
      return query
    case '/api/vcs.refs':
      if ((params.kind !== 'branch' && params.kind !== 'tag') || params.base !== undefined) throw unavailableView()
      return query
    case '/api/vcs.untracked': break
    case '/api/vcs.tree': case '/api/vcs.tree-search': case '/api/vcs.content-search':
      if (params.ignored || (params.scope !== 'commit' && params.scope !== 'worktree')) throw unavailableView()
      break
    case '/api/vcs.file': case '/api/vcs.diff':
      if (params.scope !== 'commit' && !(path === '/api/vcs.file' ? params.scope === 'worktree' || params.scope === 'index'
        : params.scope === 'staged' || params.scope === 'unstaged' || params.scope === 'untracked')) throw unavailableView()
      if (params.scope !== 'commit' && typeof params.path === 'string' && status && Object.hasOwn(status.fileVersions, params.path)) {
        query.fileVersion = status.fileVersions[params.path]
      }
      break
    default: throw unavailableView()
  }
  if (params.scope !== 'commit') query.indexVersion = status?.indexVersion
  return query
}

/** Capture one selection by value. A later switch must create its own client. */
export function createGitViewApi(scopeId: string, target: GitViewTarget, options: GitViewOptions = {}): GitViewApi {
  const { anchor, root, viewKey = options.status?.viewKey } = target
  if (options.status && (options.status.repo.path !== root || options.status.viewKey !== viewKey)) throw unavailableView()
  const { api, get } = createClient(scopeId, { fetchImpl: options.fetchImpl, EventSourceImpl: options.EventSourceImpl },
    { ...options, target: { anchor, root, viewKey } })
  const client: GitViewApi = {
    ...api,
    gitView: true,
    probe(signal) {
      return get('/api/vcs.status', { repo: root, probe: 1 }, signal)
    },
    async status(repo, signal) {
      const result = await get<Omit<GitViewStatus, 'stageHistory'>>('/api/vcs.status', { repo }, signal)
      return { ...result, stageHistory: { undo: null, redo: null } }
    },
    log(repo, page = {}, signal) {
      const { worktrees: worktree, ref, skip, limit, historyVersion } = page
      return get('/api/vcs.log', { repo, worktree, ref, skip, limit, historyVersion }, signal)
    },
    refs(repo, { kind, search, offset, name, base }, signal) {
      return get('/api/vcs.refs', { repo, kind, search, offset, name, base }, signal)
    },
  }
  return Object.freeze(client)
}

/** Create the Session-scoped API. */
export function createApi(scopeId: string, options: ApiOptions = {}): Api {
  return createClient(scopeId, options).api
}

function createClient(scopeId: string, options: ApiOptions, view?: GitViewOptions & { target: GitViewTarget }) {
  const {
    fetchImpl = globalThis.fetch, base = '', worktreeOf = null, clientId = null,
    EventSourceImpl = globalThis.EventSource,
  } = options

  /** In a preview, the selected root is the worktree, not the allowed repository. */
  const browseTarget = (repo: string): { repo: string; worktree?: string } => (
    worktreeOf === null ? { repo } : { repo: worktreeOf, worktree: repo }
  )

  /** Decode one Host answer, turning a non-2xx status into an {@link ApiError}. */
  async function decode(response: Response, signal?: AbortSignal, writing = false): Promise<Record<string, unknown>> {
    let body: unknown = null
    let bodyFailed = false
    try {
      body = await response.json()
    } catch (error) {
      if (isAborted(error, signal)) throw toAbortError(error)
      // A body-less failure still carries its HTTP status.
      bodyFailed = true
    }
    if (signal?.aborted === true) throw toAbortError(signal.reason)
    if (!response.ok) {
      const error = isRecord(body) ? body.error : undefined
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'internal'
      const message = isRecord(error) && typeof error.message === 'string' ? error.message : `Request failed (${response.status}).`
      const details = isRecord(error) ? { ...error, snapshotRecorded: writing && error.snapshotRecorded === true } : undefined
      throw new ApiError(code, message, response.status, details)
    }
    if (bodyFailed || body === null || typeof body !== 'object') {
      throw new ApiError('internal', 'The version control response could not be read.', response.status)
    }
    return body as Record<string, unknown>
  }

  /** Send one GET request with standard credentials, caching, and abort normalization. */
  async function rawGet(path: string, params: QueryParams, signal?: AbortSignal): Promise<Response> {
    const query = view ? gitViewQuery(view.target, view.status, path, params) : params
    try {
      return await fetchImpl(`${base}${path}${queryString({ scopeId, ...query })}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: signal ?? undefined,
      })
    } catch (error) {
      if (isAborted(error, signal)) throw toAbortError(error)
      throw new ApiError('network', 'The version control panel could not reach the Host.', 0)
    }
  }

  /** One JSON read. */
  async function get<T>(path: string, params: QueryParams, signal?: AbortSignal): Promise<T> {
    const response = await rawGet(path, params, signal)
    try {
      const result = await decode(response, signal)
      if (view && (typeof result.viewKey !== 'string' || !result.viewKey || (view.target.viewKey && result.viewKey !== view.target.viewKey)
        || (path === '/api/vcs.status' && (!isRecord(result.repo) || result.repo.path !== view.target.root)))) {
        throw new ApiError('not-a-repo', 'The selected checkout is no longer available.', 400)
      }
      return result as T
    } catch (error) {
      if (view && error instanceof ApiError && ['not-a-repo', 'forbidden', 'no-session', 'no-cwd', 'stale-diff', 'ref-stale'].includes(error.code)) {
        view.onFailure?.(error.code)
      }
      throw error
    }
  }

  /** Only read-only POSTs (lookups and previews) carry a cancellation signal. */
  async function post<T>(path: string, values: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (view) throw unavailableView()
    let response: Response
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          ...(clientId === null ? {} : { 'X-VCS-Client': clientId }),
        },
        body: JSON.stringify({ scopeId, ...values }),
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (isAborted(error, signal)) throw toAbortError(error)
      throw new ApiError('network', 'The version control panel could not reach the Host.', 0)
    }
    return await decode(response, signal, signal === undefined) as T
  }

  const api: Api = {
    repositories(signal) {
      return get('/api/vcs.repositories', {}, signal)
    },

    async overview(onLine, { repo, signal, fresh } = {}) {
      const response = await rawGet('/api/vcs.overview', { repo, fresh: fresh ? 1 : undefined }, signal)
      if (!response.ok || response.body === null) {
        await decode(response, signal)
        throw new ApiError('internal', 'The version control response could not be read.', response.status)
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const emit = (text: string) => {
        if (text.trim() === '') return
        let line: unknown
        try {
          line = JSON.parse(text)
        } catch {
          throw new ApiError('internal', 'The version control response could not be read.', response.status)
        }
        if (!isRecord(line) || typeof line.type !== 'string' || line.type === '') {
          throw new ApiError('internal', 'The version control response could not be read.', response.status)
        }
        onLine(line as OverviewLine)
      }
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let end = buffer.indexOf('\n')
          while (end >= 0) {
            emit(buffer.slice(0, end))
            buffer = buffer.slice(end + 1)
            end = buffer.indexOf('\n')
          }
        }
        emit(buffer + decoder.decode())
      } catch (error) {
        if (error instanceof ApiError) throw error
        if (isAborted(error, signal)) throw toAbortError(error)
        throw new ApiError('network', 'The version control panel lost the Host connection.', 0)
      }
    },

    /** Subscribe while the panel is visible. EventSource reconnects after transport failures. */
    watch(repo, worktree, onReady, onInvalidate, onReconnect) {
      const params = { repo, worktree, client: clientId }
      const query = queryString({ scopeId, ...view ? gitViewQuery(view.target, view.status, '/api/vcs.watch', params) : params })
      if (typeof EventSourceImpl !== 'function') {
        view?.onManual?.(true)
        onReady()
        return () => {}
      }
      const source = new EventSourceImpl(`${base}/api/vcs.watch${query}`)
      let interrupted = false
      let closed = false
      source.addEventListener('ready', event => {
        if (closed) return
        if (view?.onManual) {
          let manual = true
          try { manual = JSON.parse((event as MessageEvent).data || '{}').manual === true } catch { /* Retain the manual fallback. */ }
          view.onManual(manual)
        }
        onReady()
        if (interrupted) onReconnect?.()
        interrupted = false
      })
      source.addEventListener('error', () => {
        if (closed) return
        view?.onManual?.(true)
        interrupted = true
        if (source.readyState === EventSourceImpl.CLOSED) onReady()
      })
      const fail = () => {
        closed = true
        source.close()
        view?.onManual?.(true)
        onReady()
      }
      source.addEventListener('invalidate', event => {
        if (closed) return
        // `invalidate` is a MessageEvent carrying JSON; the DOM typings only
        // declare the standard EventSource events.
        const data = (event as MessageEvent).data as string
        let change: unknown
        try {
          change = JSON.parse(data)
        } catch {
          fail()
          return
        }
        if (!isRecord(change) || !Array.isArray(change.domains) || change.domains.length === 0
          || !change.domains.every(domain => typeof domain === 'string' && domain !== '')) {
          fail()
          return
        }
        if (change.origin === clientId && clientId !== null) return
        const paths = change.worktrees
        if (Array.isArray(paths) && paths.length && paths.every(path => worktree.includes(path))) onInvalidate(change.domains, paths)
        else onInvalidate(change.domains)
      })
      return () => { closed = true; source.close() }
    },

    repositoryConfig(signal) {
      return get('/api/vcs.repository-config', {}, signal)
    },

    repositoryPreview(path, kind, signal) {
      return get('/api/vcs.repository-preview', { path, kind }, signal)
    },

    repositoryScan(signal) {
      return get('/api/vcs.repository-scan', {}, signal)
    },

    saveRepositoryConfig(revision, rules) {
      return post('/api/vcs.repository-config', { revision, ...rules })
    },

    saveBatchScope(revision, batchScope) {
      return post('/api/vcs.batch-scope', { revision, batchScope })
    },

    status(repo, signal, { readOnly = false, fresh } = {}) {
      return get('/api/vcs.status', { ...browseTarget(repo), readOnly: readOnly ? 1 : undefined, fresh: fresh ? 1 : undefined }, signal)
    },

    untracked(repo, path, signal) {
      return get('/api/vcs.untracked', { ...browseTarget(repo), path }, signal)
    },

    diff(repo, target, signal) {
      return get('/api/vcs.diff', {
        ...browseTarget(repo),
        scope: target.scope,
        path: target.path,
        oldPath: target.oldPath,
        rev: target.scope === 'commit' || target.scope === 'stash' || target.scope === 'stash-untracked' ? target.rev : undefined,
      }, signal)
    },

    file(repo, target, signal) {
      return get('/api/vcs.file', {
        ...browseTarget(repo),
        scope: target.scope,
        path: target.path,
        rev: target.scope === 'commit' || target.scope === 'stash' || target.scope === 'stash-untracked' ? target.rev : undefined,
      }, signal)
    },

    editableFile(repo, path, signal) {
      return get('/api/vcs.edit', { repo, path }, signal)
    },

    saveFile(repo, { path, text, lineEnding, version }) {
      return post('/api/vcs.edit', { repo, path, text, lineEnding, version })
    },

    organizeFiles(repo, action) {
      return post('/api/vcs.files', { repo, ...action })
    },

    tree(repo, target, signal) {
      return get('/api/vcs.tree', {
        ...browseTarget(repo),
        scope: target.scope,
        path: target.path,
        rev: target.scope === 'worktree' ? undefined : target.rev,
        ignored: target.ignored === true ? 1 : undefined,
      }, signal)
    },

    treeSearch(repo, target, query, signal) {
      return get('/api/vcs.tree-search', {
        ...browseTarget(repo),
        scope: target.scope,
        rev: target.scope === 'worktree' ? undefined : target.rev,
        query,
      }, signal)
    },

    contentSearch(repo, target, query, signal) {
      return get('/api/vcs.content-search', {
        ...browseTarget(repo),
        scope: target.scope,
        rev: target.scope === 'worktree' ? undefined : target.rev,
        query,
      }, signal)
    },

    compare(repo, { path, base, version }, signal) {
      return get('/api/vcs.compare', {
        ...browseTarget(repo),
        path,
        baseScope: base.scope,
        baseRev: base.scope === 'worktree' ? undefined : base.rev,
        scope: version.scope,
        rev: version.scope === 'worktree' ? undefined : version.rev,
      }, signal)
    },

    log(repo, page = {}, signal) {
      return get('/api/vcs.log', { repo, worktree: page.worktrees, ref: page.ref, skip: page.skip, limit: page.limit }, signal)
    },

    operations(repo, query, signal) {
      return get('/api/vcs.operations', { ...query, ...browseTarget(repo) }, signal)
    },

    operationDetail(repo, view, signal) {
      return get('/api/vcs.operation', { ...view, ...browseTarget(repo) }, signal)
    },

    async previewRecovery(repo, query, signal) {
      // A structurally assignable RecoveryWrite must never turn a preview into a write.
      const impact = await post<RecoveryImpact>('/api/vcs.recovery', { ...query, repo, selected: [repo], fingerprint: undefined }, signal)
      if (impact.action !== query.action || typeof impact.name !== 'string' || !impact.name || typeof impact.diff !== 'string'
        || !fullCommit(impact.to) || (impact.from !== null && !fullCommit(impact.from))
        || typeof impact.fingerprint !== 'string' || !/^[0-9a-f]{64}$/u.test(impact.fingerprint)) {
        throw new ApiError('worktree-protected', 'Could not verify the recovery preview.', 409)
      }
      return impact
    },

    async recover(repo, input) {
      const result = await post<RecoveryResult>('/api/vcs.recovery', { ...input, repo, selected: [repo] })
      if (result.action !== input.action || typeof result.name !== 'string' || !result.name || !fullCommit(result.to)) {
        throw new ApiError('worktree-partial', 'Could not verify the recovery result.', 409)
      }
      return result
    },

    activity({ until, limit } = {}, signal) {
      return get('/api/vcs.activity', { until, limit }, signal)
    },

    avatar(repo, sha, signal) {
      return get<AvatarAnswer>('/api/vcs.avatar', { repo, sha }, signal)
    },

    async commit(repo, sha, signal) {
      const answer = await get<CommitAnswer>('/api/vcs.commit', { ...browseTarget(repo), sha }, signal)
      const { commit } = answer
      if (commit?.conflictFiles !== undefined && (!commit.conflict || !validFileList(commit.conflictFiles))) {
        throw new ApiError('internal', 'The commit response could not be read.', 500)
      }
      return answer
    },

    stash(repo, sha, signal) {
      return get('/api/vcs.stash', { repo, sha }, signal)
    },

    stashCheck(repo, sha, mode, index, signal) {
      return get('/api/vcs.stash-check', { repo, sha, mode, index: index ? 1 : 0 }, signal)
    },

    stashOp(repo, request) {
      return post('/api/vcs.stash', { repo, ...request })
    },

    turn(turn, seq, signal) {
      return get('/api/vcs.turn', { turn, seq }, signal)
    },

    sync(repo, mode, publish) {
      return post('/api/vcs.sync', mode === undefined || mode === 'sync' ? { repo } : { repo, mode, publish })
    },

    previewPublish(repo, signal) {
      return get('/api/vcs.remotes', { repo, publish: 1 }, signal)
    },

    fetch(repo, request) {
      return post('/api/vcs.fetch', { repo, ...request })
    },

    stage(repo, { scope, path, oldPath, fingerprint, lines, files }) {
      return post('/api/vcs.stage', { repo, scope, path, oldPath, fingerprint, lines, files })
    },

    stageHistory(repo, action, id) {
      return post('/api/vcs.stage-history', { repo, action, id })
    },

    branches(repo, signal) {
      return get('/api/vcs.branches', { repo }, signal)
    },

    refs(repo, query, signal) {
      return get('/api/vcs.refs', { repo, ...query }, signal)
    },

    remoteTags(repo, remote, signal) {
      return post('/api/vcs.remote-tags', { repo, remote }, signal)
    },

    remotes(repo, signal) {
      return get('/api/vcs.remotes', { repo }, signal)
    },

    switchBranch(repo, branch, expectedTip) {
      return post('/api/vcs.switch', { repo, branch, expectedTip })
    },

    branchOp(repo, action, target) {
      return post('/api/vcs.branch', {
        repo, action, ...target,
        force: target.force === true ? true : undefined,
        fastForward: target.fastForward === true ? true : undefined,
      })
    },

    manageBranch(repo, request) {
      return post('/api/vcs.branch', { repo, ...request })
    },

    tagOp(repo, request) {
      return post('/api/vcs.tag', { repo, ...request })
    },

    worktree(repo, request) {
      return post('/api/vcs.worktree', { repo, ...request })
    },

    async revisionImpact(repo, query, signal) {
      const { action, target, head, destination, descendants, retainBookmarks } = query
      const impact = await get<RevisionImpact>('/api/vcs.revision', {
        repo, selected: repo, action, target, head, destination,
        descendants: descendants ? 'true' : undefined, retainBookmarks: retainBookmarks ? 'true' : undefined,
      }, signal)
      verifyRevisionImpact(impact, query)
      return impact
    },

    async writeRevision(repo, write, impact) {
      const result = await post<RevisionResult>('/api/vcs.revision', { ...write, repo, selected: [repo] })
      if (!matchesRevision(write, impact, result)) throw new ApiError('worktree-partial', 'Could not verify the revision result.', 409)
      return result
    },

    async snapshotImpact(repo, head, signal) {
      const impact = await get<SnapshotImpact>('/api/vcs.snapshot', { repo, selected: repo, head }, signal)
      if (!isRecord(impact) || !fullCommit(impact.head) || !fullChange(impact.changeId)
        || typeof impact.workspace !== 'string' || !impact.workspace
        || typeof impact.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(impact.fingerprint)) {
        throw new ApiError('worktree-protected', 'Could not verify the working copy.', 409)
      }
      if (impact.head !== head) throw new ApiError('worktree-stale', 'The working copy changed.', 409)
      return impact
    },

    async writeSnapshot(repo, { head, workspace, fingerprint, changeId }) {
      const result = await post<SnapshotResult>('/api/vcs.snapshot', { repo, selected: [repo], head, workspace, fingerprint })
      if (!isRecord(result) || result.workspace !== workspace || result.changeId !== changeId
        || !fullCommit(result.head) || result.changed !== (result.head !== head)) {
        throw new ApiError('worktree-partial', 'Could not verify the snapshot result.', 409)
      }
      return result
    },

    async changeImpact(repo, head, signal) {
      const impact = await get<ChangeImpact>('/api/vcs.change', { repo, selected: repo, head }, signal)
      verifyWorkingCopy(impact, head)
      return impact
    },

    async changeTargetImpact(repo, head, target, signal, action) {
      const impact = await get<ChangeTargetImpact>('/api/vcs.change', { repo, selected: repo, head, target, action }, signal)
      verifyWorkingCopy(impact, head)
      if (impact.target !== target) throw new ApiError('worktree-stale', 'The target changed.', 409)
      if (!fullCommit(head) || !fullCommit(target) || typeof impact.targetChangeId !== 'string' || !impact.targetChangeId
        || typeof impact.headEmpty !== 'boolean' || typeof impact.headMerge !== 'boolean' || typeof impact.headSubject !== 'string'
        || (impact.uncertainWorkspaces !== undefined && !workspaceNames(impact.uncertainWorkspaces))
        || !['same', 'ancestor', 'descendant', 'unrelated'].includes(impact.relation) || (impact.relation === 'same') !== (head === target)
        || typeof impact.description !== 'string'
        || typeof impact.targetConflict !== 'boolean' || typeof impact.targetImmutable !== 'boolean'
        || !Number.isSafeInteger(impact.descendants) || impact.descendants < 0 || !workspaceNames(impact.rewriteWorkspaces)
        || typeof impact.mayAbandon !== 'boolean' || typeof impact.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(impact.fingerprint)) {
        throw new ApiError('worktree-protected', 'Could not verify the target.', 409)
      }
      return impact
    },

    async changeTarget(repo, impact, command) {
      const { head, workspace, target, fingerprint } = impact
      const result = await post<ChangeTargetResult>('/api/vcs.change', {
        repo, selected: [repo], head, workspace, target, fingerprint, ...command,
      })
      if (!matchesChange(impact, command, result)) {
        throw new ApiError('worktree-partial', 'Could not verify the change.', 409)
      }
      return result
    },

    async nameImpact(repo, selected, target, action, name, signal) {
      const impact = await get<NameImpact>('/api/vcs.name', { repo, selected, target, action, name: name || undefined }, signal)
      verifyNameImpact(impact, target, action, name)
      return impact
    },

    async writeName(repo, selected, action, name, impact) {
      const { target, head, workspace, fingerprint } = impact
      if (impact.blocked !== null || !name || impact.affectedWorkspaces.length) {
        throw new ApiError('worktree-protected', 'The local name could not be confirmed.', 409)
      }
      const result = await post<NameResult>('/api/vcs.name', { repo, selected, target, action, name, head, workspace, fingerprint })
      if (result.name !== name || result.workspace !== workspace || result.target !== target
        || result.targetChangeId !== impact.targetChangeId || typeof result.conflict !== 'boolean'
        || !fullCommit(result.head) || !fullChange(result.changeId)
        || (impact.movesHead
          ? result.head === head || result.head === target || result.changeId === impact.changeId
          : result.head !== head || result.changeId !== impact.changeId || result.conflict !== impact.conflict)) {
        throw new ApiError('worktree-partial', 'Could not verify the local name and working copy.', 409)
      }
      return result
    },

    async newChange(repo, { head, workspace }) {
      const result = await post<NewChangeResult>('/api/vcs.change', { repo, selected: [repo], head, workspace, action: 'new' })
      if (typeof result.head !== 'string' || !result.head || result.head === head || !result.changeId
        || typeof result.changeId !== 'string' || typeof result.conflict !== 'boolean') {
        throw new ApiError('worktree-partial', 'Could not verify the new change.', 409)
      }
      return result
    },

    commitOp(repo, action, target) {
      return post('/api/vcs.commit-op', {
        repo, action, ...target,
        checkout: target.checkout === true ? true : undefined,
      })
    },
  }
  return { api, get }
}

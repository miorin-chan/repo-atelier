/**
 * The version control backends this plugin knows how to read.
 *
 * Discovery is marker-driven: each entry names the directory that marks a
 * repository root. When several markers are present, a configured preference
 * wins if its marker exists; otherwise the first marker found while walking up
 * (and the first marker on a candidate child) wins, so a colocated Jujutsu
 * repository defaults to Jujutsu rather than to its Git side.
 *
 * A backend implements `require`, `status`, `log`, `commit`, `diff`, and
 * optionally `file`, `untracked` and `worktrees`, and exposes `capabilities`.
 * The routes and the client never branch on an id.
 */

import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

import type { AtelierFileSystem, AtelierHost } from '../host.js'
import { requireDirectHostFs } from '../direct-fs.js'
import type { AuthorOrigin } from '../avatars.js'
import { repositoryName } from '../paths.js'
import type { TaskPool } from '../../core/concurrency.js'

import type { ActivityRepositoryAnswer, ActivityRequest } from '../../core/activity.js'
import type {
  OperationDetail, OperationPage, OperationQuery, OperationView, RecoveryImpact, RecoveryQuery, RecoveryResult, RecoveryWrite,
} from '../../core/operations.js'
import type { RevisionImpact, RevisionQuery, RevisionResult, RevisionWrite } from '../../core/revision.js'
import type {
  BranchListing,
  ChangeImpact,
  ChangeWrite,
  CommitFile,
  CommitNode,
  ContentTarget,
  FetchMode,
  FileContent,
  GitCheckoutStatus,
  NameImpact,
  NameQuery,
  NameResult,
  NameWrite,
  NewChangeResult,
  OverviewRepository,
  PublishTarget,
  RemoteListing,
  SnapshotImpact,
  SnapshotQuery,
  SnapshotResult,
  SnapshotWrite,
  SyncAnswer,
  UntrackedListing,
  VcsBackendId,
  WorkingCopySummary,
} from '../../core/protocol.js'
export type {
  BranchListing,
  RemoteListing,
  SyncAnswer,
  UntrackedEntry,
  UntrackedListing,
  VcsBackendId,
  WorkingCopySummary,
} from '../../core/protocol.js'
import type { ContentSearchAnswer } from '../../core/content-search.js'
import type { TreeListing, TreeSearchAnswer, TreeTarget, TreeVersion, VersionComparison } from '../../core/tree.js'
import type { DiffComparison } from '../../core/diff.js'
import type { SyncMode } from '../git/sync.js'
import type {
  BranchManagementRequest,
  BranchManagementResult,
  RefIdentity,
  RefListing,
  RefQuery,
  RemoteTagListing,
  TagRequest,
  TagResult,
} from '../../core/refs.js'
import type { GitBranchOpResult, GitBranchRequest } from '../git/branch-ops.js'
import type { GitCommitOpResult, GitCommitRequest } from '../git/commit-ops.js'
import type { StageHistoryTips, StageReplayResult, StageResult } from '../git/stage-history.js'
import type { FileFacts } from '../file-ops.js'
import type { StashCheck, StashDetailAnswer, StashEntry, StashMode, StashRequest, StashResult } from '../../core/stash-types.js'
import type { StagedLineAddress, StagingFilesRequest, StagingPatch, StagingTargetRequest } from '../git/staging.js'
import type { StatusBranch, StatusGroups } from '../../core/status.js'
import type { RecheckTarget, WorktreeChange, WorktreeCreate } from '../worktree-ops.js'
import type { VcsCapabilities } from '../../core/capabilities.js'
export type { VcsCapabilities, VcsRange } from '../../core/capabilities.js'
import { GitBackend } from './git.js'
import { JujutsuBackend } from './jujutsu.js'

/** Most files one commit detail lists. */
export const COMMIT_FILE_MAX = 500

/** Largest page the log route returns. */
export const LOG_PAGE_MAX = 300

/** Deepest offset the history view walks before saying it is capped. */
export const LOG_SKIP_MAX = 10_000

/** Most checkouts one repository's overview reads. */
export const OVERVIEW_CHECKOUT_MAX = 51

/** Most branches and remote branches one repository's overview lists. */
export const OVERVIEW_REF_MAX = 2000

/** Git's unpublished graph budget and Jujutsu's per-count limit. */
export const OVERVIEW_GRAPH_MAX = 50_000

/** One browsable tree, from either backend's discovery. */
export interface Worktree {
  /** Absolute directory path. */
  path: string
  /** Workspace name, for a backend that has one. */
  name?: string
  /** Checked-out branch, for a backend that has one. */
  branch?: string | null
  /** Head commit id, or null when the backend cannot report one. */
  head: string | null
  primary?: boolean
  locked?: boolean
  canRemove?: boolean
  canForget?: boolean
  inUse?: boolean
}

/** Which trees one discovery may offer. */
export interface WorktreeOptions {
  /** Client-requested directories; null means every live sibling. */
  paths?: string[] | null
  /** The repository's common directory, when the caller already resolved it. */
  commonDir?: string | null
  /** Internal operation to use when discovery is part of a larger read. */
  operation?: string
}

/** Complete, anchor-first checkouts from the current discovery pass only. */
export interface GitOverviewWorktrees {
  commonDir: string
  trees: readonly Worktree[]
}

/** Options shared by both backends' overview reads. */
export interface OverviewReadOptions {
  registered: boolean
  signal: AbortSignal
  /** Shared bound for the per-checkout status reads of one request. */
  statusLimiter?: Pick<TaskPool, 'run'>
  gitWorktrees?: GitOverviewWorktrees
  gitDirty?: import('../../core/read-flight.js').ReadFlight<number | null>
  fresh?: boolean
}

/** A repository the overview lists without reading its pointers. */
export function unsupportedOverview(path: string, vcs: string, registered: boolean): OverviewRepository {
  return {
    path, name: repositoryName(path), vcs, registered, supported: false, remotes: [], fetchedAt: null,
    baselines: [], checkouts: [], pointers: [], tags: 0, truncated: false,
  }
}

/** `FETCH_HEAD` modification time of one common directory, in seconds. */
export async function fetchHeadTime(fs: AtelierFileSystem, common: string | null): Promise<number | null> {
  if (common === null) return null
  const file = join(common, 'FETCH_HEAD')
  try {
    requireDirectHostFs(fs, file)
    const info = await lstat(file)
    return info.isFile() ? Math.round(info.mtimeMs / 1000) : null
  } catch {
    return null
  }
}

/** The read-only identity of the checked-out branch or working copy. */
export type VcsHead =
  | { kind: 'branch', name: string }
  | { kind: 'detached' }
  | { kind: 'unborn' }
  | { kind: 'workingCopy', changeId: string | null }

/** One status answer, as the routes forward it. */
export interface VcsStatus {
  /** Branch facts, or null for a backend where the working copy is a commit. */
  branch: StatusBranch | null
  /** The file groups; a backend without staging groups leaves them empty. */
  groups: Partial<StatusGroups>
  /** Detail count after pairing moves but before truncation. */
  total: number
  checkout?: GitCheckoutStatus
  /** Number of Git untracked entries before the display cap. */
  untrackedTotal?: number
  /** Added lines in Git untracked text files, or null when the total could not be read. */
  untrackedAdded?: number | null
  /** True when a group was capped. */
  truncated: boolean
  /** The node the view selects first. */
  defaultNode: string
  /** Working-copy facts, for a backend where the working copy is a commit. */
  workingCopy?: WorkingCopySummary
}

/** One history page request. */
export interface LogPage {
  /** Range value validated by the route. */
  ref: string
  /** Requested page size. */
  limit: number
  /** Requested offset. */
  skip: number
  /** Full commit ids of selected worktree heads, when the client selected some. */
  heads?: string[]
  /** Internal operation at which those heads were read. */
  operation?: string
}

/** One history page answer. */
export interface LogPageAnswer {
  /** The commits, newest first. */
  commits: CommitNode[]
  /** True when the walk reached the offset cap. */
  truncated: boolean
  /** Offset for the next page, or null when the walk ended. */
  nextSkip: number | null
  /** Stash-capable backends report the reflog only on the first page. */
  stashes?: StashEntry[]
  stashesTruncated?: boolean
}

/** One comparison request. */
export interface DiffTarget {
  /** `staged`, `unstaged`, `untracked`, `commit`, `stash`, or `stash-untracked`. */
  scope: string
  /** Repository-relative file path. */
  path: string
  /** Rename source, when the client saw one. */
  oldPath?: string
  /** Commit id, for a commit comparison. */
  rev?: string | null
  /** True for a read-only worktree preview. */
  readOnly?: boolean
}

/** A comparison the view renders as binary or refuses as too large. */
export interface ClosedDiffAnswer {
  /** Which closed state. */
  kind: 'oversized' | 'binary'
  /** Repository-relative path. */
  path: string
}

/** A text comparison, with optional line-staging metadata. */
export interface TextDiffAnswer extends DiffComparison {
  /** Which state. */
  kind: 'text'
  /** Repository-relative path. */
  path: string
  /** Shared-side object id the comparison saw, when known. */
  indexOid?: string
  /** New-side object id the comparison saw, possibly abbreviated; a full text must start with it. */
  newOid?: string
  /** Patch a line-staging write is checked against. */
  stagingPatch?: StagingPatch
  /** True when selected lines can be staged from this comparison. */
  lineStaging?: true
  /** Fingerprint of the staging patch. */
  fingerprint?: string
}

/** One comparison answer. */
export type DiffAnswer = ClosedDiffAnswer | TextDiffAnswer

/** One commit's full metadata and changed files. */
export interface CommitDetail extends CommitNode {
  message: string
  files: CommitFile[]
  conflictFiles?: string[]
}

/** One commit-detail answer. */
export interface CommitAnswer {
  /** The commit metadata and files. */
  commit: CommitDetail
  /** True when the file list was capped. */
  truncated: boolean
}

/** One validated staging write: whole files, or one path with optional line addresses. */
export type GitStageTarget =
  | (StagingTargetRequest & { fingerprint?: string, lines?: StagedLineAddress[], files?: undefined })
  | StagingFilesRequest

/** One staging-history replay request. */
export interface ReplayOperation {
  /** `undo` or `redo`. */
  action: 'undo' | 'redo'
  /** The history entry id. */
  id: string
}

/**
 * The read and write surface a version control backend offers the routes.
 *
 * Every method a route reaches with an optional `typeof backend.x ===
 * 'function'` guard is optional here, so a backend that does not support a
 * capability simply omits it.
 */
export interface VcsBackend {
  /** Capabilities the client reads to choose its layout. */
  readonly capabilities: VcsCapabilities
  /** Capabilities of a browsable sibling tree. */
  readonly worktreeCapabilities: VcsCapabilities
  /** Fail with `vcs-missing` when this host does not have the backend. */
  require(signal: AbortSignal): Promise<void>
  /** Read-only head identity without scanning the working tree. */
  head(root: string, signal: AbortSignal): Promise<VcsHead | null>
  operations?(root: string, query: OperationQuery, signal: AbortSignal): Promise<OperationPage>
  operationDetail?(root: string, view: OperationView, signal: AbortSignal): Promise<OperationDetail>
  previewRecovery?(root: string, input: RecoveryQuery, signal: AbortSignal): Promise<RecoveryImpact>
  recover?(root: string, input: RecoveryWrite, signal: AbortSignal, changed: WorktreeChange): Promise<RecoveryResult>
  /** Read the recorded working copy without taking a snapshot. */
  changeImpact?(root: string, head: string, signal: AbortSignal, target?: string, action?: 'describe', context?: string): Promise<ChangeImpact>
  /** Recheck the working copy and any selected revision before writing. */
  changeOp?(root: string, head: string, workspace: string, op: ChangeWrite, signal: AbortSignal, changed: WorktreeChange, context?: string): Promise<NewChangeResult>
  snapshotImpact?(input: SnapshotQuery, signal: AbortSignal): Promise<SnapshotImpact>
  recordSnapshot?(input: SnapshotWrite, signal: AbortSignal, changed: WorktreeChange, recheck: () => Promise<void>): Promise<SnapshotResult>
  nameImpact?(root: string, query: NameQuery, signal: AbortSignal, context?: string): Promise<NameImpact>
  nameOp?(root: string, request: NameWrite, signal: AbortSignal, changed: WorktreeChange, context?: string): Promise<NameResult>
  revisionImpact?(root: string, query: RevisionQuery, signal: AbortSignal, context?: string): Promise<RevisionImpact>
  revisionOp?(root: string, request: RevisionWrite, signal: AbortSignal, changed: WorktreeChange, context?: string): Promise<RevisionResult>
  /** Working state and the file groups. */
  status(root: string, signal: AbortSignal, options?: { snapshot?: boolean, checkout?: boolean }): Promise<VcsStatus>
  /** The repository's common directory, for sibling discovery and watching. */
  commonDir(root: string, signal: AbortSignal): Promise<string | null>
  /** Live sibling trees, anchor first. */
  worktrees(root: string, signal: AbortSignal, options?: WorktreeOptions): AsyncIterable<Worktree>
  /** Pin workspace selection and history to one view. */
  currentOperation?(root: string, signal: AbortSignal): Promise<string>
  /** Resolve available lifecycle commands for the installed backend. */
  lifecycleInfo?(root: string, signal: AbortSignal): Promise<{ capabilities: VcsCapabilities, forgotten?: boolean }>
  createWorktree?(root: string, common: string, request: WorktreeCreate, signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange): Promise<void>
  deleteWorktree?(root: string, common: string, tree: Worktree, action: 'remove' | 'forget', signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange): Promise<void>
  /** The repository's backend metadata directory, when there is one. */
  gitDir?(root: string, signal: AbortSignal): Promise<string | null>
  /** Which of a batch of paths the backend ignores. */
  ignoredPaths?(root: string, paths: string[], signal: AbortSignal): Promise<Set<string>>
  /** Full ref names whose changes matter to the view. */
  watchedRefs?(root: string, signal: AbortSignal): Promise<string[]>
  /** Snapshot the working copy, for a backend whose reads may write. */
  snapshot?(root: string, signal: AbortSignal): Promise<void>
  /** Direct children of one untracked directory. */
  untracked?(root: string, raw: string | null, signal: AbortSignal): Promise<UntrackedListing>
  /** One file comparison. */
  diff(root: string, target: DiffTarget, signal: AbortSignal): Promise<DiffAnswer>
  /** One file's full text at one version. */
  file?(root: string, target: ContentTarget, signal: AbortSignal): Promise<FileContent>
  /** Refuse an unresolved checkout entry without snapshotting it. */
  requireEditable?(root: string, path: string, signal: AbortSignal): Promise<void>
  /** One directory's direct children at one version. */
  tree?(root: string, target: TreeTarget, signal: AbortSignal): Promise<TreeListing>
  /** One file's changes between two versions. */
  compare?(root: string, path: string, base: TreeVersion, version: TreeVersion, signal: AbortSignal): Promise<VersionComparison>
  /** The paths of one version that match a query. */
  treeSearch?(root: string, target: TreeTarget, query: string, signal: AbortSignal): Promise<TreeSearchAnswer>
  /** The lines of one version's files that contain a query. */
  contentSearch?(root: string, version: TreeVersion, query: string, signal: AbortSignal): Promise<ContentSearchAnswer>
  /** Inspect working-tree entries that are about to move or go. */
  fileFacts?(root: string, paths: readonly string[], signal: AbortSignal): Promise<FileFacts>
  /** The checkout's own metadata directory. */
  metadataDir?(root: string, signal: AbortSignal): Promise<string>
  /** One page of history. */
  log(root: string, page: LogPage, signal: AbortSignal): Promise<LogPageAnswer>
  /** One page of local activity, without snapshotting a working copy. */
  activity?(root: string, request: ActivityRequest, signal: AbortSignal): Promise<ActivityRepositoryAnswer>
  /** One commit's metadata and changed files. */
  commit(root: string, rawSha: string | null, signal: AbortSignal): Promise<CommitAnswer>
  /** The author email of one commit, exactly as recorded. */
  authorEmail?(root: string, sha: string, signal: AbortSignal): Promise<string>
  /** The main remote, and the author's newest commit that was pushed to it. */
  authorOrigin?(root: string, email: string, signal: AbortSignal): Promise<AuthorOrigin | null>
  /** The staging history's undo and redo tips. */
  stageHistoryTips?(root: string): StageHistoryTips
  /** Move files or selected lines into the index, or out of it. */
  stage?(root: string, target: GitStageTarget, signal: AbortSignal): Promise<StageResult>
  /** Replay one staging-history entry. */
  replayStage?(root: string, operation: ReplayOperation, signal: AbortSignal): Promise<StageReplayResult>
  /** Run one index write with history recording around it. */
  aroundHistoryWrite?<T>(root: string, signal: AbortSignal, write: () => Promise<T>): Promise<T>
  /** Sync, pull, pull-rebase, or push the checked-out branch with its upstream. */
  sync?(root: string, signal: AbortSignal, onFetch?: (remote: string) => void, mode?: SyncMode, publish?: PublishTarget): Promise<SyncAnswer>
  /** Resolve a first push without contacting the destination. */
  previewPublish?(root: string, signal: AbortSignal): Promise<PublishTarget>
  /** Select configured remote(s) to fetch without integrating their commits. */
  fetchRemotes?(root: string, requested: string | undefined, mode: FetchMode, signal: AbortSignal): Promise<string[]>
  fetch?(root: string, remote: string, mode: FetchMode, signal: AbortSignal): Promise<void>
  /** Local branches a switch can target. */
  branches?(root: string, signal: AbortSignal): Promise<BranchListing>
  refs?(root: string, query: RefQuery, signal: AbortSignal): Promise<RefListing>
  verifySource?(root: string, source: RefIdentity, sha: string, signal: AbortSignal): Promise<void>
  remoteTags?(root: string, remote: string, signal: AbortSignal): Promise<RemoteTagListing>
  /** Remotes a tag can be pushed to. */
  remotes?(root: string, signal: AbortSignal): Promise<RemoteListing>
  /** Check out one local branch without forcing anything. */
  switchBranch?(root: string, branch: string, signal: AbortSignal): Promise<{ branch: string }>
  /** Dispatch one branch action. */
  branchOp?(root: string, request: GitBranchRequest | BranchManagementRequest, signal: AbortSignal): Promise<GitBranchOpResult | BranchManagementResult>
  /** Dispatch one tag action. */
  tagOp?(root: string, request: TagRequest, signal: AbortSignal): Promise<TagResult>
  /** Dispatch one commit action. */
  commitOp?(root: string, request: GitCommitRequest & { source?: RefIdentity }, signal: AbortSignal): Promise<GitCommitOpResult>
  stash?(root: string, sha: string, signal: AbortSignal): Promise<StashDetailAnswer>
  stashCheck?(root: string, sha: string, mode: StashMode, index: boolean, signal: AbortSignal): Promise<StashCheck>
  stashOp?(root: string, request: StashRequest, signal: AbortSignal): Promise<StashResult>
  /** One repository's pointers, bases, and occupancy for the overview. */
  overview?(root: string, options: OverviewReadOptions): Promise<OverviewRepository>
}

/** The instantiated backends for one Host context, by id. */
export interface BackendRegistry {
  /** The backend with this id, or undefined when this build has none. */
  get(id: string): VcsBackend | undefined
  /** Every instantiated backend. */
  list(): VcsBackend[]
}

/** Instantiate every backend once for one Host context. */
export function createBackends(ctx: AtelierHost): BackendRegistry {
  const instances = new Map<VcsBackendId, VcsBackend>([
    ['jujutsu', new JujutsuBackend(ctx)],
    ['git', new GitBackend(ctx)],
  ])
  return {
    get: (id: string) => instances.get(id as VcsBackendId),
    list: () => [...instances.values()],
  }
}

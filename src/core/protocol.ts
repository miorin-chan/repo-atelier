/**
 * Wire-protocol shapes shared by the Node engine and the React panel.
 *
 * Keeping these pure data types in `core` lets `core` and `react` stay
 * independent of `node` in both runtime code and emitted declarations.
 */

import type {
  ConfigPathEntry,
  RepositoriesConfigDescription,
  RepositorySource,
  UnlistedDirectoryGroup,
  UnlistedRoot,
  UnlistedScanResult,
} from '@miorin/workspace-repositories/core'
import type { BatchScope } from './batch-scope.js'
import type { ChangeCommand } from './change.js'

export type {
  ConfigPathEntry,
  RepositorySource,
  UnlistedDirectoryGroup,
  UnlistedRoot,
  UnlistedScanResult,
}

/** Which version control backend owns a repository. */
export type VcsBackendId = 'git' | 'jujutsu'

/** Operation modes accepted by `POST /api/vcs.sync`. */
export type SyncMode = 'sync' | 'pull' | 'pull-rebase' | 'push'

/** The modes a commit reset may choose. */
export type ResetMode = 'soft' | 'mixed' | 'hard'

/** The scopes a request naming several files may take. */
export type StagingFilesScope = 'staged' | 'unstaged'

/** Replay directions accepted by the staging-history route. */
export type StageHistoryAction = 'undo' | 'redo'

/** Comparison scopes accepted by `GET /api/vcs.diff`. */
export type DiffScope = StagingScope | 'commit' | 'stash' | 'stash-untracked'

/** The read-only identity of the checked-out branch or working copy. */
export type VcsHead =
  | { kind: 'branch'; name: string }
  | { kind: 'detached' }
  | { kind: 'unborn' }
  | { kind: 'workingCopy'; changeId: string | null }

/** The repository head one completed turn recorded. */
export type TurnHead = VcsHead

/** One completed turn's immutable head and change totals. */
export type TurnSummary =
  | {
    head: VcsHead | null
    /** Totals over every recorded file, including both separate review groups. */
    changed: number
    added: number
    deleted: number
    graphs?: readonly TurnRepository[]
    /** Recorded edits ignored by their owning Git checkout. */
    ignored?: TurnChangeGroup
    /** Recorded edits outside both the scope and its listed checkouts. */
    outside?: TurnChangeGroup
  }
  | {
    head: VcsHead
    changed: null
    added: null
    deleted: null
    graphs?: undefined
    ignored?: undefined
    outside?: undefined
  }

/** Wire payload returned by `GET /api/vcs.turn`, including empty non-repo turns. */
export type TurnAnswer = { turn: number } & (
  | TurnSummary
  | {
    head: null
    changed: null
    added: null
    deleted: null
    graphs?: undefined
    ignored?: undefined
    outside?: undefined
  }
)

/** Whether a remote fetch was scheduled automatically or asked for by the user. */
export type FetchMode = 'auto' | 'manual'

/** Working copy identity verified after a change operation. */
export interface NewChangeResult {
  head: string
  changeId: string
  conflict: boolean
}

/** Recorded working copy and the other workspaces a snapshot could rewrite. */
export interface ChangeImpact extends NewChangeResult {
  workspace: string
  immutable: boolean
  affectedWorkspaces: string[]
}

/** The server binds the requested head to the verified checkout and session context. */
export interface SnapshotQuery {
  root: string
  context: string
  head: string
}

export interface SnapshotWrite extends SnapshotQuery {
  workspace: string
  fingerprint: string
}

export interface SnapshotImpact {
  workspace: string
  head: string
  changeId: string
  fingerprint: string
}

export interface SnapshotResult {
  workspace: string
  head: string
  changeId: string
  changed: boolean
}

/** The selected revision (after rewriting for describe) and the actual working copy. */
export interface ChangeTargetResult extends NewChangeResult {
  target: string
  targetChangeId: string
  /** Visible descendants before the operation, excluding the target itself. */
  descendants: number
  /** Actual working-copy parents returned after edit and merge, in order. */
  parents?: string[]
  /** Only reported for a conflict with a complete, readable path list. */
  conflictFiles?: string[]
}

/** Editing a shared ancestor would allow a future snapshot to rewrite it. */
export interface ChangeTargetImpact extends ChangeImpact {
  target: string
  targetChangeId: string
  descendants: number
  headEmpty: boolean
  headMerge: boolean
  headSubject: string
  /** Workspaces whose policy may change protection when checking out a revision or adding a merge. */
  uncertainWorkspaces?: string[]
  /** Position of the target relative to the recorded working copy. */
  relation: 'same' | 'ancestor' | 'descendant' | 'unrelated'
  description: string
  targetConflict: boolean
  targetImmutable: boolean
  rewriteWorkspaces: string[]
  mayAbandon: boolean
  fingerprint: string
}

export type ChangeWrite =
  | { action: 'new'; target?: never }
  | ({ target: string; fingerprint: string } & ChangeCommand)

export type NameAction = 'bookmark' | 'advance' | 'tag'

export interface NameQuery {
  action: NameAction
  target: string
  selected: string[]
  name: string
}

export interface NameWrite extends NameQuery {
  workspace: string
  head: string
  fingerprint: string
}

export interface NameCandidate {
  name: string
  commit: string
  changeId: string
  subject: string
}

/** A preview with no name lists eligible bookmarks but never permits submission. */
export interface NameImpact extends NewChangeResult {
  workspace: string
  target: string
  targetChangeId: string
  subject: string
  targetEmpty: boolean
  targetConflict: boolean
  candidates: NameCandidate[]
  existing: string[]
  protectedCommits: string[]
  affectedWorkspaces: string[]
  movesHead: boolean
  blocked: 'missing' | 'invalid' | 'duplicate' | 'ineligible' | 'shared' | 'single' | 'unknown' | null
  fingerprint: string
}

export interface NameResult extends NewChangeResult {
  name: string
  target: string
  targetChangeId: string
  workspace: string
}

/** One ref a commit row or ref list shows, shared by the backends and client. */
export interface VcsRef {
  name: string
  kind: 'head' | 'branch' | 'remote' | 'tag' | 'bookmark'
  current?: boolean
  /** Configured remote name, on a split remote-tracking ref. */
  remote?: string
  /** Branch part below the remote name, on a split remote-tracking ref. */
  branch?: string
  conflict?: boolean
}

/** One ref a Jujutsu commit record carries. */
export interface JjRef extends VcsRef {
  /** Which list the ref came from. */
  kind: 'bookmark' | 'remote' | 'tag'
  /** A conflicted bookmark, marked rather than hidden. */
  conflict?: true
}

/** The commit row both history reads return. Times on the node are in milliseconds. */
export interface CommitNode {
  sha: string
  parents: string[]
  refs: VcsRef[]
  author: string
  authorTime: number
  subject: string
  changeId?: string
  committer?: string
  committerTime?: number
  message?: string
  workingCopy?: boolean
  empty?: boolean
  conflict?: boolean
}

/** One changed file as `--name-status -z` reports it. */
export interface CommitFileChange {
  /** The new path. */
  path: string
  /** One letter the view understands. */
  status: string
  /** The source path of a rename or copy. */
  origPath?: string
}

/** One changed file with its line counts. */
export interface CommitFile extends CommitFileChange {
  /** Added lines; 0 for a binary file. */
  added: number
  /** Deleted lines; 0 for a binary file. */
  deleted: number
  /** Whether the file is binary, which has no line counts. */
  binary: boolean
}

/** Where a full text is read from. */
export type ContentScope = 'worktree' | 'index' | 'commit' | 'stash' | 'stash-untracked'

/** One validated full-text request. */
export interface ContentTarget {
  /** Which version of the repository to read. */
  scope: ContentScope
  /** Repository-relative file path. */
  path: string
  /** Commit or stash id, for a revision scope. */
  rev?: string | null
}

/** One full-text answer. A path absent from the version is an answer, not an error. */
export type FileContent =
  | { kind: 'text', path: string, text: string, lines: number, oid?: string, conflict?: true }
  | { kind: 'binary', path: string, size?: number }
  | { kind: 'oversized', path: string, size?: number }
  | { kind: 'symlink', path: string, target?: string }
  | { kind: 'submodule', path: string, commit: string | null }
  | { kind: 'missing', path: string }

/** An unfinished Git operation in one checkout. */
export type GitOperation = 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect'

/** Facts a Git status read can replace on its own checkout's overview row. */
export interface GitCheckoutStatus {
  /** Porcelain records before pairing moves, grouping or truncation. */
  dirty: number
  operation: GitOperation | null
}

/** An unfinished operation in one checkout. */
export type OverviewOperation = GitOperation | 'conflict'

/** What kind of pointer a row is. */
export type OverviewPointerKind = 'branch' | 'remote' | 'detached' | 'stash'

/** One checkout of the repository and what occupies it. */
export interface OverviewCheckout {
  path: string
  branch: string | null
  /** Position of the checkout; in Jujutsu this can be the parent of the working copy. */
  head: string | null
  /** Jujutsu: the recorded working-copy commit, even when its parent is the position. */
  workingCopy?: string
  primary: boolean
  locked: boolean
  /** Changed entries, untracked included; null when unreadable. */
  dirty: number | null
  operation: OverviewOperation | null
}

/** One pointer and its distance from its base. */
export interface OverviewPointer {
  kind: OverviewPointerKind
  /** Ref name, stash selector, checkout path, or the short change id of an anonymous head. */
  name: string
  /** Full commit id the pointer names. */
  sha: string
  /** Committer time in seconds, when known. */
  time: number | null
  subject: string
  /** Short name of the trunk this pointer is counted against. */
  base: string | null
  /** Whether the pointer is that trunk itself. */
  isBase: boolean
  ahead: number | null
  behind: number | null
  /** Commits that only this machine has. */
  unique: number
  /** Branch: the configured upstream's short name. */
  upstream?: string | null
  /** Branch with an upstream: its own distance, or `gone` when the upstream ref vanished. */
  track?: { ahead: number, behind: number, gone?: true } | null
  /** Branch or detached head: the checkout holding it. */
  checkout?: string | null
  /** Remote branch: the remote and the branch on it. */
  remote?: string
  branch?: string
  /** Jujutsu: the bookmark has conflicting targets. */
  bookmarkConflict?: true
  /** Stash: the commit it was made on. */
  onto?: string | null
}

/** One candidate trunk and its distance from the first. */
export interface OverviewBaseline {
  name: string
  ahead: number
  behind: number
}

/** One repository's overview. */
export interface OverviewRepository {
  path: string
  name: string
  vcs: string
  /** Whether the session's discovery rules list the repository. */
  registered: boolean
  /** False for a backend whose pointers the overview does not read yet. */
  supported: boolean
  remotes: string[]
  /** Latest recorded fetch in epoch seconds, or null when nothing was fetched. */
  fetchedAt: number | null
  baselines: OverviewBaseline[]
  checkouts: OverviewCheckout[]
  pointers: OverviewPointer[]
  /** Tags are counted, not ranked. */
  tags: number
  /** Whether a list or count exceeded its cap. */
  truncated: boolean
}

/** The combined discovery and panel configuration as the panel shows and edits it. */
export interface RepositoryConfigDescription extends RepositoriesConfigDescription {
  batchScope: BatchScope
  batchConcurrency: number
}

/** The scopes one staging request may name. */
export type StagingScope = 'staged' | 'unstaged' | 'untracked'

/** One staging write, as the undo and redo controls name it. */
export interface StageSummary {
  /** The history entry's identifier. */
  id: string
  /** The scope the write changed. */
  scope: StagingScope
  /** The file, or the common folder of several files. */
  path: string
  /** How many files the write changed, for a several-file write. */
  fileCount?: number
  /** How many lines the write changed, for a selected-line write. */
  lineCount?: number
}

/** Only repository identities already available in the panel leave the Host. */
export interface TurnRepository {
  path: string
  name: string
  files: number
}

/**
 * A group of recorded edits reviewed separately from the graph.
 * Hosts keep the paths. `files` holds row indices in the original recording.
 */
export interface TurnChangeGroup {
  files: number[]
  added: number
  deleted: number
}

/** The working-copy facts a backend where the working copy is a commit reports. */
export interface WorkingCopySummary {
  /** This checkout shares its working files with Git. Refresh reads recorded data only. */
  colocated?: true
  /** Stable node token for the working-copy commit. */
  node: string
  /** Full commit id. */
  commitId: string
  /** Short change id, when the backend has one. */
  changeId: string | undefined
  /** Full parent commit ids. */
  parents: string[]
  /** Ref badges pointing at the commit. */
  refs: JjRef[]
  /** First description line. */
  subject: string
  /** Author name. */
  author: string
  /** Author time in epoch milliseconds, or NaN. */
  authorTime: number
  /** True when the commit changes nothing. */
  empty: boolean
  /** True when the commit has unresolved conflicts. */
  conflict: boolean
  /** Per-file totals for the change tree's header. */
  summary: { changed: number, added: number, deleted: number }
}

/** One direct child of an untracked directory. */
export interface UntrackedEntry {
  /** Basename. */
  name: string
  /** Repository-relative path. */
  path: string
  /** Whether the child is a directory. */
  type: 'directory' | 'file'
}

/** One untracked-directory listing. */
export interface UntrackedListing {
  /** The listed directory, slash-suffixed. */
  path: string
  /** Direct children, sorted by name. */
  entries: UntrackedEntry[]
  /** True when the listing was capped. */
  truncated: boolean
}

/** What one upstream sync moved. */
export interface SyncAnswer {
  /** The upstream ref synced with. */
  upstream: string
  /** Commits pulled. */
  pulled: number
  /** Commits pushed. */
  pushed: number
  /** True when `pull-rebase` replayed local commits onto upstream. */
  rebased?: boolean
  /** True when `push` published an unpublished branch with `--set-upstream`. */
  published?: boolean
}

/** One author's picture as a data URL, or null for an author without one. */
export interface AvatarAnswer {
  image: string | null
}

/** First push creates the same branch on this remote and sets its upstream. */
export interface PublishTarget {
  branch: string
  remote: string
}

/** The receiving checkout as it appeared when a history change was confirmed. */
export interface ExpectedCheckout {
  worktree: string
  ref: `refs/heads/${string}`
  head: string
}

/** One local-branch listing. */
export interface BranchListing {
  /** Local branches, newest commit first. */
  branches: { name: string; current: boolean; occupied: boolean; checkout: string | null; sha: string; upstream: string | null }[]
  /** True when the listing was capped. */
  truncated: boolean
}

/** One remote listing. */
export interface RemoteListing {
  /** Safe remote names. */
  remotes: string[]
  /** True when the listing was capped. */
  truncated: boolean
}

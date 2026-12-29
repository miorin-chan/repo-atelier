/** A reflog ordinal is meaningful only within the specific log we inspected. */
export interface OperationKey {
  /** Full jj operation id or digest of a Git reflog record, including its selector. */
  id: string
  /** Git only, e.g. HEAD@{1} or refs/heads/main@{0}. */
  selector?: string
}

interface OperationBase extends OperationKey {
  description: string
  user: string
  /** Unix seconds. */
  time: number
}

export type OperationEntry = OperationBase & (
  | { kind: 'git'; selector: string; ref: string; before: string | null; after: string }
  | { kind: 'jj'; parents: string[]; workspace: string; snapshot: boolean; current: boolean }
)

export interface OperationQuery {
  /** Git defaults to HEAD, '*' merges logs. jj defaults to all workspaces. */
  filter?: string
  search?: string
  skip: number
  limit: number
  anchor?: string
}

export interface OperationPage {
  entries: OperationEntry[]
  /** Git ref names or jj workspace names. */
  filters: string[]
  anchor: string
  next: number | null
  truncated: boolean
}

export interface OperationSelection extends OperationKey {
  /** A chosen parent of a jj merge. */
  parent?: string
}

export interface OperationView extends OperationSelection {
  view: 'diff' | 'before' | 'after' | 'compareBefore' | 'compareAfter'
  skip: number
  limit: number
}

export interface OperationCommit {
  sha: string
  parents: string[]
  subject: string
  changeId?: string
  conflict?: boolean
  workingCopy?: boolean
  names?: string[]
}

export interface OperationDetail {
  /** Full commit ids (Git) or operation ids (jj) actually inspected. */
  from: string | null
  to: string
  /** Native diff, rendered as plain text. */
  diff: string
  /** Historical graph, or related commits for a diff. */
  commits: OperationCommit[]
  next: number | null
  truncated: boolean
}

export type RecoveryAction =
  | { action: 'branch'; side: 'before' | 'after'; name: string }
  | { action: 'moveBranch'; side: 'before' | 'after' }
  | { action: 'bookmark'; side: 'before' | 'after'; sha: string; name: string }
  | { action: 'undo' | 'redo' | 'revert' | 'restore' }

export type RecoveryQuery = OperationSelection & RecoveryAction
export type RecoveryWrite = RecoveryQuery & { fingerprint: string }

export interface RecoveryImpact {
  action: RecoveryAction['action']
  /** Current and intended commit ids, or null for a new reference. */
  from: string | null
  to: string
  /** Branch, bookmark or workspace being changed. */
  name: string
  /** Native impact summary. */
  diff: string
  fingerprint: string
}

export interface RecoveryResult {
  action: RecoveryAction['action']
  name: string
  to: string
}

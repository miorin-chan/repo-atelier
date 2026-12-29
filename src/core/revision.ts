/** Single-revision history operations. Only concrete commits cross the wire. */
export const REVISION_ACTIONS = [
  'duplicate', 'insertBefore', 'insertAfter', 'rebase', 'squash', 'split', 'revert', 'abandon',
] as const

export type RevisionAction = typeof REVISION_ACTIONS[number]

export const REVISION_BLOCKS = [
  'immutable', 'shared', 'unknown', 'destination', 'cycle', 'unchanged', 'empty', 'files', 'conflict', 'gitIndex',
] as const

export interface RevisionPoint {
  sha: string
  changeId: string
  description: string
  parents: string[]
  conflict: boolean
  immutable: boolean
  empty: boolean
  bookmarks: string[]
}

export interface RevisionQuery {
  action: RevisionAction
  head: string
  target: string
  /** Rebase and squash only. Required on write. */
  destination?: string
  /** Move descendants along with the target on rebase. */
  descendants?: boolean
  /** Move bookmarks to parents instead of deleting them on abandon. */
  retainBookmarks?: boolean
}

export interface RevisionImpact {
  workspace: string
  head: string
  source: RevisionPoint
  destination?: RevisionPoint
  /** Number of existing commits that can be rewritten or abandoned, including the source when applicable. */
  affected: number
  affectedWorkspaces: string[]
  /** Local bookmarks on other revisions affected by the rewrite. */
  bookmarks: string[]
  /** Insertion may discard the current empty checkout, including the target itself. */
  mayAbandon: boolean
  /** Paths changed by the source, for split only. */
  files: string[]
  blocked: null | typeof REVISION_BLOCKS[number]
  fingerprint: string
}

export type RevisionWrite = RevisionQuery & { workspace: string; fingerprint: string } & (
  | { action: 'rebase'; destination: string }
  | { action: 'squash'; destination: string; description: string }
  | { action: 'split'; files: string[]; description: string }
  | { action: 'duplicate' | 'insertBefore' | 'insertAfter' | 'revert' | 'abandon' }
)

export interface RevisionResult {
  action: RevisionAction
  target: string
  /** Actual checkout, even when the operation leaves it in place. */
  head: string
  changeId: string
  /** Revision to reveal. For abandon, reveal the actual checkout. */
  focus: string
  focusChangeId: string
  /** The remaining child for split. */
  remainder?: string
  /** Conflicts in the resulting revisions, including rewritten descendants. */
  conflicts: string[]
}

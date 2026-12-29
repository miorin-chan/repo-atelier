/** Full Git ref identities. The OID is the unpeeled value at confirmation time. */
export interface RefIdentity {
  ref: string
  oid: string
}

export type RefKind = 'branch' | 'remote' | 'tag'
export type TagType = 'lightweight' | 'annotated' | 'signed'
export type MergeStrategy = 'default' | 'ff-only' | 'no-ff' | 'squash'
/** Only a non-fast-forward merge can deliberately stop before its commit. */
export type MergeChoice = MergeStrategy | 'no-ff-pause'
export type MergeOutcome = 'fast-forward' | 'merged' | 'up-to-date' | 'squashed' | 'merge-pending'

export interface TagDetail {
  type: TagType
  target: string
  targetType: string
  tagger: string | null
  /** Milliseconds since the epoch. */
  time: number | null
  message: string
}

/** Local data only. A remote row here means a remote-tracking branch. */
export type RefEntry = RefIdentity & { name: string } & (
  | { kind: 'branch'; sha: string; current: boolean; checkout: string | null; upstream: string | null }
  | { kind: 'remote'; sha: string; remote: string; branch: string }
  | { kind: 'tag'; sha: string | null; detail?: TagDetail }
)

export interface RefQuery {
  kind: RefKind
  search?: string
  offset?: number
  /** Exact short name. Also requests the full annotation for a tag. */
  name?: string
  /** Full local or remote-tracking branch ref for an exact branch query. */
  base?: string
}

export interface RefListing {
  entries: RefEntry[]
  more: boolean
  remotes: string[]
  head: string | null
  current: string | null
  comparison?: RefIdentity & { unique: number }
}

/** One explicitly requested ls-remote. No inferred absence from partial matches. */
export interface RemoteTagListing {
  remote: string
  tags: { name: string; oid: string }[]
}

export type BranchManagementRequest =
  | { action: 'push-to'; branch: string; expectedTip: string; remote: string; destination: string; setUpstream: boolean; expectedUpstream: string | null }
  | { action: 'set-upstream'; branch: string; expectedTip: string; expectedUpstream: string | null; upstream: string | null }
  | { action: 'fast-forward'; branch: string; expectedTip: string; local: string; localTip: string }
  | { action: 'create-local'; branch: string; expectedTip: string; local: string; track: boolean; checkout: boolean }

export interface BranchManagementResult {
  branch: string
  upstream?: string | null
  pushed?: boolean
  switched?: boolean
  result?: 'fast-forward' | 'up-to-date' | 'upstream-failed'
}

export type TagRequest = { tag: string; expectedTip: string } & (
  | { action: 'delete' }
  | { action: 'push' | 'fetch' | 'delete-remote'; remote: string }
  | { action: 'rename'; name: string; resign?: boolean }
  | { action: 'move'; sha: string; resign?: boolean }
)

export interface TagResult {
  tag: string
  oid?: string
  remote?: string
  pushed?: boolean
}

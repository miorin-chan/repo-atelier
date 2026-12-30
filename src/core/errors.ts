/**
 * Stable route errors: one code for the client to branch on and one HTTP status
 * for the transport to send. Messages are written for a browser: they never
 * carry a host absolute path, a raw backend command, or a stack trace.
 */

import type { StashBlockInfo, StashPaths } from './stash-types.js'

/** The status the transport sends for each stable error code. */
export const ERROR_STATUS = Object.freeze({
  'bad-request': 400,
  'no-session': 409,
  'no-cwd': 409,
  'not-a-repo': 400,
  'repository-path-unavailable': 400,
  'repository-config-invalid': 400,
  'repository-config-conflict': 409,
  'repository-config-write-failed': 500,
  'vcs-missing': 503,
  'git-capacity': 503,
  'not-found': 404,
  timeout: 503,
  'output-too-large': 413,
  internal: 500,
  // The write routes: sync, branch/remote-branch, tag, and commit actions.
  forbidden: 403,
  busy: 409,
  'no-upstream': 409,
  'no-remote': 409,
  'multiple-remotes': 409,
  diverged: 409,
  'pull-blocked': 409,
  'remote-failed': 502,
  'fetch-refspec-unsupported': 400,
  'switch-blocked': 409,
  'switch-failed': 409,
  'branch-invalid': 400,
  'branch-exists': 409,
  'branch-not-fast-forward': 409,
  'branch-unmerged': 409,
  'branch-in-use': 409,
  'ref-stale': 409,
  'remote-unsafe': 409,
  'upstream-failed': 409,
  'merge-blocked': 409,
  'rebase-blocked': 409,
  'branch-failed': 409,
  // The tag and commit actions.
  'tag-invalid': 400,
  'tag-exists': 409,
  'tag-missing': 404,
  'tag-conflict': 409,
  'tag-sign-failed': 409,
  'tag-fetch-failed': 502,
  'tag-delete-failed': 502,
  'checkout-blocked': 409,
  'checkout-obstructed': 409,
  'checkout-stale': 409,
  'commit-not-on-branch': 409,
  'commit-conflict': 409,
  'commit-blocked': 409,
  'commit-drop-nonlinear': 409,
  'commit-failed': 409,
  'stash-missing': 404,
  'stash-empty': 409,
  'stash-blocked': 409,
  'stash-conflict': 409,
  'stash-failed': 409,
  'remote-missing': 409,
  'publish-stale': 409,
  'remote-branch-missing': 409,
  'remote-branch-stale': 409,
  'tag-push-failed': 502,
  'tag-failed': 409,
  'stale-diff': 409,
  'staging-unsupported': 409,
  'staging-failed': 409,
  'stage-history-stale': 409,
  'stage-history-unavailable': 409,
  'stage-history-busy': 409,
  'worktree-path-invalid': 400,
  'worktree-revision-invalid': 400,
  'worktree-protected': 409,
  'worktree-in-use': 409,
  'worktree-locked': 409,
  'worktree-dirty': 409,
  'worktree-trash': 409,
  'worktree-unreferenced': 409,
  'worktree-unsupported': 409,
  'worktree-exists': 409,
  'worktree-stale': 409,
  'worktree-failed': 409,
  'worktree-partial': 409,
  // Edits of a working-tree file.
  'file-changed': 409,
  'file-not-editable': 409,
  'file-outside-scope': 409,
  'file-too-large': 413,
  'file-write-failed': 500,
  // Organizing working-tree files.
  'file-exists': 409,
  'file-nested-repository': 409,
  'file-conflicted': 409,
  'file-in-use': 409,
  'file-undo-stale': 409,
  'file-action-failed': 500,
})

/** One stable error code: a key of {@link ERROR_STATUS}. */
export type VcsErrorCode = keyof typeof ERROR_STATUS

/** Whether an arbitrary string names one of the stable codes. */
function isCode(code: string): code is VcsErrorCode {
  return Object.hasOwn(ERROR_STATUS, code)
}

/** Responses are read per request; a cached copy would show stale state. */
const NO_STORE = Object.freeze({ 'cache-control': 'no-store' })

/** One route failure the wrapper can translate into its JSON shape. */
export class VcsError extends Error {
  /** The stable code the client branches on. */
  readonly code: VcsErrorCode
  /** The redacted diagnostic for the Host log; never sent to the browser. */
  readonly detail?: string

  constructor(code: string, message: string, detail?: string) {
    super(message)
    this.name = 'VcsError'
    this.code = isCode(code) ? code : 'internal'
    if (typeof detail === 'string' && detail !== '') this.detail = detail
  }
}

/** A verified snapshot advanced @ before a checkout check or a follow-up command stopped. */
export class SnapshotRecordedError extends VcsError {
  readonly fields = { snapshotRecorded: true } as const

  constructor(code: 'worktree-stale' | 'worktree-partial') {
    super(code, code === 'worktree-stale' ? 'Jujutsu recorded the files in the original change. Review it before continuing.'
      : 'Jujutsu recorded the files but the resulting checkout could not be verified.')
  }
}

/** A snapshot or description rewrite could affect other workspaces. */
export class SharedChangeError extends VcsError {
  readonly fields: { affectedWorkspaces: string[] }

  constructor(affectedWorkspaces: string[]) {
    super('worktree-protected', 'Other workspaces depend on a revision this operation could rewrite.')
    this.fields = { affectedWorkspaces }
  }
}

/** An empty sample means the retained copies could not be verified. */
export class WorktreeTrashError extends VcsError {
  readonly fields: { paths: string[] }

  constructor(paths: string[]) {
    super('worktree-trash', 'Check the retained files before removing this worktree.')
    this.fields = { paths }
  }
}

/** The names and ids a dialog can compare without exposing either checkout path. */
export class CheckoutStaleError extends VcsError {
  readonly fields: { currentRef: string | null; currentHead: string | null }

  constructor(currentRef: string | null, currentHead: string | null) {
    super('checkout-stale', 'The receiving checkout changed. Refresh and confirm the action again.')
    this.fields = { currentRef, currentHead }
  }
}

/** Stash failures that can identify paths without exposing Git's diagnostic. */
export class StashWriteError extends VcsError {
  readonly fields: StashBlockInfo | StashPaths

  constructor(code: 'stash-blocked', fields: StashBlockInfo)
  constructor(code: 'stash-conflict', fields: StashPaths, detail?: string)
  constructor(code: 'stash-blocked' | 'stash-conflict', fields: StashBlockInfo | StashPaths, detail?: string) {
    super(code, code === 'stash-blocked' ? 'The stash action is blocked by local repository state.'
      : 'The stash apply left conflicts in the working tree. The stash was kept.', detail)
    this.fields = fields
  }
}

/** A refusal naming the entry that stands in the way. */
export class FileActionError extends VcsError {
  readonly fields: { path: string }

  constructor(
    code: 'file-exists' | 'file-nested-repository' | 'file-conflicted' | 'file-in-use' | 'file-undo-stale' | 'checkout-obstructed' | 'merge-blocked',
    path: string,
  ) {
    super(code, {
      'checkout-obstructed': 'A hard reset would overwrite untracked or ignored files.',
      'merge-blocked': 'The merge would overwrite untracked or ignored files.',
      'file-exists': 'Something already has this name. Nothing was changed.',
      'file-nested-repository': 'Submodules and nested repositories cannot be moved or deleted here.',
      'file-conflicted': 'Resolve the conflict in this file before moving or deleting it.',
      'file-in-use': 'A running session works in this directory.',
      'file-undo-stale': 'This entry has content that was added after it was created.',
    }[code])
    this.fields = { path }
  }
}

/** Only state a specific cause when Git or the preview established it. */
export type MergeReason = 'conflict' | 'ff-only' | 'verify-signatures'

export class MergeBlockedError extends VcsError {
  readonly fields: { mergeReason: MergeReason }

  constructor(mergeReason: MergeReason, detail?: string) {
    super('merge-blocked', {
      conflict: 'The merge would cause conflicts. The branch is unchanged.',
      'ff-only': 'The histories have diverged and cannot be fast-forwarded.',
      'verify-signatures': 'Use Git in a terminal to squash with signature verification.',
    }[mergeReason], detail)
    this.fields = { mergeReason }
  }
}

/** A fetch succeeded. Keep the merge refusal and its actionable details intact. */
export class PullMergeError extends VcsError {
  readonly fields: { fetched: string | null }

  constructor(fetched: string | null, error: unknown) {
    const failure = error instanceof VcsError ? error : new VcsError('internal', 'The fetched commit could not be merged.')
    super(failure.code, failure.message, failure.detail)
    this.fields = { ...errorFields(failure), fetched }
  }
}

/** An abbreviation for a bad-request failure. */
export function badRequest(message: string): VcsError {
  return new VcsError('bad-request', message)
}

/** An abbreviation for a missing-resource failure. */
export function notFound(message: string): VcsError {
  return new VcsError('not-found', message)
}

/** An abbreviation for a stdout-overflow failure. */
export function outputTooLarge(): VcsError {
  return new VcsError('output-too-large', 'The command output exceeded the size limit for this view.')
}

/** An abbreviation for a command that outlived its deadline. */
export function timeoutError(): VcsError {
  return new VcsError('timeout', 'The command took too long to answer.')
}

/** The abort error a cancelled request keeps instead of becoming a JSON answer. */
export function abortError(): DOMException {
  return new DOMException('The request was aborted.', 'AbortError')
}

/** Whether a parsed JSON value is a non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a caught failure is an `AbortError`. */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

/** The string `code` field a caught failure carries, when it has one. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/** The diagnostic text of a caught failure. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A JSON success answer. */
export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: NO_STORE })
}

/** Only fields intended for the client may survive wrapping or serialization. */
function errorFields(error: unknown) {
  return error instanceof StashWriteError || error instanceof FileActionError || error instanceof CheckoutStaleError
    || error instanceof WorktreeTrashError || error instanceof MergeBlockedError || error instanceof PullMergeError
    || error instanceof SharedChangeError || error instanceof SnapshotRecordedError
    ? error.fields : {}
}

/**
 * Translate one failure into the stable `{ error: { code, message } }` shape.
 * Unknown failures collapse to `internal`; their own text stays in the log.
 */
export function errorResponse(error: unknown): Response {
  const code: VcsErrorCode = error instanceof VcsError ? error.code : 'internal'
  const message = error instanceof VcsError
    ? error.message
    : 'The version control request could not be completed.'
  return json({ error: { code, message, ...errorFields(error) } }, ERROR_STATUS[code])
}

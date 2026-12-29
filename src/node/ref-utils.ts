/**
 * Ref and worktree-operation helpers shared by the Git write operations.
 *
 * These answer the checks every write runs first (which branch is checked out,
 * whether a ref exists or is valid, whether a revision resolves to a commit)
 * and run abortable worktree operations so a failed merge, rebase,
 * cherry-pick, or revert never touches an unrelated in-progress operation.
 */

import type { CommandResult } from './command.js'
import { badRequest, CheckoutStaleError, notFound, outputTooLarge, VcsError } from '../core/errors.js'
import type { ExpectedCheckout } from '../core/protocol.js'
import type { MergeStrategy } from '../core/refs.js'
import type { VcsErrorCode } from '../core/errors.js'
import type { GitRunner } from './git.js'
import { MERGE, requireSafeCheckout } from './checkout-safety.js'
import { configValue, gitDirectory, hasGitOperation, redactDetail } from './git-utils.js'
import { isFullSha, sameRepoPath, validateSha } from './paths.js'

/** Reset modes a commit reset may choose. */
export const RESET_MODES = new Set(['soft', 'mixed', 'hard'])

const ABORT_COMMAND = {
  MERGE_HEAD: 'merge',
  REBASE_HEAD: 'rebase',
  CHERRY_PICK_HEAD: 'cherry-pick',
  REVERT_HEAD: 'revert',
} as const

/** Sentinel ref marking an abortable Git worktree operation. */
export type StateHead = keyof typeof ABORT_COMMAND

/** Classify one failed operation; it throws its own error. */
export type FailureHandler = (result: CommandResult, started: boolean) => void

/** One abortable Git worktree operation. */
export interface AbortableOpSpec {
  /** Sentinel ref that marks the operation as in progress. */
  stateHead: StateHead
  /** git arguments for the operation. */
  args: string[]
  /** Classify a nonzero exit; it throws. */
  onFailure: FailureHandler
}

/** One branch or commit id to merge. */
export interface MergeTarget {
  expected: ExpectedCheckout
  targetRef: string
  targetSha: string
  strategy?: MergeStrategy
}

/** One branch or commit id to rebase onto. */
export interface RebaseTarget {
  expected?: ExpectedCheckout
  targetArg: string
  targetSha?: string | null
  allowSelfBranch?: string | null
}

/** The symbolic name of the checked-out branch, or an empty string when HEAD is detached. */
export async function currentBranch(git: GitRunner, root: string, signal?: AbortSignal): Promise<string> {
  const result = await git.run(['symbolic-ref', '-q', 'HEAD'], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  const ref = result.stdout.trim()
  return result.exitCode === 0 && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ''
}

/** Check the receiver inside the write lock, after any fetch or other preflight. */
export async function requireExpectedCheckout(
  git: GitRunner, root: string, expected: ExpectedCheckout, signal?: AbortSignal,
): Promise<string> {
  if (!sameRepoPath(root, expected.worktree)) throw new VcsError('checkout-stale', 'The worktree changed.')
  const [branch, head] = await Promise.all([currentBranch(git, root, signal), commitAt(git, root, 'HEAD', signal)])
  const ref = branch === '' ? null : `refs/heads/${branch}`
  if (ref !== expected.ref || head !== expected.head) throw new CheckoutStaleError(ref, head)
  return branch
}

/** Resolve one revision to a commit id. */
export async function commitAt(
  git: GitRunner,
  root: string,
  revision: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await git.run(['rev-parse', '-q', '--verify', `${revision}^{commit}`], { cwd: root, signal })
  if (result.exitCode !== 0 || result.lossy) return null
  const id = result.stdout.trim()
  return isFullSha(id) ? id : null
}

/** Validate a hexadecimal commit id and resolve it to a full commit object id. */
export async function requireCommit(
  git: GitRunner,
  root: string,
  rawSha: unknown,
  signal: AbortSignal,
  field = 'sha',
): Promise<string> {
  const sha = validateSha(rawSha)
  if (sha === undefined) throw badRequest(`${field} must be a hexadecimal commit id.`)
  const full = await commitAt(git, root, sha, signal)
  if (full === null) throw notFound('That commit is not available.')
  return full
}

/** Whether an exact full ref (e.g. `refs/heads/main`, `refs/tags/v1`) exists. */
export async function refExists(
  git: GitRunner,
  root: string,
  fullRef: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await git.run(['show-ref', '--verify', '--quiet', fullRef], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  return result.exitCode === 0
}

export function refStale(): VcsError {
  return new VcsError('ref-stale', 'The selected ref changed. Refresh and confirm the action again.')
}

/** Read the unpeeled value and reject symbolic or non-commit replacements, even at the same commit. */
export async function readBranchRef(
  git: GitRunner, root: string, full: string, signal: AbortSignal, expectedTip?: string,
) {
  const listed = await git.ok([
    '--no-replace-objects', 'for-each-ref', '--count=1',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00%(HEAD)%00%(upstream)%00%(worktreepath)%00', '--', full,
  ], { cwd: root, signal })
  const [ref, sha, type, symref, marker, upstream, worktreePath] = listed.stdout.split('\0')
  const direct = symref === '' && type === 'commit' && isFullSha(sha)
  if (expectedTip !== undefined && (ref !== full || !direct || sha !== expectedTip)) throw refStale()
  return ref === full ? { sha, direct, current: marker === '*', upstream, worktreePath } : null
}

/** Validate a full ref name with `git check-ref-format`, rejecting revision syntax. */
export async function validateRefFormat(
  git: GitRunner,
  root: string,
  fullRef: string,
  invalidCode: VcsErrorCode,
  invalidMessage: string,
  signal?: AbortSignal,
): Promise<void> {
  // The full ref is checked, not `--branch`: `--branch` also expands `@{…}`
  // syntax, which would let a revision expression through as a new name.
  const checked = await git.run(['check-ref-format', fullRef], { cwd: root, signal })
  if (checked.exitCode !== 0) {
    throw new VcsError(invalidCode, invalidMessage)
  }
}

/** Validate a local branch name under `refs/heads/`. */
export function validateBranchName(
  git: GitRunner,
  root: string,
  branch: string,
  signal?: AbortSignal,
  message = 'That name is not a valid branch name.',
): Promise<void> {
  return validateRefFormat(git, root, `refs/heads/${branch}`, 'branch-invalid', message, signal)
}

/** Confirm one local branch exists in `refs/heads/` and whether it is checked out. */
export async function requireLocalBranch(
  git: GitRunner,
  root: string,
  branch: string,
  signal?: AbortSignal,
): Promise<{ name: string, current: boolean }> {
  const [exists, current] = await Promise.all([
    refExists(git, root, `refs/heads/${branch}`, signal),
    currentBranch(git, root, signal),
  ])
  if (!exists) {
    throw badRequest('That branch is not a local branch of this repository.')
  }
  return { name: branch, current: current === branch }
}

/** Undo an operation this panel started, and only that one. */
async function abortIfStarted(git: GitRunner, root: string, stateHead: StateHead, signal?: AbortSignal): Promise<void> {
  try {
    if (await commitAt(git, root, stateHead, signal) !== null) {
      await git.run([ABORT_COMMAND[stateHead], '--abort'], { cwd: root, signal })
    }
  } catch {
    // The original failure is the answer; a failed cleanup cannot improve it.
  }
}

/**
 * Run one abortable Git worktree operation (merge, rebase, cherry-pick, revert, drop).
 * Aborts only the state created by this invocation before delegating error
 * classification to `onFailure`.
 */
export async function runAbortableOp(
  git: GitRunner,
  root: string,
  { stateHead, args, onFailure }: AbortableOpSpec,
  signal?: AbortSignal,
): Promise<CommandResult> {
  let result
  try {
    // A configured rebase.updateRefs also applies to drop and pull with rebase.
    const argv = stateHead === 'REBASE_HEAD' ? ['-c', 'rebase.updateRefs=false', ...args] : args
    result = await git.run(argv, { cwd: root, signal })
  } catch (error) {
    await abortIfStarted(git, root, stateHead, signal)
    throw error
  }
  if (result.exitCode !== 0) {
    const started = await commitAt(git, root, stateHead, signal) !== null
    await abortIfStarted(git, root, stateHead, signal)
    onFailure(result, started)
  }
  return result
}

/** Branch-specific merge options can request squash even when the menu uses Git's default. */
async function configuredSquash(git: GitRunner, root: string, branch: string, signal: AbortSignal): Promise<boolean> {
  const options = await configValue(git, root, `branch.${branch}.mergeOptions`, signal)
  let squash = false
  for (const option of options?.split(/\s+/u) ?? []) {
    if (option === '--squash' || option === '--no-squash') squash = option === '--squash'
  }
  return squash
}

/** A failed `merge --squash` leaves conflicts but no MERGE_HEAD to abort. Compute the tree off-index. */
async function squashTree(
  git: GitRunner, root: string, head: string, target: string, signal: AbortSignal,
): Promise<string | null> {
  const dir = await gitDirectory(git.ctx, git, root, signal)
  if (dir === null || await hasGitOperation(git.ctx, dir, signal)) {
    throw new VcsError('merge-blocked', 'Finish the current Git operation before squashing.')
  }
  const [preview, current] = await Promise.all([
    git.run(['merge-tree', '--write-tree', '--no-messages', head, target], { cwd: root, signal }),
    git.ok(['rev-parse', '--verify', `${head}^{tree}`], { cwd: root, signal }),
  ])
  const tree = preview.stdout.trim()
  if (preview.exitCode !== 0 || preview.lossy || !isFullSha(tree)) {
    throw new VcsError('merge-blocked', 'The squash merge conflicts or its result could not be checked.', redactDetail(preview.stderr))
  }
  return tree === current.stdout.trim() ? null : tree
}

/** Recheck after the preview: other staged changes must not be mixed into a squash result. */
async function requireCleanSquash(git: GitRunner, root: string, signal: AbortSignal): Promise<void> {
  const state = await git.run([
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none',
  ], { cwd: root, signal })
  if (state.exitCode !== 0 || state.lossy || state.stdout !== '' || state.stderr !== '') {
    throw new VcsError('merge-blocked', 'Squashing requires a clean working tree and index.')
  }
}

type MergeAnswer = { current: string; sha: string; result: 'fast-forward' | 'merged' | 'up-to-date' }
type BranchMergeAnswer = MergeAnswer | { current: string; sha: string; result: 'squashed' }

/** Commit actions use the ordinary merge protocol. Only branch actions offer squash. */
export function mergeRevisionIntoCurrent(
  git: GitRunner, root: string, target: MergeTarget & { strategy?: undefined }, signal: AbortSignal,
): Promise<MergeAnswer>
export function mergeRevisionIntoCurrent(
  git: GitRunner, root: string, target: MergeTarget, signal: AbortSignal,
): Promise<BranchMergeAnswer>
export async function mergeRevisionIntoCurrent(
  git: GitRunner,
  root: string,
  { targetRef, targetSha, expected, strategy }: MergeTarget,
  signal: AbortSignal,
): Promise<BranchMergeAnswer> {
  // An unfinished merge belongs to the user; never touch it.
  if (await commitAt(git, root, 'MERGE_HEAD', signal) !== null) {
    throw new VcsError('merge-blocked', 'A merge is already in progress in this repository.')
  }
  const current = await requireExpectedCheckout(git, root, expected, signal)
  const before = expected.head
  const squash = strategy === 'squash' || (strategy === 'default' && await configuredSquash(git, root, current, signal))
  const tree = squash ? await squashTree(git, root, before, targetSha, signal) : null
  if (squash) await requireCleanSquash(git, root, signal)
  if (before === targetSha || (squash && tree === null)) return { current, sha: targetSha, result: 'up-to-date' }

  await requireSafeCheckout(git, root, { kind: 'merge', head: before, target: targetSha }, signal)
  if (targetRef !== targetSha) await readBranchRef(git, root, targetRef, signal, targetSha)
  await requireExpectedCheckout(git, root, expected, signal)
  if (tree !== null) {
    // Two-tree mode checks local files again and only updates paths changed by the clean merge.
    const applied = await git.run(['read-tree', '-m', '-u', '--no-recurse-submodules', before, tree], { cwd: root, signal })
    if (applied.exitCode !== 0) {
      throw new VcsError('merge-blocked', 'The squash result could not be staged.', redactDetail(applied.stderr))
    }
    return { current, sha: targetSha, result: 'squashed' }
  }
  const flags = strategy === 'ff-only' || strategy === 'no-ff' ? ['--no-squash', '--commit', `--${strategy}`] : []
  await runAbortableOp(git, root, {
    stateHead: 'MERGE_HEAD',
    args: [...MERGE, '--no-edit', ...flags, targetSha],
    onFailure: result => {
      throw new VcsError(
        'merge-blocked',
        'The merge was stopped and the branch was left unchanged. Resolve the conflict or local changes in a terminal.',
        redactDetail(result.stderr),
      )
    },
  }, signal)

  const after = await commitAt(git, root, 'HEAD', signal)
  const outcome: 'up-to-date' | 'fast-forward' | 'merged' = after === before
    ? 'up-to-date'
    : after === targetSha ? 'fast-forward' : 'merged'
  return { current, sha: targetSha, result: outcome }
}

/** Rebase the checked-out branch onto one branch or commit id, aborting on conflict. */
export async function rebaseCurrentOntoRevision(
  git: GitRunner,
  root: string,
  {
    targetArg,
    targetSha = null,
    expected,
    allowSelfBranch = null,
  }: RebaseTarget,
  signal?: AbortSignal,
): Promise<{ current: string }> {
  // Check REBASE_HEAD before currentBranch: a stopped rebase leaves HEAD detached.
  if (await commitAt(git, root, 'REBASE_HEAD', signal) !== null) {
    throw new VcsError('rebase-blocked', 'A rebase is already in progress in this repository.')
  }
  const current = expected === undefined ? await currentBranch(git, root, signal) : await requireExpectedCheckout(git, root, expected, signal)
  if (current === '') throw badRequest('Rebasing needs a checked-out branch.')
  if (allowSelfBranch !== null && current === allowSelfBranch) return { current }
  if (targetSha !== null && (expected?.head ?? await commitAt(git, root, 'HEAD', signal)) === targetSha) {
    return { current }
  }

  await runAbortableOp(git, root, {
    stateHead: 'REBASE_HEAD',
    args: ['rebase', targetArg],
    onFailure: result => {
      throw new VcsError(
        'rebase-blocked',
        'The rebase was stopped and the branch was left unchanged. Resolve the conflict or local changes in a terminal.',
        redactDetail(result.stderr),
      )
    },
  }, signal)
  return { current }
}

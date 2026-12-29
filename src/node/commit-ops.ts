/**
 * Git commit operations: tag, branch, checkout, cherry-pick, revert, drop,
 * merge, rebase, and reset, all aimed at one commit.
 *
 * These are the writes behind the commit actions menu. They follow the same
 * shape as the branch actions: an operation changes one named ref or the
 * checked-out branch, a conflict is aborted before the error is reported, and
 * a refused operation leaves the repository as it was. Tagging and creating a
 * branch only add a ref (with optional checkout on branch creation); checkout
 * detaches HEAD; cherry-pick and revert add a commit; merge adds a merge or
 * fast-forwards; rebase and drop rewrite the checked-out branch; reset moves
 * it and chooses how much of the index and working tree to keep. Nothing is
 * force-pushed.
 *
 * argv is fixed strings plus values already checked by the route and by this
 * module; no value is ever read from a shell.
 */

import type { GitRunner } from './git.js'
import { requireSafeCheckout, SWITCH } from './checkout-safety.js'
import type { ExpectedCheckout } from '../core/protocol.js'
import { badRequest, VcsError } from '../core/errors.js'
import { redactDetail } from './git-utils.js'
import {
  commitAt,
  requireExpectedCheckout,
  mergeRevisionIntoCurrent,
  rebaseCurrentOntoRevision,
  refExists,
  requireAbsentBranch,
  requireCommit,
  runAbortableOp,
  validateRefFormat,
} from './ref-utils.js'
import type { FailureHandler, StateHead } from './ref-utils.js'

/** The modes a commit reset may choose. */
export type ResetMode = 'soft' | 'mixed' | 'hard'

/** The outcome of a merge operation. */
export type MergeOutcome = 'fast-forward' | 'merged' | 'up-to-date'

/** One validated commit action, aimed at one commit. */
export type GitCommitRequest =
  | { action: 'tag'; sha: string; name: string; message?: string }
  | { action: 'branch'; sha: string; name: string; checkout?: boolean }
  | { action: 'checkout'; sha: string }
  | { action: 'reset'; sha: string; mode: ResetMode; expected: ExpectedCheckout }
  | {
    action: 'cherry-pick' | 'revert' | 'drop' | 'merge' | 'rebase'
    sha: string
    expected: ExpectedCheckout
  }

/** The outcome of one commit action. */
export type GitCommitOpResult =
  | { tag: string; sha: string }
  | { branch: string; sha: string; checkedOut?: true }
  | { sha: string }
  | { sha: string; current: string }
  | { sha: string; current: string; result: MergeOutcome }
  | { sha: string; current: string; mode: ResetMode }

/** Whether stderr says the working tree or index blocked the command. */
function workingTreeBlocked(stderr: string): boolean {
  return /local changes|would be overwritten|would lose untracked files|untracked working tree files|uncommitted changes|index contains|unstaged changes/iu.test(stderr)
}

/** A confirmed commit id must resolve to that exact commit, without tag peeling. */
async function confirmedCommit(git: GitRunner, root: string, sha: string, signal: AbortSignal): Promise<string> {
  if (await requireCommit(git, root, sha, signal) !== sha) throw badRequest('The target must be the full id of a commit.')
  return sha
}

/** Split one `<commit> <parent>...` line into the commit and its parents. */
function parseParents(stdout: string): { sha: string; parents: string[] } | null {
  const line = stdout.trim().split('\n')[0] ?? ''
  const [sha, ...parents] = line.split(/\s+/u).filter(part => part !== '')
  if (sha === undefined) return null
  return { sha, parents }
}

/** Map a failed checkout to the stable error. */
function checkoutFailure(stderr: string): VcsError {
  if (workingTreeBlocked(stderr) || /already checked out/iu.test(stderr)) {
    return new VcsError(
      'checkout-blocked',
      'Git refused to check out the commit because local changes would be overwritten.',
      redactDetail(stderr),
    )
  }
  return new VcsError('commit-failed', 'The commit could not be checked out.', redactDetail(stderr))
}

/** Map a failed work-tree operation to the stable error. */
function workTreeFailure(stderr: string, fallback: string): VcsError {
  if (workingTreeBlocked(stderr)) {
    return new VcsError(
      'commit-blocked',
      'Git refused the operation because local changes would be overwritten or another operation is in progress.',
      redactDetail(stderr),
    )
  }
  return new VcsError('commit-failed', fallback, redactDetail(stderr))
}

/** Classify a failed cherry-pick, revert, or drop after any started op was aborted. */
function commitSequencerFailure(label: string, failedVerb: string): FailureHandler {
  return (result, started) => {
    if (started) {
      throw new VcsError(
        'commit-conflict',
        `The ${label} hit a conflict and was aborted; the branch was left unchanged.`,
        redactDetail(result.stderr),
      )
    }
    throw workTreeFailure(result.stderr, `The commit could not be ${failedVerb}.`)
  }
}

/** Run cherry-pick or revert on one commit against the checked-out branch. */
async function runSingleCommitSequencerOp(
  git: GitRunner, root: string, rawSha: string, expected: ExpectedCheckout, signal: AbortSignal,
  spec: { stateHead: StateHead; inProgress: string; args: (sha: string) => string[]; label: string; failedVerb: string },
): Promise<{ sha: string; current: string }> {
  if (await commitAt(git, root, spec.stateHead, signal) !== null) {
    throw new VcsError('commit-blocked', spec.inProgress)
  }
  const sha = await confirmedCommit(git, root, rawSha, signal)
  const current = await requireExpectedCheckout(git, root, expected, signal)
  await runAbortableOp(git, root, {
    stateHead: spec.stateHead,
    args: spec.args(sha),
    onFailure: commitSequencerFailure(spec.label, spec.failedVerb),
  }, signal)
  return { sha, current }
}

/** Create one tag at a commit. A message makes the tag annotated. */
async function addGitTag(
  git: GitRunner, root: string, tag: string, rawSha: string, message: string, signal: AbortSignal,
): Promise<{ tag: string; sha: string }> {
  await validateRefFormat(git, root, `refs/tags/${tag}`, 'tag-invalid', 'That is not a valid tag name.', signal)
  if (await refExists(git, root, `refs/tags/${tag}`, signal)) {
    throw new VcsError('tag-exists', 'A tag with that name already exists.')
  }
  const sha = await requireCommit(git, root, rawSha, signal)
  // A lightweight tag has no message, so skip tag.gpgSign instead of letting
  // Git promote it to a signed tag and fail waiting for an editor.
  const args = message === ''
    ? ['tag', '--no-sign', tag, sha]
    : ['tag', '--annotate', '--message', message, tag, sha]
  const result = await git.run(args, { cwd: root, signal })
  if (result.exitCode !== 0) {
    const stderr = result.stderr
    if (/already exists/iu.test(stderr)) {
      throw new VcsError('tag-exists', 'A tag with that name already exists.', redactDetail(stderr))
    }
    throw new VcsError('tag-failed', 'The tag could not be created.', redactDetail(stderr))
  }
  return { tag, sha }
}

/** Create one local branch at a commit, optionally checking it out. */
async function createGitBranch(
  git: GitRunner, root: string, branch: string, rawSha: string, checkout: boolean, signal: AbortSignal,
): Promise<{ branch: string; sha: string; checkedOut?: true }> {
  await requireAbsentBranch(git, root, branch, signal)
  const sha = await requireCommit(git, root, rawSha, signal)
  if (checkout === true) {
    const result = await git.run([...SWITCH, '--no-guess', '-c', branch, sha], { cwd: root, signal })
    if (result.exitCode !== 0) throw checkoutFailure(result.stderr)
    return { branch, sha, checkedOut: true }
  }
  const result = await git.run(['branch', branch, sha], { cwd: root, signal })
  if (result.exitCode !== 0) {
    throw new VcsError('branch-failed', 'The branch could not be created.', redactDetail(result.stderr))
  }
  return { branch, sha }
}

/** Check out one commit with a detached HEAD. */
async function checkoutGitCommit(git: GitRunner, root: string, rawSha: string, signal: AbortSignal): Promise<{ sha: string }> {
  const sha = await requireCommit(git, root, rawSha, signal)
  const result = await git.run([...SWITCH, '--detach', sha], { cwd: root, signal })
  if (result.exitCode !== 0) throw checkoutFailure(result.stderr)
  return { sha }
}

/** Drop one commit from the checked-out branch by rebasing its descendants onto its parent. */
async function dropGitCommit(
  git: GitRunner, root: string, rawSha: string, expected: ExpectedCheckout, signal: AbortSignal,
): Promise<{ sha: string; current: string }> {
  const current = await requireExpectedCheckout(git, root, expected, signal)
  if (await commitAt(git, root, 'REBASE_HEAD', signal) !== null) {
    throw new VcsError('commit-blocked', 'A rebase is already in progress in this repository.')
  }
  const sha = await confirmedCommit(git, root, rawSha, signal)

  const [ancestor, parentsResult] = await Promise.all([
    git.run(['merge-base', '--is-ancestor', sha, expected.head], { cwd: root, signal }),
    git.ok(['rev-list', '--parents', '-n', '1', sha], { cwd: root, signal }),
  ])
  if (ancestor.exitCode !== 0) {
    throw new VcsError('commit-not-on-branch', 'That commit is not on the checked-out branch.')
  }
  const parsed = parseParents(parentsResult.stdout)
  if (parsed === null || parsed.parents.length !== 1) {
    throw new VcsError(
      'commit-blocked',
      'Only a commit with one parent can be dropped from the branch.',
      redactDetail(parentsResult.stderr),
    )
  }

  // Plain rebase skips merge commits, including edits made only during resolution.
  const merges = await git.ok(['rev-list', '--merges', '--max-count=1', `${sha}..${expected.head}`], { cwd: root, signal })
  if (merges.stdout !== '') {
    throw new VcsError('commit-drop-nonlinear', 'Dropping this commit could discard changes made in a later merge.')
  }

  await requireExpectedCheckout(git, root, expected, signal)
  await runAbortableOp(git, root, {
    stateHead: 'REBASE_HEAD',
    args: ['rebase', '--onto', parsed.parents[0], sha],
    onFailure: commitSequencerFailure('drop', 'dropped'),
  }, signal)
  return { sha, current }
}

/** Merge one commit into the checked-out branch. */
async function mergeGitCommit(
  git: GitRunner, root: string, rawSha: string, expected: ExpectedCheckout, signal: AbortSignal,
): Promise<{ sha: string; current: string; result: MergeOutcome }> {
  const sha = await confirmedCommit(git, root, rawSha, signal)
  const { current, result } = await mergeRevisionIntoCurrent(
    git,
    root,
    { targetRef: sha, targetSha: sha, expected },
    signal,
  )
  return { sha, current, result }
}

/** Rebase the checked-out branch onto one commit. */
async function rebaseGitCommit(
  git: GitRunner, root: string, rawSha: string, expected: ExpectedCheckout, signal: AbortSignal,
): Promise<{ sha: string; current: string }> {
  const sha = await confirmedCommit(git, root, rawSha, signal)
  const { current } = await rebaseCurrentOntoRevision(
    git,
    root,
    { targetArg: sha, targetSha: sha, expected },
    signal,
  )
  return { sha, current }
}

/** Move the checked-out branch to one commit with the chosen reset mode. */
async function resetGitCommit(
  git: GitRunner, root: string, rawSha: string, mode: ResetMode, expected: ExpectedCheckout, signal: AbortSignal,
): Promise<{ sha: string; current: string; mode: ResetMode }> {
  const sha = await confirmedCommit(git, root, rawSha, signal)
  if (mode === 'hard') await requireSafeCheckout(git, root, { kind: 'hard-reset', target: sha }, signal)
  const current = await requireExpectedCheckout(git, root, expected, signal)
  const args = mode === 'hard' ? ['reset', '--hard', '--no-recurse-submodules', sha] : ['reset', `--${mode}`, sha]
  const result = await git.run(args, { cwd: root, signal })
  if (result.exitCode !== 0) {
    throw new VcsError('commit-failed', 'The branch could not be reset.', redactDetail(result.stderr))
  }
  return { sha, current, mode }
}

/** Dispatch one validated commit action. */
export function runGitCommitOp(
  git: GitRunner,
  root: string,
  request: GitCommitRequest,
  signal: AbortSignal,
): Promise<GitCommitOpResult> {
  switch (request.action) {
    case 'tag': return addGitTag(git, root, request.name, request.sha, request.message ?? '', signal)
    case 'branch': return createGitBranch(git, root, request.name, request.sha, request.checkout === true, signal)
    case 'checkout': return checkoutGitCommit(git, root, request.sha, signal)
    case 'cherry-pick': return runSingleCommitSequencerOp(git, root, request.sha, request.expected, signal, {
      stateHead: 'CHERRY_PICK_HEAD', inProgress: 'Another cherry-pick is already in progress.',
      args: sha => ['cherry-pick', sha], label: 'cherry-pick', failedVerb: 'cherry-picked',
    })
    case 'revert': return runSingleCommitSequencerOp(git, root, request.sha, request.expected, signal, {
      stateHead: 'REVERT_HEAD', inProgress: 'Another revert is already in progress.',
      args: sha => ['revert', '--no-edit', sha], label: 'revert', failedVerb: 'reverted',
    })
    case 'drop': return dropGitCommit(git, root, request.sha, request.expected, signal)
    case 'merge': return mergeGitCommit(git, root, request.sha, request.expected, signal)
    case 'rebase': return rebaseGitCommit(git, root, request.sha, request.expected, signal)
    default: return resetGitCommit(git, root, request.sha, request.mode, request.expected, signal)
  }
}

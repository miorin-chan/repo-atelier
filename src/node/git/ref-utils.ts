/**
 * Ref and worktree-operation helpers shared by the Git write operations.
 *
 * These answer the checks every write runs first (which branch is checked out,
 * whether a ref exists or is valid, whether a revision resolves to a commit)
 * and run abortable worktree operations so a failed merge, rebase,
 * cherry-pick, or revert never touches an unrelated in-progress operation.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { CommandResult } from '../command.js'
import { badRequest, CheckoutStaleError, MergeBlockedError, notFound, outputTooLarge, VcsError } from '../../core/errors.js'
import type { ExpectedCheckout } from '../../core/protocol.js'
import type { MergeChoice, MergeOutcome } from '../../core/refs.js'
import type { VcsErrorCode } from '../../core/errors.js'
import type { GitRunner } from './runner.js'
import { MERGE, previewMergeTree, requireSafeCheckout } from './checkout-safety.js'
import { requireDirectHostFs } from '../direct-fs.js'
import { configValue, gitDirectory, hasGitOperation, isolatedGitConfig, redactDetail, upstreamName } from './utils.js'
import { isFullSha, sameRepoPath, validateSha } from '../paths.js'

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
export type FailureHandler = (result: CommandResult, aborted: boolean) => void

/** One abortable Git worktree operation. */
export type AbortableOpSpec = {
  /** git arguments for the operation. */
  args: string[]
  /** Classify a nonzero exit; it throws. */
  onFailure: FailureHandler
} & ({ stateHead: 'MERGE_HEAD'; targetSha: string } | { stateHead: Exclude<StateHead, 'MERGE_HEAD'> })

/** One branch or commit id to merge. */
export interface MergeTarget {
  expected: ExpectedCheckout
  targetRef?: string
  targetSha: string
  strategy?: MergeChoice
}

/** Sync uses the configured upstream. Menu actions pin a commit and the receiving checkout. */
type RebaseTarget = { targetArg: '@{upstream}'; expected?: never; branch?: never }
  | { targetArg: string; expected: ExpectedCheckout; branch?: string }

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
  return ref === full ? { sha, direct, current: marker === '*', upstream: upstreamName(upstream), worktreePath } : null
}

export type CheckedRef = string & { readonly checkedRef: unique symbol }

/** Validate a full ref name with `git check-ref-format`, rejecting revision syntax. */
export async function validateRefFormat(
  git: GitRunner,
  root: string,
  fullRef: string,
  invalidCode: VcsErrorCode,
  invalidMessage: string,
  signal?: AbortSignal,
): Promise<CheckedRef> {
  // The full ref is checked, not `--branch`: `--branch` also expands `@{…}`
  // syntax, which would let a revision expression through as a new name.
  const checked = await git.run(['check-ref-format', fullRef], { cwd: root, signal })
  if (checked.exitCode !== 0) throw new VcsError(invalidCode, invalidMessage)
  return fullRef as CheckedRef
}

/** Validate a local branch name under `refs/heads/`. */
export function validateBranchName(
  git: GitRunner,
  root: string,
  branch: string,
  signal?: AbortSignal,
  message = 'That name is not a valid branch name.',
): Promise<CheckedRef> {
  return validateRefFormat(git, root, `refs/heads/${branch}`, 'branch-invalid', message, signal)
}

/** Look up the direct ref and its checkout together. A prefix match does not identify the branch. */
export async function inspectLocalBranch(git: GitRunner, root: string, branch: string, signal: AbortSignal, expectedTip?: string) {
  const target = await readBranchRef(git, root, `refs/heads/${branch}`, signal, expectedTip)
  if (target && !target.direct) throw new VcsError('branch-invalid', 'A local branch must point directly to a commit.')
  return target
}

export async function requireLocalBranch(git: GitRunner, root: string, branch: string, signal: AbortSignal, expectedTip?: string) {
  const target = await inspectLocalBranch(git, root, branch, signal, expectedTip)
  if (!target) throw badRequest('That branch is not a local branch of this repository.')
  return target
}

/** Undo an operation this panel started, and only that one. */
async function abortIfStarted(git: GitRunner, root: string, spec: AbortableOpSpec, signal?: AbortSignal): Promise<boolean> {
  try {
    const head = await commitAt(git, root, spec.stateHead, signal)
    if (head === null || (spec.stateHead === 'MERGE_HEAD' && head !== spec.targetSha)) return false
    const aborted = await git.run([ABORT_COMMAND[spec.stateHead], '--abort'], { cwd: root, signal })
    return aborted.exitCode === 0
  } catch {
    // The original failure is the answer; a failed cleanup cannot improve it.
    return false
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
  spec: AbortableOpSpec,
  signal?: AbortSignal,
): Promise<CommandResult> {
  const { stateHead, args, onFailure } = spec
  let result
  try {
    // A configured rebase.updateRefs also applies to drop and pull with rebase.
    const argv = stateHead === 'REBASE_HEAD' ? ['-c', 'rebase.updateRefs=false', ...args] : args
    result = await git.run(argv, { cwd: root, signal })
  } catch (error) {
    await abortIfStarted(git, root, spec, signal)
    throw error
  }
  if (result.exitCode !== 0) {
    // A fatal refusal can be another process's pending merge, even at the same target.
    const refused = stateHead === 'MERGE_HEAD' && result.exitCode === 128
    onFailure(result, !refused && await abortIfStarted(git, root, spec, signal))
  }
  return result
}

/** Keep the original branch options intact for Git's own strategy and policy handling. */
async function squashOptions(
  git: GitRunner, root: string, branch: string, strategy: MergeChoice, signal: AbortSignal,
): Promise<string | null> {
  if (strategy !== 'default' && strategy !== 'squash') return null
  const raw = await configValue(git, root, `branch.${branch}.mergeOptions`, signal) ?? ''
  const options = raw.replace(/["'\\]/gu, '').split(/\s+/u).reverse()
  const squash = options.find(arg => arg.startsWith('--sq') || arg.startsWith('--no-sq'))
  if (strategy === 'default' && !squash?.startsWith('--sq')) return null
  const verify = options.find(arg => arg === '--verify-signatures' || arg === '--no-verify-signatures')
  if (verify === '--verify-signatures') throw new MergeBlockedError('verify-signatures')
  if (!verify) {
    const setting = await git.run(['config', '--type=bool', '--default=false', '--get', 'merge.verifySignatures'], { cwd: root, signal })
    if (setting.exitCode === 0 && setting.stdout === 'true\n') throw new MergeBlockedError('verify-signatures')
    if (setting.exitCode !== 0 || setting.lossy || setting.stdout !== 'false\n') {
      throw new VcsError('merge-blocked', 'The signature verification setting could not be read.')
    }
  }
  return raw
}

/** merge-tree cannot run a configured strategy. Give git merge private refs, files and index, sharing only objects. */
async function configuredSquashTree(
  git: GitRunner, root: string, head: string, target: string, options: string, explicit: boolean, signal: AbortSignal,
): Promise<string> {
  const blocked = () => new VcsError('merge-blocked', 'The configured squash could not be computed.')
  const settings = '^(merge\\.|diff\\.|filter\\.|pull\\.twohead$|core\\.(attributesfile|autocrlf|eol|filemode|symlinks)$|user\\.useConfigOnly$)'
  const [objects, config] = await Promise.all([
    git.ok(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { cwd: root, signal }),
    isolatedGitConfig(git, root, settings, blocked, signal),
  ])
  const directory = objects.stdout.slice(0, -1)
  if (!isAbsolute(directory) || /[\r\n\ufffd]/u.test(directory)) throw blocked()
  requireDirectHostFs(git.ctx.fs, directory, () => { throw blocked() })
  const cwd = await mkdtemp(join(tmpdir(), 'atelier-squash-'))
  try {
    const init = await git.run(['init', '-q', '--template=', '-b', 'preview',
      `--object-format=${head.length === 64 ? 'sha256' : 'sha1'}`, cwd], { cwd, signal, env: config })
    if (init.exitCode !== 0) throw blocked()
    const env = {
      ...config, GIT_DIR: join(cwd, '.git'), GIT_WORK_TREE: cwd, GIT_OBJECT_DIRECTORY: directory,
      GIT_NO_REPLACE_OBJECTS: '1', ATELIER_OPTIONS: options,
      // `git merge` checks committer identity upfront even when `--squash` writes no commit.
      GIT_AUTHOR_NAME: 'Repo Atelier',
      GIT_AUTHOR_EMAIL: 'preview@repo-atelier.invalid',
      GIT_COMMITTER_NAME: 'Repo Atelier',
      GIT_COMMITTER_EMAIL: 'preview@repo-atelier.invalid',
    }
    const run = (...args: string[]) => git.run(args, { cwd, signal, env })
    if ((await run('update-ref', 'HEAD', head)).exitCode !== 0) throw blocked()
    if ((await run('read-tree', '-mu', head)).exitCode !== 0) throw blocked()
    const flags = explicit ? ['--squash', '--ff', '--no-commit'] : []
    const result = await run('--config-env=branch.preview.mergeOptions=ATELIER_OPTIONS', 'merge',
      '--no-edit', '--no-autostash', ...flags, target)
    if (result.exitCode !== 0) {
      if (/^CONFLICT\b/mu.test(result.stdout)) throw new MergeBlockedError('conflict')
      if (/^fatal: Not possible to fast-forward/mu.test(result.stderr)) throw new MergeBlockedError('ff-only')
      throw blocked()
    }
    const tree = await run('write-tree')
    if (tree.exitCode !== 0 || tree.lossy || !isFullSha(tree.stdout.trim())) throw blocked()
    return tree.stdout.trim()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

/** A failed `merge --squash` leaves conflicts but no MERGE_HEAD to abort. Compute the tree off-index. */
async function squashTree(
  git: GitRunner, root: string, head: string, target: string, options: string, explicit: boolean, signal: AbortSignal,
): Promise<string | null> {
  const [tree, current] = await Promise.all([
    options ? configuredSquashTree(git, root, head, target, options, explicit, signal)
      : previewMergeTree(git, root, head, target, signal),
    git.ok(['--no-replace-objects', 'rev-parse', '--verify', `${head}^{tree}`], { cwd: root, signal }),
  ])
  return tree === current.stdout.trim() ? null : tree
}

/** Recheck after the preview: other staged changes must not be mixed into a squash result. */
async function requireCleanSquash(git: GitRunner, root: string, signal: AbortSignal): Promise<void> {
  const state = await git.run([
    '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none',
  ], { cwd: root, signal })
  if (state.exitCode !== 0 || state.lossy || state.stdout !== '' || state.stderr !== '') {
    throw new VcsError('merge-blocked', 'Squashing requires a clean working tree and index.')
  }
}

/** Branch options also apply when merging a commit or pulling a remote branch. */
export async function mergeRevisionIntoCurrent(
  git: GitRunner,
  root: string,
  { targetRef, targetSha, expected, strategy = 'default' }: MergeTarget,
  signal: AbortSignal,
): Promise<{ current: string; result: MergeOutcome }> {
  const current = await requireExpectedCheckout(git, root, expected, signal)
  const before = expected.head
  const squash = await squashOptions(git, root, current, strategy, signal)
  const tree = squash === null ? null : await squashTree(git, root, before, targetSha, squash, strategy === 'squash', signal)
  const unchanged = before === targetSha || (squash !== null && tree === null)
  if (!unchanged) {
    const destination = tree === null ? { target: targetSha, ffOnly: strategy === 'ff-only' } : { tree }
    await requireSafeCheckout(git, root, { kind: 'merge', head: before, ...destination }, signal)
  }
  if (squash !== null) await requireCleanSquash(git, root, signal)
  const dir = await gitDirectory(git.ctx, git, root, signal)
  if (targetRef !== undefined) await readBranchRef(git, root, targetRef, signal, targetSha)
  await requireExpectedCheckout(git, root, expected, signal)
  // A terminal can start a merge during the preview without moving HEAD.
  if (dir === null || await hasGitOperation(git.ctx, dir, signal)) {
    throw new VcsError('merge-blocked', 'Finish the current Git operation before merging.')
  }
  if (unchanged) return { current, result: 'up-to-date' }
  if (tree !== null) {
    // Two-tree mode checks local files again and only updates paths changed by the clean merge.
    const applied = await git.run(['--no-replace-objects', 'read-tree', '-m', '-u', '--no-recurse-submodules', before, tree], { cwd: root, signal })
    if (applied.exitCode !== 0) {
      throw new VcsError('merge-blocked', 'The squash result could not be staged.', redactDetail(applied.stderr))
    }
    return { current, result: 'squashed' }
  }
  const flags = strategy === 'no-ff-pause' ? ['--no-squash', '--no-ff', '--no-commit', '--no-autostash']
    : strategy === 'ff-only' || strategy === 'no-ff' ? ['--no-squash', '--commit', `--${strategy}`, '--no-autostash'] : []
  await runAbortableOp(git, root, {
    stateHead: 'MERGE_HEAD', targetSha,
    args: ['--no-replace-objects', ...MERGE, '--no-edit', ...flags, targetSha],
    onFailure: (result, aborted) => {
      const detail = redactDetail(result.stderr)
      if (aborted && /^CONFLICT\b/mu.test(result.stdout)) throw new MergeBlockedError('conflict', detail)
      if (/^fatal: Not possible to fast-forward/mu.test(result.stderr)) throw new MergeBlockedError('ff-only', detail)
      throw new VcsError(
        'merge-blocked',
        'The merge was stopped and the branch was left unchanged. Resolve the conflict or local changes in a terminal.',
        detail,
      )
    },
  }, signal)

  const after = await commitAt(git, root, 'HEAD', signal)
  if (after === null) throw new VcsError('internal', 'The branch could not be verified after merging.')
  if (after === before) {
    // A successful --no-commit merge sets MERGE_HEAD without advancing the branch.
    const pending = await commitAt(git, root, 'MERGE_HEAD', signal)
    return { current, result: pending === null ? 'up-to-date' : 'merge-pending' }
  }
  return { current, result: after === targetSha ? 'fast-forward' : 'merged' }
}

/** Rebase the checked-out branch onto one branch or commit id, aborting on conflict. */
export async function rebaseCurrentOntoRevision(
  git: GitRunner,
  root: string,
  { targetArg, expected, branch }: RebaseTarget,
  signal?: AbortSignal,
): Promise<{ current: string }> {
  // Check REBASE_HEAD before currentBranch: a stopped rebase leaves HEAD detached.
  if (await commitAt(git, root, 'REBASE_HEAD', signal) !== null) {
    throw new VcsError('rebase-blocked', 'A rebase is already in progress in this repository.')
  }
  const current = expected === undefined ? await currentBranch(git, root, signal) : await requireExpectedCheckout(git, root, expected, signal)
  if (current === '') throw badRequest('Rebasing needs a checked-out branch.')
  if (current === branch || expected?.head === targetArg) return { current }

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

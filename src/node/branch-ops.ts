/**
 * Git branch operations for local and remote-tracking branches.
 *
 * Local branches can be renamed, deleted, merged, rebased, or pushed. A remote
 * branch can be checked out as a tracking local branch (or fast-forward an
 * existing local branch when requested), deleted on its remote,
 * merged into the current branch, or fetched and merged into it. Each operation
 * changes exactly the ref the menu names (and, for a remote checkout, the
 * target local branch) and leaves every other ref alone. Push and remote delete never
 * force, and a conflicting merge or rebase is aborted before the error is
 * reported, so a refused operation leaves the repository as it was.
 *
 * argv is fixed strings plus values already validated by the route and checked
 * against the local branch list or split from a remote-tracking ref; no value
 * is ever read from a shell.
 */

import { join } from 'node:path'

import { REMOTE_TIMEOUT_MS, TIMEOUT_MS } from './command.js'
import type { GitRunner } from './git.js'
import { MERGE, SWITCH } from './checkout-safety.js'
import type { ExpectedCheckout } from '../core/protocol.js'
import type { MergeStrategy, RefIdentity } from '../core/refs.js'
import { badRequest, VcsError } from '../core/errors.js'
import { configValue, readBranchUpstream, redactDetail, remoteNames, runPorcelainPush, upstreamName } from './git-utils.js'
import { isFullSha, sameRepoPath } from './paths.js'
import { gitCommonDirAt, parseGitWorktrees } from './worktrees.js'
import {
  commitAt,
  mergeRevisionIntoCurrent,
  readBranchRef,
  rebaseCurrentOntoRevision,
  refExists,
  refStale,
  requireExpectedCheckout,
  validateBranchName,
} from './ref-utils.js'

/** One validated local or remote-tracking branch action. */
export type GitBranchRequest = { branch: string; expectedTip?: string } & (
  | { action: 'rename'; name: string }
  | { action: 'delete'; expectedTip: string; base: RefIdentity; force?: boolean }
  | { action: 'checkout-remote'; local: string; fastForward?: false }
  | { action: 'checkout-remote'; local: string; fastForward: true; localTip: string; localCurrent: boolean }
  | { action: 'push'; expectedUpstream?: string }
  | { action: 'delete-remote'; remote: string; expectedTip: string }
  | { action: 'merge' | 'merge-remote'; expected: ExpectedCheckout; strategy?: MergeStrategy }
  | { action: 'rebase'; expected: ExpectedCheckout }
  | { action: 'pull-remote'; expected: ExpectedCheckout }
)

type BranchMergeResult = { branch: string; current: string; result: 'fast-forward' | 'merged' | 'up-to-date' | 'squashed' }

/** The outcome of one branch action. */
export type GitBranchOpResult =
  | { from: string; branch: string }
  | { branch: string }
  | BranchMergeResult
  | { branch: string; local: string; result?: 'fast-forward' | 'up-to-date'; switched?: boolean }
  | { branch: string; current: string }
  | { branch: string; upstream: string; pushed: boolean }

/** One remote-tracking ref split into its remote, branch, and full ref name. */
interface RemoteBranch {
  /** The configured remote the ref belongs to. */
  remote: string
  /** The branch name on that remote. */
  branch: string
  /** The full `refs/remotes/...` ref name. */
  full: string
  /** The short `remote/branch` name the menu showed. */
  name: string
  /** Exact local tracking value, without peeling. */
  tip: string
}

/** A missing or symbolic remote-tracking ref is not a branch this menu can act on. */
function remoteMissing(): VcsError {
  return new VcsError('remote-branch-missing', 'That remote branch is no longer available.')
}

/**
 * Resolve one remote-tracking ref to its configured remote and branch name.
 *
 * The short name is ambiguous when a remote name contains slashes, so the
 * configured remotes are matched longest-first and the exact tracking ref must
 * be a real ref, not the symbolic `<remote>/HEAD`.
 */
export async function resolveRemoteBranch(
  git: GitRunner,
  root: string,
  ref: string,
  signal: AbortSignal,
  expectedTip?: string,
): Promise<RemoteBranch> {
  const remotes = await remoteNames(git, root, signal)
  const remote = remotes.find((name) => {
    if (!ref.startsWith(`${name}/`)) return false
    const rest = ref.slice(name.length + 1)
    return rest !== '' && rest !== 'HEAD'
  })
  if (remote === undefined) throw expectedTip === undefined ? remoteMissing() : refStale()
  const branch = ref.slice(remote.length + 1)

  const full = `refs/remotes/${ref}`
  const target = await readBranchRef(git, root, full, signal, expectedTip)
  if (!target?.direct) throw remoteMissing()
  return { remote, branch, full, name: ref, tip: target.sha }
}

/** Classify a failed branch command into one stable error. */
function branchFailure(stderr: string, fallback: string): VcsError {
  if (/already exists/iu.test(stderr)) {
    return new VcsError('branch-exists', 'A branch with that name already exists.', redactDetail(stderr))
  }
  if (/not a valid branch name|invalid branch name/iu.test(stderr)) {
    return new VcsError('branch-invalid', 'That name is not a valid branch name.', redactDetail(stderr))
  }
  return new VcsError('branch-failed', fallback, redactDetail(stderr))
}

function branchInUse(): VcsError {
  return new VcsError('branch-in-use', 'This branch is already checked out in a worktree.')
}

/** %(worktreepath) reports only one checkout, even when a second worktree was added with --force. */
async function checkWorktrees(git: GitRunner, root: string, branch: string, signal: AbortSignal, newName?: string) {
  const { stdout } = await git.ok(['worktree', 'list', '--porcelain', '-z'], { cwd: root, signal })
  const trees = [...parseGitWorktrees(stdout)]
  const here = trees.find(tree => sameRepoPath(tree.path, root))
  if (!here) throw new VcsError('branch-failed', 'The current worktree could not be identified.')
  if (trees.some(tree => (tree !== here && tree.branch === branch) || tree.branch === newName)) throw branchInUse()
  return here
}

/** show-ref misses dangling symbolic refs and names reserved by worktrees with an unborn HEAD. */
export async function requireNewBranchName(git: GitRunner, root: string, name: string, signal: AbortSignal, from?: string): Promise<void> {
  if (name === 'HEAD' || name.startsWith('refs/')) throw new VcsError('branch-invalid', 'Choose a short branch name.')
  await validateBranchName(git, root, name, signal)
  const ref = `refs/heads/${name}`
  const [exists, link, remote, merge] = await Promise.all([
    refExists(git, root, ref, signal),
    git.run(['symbolic-ref', '-q', ref], { cwd: root, signal }),
    configValue(git, root, `branch.${name}.remote`, signal),
    configValue(git, root, `branch.${name}.merge`, signal),
  ])
  if (exists || link.exitCode !== 1 || remote !== null || merge !== null) {
    throw new VcsError('branch-exists', 'This branch name already has a ref or upstream configuration.')
  }
  await requireNoBranchOperation(git, root, name, signal)
  if (from !== undefined) await requireNoBranchOperation(git, root, from, signal)
  await checkWorktrees(git, root, from ?? name, signal, name)
}

/** Rename one local branch, preserving its upstream configuration. */
async function renameGitBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'rename' }>, signal: AbortSignal,
): Promise<{ from: string; branch: string }> {
  const { branch, name } = request
  if (branch !== name) await requireNewBranchName(git, root, name, signal, branch)
  const target = await requireLocalTarget(git, root, request, signal)
  if (branch === name) return { from: branch, branch }
  if (!target.current && target.worktreePath !== '') throw branchInUse()
  const result = await git.run(['branch', '-m', '--', branch, name], { cwd: root, signal })
  if (result.exitCode !== 0) {
    throw branchFailure(result.stderr, 'The branch could not be renamed.')
  }
  return { from: branch, branch: name }
}

/** A rebase or bisect detaches HEAD, so %(worktreepath) alone misses the branch it owns. */
export async function requireNoBranchOperation(git: GitRunner, root: string, branch: string, signal: AbortSignal): Promise<void> {
  const common = await gitCommonDirAt(git, root, signal)
  const unavailable = () => new VcsError('branch-failed', 'Branch usage in the worktrees could not be verified.')
  if (common === null) throw unavailable()
  const { fs } = git.ctx
  const store = await fs.resolve(common, { signal })
  const dirs = [common]
  const linked = join(common, 'worktrees')
  const info = await fs.lstat(linked, undefined, signal)
  if (info !== undefined) {
    if (info.type !== 'directory') throw unavailable()
    for (const entry of await fs.listDir(await fs.resolve(linked, { signal }), signal)) {
      if (entry.type === 'directory') dirs.push(join(linked, entry.name))
    }
  }
  for (const dir of dirs) {
    for (const marker of ['rebase-merge/head-name', 'rebase-apply/head-name', 'rebase-merge/update-refs', 'BISECT_START']) {
      const path = join(dir, marker)
      const state = await fs.lstat(path, undefined, signal)
      if (state === undefined) continue
      const file = await fs.resolve(path, { signal })
      if (state.type !== 'file' || !fs.contains(store, file)) throw unavailable()
      const lines = new TextDecoder().decode(await fs.readBytes(file, signal, 1024 * 1024)).split(/\r?\n/u)
      if (lines.includes(`refs/heads/${branch}`) || (marker === 'BISECT_START' && lines[0] === branch)) {
        throw new VcsError('branch-in-use', 'A worktree operation is using this branch.')
      }
    }
  }
}

/** Compare against the selected mainline, independent of the branch's configured upstream. */
async function requireDeletionBase(git: GitRunner, root: string, base: RefIdentity, signal: AbortSignal): Promise<void> {
  if (base.ref.startsWith('refs/heads/')) {
    await inspectLocalBranch(git, root, base.ref.slice('refs/heads/'.length), signal, base.oid)
  } else if (base.ref.startsWith('refs/remotes/')) {
    await resolveRemoteBranch(git, root, base.ref.slice('refs/remotes/'.length), signal, base.oid)
  } else {
    throw badRequest('Choose a local or remote-tracking branch as the mainline.')
  }
}

/** Force waives only the ancestry check. Both confirmed refs must still match at deletion. */
async function deleteGitBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'delete' }>, signal: AbortSignal,
): Promise<{ branch: string }> {
  const { branch, expectedTip, base } = request
  if (!isFullSha(expectedTip) || typeof base?.ref !== 'string' || !isFullSha(base.oid)) {
    throw badRequest('Deleting a branch requires its tip and the confirmed mainline.')
  }
  const full = `refs/heads/${branch}`
  const checkTarget = async () => {
    const target = await inspectLocalBranch(git, root, branch, signal, expectedTip)
    if (target.current || target.worktreePath !== '') throw branchInUse()
  }
  await checkTarget()
  if (base.ref === full) throw badRequest('Choose a different branch as the mainline.')
  await requireDeletionBase(git, root, base, signal)
  await requireNoBranchOperation(git, root, branch, signal)
  if (request.force !== true) {
    const ancestor = await git.run(['--no-replace-objects', 'merge-base', '--is-ancestor', expectedTip, base.oid], { cwd: root, signal })
    if (ancestor.exitCode === 1) throw new VcsError('branch-unmerged', 'This branch is not fully merged into the selected mainline.')
    if (ancestor.exitCode !== 0) throw branchFailure(ancestor.stderr, 'The branch could not be compared with the mainline.')
  }

  // Checking out the branch during the ancestry walk need not move its tip.
  await checkTarget()
  const result = await git.run(['update-ref', '--no-deref', '--stdin', '-z'], {
    cwd: root, signal, stdin: `verify ${base.ref}\0${base.oid}\0delete ${full}\0${expectedTip}\0`,
  })
  if (result.exitCode !== 0) {
    await checkTarget()
    await requireDeletionBase(git, root, base, signal)
    throw branchFailure(result.stderr, 'The branch could not be deleted.')
  }
  // Like `git branch -d`, remove the local config section after the ref transaction succeeds.
  // A branch without upstream or description usually has no such section.
  if (!await refExists(git, root, full, signal)) {
    await git.run(['config', '--local', '--remove-section', `branch.${branch}`], { cwd: root, signal })
  }
  return { branch }
}

/** Merge the confirmed local or remote-tracking branch into the checked-out branch. */
async function mergeGitBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'merge' | 'merge-remote' }>, signal: AbortSignal,
): Promise<BranchMergeResult> {
  const { branch, expectedTip, expected, strategy = 'default' } = request
  const target = request.action === 'merge'
    ? { full: `refs/heads/${branch}`, tip: (await requireLocalTarget(git, root, request, signal)).sha }
    : await resolveRemoteBranch(git, root, branch, signal, expectedTip)
  const { current, result } = await mergeRevisionIntoCurrent(git, root, {
    targetRef: target.full, targetSha: target.tip, expected, strategy,
  }, signal)
  return { branch, current, result }
}

/** Pull one remote-tracking branch into the checked-out branch: fetch then merge. */
async function pullGitRemoteBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'pull-remote' }>, signal: AbortSignal,
): Promise<BranchMergeResult> {
  const { branch: ref, expected, expectedTip } = request
  const target = await resolveRemoteBranch(git, root, ref, signal, expectedTip)
  await requireExpectedCheckout(git, root, expected, signal)
  const fetched = await git.run(
    ['fetch', '--quiet', '--no-tags', '--no-prune', '--no-recurse-submodules', '--refmap=', target.remote,
      `+refs/heads/${target.branch}:${target.full}`],
    { cwd: root, signal, timeoutMs: REMOTE_TIMEOUT_MS },
  )
  if (fetched.exitCode !== 0) {
    throw new VcsError(
      'remote-failed',
      'The remote branch could not be fetched.',
      redactDetail(fetched.stderr),
    )
  }
  // A pull deliberately advances the tracking ref. Pin the newly fetched value for the merge.
  const updated = await resolveRemoteBranch(git, root, ref, signal)
  const { current, result } = await mergeRevisionIntoCurrent(
    git,
    root,
    { targetRef: target.full, targetSha: updated.tip, expected, strategy: 'default' },
    signal,
  )
  return { branch: target.name, current, result }
}

/** Existing local branch metadata used when fast-forwarding on remote checkout. */
interface LocalBranchState {
  sha: string
  current: boolean
  worktreePath: string
  upstream: string | null
}

/** Read an exact local branch ref, ignoring prefix matches such as `feat/child`. */
export function inspectLocalBranch(
  git: GitRunner, root: string, local: string, signal: AbortSignal, expectedTip: string,
): Promise<LocalBranchState>
export function inspectLocalBranch(
  git: GitRunner, root: string, local: string, signal: AbortSignal, expectedTip?: string,
): Promise<LocalBranchState | null>
export async function inspectLocalBranch(
  git: GitRunner, root: string, local: string, signal: AbortSignal, expectedTip?: string,
): Promise<LocalBranchState | null> {
  const target = await readBranchRef(git, root, `refs/heads/${local}`, signal, expectedTip)
  if (target === null) return null
  if (!target.direct) throw new VcsError('branch-invalid', 'A local branch must point directly to a commit.')
  const { sha, current, worktreePath, upstream } = target
  return { sha, current, worktreePath, upstream: upstreamName(upstream) }
}

async function requireLocalTarget(
  git: GitRunner, root: string, { branch, expectedTip }: GitBranchRequest, signal: AbortSignal,
): Promise<LocalBranchState> {
  const target = await inspectLocalBranch(git, root, branch, signal, expectedTip)
  if (target === null) throw badRequest('That branch is not a local branch of this repository.')
  return target
}

/** Whether the checkout currently has an unfinished merge, rebase, cherry-pick, or revert. */
async function hasBlockingOperation(git: GitRunner, root: string, signal: AbortSignal): Promise<boolean> {
  const heads = await Promise.all([
    commitAt(git, root, 'MERGE_HEAD', signal),
    commitAt(git, root, 'REBASE_HEAD', signal),
    commitAt(git, root, 'CHERRY_PICK_HEAD', signal),
    commitAt(git, root, 'REVERT_HEAD', signal),
  ])
  return heads.some(head => head !== null)
}

/** Classify a failed switch or fast-forward into one stable error. */
export function classifySwitchFailure(stderr: string, detail: string): VcsError {
  if (/already (?:checked out|used by worktree)/iu.test(stderr)) {
    return new VcsError('branch-in-use', 'This branch is already checked out in a worktree.', detail)
  }
  if (/would be overwritten|would lose untracked files|local changes|untracked working tree files|unfinished merge|unmerged/iu.test(stderr)) {
    return new VcsError(
      'switch-blocked',
      'Git refused to check out the branch because local changes would be overwritten.',
      detail,
    )
  }
  if (/already exists/iu.test(stderr)) {
    return new VcsError('branch-exists', 'A branch with that name already exists.', detail)
  }
  if (/not a valid branch name/iu.test(stderr)) {
    return new VcsError('branch-invalid', 'That name is not a valid branch name.', detail)
  }
  return new VcsError('switch-failed', 'The branch could not be checked out.', detail)
}

async function switchBranch(git: GitRunner, root: string, args: string[], signal: AbortSignal): Promise<void> {
  const result = await git.run(['--no-replace-objects', ...SWITCH, '--no-guess', ...args], { cwd: root, signal })
  if (result.exitCode !== 0) throw classifySwitchFailure(result.stderr, redactDetail(result.stderr))
}

/** Verifying HEAD also makes Git refuse a second update through its referent if the receiver just became current. */
function verifyHead(head: string | null): string {
  return head === null ? '' : `verify HEAD\0${head}\0`
}

/** A failed switch can be unwound only while the branch is still idle and at the commit we wrote. */
async function undoFastForward(git: GitRunner, root: string, local: string, before: string, after: string): Promise<void> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  await requireNoBranchOperation(git, root, local, signal)
  const here = await checkWorktrees(git, root, local, signal)
  const state = await inspectLocalBranch(git, root, local, signal, after)
  if (state.current || state.worktreePath !== '') return
  await git.run(['update-ref', '--no-deref', '--stdin', '-z', '-m', 'branch: restore after failed checkout'], {
    cwd: root, signal, stdin: `${verifyHead(here.head)}update refs/heads/${local}\0${before}\0${after}\0`,
  })
}

/** Check out a remote-tracking branch as a new local branch, or fast-forward a confirmed receiver. */
async function checkoutGitRemoteBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'checkout-remote' }>, signal: AbortSignal,
): Promise<{ branch: string; local: string; result?: 'fast-forward' | 'up-to-date'; switched?: boolean }> {
  const { branch, expectedTip, local } = request
  const target = await resolveRemoteBranch(git, root, branch, signal, expectedTip)
  if (!request.fastForward) {
    await requireNewBranchName(git, root, local, signal)
    await readBranchRef(git, root, target.full, signal, target.tip)
    await switchBranch(git, root, ['--track', '-c', local, target.full], signal)
    return { branch, local }
  }

  const { localTip, localCurrent } = request
  if (!isFullSha(localTip) || typeof localCurrent !== 'boolean') {
    throw badRequest('Fast-forwarding requires the local branch tip and checkout state.')
  }
  await validateBranchName(git, root, local, signal)
  const checkReceiver = async (tip: string) => {
    const existing = await inspectLocalBranch(git, root, local, signal, tip)
    if (existing.current !== localCurrent) throw refStale()
    if (!existing.current && existing.worktreePath !== '') throw branchInUse()
  }
  await checkReceiver(localTip)
  const advance = localTip !== target.tip
  if (!advance && localCurrent) return { branch, local, result: 'up-to-date', switched: false }
  const checkout = await checkWorktrees(git, root, local, signal)
  if (advance) {
    const ancestor = await git.run(['--no-replace-objects', 'merge-base', '--is-ancestor', localTip, target.tip], { cwd: root, signal })
    if (ancestor.exitCode === 1) {
      throw new VcsError('branch-not-fast-forward', 'The local branch cannot be fast-forwarded to that remote branch.')
    }
    if (ancestor.exitCode !== 0) {
      throw new VcsError('internal', 'The local branch could not be compared with the remote branch.', redactDetail(ancestor.stderr))
    }
  }
  if (await hasBlockingOperation(git, root, signal)) {
    throw new VcsError('switch-blocked', 'Git refused to check out the branch because another operation is in progress.')
  }

  // Neither a switch to a different branch at the same commit nor another worktree claiming the ref changes its OID.
  const recheck = async (tip: string) => {
    await requireNoBranchOperation(git, root, local, signal)
    const here = await checkWorktrees(git, root, local, signal)
    if (here.branch !== checkout.branch || here.head !== checkout.head) throw refStale()
    await readBranchRef(git, root, target.full, signal, target.tip)
    await checkReceiver(tip)
  }
  await recheck(localTip)
  if (!advance) {
    await switchBranch(git, root, [local], signal)
    return { branch, local, result: 'up-to-date', switched: true }
  }
  if (localCurrent) {
    const merged = await git.run([
      '--no-replace-objects', ...MERGE, '--no-squash', '--commit', '--no-autostash', '--ff-only', target.tip,
    ], { cwd: root, signal })
    if (merged.exitCode !== 0) {
      const detail = redactDetail(merged.stderr)
      if (/not possible to fast-forward/iu.test(merged.stderr)) {
        throw new VcsError('branch-not-fast-forward', 'The local branch cannot be fast-forwarded to that remote branch.', detail)
      }
      throw classifySwitchFailure(merged.stderr, detail)
    }
    return { branch, local, result: 'fast-forward', switched: false }
  }

  // switch -C can recreate a deleted receiver or reset one that moved after our ancestry walk.
  // Compare both refs in one transaction, then switch without guessing or changing its upstream.
  const updated = await git.run(['update-ref', '--no-deref', '--stdin', '-z', '-m', `branch: fast-forward to ${target.name}`], {
    cwd: root, signal,
    stdin: `${verifyHead(checkout.head)}verify ${target.full}\0${target.tip}\0update refs/heads/${local}\0${target.tip}\0${localTip}\0`,
  })
  if (updated.exitCode !== 0) {
    await recheck(localTip)
    throw classifySwitchFailure(updated.stderr, redactDetail(updated.stderr))
  }
  try {
    await recheck(target.tip)
    await switchBranch(git, root, [local], signal)
  } catch (error) {
    await undoFastForward(git, root, local, localTip, target.tip).catch(() => undefined)
    throw error
  }
  return { branch, local, result: 'fast-forward', switched: true }
}

/** Delete one remote-tracking branch on its remote and prune its tracking ref. */
async function deleteGitRemoteBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'delete-remote' }>, signal: AbortSignal,
): Promise<{ branch: string }> {
  const confirmed = async () => {
    const target = await resolveRemoteBranch(git, root, request.branch, signal)
    if (target.remote !== request.remote || target.tip !== request.expectedTip) {
      throw new VcsError('remote-branch-stale', 'The tracking ref no longer matches the confirmed branch.')
    }
    return target
  }
  const target = await confirmed()
  // An implicit lease would silently accept a newer value fetched after the dialog opened.
  const ref = `refs/heads/${target.branch}`
  await runPorcelainPush(git, root, {
    remote: target.remote,
    args: [`--force-with-lease=${ref}:${request.expectedTip}`, '--delete', ref],
    recheck: async () => { await confirmed() },
    errorMessage: 'The remote did not accept the deletion.',
  }, signal)
  // Git usually prunes the tracking ref itself. Never remove a different value here.
  await git.run(['update-ref', '--no-deref', '-d', target.full, request.expectedTip], { cwd: root, signal })
  return { branch: target.name }
}

/** Rebase the checked-out branch onto another local branch. */
async function rebaseGitBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'rebase' }>, signal: AbortSignal,
): Promise<{ branch: string; current: string }> {
  const { branch, expected } = request
  const { sha } = await requireLocalTarget(git, root, request, signal)
  const { current } = await rebaseCurrentOntoRevision(
    git,
    root,
    { targetArg: sha, targetSha: sha, allowSelfBranch: branch, expected },
    signal,
  )
  return { branch, current }
}

/** Push one local branch to its configured upstream without fetching or fast-forwarding. */
async function pushGitBranch(
  git: GitRunner, root: string, request: Extract<GitBranchRequest, { action: 'push' }>, signal: AbortSignal,
): Promise<{ branch: string; upstream: string; pushed: boolean }> {
  const { branch } = request
  const { sha } = await requireLocalTarget(git, root, request, signal)

  // The configured destination can change without either branch tip moving.
  const readTarget = async (expected?: string) => {
    const { remote, merge } = await readBranchUpstream(git, root, branch, signal, {
      missingMessage: 'This branch has no upstream to push to.',
    }).catch(error => {
      if (expected !== undefined && error instanceof VcsError && error.code === 'no-upstream') throw refStale()
      throw error
    })
    const upstream = `${remote}/${merge.slice('refs/heads/'.length)}`
    if (expected !== undefined && upstream !== expected) throw refStale()
    if (request.expectedUpstream !== undefined) {
      // A displayed team/fork/x can describe either remote team or remote team/fork.
      const matches = (await remoteNames(git, root, signal)).filter(name => upstream.startsWith(`${name}/`))
      if (matches.length !== 1 || matches[0] !== remote) {
        throw new VcsError('remote-unsafe', 'The confirmed upstream does not identify exactly one remote.')
      }
    }
    return { remote, merge, upstream }
  }
  const { remote, merge, upstream } = await readTarget(request.expectedUpstream)
  const { pushed } = await runPorcelainPush(git, root, {
    remote,
    // A plain hexadecimal source can select a local ref whose name happens to be that ID.
    args: [`${sha}^{commit}:${merge}`],
    recheck: async () => {
      await inspectLocalBranch(git, root, branch, signal, sha)
      const latest = await readTarget(upstream)
      if (remote !== latest.remote || merge !== latest.merge) throw refStale()
    },
  }, signal)
  return { branch, upstream, pushed }
}

/** Dispatch one validated local or remote branch action. */
export function runGitBranchOp(
  git: GitRunner,
  root: string,
  request: GitBranchRequest,
  signal: AbortSignal,
): Promise<GitBranchOpResult> {
  switch (request.action) {
    case 'rename': return renameGitBranch(git, root, request, signal)
    case 'delete': return deleteGitBranch(git, root, request, signal)
    case 'merge':
    case 'merge-remote': return mergeGitBranch(git, root, request, signal)
    case 'rebase': return rebaseGitBranch(git, root, request, signal)
    case 'checkout-remote': return checkoutGitRemoteBranch(git, root, request, signal)
    case 'delete-remote': return deleteGitRemoteBranch(git, root, request, signal)
    case 'pull-remote': return pullGitRemoteBranch(git, root, request, signal)
    case 'push': return pushGitBranch(git, root, request, signal)
  }
}

/** Publish a confirmed branch or update one local branch without moving an unrelated checkout. */
import { VcsError } from '../core/errors.js'
import type { BranchManagementRequest, BranchManagementResult } from '../core/refs.js'
import { classifySwitchFailure, inspectLocalBranch, requireNewBranchName, requireNoBranchOperation, resolveRemoteBranch } from './branch-ops.js'
import { SWITCH } from './checkout-safety.js'
import type { GitRunner } from './git.js'
import { matchesUpstream, redactDetail, runPorcelainPush, UNSAFE_NAME } from './git-utils.js'
import { refStale, validateBranchName } from './ref-utils.js'

type RemoteBranch = Awaited<ReturnType<typeof resolveRemoteBranch>>
type LocalRequest = Extract<BranchManagementRequest, { action: 'push-to' | 'set-upstream' }>
type TrackingRequest = Extract<BranchManagementRequest, { action: 'fast-forward' | 'create-local' }>

function branchInUse(): VcsError {
  return new VcsError('branch-in-use', 'This branch is already checked out in a worktree.')
}

function checkShortName(name: string): void {
  if (name === 'HEAD' || name.startsWith('refs/') || UNSAFE_NAME.test(name)) {
    throw new VcsError('branch-invalid', 'Choose a short branch name.')
  }
}

async function requireIdleBranch(
  git: GitRunner, root: string, branch: string, tip: string, signal: AbortSignal,
): Promise<void> {
  const [local] = await Promise.all([
    inspectLocalBranch(git, root, branch, signal, tip),
    requireNoBranchOperation(git, root, branch, signal),
  ])
  if (local.current || local.worktreePath !== '') throw branchInUse()
}

/** Confirm the old upstream by name, even when its remote-tracking ref has disappeared. */
async function checkLocal(
  git: GitRunner, root: string, { branch, expectedTip, expectedUpstream }: LocalRequest, signal: AbortSignal,
): Promise<void> {
  const local = await inspectLocalBranch(git, root, branch, signal, expectedTip)
  if (local.upstream !== expectedUpstream) throw refStale()
}

/** Git owns both config keys. An explicit setting must not also opt the branch into rebasing. */
async function writeUpstream(
  git: GitRunner, root: string, branch: string, target: RemoteBranch | null, signal: AbortSignal,
): Promise<void> {
  if (target !== null && !await matchesUpstream(git, root, target.remote, target.branch, signal)) {
    throw new VcsError('upstream-failed', 'The remote configuration does not map to the selected upstream.')
  }
  const option = target === null ? '--unset-upstream' : `--set-upstream-to=${target.full}`
  const result = await git.run(['-c', 'branch.autoSetupRebase=never', 'branch', option, '--', branch], { cwd: root, signal })
  if (result.exitCode !== 0) {
    throw new VcsError('upstream-failed', 'The branch upstream could not be changed.', redactDetail(result.stderr))
  }
}

async function manageLocal(
  git: GitRunner, root: string, request: LocalRequest, signal: AbortSignal,
): Promise<BranchManagementResult> {
  const { branch, expectedTip, expectedUpstream } = request
  if (request.action === 'set-upstream') {
    const { upstream } = request
    const target = upstream === null ? null : await resolveRemoteBranch(git, root, upstream, signal)
    await checkLocal(git, root, request, signal)
    if (target !== null || expectedUpstream !== null) await writeUpstream(git, root, branch, target, signal)
    return { branch, upstream }
  }

  const { remote, destination, setUpstream } = request
  checkShortName(destination)
  await validateBranchName(git, root, destination, signal)
  await checkLocal(git, root, request, signal)
  // A ref named like an object ID must not change which commit a push sends.
  const { pushed } = await runPorcelainPush(git, root, {
    remote, args: [`${expectedTip}^{commit}:refs/heads/${destination}`],
    recheck: () => checkLocal(git, root, request, signal),
  }, signal)
  if (!setUpstream) return { branch, pushed, upstream: expectedUpstream }

  const upstream = `${remote}/${destination}`
  try {
    // The network round trip may have outlived the local confirmation. Never overwrite a newer choice.
    const target = await resolveRemoteBranch(git, root, upstream, signal, expectedTip)
    if (target.remote !== remote) throw refStale()
    await checkLocal(git, root, request, signal)
    await writeUpstream(git, root, branch, target, signal)
    return { branch, pushed, upstream }
  } catch {
    // Retrying the push would misrepresent the write that already succeeded.
    return { branch, pushed, result: 'upstream-failed' }
  }
}

/** Verify both raw values in the transaction that advances or creates the local ref. */
async function updateLocal(
  git: GitRunner, root: string, target: RemoteBranch, request: TrackingRequest, signal: AbortSignal,
): Promise<void> {
  const full = `refs/heads/${request.local}`
  const write = request.action === 'create-local'
    ? `create ${full}\0${target.tip}\0`
    : `update ${full}\0${target.tip}\0${request.localTip}\0`
  const result = await git.run(['update-ref', '--no-deref', '--stdin', '-z', '-m', `branch: ${target.name}`], {
    cwd: root, signal, stdin: `verify ${target.full}\0${target.tip}\0${write}`,
  })
  if (result.exitCode !== 0) {
    await resolveRemoteBranch(git, root, target.name, signal, target.tip)
    const local = await inspectLocalBranch(git, root, request.local, signal)
    if (request.action === 'create-local' ? local !== null : local?.sha !== request.localTip) throw refStale()
    throw new VcsError('branch-failed', 'The local branch could not be updated.', redactDetail(result.stderr))
  }
}

/** A failed switch can be unwound only while the new branch is still idle and unchanged. */
async function undoCreation(
  git: GitRunner, root: string, branch: string, target: RemoteBranch, signal: AbortSignal,
): Promise<void> {
  const local = await inspectLocalBranch(git, root, branch, signal, target.tip)
  if (local.current || local.worktreePath !== '') return
  await requireNoBranchOperation(git, root, branch, signal)
  if (local.upstream !== null) {
    if (local.upstream !== target.name) return
    await writeUpstream(git, root, branch, null, signal)
  }
  await git.run(['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, target.tip], { cwd: root, signal })
}

async function createLocal(
  git: GitRunner, root: string, target: RemoteBranch,
  request: Extract<TrackingRequest, { action: 'create-local' }>, signal: AbortSignal,
): Promise<BranchManagementResult> {
  const { local, track, checkout } = request
  await requireNewBranchName(git, root, local, signal)
  await updateLocal(git, root, target, request, signal)
  try {
    if (track) await writeUpstream(git, root, local, target, signal)
    if (checkout) {
      await inspectLocalBranch(git, root, local, signal, target.tip)
      const result = await git.run([...SWITCH, '--no-guess', local], { cwd: root, signal })
      if (result.exitCode !== 0) throw classifySwitchFailure(result.stderr, redactDetail(result.stderr))
    }
  } catch (error) {
    await undoCreation(git, root, local, target, signal).catch(() => undefined)
    throw error
  }
  return { branch: local, upstream: track ? target.name : null, switched: checkout }
}

/** The caller holds the repository write lock and has already decoded the action's fields. */
export async function runGitBranchManagement(
  git: GitRunner, root: string, request: BranchManagementRequest, signal: AbortSignal,
): Promise<BranchManagementResult> {
  if (request.action === 'push-to' || request.action === 'set-upstream') return manageLocal(git, root, request, signal)
  const target = await resolveRemoteBranch(git, root, request.branch, signal, request.expectedTip)
  if (request.action === 'create-local') return createLocal(git, root, target, request, signal)

  const { local: branch, localTip } = request
  await requireIdleBranch(git, root, branch, localTip, signal)
  if (localTip === target.tip) return { branch, result: 'up-to-date' }
  const ancestor = await git.run(['--no-replace-objects', 'merge-base', '--is-ancestor', localTip, target.tip], { cwd: root, signal })
  if (ancestor.exitCode === 1) throw new VcsError('branch-not-fast-forward', 'This branch cannot be fast-forwarded.')
  if (ancestor.exitCode !== 0) throw new VcsError('branch-failed', 'The two branches could not be compared.')
  // A checkout during the ancestry walk changes no OID and would pass the ref transaction alone.
  await requireIdleBranch(git, root, branch, localTip, signal)
  await updateLocal(git, root, target, request, signal)
  return { branch, result: 'fast-forward' }
}

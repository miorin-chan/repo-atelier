/** Inspect immutable Git commits and recover them without touching the checkout. */
import { badRequest, notFound, outputTooLarge, VcsError } from '../core/errors.js'
import type {
  OperationCommit, OperationDetail, OperationView, RecoveryImpact, RecoveryQuery, RecoveryResult, RecoveryWrite,
} from '../core/operations.js'
import { branchInUse, requireNewBranchName, requireNoBranchOperation } from './branch-ops.js'
import type { GitRunner } from './git.js'
import { digest, requireBranchPaths, selectedEntry, type GitEntry } from './git-operations-log.js'
import { UNSAFE_NAME } from './git-utils.js'
import { isFullSha, sameRepoPath } from './paths.js'
import { readBranchRef, refStale, requireLocalBranch } from './ref-utils.js'
import { parseGitWorktrees } from './worktrees.js'
import type { WorktreeChange } from './worktree-ops.js'

export { gitOperations } from './git-operations-log.js'

const LOCAL = 'refs/heads/'
const LOCAL_OBJECTS = { GIT_NO_LAZY_FETCH: '1' }
const DIFF = ['--no-replace-objects', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short']
const LOG = ['--no-replace-objects', 'log', '--no-show-signature', '--no-color', '--no-notes', '--no-patch', '--format=%H%x00%P%x00%s']

function selectedCommit(entry: GitEntry, side: 'before' | 'after'): string {
  if (side !== 'before' && side !== 'after') throw badRequest('Choose a side of this Git operation.')
  const sha = entry[side]
  if (!sha) throw notFound('The selected reflog entry has no verifiable commit on this side.')
  return sha
}

async function commitsAt(git: GitRunner, root: string, args: string[], signal: AbortSignal): Promise<OperationCommit[]> {
  const result = await git.run([...LOG, ...args, '--'], { cwd: root, signal, env: LOCAL_OBJECTS })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0) throw notFound('This Git history is no longer available locally.')
  return result.stdout.split('\n').slice(0, -1).map(row => {
    const [sha, parentIds, subject, ...extra] = row.split('\0')
    const parents = parentIds ? parentIds.split(' ') : []
    if (!isFullSha(sha) || !parents.every(isFullSha) || subject === undefined || extra.length) throw refStale()
    return { sha, parents, subject }
  })
}

/** Do not peel a tag, accept a replacement, or let a missing object resolve
 * to a similarly named ref. This check also obtains the subjects for display. */
async function endpoints(git: GitRunner, root: string, from: string | null, to: string, signal: AbortSignal) {
  const ids = !from || from === to ? [to] : [from, to]
  const commits = await commitsAt(git, root, ['--no-walk=unsorted', ...ids], signal)
  if (ids.length !== commits.length || ids.some((sha, i) => sha !== commits[i].sha)) throw refStale()
  return commits
}

export async function gitOperationDetail(
  git: GitRunner, root: string, input: OperationView, signal: AbortSignal,
): Promise<OperationDetail> {
  const { entry } = await selectedEntry(git, root, input, signal)
  const { view, skip, limit } = input
  if (view === 'before' || view === 'after') {
    const to = selectedCommit(entry, view)
    const commits = await commitsAt(git, root, ['--topo-order', `--skip=${skip}`, `--max-count=${limit + 1}`, to], signal)
    if (!skip && commits[0]?.sha !== to) throw refStale()
    const truncated = commits.length > limit && skip + limit > 100_000
    const next = commits.length > limit && !truncated ? skip + limit : null
    return { from: null, to, diff: '', commits: commits.slice(0, limit), next, truncated }
  }
  let from = entry.before
  let to = entry.after
  if (view === 'compareBefore' || view === 'compareAfter') {
    from = selectedCommit(entry, view === 'compareBefore' ? 'before' : 'after')
    const head = await git.run(['--no-replace-objects', 'rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, signal, env: LOCAL_OBJECTS })
    to = head.stdout.trim()
    if (head.exitCode !== 0 || head.lossy || !isFullSha(to)) throw notFound('HEAD has no current commit.')
  } else if (view !== 'diff') throw badRequest('Choose a Git history view.')
  const commits = await endpoints(git, root, from, to, signal)
  if (!from || from === to) return { from, to, diff: '', commits, next: null, truncated: false }
  const result = await git.run([...DIFF, from, to, '--'], { cwd: root, signal, env: LOCAL_OBJECTS })
  if (result.exitCode !== 0) throw notFound('These Git trees could not be compared locally.')
  return { from, to, diff: result.stdout, commits, next: null, truncated: result.lossy }
}

/** Include unborn and linked checkouts, even registrations that would be
 * filtered out of the browsing UI. A rebase or bisect can also own a branch. */
async function branchState(git: GitRunner, root: string, name: string, create: boolean, signal: AbortSignal) {
  if (create) await requireNewBranchName(git, root, name, signal)
  else await requireNoBranchOperation(git, root, name, signal)
  const [target, listed] = await Promise.all([
    create ? null : requireLocalBranch(git, root, name, signal),
    git.ok(['worktree', 'list', '--porcelain', '-z'], { cwd: root, signal }),
  ])
  const trees = [...parseGitWorktrees(listed.stdout)]
  const here = trees.find(tree => sameRepoPath(tree.path, root))
  if (!here || listed.stdout.includes('\ufffd')) throw refStale()
  if (target?.current || target?.worktreePath || trees.some(tree => tree.branch === name)) throw branchInUse()
  return { from: target?.sha ?? null, checkout: [here.branch, here.head] }
}

async function recoveryPlan(
  git: GitRunner, root: string, input: RecoveryQuery, signal: AbortSignal,
) {
  const { action } = input
  if (action !== 'branch' && action !== 'moveBranch') throw badRequest('Choose a Git recovery action.')
  const { entry, store } = await selectedEntry(git, root, input, signal)
  const to = selectedCommit(entry, input.side)
  if (action === 'moveBranch' && !entry.ref.startsWith(LOCAL)) throw badRequest('Only a local branch can be moved.')
  const name = action === 'branch' ? input.name : entry.ref.slice(LOCAL.length)
  if (!name || UNSAFE_NAME.test(name) || /[\ud800-\udfff\ufffd]/u.test(name)) {
    throw new VcsError('branch-invalid', 'Choose a valid branch name.')
  }
  await requireBranchPaths(store, name, signal)
  const { from, checkout } = await branchState(git, root, name, action === 'branch', signal)
  if (from === to) throw badRequest('This branch already points to the selected commit.')
  const commits = await endpoints(git, root, from, to, signal)
  const diff = from === null ? `${to} ${commits[0].subject}` : (await git.ok(
    [...DIFF, '--stat', from, to, '--'], { cwd: root, signal, env: LOCAL_OBJECTS },
  )).stdout
  const fingerprint = digest(root, entry.id, action, input.side, name, JSON.stringify({ from, to, checkout, diff }))
  const impact: RecoveryImpact = { action, name, from, to, diff, fingerprint }
  return { impact, checkout }
}

export async function previewGitRecovery(
  git: GitRunner, root: string, input: RecoveryQuery, signal: AbortSignal,
): Promise<RecoveryImpact> {
  return (await recoveryPlan(git, root, input, signal)).impact
}

export async function runGitRecovery(
  git: GitRunner, root: string, input: RecoveryWrite, signal: AbortSignal, changed: WorktreeChange,
): Promise<RecoveryResult> {
  const { impact, checkout } = await recoveryPlan(git, root, input, signal)
  const { action, name, from, to, fingerprint } = impact
  if (input.fingerprint !== fingerprint) throw refStale()
  // The diff walk can take a while. Check both selector and checkout again
  // immediately before the compare-and-swap. Never follow a new symref.
  const [{ store }, current] = await Promise.all([
    selectedEntry(git, root, input, signal), branchState(git, root, name, from === null, signal),
  ])
  if (current.from !== from || checkout.some((value, i) => current.checkout[i] !== value)) throw refStale()
  await requireBranchPaths(store, name, signal)
  signal.throwIfAborted()
  changed()
  const result = await git.run(['--no-replace-objects', 'update-ref', '--no-deref', '--create-reflog', '-m',
    'Repo Atelier: recover from reflog', `${LOCAL}${name}`, to, from ?? '0'.repeat(to.length)], { cwd: root, signal, env: LOCAL_OBJECTS })
  const actual = await readBranchRef(git, root, `${LOCAL}${name}`, signal)
  if (result.exitCode !== 0 && (actual?.sha ?? null) !== from && actual?.sha !== to) throw refStale()
  if (result.exitCode !== 0 || result.lossy || !actual?.direct || actual.sha !== to) {
    throw new VcsError('branch-failed', 'The branch update could not be confirmed. Refresh before continuing.')
  }
  return { action, name, to }
}

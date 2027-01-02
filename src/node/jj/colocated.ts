/** Native jj checkouts can reset Git's index even when the working files stay put. */
import { join } from 'node:path'
import { VcsError } from '../../core/errors.js'
import { GitRunner } from '../git/runner.js'
import { gitDirectory } from '../git/utils.js'
import { gitWorktreeRegistrations, requireIdleGitWorktree } from '../git/worktree-ops.js'
import type { JujutsuRunner } from './runner.js'
import { unavailable } from './inspect.js'
import { jjCommonDirAt, readJjPointerTarget } from './worktrees.js'
import { sameRepoPath } from '../paths.js'
import { gitCommonDirAt } from '../git/worktrees.js'

export function gitIndexDirty() {
  return new VcsError('worktree-dirty', 'Preserve staged changes and finish any pending Git operation before continuing.')
}

/** Check the selected checkout, including linked worktrees with their own index. */
export async function checkColocatedGit(runner: JujutsuRunner, root: string, signal: AbortSignal, parent: string,
  changing: readonly string[]): Promise<GitRunner | null> {
  const { ctx } = runner
  if (!await ctx.fs.lstat(join(root, '.git'), undefined, signal)) return null
  const git = runner.localGit ?? new GitRunner(ctx)
  const [dir, common, store] = await Promise.all([
    gitDirectory(ctx, git, root, signal), gitCommonDirAt(git, root, signal), jjCommonDirAt(ctx, root, signal),
  ])
  if (!dir || !common || !store || !parent) throw unavailable()
  const backing = await readJjPointerTarget(ctx, join(store, 'store'), 'git_target', signal)
  if (!backing || !sameRepoPath(backing, common)) throw unavailable()
  await requireIdleGitWorktree(ctx, dir, signal)
  const trees = await gitWorktreeRegistrations(git, root, signal)
  const here = trees.find(tree => sameRepoPath(tree.path, root))
  if (!here || (here.head ?? '0'.repeat(parent.length)) !== parent) {
    throw new VcsError('worktree-dirty', 'The Git checkout does not match the Jujutsu workspace.')
  }
  if (trees.some(tree => tree.branch && changing.includes(tree.branch))) throw unavailable()
  // Check the whole index, including paths outside the split. Neither the jj
  // operation id nor the working tree reveals a version staged only in Git.
  // jj itself records intent-to-add entries for new files. They have no staged contents.
  const staged = await git.run(['diff', '--cached', '--quiet', '--no-ext-diff', '--ignore-submodules=none',
    '--ita-invisible-in-index', '--'], { cwd: root, signal })
  if (staged.exitCode !== 0 || staged.lossy || await ctx.fs.lstat(join(dir, 'index.lock'), undefined, signal)) throw gitIndexDirty()
  return git
}

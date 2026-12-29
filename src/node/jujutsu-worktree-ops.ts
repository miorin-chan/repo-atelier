import { basename, join } from 'node:path'

import type { AtelierHost } from './host.js'

import { badRequest, outputTooLarge, SharedChangeError, VcsError } from '../core/errors.js'
import { requireNoRetainedFiles } from './file-trash.js'
import { GitRunner } from './git.js'
import { gitDirectory, redactDetail } from './git-utils.js'
import { gitWorktreeRegistrations, requireNoPrivateGitRefs } from './git-worktree-ops.js'
import { checkout, guardCheckout } from './jj-checkout.js'
import { currentJjOperation } from './jj-operations.js'
import { readState, staleChange, uncertain } from './jj-state.js'
import type { JujutsuRunner } from './jujutsu.js'
import { unavailable } from './jujutsu-inspect.js'
import { hasGitMarker, jjCommonDirAt, readWorkspaces, WORKSPACE_LIST } from './jujutsu-worktrees.js'
import type { JjWorkspaceRecord } from './jujutsu-worktrees.js'
import { isFullSha, sameRepoPath } from './paths.js'
import { checkWorktreeFiles, runWorktreeMutation } from './worktree-ops.js'
import type { RecheckTarget, WorktreeChange, WorktreeCreate } from './worktree-ops.js'
import type { Worktree } from './worktrees.js'

const JJ_METADATA = new Set(['.jj'])
const COLOCATED_METADATA = new Set(['.git', '.jj'])

async function registrations(runner: JujutsuRunner, cwd: string, signal: AbortSignal, paths = true): Promise<JjWorkspaceRecord[]> {
  const list = await readWorkspaces(runner, cwd, paths ? WORKSPACE_LIST : undefined, signal)
  if (list === null) throw new VcsError('worktree-failed', 'Jujutsu workspace registrations could not be read.')
  return list
}

export async function supportsJjWorkspaceRemove(runner: JujutsuRunner, cwd: string, signal: AbortSignal): Promise<boolean> {
  const help = await runner.run(['--ignore-working-copy', 'workspace', 'remove', '-h'], { cwd, signal })
  return help.exitCode === 0 && !help.lossy && /^Usage: jj workspace remove /mu.test(help.stdout)
}

// add and remove require a writable source checkout. forget can unlink the
// target without importing, snapshotting or updating the source Git index.
async function workspaceSource(runner: JujutsuRunner, root: string, signal: AbortSignal, action: 'add' | 'remove' | 'forget') {
  const op = await currentJjOperation(runner, root, signal)
  const source = await hasGitMarker(runner.ctx, root, signal) ? await readState(runner, root, signal, op) : null
  const args = ['--at-op=@', '--config', 'snapshot.auto-update-stale=false']
  if (source && action === 'forget') {
    args.unshift('--ignore-working-copy')
    await checkout(runner, root, signal, source)
  } else if (source) {
    if (source.impact.affectedWorkspaces.length) throw new SharedChangeError(source.impact.affectedWorkspaces)
    if (source.impact.immutable) throw unavailable()
  }
  const guard = source && action !== 'forget'
    ? await guardCheckout(runner, root, signal, source) : null
  if (guard && !guard.colocated) throw staleChange()
  async function prepare(recheck: RecheckTarget, changed: WorktreeChange) {
    if (guard) {
      await recheck()
      await guard.snapshot(changed)
    }
    await recheck()
  }
  async function recheckSource() {
    if (guard) return guard.recheck()
    if (source) await checkout(runner, root, signal, source)
    if (await hasGitMarker(runner.ctx, root, signal) !== !!source || await currentJjOperation(runner, root, signal) !== op) throw staleChange()
  }
  async function verify(name: string) {
    if (!source) return
    const after = await readState(runner, root, signal)
    if (after.impact.workspace !== source.impact.workspace || !await hasGitMarker(runner.ctx, root, signal)) throw uncertain()
    for (const [workspace, head] of source.heads) {
      if (workspace !== name && after.heads.get(workspace) !== head) throw uncertain()
    }
    if (guard) await guard.verify(after.op)
    else await checkout(runner, root, signal, after)
  }
  return { op, args, prepare, recheckSource, verify }
}

async function workspaceTarget(runner: JujutsuRunner, path: string, signal: AbortSignal, op: string, name: string, parent?: string) {
  const view = await readState(runner, path, signal, op)
  if (view.impact.workspace !== name || parent && (view.parents.length !== 1 || view.parents[0] !== parent)) throw staleChange()
  return guardCheckout(runner, path, signal, view)
}

// Once the native command was dispatched, a failed read is not a clean rejection.
async function verifyMutation(read: () => Promise<'ok' | 'partial' | 'failed'>) {
  try { return await read() } catch { throw uncertain() }
}

export async function createJjWorkspace(
  ctx: AtelierHost, runner: JujutsuRunner, root: string, common: string, request: WorktreeCreate, signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange,
): Promise<void> {
  if (request.mode !== undefined) throw badRequest('Jujutsu workspaces take a parent revision instead of a Git checkout mode.')
  const { path, revision, name = basename(path) } = request
  const source = await workspaceSource(runner, root, signal, 'add')
  const list = await registrations(runner, root, signal, false)
  if (list.some(entry => entry.name === name)) throw new VcsError('worktree-exists', 'A Jujutsu workspace with that name already exists.')
  let parent: string | undefined
  if (revision !== undefined) {
    const result = await runner.run(['--ignore-working-copy', `--at-op=${source.op}`, 'log', '--no-graph', `--revisions=${revision}`, '-T', 'commit_id ++ "\\n"'], { cwd: root, signal })
    parent = result.stdout.trim()
    if (result.exitCode !== 0 || result.lossy || !isFullSha(parent)) {
      throw new VcsError('worktree-revision-invalid', 'The workspace parent must resolve to one commit.')
    }
  }
  const args = ['workspace', 'add', `--name=${name}`, ...(parent === undefined ? [] : [`--revision=${parent}`]), '--', path]
  await runWorktreeMutation({
    recheck: async () => {
      await source.prepare(recheck, changed)
      await source.recheckSource()
    },
    absent: { ctx, path },
    changed,
    run: () => runner.run([...source.args, ...args], { cwd: root, signal }),
    verify: result => verifyMutation(async () => {
      await source.verify(name)
      const after = await registrations(runner, root, signal, false)
      const exists = await ctx.fs.lstat(path, undefined, signal) !== undefined
      const created = after.some(entry => entry.name === name)
      const createdDir = exists ? await jjCommonDirAt(ctx, path, signal) : null
      if (result?.exitCode === 0 && created && createdDir !== null && sameRepoPath(createdDir, common)) {
        if (await hasGitMarker(ctx, path, signal)) {
          const op = await currentJjOperation(runner, root, signal)
          const target = await workspaceTarget(runner, path, signal, op, name, parent)
          if (!target.colocated || await currentJjOperation(runner, root, signal) !== op) throw uncertain()
        }
        // Old CLI versions can confirm the named registration and store without reporting paths.
        const catalog = await readWorkspaces(runner, root, WORKSPACE_LIST, signal)
        if (catalog === null || catalog.some(entry => entry.name === name && entry.path !== null && sameRepoPath(entry.path, path))) return 'ok'
      }
      return exists || created ? 'partial' : 'failed'
    }),
    partialMessage: 'Jujutsu left a directory or workspace registration after creation failed.',
    failedMessage: 'Jujutsu could not create the workspace.',
  }, signal)
}

/** Native forget and remove both unlink the Git worktree when colocated. */
async function checkColocatedWorkspace(ctx: AtelierHost, tree: Worktree, signal: AbortSignal): Promise<string | null> {
  const marker = await ctx.fs.lstat(join(tree.path, '.git'), undefined, signal)
  if (marker === undefined) return null
  const git = new GitRunner(ctx)
  if (marker.type !== 'file' || await git.resolve(signal) === null) {
    throw new VcsError('worktree-protected', 'This workspace contains Git metadata from another repository.')
  }
  const list = await gitWorktreeRegistrations(git, tree.path, signal)
  const checkout = list.find(entry => sameRepoPath(entry.path, tree.path) && !entry.prunable)
  const gitDir = await gitDirectory(ctx, git, tree.path, signal)
  if (checkout === undefined || checkout.primary || gitDir === null || list.some(entry => entry.prunable)) {
    throw new VcsError('worktree-protected', 'The colocated worktree cannot be safely unlinked from Git.')
  }
  if (checkout.locked) throw new VcsError('worktree-locked', 'Unlock the colocated Git worktree before continuing.')
  const opts = { cwd: tree.path, signal }
  const [links] = await Promise.all([
    git.run(['ls-files', '--stage', '-z'], opts),
    requireNoPrivateGitRefs(git, tree.path, signal),
  ])
  if (links.exitCode !== 0 || links.lossy) throw unavailable()
  if (links.stdout.split('\0').some(entry => entry.startsWith('160000 '))) {
    throw new VcsError('worktree-protected', 'The colocated Git worktree contains a submodule.')
  }
  // guardCheckout verifies the shared Git directory, HEAD against the
  // recorded first parent, in-progress operations and the entire index.
  return gitDir
}

async function requireSnapshottedFiles(ctx: AtelierHost, runner: JujutsuRunner, cwd: string, colocated: boolean, signal: AbortSignal): Promise<void> {
  const readOnly = ['--ignore-working-copy', '--at-op=@']
  const options = { cwd, signal }
  const [files, sparse] = await Promise.all([
    runner.run([...readOnly, 'file', 'list', '-T', 'json(path) ++ "\\n"'], options),
    runner.run([...readOnly, 'sparse', 'list'], options),
  ])
  if (files.lossy) throw outputTooLarge()
  if (files.exitCode !== 0) throw new VcsError('worktree-failed', 'Jujutsu could not read the workspace snapshot.', redactDetail(files.stderr))
  if (sparse.exitCode !== 0 || sparse.lossy || sparse.stdout.trim() !== '.') {
    throw new VcsError('worktree-unsupported', 'Use Forget for a workspace with sparse checkout patterns.')
  }
  const tracked = new Set<unknown>(files.stdout.split('\n').filter(line => line !== '').map(line => JSON.parse(line)))
  await checkWorktreeFiles(ctx, cwd, colocated ? COLOCATED_METADATA : JJ_METADATA, path => {
    if (path.includes('\ufffd') || !tracked.has(path)) {
      throw new VcsError('worktree-dirty', 'This workspace contains ignored or unsnapshotted files. Preserve those files or forget the workspace instead.')
    }
  }, signal)
}

export async function deleteJjWorkspace(
  ctx: AtelierHost, runner: JujutsuRunner, root: string, common: string, tree: Worktree, action: 'remove' | 'forget',
  signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange,
): Promise<void> {
  const [jjDirectory, repoLink] = await Promise.all([
    ctx.fs.lstat(join(tree.path, '.jj'), undefined, signal),
    ctx.fs.lstat(join(tree.path, '.jj', 'repo'), undefined, signal),
  ])
  if (tree.name === undefined || jjDirectory?.type !== 'directory' || repoLink?.type !== 'file') {
    throw new VcsError('worktree-protected', 'The linked workspace metadata could not be verified.')
  }
  const workspaceName = tree.name
  if (action === 'remove' && !await supportsJjWorkspaceRemove(runner, root, signal)) {
    throw new VcsError('worktree-unsupported', 'This Jujutsu version can forget workspaces but cannot remove them.')
  }
  const source = await workspaceSource(runner, root, signal, action)
  const target = await workspaceTarget(runner, tree.path, signal, source.op, workspaceName)
  const gitDir = await checkColocatedWorkspace(ctx, tree, signal)
  if (target.colocated !== (gitDir !== null)) throw staleChange()
  if (action === 'remove') await requireSnapshottedFiles(ctx, runner, tree.path, gitDir !== null, signal)
  await runWorktreeMutation({
    recheck: async () => {
      await source.prepare(recheck, changed)
      if (await jjCommonDirAt(ctx, tree.path, signal) !== common || await checkColocatedWorkspace(ctx, tree, signal) !== gitDir) throw staleChange()
      if (action === 'remove') {
        await requireSnapshottedFiles(ctx, runner, tree.path, gitDir !== null, signal)
        await requireNoRetainedFiles(ctx, join(tree.path, '.jj'), signal)
      }
      if (gitDir !== null) await requireNoRetainedFiles(ctx, gitDir, signal)
      await Promise.all([source.recheckSource(), target.recheck()])
    },
    changed,
    run: () => runner.run([...source.args, 'workspace', action, '--', workspaceName], { cwd: root, signal }),
    verify: result => verifyMutation(async () => {
      await source.verify(workspaceName)
      const entries = await registrations(runner, root, signal)
      const registered = entries.some(entry => entry.name === workspaceName || entry.path !== null && sameRepoPath(entry.path, tree.path))
      const exists = (await ctx.fs.lstat(tree.path, undefined, signal))?.type === 'directory'
      const gitLinked = gitDir !== null && (await ctx.fs.lstat(join(tree.path, '.git'), undefined, signal) !== undefined
        || await ctx.fs.lstat(gitDir, undefined, signal) !== undefined)
      if (result?.exitCode === 0 && !registered && exists === (action === 'forget') && !gitLinked) return 'ok'
      if (!registered || !exists || gitDir !== null && await ctx.fs.lstat(join(tree.path, '.git'), undefined, signal) === undefined) return 'partial'
      return 'failed'
    }),
    partialMessage: 'Jujutsu partially changed the workspace. Refresh and inspect its registration and files before retrying.',
    failedMessage: 'Jujutsu could not finish the workspace operation.',
  }, signal)
}

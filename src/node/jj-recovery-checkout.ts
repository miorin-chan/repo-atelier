/** Verify the paths jj will replace, including ignored obstructions absent from a snapshot. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { outputTooLarge, VcsError } from '../core/errors.js'
import { COMMIT_FILE_MAX } from './commit.js'
import { OUTPUT_MAX_BYTES } from './command.js'
import { containPath } from './contain.js'
import { GitRunner } from './git.js'
import { gitDirectory } from './git-utils.js'
import { gitWorktreeRegistrations, requireIdleGitWorktree } from './git-worktree-ops.js'
import { jjFilePattern, type JujutsuRunner } from './jujutsu.js'
import { readAt, records, unavailable } from './jujutsu-inspect.js'
import { commitId } from './jujutsu-revision-impact.js'
import { jjCommonDirAt, readJjPointerTarget } from './jujutsu-worktrees.js'
import { isFullSha, isRepositoryMetadataPath, sameRepoPath, validateRelPath } from './paths.js'
import { gitCommonDirAt } from './worktrees.js'

const FILES = [
  'json({"path" => self.source().path(), "to" => self.target().path(),',
  '"oldType" => self.source().file_type(), "newType" => self.target().file_type(),',
  '"before" => if(self.source().normal_value(), self.source().normal_value().object_id(), ""),',
  '"after" => if(self.target().normal_value(), self.target().normal_value().object_id(), "")}) ++ "\\n"',
].join(' ')

export async function checkoutFiles(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, from: string, to: string) {
  if (from === to) return []
  const [data, sparse] = await Promise.all([
    readAt(runner, root, signal, op, ['diff', '--from', commitId(from), '--to', commitId(to), '-T', FILES]),
    readAt(runner, root, signal, op, ['sparse', 'list']),
  ])
  if (sparse !== '.') throw unavailable()
  const entries = records(data)
  if (entries.length > COMMIT_FILE_MAX) throw outputTooLarge()
  const files = entries.map(({ path, to, oldType, newType, before, after }) => {
    if (typeof path !== 'string' || path !== to || validateRelPath(path) !== path || isRepositoryMetadataPath(path)
      || path.includes('\ufffd') || (oldType === 'file' ? !isFullSha(before) : oldType !== '' || before !== '')
      || (newType === 'file' ? !isFullSha(after) : newType !== '' || after !== '')
      || typeof before !== 'string' || typeof after !== 'string') throw unavailable()
    return { path, before, after }
  })
  // A newly restored file has no size on disk yet. Bound the combined raw
  // checkout now, before the native write can exceed our verification budget.
  const targets = files.filter(file => file.after).map(file => jjFilePattern(file.path))
  if (targets.length) {
    await runner.ok(['--ignore-working-copy', `--at-op=${op}`, 'file', 'show', '-r', commitId(to), '-T', '""', '--', ...targets],
      { cwd: root, signal, maxBytes: OUTPUT_MAX_BYTES })
  }
  return files
}

function dirty() {
  return new VcsError('worktree-dirty', 'Preserve pending changes in the checkout before recovery.')
}

export async function verifyFiles(runner: JujutsuRunner, root: string, signal: AbortSignal,
  files: Awaited<ReturnType<typeof checkoutFiles>>, side: 'before' | 'after') {
  const { fs } = runner.ctx
  let remaining = OUTPUT_MAX_BYTES
  for (const file of files) {
    const expected = file[side]
    const parts = file.path.split('/')
    let parent = root
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      const info = await fs.lstat(parent, undefined, signal)
      if (info && info.type !== 'directory') throw dirty()
    }
    const info = await fs.lstat(join(root, file.path), undefined, signal)
    if (!expected && !info) continue
    if (!expected || info?.type !== 'file') throw dirty()
    if (info.size === undefined || info.size > remaining) throw outputTooLarge()
    const target = await containPath(runner.ctx, root, file.path, signal)
    const bytes = await fs.readBytes(target, signal, remaining)
    remaining -= bytes.byteLength
    const oid = createHash(expected.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex')
    if (oid !== expected) throw dirty()
  }
}

/** A detached snapshot catches unrelated edits, stale checkouts and pending Git imports. */
export async function verifySnapshot(runner: JujutsuRunner, root: string, signal: AbortSignal, head: string) {
  const result = await runner.run(['--at-op=@', '--config', 'snapshot.auto-update-stale=false', '--no-integrate-operation',
    'log', '-G', '-r', '@', '-T', 'commit_id'], { cwd: root, signal })
  if (result.exitCode !== 0 || result.lossy || result.stdout !== head || result.stderr.trim()) throw dirty()
}

/** Native checkout exports local bookmarks to Git and resets the colocated index. */
export async function verifyGit(runner: JujutsuRunner, root: string, signal: AbortSignal, parent: string,
  bookmarks: ReadonlyMap<string, string>, changing: string[], intended: ReadonlyMap<string, string>) {
  if (!await runner.ctx.fs.lstat(join(root, '.git'), undefined, signal)) return false
  const git = new GitRunner(runner.ctx)
  const [dir, common, store] = await Promise.all([
    gitDirectory(runner.ctx, git, root, signal), gitCommonDirAt(git, root, signal), jjCommonDirAt(runner.ctx, root, signal),
  ])
  if (!dir || !common || !store) throw unavailable()
  const backing = await readJjPointerTarget(runner.ctx, join(store, 'store'), 'git_target', signal)
  if (!backing || !sameRepoPath(backing, common)) throw unavailable()
  await requireIdleGitWorktree(runner.ctx, dir, signal)
  const opts = { cwd: root, signal }
  const [trees, staged, refs] = await Promise.all([
    gitWorktreeRegistrations(git, root, signal),
    git.run(['diff', '--cached', '--quiet', '--no-ext-diff', '--ignore-submodules=none', '--'], opts),
    git.run(['for-each-ref', '--format=%(objectname) %(refname:strip=2)', 'refs/heads'], opts),
  ])
  const here = trees.find(tree => sameRepoPath(tree.path, root))
  if (!here || (here.head ?? '0'.repeat(parent.length)) !== parent || staged.exitCode !== 0) throw dirty()
  if (trees.some(tree => tree.branch && changing.includes(tree.branch))) throw unavailable()
  // jj accepts both a name and its child. A Git files ref store cannot
  // export both, and silently completing just the jj half would be unsafe.
  for (const name of intended.keys()) {
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
      if (intended.has(name.slice(0, slash))) throw unavailable()
    }
  }
  if (refs.exitCode !== 0 || refs.lossy) throw unavailable()
  const branches = refs.stdout.trimEnd().split('\n').filter(Boolean)
  if (branches.length !== bookmarks.size || branches.some(row => {
    const [id, name] = row.split(' ')
    return !isFullSha(id) || bookmarks.get(name) !== id
  })) throw dirty()
  return true
}

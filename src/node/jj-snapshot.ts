/** A colocated snapshot can import Git refs and replace the index. Only POST may run one. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { outputTooLarge, SharedChangeError } from '../core/errors.js'
import type { SnapshotImpact, SnapshotQuery, SnapshotResult, SnapshotWrite } from '../core/protocol.js'
import { OUTPUT_MAX_BYTES } from './command.js'
import { COMMIT_FILE_MAX } from './commit.js'
import { containPath } from './contain.js'
import type { GitRunner } from './git.js'
import { checkColocatedGit } from './jj-colocated.js'
import { currentJjOperation } from './jj-operations.js'
import type { JujutsuRunner } from './jujutsu.js'
import { readState, staleChange, uncertain } from './jujutsu-change.js'
import { readAt, readProtection, recordOf, records, unavailable } from './jujutsu-inspect.js'
import { readPoints } from './jujutsu-revision-impact.js'
import { jjCommonDirAt } from './jujutsu-worktrees.js'
import { isFullSha, isRepositoryMetadataPath, validateRelPath } from './paths.js'
import type { WorktreeChange } from './worktree-ops.js'

type State = Awaited<ReturnType<typeof readState>>

// HEAD only identifies the first parent. A different @ can share that parent.
// An operation on a sibling may advance the repository without changing our @.
async function checkout(runner: JujutsuRunner, root: string, signal: AbortSignal, state: State) {
  const data = await readAt(runner, root, signal, state.op, ['debug', 'working-copy'])
  const op = /^Type: "local"\r?\nCurrent operation: OperationId\("([a-f0-9]{128})"\)\r?\nCurrent tree: .+$/u.exec(data)?.[1]
  if (!op) throw unavailable()
  if (op !== state.op && await readAt(runner, root, signal, op, ['log', '-G', '-r', '@', '-T', 'commit_id']) !== state.impact.head) {
    throw staleChange()
  }
  return data
}

async function gitRead(git: GitRunner, root: string, signal: AbortSignal, ...args: string[]) {
  const result = await git.run(args, { cwd: root, signal })
  if (result.exitCode !== 0 || result.lossy || result.stdout.includes('\ufffd')) throw unavailable()
  return result.stdout
}

// A pending import could abandon @ before jj records the files. Compare the
// targets jj last saw with Git, peeling annotated tags and skipping symrefs.
async function checkImports(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, git: GitRunner) {
  const refs = new Map<string, string>()
  for (const kind of ['bookmark', 'tag']) {
    const data = await readAt(runner, root, signal, op, [kind, 'list', '-a', '-T', 'json(self) ++ "\\n"'])
    for (const { name, remote, target } of records(data)) {
      if (remote === undefined || kind === 'tag' && remote !== 'git') continue
      if (typeof name !== 'string' || typeof remote !== 'string' || !Array.isArray(target)
        || target.length !== 1 || !isFullSha(target[0])) throw unavailable()
      const path = kind === 'tag' ? `tags/${name}` : remote === 'git' ? `heads/${name}` : `remotes/${remote}/${name}`
      if (refs.has(path)) throw unavailable()
      refs.set(path, target[0])
    }
  }
  const listing = await gitRead(git, root, signal, 'for-each-ref', '--format=%(refname:strip=1) %(objectname) %(*objectname) %(symref)',
    'refs/heads', 'refs/remotes', 'refs/tags')
  for (const line of listing.split('\n')) {
    if (!line) continue
    const [name, id, peeled, symbolic] = line.split(' ')
    if (symbolic) continue
    if (refs.get(name) !== (peeled || id)) throw staleChange()
    refs.delete(name)
  }
  if (refs.size) throw staleChange()
  return listing
}

// Git's changed paths bound the disk review without a provisional jj snapshot.
// This is a freshness check. jj still applies its own tracking and size rules.
async function diskReview(runner: JujutsuRunner, root: string, signal: AbortSignal, git: GitRunner) {
  const { fs } = runner.ctx
  const index = await gitRead(git, root, signal, 'ls-files', '-v', '--stage', '-z')
  if (index.split('\0').some(row => row && !row.startsWith('H '))) throw unavailable()
  const changes = await gitRead(git, root, signal, 'ls-files', '--modified', '--others', '--exclude-standard', '-z', '--')
  const paths = new Set(changes.split('\0').filter(Boolean))
  if (paths.size > COMMIT_FILE_MAX) throw outputTooLarge()
  const hash = createHash('sha256').update(index)
  let remaining = OUTPUT_MAX_BYTES
  for (const path of [...paths].sort()) {
    if (validateRelPath(path) !== path || isRepositoryMetadataPath(path)) throw unavailable()
    let parent = root
    for (const part of path.split('/').slice(0, -1)) {
      parent = join(parent, part)
      const dir = await fs.lstat(parent, undefined, signal)
      if (dir && dir.type !== 'directory') throw unavailable()
    }
    const info = await fs.lstat(join(root, path), undefined, signal)
    if (!info) {
      hash.update(JSON.stringify([path, null]))
      continue
    }
    if (info.type !== 'file') throw unavailable()
    if (info.size === undefined || info.size > remaining) throw outputTooLarge()
    const bytes = await fs.readBytes(await containPath(runner.ctx, root, path, signal), signal, remaining)
    remaining -= bytes.byteLength
    hash.update(JSON.stringify([path, info.version, bytes.byteLength])).update(bytes)
  }
  return hash.digest('hex')
}

async function inspect(runner: JujutsuRunner, input: SnapshotQuery, signal: AbortSignal) {
  const { root, context } = input
  const op = await currentJjOperation(runner, root, signal)
  const state = await readState(runner, root, signal, op)
  const { head, changeId, workspace, affectedWorkspaces, immutable } = state.impact
  if (head !== input.head) throw staleChange()
  if (affectedWorkspaces.length) throw new SharedChangeError(affectedWorkspaces)
  if (immutable || !state.parents.length) throw unavailable()
  const points = await readPoints(runner, root, signal, op, '@::visible_heads()')
  if (!points.has(head) || [...points.values()].some(p => p.ambiguous || p.immutable)) throw unavailable()
  const changing = [...points.values()].flatMap(p => p.bookmarks)
  const local = await checkout(runner, root, signal, state)
  const git = await checkColocatedGit(runner, root, signal, state.parents[0], changing)
  if (!git) throw unavailable()
  const [store, protection, refs, trees, disk] = await Promise.all([
    jjCommonDirAt(runner.ctx, root, signal), readProtection(runner, root, signal, op),
    checkImports(runner, root, signal, op, git), gitRead(git, root, signal, 'worktree', 'list', '--porcelain', '-z'),
    diskReview(runner, root, signal, git),
  ])
  if (!store || protection === undefined) throw unavailable()
  const fingerprint = createHash('sha256').update(JSON.stringify([context, root, store, workspace, op, head, changeId,
    state.parents, local, refs, trees, disk])).digest('hex')
  return { state, changing, local, impact: { workspace, head, changeId, fingerprint } }
}

export async function previewSnapshot(runner: JujutsuRunner, input: SnapshotQuery, signal: AbortSignal): Promise<SnapshotImpact> {
  return (await inspect(runner, input, signal)).impact
}

export async function recordSnapshot(runner: JujutsuRunner, input: SnapshotWrite, signal: AbortSignal,
  changed: WorktreeChange, recheck: () => Promise<void>): Promise<SnapshotResult> {
  const { root } = input
  const { state, impact, changing, local } = await inspect(runner, input, signal)
  await recheck()
  if (await currentJjOperation(runner, root, signal) !== state.op || await checkout(runner, root, signal, state) !== local) throw staleChange()
  if (!await checkColocatedGit(runner, root, signal, state.parents[0], changing)) throw unavailable()
  if (impact.fingerprint !== input.fingerprint || impact.workspace !== input.workspace) throw staleChange()

  changed()
  try {
    const result = await runner.run(['--at-op=@', '--config', 'snapshot.auto-update-stale=false', 'log', '-G', '-r', '@', '-T', 'commit_id'],
      { cwd: root, signal })
    const op = await currentJjOperation(runner, root, signal)
    const after = await readState(runner, root, signal, op)
    const { head, changeId, workspace } = after.impact
    if (result.exitCode !== 0 || result.lossy || result.stdout !== head || workspace !== impact.workspace || changeId !== impact.changeId
      || state.parents.join() !== after.parents.join() || (head === impact.head) !== (op === state.op)
      || state.heads.size !== after.heads.size || [...state.heads].some(([name, id]) => name !== workspace && after.heads.get(name) !== id)) {
      throw uncertain()
    }
    if (op !== state.op) {
      const row = recordOf(await readAt(runner, root, signal, op, ['op', 'log', '-G', '-n', '1', '-T', 'json(self)']))
      if (row.id !== op || row.is_snapshot !== true || !Array.isArray(row.parents)
        || row.parents.length !== 1 || row.parents[0] !== state.op) throw uncertain()
    }
    await checkout(runner, root, signal, after)
    if (!await checkColocatedGit(runner, root, signal, after.parents[0], changing)) throw uncertain()
    return { workspace, head, changeId, changed: op !== state.op }
  } catch {
    // A process failure after dispatch is not proof that the operation was never integrated.
    throw uncertain()
  }
}

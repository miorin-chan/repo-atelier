/** Verify the local checkout before allowing jj to snapshot or replace it. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { outputTooLarge, SnapshotRecordedError } from '../core/errors.js'
import { OUTPUT_MAX_BYTES } from './command.js'
import { COMMIT_FILE_MAX } from './commit.js'
import { containPath } from './contain.js'
import type { GitRunner } from './git.js'
import { checkColocatedGit } from './jj-colocated.js'
import { currentJjOperation } from './jj-operations.js'
import { readState, staleChange, uncertain } from './jj-state.js'
import type { JujutsuRunner } from './jujutsu.js'
import { readAt, readProtection, recordOf, records, unavailable } from './jujutsu-inspect.js'
import { discoverJjWorkspaces, hasGitMarker, jjCommonDirAt } from './jujutsu-worktrees.js'
import { isFullSha, isRepositoryMetadataPath, validateRelPath } from './paths.js'
import type { WorktreeChange } from './worktree-ops.js'

// HEAD only identifies the first parent. A different @ can share that parent.
// An operation on a sibling may advance the repository without changing our @.
export async function checkout(runner: JujutsuRunner, root: string, signal: AbortSignal, state: { op: string, impact: { head: string } }) {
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
  const local = new Map<string, string>()
  for (const kind of ['bookmark', 'tag']) {
    const data = await readAt(runner, root, signal, op, [kind, 'list', '-a', '-T', 'json(self) ++ "\\n"'])
    for (const { name, remote, target } of records(data)) {
      if (kind === 'bookmark' && remote === undefined) {
        if (typeof name !== 'string' || !Array.isArray(target) || target.length !== 1 || !isFullSha(target[0])) throw unavailable()
        local.set(name, target[0])
      }
      if (remote === undefined || kind === 'tag' && remote !== 'git') continue
      if (typeof name !== 'string' || typeof remote !== 'string' || !Array.isArray(target)
        || target.length !== 1 || !isFullSha(target[0])) throw unavailable()
      const path = kind === 'tag' ? `tags/${name}` : remote === 'git' ? `heads/${name}` : `remotes/${remote}/${name}`
      if (refs.has(path)) throw unavailable()
      refs.set(path, target[0])
    }
  }
  // An earlier independent operation may have left bookmarks for the next native export.
  const names = new Set([...local.keys(), ...[...refs.keys()].filter(key => key.startsWith('heads/')).map(key => key.slice(6))])
  const pending = [...names].filter(name => refs.get(`heads/${name}`) !== local.get(name))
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
  return { listing, pending }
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
    // Git reports a nested linked checkout as a directory. jj excludes it
    // from the source snapshot. Only accept a verified sibling in this store.
    if (path.endsWith('/')) {
      const relative = path.slice(0, -1)
      if (validateRelPath(relative) !== relative || isRepositoryMetadataPath(relative)) throw unavailable()
      const nested = join(root, relative)
      const { value } = await discoverJjWorkspaces(runner.ctx, runner, root, signal, { paths: [nested] }).next()
      if (!value || value.primary !== false || value.path !== nested || !value.head) throw unavailable()
      hash.update(JSON.stringify([path, value.name, value.head]))
      continue
    }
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

export async function recheckSession(changed: WorktreeChange) {
  await changed.recheck?.()
}

/** All bookmarks that can be exported by a snapshot, plus the command's own rewrite range. */
async function affected(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, extra: readonly string[] | string) {
  const range = typeof extra === 'string' ? `(@::visible_heads()) | (${extra})` : '@::visible_heads()'
  const data = await readAt(runner, root, signal, op, ['log', '-G', '-r', range, '-T',
    'json({"names" => self.local_bookmarks().map(|b| b.name())}) ++ "\\n"'])
  if (!data) throw unavailable()
  const names = typeof extra === 'string' ? [] : [...extra]
  for (const row of records(data)) {
    if (!Array.isArray(row.names) || !row.names.every(name => typeof name === 'string' && name)) throw unavailable()
    names.push(...row.names)
  }
  return names
}

/** Admit a snapshot-capable command against one pinned workspace. Independent commands skip this path. */
export async function guardCheckout(runner: JujutsuRunner, root: string, signal: AbortSignal,
  before: Awaited<ReturnType<typeof readState>>, changing: readonly string[] | string = []) {
  const { op, impact: { head, workspace, changeId }, parents: [parent] } = before
  const colocated = await hasGitMarker(runner.ctx, root, signal)
  const latest = () => currentJjOperation(runner, root, signal)
  const names = colocated ? await affected(runner, root, signal, op, changing) : []
  const inspect = async (id: string, current: string, first: string) => {
    const git = await checkColocatedGit(runner, root, signal, first, names)
    if (!!git !== colocated) throw staleChange()
    if (!git) return
    const [local, store, protection, refs, trees] = await Promise.all([
      checkout(runner, root, signal, { op: id, impact: { head: current } }), jjCommonDirAt(runner.ctx, root, signal),
      readProtection(runner, root, signal, id), checkImports(runner, root, signal, id, git),
      gitRead(git, root, signal, 'worktree', 'list', '--porcelain', '-z'),
    ])
    if (!store || protection === undefined) throw unavailable()
    // A no-op snapshot can advance the checkout's local operation pointer
    // past sibling writes without changing the checked-out commit or tree.
    const tree = local.split('\n').at(-1)
    const fingerprint = createHash('sha256').update(JSON.stringify([root, store, id, current, first, tree, refs, trees])).digest('hex')
    return { git, fingerprint, pending: refs.pending }
  }
  const initial = await inspect(op, head, parent)
  const branches = [...names, ...(initial?.pending ?? [])]
  if (initial?.pending.length && !await checkColocatedGit(runner, root, signal, parent, branches)) throw staleChange()
  let disk: string | undefined
  async function reviewDisk() {
    if (initial) disk ??= await diskReview(runner, root, signal, initial.git)
    return disk
  }
  async function recheck(changed?: WorktreeChange) {
    if (changed) await recheckSession(changed)
    if (await latest() !== op) throw staleChange()
    if (initial) {
      if ((await inspect(op, head, parent))?.fingerprint !== initial.fingerprint) throw staleChange()
      if (disk !== undefined && await diskReview(runner, root, signal, initial.git) !== disk) throw staleChange()
    }
    if (!!await checkColocatedGit(runner, root, signal, parent, branches) !== colocated) throw staleChange()
  }
  async function verify(expectedOp: string) {
    try {
      const id = await latest()
      if (id !== expectedOp) throw uncertain()
      if (!colocated) return
      const state = await readState(runner, root, signal, id)
      await inspect(id, state.impact.head, state.parents[0])
      if (await latest() !== id) throw uncertain()
    } catch { throw uncertain() }
  }
  // The explicit record action and the last snapshot before a rewrite share
  // one command and one proof that exactly this workspace advanced once.
  async function record(changed: WorktreeChange) {
    changed()
    const result = await runner.run(['--at-op=@', '--config', 'snapshot.auto-update-stale=false', 'log', '-G', '-r', '@', '-T', 'commit_id'],
      { cwd: root, signal }).catch(() => { throw uncertain() })
    const id = await latest().catch(() => { throw uncertain() })
    if (result.exitCode !== 0 || result.lossy || (result.stdout === head) !== (id === op)) {
      throw colocated ? uncertain() : staleChange()
    }
    if (id === op) return before
    if (!colocated) throw staleChange()
    let after: typeof before
    try {
      const row = recordOf(await readAt(runner, root, signal, id, ['op', 'log', '-G', '-n', '1', '-T', 'json(self)']))
      after = await readState(runner, root, signal, id)
      if (row.id !== id || row.is_snapshot !== true || !Array.isArray(row.parents) || row.parents.length !== 1 || row.parents[0] !== op
        || result.stdout !== after.impact.head || workspace !== after.impact.workspace || changeId !== after.impact.changeId
        || before.parents.join() !== after.parents.join() || before.heads.size !== after.heads.size
        || [...before.heads].some(([name, sha]) => name !== workspace && after.heads.get(name) !== sha)) throw uncertain()
    } catch { throw uncertain() }
    // The direct snapshot is proven even if another writer has since changed the checkout.
    try {
      await checkout(runner, root, signal, after)
      if (!await checkColocatedGit(runner, root, signal, parent, branches) || await latest() !== id) throw uncertain()
      return after
    } catch { throw new SnapshotRecordedError('worktree-partial') }
  }
  async function snapshot(changed: WorktreeChange) {
    await reviewDisk()
    await recheck(changed)
    if ((await record(changed)).op !== op) throw new SnapshotRecordedError('worktree-stale')
    await recheck(changed)
  }
  return { colocated, fingerprint: initial?.fingerprint, reviewDisk, recheck, verify, record, snapshot }
}

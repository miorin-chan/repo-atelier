/** Prepare a detached jj operation, then recheck its complete effect on confirmation. */
import { createHash } from 'node:crypto'
import { badRequest, SharedChangeError, VcsError } from '../core/errors.js'
import type { RecoveryImpact, RecoveryQuery, RecoveryResult, RecoveryWrite } from '../core/operations.js'
import { resolveJjOperation } from './jj-operations.js'
import { guardCheckout } from './jj-checkout.js'
import { checkoutFiles, verifyFiles, verifyGit, verifySnapshot } from './jj-recovery-checkout.js'
import type { JujutsuRunner } from './jujutsu.js'
import { readState, staleChange, uncertain } from './jj-state.js'
import { readAt, readProtection, recordOf, records, unavailable } from './jujutsu-inspect.js'
import { validName } from './jujutsu-name.js'
import { commitId, VISIBLE } from './jujutsu-revision-impact.js'
import { discoverJjWorkspaces } from './jujutsu-worktrees.js'
import { isFullSha } from './paths.js'
import type { WorktreeChange } from './worktree-ops.js'

type State = Awaited<ReturnType<typeof readState>>
type Selection = Awaited<ReturnType<typeof resolveJjOperation>>

function command(input: RecoveryQuery, { entry, parent, heads }: Selection) {
  switch (input.action) {
    case 'undo': case 'redo':
      if (entry.id !== heads[0] || !entry.current) throw staleChange()
      if (entry.parents.length !== 1) throw unavailable()
      return [input.action]
    case 'revert': case 'restore':
      if (!entry.parents.length || (input.action === 'revert' && entry.parents.length !== 1)) throw unavailable()
      return ['op', input.action, '--what', 'repo', entry.id]
    case 'bookmark': {
      const { side, sha, name } = input
      const op = side === 'before' ? parent : side === 'after' ? entry.id : null
      if (!op || !isFullSha(sha) || /^0+$/u.test(sha) || !validName(name)) {
        throw badRequest('Choose a historical commit and a valid local bookmark name.')
      }
      // commit_id() alone can select hidden objects that never appeared on the selected side.
      const target = `exactly(at_operation(${op}, ${commitId(sha)} & ${VISIBLE}), 1)`
      return ['bookmark', 'create', '-r', target, '--', name]
    }
    default: throw badRequest('Expected a Jujutsu recovery action.')
  }
}

const REF = [
  'json({"name" => self.name(), "remote" => self.remote(), "tracked" => self.tracked(),',
  '"conflict" => self.conflict(), "target" => if(self.normal_target(), self.normal_target().commit_id(), ""),',
  '"visible" => !self.normal_target() || self.normal_target().contained_in("::visible_heads()")}) ++ "\\n"',
].join(' ')

async function repository(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string) {
  const [view, tips, bookmarks, tags] = await Promise.all([
    readState(runner, root, signal, op),
    readAt(runner, root, signal, op, ['log', '-G', '-r', 'visible_heads()', '-T', 'self.commit_id() ++ "\\n"']),
    readAt(runner, root, signal, op, ['bookmark', 'list', '--all-remotes', '-T', REF]),
    readAt(runner, root, signal, op, ['tag', 'list', '--all-remotes', '-T', REF]),
  ])
  const local = new Map<string, string>()
  const reserved = new Set<string>()
  const fixed: string[] = []
  const git: string[] = []
  for (const [kind, data] of [['bookmark', bookmarks], ['tag', tags]]) {
    for (const { name, remote, tracked, target, conflict, visible } of records(data)) {
      // A detached operation has not exported to colocated Git yet. A deleted
      // bookmark may still have a hidden @git target until the native write.
      if (typeof name !== 'string' || !name || (remote !== null && typeof remote !== 'string')
        || typeof tracked !== 'boolean' || conflict !== false || (remote !== 'git' && visible !== true)
        || (target !== '' && !isFullSha(target))) throw unavailable()
      reserved.add(name)
      if (kind === 'bookmark' && remote === null) {
        if (target) local.set(name, target)
      } else if (kind === 'bookmark' && remote === 'git') git.push(JSON.stringify([name, tracked, target]))
      else fixed.push(JSON.stringify([kind, name, remote, tracked, target]))
    }
  }
  const heads = tips.split('\n').sort()
  if (!heads.every(isFullSha) || view.impact.immutable || !view.parents.length) throw unavailable()
  const stableRefs = fixed.sort().join('\n')
  const identity = JSON.stringify([view.impact.workspace, [...view.heads].sort(), heads, [...local].sort(), stableRefs])
  return { view, local, reserved, stableRefs, identity, gitRefs: git.sort().join('\n') }
}

async function checkProtection(runner: JujutsuRunner, root: string, signal: AbortSignal, before: State, after: State) {
  const { workspace, head } = before.impact
  if (workspace !== after.impact.workspace) throw unavailable()
  const siblings = new Set([...before.heads.keys(), ...after.heads.keys()])
  siblings.delete(workspace)
  const moved = [...siblings].filter(name => before.heads.get(name) !== after.heads.get(name))
  if (moved.length) throw new SharedChangeError(moved)
  if (head !== after.impact.head) {
    const shared = [...new Set([...before.impact.affectedWorkspaces, ...after.impact.affectedWorkspaces])]
    if (shared.length) throw new SharedChangeError(shared)
  }

  // A sibling can have a different policy. Check loss of visibility as well as
  // protection changes, even when a fixed commit_id() continues to resolve.
  const immutable = '::(immutable_heads() | root())'
  const previous = `at_operation(${before.op}, ${immutable})`
  const hidden = `(at_operation(${before.op}, ${VISIBLE}) ~ ${VISIBLE}) & ${previous}`
  const delta = `(${previous} ~ ${immutable}) | (${immutable} ~ ${previous}) | (${hidden})`
  const unchecked = new Map(before.heads)
  for await (const tree of discoverJjWorkspaces(runner.ctx, runner, root, signal, { operation: before.op })) {
    if (!tree.name || !tree.head || unchecked.get(tree.name) !== tree.head) throw unavailable()
    unchecked.delete(tree.name)
    if (await readProtection(runner, tree.path, signal, before.op) === undefined) throw unavailable()
    const changed = await readAt(runner, tree.path, signal, after.op, ['log', '-G', '-n', '1', '-r', delta, '-T', 'self.commit_id()'])
    if (changed) throw tree.name === workspace ? unavailable() : new SharedChangeError([tree.name])
  }
  if (unchecked.size) throw unavailable()
}

async function child(runner: JujutsuRunner, root: string, signal: AbortSignal, view: State, prefix: string) {
  const row = recordOf(await readAt(runner, root, signal, prefix, ['op', 'log', '-G', '-n', '1', '-T', 'json(self)']))
  if (typeof row.id !== 'string' || !row.id.startsWith(prefix) || !/^[0-9a-f]{128}$/u.test(row.id)
    || row.is_snapshot !== false || row.workspace_name !== view.impact.workspace) throw unavailable()
  if (!Array.isArray(row.parents) || row.parents.length !== 1 || row.parents[0] !== view.op) throw staleChange()
  return row.id
}

async function prepare(runner: JujutsuRunner, root: string, input: RecoveryQuery, signal: AbortSignal) {
  const selection = await resolveJjOperation(runner, root, input, signal)
  const args = command(input, selection)
  const op = selection.heads[0]
  const before = await repository(runner, root, signal, op)
  const { action } = input
  if (action === 'bookmark' && before.reserved.has(input.name)) {
    throw new VcsError('worktree-exists', 'A reference already has this name.')
  }
  const latest = () => readAt(runner, root, signal, '@', ['op', 'log', '-G', '-n', '1', '-T', 'self.id()'])
  const candidate = await runner.run(['--ignore-working-copy', `--at-op=${op}`, '--no-integrate-operation', ...args], { cwd: root, signal })
  const prefix = /Operation left uncommitted because --no-integrate-operation was requested: ([a-f0-9]{12,128})\s*$/u.exec(candidate.stderr)?.[1]
  if (candidate.exitCode !== 0 || !prefix || candidate.lossy) throw new VcsError('worktree-failed', 'Jujutsu could not prepare recovery.')
  const staged = await child(runner, root, signal, before.view, prefix)
  const after = await repository(runner, root, signal, staged)
  const from = before.view.impact.head
  const to = after.view.impact.head
  const changing = [...new Set([...before.local.keys(), ...after.local.keys()])].filter(name => before.local.get(name) !== after.local.get(name))
  if (before.stableRefs !== after.stableRefs || before.identity === after.identity) throw unavailable()
  if (action === 'bookmark' && (from !== to || changing.length !== 1 || after.local.get(input.name) !== input.sha)) throw unavailable()
  await checkProtection(runner, root, signal, before.view, after.view)
  const [files, colocated, summary] = await Promise.all([
    checkoutFiles(runner, root, signal, staged, from, to),
    verifyGit(runner, root, signal, before.view.parents[0], before.local, changing, after.local),
    readAt(runner, root, signal, staged, ['op', 'diff', '--from', op, '--to', staged, '-G', '--summary', '--show-changes-in', 'all()',
      '--config', `templates.op_summary='self.description()'`, '--config', `templates.commit_summary='self.commit_id() ++ " " ++ self.description().first_line()'`]),
  ])
  if (!colocated && before.gitRefs !== after.gitRefs) throw unavailable()
  const guard = await guardCheckout(runner, root, signal, before.view, changing)
  if (guard.colocated !== colocated) throw staleChange()
  await verifyFiles(runner, root, signal, files, 'before')
  if (!summary || await latest() !== op) throw staleChange()
  // Lead with actual checkout and bookmark effects, even when op diff describes
  // a switch between existing commits without listing any file changes.
  const refs = changing.map(name => {
    const old = before.local.get(name)?.slice(0, 12) ?? '∅'
    const next = after.local.get(name)?.slice(0, 12) ?? '∅'
    return `${JSON.stringify(name)}  ${old} → ${next}`
  })
  const paths = files.map(file => `${!file.before ? 'A' : !file.after ? 'D' : 'M'} ${JSON.stringify(file.path)}`)
  const diff = [[...refs, ...paths].join('\n'), summary].filter(Boolean).join('\n\n')
  // The detached operation itself gets a fresh ID and time on each run. Bind
  // the confirmation to its inputs and resulting repository view instead.
  const fingerprint = createHash('sha256').update(JSON.stringify([root, op, input.id, input.parent, args, colocated,
    before.identity, after.identity, diff, guard.fingerprint])).digest('hex')
  const target = action === 'bookmark' ? { name: input.name, from: null, to: input.sha } : { name: before.view.impact.workspace, from, to }
  const impact: RecoveryImpact = { action, ...target, diff, fingerprint }
  return { impact, before, after, files, colocated, latest, args, guard }
}

export async function previewJjRecovery(
  runner: JujutsuRunner, root: string, input: RecoveryQuery, signal: AbortSignal,
): Promise<RecoveryImpact> {
  return (await prepare(runner, root, input, signal)).impact
}

export async function runJjRecovery(runner: JujutsuRunner, root: string, input: RecoveryWrite, signal: AbortSignal,
  changed: WorktreeChange): Promise<RecoveryResult> {
  const { impact, before, after, files, colocated, latest, args, guard } = await prepare(runner, root, input, signal)
  if (input.fingerprint !== impact.fingerprint) throw staleChange()
  // Integrating a detached op alone skips checkout. Updating a stale workspace
  // afterwards may append a Git export operation, breaking native redo.
  const integrate = input.action === 'bookmark' && !colocated
  if (!integrate) {
    await guard.recheck(changed)
    await verifySnapshot(runner, root, signal, before.view.impact.head)
    await verifyFiles(runner, root, signal, files, 'before')
  }
  await guard.recheck(changed)
  const write = integrate ? ['--ignore-working-copy', '--at-op=@', 'op', 'integrate', after.view.op]
    : ['--at-op=@', '--config', 'snapshot.auto-update-stale=false', ...args]
  changed()
  try {
    const result = await runner.run(write, { cwd: root, signal })
    if (result.exitCode !== 0 || result.lossy) throw uncertain()
    const actual = await child(runner, root, signal, before.view, await latest())
    const observed = await repository(runner, root, signal, actual)
    if (observed.identity !== after.identity || (!colocated && observed.gitRefs !== after.gitRefs)) throw uncertain()
    if (!integrate) {
      await verifyFiles(runner, root, signal, files, 'after')
      await guard.verify(actual)
      await verifySnapshot(runner, root, signal, after.view.impact.head)
      if (await verifyGit(runner, root, signal, after.view.parents[0], after.local, [], after.local) !== colocated) throw uncertain()
    }
    if (await latest() !== actual) throw uncertain()
  } catch { throw uncertain() }
  return { action: impact.action, name: impact.name, to: impact.to }
}

import { createHash } from 'node:crypto'
import { recordedDescription } from '../core/change.js'
import { badRequest, isRecord, outputTooLarge, SharedChangeError, VcsError } from '../core/errors.js'
import type { ChangeImpact, ChangeTargetImpact, ChangeTargetResult, ChangeWrite, NewChangeResult } from '../core/protocol.js'
import type { JujutsuRunner } from './jujutsu.js'
import { isFullSha, sameRepoPath } from './paths.js'

// One operation, including unselected workspaces and descendants outside the
// visible history. The normal picker intentionally drops inaccessible paths.
const WORKSPACE_IMPACT = [
  'json({"name" => name, "current" => current_workspace, "path" => root,',
  '"head" => target.commit_id(), "changeId" => target.change_id(),',
  '"conflict" => target.conflict(), "immutable" => target.immutable(),',
  '"discardable" => current_workspace && !target.description() && !target.bookmarks() && !target.tags()',
  '&& target.contained_in("visible_heads()") && target.empty(),',
  '"parents" => target.parents().map(|p| p.commit_id()),',
  '"related" => target.contained_in("@::")}) ++ "\\n"',
].join(' ')

export function unavailable(): VcsError {
  return new VcsError('worktree-protected', 'Could not verify the complete workspace history.')
}

export function staleChange(): VcsError {
  return new VcsError('worktree-stale', 'The working copy or selected revision changed. Refresh and review the new version.')
}

export async function readAt(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, args: string[]) {
  const result = await runner.run(['--ignore-working-copy', `--at-op=${op}`, ...args], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0) throw unavailable()
  return result.stdout.trimEnd()
}

export function recordOf(line: string) {
  let value: unknown
  try { value = JSON.parse(line) } catch { throw unavailable() }
  if (!isRecord(value)) throw unavailable()
  return value
}

export async function readState(runner: JujutsuRunner, root: string, signal: AbortSignal, pin: boolean | string) {
  // A target query also reads the graph. Pin both reads to one repository view.
  const op = typeof pin === 'string' ? pin : pin ? await readAt(runner, root, signal, '@', ['op', 'log', '-G', '-n', '1', '-T', 'id']) : '@'
  if (pin && !/^[0-9a-f]{128}$/u.test(op)) throw unavailable()
  const data = await readAt(runner, root, signal, op, ['workspace', 'list', '-T', WORKSPACE_IMPACT])

  const heads = new Map<string, string>()
  const affectedWorkspaces: string[] = []
  let current: { impact: ChangeImpact, parents: string[], discardable: boolean } | undefined
  for (const line of data.split('\n')) {
    const record = recordOf(line)
    const { name, head, changeId, conflict, immutable, related, path, parents, discardable } = record
    if (typeof name !== 'string' || !name || heads.has(name) || !isFullSha(head)
      || typeof record.current !== 'boolean' || typeof related !== 'boolean') throw unavailable()
    heads.set(name, head)
    if (!record.current) {
      if (related) affectedWorkspaces.push(name)
      continue
    }
    if (current || !related || typeof path !== 'string' || !sameRepoPath(root, path)
      || !Array.isArray(parents) || !parents.every(isFullSha) || typeof changeId !== 'string' || !/^[k-z]{32}$/u.test(changeId)
      || typeof conflict !== 'boolean' || typeof immutable !== 'boolean' || typeof discardable !== 'boolean') throw unavailable()
    current = { impact: { workspace: name, head, changeId, conflict, immutable, affectedWorkspaces }, parents, discardable }
  }
  if (!current) throw unavailable()
  return { ...current, heads, op }
}

type State = Awaited<ReturnType<typeof readState>>

// Explicit commit ids extend all() to include hidden revisions. End the range
// at visible heads instead. Only the target needs more than a commit id.
async function readRange(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, revision: string) {
  const template = [
    `if(self.contained_in("${revision}"), json({"target" => commit_id, "targetChangeId" => change_id,`,
    '"description" => description, "targetConflict" => conflict, "targetImmutable" => immutable}), commit_id) ++ "\\n"',
  ].join(' ')
  const data = await readAt(runner, root, signal, op, ['log', '-G', '-r', `(${revision})::visible_heads()`, '-T', template])
  if (!data) throw staleChange()
  const ids = new Set<string>()
  let detail: Pick<ChangeTargetImpact, 'target' | 'targetChangeId' | 'description' | 'targetConflict' | 'targetImmutable'> | undefined
  for (const line of data.split('\n')) {
    if (isFullSha(line)) {
      if (ids.has(line)) throw unavailable()
      ids.add(line)
      continue
    }
    const { target, targetChangeId, description, targetConflict, targetImmutable } = recordOf(line)
    if (detail || !isFullSha(target) || ids.has(target) || typeof targetChangeId !== 'string' || !/^[k-z]{32}$/u.test(targetChangeId)
      || typeof description !== 'string' || typeof targetConflict !== 'boolean' || typeof targetImmutable !== 'boolean') throw unavailable()
    detail = { target, targetChangeId, description, targetConflict, targetImmutable }
    ids.add(target)
  }
  if (!detail) throw unavailable()
  return { detail, ids }
}

async function inspectTarget(runner: JujutsuRunner, root: string, signal: AbortSignal, state: State, target: string): Promise<ChangeTargetImpact> {
  const { detail, ids } = await readRange(runner, root, signal, state.op, `present(commit_id(${target}))`)
  if (detail.target !== target) throw staleChange()
  const rewriteWorkspaces = [...state.heads].filter(([name, id]) => name !== state.impact.workspace && ids.has(id))
    .map(([name]) => name).sort()
  const impact = { ...state.impact, ...detail, descendants: ids.size - 1, rewriteWorkspaces,
    mayAbandon: state.discardable && target !== state.impact.head && !state.impact.affectedWorkspaces.length }
  // Unrelated operations don't invalidate an open form. Replacing one descendant
  // with another at the same count must invalidate it.
  const fingerprint = createHash('sha256').update(JSON.stringify([impact, [...ids].sort()])).digest('hex')
  return { ...impact, fingerprint }
}

export async function readChangeImpact(
  runner: JujutsuRunner, root: string, expected: string, signal: AbortSignal, target?: string,
): Promise<ChangeImpact | ChangeTargetImpact> {
  const state = await readState(runner, root, signal, target !== undefined)
  if (state.impact.head !== expected) throw staleChange()
  return target === undefined ? state.impact : inspectTarget(runner, root, signal, state, target)
}

export function uncertain(): VcsError {
  return new VcsError('worktree-partial', 'Could not verify the result. Check history before trying again.')
}

// jj evaluates revisions *after* snapshotting. The root of the confirmed @
// reaches every visible revision if @ still matches, and none if it changed.
function guardedTarget(before: State, op: ChangeWrite) {
  const current = `@ & commit_id(${before.impact.head})`
  if (op.target === undefined) return current
  const selected = `commit_id(${op.target})`
  const guard = `exactly(${selected} & visible() & (root() & ::(${current}))::, 1)`
  if (op.action === 'new') return guard
  const range = `(${selected}::visible_heads())`
  const previous = `at_operation(${before.op}, ${range})`
  const changed = `(${range} ~ ${previous}) | (${previous} ~ ${range})`
  return `${guard} | exactly(${changed} | (${range} & (working_copies() ~ @)), 0)`
}

export async function runChange(
  runner: JujutsuRunner, root: string, expected: string, workspace: string, op: ChangeWrite, signal: AbortSignal, changed: () => void,
): Promise<NewChangeResult | ChangeTargetResult> {
  const before = await readState(runner, root, signal, op.target !== undefined)
  if (before.impact.head !== expected || before.impact.workspace !== workspace) throw staleChange()
  if (before.impact.affectedWorkspaces.length) throw new SharedChangeError(before.impact.affectedWorkspaces)

  const target = op.target === undefined ? undefined : await inspectTarget(runner, root, signal, before, op.target)
  if (op.action === 'describe' && target) {
    if (target.rewriteWorkspaces.length) throw new SharedChangeError(target.rewriteWorkspaces)
    if (target.targetImmutable) throw new VcsError('worktree-protected', 'This revision is immutable.')
  }
  if (op.target !== undefined && target?.fingerprint !== op.fingerprint) throw staleChange()
  const revision = guardedTarget(before, op)
  const description = op.action === 'describe' ? recordedDescription(op.description) : undefined
  if (target && description === recordedDescription(target.description)) throw badRequest('The description has not changed.')
  const args = op.action === 'new' ? ['new', revision] : ['describe', '--stdin', revision]
  changed()
  const result = await runner.run(args, { cwd: root, signal, ...(op.action === 'describe' ? { stdin: op.description } : {}) })
    .catch(() => { throw uncertain() })
  const after = await readState(runner, root, signal, op.action === 'describe' || (target !== undefined && result.exitCode !== 0))
    .catch(() => { throw uncertain() })
  const { head, changeId, conflict } = after.impact
  if (after.impact.workspace !== workspace || after.heads.size !== before.heads.size) throw uncertain()
  for (const [name, id] of before.heads) {
    if (name !== workspace && after.heads.get(name) !== id) throw uncertain()
  }
  if (result.exitCode !== 0) {
    if (changeId !== before.impact.changeId) throw uncertain()
    if (head !== expected) throw staleChange()
    // A changed side branch can invalidate the revset without moving @.
    if (target && before.op !== after.op) {
      const latest = await inspectTarget(runner, root, signal, after, target.target)
      if (latest.fingerprint !== target.fingerprint) throw staleChange()
    }
    throw new VcsError('worktree-failed', 'Jujutsu could not complete the change operation.')
  }
  const resultHead = { head, changeId, conflict }
  if (op.action === 'new') {
    if (changeId === before.impact.changeId || after.parents.length !== 1 || after.parents[0] !== (op.target ?? expected)) throw uncertain()
    return target ? { ...resultHead, target: target.target, targetChangeId: target.targetChangeId, descendants: target.descendants } : resultHead
  }
  if (!target || changeId !== before.impact.changeId) throw uncertain()
  // A divergent change may have several visible revisions. Follow only the new
  // one, excluding every version that already existed at confirmation time.
  const change = `change_id(${target.targetChangeId})`
  const rewritten = `(${change} & visible()) ~ at_operation(${before.op}, ${change})`
  const { detail, ids } = await readRange(runner, root, signal, after.op, rewritten).catch(() => { throw uncertain() })
  if (detail.targetChangeId !== target.targetChangeId || detail.description !== description || ids.size !== target.descendants + 1
    || (expected === target.target && detail.target !== head)) throw uncertain()
  return { ...resultHead, target: detail.target, targetChangeId: detail.targetChangeId, descendants: target.descendants }
}

import { isRecord, outputTooLarge, SharedChangeError, VcsError } from '../core/errors.js'
import type { ChangeImpact, NewChangeResult } from '../core/protocol.js'
import type { JujutsuRunner } from './jujutsu.js'
import { isFullSha, sameRepoPath } from './paths.js'

// One operation, including unselected workspaces and descendants outside the
// visible history. The normal picker intentionally drops inaccessible paths.
const WORKSPACE_IMPACT = [
  'json({"name" => name, "current" => current_workspace, "path" => root,',
  '"head" => target.commit_id(), "changeId" => target.change_id(),',
  '"conflict" => target.conflict(), "immutable" => target.immutable(),',
  '"parents" => target.parents().map(|p| p.commit_id()),',
  '"related" => target.contained_in("@::")}) ++ "\\n"',
].join(' ')

function unavailable(): VcsError {
  return new VcsError('worktree-protected', 'Could not verify the complete workspace history.')
}

function staleChange(): VcsError {
  return new VcsError('worktree-stale', 'The working copy changed. Refresh and review the new version.')
}

async function readState(runner: JujutsuRunner, root: string, signal: AbortSignal) {
  const result = await runner.run([
    '--ignore-working-copy', '--at-op=@', 'workspace', 'list', '-T', WORKSPACE_IMPACT,
  ], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0) throw unavailable()

  const heads = new Map<string, string>()
  const affectedWorkspaces: string[] = []
  let current: { impact: ChangeImpact, parents: string[] } | undefined
  for (const line of result.stdout.trimEnd().split('\n')) {
    let record: unknown
    try { record = JSON.parse(line) } catch { throw unavailable() }
    if (!isRecord(record)) throw unavailable()
    const { name, head, changeId, conflict, immutable, related, path, parents } = record
    if (typeof name !== 'string' || !name || heads.has(name) || !isFullSha(head)
      || typeof record.current !== 'boolean' || typeof related !== 'boolean') throw unavailable()
    heads.set(name, head)
    if (!record.current) {
      if (related) affectedWorkspaces.push(name)
      continue
    }
    if (current || !related || typeof path !== 'string' || !sameRepoPath(root, path)
      || !Array.isArray(parents) || !parents.every(isFullSha) || typeof changeId !== 'string' || !/^[k-z]{32}$/u.test(changeId)
      || typeof conflict !== 'boolean' || typeof immutable !== 'boolean') throw unavailable()
    current = { impact: { workspace: name, head, changeId, conflict, immutable, affectedWorkspaces }, parents }
  }
  if (!current) throw unavailable()
  return { ...current, heads }
}

export async function readChangeImpact(
  runner: JujutsuRunner, root: string, expected: string, signal: AbortSignal,
): Promise<ChangeImpact> {
  const { impact } = await readState(runner, root, signal)
  if (impact.head !== expected) throw staleChange()
  return impact
}

function uncertain(): VcsError {
  return new VcsError('worktree-partial', 'Could not verify the new change. Check history before trying again.')
}

export async function createChildChange(
  runner: JujutsuRunner, root: string, expected: string, workspace: string, signal: AbortSignal, changed: () => void,
): Promise<NewChangeResult> {
  const before = await readState(runner, root, signal)
  if (before.impact.head !== expected || before.impact.workspace !== workspace) throw staleChange()
  if (before.impact.affectedWorkspaces.length) throw new SharedChangeError(before.impact.affectedWorkspaces)

  // jj resolves the parent *after* snapshotting. If that snapshot rewrites @,
  // the intersection is empty. Never retry against the replacement commit.
  changed()
  const result = await runner.run(['new', `@ & commit_id(${before.impact.head})`], { cwd: root, signal })
    .catch(() => { throw uncertain() })
  const after = await readState(runner, root, signal).catch(() => { throw uncertain() })
  const { head, changeId, conflict } = after.impact
  if (after.impact.workspace !== workspace || after.heads.size !== before.heads.size) throw uncertain()
  for (const [name, id] of before.heads) {
    if (name !== workspace && after.heads.get(name) !== id) throw uncertain()
  }
  if (result.exitCode !== 0) {
    if (changeId !== before.impact.changeId) throw uncertain()
    if (head !== expected) throw staleChange()
    throw new VcsError('worktree-failed', 'Jujutsu could not create the child change.')
  }
  if (changeId === before.impact.changeId || after.parents.length !== 1 || after.parents[0] !== expected) throw uncertain()
  return { head, changeId, conflict }
}

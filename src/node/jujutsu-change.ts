import { isRecord, outputTooLarge, VcsError } from '../core/errors.js'
import type { ChangeImpact } from '../core/protocol.js'
import type { JujutsuRunner } from './jujutsu.js'
import { isFullSha, sameRepoPath } from './paths.js'

// One operation, including unselected workspaces and descendants outside the
// visible history. The normal picker intentionally drops inaccessible paths.
const WORKSPACE_IMPACT = [
  'json({"name" => name, "current" => current_workspace, "path" => root,',
  '"head" => target.commit_id(), "changeId" => target.change_id(),',
  '"conflict" => target.conflict(), "immutable" => target.immutable(),',
  '"related" => target.contained_in("@::")}) ++ "\\n"',
].join(' ')

function unavailable(): VcsError {
  return new VcsError('worktree-protected', 'Could not verify the complete workspace history.')
}

export function staleChange(): VcsError {
  return new VcsError('worktree-stale', 'The working copy changed. Refresh and review the new version.')
}

export async function readChangeImpact(
  runner: JujutsuRunner, root: string, expected: string, signal: AbortSignal,
): Promise<ChangeImpact> {
  const result = await runner.run([
    '--ignore-working-copy', '--at-op=@', 'workspace', 'list', '-T', WORKSPACE_IMPACT,
  ], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0) throw unavailable()

  const names = new Set<string>()
  const affectedWorkspaces: string[] = []
  let current: ChangeImpact | undefined
  for (const line of result.stdout.trimEnd().split('\n')) {
    let record: unknown
    try { record = JSON.parse(line) } catch { throw unavailable() }
    if (!isRecord(record)) throw unavailable()
    const { name, head, changeId, conflict, immutable, related, path } = record
    if (typeof name !== 'string' || !name || names.has(name) || !isFullSha(head)
      || typeof record.current !== 'boolean' || typeof related !== 'boolean') throw unavailable()
    names.add(name)
    if (!record.current) {
      if (related) affectedWorkspaces.push(name)
      continue
    }
    if (current || !related || typeof path !== 'string' || !sameRepoPath(root, path)
      || typeof changeId !== 'string' || !changeId || typeof conflict !== 'boolean' || typeof immutable !== 'boolean') throw unavailable()
    current = { workspace: name, head, changeId, conflict, immutable, affectedWorkspaces }
  }
  if (!current || current.head !== expected) throw staleChange()
  return current
}

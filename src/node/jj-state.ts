/** Resolve a workspace and its dependent heads at one operation. */
import { VcsError } from '../core/errors.js'
import type { ChangeImpact } from '../core/protocol.js'
import { currentJjOperation } from './jj-operations.js'
import type { JujutsuRunner } from './jujutsu.js'
import { readAt, recordOf, unavailable } from './jujutsu-inspect.js'
import { isFullSha, sameRepoPath } from './paths.js'

// One operation, including unselected workspaces and descendants outside the
// visible history. The normal picker intentionally drops inaccessible paths.
const WORKSPACE_IMPACT = [
  'json({"name" => name, "current" => current_workspace, "path" => root,',
  '"head" => target.commit_id(), "changeId" => target.change_id(),',
  '"conflict" => target.conflict(), "immutable" => target.immutable(),',
  '"empty" => current_workspace && target.empty(), "subject" => if(current_workspace, target.description().first_line(), ""),',
  '"discardable" => current_workspace && !target.description() && !target.bookmarks() && !target.tags()',
  '&& target.contained_in("visible_heads()") && target.empty(),',
  '"parents" => target.parents().map(|p| p.commit_id()),',
  '"related" => target.contained_in("@::")}) ++ "\\n"',
].join(' ')

export function staleChange(): VcsError {
  return new VcsError('worktree-stale', 'The working copy or selected revision changed. Refresh and review the new version.')
}

export async function readState(runner: JujutsuRunner, root: string, signal: AbortSignal, operation?: string) {
  // A target query also reads the graph. Pin both reads to one repository view.
  const op = operation ?? await currentJjOperation(runner, root, signal)
  if (!/^[0-9a-f]{128}$/u.test(op)) throw unavailable()
  const data = await readAt(runner, root, signal, op, ['workspace', 'list', '-T', WORKSPACE_IMPACT])

  const heads = new Map<string, string>()
  const affectedWorkspaces: string[] = []
  let current: { impact: ChangeImpact, parents: string[], discardable: boolean, headEmpty: boolean, headSubject: string } | undefined
  for (const line of data.split('\n')) {
    const record = recordOf(line)
    const { name, head, changeId, conflict, immutable, related, path, parents, discardable, empty, subject } = record
    if (typeof name !== 'string' || !name || heads.has(name) || !isFullSha(head)
      || typeof record.current !== 'boolean' || typeof related !== 'boolean') throw unavailable()
    heads.set(name, head)
    if (!record.current) {
      if (related) affectedWorkspaces.push(name)
      continue
    }
    if (current || !related || typeof path !== 'string' || !sameRepoPath(root, path)
      || !Array.isArray(parents) || !parents.every(isFullSha) || typeof changeId !== 'string' || !/^[k-z]{32}$/u.test(changeId)
      || typeof empty !== 'boolean' || typeof subject !== 'string'
      || typeof conflict !== 'boolean' || typeof immutable !== 'boolean' || typeof discardable !== 'boolean') throw unavailable()
    current = { impact: { workspace: name, head, changeId, conflict, immutable, affectedWorkspaces }, parents, discardable,
      headEmpty: empty, headSubject: subject }
  }
  if (!current) throw unavailable()
  return { ...current, heads, op }
}

export function uncertain(): VcsError {
  return new VcsError('worktree-partial', 'Could not verify the result. Check history before trying again.')
}

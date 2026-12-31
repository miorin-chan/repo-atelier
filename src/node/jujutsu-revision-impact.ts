/** Inspect a pinned graph without snapshotting any working copy. */
import { createHash } from 'node:crypto'
import type { RevisionImpact, RevisionPoint, RevisionQuery } from '../core/revision.js'
import { VcsError } from '../core/errors.js'
import { COMMIT_FILE_MAX } from './commit.js'
import { guardCheckout } from './jj-checkout.js'
import { readState, staleChange } from './jj-state.js'
import type { JujutsuRunner } from './jujutsu.js'
import { readAt, readProtection, records, unavailable } from './jujutsu-inspect.js'
import { discoverJjWorkspaces, hasGitMarker } from './jujutsu-worktrees.js'
import { isFullSha, isRepositoryMetadataPath, validateRelPath } from './paths.js'

export function commitId(id: string) {
  return `commit_id("${id}")`
}

export const VISIBLE = '::visible_heads()'

const POINT = [
  'json({"sha" => commit_id, "changeId" => change_id, "parents" => parents.map(|p| p.commit_id()),',
  '"description" => description, "immutable" => immutable, "empty" => empty, "conflict" => conflict,',
  '"bookmarks" => local_bookmarks.map(|b| b.name()), "ambiguous" => !!local_bookmarks.filter(|b| b.conflict()),',
  '"tagged" => !!local_tags}) ++ "\\n"',
].join(' ')

export interface GraphPoint extends RevisionPoint {
  ambiguous: boolean
  tagged: boolean
}

export async function readPoints(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, range: string) {
  const rows = await readAt(runner, root, signal, op, ['log', '-G', '-r', range, '-T', POINT])
  const points = new Map<string, GraphPoint>()
  for (const row of records(rows)) {
    const { sha, changeId, parents, description, immutable, empty, conflict, bookmarks, ambiguous, tagged } = row
    if (!isFullSha(sha) || points.has(sha) || typeof changeId !== 'string' || !/^[k-z]{32}$/u.test(changeId)
      || !Array.isArray(parents) || !parents.every(isFullSha) || typeof description !== 'string'
      || typeof immutable !== 'boolean' || typeof empty !== 'boolean' || typeof conflict !== 'boolean'
      || typeof ambiguous !== 'boolean' || typeof tagged !== 'boolean' || !Array.isArray(bookmarks)
      || !bookmarks.every((name): name is string => typeof name === 'string' && name.length > 0)) throw unavailable()
    points.set(sha, { sha, changeId, parents, description, immutable, empty, conflict, bookmarks: bookmarks.sort(), ambiguous, tagged })
  }
  return points
}

function point({ sha, changeId, parents, description, immutable, empty, conflict, bookmarks }: GraphPoint): RevisionPoint {
  return { sha, changeId, parents, description, immutable, empty, conflict, bookmarks }
}

export function independent({ action }: RevisionQuery) {
  return action === 'duplicate' || action === 'revert'
}

/** Rebase -r also rewrites the descendants it leaves behind. Squash can rewrite two branches. */
export function rewriteRange(input: RevisionQuery) {
  if (independent(input)) return 'none()'
  const source = commitId(input.target)
  const from = `${source}::visible_heads()`
  if (input.action === 'insertAfter') return `(${from} ~ ${source})`
  if (input.action === 'squash' && input.destination) return `(${from} | ${commitId(input.destination)}::visible_heads())`
  return `(${from})`
}

export async function splitFiles(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, target: string) {
  const rows = await readAt(runner, root, signal, op, ['diff', '-r', commitId(target), '-T',
    'json({"path" => self.target().path(), "from" => self.source().path()}) ++ "\\n"'])
  const entries = records(rows)
  if (entries.length > COMMIT_FILE_MAX) return []
  const paths = new Set<string>()
  for (const { path, from } of entries) {
    // A rename must not become two independently selectable halves.
    if (typeof path !== 'string' || from !== path || paths.has(path) || validateRelPath(path) !== path || isRepositoryMetadataPath(path)) return []
    paths.add(path)
  }
  return [...paths].sort()
}

function obstruction(input: RevisionQuery, source: GraphPoint, destination: GraphPoint | undefined,
  affected: GraphPoint[], files: string[]): RevisionImpact['blocked'] {
  const { action, target } = input
  if (affected.some(row => row.immutable)) return 'immutable'
  if (affected.some(row => row.ambiguous)) return 'conflict'
  // A mutable local tag would remain on a now hidden version. Multiple
  // parents would turn the source bookmark into a conflicted bookmark.
  if (affected.some(row => row.tagged) || new Set(affected.map(row => row.changeId)).size !== affected.length) return 'unknown'
  if ((action === 'squash' || input.retainBookmarks) && source.bookmarks.length && source.parents.length !== 1) return 'conflict'
  if (action === 'split' && files.length < 2) return 'files'
  if (action === 'squash' || action === 'rebase') {
    if (!destination || destination.sha === target) return 'destination'
    if (action === 'rebase' && input.descendants && affected.some(row => row.sha === destination.sha)) return 'cycle'
    if (action === 'rebase' && source.parents.length === 1 && source.parents[0] === destination.sha) return 'unchanged'
  }
  if ((action === 'squash' || action === 'revert') && source.empty) return 'empty'
  return null
}

// Duplicate and revert leave every input commit intact. Bind those previews to
// the latest operation in this workspace so replay cannot create a second copy.
// Bound the search on shared stores and fall back to the pinned repository op.
async function workspaceOperation(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, workspace: string) {
  const log = await readAt(runner, root, signal, op, ['op', 'log', '-G', '-n', '64', '-T',
    'json({"name" => self.workspace_name(), "id" => self.id()}) ++ "\\n"'])
  // The template renders the workspace symbol (e.g. default@).
  const last = records(log).find(row => row.name === `${workspace}@`)
  if (!last) return op
  if (typeof last.id !== 'string' || !/^[0-9a-f]{128}$/u.test(last.id)) throw unavailable()
  return last.id
}

export async function inspectRevision(runner: JujutsuRunner, root: string, signal: AbortSignal, input: RevisionQuery, scope?: string) {
  const view = await readState(runner, root, signal)
  const { op, heads, impact: checkout } = view
  if (input.head !== checkout.head) throw staleChange()
  const { action, target, destination: onto } = input
  const selected = [target, ...(onto ? [onto] : [])].map(id => `present(${commitId(id)})`).join(' | ')
  const points = await readPoints(runner, root, signal, op, `(${selected}) & ${VISIBLE}`)
  const source = points.get(target)
  const destination = onto ? points.get(onto) : undefined
  if (!source) throw staleChange()
  const range = destination || !onto ? rewriteRange(input) : rewriteRange({ action, head: input.head, target })
  const revisions = independent(input) ? new Map<string, GraphPoint>() : await readPoints(runner, root, signal, op, range)
  const affected = [...revisions.values()].sort((a, b) => a.sha.localeCompare(b.sha))
  const files = action === 'split' ? await splitFiles(runner, root, signal, op, target) : []
  const shared = new Set(independent(input) ? [] : checkout.affectedWorkspaces)
  for (const [name, sha] of heads) if (name !== checkout.workspace && revisions.has(sha)) shared.add(name)

  const roots = new Map<string, string>()
  let unknown = checkout.immutable
  for await (const tree of discoverJjWorkspaces(runner.ctx, runner, root, signal, { operation: op })) {
    if (!tree.name || !tree.head || heads.get(tree.name) !== tree.head || roots.has(tree.name)) throw unavailable()
    roots.set(tree.name, tree.path)
    if (await readProtection(runner, tree.path, signal, op) === undefined) unknown = true
  }
  let blocked: RevisionImpact['blocked'] = shared.size ? 'shared' : obstruction(input, source, destination, affected, files)
    ?? (unknown || roots.size !== heads.size ? 'unknown' : null)
  // New always switches the checkout. Other rewrites can skip the working
  // copy only when they leave @ intact and need no Git bookmark export.
  const changing = affected.flatMap(row => row.bookmarks)
  const side = (action === 'abandon' || action === 'rebase' || action === 'squash' || action === 'split')
    && !revisions.has(input.head) && !changing.length && await hasGitMarker(runner.ctx, root, signal)
  let guard: Awaited<ReturnType<typeof guardCheckout>> | undefined
  if (!independent(input) && !side && !blocked) {
    try {
      guard = await guardCheckout(runner, root, signal, view, changing)
    } catch (error) {
      if (!(error instanceof VcsError) || error.code !== 'worktree-dirty') throw error
      blocked = 'gitIndex'
    }
  }
  const mayAbandon = view.discardable && !checkout.immutable && (action === 'insertBefore'
    || (action === 'insertAfter' && target !== input.head))
  const bookmarks = [...new Set(affected.filter(row => row.sha !== target).flatMap(row => row.bookmarks))].sort()
  const summary = { workspace: checkout.workspace, head: input.head, source: point(source),
    ...(destination && { destination: point(destination) }), affected: affected.length, affectedWorkspaces: [...shared].sort(),
    bookmarks, mayAbandon, files, blocked }
  const context = independent(input) ? await workspaceOperation(runner, root, signal, op, checkout.workspace)
    : side ? op : guard?.fingerprint
  const fingerprint = createHash('sha256').update(JSON.stringify([scope, action, context, !!input.descendants, !!input.retainBookmarks,
    summary, affected.map(row => [row.sha, row.bookmarks])])).digest('hex')
  const impact: RevisionImpact = { ...summary, fingerprint }
  return { impact, view, roots, revisions, range, guard }
}

export type RevisionInspection = Awaited<ReturnType<typeof inspectRevision>>

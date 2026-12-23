/** Attribute recorded turn changes to the graphs that this session can open. */
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import type { TurnOutsideChanges, TurnRepository } from '../core/protocol.js'
export type { TurnRepository } from '../core/protocol.js'
import type { AtelierHost, AtelierTurnFile } from './host.js'
import { isPathWithin } from './paths.js'
import { markersAt } from './repositories.js'

interface GraphRepository {
  path: string
  name: string
  worktrees?: readonly { path: string }[]
}

/** Bound lookup work even when the recorder's configurable listing cap is raised. */
const MAX_FILES = 500
const MAX_DEPTH = 64

/** Every directory the listing opens a graph for: repository roots, then their other worktrees. */
function graphRoots(repositories: readonly GraphRepository[]): Map<string, GraphRepository> {
  const roots = new Map<string, GraphRepository>()
  for (const repo of repositories) {
    roots.set(repo.path, repo)
    for (const tree of repo.worktrees ?? []) if (!roots.has(tree.path)) roots.set(tree.path, repo)
  }
  return roots
}

/** Resolve one recorded path, or null when it is malformed or a relative path escapes `cwd`. */
function recordedPath(cwd: string, path: unknown): string | null {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) return null
  const absolute = resolve(cwd, path)
  return isAbsolute(path) || isPathWithin(cwd, absolute) ? absolute : null
}

/**
 * Select the recorded files outside `scope` and every listed repository.
 *
 * `cwd` is the directory the recorded paths are relative to, which differs from
 * `scope` once a session works elsewhere. The enclosing repository and sibling
 * worktrees can lie above or beside `scope`; their graphs show those files, so
 * they do not count as outside. A malformed path is left in the turn's totals.
 */
export function outsideTurnChanges(
  scope: string, cwd: string, files: readonly AtelierTurnFile[], repositories: readonly GraphRepository[],
): TurnOutsideChanges | null {
  const inside = [scope, ...graphRoots(repositories).keys()]
  const outside = files.flatMap((file, index) => {
    const absolute = recordedPath(cwd, file?.path)
    return absolute === null || inside.some(root => root === absolute || isPathWithin(root, absolute)) ? [] : [{ file, index }]
  })
  if (outside.length === 0) return null
  return {
    files: outside.map(({ index }) => index),
    added: outside.reduce((sum, { file }) => sum + (file.added ?? 0), 0),
    deleted: outside.reduce((sum, { file }) => sum + (file.deleted ?? 0), 0),
  }
}

/** Rank the listed repositories by how many recorded files each one owns. */
export async function recommendTurnRepositories(
  ctx: AtelierHost, cwd: string, files: readonly AtelierTurnFile[], repositories: readonly GraphRepository[], signal: AbortSignal,
): Promise<TurnRepository[]> {
  const roots = graphRoots(repositories)
  const admitted = [...roots.keys()]
  const memo = new Map<string, GraphRepository | null>(roots)
  const seen = new Set<string>()
  const counts = new Map<GraphRepository, number>()
  for (const file of files.slice(0, MAX_FILES)) {
    signal.throwIfAborted()
    const absolute = recordedPath(cwd, file?.path)
    if (absolute === null) continue
    if (seen.has(absolute) || (!roots.has(absolute) && !admitted.some(root => isPathWithin(root, absolute)))) continue
    // The recorder already canonicalizes captured paths. Keep the recorded path
    // for deleted files and symlink entries instead of resolving today's target.
    seen.add(absolute)
    const visited: string[] = []
    let owner: GraphRepository | null = null
    let directory = roots.has(absolute) ? absolute : dirname(absolute)
    for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
      const known = memo.get(directory)
      if (known !== undefined) {
        owner = known
        break
      }
      visited.push(directory)
      const name = directory.split(sep).at(-1)
      // An unlisted nested repository must not be attributed to its parent.
      if (name === '.git' || name === '.jj' || (await markersAt(ctx, directory, signal)).length > 0) break
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
    // A depth-budget miss is not a result for nearer descendants of a root.
    if (visited.length < MAX_DEPTH) for (const path of visited) memo.set(path, owner)
    if (owner !== null) counts.set(owner, (counts.get(owner) ?? 0) + 1)
  }
  // Stable sort keeps the panel's discovery order for ties, without inspecting
  // unrelated pre-existing changes merely to rank this turn's recommendations.
  return repositories.flatMap(repo => {
    const count = counts.get(repo)
    return count === undefined ? [] : [{ path: repo.path, name: repo.name, files: count }]
  }).sort((a, b) => b.files - a.files)
}

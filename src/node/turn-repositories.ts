/** Attribute recorded turn changes to the graphs that this session can open. */
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { mapLimited } from '@miorin/workspace-repositories/node'
import { CONCURRENCY } from '../core/concurrency.js'
import { errorCode, isAbortError } from '../core/errors.js'
import type { TurnChangeGroup, TurnRepository } from '../core/protocol.js'
import type { AtelierHost, AtelierTurnFile } from './host.js'
import { isPathWithin } from './paths.js'
import { markersAt } from './repositories.js'
import type { VcsBackend } from './vcs/index.js'

interface GraphRepository {
  path: string
  name: string
  vcs: string | undefined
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

/** Keep original indices in recorder order, even when several checkouts contribute. */
function group(files: readonly AtelierTurnFile[], indices: number[]): TurnChangeGroup {
  return {
    files: indices.sort((a, b) => a - b),
    added: indices.reduce((sum, i) => sum + (files[i].added ?? 0), 0),
    deleted: indices.reduce((sum, i) => sum + (files[i].deleted ?? 0), 0),
  }
}

/** Stop at the nearest repository boundary, including unlisted nested repositories. */
async function owningRoot(
  ctx: AtelierHost, start: string, memo: Map<string, string | null>, signal: AbortSignal,
): Promise<string | null> {
  const visited: string[] = []
  let owner: string | null = null
  let directory = start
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
  return owner
}

export interface TurnAttribution {
  graphs: TurnRepository[]
  ignored?: TurnChangeGroup
  outside?: TurnChangeGroup
}

interface TurnContext {
  cwd: string
  repositories: readonly GraphRepository[]
  git: VcsBackend | undefined
  warn: (text: string) => void
}

/** Resolve paths from the recorded cwd, which may differ from the current scope. */
export async function attributeTurnChanges(
  ctx: AtelierHost, cwd: string, files: readonly AtelierTurnFile[], signal: AbortSignal,
  { cwd: scope, repositories, git, warn }: TurnContext,
): Promise<TurnAttribution> {
  const roots = graphRoots(repositories)
  const admitted = [...roots.keys()]
  // Keep the checkout root until ignore rules have been applied. Siblings share a graph but not an index.
  const memo = new Map<string, string | null>(admitted.map(root => [root, root]))
  const batches = new Map<string, Map<string, number[]>>()
  const outside: number[] = []
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted()
    const absolute = recordedPath(cwd, file?.path)
    if (absolute === null) continue
    if (!roots.has(absolute) && !admitted.some(root => isPathWithin(root, absolute))) {
      if (absolute !== scope && !isPathWithin(scope, absolute)) outside.push(index)
      continue
    }
    if (index >= MAX_FILES) continue
    // The recorder already canonicalizes captured paths. Keep the recorded path
    // for deleted files and symlink entries instead of resolving today's target.
    const owner = await owningRoot(ctx, roots.has(absolute) ? absolute : dirname(absolute), memo, signal)
    if (owner === null) continue
    const paths = batches.get(owner) ?? new Map<string, number[]>()
    const path = relative(owner, absolute).split(sep).join('/')
    const indices = paths.get(path) ?? []
    indices.push(index)
    paths.set(path, indices)
    batches.set(owner, paths)
  }

  const ignored: number[] = []
  const counts = new Map<GraphRepository, number>()
  await mapLimited([...batches], CONCURRENCY.repositories, async ([root, paths]) => {
    const repo = roots.get(root)!
    let matches = new Set<string>()
    if (repo.vcs === 'git' && git?.ignoredPaths) {
      try {
        // A recorded checkout root itself has no file path to pass to Git.
        matches = await git.ignoredPaths(root, [...paths.keys()].filter(Boolean), signal)
      } catch (error) {
        if (signal.aborted || isAbortError(error)) throw error
        warn(`turn ignore check: ${errorCode(error) ?? 'internal'}`)
      }
    }
    for (const [path, indices] of paths) {
      if (matches.has(path)) ignored.push(...indices)
      else counts.set(repo, (counts.get(repo) ?? 0) + 1)
    }
  })
  // Stable sort keeps the panel's discovery order for ties, without inspecting
  // unrelated pre-existing changes merely to rank this turn's recommendations.
  const graphs = repositories.flatMap(repo => {
    const count = counts.get(repo)
    return count === undefined ? [] : [{ path: repo.path, name: repo.name, files: count }]
  }).sort((a, b) => b.files - a.files)
  return {
    graphs,
    ...(ignored.length > 0 && { ignored: group(files, ignored) }),
    ...(outside.length > 0 && { outside: group(files, outside) }),
  }
}

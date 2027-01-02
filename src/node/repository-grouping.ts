/**
 * Grouping discovered repositories under session-allowed anchor entries.
 */

import { mapLimited } from '@miorin/workspace-repositories/node'

import type { AtelierHost } from './host.js'
import { CONCURRENCY } from '../core/concurrency.js'
import { errorCode, isAbortError } from '../core/errors.js'
import type { GitOverviewWorktrees } from './git/overview.js'
import { repositoryName, sameRepoPath } from './paths.js'
import type { DiscoveredRepository } from './repositories.js'
import type { BackendRegistry, VcsCapabilities } from './vcs/index.js'
import { worktreeInUse, worktreeSessionDirectories } from './worktree-ops.js'
import type { Worktree } from './git/worktrees.js'

/** Most related worktrees the repository picker shows for one session. */
export const WORKTREE_MAX = 50

/** One discovered repository as the picker answer groups it. */
export interface GroupedRepository {
  path: string
  name: string
  enclosing: boolean
  vcs: string | undefined
  availableVcs: string[]
  sources: DiscoveredRepository['sources']
  commonDir?: string
  capabilities: VcsCapabilities | undefined
  worktrees?: Worktree[]
}

/** Group checkouts of the same backend and store under a session-allowed anchor. */
export async function groupRepositories(
  ctx: AtelierHost,
  backends: BackendRegistry,
  roots: DiscoveredRepository[],
  signal: AbortSignal,
) {
  // Keep complete backend results separate from the picker's synthetic anchors and shared sibling budget.
  const gitWorktrees = new Map<string, GitOverviewWorktrees>()
  const probed = await mapLimited(roots, CONCURRENCY.discovery, async repo => {
    const backend = repo.vcs === undefined ? undefined : backends.get(repo.vcs)
    if (typeof backend?.worktrees !== 'function') return { repo, entry: { ...repo, capabilities: backend?.capabilities } as GroupedRepository, trees: null as Worktree[] | null, forgotten: false, truncated: false }
    const entry: GroupedRepository = { ...repo, capabilities: backend.capabilities }
    const trees: Worktree[] = []
    let truncated = false
    try {
      const lifecycle = await backend.lifecycleInfo?.(repo.path, signal)
      if (lifecycle?.forgotten === true) return { repo, entry, trees: null, forgotten: true, truncated: false }
      entry.capabilities = lifecycle?.capabilities ?? backend.capabilities
      const commonDir = await backend.commonDir(repo.path, signal)
      if (commonDir !== null) {
        for await (const tree of backend.worktrees(repo.path, signal, { commonDir })) {
          trees.push(tree)
          if (trees.length > WORKTREE_MAX + 1) {
            truncated = true
            break
          }
        }
        if (repo.vcs === 'git' && !truncated && trees.length > 0 && sameRepoPath(trees[0].path, repo.path)) {
          gitWorktrees.set(repo.path, { commonDir, trees })
        }
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      if (errorCode(error) === 'output-too-large') truncated = true
    }
    return { repo, entry, trees, forgotten: false, truncated }
  })

  const hasSiblings = probed.some(item => item.trees?.some(tree => !sameRepoPath(tree.path, item.repo.path)) === true)
  const sessionDirectories = hasSiblings
    ? await worktreeSessionDirectories(ctx, signal).catch(error => {
      if (signal.aborted || isAbortError(error)) throw error
      return null
    })
    : null

  const repositories: GroupedRepository[] = []
  let siblings = 0
  let worktreesTruncated = false
  for (const { repo, entry, trees, forgotten, truncated } of probed) {
    if (trees === null) {
      if (!forgotten) repositories.push(entry)
      continue
    }
    // Keep independently discovered roots when their store cannot supply a
    // verified path for them (for example an old Jujutsu registration).
    const group = repositories.find(item => item.vcs === repo.vcs
      && item.worktrees?.some(tree => sameRepoPath(tree.path, repo.path)))
    if (group !== undefined) {
      for (const source of repo.sources) {
        if (!group.sources.some(item => item.kind === source.kind && item.path === source.path)) group.sources.push(source)
      }
      continue
    }
    const worktrees: Worktree[] = [{ path: repo.path, name: repo.name, branch: null, head: null }]
    worktreesTruncated ||= truncated
    for (const tree of trees) {
      if (sameRepoPath(tree.path, repo.path)) {
        worktrees[0] = { ...tree, name: tree.name ?? repo.name, canRemove: false, canForget: false }
      } else if (!worktrees.some(existing => sameRepoPath(existing.path, tree.path))) {
        if (siblings === WORKTREE_MAX) {
          worktreesTruncated = true
          break
        }
        siblings += 1
        const inUse = sessionDirectories === null ? undefined : await worktreeInUse(ctx, tree.path, sessionDirectories, signal).catch(error => {
          if (signal.aborted || isAbortError(error)) throw error
          return undefined
        })
        const eligible = tree.primary === false && !tree.locked && inUse === false
        worktrees.push({ ...tree, name: tree.name ?? repositoryName(tree.path), inUse,
          canRemove: eligible && entry.capabilities?.worktreeRemove === true,
          canForget: eligible && entry.capabilities?.worktreeForget === true })
      }
    }
    repositories.push({ ...entry, worktrees })
  }
  return { repositories, worktreesTruncated, gitWorktrees }
}

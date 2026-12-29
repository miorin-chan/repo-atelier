/** A page is meaningful only in the local history that supplied its offset. */
import type { CommitNode } from '../core/protocol.js'
import { ApiError, failureOf, type GitViewApi } from './api.js'

const PAGE_SIZE = 300

export interface GitViewLog {
  commits: readonly CommitNode[]
  historyVersion: string
  head?: string | null
  next: number | null
  truncated: boolean
}

/** Refresh the previously read depth atomically, or extend it by one page. */
export async function readGitViewLog(
  api: Pick<GitViewApi, 'log'>, root: string, ref: string, depth: number, previous: GitViewLog | undefined, signal: AbortSignal,
): Promise<GitViewLog> {
  if (previous?.next === null) return previous
  const target = previous ? previous.commits.length + PAGE_SIZE : Math.max(PAGE_SIZE, depth)
  let base = previous
  for (let attempt = 0; ; attempt++) {
    try {
      const commits = [...(base?.commits ?? [])]
      let skip = base?.next ?? 0
      let historyVersion = base?.historyVersion
      let head = base?.head
      for (;;) {
        signal.throwIfAborted()
        const page = await api.log(root, { ref, skip, limit: PAGE_SIZE, historyVersion }, signal)
        signal.throwIfAborted()
        if (!page.historyVersion || (historyVersion !== undefined && historyVersion !== page.historyVersion)) {
          throw new ApiError('ref-stale', 'The local history changed.', 409)
        }
        historyVersion = page.historyVersion
        if (!skip) head = page.worktreeHeads?.find(tree => tree.path === root)?.head
        commits.push(...page.commits)
        const next = !page.truncated && page.commits.length >= PAGE_SIZE ? page.nextSkip : null
        if (next === null || commits.length >= target) return { commits, historyVersion, head, next, truncated: page.truncated }
        skip = next
      }
    } catch (error) {
      if (signal.aborted || attempt > 0 || failureOf(error).code !== 'ref-stale') throw error
      // The old offset no longer identifies the next commit. Retry once from the new tips.
      base = undefined
    }
  }
}

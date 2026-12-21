import { BATCH_CONCURRENCY_DEFAULT } from '../../core/repository-config-limits.js'
import type { FetchAnswer, SyncAnswer } from '../api.js'
import type { RepoWriteResult } from '../useRepoActions.js'

export interface BatchSyncResult {
  succeeded: number
  failed: string[]
  skipped: number
  pushed: number
  pulled: number
}

async function runBatch<T>(
  repositories: readonly string[],
  total: number,
  execute: (repo: string) => Promise<RepoWriteResult<T>>,
  onSuccess: (value: T, result: BatchSyncResult) => void,
  concurrency = BATCH_CONCURRENCY_DEFAULT,
): Promise<BatchSyncResult> {
  const targets = [...new Set(repositories)]
  const failed = new Set<string>()
  const result: BatchSyncResult = { succeeded: 0, failed: [], skipped: total - targets.length, pushed: 0, pulled: 0 }
  const workers = Math.min(targets.length, Math.max(1, Math.trunc(concurrency) || 1))
  let next = 0
  const worker = async () => {
    while (next < targets.length) {
      const repo = targets[next++]
      const write = await execute(repo)
      if (!write.started) result.skipped++
      else if (!write.ok) failed.add(repo)
      else onSuccess(write.value, result)
    }
  }
  await Promise.all(Array.from({ length: workers }, worker))
  result.failed = targets.filter(repo => failed.has(repo))
  return result
}

/** Sync repositories with bounded concurrency, keeping remote operations independent. */
export function runBatchSync(
  repositories: readonly string[],
  total: number,
  sync: (repo: string) => Promise<RepoWriteResult<SyncAnswer>>,
  concurrency = BATCH_CONCURRENCY_DEFAULT,
): Promise<BatchSyncResult> {
  return runBatch(repositories, total, sync, (value, result) => {
    result.succeeded++
    result.pushed += value.pushed
    result.pulled += value.pulled
  }, concurrency)
}

/** Fetch remotes with bounded concurrency across eligible Git repositories in the overview. */
export function runBatchFetch(
  repositories: readonly string[],
  total: number,
  fetchRepo: (repo: string) => Promise<RepoWriteResult<FetchAnswer>>,
  concurrency = BATCH_CONCURRENCY_DEFAULT,
): Promise<BatchSyncResult> {
  return runBatch(repositories, total, fetchRepo, (value, result) => {
    if (value.outcome === 'fetched') result.succeeded++
    else result.skipped++
  }, concurrency)
}

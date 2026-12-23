import {
  DIRECTORY_CHECK_MAX,
  parseDiscoveryTruncation,
  parseRepositoryLimit,
  REPOSITORY_CONFIG_PATH_MAX,
  REPOSITORY_LIMIT_DEFAULT,
} from '@miorin/workspace-repositories/core'
import type { DiscoveryTruncation, RepositoryLimit } from '@miorin/workspace-repositories/core'

export {
  DIRECTORY_CHECK_MAX,
  parseDiscoveryTruncation,
  parseRepositoryLimit,
  REPOSITORY_CONFIG_PATH_MAX,
  REPOSITORY_LIMIT_DEFAULT,
}
export type { DiscoveryTruncation, RepositoryLimit }

/** Repositories one batch sync or fetch runs at once: bounds and default. */
export const BATCH_CONCURRENCY_MIN = 1
export const BATCH_CONCURRENCY_MAX = 6
export const BATCH_CONCURRENCY_DEFAULT = 4

/** Parse a batch concurrency count; `undefined` when outside `1..6`. */
export function parseBatchConcurrency(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= BATCH_CONCURRENCY_MIN && (value as number) <= BATCH_CONCURRENCY_MAX
    ? value as number
    : undefined
}

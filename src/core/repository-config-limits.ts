/** Maximum number of entries in each repository discovery path list. */
export const REPOSITORY_CONFIG_PATH_MAX = 50

/** Repositories one discovery lists when the configuration names no limit. */
export const REPOSITORY_LIMIT_DEFAULT = 50

/**
 * Directories one discovery checks for a repository marker.
 *
 * This bound holds whatever the repository limit is, so it is also the largest
 * numeric limit: discovery can never list more repositories than it checks.
 */
export const DIRECTORY_CHECK_MAX = 1000

/** Repositories one batch sync or fetch runs at once: bounds and default. */
export const BATCH_CONCURRENCY_MIN = 1
export const BATCH_CONCURRENCY_MAX = 6
export const BATCH_CONCURRENCY_DEFAULT = 4

/** How many repositories one discovery may list. */
export type RepositoryLimit = number | 'unlimited'

/** The bound that stopped one discovery before it listed every repository. */
export type DiscoveryTruncation = 'repository-limit' | 'directory-limit'

/** Parse a repository limit; `undefined` when the value is neither a count in range nor `"unlimited"`. */
export function parseRepositoryLimit(value: unknown): RepositoryLimit | undefined {
  if (value === 'unlimited') return value
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= DIRECTORY_CHECK_MAX
    ? value as number
    : undefined
}

/** Parse a batch concurrency count; `undefined` when outside `1..6`. */
export function parseBatchConcurrency(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= BATCH_CONCURRENCY_MIN && (value as number) <= BATCH_CONCURRENCY_MAX
    ? value as number
    : undefined
}

/** Read the truncation a listing reports; anything else means the list is complete. */
export function parseDiscoveryTruncation(value: unknown): DiscoveryTruncation | null {
  return value === 'repository-limit' || value === 'directory-limit' ? value : null
}

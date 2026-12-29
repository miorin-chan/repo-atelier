/**
 * Input shapes the routes accept: repository-relative file paths, repository
 * queries, and commit ids.
 */

import { repositoryName, validateRelPath, validateRepoPath } from '@miorin/workspace-repositories/core'
import { isPathWithin, sameRepoPath } from '@miorin/workspace-repositories/node'

export { isPathWithin, repositoryName, sameRepoPath, validateRelPath, validateRepoPath }

/** The empty tree every SHA-1 repository shares; a root commit diffs against it. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** A full object id: 40 hex characters for SHA-1, 64 for SHA-256. */
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

/** What the client may send as an abbreviated commit id. */
const INPUT_SHA = /^[0-9a-fA-F]{7,64}$/u

/** A worktree path Git itself would refuse to track: one with a `.git` segment. */
export function isGitMetadataPath(path: string): boolean {
  return path.split('/').some(part => part.toLowerCase() === '.git')
}

/** A path inside the metadata of either backend, which no working-tree write may reach. */
export function isRepositoryMetadataPath(path: string): boolean {
  return isGitMetadataPath(path) || path.split('/').some(part => part.toLowerCase() === '.jj')
}

/** Accept one abbreviated or full commit id. */
export function validateSha(value: unknown): string | undefined {
  if (typeof value !== 'string' || !INPUT_SHA.test(value)) return undefined
  return value.toLowerCase()
}

/** Whether a string is a full object id, as git prints one. */
export function isFullSha(value: unknown): value is string {
  return typeof value === 'string' && FULL_SHA.test(value)
}

/** Prefix a validated repository-relative path with Git's `literal` pathspec magic. */
export function literalPathspec(path: string): string {
  return `:(literal)${path}`
}

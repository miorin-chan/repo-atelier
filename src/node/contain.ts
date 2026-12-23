/**
 * Filesystem containment for one repository-relative path.
 */

import { join } from 'node:path'

import { canonicalDirectory as workspaceCanonicalDirectory } from '@miorin/workspace-repositories/node'

import type { AtelierHost, AtelierFsTarget } from './host.js'
import { badRequest, VcsError } from '../core/errors.js'

/** Resolve a live directory through the Host filesystem capability. */
export function canonicalDirectory(
  ctx: AtelierHost,
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  return workspaceCanonicalDirectory(ctx.fs, path, signal)
}

/**
 * Resolve one repository-relative path, requiring its canonical target to sit
 * inside the canonical repository root.
 */
export async function containPath(
  ctx: AtelierHost,
  root: string,
  rel: string,
  signal?: AbortSignal,
): Promise<AtelierFsTarget> {
  let repoTarget
  try {
    repoTarget = await ctx.fs.resolve(root, { signal })
  } catch {
    throw new VcsError('internal', 'The repository could not be opened.')
  }
  let target
  try {
    target = await ctx.fs.resolve(join(root, rel), { signal })
  } catch {
    throw badRequest('The path does not resolve inside the repository.')
  }
  if (!ctx.fs.contains(repoTarget, target)) {
    throw badRequest('The path is outside the repository.')
  }
  return target
}

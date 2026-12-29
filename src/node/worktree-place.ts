/**
 * Where a write to a working-tree path lands.
 *
 * A path is contained twice: inside the repository, like every read, and
 * inside the scope's working directory, which bounds what a scope may write
 * even when its repository starts further up. Its parent directory is
 * resolved through symbolic links and the entry itself is not, so a write
 * names the entry the checkout really holds and never follows a link into
 * repository metadata.
 */

import { basename, dirname, join, relative, sep } from 'node:path'

import type { AtelierFsTarget, AtelierHost } from './host.js'

import { badRequest, VcsError } from '../core/errors.js'
import { containPath } from './contain.js'
import { isRepositoryMetadataPath } from './paths.js'

/** The checkout and the scope one write runs in. */
export interface EditPlace {
  scopeId: string
  /** The scope's working directory. */
  cwd: string
  /** The checkout's root. */
  root: string
}

/** One entry of the checkout a write may touch. */
export interface PlacedEntry {
  /** Repository-relative path, without a trailing slash, as the checkout holds it. */
  path: string
  /** Its place on disk; only the last segment may be a symbolic link. */
  file: string
  /** The scope's working directory. */
  workspace: AtelierFsTarget
}

/** Resolve one repository-relative path for writing. The entry, and its parents, need not exist yet. */
export async function placeEntry(ctx: AtelierHost, { cwd, root }: EditPlace, rel: string, signal: AbortSignal): Promise<PlacedEntry> {
  const refuseMetadata = (path: string) => {
    if (isRepositoryMetadataPath(path)) throw badRequest('The path names repository metadata, not a working-tree file.')
  }
  refuseMetadata(rel)
  const [workspace, checkout] = await Promise.all([ctx.fs.resolve(cwd, { signal }), ctx.fs.resolve(root, { signal })])
  const parent = dirname(rel)
  const directory = parent === '.' ? checkout : await containPath(ctx, root, parent, signal)
  if (!ctx.fs.contains(workspace, directory)) {
    throw new VcsError('file-outside-scope', 'The file is outside the working directory of this session.')
  }
  const file = join(ctx.fs.processPath(directory), basename(rel))
  const path = relative(ctx.fs.processPath(checkout), file).split(sep).join('/')
  refuseMetadata(path)
  return { path, file, workspace }
}

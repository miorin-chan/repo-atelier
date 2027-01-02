/**
 * Guard direct `node:fs` access when the host translates process paths onto a
 * different filesystem view.
 */

import { VcsError } from '../core/errors.js'
import type { AtelierFileSystem } from './host.js'
import { sameRepoPath } from './paths.js'

/** Refuse direct `node:fs` calls when `fs.processPathFromHostPath` remaps `processPath`. */
export function requireDirectHostFs(
  fs: AtelierFileSystem,
  processPath: string,
  onTranslated?: () => never,
): void {
  if (typeof fs.processPathFromHostPath !== 'function') return
  const mapped = fs.processPathFromHostPath(processPath)
  if (mapped !== undefined && sameRepoPath(mapped, processPath)) return
  if (onTranslated !== undefined) onTranslated()
  throw new VcsError('internal', 'Direct host filesystem access is unavailable when paths are translated.')
}

/** Protect files outside the index before a reset that bypasses Git's checkout safeguards. */

import { isAbsolute, join } from 'node:path'
import { FileActionError, VcsError } from '../core/errors.js'
import type { GitRunner } from './git.js'
import { isGitMetadataPath } from './paths.js'

/** Let Git check ignored paths at checkout time. A parent operation never checks out submodule worktrees. */
export const SWITCH = ['switch', '--no-overwrite-ignore', '--no-recurse-submodules', '--quiet'] as const
export const MERGE = ['merge', '--no-overwrite-ignore', '--quiet'] as const

/** Reject incomplete listings, including Git warnings about directories it could not read. */
async function paths(git: GitRunner, root: string, args: string[], signal: AbortSignal): Promise<string[]> {
  const { stdout, stderr } = await git.ok(args, { cwd: root, signal })
  if (stderr !== '' || stdout.includes('\ufffd') || (stdout !== '' && !stdout.endsWith('\0'))) {
    throw new VcsError('commit-blocked', 'The files affected by this reset could not be checked.')
  }
  return stdout.split('\0').filter(Boolean)
}

/** Include the path itself. A file at any of these locations blocks the other tree. */
function* prefixes(path: string): Generator<string> {
  for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) yield path.slice(0, end)
  yield path
}

/** Consider possible filesystem aliases, then check the actual spelling on disk. */
function pathKey(path: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? path.normalize('NFC').toUpperCase() : path
}

/** A new file below an untracked directory may be a harmless sibling. Never follow a link. */
async function checkDestination(git: GitRunner, root: string, path: string, signal: AbortSignal): Promise<void> {
  if (isAbsolute(path) || isGitMetadataPath(path) || path.split('/').some(part =>
    part === '' || part === '.' || part === '..' || (process.platform === 'win32' && /[\\:]/u.test(part)))) {
    throw new VcsError('commit-blocked', 'The target contains an unsafe path.')
  }
  for (const prefix of prefixes(path)) {
    signal.throwIfAborted()
    const entry = await git.ctx.fs.lstat(join(root, prefix), undefined, signal)
    if (entry === undefined) return
    if (entry.type !== 'directory' || prefix === path) throw new FileActionError('checkout-obstructed', prefix)
  }
}

/**
 * `--others` without exclusions includes ignored files. `--killed` also covers
 * a directory on disk in place of a file still tracked in both trees. Collapse
 * untracked directories so a large ignored build tree does not fill stdout.
 */
export async function requireSafeHardReset(git: GitRunner, root: string, sha: string, signal: AbortSignal): Promise<void> {
  const local = await paths(git, root, [
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    'ls-files', '--others', '--killed', '--directory', '--no-empty-directory', '-z',
  ], signal)
  if (local.length === 0) return

  const target = await paths(git, root, ['ls-tree', '-r', '-z', '--name-only', sha], signal)
  const occupied = new Set<string>()
  const containingDirectories = new Set<string>()
  for (const entry of local) {
    const path = pathKey(entry.endsWith('/') ? entry.slice(0, -1) : entry)
    occupied.add(path)
    for (const prefix of prefixes(path)) if (prefix !== path) containingDirectories.add(prefix)
  }

  // Check both directions: a target replacing a directory with local children,
  // and a target at or below an untracked file, link or collapsed directory.
  for (const path of target) {
    const key = pathKey(path)
    if (containingDirectories.has(key) || Array.from(prefixes(key)).some(prefix => occupied.has(prefix))) {
      await checkDestination(git, root, path, signal)
    }
  }
}

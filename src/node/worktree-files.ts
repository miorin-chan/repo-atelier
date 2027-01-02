/**
 * What a checkout holds on disk, whether or not a backend records it.
 */

import { join } from 'node:path'

import { plainPath } from '../core/files.js'
import { finishListing, unfoldChains } from '../core/tree.js'
import type { TreeListing } from '../core/tree.js'
import type { AtelierFileSystem } from './host.js'
import { isRepositoryMetadataPath } from './paths.js'

/** Fail closed once directory traversal gets too deep or visits too many directories. */
export const HOLDS_FILE_MAX_DEPTH = 64
export const HOLDS_FILE_MAX_DIRS = 4_096

/** Whether anything but directories lies below one directory. Unreadable entries, symlinks, and exceeded bounds count as holding something. */
export async function holdsFile(
  fs: AtelierFileSystem,
  directory: string,
  signal: AbortSignal,
  depth = 0,
  visited = { dirs: 0 },
): Promise<boolean> {
  signal.throwIfAborted()
  if (depth >= HOLDS_FILE_MAX_DEPTH || visited.dirs >= HOLDS_FILE_MAX_DIRS) return true
  visited.dirs += 1
  const info = await fs.lstat(directory, undefined, signal).catch(() => undefined)
  if (info?.type !== 'directory') return true
  const target = await fs.resolve(directory, { signal }).catch(() => undefined)
  if (target === undefined) return true
  const children = await fs.listDir(target, signal).catch(() => undefined)
  if (children === undefined) return true
  for (const child of children) {
    signal.throwIfAborted()
    const childPath = join(directory, child.name)
    // Always lstat before traversing because listDir may follow symlinks.
    const childInfo = await fs.lstat(childPath, undefined, signal).catch(() => undefined)
    if (childInfo?.type !== 'directory') return true
    if (await holdsFile(fs, childPath, signal, depth + 1, visited)) return true
  }
  return false
}

/**
 * The entries at and below some paths of a checkout that `recorded` does not
 * name. A directory without a recorded file is one entry, ending with a slash,
 * so a large ignored directory costs one look. Repositories nested in recorded
 * directories are reported too.
 */
export async function unrecordedOnDisk(
  fs: AtelierFileSystem,
  root: string,
  paths: readonly string[],
  recorded: readonly string[],
  signal: AbortSignal,
): Promise<{ paths: string[], nested: string | null }> {
  const files = new Set(recorded)
  const dirs = new Set(recorded.flatMap(path => {
    const parts = path.split('/')
    return parts.slice(1).map((_, at) => parts.slice(0, at + 1).join('/'))
  }))
  const found: string[] = []
  let nested: string | null = null
  const pending = [...paths].reverse()
  while (pending.length > 0) {
    signal.throwIfAborted()
    const path = pending.pop()!
    const full = join(root, path)
    const info = await fs.lstat(full, undefined, signal)
    if (info === undefined || files.has(path)) continue
    if (info.type !== 'directory') {
      found.push(path)
      continue
    }
    const target = await fs.resolve(full, { signal })
    const names = (await fs.listDir(target, signal)).map(entry => entry.name)
    if (names.includes('.git')) nested ??= path
    if (dirs.has(path)) pending.push(...names.sort().reverse().map(name => `${path}/${name}`))
    else if (await holdsFile(fs, full, signal)) found.push(`${path}/`)
  }
  return { paths: found, nested }
}

/** Directories directly inside `dir` that hold no file at any depth. */
async function emptyDirsIn(fs: AtelierFileSystem, root: string, dir: string, signal: AbortSignal): Promise<string[]> {
  const fullDir = join(root, dir)
  const info = await fs.lstat(fullDir, undefined, signal).catch(() => undefined)
  if (info?.type !== 'directory') return []
  const target = await fs.resolve(fullDir, { signal }).catch(() => undefined)
  if (target === undefined) return []
  const children = await fs.listDir(target, signal).catch(() => [])
  const found: string[] = []
  for (const child of children) {
    if (isRepositoryMetadataPath(child.name)) continue
    const childPath = join(fullDir, child.name)
    const childInfo = await fs.lstat(childPath, undefined, signal).catch(() => undefined)
    if (childInfo?.type === 'directory' && !await holdsFile(fs, childPath, signal)) found.push(child.name)
  }
  return found
}

/** Whether every segment of a path is a directory of the checkout, without following a link. */
async function isRealDir(fs: AtelierFileSystem, root: string, dir: string, signal: AbortSignal): Promise<boolean> {
  const parts = plainPath(dir).split('/')
  for (let depth = 1; depth <= parts.length; depth += 1) {
    if ((await fs.lstat(join(root, ...parts.slice(0, depth)), undefined, signal))?.type !== 'directory') return false
  }
  return true
}

/**
 * Add the empty directories on disk to a listing of recorded files. No
 * backend records them, but a reader who has just created one looks for it.
 */
export async function withEmptyDirs(
  fs: AtelierFileSystem,
  root: string,
  listing: TreeListing,
  signal: AbortSignal,
): Promise<TreeListing> {
  const { path } = listing
  if (path !== '' && !await isRealDir(fs, root, path, signal)) return listing
  const entries = listing.kind === 'dir'
    ? await unfoldChains(listing.entries, async (dir, next) => (await emptyDirsIn(fs, root, dir, signal)).some(name => name !== next))
    : []
  const known = new Set(entries.map(entry => entry.name.split('/')[0]))
  const empty = (await emptyDirsIn(fs, root, path, signal)).filter(name => !known.has(name))
  return finishListing(
    plainPath(path),
    [...entries, ...empty.map(name => ({ name, path: `${path}${name}/`, type: 'dir' as const }))],
    (listing.kind === 'dir' ? listing.total : 0) + empty.length,
  )
}

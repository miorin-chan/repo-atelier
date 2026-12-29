/**
 * What a checkout holds on disk, whether or not a backend records it.
 */

import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { errorCode } from '../core/errors.js'
import { plainPath } from '../core/files.js'
import { finishListing, unfoldChains } from '../core/tree.js'
import type { TreeListing } from '../core/tree.js'
import { isRepositoryMetadataPath } from './paths.js'

/** The entry at one path, without following a link; undefined when there is none. */
export async function entryAt(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined
    throw error
  }
}

/** Whether anything but directories lies below one directory. A directory that cannot be read counts as holding something. */
export async function holdsFile(directory: string, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  const children = await readdir(directory, { withFileTypes: true }).catch(() => undefined)
  if (children === undefined || children.some(child => !child.isDirectory())) return true
  for (const child of children) {
    if (await holdsFile(join(directory, child.name), signal)) return true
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
  root: string, paths: readonly string[], recorded: readonly string[], signal: AbortSignal,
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
    const info = await entryAt(join(root, path))
    if (info === undefined || files.has(path)) continue
    if (!info.isDirectory()) {
      found.push(path)
      continue
    }
    const names = await readdir(join(root, path))
    if (names.includes('.git')) nested ??= path
    if (dirs.has(path)) pending.push(...names.sort().reverse().map(name => `${path}/${name}`))
    else if (await holdsFile(join(root, path), signal)) found.push(`${path}/`)
  }
  return { paths: found, nested }
}

/** Directories directly inside `dir` that hold no file at any depth. */
async function emptyDirsIn(root: string, dir: string, signal: AbortSignal): Promise<string[]> {
  const children = await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])
  const found: string[] = []
  for (const child of children) {
    if (child.isDirectory() && !isRepositoryMetadataPath(child.name) && !await holdsFile(join(root, dir, child.name), signal)) found.push(child.name)
  }
  return found
}

/** Whether every segment of a path is a directory of the checkout, without following a link. */
async function isRealDir(root: string, dir: string): Promise<boolean> {
  const parts = plainPath(dir).split('/')
  for (let depth = 1; depth <= parts.length; depth += 1) {
    if ((await entryAt(join(root, ...parts.slice(0, depth))))?.isDirectory() !== true) return false
  }
  return true
}

/**
 * Add the empty directories on disk to a listing of recorded files. No
 * backend records them, but a reader who has just created one looks for it.
 */
export async function withEmptyDirs(root: string, listing: TreeListing, signal: AbortSignal): Promise<TreeListing> {
  const { path } = listing
  if (path !== '' && !await isRealDir(root, path)) return listing
  const entries = listing.kind === 'dir'
    ? await unfoldChains(listing.entries, async (dir, next) => (await emptyDirsIn(root, dir, signal)).some(name => name !== next))
    : []
  const known = new Set(entries.map(entry => entry.name.split('/')[0]))
  const empty = (await emptyDirsIn(root, path, signal)).filter(name => !known.has(name))
  return finishListing(
    plainPath(path),
    [...entries, ...empty.map(name => ({ name, path: `${path}${name}/`, type: 'dir' as const }))],
    (listing.kind === 'dir' ? listing.total : 0) + empty.length,
  )
}

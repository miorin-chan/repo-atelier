/**
 * Files that moved in the working tree and are not staged.
 *
 * Git looks for renames between two trees or a tree and the index. A move on
 * disk is neither: status reports the old name as deleted and the new one as
 * untracked. Content that is still identical tells the two belong together,
 * whoever moved the file, so the pair reads as one rename.
 */

import { join } from 'node:path'

import type { AtelierHost } from '../host.js'

import type { StatusEntry } from '../../core/status.js'
import type { GitRunner } from './runner.js'

/** Most untracked files one status read compares; more than this is no longer a handful of moves. */
const CANDIDATE_MAX = 500

/** Bytes one file, and all files together, may have to be read for the comparison. */
const FILE_MAX_BYTES = 4 * 1024 * 1024
const TOTAL_MAX_BYTES = 32 * 1024 * 1024

/** Output of the untracked listing: enough for the candidates, so a longer list is cut and skipped. */
const LIST_MAX_BYTES = 256 * 1024

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** The blob each regular file would be stored as, after the filters its path has. */
async function blobsOf(ctx: AtelierHost, git: GitRunner, root: string, paths: readonly string[], signal: AbortSignal): Promise<Map<string, string>> {
  let total = 0
  const readable: string[] = []
  for (const path of paths) {
    // The command reads one path per line.
    if (path.includes('\n')) continue
    const info = await ctx.fs.lstat(join(root, path), undefined, signal).catch(() => undefined)
    // Empty files are all alike, so they say nothing about a move.
    if (info?.type !== 'file' || info.size === undefined || info.size === 0 || info.size > FILE_MAX_BYTES) continue
    total += info.size
    if (total > TOTAL_MAX_BYTES) break
    readable.push(path)
  }
  if (readable.length === 0) return new Map()
  const hashed = await git.run(['hash-object', '--stdin-paths'], { cwd: root, signal, stdin: `${readable.join('\n')}\n` })
  const oids = hashed.stdout.split('\n').filter(line => line !== '')
  // A file that left meanwhile fails the command; the next status read looks again.
  return hashed.exitCode === 0 && !hashed.lossy && oids.length === readable.length
    ? new Map(readable.map((path, at) => [path, oids[at]])) : new Map()
}

/**
 * Join each unstaged deletion with an untracked file of the same content. An
 * untracked directory that holds such a file is replaced by the files left in
 * it, so nothing is listed twice.
 */
export async function joinMovedFiles(
  ctx: AtelierHost, git: GitRunner, root: string, entries: readonly StatusEntry[], signal: AbortSignal,
): Promise<StatusEntry[]> {
  const deleted = entries.filter(entry => entry.worktree === 'D' && entry.indexBlob !== undefined)
  const untracked = entries.filter(entry => entry.untracked === true)
  if (deleted.length === 0 || untracked.length === 0 || untracked.length > CANDIDATE_MAX) return [...entries]
  const listed = await git.run(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, signal, maxBytes: LIST_MAX_BYTES })
  const files = listed.stdout.split('\0').filter(path => path !== '')
  if (listed.exitCode !== 0 || listed.lossy || files.length > CANDIDATE_MAX) return [...entries]
  const blobs = await blobsOf(ctx, git, root, files.filter(path => !path.endsWith('/')), signal)
  const free = new Map(blobs)
  const sources = new Map<string, string>()
  for (const { path, indexBlob } of deleted) {
    const matches = [...free].filter(([, blob]) => blob === indexBlob).map(([file]) => file)
    const target = matches.find(file => baseName(file) === baseName(path)) ?? matches[0]
    if (target === undefined) continue
    free.delete(target)
    sources.set(target, path)
  }
  if (sources.size === 0) return [...entries]
  const moved = new Set(sources.values())
  return entries.flatMap((entry): StatusEntry[] => {
    if (moved.has(entry.path) && entry.worktree === 'D') {
      const target = [...sources].find(([, source]) => source === entry.path)![0]
      const rename: StatusEntry = { path: target, index: null, worktree: 'R', origPath: entry.path }
      // What the index already changed about the old name stays staged under it.
      return entry.index === null ? [rename] : [{ ...entry, worktree: null }, rename]
    }
    if (entry.untracked !== true) return [entry]
    if (!entry.path.endsWith('/')) return sources.has(entry.path) ? [] : [entry]
    const inside = files.filter(file => file.startsWith(entry.path))
    return inside.some(file => sources.has(file))
      ? inside.filter(file => !sources.has(file)).map(path => ({ path, untracked: true as const }))
      : [entry]
  })
}

import { readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { isAbortError, isRecord, WorktreeTrashError } from '../core/errors.js'
import { FILE_ACTION_MAX, plainPath, TRASH_DAYS, TRASH_ID, UNRECORDED_SAMPLE_MAX } from '../core/files.js'
import type { AtelierHost } from './host.js'
import { isRepositoryMetadataPath, sameRepoPath, validateRelPath } from './paths.js'

const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000
const MANIFEST_SAMPLE_BYTES = 256 * 1024

/** Where deleted entries of one checkout wait. */
export function trashDirectory(metadata: string): string {
  return join(metadata, 'repo-atelier', 'trash')
}

function retention(name: string, now: number): 'unknown' | 'expired' | 'retained' {
  const time = TRASH_ID.exec(name)?.[1]
  if (time === undefined) return 'unknown'
  return now - Number.parseInt(time, 36) > TRASH_MS ? 'expired' : 'retained'
}

/** Drop the entries nobody took back in time. */
export async function pruneTrash(trash: string, now: number): Promise<void> {
  const names = await readdir(trash).catch((): string[] => [])
  for (const name of names) {
    if (retention(name, now) === 'expired') await rm(join(trash, name), { recursive: true, force: true }).catch(() => {})
  }
}

/** A manifest only supplies display names. Missing or damaged metadata never authorizes removal. */
async function samplePaths({ fs }: AtelierHost, directory: string, signal: AbortSignal): Promise<string[]> {
  const manifest = join(directory, 'manifest.json')
  if ((await fs.lstat(manifest, undefined, signal))?.type !== 'file') return []
  const target = await fs.resolve(manifest, { signal })
  if (!sameRepoPath(fs.processPath(target), manifest)) return []
  const bytes = await fs.readBytes(target, signal, MANIFEST_SAMPLE_BYTES)
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!isRecord(data) || !Array.isArray(data.paths) || data.paths.length > FILE_ACTION_MAX) return []
  const sample: string[] = []
  for (const [index, path] of data.paths.entries()) {
    if (typeof path !== 'string' || path.length > 4096
      || validateRelPath(plainPath(path)) === undefined || isRepositoryMetadataPath(path)) return []
    if (await fs.lstat(join(directory, String(index)), undefined, signal) !== undefined) sample.push(path)
    if (sample.length === UNRECORDED_SAMPLE_MAX) break
  }
  return sample
}

/** Only null means the checkout has no retained deletion. An empty sample means we cannot safely name one. */
async function retainedDeletion(ctx: AtelierHost, metadata: string, signal: AbortSignal): Promise<string[] | null> {
  const { fs } = ctx
  const trash = trashDirectory(metadata)
  for (const path of [metadata, dirname(trash), trash]) {
    const info = await fs.lstat(path, undefined, signal)
    if (info === undefined && path !== metadata) return null
    if (info?.type !== 'directory') return []
  }
  const target = await fs.resolve(trash, { signal })
  if (!sameRepoPath(fs.processPath(target), trash)) return []
  const now = Date.now()
  for (const entry of await fs.listDir(target, signal)) {
    const state = retention(entry.name, now)
    const directory = join(trash, entry.name)
    if (state === 'unknown' || entry.type !== 'directory' || !sameRepoPath(fs.processPath(entry.target), directory)) return []
    if (state === 'retained') return samplePaths(ctx, directory, signal)
  }
  return null
}

/** Check immediately before a native operation removes this checkout's metadata. Never prune during a preflight. */
export async function requireNoRetainedFiles(ctx: AtelierHost, metadata: string, signal: AbortSignal): Promise<void> {
  const sample = await retainedDeletion(ctx, metadata, signal).catch(error => {
    if (signal.aborted || isAbortError(error)) throw error
    return []
  })
  if (sample !== null) throw new WorktreeTrashError(sample)
}

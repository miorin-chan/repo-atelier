/**
 * The full texts that fill a comparison's gaps.
 *
 * A comparison's new side is a version of the file: the index for a staged
 * change, the working tree for an unstaged or merged one, a commit or a
 * stash's working-tree commit otherwise. A full text is named by its
 * repository, version, path, and the object id the comparison saw, so a cached
 * text never goes stale: a working tree that changed has a new id. The cache
 * lives for the panel's page and is bounded by entries and by characters,
 * because one text may be as large as a diff.
 */

import type { ContentTarget, DiffTarget, FileContent } from '../api.js'
import type { VcsFileDiff, VcsTextDiff } from '../diff/FileDiff.js'
import { sameContent } from '@miorin/workbench-ui/diff'

/** Texts kept, and the characters they may hold together. */
const CACHE_ENTRIES = 200
const CACHE_CHARS = 16 * 1024 * 1024

/** One answer for one full text. */
export type ContentFetchResult =
  | { status: 'ready', content: FileContent }
  | { status: 'error' }

/** Ask for one full text; the returned canceller drops it from the queue. */
export type ContentFetch = (
  target: ContentTarget,
  newOid: string,
  onAnswer: (result: ContentFetchResult) => void,
) => (() => void) | undefined

/** The version a comparison's new side is, or null when nothing can fill its gaps. */
export function contentTarget(source: DiffTarget): ContentTarget | null {
  switch (source.scope) {
    case 'staged': return { scope: 'index', path: source.path }
    case 'unstaged': return { scope: 'worktree', path: source.path }
    case 'commit': return { scope: 'commit', path: source.path, rev: source.rev ?? null }
    case 'stash': return { scope: 'stash', path: source.path, rev: source.rev ?? null }
    default: return null
  }
}

/**
 * Whether a comparison has gaps a full text can fill: text on both sides with
 * at least one exact hunk and the new side's object id. A created, deleted, or
 * untracked file is all change, and an approximate comparison's line numbers
 * cannot place the text.
 */
export function canFillGaps(diff: VcsFileDiff | null | undefined): diff is VcsTextDiff & { newOid: string } {
  return diff?.kind === 'text' && diff.before && diff.after && diff.coarse !== true
    && diff.hunks.length > 0 && typeof diff.newOid === 'string'
}

/** The cache key of one full text. */
export function contentKey(repo: string, target: ContentTarget, newOid: string): string {
  return JSON.stringify([repo, target.scope, target.rev ?? null, target.path, newOid])
}

/** Whether an answer is a full-text answer the view can read. */
export function isFileContent(value: unknown): value is FileContent {
  if (value === null || typeof value !== 'object') return false
  const { kind, path } = value as { kind?: unknown, path?: unknown }
  if (typeof path !== 'string') return false
  if (kind === 'text') {
    const { text, lines } = value as { text?: unknown, lines?: unknown }
    return typeof text === 'string' && typeof lines === 'number'
  }
  return kind === 'binary' || kind === 'oversized' || kind === 'symlink' || kind === 'submodule' || kind === 'missing'
}

const cache = new Map<string, FileContent>()
let cachedChars = 0

/** The size one cached answer counts for. */
function weight(content: FileContent): number {
  return content.kind === 'text' ? content.text.length : 0
}

/** A cached full text, marked as recently used. */
export function cachedContent(key: string): FileContent | undefined {
  const content = cache.get(key)
  if (content !== undefined) {
    cache.delete(key)
    cache.set(key, content)
  }
  return content
}

/**
 * Keep one answer when it can never change under its key: a text whose id is
 * the comparison's, or a binary or oversized answer about an immutable version.
 */
export function rememberContent(key: string, target: ContentTarget, newOid: string, content: FileContent): void {
  const immutable = target.scope === 'commit' || target.scope === 'stash'
  const exact = content.kind === 'text' ? sameContent(newOid, content.oid) : immutable
  if (!exact || weight(content) > CACHE_CHARS) return
  const previous = cache.get(key)
  if (previous !== undefined) {
    cachedChars -= weight(previous)
    cache.delete(key)
  }
  cache.set(key, content)
  cachedChars += weight(content)
  for (const [oldest, value] of cache) {
    if (cache.size <= CACHE_ENTRIES && cachedChars <= CACHE_CHARS) break
    cache.delete(oldest)
    cachedChars -= weight(value)
  }
}

/** Forget every cached text; tests start from an empty cache. */
export function clearContentCache(): void {
  cache.clear()
  cachedChars = 0
}

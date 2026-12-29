/**
 * One file at one version, and what the node changed in it.
 *
 * Texts of a commit or a stash never change, so they are kept for the page; a
 * working tree's are read again when the working tree changes.
 */

import type { Api, ContentTarget, DiffTarget, FileContent } from '../api.js'
import { failureOf } from '../api.js'
import type { EditableFile } from '../../core/edit.js'
import { mergeDiffs } from '../diff/merge.js'
import { isValidDiff } from '../diff/FileDiff.js'
import type { VcsTextDiff } from '../diff/FileDiff.js'
import type { DiffFetchResult } from './ChangeTree.jsx'
import { DIFF_CACHE_LIMIT, diffCacheKey, rememberLru } from './detail.js'
import type { FileVersion } from './browse.js'
import type { IndexVersion } from './reading-line.js'

/** Texts of immutable versions kept for the page. */
const TEXT_CACHE_MAX = 200
const textCache = new Map<string, FileContent>()

/** Read one file of a version. A stash keeps untracked files in a second commit. */
export async function readVersionFile(api: Api, repo: string, version: FileVersion | IndexVersion, path: string, signal: AbortSignal): Promise<FileContent> {
  if (version.scope === 'index') return api.file(repo, { scope: 'index', path }, signal)
  const key = JSON.stringify([repo, version.scope, version.rev, path])
  const share = version.scope !== 'worktree' && !api.gitView
  const kept = share ? textCache.get(key) : undefined
  if (kept !== undefined) return kept
  const target: ContentTarget = version.scope === 'worktree' ? { scope: 'worktree', path } : { scope: version.scope, path, rev: version.rev }
  let content = await api.file(repo, target, signal)
  if (content.kind === 'missing' && version.scope === 'stash') {
    content = await api.file(repo, { scope: 'stash-untracked', path, rev: version.rev }, signal)
  }
  if (share) rememberLru(textCache, key, content, TEXT_CACHE_MAX)
  return content
}

/** Where a comparison answer can come from: the change view's cache, at the revisions it reads. */
export interface ChangeSource {
  cache?: Map<string, DiffFetchResult> | undefined
  revision: number
  worktreeRevision: number | undefined
}

/**
 * The comparison the node made of one file, merged when it has two parts.
 * Answers come from and go to the change view's cache, so a file read in one
 * view is not read again in the other.
 */
export async function readFileChange(
  api: Api, repo: string, targets: readonly DiffTarget[], signal: AbortSignal, source?: ChangeSource,
): Promise<VcsTextDiff | null> {
  const diffs = await Promise.all(targets.map(async target => {
    const key = source === undefined ? null : diffCacheKey(repo, target, source.revision, source.worktreeRevision)
    const cached = key === null ? undefined : source?.cache?.get(key)
    if (cached !== undefined) return cached.diff
    const diff = await api.diff(repo, target, signal)
    if (!isValidDiff(diff)) return null
    if (key !== null) rememberLru(source?.cache, key, { status: 'ready', diff } as DiffFetchResult, DIFF_CACHE_LIMIT)
    return diff
  }))
  const texts = diffs.filter((diff): diff is VcsTextDiff => diff?.kind === 'text')
  if (texts.length !== diffs.length || texts.length === 0) return null
  return texts.length === 2 ? mergeDiffs(texts[0], texts[1]) : texts[0]
}

/** Why a file of the working tree does not take edits. */
export type EditRefusal = 'conflict' | 'worktree' | 'format' | 'size' | 'outside'

/** The Host's refusals that leave the file readable. */
const REFUSALS: Readonly<Record<string, EditRefusal>> = {
  'file-not-editable': 'format', 'file-too-large': 'size', 'file-outside-scope': 'outside',
}

/** One opened file: the text on disk to edit, or what a version holds to read. */
export type OpenedFile =
  | { kind: 'edit', file: EditableFile }
  | { kind: 'read', content: FileContent, refusal: EditRefusal | null }

/** Open one file, for editing where its text can be edited. */
export async function openVersionFile(
  api: Api, repo: string, version: FileVersion | IndexVersion, path: string, editable: boolean, signal: AbortSignal,
): Promise<OpenedFile> {
  let refusal: EditRefusal | null = null
  if (editable && version.scope !== 'index') {
    try {
      return { kind: 'edit', file: await api.editableFile(repo, path, signal) }
    } catch (error) {
      const { code = '' } = failureOf(error)
      if (code === 'not-found') return { kind: 'read', content: { kind: 'missing', path }, refusal: null }
      if (REFUSALS[code] === undefined) throw error
      refusal = REFUSALS[code]
    }
  }
  return { kind: 'read', content: await readVersionFile(api, repo, version, path, signal), refusal }
}

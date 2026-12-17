/**
 * One file's full text at one version, as `vcs.file` answers it.
 *
 * The change view fills the unchanged lines between hunks from the new side's
 * full text, so the text must be exactly what the comparison compared. Each
 * text answer therefore carries the object id of the content it read: Git's
 * `--full-index` diff header names the same id for the new side, and the client
 * fills gaps only when the two agree.
 */

import { createHash } from 'node:crypto'

import { DIFF_MAX_BYTES } from '../core/diff.js'

/** Largest full text this route returns, in bytes; the same cap as one diff. */
export const CONTENT_MAX_BYTES = DIFF_MAX_BYTES

/** Git checks this many leading bytes for NUL when it decides a file is binary. */
const BINARY_PROBE = 8000

/** Where a full text is read from. */
export type ContentScope = 'worktree' | 'index' | 'commit' | 'stash' | 'stash-untracked'

/** The scopes `vcs.file` accepts. */
export const CONTENT_SCOPES: ReadonlySet<string> = new Set<ContentScope>(['worktree', 'index', 'commit', 'stash', 'stash-untracked'])

/** One validated full-text request. */
export interface ContentTarget {
  /** Which version of the repository to read. */
  scope: ContentScope
  /** Repository-relative file path. */
  path: string
  /** Commit or stash id, for a revision scope. */
  rev?: string | null
}

/** One full-text answer. A path absent from the version is an answer, not an error. */
export type FileContent =
  | { kind: 'text', path: string, text: string, lines: number, oid?: string, conflict?: true }
  | { kind: 'binary', path: string, size?: number }
  | { kind: 'oversized', path: string, size?: number }
  | { kind: 'symlink', path: string, target?: string }
  | { kind: 'submodule', path: string, commit: string | null }
  | { kind: 'missing', path: string }

/**
 * Count lines the way a unified diff numbers them: a final line without a
 * newline still counts, and an empty file has none.
 */
export function countLines(text: string): number {
  if (text === '') return 0
  let lines = 1
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) lines += 1
  return text.endsWith('\n') ? lines - 1 : lines
}

/** Whether Git's own diff would call this content binary. */
export function looksBinary(text: string): boolean {
  return text.slice(0, BINARY_PROBE).includes('\0')
}

/**
 * The Git blob id of some content: SHA-1 for a 40-character id, SHA-256 for a
 * 64-character one.
 */
export function gitBlobId(content: string | Uint8Array, length: number): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
  return createHash(length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest('hex')
}

/**
 * Turn a blob's decoded text into an answer. The text is exact only when it
 * hashes back to the blob id; otherwise the blob held bytes that are not UTF-8
 * and decoding replaced them, so it reads as binary rather than as a near copy.
 */
export function blobContent(path: string, text: string, oid: string, size: number | undefined): FileContent {
  if (looksBinary(text) || gitBlobId(text, oid.length) !== oid) return { kind: 'binary', path, ...size === undefined ? {} : { size } }
  return { kind: 'text', path, text, lines: countLines(text), oid }
}

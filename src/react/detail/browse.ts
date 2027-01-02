/**
 * Paths of one version, and which lines of a file the node changed.
 * Everything here is pure.
 */

import { isBrowsePath, sanitizeTreeDirs, TREE_DIRS_MAX } from '../state-schema.js'
export { isBrowsePath, sanitizeTreeDirs, TREE_DIRS_MAX }

/** One version of the repository a file is read at. */
export interface FileVersion {
  scope: 'worktree' | 'commit' | 'stash'
  /** The commit or stash; null for a working tree. */
  rev: string | null
}

/** The directories above a path, outermost first, each with its slash. */
export function ancestorDirs(path: string): string[] {
  const parts = (path.endsWith('/') ? path.slice(0, -1) : path).split('/')
  return parts.slice(0, -1).map((_, at) => `${parts.slice(0, at + 1).join('/')}/`)
}

/** The directory a path sits in, with its slash; the root is the empty string. */
export function parentDir(path: string): string {
  const body = path.endsWith('/') ? path.slice(0, -1) : path
  const slash = body.lastIndexOf('/')
  return slash < 0 ? '' : body.slice(0, slash + 1)
}

/** Open directories in the remembered list, keeping it bounded with the newest last. */
export function openTreeDirs(dirs: readonly string[], opened: readonly string[]): string[] {
  return [...dirs.filter(dir => !opened.includes(dir)), ...opened].slice(-TREE_DIRS_MAX)
}

/** One hunk as the markers and the line mapping read it. */
export interface MarkHunk {
  oldStart: number
  newStart: number
  lines: readonly string[]
}

/** The new-side lines a node changed. */
export interface LineMarks {
  /** Lines it added or rewrote. */
  changed: ReadonlySet<number>
  /** Lines a pure deletion sits right above; one past the last line for a deletion at the end. */
  deletedBefore: ReadonlySet<number>
}

/**
 * The lines a node changed in the new side of a file: lines it added or
 * rewrote, and the new-side lines a pure deletion sits right above. A
 * deletion followed by additions is a rewrite and marks only the additions.
 */
export function changeMarks(hunks: readonly MarkHunk[]): LineMarks {
  const changed = new Set<number>()
  const deletedBefore = new Set<number>()
  for (const hunk of hunks) {
    let line = hunk.newStart
    let pendingDelete = false
    for (const text of hunk.lines) {
      const sign = text[0]
      if (sign === '\\') continue
      if (sign === '-') {
        pendingDelete = true
        continue
      }
      if (sign === '+') {
        changed.add(line)
        pendingDelete = false
        line += 1
        continue
      }
      if (pendingDelete) deletedBefore.add(line)
      pendingDelete = false
      line += 1
    }
    if (pendingDelete) deletedBefore.add(line)
  }
  return { changed, deletedBefore }
}

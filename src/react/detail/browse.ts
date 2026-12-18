/**
 * What "All files" keeps of a version: the unchanged paths open in the tree,
 * and which lines of a file the node changed.
 *
 * Unchanged paths keep their state by path, not by node, because the reader
 * follows the same path across versions: an open directory stays open and an
 * open file stays open as the timeline moves. Everything here is pure.
 */

/** Directories and files the stored state remembers, newest last. */
export const BROWSE_DIRS_MAX = 500
export const BROWSE_FILES_MAX = 100

/** Lines one segment of a full text renders before "show more". */
export const TEXT_SEGMENT = 5_000

/** One version of the repository a source is read at. */
export interface FileVersion {
  scope: 'worktree' | 'commit' | 'stash'
  /** The commit or stash; null for a working tree. */
  rev: string | null
}

/** The unchanged paths "All files" has open in one repository. */
export interface BrowseState {
  /** Open directories, each with its trailing slash. */
  dirs: string[]
  /** Open files. */
  files: string[]
}

export const EMPTY_BROWSE: BrowseState = Object.freeze({ dirs: [], files: [] }) as BrowseState

/** Whether a value is a repository-relative path, a directory's ending with one slash. */
export function isBrowsePath(value: unknown, dir: boolean): value is string {
  if (typeof value !== 'string' || value === '' || value.length > 4096) return false
  if (dir !== value.endsWith('/')) return false
  const body = dir ? value.slice(0, -1) : value
  return body !== '' && !body.startsWith('/') && body.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/** Keep the newest distinct paths of one kind. */
function newestPaths(value: unknown, dir: boolean, max: number): string[] {
  if (!Array.isArray(value)) return []
  const seen = [...new Set(value.filter(path => isBrowsePath(path, dir)))]
  return seen.slice(-max)
}

/** Rebuild a stored state, keeping only well-formed paths. */
export function sanitizeBrowse(value: unknown): BrowseState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return EMPTY_BROWSE
  const stored = value as Record<string, unknown>
  return {
    dirs: newestPaths(stored.dirs, true, BROWSE_DIRS_MAX),
    files: newestPaths(stored.files, false, BROWSE_FILES_MAX),
  }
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

/** Add paths to a remembered list, keeping it bounded with the newest last. */
export function withPaths(paths: readonly string[], added: readonly string[], max: number): string[] {
  const kept = paths.filter(path => !added.includes(path))
  return [...kept, ...added].slice(-max)
}

/**
 * Open every directory a row path needs to be seen, and the path itself when
 * it is a file. A folded chain names each directory it passes through, so the
 * same directories stay open where another version does not fold them.
 */
export function revealPath(state: BrowseState, path: string, openFile: boolean): BrowseState {
  const dirs = withPaths(state.dirs, path.endsWith('/') ? [...ancestorDirs(path), path] : ancestorDirs(path), BROWSE_DIRS_MAX)
  const files = openFile && !path.endsWith('/') ? withPaths(state.files, [path], BROWSE_FILES_MAX) : state.files
  return { dirs, files }
}

/** One hunk as the markers and the line mapping read it. */
export interface MarkHunk {
  oldStart: number
  newStart: number
  lines: readonly string[]
}

/**
 * The lines a node changed in the new side of a file: lines it added or
 * rewrote, and the new-side lines a pure deletion sits right above. A
 * deletion followed by additions is a rewrite and marks only the additions.
 */
export function changeMarks(hunks: readonly MarkHunk[]): { changed: Set<number>, deletedBefore: Set<number> } {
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

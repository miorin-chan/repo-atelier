/**
 * The file view's model: what one version of a repository looks like as a
 * tree of rows, which lines of a file the node changed, and how a reading
 * position carries from one version to the next.
 *
 * The file view keeps its state by path, not by node, because it compares the
 * same path across versions: an open directory stays open and an open file
 * stays open as the timeline moves. A path the new version lacks is still
 * drawn where it would sort, dimmed, so returning to a version that has it
 * restores the view. Everything here is pure, so the component only fetches
 * listings and texts and renders the rows this module builds.
 */

import type { TreeEntry, TreeListing } from '../../core/tree.js'
import type { FileEntry } from './tree.js'

/** Directories and files the stored state remembers, newest last. */
export const BROWSE_DIRS_MAX = 500
export const BROWSE_FILES_MAX = 100

/** Lines one segment of a full text renders before "show more". */
export const TEXT_SEGMENT = 5_000

/** One version of the repository the file view reads. */
export interface FileVersion {
  scope: 'worktree' | 'commit' | 'stash'
  /** The commit or stash; null for a working tree. */
  rev: string | null
}

/** A version together with the checkout it was read from. */
export interface BrowseVersion extends FileVersion {
  /** The checkout's root: a working tree is only readable through its own. */
  root: string
}

/**
 * A reading position: a path and a line, because the same pixel offset means
 * different content in different versions. The version it was read at lets
 * any other version carry the line across with one comparison of the file.
 */
export interface BrowseAnchor {
  path: string
  line: number
  version: BrowseVersion | null
}

/** Whether two versions hold the same files: a commit or stash is the same from any checkout. */
export function sameVersion(a: BrowseVersion, b: BrowseVersion): boolean {
  return a.scope === b.scope && a.rev === b.rev && (a.scope !== 'worktree' || a.root === b.root)
}

/**
 * The version to compare with when a reading line moves to `current`, or
 * null when the line carries over as the same number: the same version, an
 * unknown one, or a working tree the current checkout cannot read.
 */
export function compareBase(from: BrowseVersion | null, current: BrowseVersion): BrowseVersion | null {
  if (from === null || sameVersion(from, current)) return null
  if (from.scope === 'worktree' && (current.scope === 'worktree' || from.root !== current.root)) return null
  return from
}

/** Rebuild a stored version, or null when it is not one this version reads. */
function sanitizeVersion(value: unknown): BrowseVersion | null {
  if (value === null || typeof value !== 'object') return null
  const { scope, rev, root } = value as Record<string, unknown>
  if (typeof root !== 'string' || root === '') return null
  if (scope === 'worktree') return rev === null ? { scope, rev, root } : null
  if (scope !== 'commit' && scope !== 'stash') return null
  return typeof rev === 'string' && rev !== '' && rev.length <= 256 ? { scope, rev, root } : null
}

/** The file view's reading state for one repository. */
export interface BrowseState {
  /** Open directories, each with its trailing slash. */
  dirs: string[]
  /** Open files. */
  files: string[]
  /** The row the cursor is on: a file, or a directory with its slash. */
  cursor: string | null
  anchor: BrowseAnchor | null
}

export const EMPTY_BROWSE: BrowseState = Object.freeze({ dirs: [], files: [], cursor: null, anchor: null }) as BrowseState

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

/** Rebuild a stored file-view state, dropping anything this version does not accept. */
export function sanitizeBrowse(value: unknown): BrowseState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return EMPTY_BROWSE
  const stored = value as Record<string, unknown>
  const cursor = isBrowsePath(stored.cursor, false) || isBrowsePath(stored.cursor, true) ? stored.cursor : null
  const raw = stored.anchor as Record<string, unknown> | null | undefined
  const anchor = raw !== null && typeof raw === 'object' && isBrowsePath(raw.path, false)
    && typeof raw.line === 'number' && Number.isSafeInteger(raw.line) && raw.line >= 1
    ? {
      path: raw.path,
      line: raw.line,
      version: sanitizeVersion(raw.version),
    }
    : null
  return {
    dirs: newestPaths(stored.dirs, true, BROWSE_DIRS_MAX),
    files: newestPaths(stored.files, false, BROWSE_FILES_MAX),
    cursor,
    anchor,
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
  return { ...state, dirs, files, cursor: path }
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

/**
 * Carry a line across one comparison: from its old side to its new side, or
 * back. A line inside a rewritten run lands on the first line of the other
 * side's run, and a line past the last hunk shifts by the hunks' net change.
 */
export function mapLine(hunks: readonly MarkHunk[], line: number, toNew: boolean): number {
  let shift = 0
  for (const hunk of [...hunks].sort((a, b) => (toNew ? a.oldStart - b.oldStart : a.newStart - b.newStart))) {
    const signs = hunk.lines.map(text => text[0]).filter(sign => sign !== '\\')
    const oldCount = signs.filter(sign => sign !== '+').length
    const newCount = signs.filter(sign => sign !== '-').length
    // A side with no lines in the hunk names the line it follows, not one it holds.
    const oldFirst = oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart
    const newFirst = newCount === 0 ? hunk.newStart + 1 : hunk.newStart
    let from = toNew ? oldFirst : newFirst
    let to = toNew ? newFirst : oldFirst
    if (line < from) break
    // Where the other side stood when the current run of changes began.
    let runOther: number | null = null
    for (const sign of signs) {
      if (sign === ' ') {
        runOther = null
        if (from === line) return to
        from += 1
        to += 1
        continue
      }
      runOther ??= to
      // A line only this side has maps to where the other side's run begins.
      if (sign === (toNew ? '-' : '+')) {
        if (from === line) return runOther
        from += 1
      } else {
        to += 1
      }
    }
    shift = to - from
  }
  return Math.max(1, line + shift)
}

/** How many changed files lie below each directory, for the directory rows. */
export function changedDirCounts(entries: readonly FileEntry[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const entry of entries) {
    if (entry.status === 'D') continue
    for (const dir of ancestorDirs(entry.directory === true ? entry.path.replace(/\/?$/u, '/') : entry.path)) {
      counts.set(dir, (counts.get(dir) ?? 0) + 1)
    }
  }
  return counts
}

/** One directory's listing as the view holds it. */
export type ListingState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready', listing: TreeListing }

/** One row of the file view. */
export type BrowseRow =
  | { kind: 'dir', key: string, path: string, name: string, depth: number, expanded: boolean, changed: number, missing: boolean }
  | { kind: 'file', key: string, path: string, name: string, depth: number, expanded: boolean, entry: TreeEntry | null, change: FileEntry | undefined, missing: boolean }
  | { kind: 'loading', key: string, path: string, depth: number }
  | { kind: 'error', key: string, path: string, depth: number }
  | { kind: 'more', key: string, path: string, depth: number, hidden: number }

/** The rows the cursor and keyboard walk; placeholders are not stops. */
export type BrowseNavRow = Extract<BrowseRow, { kind: 'dir' | 'file' }>

/** What the row builder reads. */
export interface BrowseInput {
  listings: ReadonlyMap<string, ListingState>
  dirs: ReadonlySet<string>
  files: ReadonlySet<string>
  /** Paths drawn even when absent: open files and the cursor. */
  kept: readonly string[]
  changes: ReadonlyMap<string, FileEntry>
  counts: ReadonlyMap<string, number>
}

/** The rows of one version, and the open directories whose listings are still needed. */
export interface BrowseRows {
  rows: BrowseRow[]
  needed: string[]
}

/** The row key of a path; directories and files never share one. */
export function browseKey(path: string): string {
  return path.endsWith('/') ? `tree-dir|${path}` : `tree|${path}`
}

/** Directories first, then by name in code-unit order, as the Host sorts listings. */
function byEntry(a: { dir: boolean, name: string }, b: { dir: boolean, name: string }): number {
  if (a.dir !== b.dir) return a.dir ? -1 : 1
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/** The child of `dir` a deeper path passes through: a directory with its slash, or the path itself. */
function childOf(dir: string, path: string): string {
  const rest = path.slice(dir.length)
  const slash = rest.indexOf('/')
  return slash < 0 || slash === rest.length - 1 ? path : `${dir}${rest.slice(0, slash + 1)}`
}

/** Build the rows of one version from the listings read so far. */
export function browseRows(input: BrowseInput): BrowseRows {
  const rows: BrowseRow[] = []
  const needed: string[] = []

  const ghostsUnder = (dir: string, present: (path: string) => boolean): string[] => [...new Set(
    input.kept.filter(path => path.startsWith(dir) && path !== dir).map(path => childOf(dir, path)),
  )].filter(path => !present(path))

  const pushFile = (path: string, name: string, depth: number, entry: TreeEntry | null, missing: boolean) => {
    rows.push({
      kind: 'file', key: browseKey(path), path, name, depth, entry, missing,
      expanded: !missing && input.files.has(path) && (entry === null || entry.type === 'file'),
      change: missing ? undefined : input.changes.get(path),
    })
  }

  /** A path the version lacks, with whatever kept paths lie below it. */
  const pushGhost = (path: string, depth: number) => {
    const name = path.endsWith('/') ? path.slice(parentDir(path).length, -1) : path.slice(parentDir(path).length)
    if (!path.endsWith('/')) {
      pushFile(path, name, depth, null, true)
      return
    }
    rows.push({ kind: 'dir', key: browseKey(path), path, name, depth, expanded: true, changed: 0, missing: true })
    for (const ghost of ghostsUnder(path, () => false).sort((a, b) => byEntry(
      { dir: a.endsWith('/'), name: a }, { dir: b.endsWith('/'), name: b },
    ))) pushGhost(ghost, depth + 1)
  }

  const walk = (dir: string, depth: number) => {
    const state = input.listings.get(dir)
    if (state === undefined || state.status === 'loading') {
      if (state === undefined) needed.push(dir)
      rows.push({ kind: 'loading', key: `tree-loading|${dir}`, path: dir, depth })
      return
    }
    if (state.status === 'error') {
      rows.push({ kind: 'error', key: `tree-error|${dir}`, path: dir, depth })
      return
    }
    const { listing } = state
    if (listing.kind === 'missing') {
      for (const ghost of ghostsUnder(dir, () => false)) pushGhost(ghost, depth)
      return
    }
    // A folded chain stands for every directory it passes through.
    const covered = new Set(listing.entries.flatMap(entry => (entry.type === 'dir' ? [...ancestorDirs(entry.path), entry.path] : [entry.path])))
    const ghosts = ghostsUnder(dir, path => covered.has(path))
    const items = [
      ...listing.entries.map(entry => ({ dir: entry.type === 'dir', name: entry.name, entry, ghost: null as string | null })),
      ...ghosts.map(path => ({ dir: path.endsWith('/'), name: path.slice(dir.length).replace(/\/$/u, ''), entry: null, ghost: path })),
    ].sort(byEntry)
    for (const item of items) {
      if (item.ghost !== null) {
        pushGhost(item.ghost, depth)
        continue
      }
      const entry = item.entry!
      if (entry.type !== 'dir') {
        pushFile(entry.path, entry.name, depth, entry, false)
        continue
      }
      const expanded = input.dirs.has(entry.path)
      rows.push({
        kind: 'dir', key: browseKey(entry.path), path: entry.path, name: entry.name, depth, expanded,
        changed: input.counts.get(entry.path) ?? 0, missing: false,
      })
      if (expanded) walk(entry.path, depth + 1)
    }
    if (listing.truncated) {
      rows.push({ kind: 'more', key: `tree-more|${dir}`, path: dir, depth, hidden: listing.total - listing.entries.length })
    }
  }

  walk('', 0)
  return { rows, needed }
}

/**
 * The rows of the file layer's tree: every file of one version, read one
 * directory at a time. Everything here is pure.
 */

import type { ListingState } from './listings.js'

/** A directory; a chain the Host folded into one entry is one row. */
export interface FileTreeDir {
  kind: 'dir'
  /** With its trailing slash. */
  path: string
  name: string
  depth: number
  expanded: boolean
  /** The backend ignores it. */
  ignored: boolean
}

/** A file, a symbolic link, or a submodule. */
export interface FileTreeFile {
  kind: 'file'
  path: string
  name: string
  depth: number
  ignored: boolean
  conflict?: true
}

/** What an open directory shows in place of children it has not listed. */
export type FileTreeNote =
  | { kind: 'loading' | 'error', path: string, depth: number }
  | { kind: 'more', path: string, depth: number, count: number }

/** A row the cursor can stand on. */
export type FileTreeStop = FileTreeDir | FileTreeFile

export type FileTreeRow = FileTreeStop | FileTreeNote

/** Whether the cursor can stand on a row. */
export function isTreeStop(row: FileTreeRow): row is FileTreeStop {
  return row.kind === 'dir' || row.kind === 'file'
}

/**
 * The visible rows, and the directories they need listed: the root and every
 * open directory in view. A listing keeps the Host's order, directories first.
 */
export function fileTreeRows(
  listings: ReadonlyMap<string, ListingState>, open: ReadonlySet<string>,
): { rows: FileTreeRow[], needed: string[] } {
  const rows: FileTreeRow[] = []
  const needed: string[] = []
  const walk = (path: string, depth: number) => {
    needed.push(path)
    const state = listings.get(path)
    if (state === undefined || state.status !== 'ready') {
      rows.push({ kind: state?.status === 'error' ? 'error' : 'loading', path, depth })
      return
    }
    const { listing } = state
    if (listing.kind !== 'dir') return
    for (const entry of listing.entries) {
      const ignored = entry.ignored === true
      if (entry.type !== 'dir') {
        rows.push({ kind: 'file', path: entry.path, name: entry.name, depth, ignored, ...entry.conflict && { conflict: true } })
        continue
      }
      const expanded = open.has(entry.path)
      rows.push({ kind: 'dir', path: entry.path, name: entry.name, depth, expanded, ignored })
      if (expanded) walk(entry.path, depth + 1)
    }
    if (listing.truncated) rows.push({ kind: 'more', path, depth, count: listing.total - listing.entries.length })
  }
  walk('', 0)
  return { rows, needed }
}

/**
 * Where the cursor stands for a path: on its row, or on the closest row when
 * the path has none, as a closed or folded directory, a deletion, or a listing
 * still under way leaves it.
 */
export function stopIndex(stops: readonly FileTreeStop[], path: string | null): number {
  if (path === null) return 0
  const exact = stops.findIndex(stop => stop.path === path)
  if (exact >= 0) return exact
  const above = stops.map(stop => stop.kind === 'dir' && path.startsWith(stop.path)).lastIndexOf(true)
  if (above >= 0) return above
  return Math.max(0, path.endsWith('/') ? stops.findIndex(stop => stop.path.startsWith(path)) : -1)
}

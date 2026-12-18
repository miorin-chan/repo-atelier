/**
 * Following one file along the timeline.
 *
 * The reader names one path to follow. The tree keeps that path open on every
 * node, reads it the way the reader last chose, and carries its reading line
 * from the version it was read at to the next one with a single comparison of
 * the file, however far apart the two versions are. Everything here is pure.
 */

import { isBrowsePath } from './browse.js'
import type { FileVersion, MarkHunk } from './browse.js'
import type { FileReading } from './ReadingToggle.jsx'
import type { FileRow, TreeRow } from './tree.js'

/** A version together with the checkout it was read from: a working tree is only readable through its own. */
export interface FollowVersion extends FileVersion {
  root: string
}

/** Where the followed file was being read: a new-side line, and the version it was read at. */
export interface FollowAnchor {
  line: number
  /** The version the line was read at; null when unknown, so the line carries over as the same number. */
  version: FollowVersion | null
}

/** The one file the reader follows along the timeline. */
export interface FollowState {
  path: string
  /** The reading the reader last chose for it, used wherever the file has both. */
  reading: FileReading
  anchor: FollowAnchor | null
}

/** Whether two versions hold the same files: a commit or stash is the same from any checkout. */
export function sameVersion(a: FollowVersion, b: FollowVersion): boolean {
  return a.scope === b.scope && a.rev === b.rev && (a.scope !== 'worktree' || a.root === b.root)
}

/**
 * The version to compare with when a reading line moves to `current`, or
 * null when the line carries over as the same number: the same version, an
 * unknown one, or a working tree the current checkout cannot read.
 */
export function compareBase(from: FollowVersion | null, current: FollowVersion): FollowVersion | null {
  if (from === null || sameVersion(from, current)) return null
  if (from.scope === 'worktree' && (current.scope === 'worktree' || from.root !== current.root)) return null
  return from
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

/**
 * The card a followed path's reading line belongs to: the one whose new side
 * is the working tree, so a path with both a staged and an unstaged card
 * reads in the unstaged one. Null when the tree draws no card for the path.
 */
export function followKey(rows: readonly TreeRow[], path: string): string | null {
  const cards = rows.filter((row): row is FileRow => row.kind === 'file' && row.path === path)
  return (cards.find(row => row.group !== 'staged') ?? cards[0])?.key ?? null
}

/** Rebuild a stored version, or null when it is not one this version reads. */
function sanitizeVersion(value: unknown): FollowVersion | null {
  if (value === null || typeof value !== 'object') return null
  const { scope, rev, root } = value as Record<string, unknown>
  if (typeof root !== 'string' || root === '') return null
  if (scope === 'worktree') return rev === null ? { scope, rev, root } : null
  if (scope !== 'commit' && scope !== 'stash') return null
  return typeof rev === 'string' && rev !== '' && rev.length <= 256 ? { scope, rev, root } : null
}

/** Rebuild a stored reading line: a positive line, with its version when that is well formed. */
function sanitizeAnchor(value: unknown): FollowAnchor | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { line, version } = value as Record<string, unknown>
  if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) return null
  return { line, version: sanitizeVersion(version) }
}

/** Rebuild a stored follow, or null when it names no file. */
export function sanitizeFollow(value: unknown): FollowState | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { path, reading, anchor } = value as Record<string, unknown>
  if (!isBrowsePath(path, false)) return null
  return { path, reading: reading === 'source' ? 'source' : 'diff', anchor: sanitizeAnchor(anchor) }
}

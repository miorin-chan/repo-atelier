/**
 * Where a file was being read, carried from one version of it to another.
 *
 * The file layer stays open while the timeline moves. Each file remembers the
 * line it was read at and the version that line belongs to, and one comparison
 * of the file carries the line to the next version, however far apart the two
 * are. Everything here is pure.
 */

import type { FileVersion, MarkHunk } from './browse.js'

/** A version together with the checkout it was read from: a working tree is only readable through its own. */
export interface ReadVersion extends FileVersion {
  root: string
}

/** The Git index can supply one text, but has no browsable directory tree or comparison route. */
export type IndexVersion = { scope: 'index'; root: string; rev: null }
export type TextVersion = ReadVersion | IndexVersion

/** The line one file was being read at. */
export interface ReadingLine {
  line: number
  /** The version the line belongs to. */
  version: TextVersion
  /** How far below the top of the view the line stood, in CSS pixels; absent when it was never on screen there. */
  top?: number | undefined
}

/** The line each file was last read at, by {@link readingLineKey}; kept while the panel is mounted. */
export type ReadingLines = Map<string, ReadingLine>

/** The key one file's line is kept under. */
export function readingLineKey(repo: string, path: string, version?: TextVersion): string {
  return JSON.stringify(version?.scope === 'index' ? [repo, path, 'index'] : [repo, path])
}

/** Take the lines of files that moved to their new paths. */
export function moveReadingLines(lines: ReadingLines, repo: string, to: (path: string) => string): void {
  for (const [key, line] of [...lines]) {
    const [root, path] = JSON.parse(key) as [string, string]
    if (root !== repo || to(path) === path) continue
    lines.delete(key)
    lines.set(readingLineKey(repo, to(path)), line)
  }
}

/** Whether two versions hold the same files: a commit or stash is the same from any checkout. */
export function sameVersion(a: ReadVersion, b: ReadVersion): boolean {
  return a.scope === b.scope && a.rev === b.rev && (a.scope !== 'worktree' || a.root === b.root)
}

/**
 * The version to compare with when a reading line moves to `current`, or
 * null when the line carries over as the same number: the same version, or a
 * working tree the current checkout cannot read.
 */
export function compareBase(from: TextVersion, current: TextVersion): ReadVersion | null {
  if (from.scope === 'index' || current.scope === 'index') return null
  if (sameVersion(from, current)) return null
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

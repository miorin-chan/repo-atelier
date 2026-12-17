/**
 * The unchanged lines between hunks, and which of them the reader expanded.
 *
 * A comparison carries only three lines of context around each change. The
 * rest of the file is the same on both sides, so the new side's full text can
 * fill every gap: before the first hunk, between hunks, and after the last
 * one. A gap is a run of new-side line numbers plus the constant offset that
 * turns them into old-side numbers. What the reader expanded is kept as
 * new-side ranges, so a later comparison of the same file clips the ranges to
 * its own gaps instead of forgetting them.
 */

/** Lines one `↑` or `↓` step expands. */
export const CONTEXT_STEP = 20

/** Context lines Git and Jujutsu put around each change. */
const DIFF_CONTEXT = 3

/** Ranges kept per file, and files kept per node. */
export const CONTEXT_RANGES_MAX = 64
export const CONTEXT_FILES_MAX = 200

/** A closed range of new-side line numbers. */
export type LineRange = readonly [number, number]

/** The coordinates of one hunk a gap needs. */
export interface HunkSpan {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: readonly string[]
}

/** One run of unchanged lines. */
export interface Gap {
  /** The hunk this gap precedes; the hunk count for the gap after the last hunk. */
  before: number
  /** First new-side line. */
  start: number
  /** Last new-side line. */
  end: number
  /** Old-side line number minus new-side line number inside the gap. */
  offset: number
}

/** One part of a gap: lines shown, or lines still hidden behind a gap row. */
export type GapPiece =
  | { kind: 'shown', start: number, end: number, offset: number }
  | { kind: 'hidden', start: number, end: number, offset: number }

/** Where a hunk begins and where the next line after it sits, on each side. */
function hunkBounds(hunk: HunkSpan): { oldFirst: number, newFirst: number, oldAfter: number, newAfter: number } {
  // A side with no lines names the line before the hunk, not its first line.
  const oldFirst = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart
  const newFirst = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart
  return { oldFirst, newFirst, oldAfter: oldFirst + hunk.oldLines, newAfter: newFirst + hunk.newLines }
}

/**
 * The new-side line count the hunks prove without the full text: a last hunk
 * with fewer trailing context lines than a diff includes reached the end of
 * the file. Otherwise the count is unknown.
 */
export function knownLineCount(hunks: readonly HunkSpan[]): number | undefined {
  const last = hunks.at(-1)
  if (last === undefined) return undefined
  let trailing = 0
  for (let at = last.lines.length - 1; at >= 0 && last.lines[at][0] === ' '; at -= 1) trailing += 1
  return trailing < DIFF_CONTEXT ? hunkBounds(last).newAfter - 1 : undefined
}

/**
 * The non-empty gaps of a comparison. The gap after the last hunk needs the
 * file's line count; without one it is left out until the full text arrives.
 */
export function diffGaps(hunks: readonly HunkSpan[], total: number | undefined): Gap[] {
  if (hunks.length === 0) return []
  const gaps: Gap[] = []
  let nextNew = 1
  hunks.forEach((hunk, before) => {
    const bounds = hunkBounds(hunk)
    gaps.push({ before, start: nextNew, end: bounds.newFirst - 1, offset: bounds.oldFirst - bounds.newFirst })
    nextNew = bounds.newAfter
  })
  const last = hunkBounds(hunks[hunks.length - 1])
  if (total !== undefined) gaps.push({ before: hunks.length, start: last.newAfter, end: total, offset: last.oldAfter - last.newAfter })
  return gaps.filter(gap => gap.end >= gap.start)
}

/** The last new-side line the hunks cover; a full text shorter than this cannot belong to them. */
export function lastHunkLine(hunks: readonly HunkSpan[]): number {
  const last = hunks.at(-1)
  return last === undefined ? 0 : hunkBounds(last).newAfter - 1
}

/** Sort ranges and merge overlapping or adjacent ones. */
export function normalizeRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = ranges
    .filter(([start, end]) => Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start)
    .sort((a, b) => a[0] - b[0])
  return sorted.reduce<LineRange[]>((merged, range) => {
    const previous = merged.at(-1)
    if (previous !== undefined && range[0] <= previous[1] + 1) {
      merged[merged.length - 1] = [previous[0], Math.max(previous[1], range[1])]
    } else {
      merged.push(range)
    }
    return merged
  }, [])
}

/**
 * Add one range to what a file expanded, keeping only the parts that fall in
 * the current gaps so ranges left from an older comparison do not pile up.
 */
export function expandRange(ranges: readonly LineRange[], gaps: readonly Gap[], range: LineRange): LineRange[] {
  return normalizeRanges([...clipRanges(ranges, gaps), range]).slice(-CONTEXT_RANGES_MAX)
}

/** The parts of some ranges that fall in the given gaps. */
function clipRanges(ranges: readonly LineRange[], gaps: readonly Gap[]): LineRange[] {
  return normalizeRanges(ranges.flatMap(([start, end]) => gaps.flatMap(gap => {
    const from = Math.max(start, gap.start)
    const to = Math.min(end, gap.end)
    return from <= to ? [[from, to] as const] : []
  })))
}

/** Lines some disjoint ranges cover. */
export function rangeLines(ranges: readonly LineRange[]): number {
  return ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0)
}

/**
 * The ranges a whole-file reading shows: what the reader expanded, then each
 * remaining hidden run whole, smallest first, while `budget` lasts. A run
 * that does not fit stays hidden, and `capped` says so.
 */
export function wholeFileRanges(
  gaps: readonly Gap[],
  ranges: readonly LineRange[],
  budget: number,
): { ranges: LineRange[], capped: boolean } {
  const kept = clipRanges(ranges, gaps)
  const hidden = layoutGaps(gaps, kept, Number.POSITIVE_INFINITY).pieces.flat()
    .filter(piece => piece.kind === 'hidden')
    .sort((a, b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start)
  const { added, left } = hidden.reduce(({ added, left }, piece) => {
    const size = piece.end - piece.start + 1
    return size <= left ? { added: [...added, [piece.start, piece.end] as const], left: left - size } : { added, left }
  }, { added: [] as LineRange[], left: budget - rangeLines(kept) })
  return { ranges: normalizeRanges([...kept, ...added]), capped: left < 0 || added.length < hidden.length }
}

/**
 * Record one file's expanded ranges in a node's map, most recent last, so the
 * oldest files fall away first once the map reaches its bound.
 */
export function withContext(
  context: Readonly<Record<string, LineRange[]>>,
  key: string,
  ranges: LineRange[],
): Record<string, LineRange[]> {
  const kept = Object.entries(context).filter(([other]) => other !== key)
  const next = ranges.length === 0 ? kept : [...kept, [key, ranges] as const]
  return Object.fromEntries(next.slice(-CONTEXT_FILES_MAX))
}

/**
 * Split each gap into shown and hidden pieces. Shown lines count against
 * `budget` in reading order; lines past it stay hidden, and `capped` says so.
 */
export function layoutGaps(
  gaps: readonly Gap[],
  ranges: readonly LineRange[],
  budget: number,
): { pieces: GapPiece[][], capped: boolean } {
  let left = Math.max(0, budget)
  let capped = false
  const pieces = gaps.map(gap => {
    const parts: GapPiece[] = []
    const push = (kind: GapPiece['kind'], start: number, end: number) => {
      if (end < start) return
      const previous = parts.at(-1)
      if (previous?.kind === kind && previous.end + 1 === start) previous.end = end
      else parts.push({ kind, start, end, offset: gap.offset })
    }
    let cursor = gap.start
    for (const [start, end] of ranges) {
      const from = Math.max(start, cursor)
      const to = Math.min(end, gap.end)
      if (from > to) continue
      push('hidden', cursor, from - 1)
      const allowed = Math.min(to, from + left - 1)
      if (allowed < to) capped = true
      push('shown', from, allowed)
      push('hidden', allowed + 1, to)
      left -= Math.max(0, allowed - from + 1)
      cursor = to + 1
    }
    push('hidden', cursor, gap.end)
    return parts
  })
  return { pieces, capped }
}

/** The ranges one hidden piece's controls expand. */
export interface PieceActions {
  /** The lines right above what follows the piece (`↑`), when something follows it. */
  up?: LineRange
  /** The lines right below what precedes the piece (`↓`), when something precedes it. */
  down?: LineRange
  /** The whole piece. */
  all: LineRange
}

/**
 * What one hidden piece offers. A piece no longer than one step offers only
 * the whole piece; a piece at the start of the file expands only upward from
 * the hunk below it, and one at the end only downward.
 */
export function pieceActions(piece: GapPiece, total: number | undefined): PieceActions {
  const all: LineRange = [piece.start, piece.end]
  if (piece.end - piece.start + 1 <= CONTEXT_STEP) return { all }
  const atStart = piece.start === 1
  const atEnd = total !== undefined && piece.end === total
  return {
    ...atEnd ? {} : { up: [piece.end - CONTEXT_STEP + 1, piece.end] as const },
    ...atStart ? {} : { down: [piece.start, piece.start + CONTEXT_STEP - 1] as const },
    all,
  }
}

/** Split a full text into lines the way the comparison numbers them. */
export function textLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Whether a full text's object id is the one the comparison read for its new side. */
export function sameContent(newOid: string | undefined, oid: string | undefined): boolean {
  return newOid !== undefined && oid !== undefined && newOid.length >= 7 && oid.startsWith(newOid)
}

/**
 * Rewritten lines: which deletion and addition of a change are two versions of
 * one line, what differs between them, and whether that difference is local
 * enough to read inside one line.
 *
 * Git reports a rewritten line as a deletion and an addition. Nothing in the
 * hunk says which addition replaces which deletion, so this module aligns the
 * two runs by how much text each pair shares. It works on plain line texts;
 * numbering, staging, and drawing belong to the comparison view.
 */

import type { HighlightSpan } from '../primitives.js'

/**
 * How the one-column layout draws a rewritten line: `auto` merges it into one
 * line when the change is local, `lines` always keeps the deletion and the
 * addition apart, and `inline` merges every pair.
 */
export const DIFF_STYLES = ['auto', 'lines', 'inline'] as const
export type DiffStyle = typeof DIFF_STYLES[number]

/** Whether a stored value names a diff style. */
export function isDiffStyle(value: unknown): value is DiffStyle {
  return (DIFF_STYLES as readonly unknown[]).includes(value)
}

/** A run of a rewritten line's text. */
export interface InlineSegment {
  /** Unchanged, only in the old line, or only in the new line. */
  kind: 'same' | 'del' | 'add'
  text: string
  /** Where the run starts: in the old line for `del`, in the new line otherwise. */
  at: number
}

/** What differs between two versions of one line. */
export interface LineComparison {
  segments: InlineSegment[]
  /** The share of both lines' visible text that stayed, from 0 to 1. */
  kept: number
  /** How many separate places changed. */
  places: number
}

/** One deletion and the addition that replaces it, by their positions in their runs. */
export interface Rewrite {
  del: number
  add: number
  segments: InlineSegment[]
}

/** A local change keeps at least this share of the two lines' visible text. */
export const LOCAL_KEPT_MIN = 0.5

/** A local change touches at most this many separate places. */
export const LOCAL_PLACES_MAX = 3

/** Token pairs one line comparison may weigh; past it the differing middle counts as one change. */
const TOKEN_CELLS_MAX = 40_000

/** Line pairs one change may weigh; past it lines pair by position. */
const LINE_CELLS_MAX = 1024

/**
 * Words, single characters of scripts written without spaces, runs of emoji
 * (whose joined sequences must not break), and every other character alone.
 */
const TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{M}\p{N}_$]+|[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f]+|[^]/gu

function tokens(line: string): string[] {
  return line.match(TOKEN) ?? []
}

/** The number of characters a reader can see in a text. */
function visible(text: string): number {
  return text.replace(/\s+/gu, '').length
}

/** A run of tokens before the segments get their offsets. */
interface Run {
  /** Text only in the old line. */
  del: string
  /** Text only in the new line. */
  add: string
  /** Unchanged text after them. */
  same: string
}

/** Append one step to a list of runs, opening a new run when a change follows unchanged text. */
function append(runs: Run[], kind: 'same' | 'del' | 'add', text: string): void {
  const last = runs.at(-1)
  if (last === undefined || (kind !== 'same' && last.same !== '')) runs.push({ del: '', add: '', same: '', [kind]: text })
  else last[kind] += text
}

/** Align two token lists by their longest common subsequence. */
function align(before: readonly string[], after: readonly string[]): Run[] {
  const runs: Run[] = []
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let end = 0
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end += 1
  append(runs, 'same', before.slice(0, start).join(''))
  const left = before.slice(start, before.length - end)
  const right = after.slice(start, after.length - end)
  if (left.length * right.length > TOKEN_CELLS_MAX) {
    append(runs, 'del', left.join(''))
    append(runs, 'add', right.join(''))
  } else {
    const width = right.length + 1
    const longest = new Uint16Array((left.length + 1) * width)
    for (let i = left.length - 1; i >= 0; i -= 1) {
      for (let j = right.length - 1; j >= 0; j -= 1) {
        longest[i * width + j] = left[i] === right[j]
          ? longest[(i + 1) * width + j + 1] + 1
          : Math.max(longest[(i + 1) * width + j], longest[i * width + j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) {
        append(runs, 'same', left[i])
        i += 1
        j += 1
      } else if (j >= right.length || (i < left.length && longest[(i + 1) * width + j] >= longest[i * width + j + 1])) {
        append(runs, 'del', left[i])
        i += 1
      } else {
        append(runs, 'add', right[j])
        j += 1
      }
    }
  }
  append(runs, 'same', before.slice(before.length - end).join(''))
  return runs
}

/** The visible size of the change that opens a run. */
function changeSize(run: Run): number {
  return Math.max(visible(run.del), visible(run.add))
}

/**
 * Join changes separated by unchanged text no longer than either of them, such
 * as the comma two rewritten arguments share. Such an island says nothing a
 * reader can hold on to, and leaving it splits one change into fragments.
 */
function joinFragments(runs: readonly Run[]): Run[] {
  const joined: Run[] = []
  for (const run of runs) {
    let next = run
    for (let last = joined.at(-1); last !== undefined; last = joined.at(-1)) {
      if (last.del === '' && last.add === '') break
      if (next.del === '' && next.add === '') break
      if (visible(last.same) > Math.min(changeSize(last), changeSize(next))) break
      joined.pop()
      next = { del: last.del + last.same + next.del, add: last.add + last.same + next.add, same: next.same }
    }
    joined.push(next)
  }
  return joined
}

/** Compare two versions of one line word by word. */
export function compareLine(before: string, after: string): LineComparison {
  const runs = joinFragments(align(tokens(before), tokens(after)))
  const segments: InlineSegment[] = []
  let oldAt = 0
  let newAt = 0
  for (const run of runs) {
    if (run.del !== '') segments.push({ kind: 'del', text: run.del, at: oldAt })
    if (run.add !== '') segments.push({ kind: 'add', text: run.add, at: newAt })
    oldAt += run.del.length
    newAt += run.add.length
    if (run.same !== '') segments.push({ kind: 'same', text: run.same, at: newAt })
    oldAt += run.same.length
    newAt += run.same.length
  }
  const total = visible(before) + visible(after)
  return {
    segments,
    // Lines that differ in whitespace alone keep everything there is to see.
    kept: total === 0 ? 1 : 2 * runs.reduce((sum, run) => sum + visible(run.same), 0) / total,
    places: runs.filter(run => run.del !== '' || run.add !== '').length,
  }
}

/** Whether a rewritten line's change is local: most of the text stayed, and few places changed. */
export function isLocalChange({ kept, places }: Pick<LineComparison, 'kept' | 'places'>): boolean {
  return kept >= LOCAL_KEPT_MIN && places <= LOCAL_PLACES_MAX
}

/**
 * Whether two texts look the same, as when only a line ending changed. One
 * merged line could not show what changed, so such a pair stays two lines.
 */
function looksSame(before: string, after: string): boolean {
  return before.replace(/\r$/u, '') === after.replace(/\r$/u, '')
}

/** An upper bound of what two lines can keep, from the characters they share in any order. */
function keptBound(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>, total: number): number {
  let shared = 0
  for (const [char, count] of before) shared += Math.min(count, after.get(char) ?? 0)
  return total === 0 ? 1 : 2 * shared / total
}

/** How often each visible character occurs in a line. */
function characters(line: string): Map<string, number> {
  const counts = new Map<string, number>()
  // UTF-16 units, the measure `visible` counts in.
  for (const char of line.replace(/\s+/gu, '').split('')) counts.set(char, (counts.get(char) ?? 0) + 1)
  return counts
}

/** The local rewrites that keep the most text, without crossing each other. */
function alignLocal(dels: readonly string[], adds: readonly string[], mayPair: (del: number, add: number) => boolean): Rewrite[] {
  const delChars = dels.map(characters)
  const addChars = adds.map(characters)
  const compare = (del: number, add: number): LineComparison | null => {
    if (!mayPair(del, add) || looksSame(dels[del], adds[add])) return null
    const total = visible(dels[del]) + visible(adds[add])
    if (keptBound(delChars[del], addChars[add], total) < LOCAL_KEPT_MIN) return null
    const comparison = compareLine(dels[del], adds[add])
    return isLocalChange(comparison) ? comparison : null
  }
  if (dels.length * adds.length > LINE_CELLS_MAX) {
    return dels.slice(0, adds.length).flatMap((_, at): Rewrite[] => {
      const comparison = compare(at, at)
      return comparison === null ? [] : [{ del: at, add: at, segments: comparison.segments }]
    })
  }
  const pairs = dels.map((_, del) => adds.map((_, add) => compare(del, add)))
  const width = adds.length + 1
  const best = new Float64Array((dels.length + 1) * width)
  for (let del = dels.length - 1; del >= 0; del -= 1) {
    for (let add = adds.length - 1; add >= 0; add -= 1) {
      const pair = pairs[del][add]
      best[del * width + add] = Math.max(
        best[(del + 1) * width + add], best[del * width + add + 1],
        pair === null ? 0 : pair.kept + best[(del + 1) * width + add + 1],
      )
    }
  }
  const rewrites: Rewrite[] = []
  for (let del = 0, add = 0; del < dels.length && add < adds.length;) {
    const pair = pairs[del][add]
    const here = best[del * width + add]
    if (pair !== null && here === pair.kept + best[(del + 1) * width + add + 1]) {
      rewrites.push({ del, add, segments: pair.segments })
      del += 1
      add += 1
    } else if (here === best[(del + 1) * width + add]) del += 1
    else add += 1
  }
  return rewrites
}

/** Pair what the local rewrites left between them, first deletion with first addition. */
function pairRest(
  local: readonly Rewrite[], dels: readonly string[], adds: readonly string[], mayPair: (del: number, add: number) => boolean,
): Rewrite[] {
  const all: Rewrite[] = []
  let del = 0
  let add = 0
  for (const next of [...local, { del: dels.length, add: adds.length, segments: null }]) {
    for (; del < next.del; del += 1) {
      let candidate = add
      while (candidate < next.add && (!mayPair(del, candidate) || looksSame(dels[del], adds[candidate]))) candidate += 1
      if (candidate === next.add) continue
      all.push({ del, add: candidate, segments: compareLine(dels[del], adds[candidate]).segments })
      add = candidate + 1
    }
    if (next.segments !== null) all.push(next)
    del = next.del + 1
    add = next.add + 1
  }
  return all
}

/**
 * The deletions and additions of one change that the style draws as one line,
 * in reading order. `mayPair` refuses pairs that must stay apart, such as a
 * staged deletion and an unstaged addition.
 */
export function pairRewrites(
  dels: readonly string[], adds: readonly string[], style: DiffStyle, mayPair: (del: number, add: number) => boolean = () => true,
): Rewrite[] {
  if (style === 'lines' || dels.length === 0 || adds.length === 0) return []
  const local = alignLocal(dels, adds, mayPair)
  return style === 'auto' ? local : pairRest(local, dels, adds, mayPair)
}

/** The part of a highlighted line one segment covers, keeping each token's style. */
export function sliceSpans(spans: readonly HighlightSpan[], start: number, end: number): HighlightSpan[] {
  let at = 0
  return spans.flatMap((span): HighlightSpan[] => {
    const from = Math.max(start, at) - at
    const to = Math.min(end, at + span.text.length) - at
    at += span.text.length
    return from < to ? [{ ...span, text: span.text.slice(from, to) }] : []
  })
}

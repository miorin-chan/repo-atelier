/**
 * Searching the content of one version's files, as `vcs.content-search`
 * answers it.
 *
 * Both backends search on their own and print one line per hit; this module
 * says what counts as a match, and how much of a line a reader needs to see.
 */

/** Shortest query whose content is searched: a single letter is in almost every line. */
export const CONTENT_QUERY_MIN = 2

/** Lines one answer returns. */
export const CONTENT_HIT_MAX = 500

/** Characters of a line an answer keeps, and how many of them lead up to the match. */
export const CONTENT_LINE_MAX = 240
const LEAD_MAX = 40

/** One line that contains the query. */
export interface ContentHit {
  /** Line number, from 1. */
  line: number
  /** The line without its indentation, cut to what surrounds the first match. */
  text: string
}

/** The hits of one file. */
export interface ContentMatches {
  path: string
  hits: ContentHit[]
}

/** One content search's answer. */
export interface ContentSearchAnswer {
  /** Files by path, each with its hits by line. */
  files: ContentMatches[]
  /** True when the version holds more hits than the answer. */
  truncated: boolean
}

/** One hit as a backend prints it. */
export interface RawHit {
  path: string
  line: number
  text: string
}

/** Where a query matches in a line: literal text, ignoring case. */
export function matchRanges(text: string, query: string): { from: number, to: number }[] {
  if (query === '') return []
  const pattern = new RegExp(query.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&'), 'giu')
  return [...text.matchAll(pattern)].map(match => ({ from: match.index, to: match.index + match[0].length }))
}

/** Cut a line to what surrounds its first match. */
export function hitText(line: string, query: string): string {
  const text = line.trim()
  if (text.length <= CONTENT_LINE_MAX) return text
  const first = matchRanges(text, query)[0]?.from ?? 0
  const from = first <= LEAD_MAX ? 0 : first - LEAD_MAX
  const cut = text.slice(from, from + CONTENT_LINE_MAX)
  return `${from > 0 ? '…' : ''}${cut}${from + CONTENT_LINE_MAX < text.length ? '…' : ''}`
}

/** Group hits by file, up to the cap. A file named twice keeps the hits of its first appearance. */
export function contentAnswer(hits: readonly RawHit[], query: string, cut = false): ContentSearchAnswer {
  const files = new Map<string, ContentHit[]>()
  for (const { path, line, text } of hits.slice(0, CONTENT_HIT_MAX)) {
    const hit = { line, text: hitText(text, query) }
    const file = files.get(path)
    if (file === undefined) files.set(path, [hit])
    else file.push(hit)
  }
  return {
    files: [...files].map(([path, found]) => ({ path, hits: found })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    truncated: cut || hits.length > CONTENT_HIT_MAX,
  }
}

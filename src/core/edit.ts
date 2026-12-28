/**
 * Edits of one working-tree file: the size limit, and the line endings a
 * text editor does not carry.
 *
 * The editor breaks lines at line feeds alone. The Host therefore hands out
 * line-feed text with the file's own ending beside it and restores that ending
 * on save, so an edit never rewrites the untouched lines.
 */

/** Largest file that can be edited, in bytes. */
export const EDIT_MAX_BYTES = 512 * 1024

/** The one line ending a file uses throughout. */
export type LineEnding = 'lf' | 'crlf'

/** One working-tree file opened for editing. */
export interface EditableFile {
  path: string
  /** The whole text, with line feeds only. */
  text: string
  lineEnding: LineEnding
  /** Names the content that was read; a save is refused once the file has another. */
  version: string
}

/** One accepted save: the version the write left, which the next save must find. */
export type SavedFile = Pick<EditableFile, 'path' | 'version'>

/** Whether a request value names a line ending. */
export function isLineEnding(value: unknown): value is LineEnding {
  return value === 'lf' || value === 'crlf'
}

/** The line ending a text uses throughout, or null when it mixes them. */
export function lineEndingOf(text: string): LineEnding | null {
  if (!text.includes('\r')) return 'lf'
  return /\r(?!\n)|(?<!\r)\n/u.test(text) ? null : 'crlf'
}

/** Read a text with line feeds only. */
export function toLineFeeds(text: string): string {
  return text.replaceAll('\r\n', '\n')
}

/** Give a line-feed text the ending its file uses. */
export function withLineEnding(text: string, ending: LineEnding): string {
  return ending === 'crlf' ? text.replaceAll('\n', '\r\n') : text
}

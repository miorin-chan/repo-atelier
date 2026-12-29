/**
 * Organizing files from the file tree: what a typed name or a drop asks of the
 * Host, and the step each finished action leaves behind for undo. Everything
 * here is pure; `useFileOrganizer.ts` carries it out.
 */

import { isAtOrBelow, isDirPath, plainPath, topmostPaths } from '../../core/files.js'
import type { FileAnswer, FileMove, FileUndo, UnrecordedContent } from '../../core/files.js'
import type { ApiFailure } from '../api.js'
import type { Draft } from '../drafts.js'
import { isBrowsePath, parentDir } from './browse.js'
import type { FileTreeStop } from './file-tree.js'

/** Steps the panel can take back, newest last. */
export const FILE_STEPS_MAX = 50

/** What a finished step did, for the line that says so. */
export type FileStepSummary =
  | { kind: 'created', path: string }
  /** Another name in the same directory. */
  | { kind: 'renamed', from: string, to: string }
  /** Another directory; `to` is where the first entry went. */
  | { kind: 'moved', from: string, to: string, count: number }
  | { kind: 'deleted', path: string, count: number }

/** One finished step, with all it takes to undo it here and on the Host. */
export interface FileStep {
  undo: FileUndo
  summary: FileStepSummary
  /** The unsaved edits a deletion took along, by path. */
  drafts: readonly (readonly [string, Draft])[]
  /** A draft appeared during a move, so undo must leave the drafts at their original paths too. */
  draftsStayed?: true
  /** The opened file a deletion closed. */
  closed: string | null
}

/** The steps of each repository that can still be undone, newest last; kept while the panel is mounted. */
export type FileSteps = Map<string, readonly FileStep[]>

/** The Host's word on one action, or why there is none. */
export type OrganizeOutcome =
  | { status: 'answered', answer: FileAnswer }
  | { status: 'failed', error: ApiFailure }
  /** Another write runs in the repository. */
  | { status: 'busy' }

/** What a deletion takes along that needs the reader's word. */
export interface DeleteQuestion {
  paths: readonly string[]
  unrecorded: UnrecordedContent
  /** Files with unsaved edits among them. */
  drafts: number
}

/** The last part of a path, without a directory's slash. */
export function baseName(path: string): string {
  const plain = plainPath(path)
  return plain.slice(plain.lastIndexOf('/') + 1)
}

/** The directory a new entry goes into when the cursor is on a row; the root is the empty string. */
export function directoryAt(path: string | null): string {
  return path === null ? '' : isDirPath(path) ? path : parentDir(path)
}

/** The path a typed name creates inside a directory, or null when it is none. A trailing slash asks for a folder. */
export function createdPath(dir: string, typed: string, folder: boolean): string | null {
  const name = typed.trim()
  if (name === '') return null
  const path = `${dir}${folder && !isDirPath(name) ? `${name}/` : name}`
  return isBrowsePath(path, isDirPath(path)) ? path : null
}

/** The path a typed one gives an entry, or null when it is none. A file sent to `folder/` keeps its name. */
export function renamedPath(from: string, typed: string): string | null {
  const name = typed.trim()
  if (name === '') return null
  const path = isDirPath(from) ? `${plainPath(name)}/` : isDirPath(name) ? `${name}${baseName(from)}` : name
  return isBrowsePath(path, isDirPath(from)) ? path : null
}

/** The part of a path that renaming selects: the name, without a file's extension. */
export function nameRange(path: string): { from: number, to: number } {
  const plain = plainPath(path)
  const from = plain.lastIndexOf('/') + 1
  const dot = isDirPath(path) ? -1 : plain.lastIndexOf('.')
  return { from, to: dot > from ? dot : plain.length }
}

/** The moves that put entries into a directory, or none when one of them cannot go there. */
export function dropMoves(paths: readonly string[], dir: string): FileMove[] {
  const entries = topmostPaths(paths)
  if (entries.some(path => dir !== '' && isAtOrBelow(dir, path))) return []
  return entries.filter(path => parentDir(path) !== dir)
    .map(path => ({ from: path, to: `${dir}${baseName(path)}${isDirPath(path) ? '/' : ''}` }))
}

/** The row the cursor goes to when entries are deleted: the next one that stays, or the last one before them. */
export function neighborOf(stops: readonly FileTreeStop[], deleted: readonly string[]): string | null {
  const stays = stops.map(stop => !deleted.some(path => isAtOrBelow(stop.path, path)))
  const last = stays.lastIndexOf(false)
  const next = stays.indexOf(true, last + 1)
  return stops[next >= 0 ? next : stays.lastIndexOf(true)]?.path ?? null
}

/** Say what a move did, in the words of a rename when the entry has a new name. */
export function summarizeMove(moves: readonly FileMove[]): FileStepSummary {
  const { from, to } = moves[0]!
  return moves.length === 1 && baseName(from) !== baseName(to)
    ? { kind: 'renamed', from, to } : { kind: 'moved', from, to, count: moves.length }
}

/**
 * Organizing the files of a working tree: create, move, delete, and take the
 * last step back.
 *
 * Paths are the ones the file tree shows: repository-relative, with a
 * trailing slash on a directory. Every action the Host carries out answers
 * with the step that undoes it, so the Host keeps no list of steps and the
 * client decides how far back one can go.
 */

/** Entries one action may name. */
export const FILE_ACTION_MAX = 500

/** Paths a confirmation lists; the rest are counted. */
export const UNRECORDED_SAMPLE_MAX = 5

/** Days a deleted entry can still be put back. */
export const TRASH_DAYS = 7

/** One entry's old and new path. */
export interface FileMove {
  from: string
  to: string
}

/** How to take one finished action back. */
export type FileUndo =
  /** `version` names the empty file that was written; a file written to since is kept. */
  | { kind: 'create', path: string, version: string | null, dirs: string[] }
  | { kind: 'move', moves: FileMove[], dirs: string[] }
  /** The deleted entries, by the name the Host put them away under. */
  | { kind: 'delete', id: string }

/** When a deletion asks before it runs: for content only the disk holds, in any case, or no more. */
export type DeleteAsk = 'unrecorded' | 'always' | 'never'

/** One request to organize files. `dirs` are the directories an action created on its way, outermost first. */
export type FileAction =
  /** A trailing slash creates a directory. */
  | { action: 'create', path: string }
  | { action: 'move', moves: FileMove[] }
  | { action: 'delete', paths: string[], ask: DeleteAsk }
  | { action: 'undo', undo: FileUndo }

const DELETE_ASKS: readonly DeleteAsk[] = ['unrecorded', 'always', 'never']

/** Content a deletion would take that the backend has not recorded. */
export interface UnrecordedContent {
  /** The first few entries, at most {@link UNRECORDED_SAMPLE_MAX}. */
  paths: string[]
  total: number
  /** True when there is more than `total` counted. */
  more: boolean
}

/** The Host's answer: the action is done, taken back, or needs the user's word first. */
export type FileAnswer =
  | { outcome: 'done', undo: FileUndo }
  | { outcome: 'undone' }
  | { outcome: 'confirm', unrecorded: UnrecordedContent }

/** Name of a set of deleted entries: when it was deleted, then a random part. */
export const TRASH_ID = /^([0-9a-z]{1,12})-[0-9a-f]{16}$/u

/** Whether a tree path names a directory. */
export function isDirPath(path: string): boolean {
  return path.endsWith('/')
}

/** A tree path without a directory's trailing slash. */
export function plainPath(path: string): string {
  return isDirPath(path) ? path.slice(0, -1) : path
}

/** Whether `path` is `ancestor` or lies below it. */
export function isAtOrBelow(path: string, ancestor: string): boolean {
  const [inner, outer] = [plainPath(path), plainPath(ancestor)]
  return inner === outer || inner.startsWith(`${outer}/`)
}

/** Drop repeats and every path that lies below another one of the list. */
export function topmostPaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths)]
  return unique.filter(path => !unique.some(other => other !== path && isAtOrBelow(path, other)))
}

/** Where a move takes one path: the moved entry itself, or anything below it. */
export function movedPath(path: string, moves: readonly FileMove[]): string {
  const move = moves.find(({ from }) => isAtOrBelow(path, from))
  return move === undefined ? path : `${plainPath(move.to)}${path.slice(plainPath(move.from).length)}`
}

/** Read a tree path, keeping a directory's trailing slash. */
function parsePath(value: unknown, validate: (path: unknown) => string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const path = validate(plainPath(value))
  return path === undefined ? undefined : isDirPath(value) ? `${path}/` : path
}

/** Read a list whose every item parses, within the size one action may have. */
function parseList<T>(value: unknown, parse: (item: unknown) => T | undefined, min = 1): T[] | undefined {
  if (!Array.isArray(value) || value.length < min || value.length > FILE_ACTION_MAX) return undefined
  const items = value.map(parse)
  return items.every(item => item !== undefined) ? items as T[] : undefined
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Read one request, or undefined when it is not one. */
export function parseFileAction(value: unknown, validate: (path: unknown) => string | undefined): FileAction | undefined {
  const body = record(value)
  const path = (item: unknown) => parsePath(item, validate)
  const move = (item: unknown): FileMove | undefined => {
    const [from, to] = [path(record(item).from), path(record(item).to)]
    return from === undefined || to === undefined || isDirPath(from) !== isDirPath(to) ? undefined : { from, to }
  }
  switch (body.action) {
    case 'create': {
      const created = path(body.path)
      return created === undefined ? undefined : { action: 'create', path: created }
    }
    case 'move': {
      const moves = parseList(body.moves, move)
      return moves === undefined ? undefined : { action: 'move', moves }
    }
    case 'delete': {
      const paths = parseList(body.paths, path)
      const ask = DELETE_ASKS.find(known => known === body.ask)
      return paths === undefined || ask === undefined ? undefined : { action: 'delete', paths, ask }
    }
    case 'undo': {
      const undo = record(body.undo)
      if (undo.kind === 'delete') {
        return typeof undo.id === 'string' && TRASH_ID.test(undo.id) ? { action: 'undo', undo: { kind: 'delete', id: undo.id } } : undefined
      }
      const dirs = parseList(undo.dirs, path, 0)
      if (dirs === undefined) return undefined
      if (undo.kind === 'move') {
        const moves = parseList(undo.moves, move)
        return moves === undefined ? undefined : { action: 'undo', undo: { kind: 'move', moves, dirs } }
      }
      const created = path(undo.path)
      if (undo.kind !== 'create' || created === undefined) return undefined
      if (isDirPath(created) ? undo.version !== null : typeof undo.version !== 'string') return undefined
      return { action: 'undo', undo: { kind: 'create', path: created, version: undo.version as string | null, dirs } }
    }
    default:
      return undefined
  }
}

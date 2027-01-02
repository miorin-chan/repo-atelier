/**
 * Pure, zero-dependency state keys, validators, constants, and types shared
 * between session state persistence (`state.ts`), reading handoff (`handoff.ts`),
 * and panel modules. Keeping them here lets startup shells load without pulling
 * heavy timeline, diff, or tree modules into the entry bundle.
 */

/** Whether a value is a non-null object to read fields from. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

/** Keys of rows the current layouts can persist. */
const ROW_KEY = /^(?:staged|unstaged|merged|merged-dir|commit|stash|stash-dir|stash-untracked)\|/u

/**
 * Whether a persisted key still addresses a row of this model. Older sessions
 * keyed untracked files by an `untracked|` group, which no longer exists.
 */
export function isRowKey(key: unknown): boolean {
  return typeof key === 'string' && ROW_KEY.test(key)
}

/** Open directories of the file tree the stored state remembers, newest last. */
export const TREE_DIRS_MAX = 500

/** Whether a value is a repository-relative path, a directory's ending with one slash. */
export function isBrowsePath(value: unknown, dir: boolean): value is string {
  if (typeof value !== 'string' || value === '' || value.length > 4096) return false
  if (dir !== value.endsWith('/')) return false
  const body = dir ? value.slice(0, -1) : value
  return body !== '' && !body.startsWith('/') && body.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/** Rebuild the stored open directories, keeping the newest well-formed ones. */
export function sanitizeTreeDirs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((path): path is string => isBrowsePath(path, true)))].slice(-TREE_DIRS_MAX)
}

/** Ranges kept per file, and files kept per node. */
export const CONTEXT_RANGES_MAX = 64
export const CONTEXT_FILES_MAX = 200

/** A closed range of new-side line numbers. */
export type LineRange = readonly [number, number]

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

export function isActivityEntryKey(value: unknown): value is string {
  return typeof value === 'string' && /^(?:commit|stash)\0[^\0]+\0(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)
}

function isBatchKey(value: unknown): value is string {
  return typeof value === 'string' && /^batch\0[^\0]+\0(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)
}

export function isActivityEventKey(value: unknown): value is string {
  return isBatchKey(value) || (isActivityEntryKey(value) && value.startsWith('commit\0'))
}

export function isActivityStopKey(value: unknown): value is string {
  return isActivityEntryKey(value) || isBatchKey(value)
}

export function stashSha(node: unknown): string | null {
  if (typeof node !== 'string') return null
  return /^stash:([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(node)?.[1] ?? null
}

/**
 * The batch sync's remembered left-click action (DESIGN.md, 仓库行的同步与平铺列同步).
 * Rebase rewrites local commits, so it only ever runs once from the menu.
 */
export type BatchSyncMode = 'sync' | 'fetch' | 'pull' | 'push'

/** The left-click actions in the batch menu's order. */
export const BATCH_SYNC_MODES: readonly BatchSyncMode[] = Object.freeze(['sync', 'fetch', 'pull', 'push'])

/** Whether a menu action is a left-click mode rather than a one-off command. */
export function isBatchSyncMode(action: string): action is BatchSyncMode {
  return (BATCH_SYNC_MODES as readonly string[]).includes(action)
}

/** One column of the panel, in reading order. */
export type ColumnId = 'repos' | 'history'

/** The narrowest each column may be drawn; History holds the diffs. */
export const COLUMN_MIN: Readonly<Record<ColumnId, number>> = Object.freeze({ repos: 280, history: 440 })

/**
 * The column layouts the user chooses from: both columns, History alone, or
 * Repositories widened into tiles that fill the panel by themselves.
 */
export type PanelLayout = 'repos' | 'history' | 'tiles'

/** The columns each layout keeps open, in reading order; the keys are in the order the layout menu lists them. */
export const LAYOUT_COLUMNS: Readonly<Record<PanelLayout, readonly ColumnId[]>> = Object.freeze({
  repos: Object.freeze(['repos', 'history'] as const),
  history: Object.freeze(['history'] as const),
  tiles: Object.freeze(['repos'] as const),
})

/** The layouts in the order the layout menu lists them. */
export const PANEL_LAYOUTS = Object.freeze(Object.keys(LAYOUT_COLUMNS)) as readonly PanelLayout[]

/** Shared by the list and its stored reading position, including before the panel loads. */
export const FILTERS = ['unsaved', 'unique', 'diverged', 'behind', 'merged', 'stash', 'op'] as const
export type FilterId = typeof FILTERS[number]
export type RepositoryRule = 'active' | 'clean'
export type ListFilters =
  | { kind: 'repositories'; query: string; rule: RepositoryRule | null; state: FilterId | null }
  | { kind: 'turn'; query: string }

export const NO_LIST_FILTERS: ListFilters = Object.freeze({ kind: 'repositories', query: '', rule: null, state: null })

/** Turn filters require the live navigation payload, so they never cross scopes. */
export function restoreListFilters(value: unknown): ListFilters {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'repositories') return NO_LIST_FILTERS
  const filter = value as Record<string, unknown>
  return {
    kind: 'repositories',
    query: typeof filter.query === 'string' ? filter.query : '',
    state: FILTERS.find(id => id === filter.state) ?? null,
    rule: filter.rule === 'active' || filter.rule === 'clean' ? filter.rule : null,
  }
}

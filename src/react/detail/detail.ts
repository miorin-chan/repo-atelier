/**
 * Pure rules for the detail pane shared by the working tree and commits.
 *
 * A selected node is normalized into file groups: a backend with a separate
 * working tree supplies staged and unstaged groups, with untracked files
 * merged into unstaged; a commit (or a working-copy commit) has one group. The
 * change tree renders the groups' rows and reads one comparison per file row,
 * so a file's row and its diff are one thing.
 */

import type { DiffTarget } from '../api.js'
import { buildNodeRows, summarizeEntries } from './tree.js'
import type { FileEntry, RowGroup, TreeRow, UntrackedChild } from './tree.js'

/** Changed lines above which a file stays folded when every file is expanded. */
export const FOLD_LINES = 1000

/** Changed lines expanded files may render before the remaining files stay folded. */
export const STREAM_BUDGET = 20_000

/** Below this tree width the side-by-side layout renders as one column. */
export const SPLIT_MIN_WIDTH = 640

/** Rendered height of one diff line at the default code font size, in CSS
 * pixels (`--vcs-diff-line-height` in FileDiff.css). */
const LINE_HEIGHT = 22

/** Lines `FileDiff` renders at most per comparison. */
const MAX_LINES = 5000

/** One file group of the change tree: a working-tree group or one commit. */
export interface FileGroup extends RowGroup {
  header: boolean
}

/** The status groups one working-tree answer may carry. */
export interface WorktreeStatus {
  untrackedTotal?: number
  untrackedAdded?: number | null
  groups?: {
    staged?: readonly FileEntry[]
    unstaged?: readonly FileEntry[]
    untracked?: readonly FileEntry[]
  }
}

/** One file's section in the rendered comparison list. */
export interface Section {
  key: string
  group: string
  entry: FileEntry
  target: DiffTarget
}

/** Why the folding budget kept a file closed. */
export type FoldReason = 'large' | 'budget'

/** What a commit's changes are compared against. */
export type ComparisonBase =
  | { kind: 'root' }
  | { kind: 'parent'; parent: string }
  /** The first parent alone, with the parents merged into it. */
  | { kind: 'merge'; parent: string; merged: readonly string[] }
  /** The automatic merge of all parents. */
  | { kind: 'autoMerge'; parents: readonly string[] }

/**
 * File groups of the working tree.
 *
 * In a staging view untracked files join the unstaged group. A temporary
 * checkout shows them apart from both comparisons against the index.
 */
export function worktreeGroups(status: WorktreeStatus | null, separateUntracked = false): FileGroup[] {
  const untracked = status?.groups?.untracked ?? []
  const unstaged = status?.groups?.unstaged ?? []
  return [
    { id: 'staged', entries: status?.groups?.staged ?? [], header: true },
    ...(separateUntracked ? [{ id: 'unstaged', entries: unstaged, header: true }] : []),
    {
      id: separateUntracked ? 'untracked' : 'unstaged',
      entries: separateUntracked ? untracked : [...unstaged, ...untracked],
      header: true,
      untrackedTotal: status?.untrackedTotal ?? untracked.length,
      untrackedAdded: status?.untrackedAdded,
    },
  ].filter(group => group.entries.length > 0)
}

/** One Git row per path, with the original entries for its two comparisons. */
export function mergedWorktreeGroups(groups: readonly FileGroup[]): FileGroup[] {
  const files = new Map<string, Record<string, FileEntry>>()
  const directories: FileEntry[] = []
  for (const group of groups) {
    for (const entry of group.entries) {
      if (entry.directory === true) {
        directories.push(entry)
        continue
      }
      const sources: Record<string, FileEntry> = files.get(entry.path) ?? {}
      sources[group.id === 'untracked' ? 'unstaged' : group.id] = entry
      files.set(entry.path, sources)
    }
  }
  const entries: FileEntry[] = [...files.values()].map(sources => {
    const { staged, unstaged } = sources
    return {
      ...staged, ...unstaged, sources,
      origPath: staged?.origPath ?? unstaged?.origPath,
      added: (staged?.added ?? 0) + (unstaged?.added ?? 0),
      deleted: (staged?.deleted ?? 0) + (unstaged?.deleted ?? 0),
      binary: staged?.binary === true || unstaged?.binary === true,
    }
  })
  entries.push(...directories)
  return entries.length === 0 ? [] : [{ id: 'merged', entries, header: false }]
}

/** Preserve each comparison's scope and rename path in either layout. */
export function diffTargets(group: string, entry: FileEntry, rev: string | null): DiffTarget[] {
  if (group !== 'merged') return [diffTarget(group, entry, rev)]
  if (entry.sources === undefined) return [diffTarget('unstaged', entry, rev)]
  return ['staged', 'unstaged'].flatMap(side => {
    const source = entry.sources?.[side]
    return source === undefined ? [] : [diffTarget(side, source, rev)]
  })
}

/** Comparison answers the diffs and sources of one panel keep. */
export const DIFF_CACHE_LIMIT = 300

/**
 * The key one comparison answer is kept under. A working tree's answers also
 * carry the background revision they were read at, so a save reads them again.
 */
export function diffCacheKey(repo: string, target: DiffTarget, revision: number, worktreeRevision: number | undefined): string {
  return JSON.stringify([repo, JSON.stringify([target.scope, target.path, target.oldPath, target.rev]), revision, worktreeRevision])
}

/** File groups of one commit. */
export function revisionGroups(kind: 'commit' | 'stash', files: readonly FileEntry[]): FileGroup[] {
  return files.length === 0 ? [] : [{ id: kind, entries: files, header: false }]
}

/**
 * The comparison one file asks `vcs.diff` for. The scope comes from the file,
 * not from its group: an untracked file compares its whole content against the
 * index even though its row sits in the unstaged group.
 */
export function diffTarget(group: string, entry: FileEntry, rev: string | null): DiffTarget {
  const scope = group === 'stash' ? (entry.untracked === true ? 'stash-untracked' : 'stash')
    : group === 'commit' ? 'commit' : (entry.untracked === true ? 'untracked' : group)
  const target: DiffTarget = { scope, path: entry.path }
  if (entry.origPath !== undefined) target.oldPath = entry.origPath
  if (group === 'commit' || group === 'stash') target.rev = rev
  return target
}

/** The file sections one row list renders, in row order. */
export function sectionsFromRows(rows: readonly TreeRow[], rev: string | null): Section[] {
  const sections: Section[] = []
  for (const row of rows) {
    if (row.kind !== 'file') continue
    sections.push({
      key: row.key,
      group: row.group,
      entry: row.entry,
      target: diffTargets(row.group, row.entry, rev)[0],
    })
  }
  return sections
}

/**
 * The diff sections of a node as if every directory were expanded, in the
 * order they would render.
 *
 * The expand action's folding budget is computed from this order, so collapsing or
 * expanding a directory does not change which other files start folded.
 * Untracked directories contribute only the children already loaded.
 */
export function streamSections(
  groups: readonly FileGroup[],
  dirChildren: Record<string, readonly UntrackedChild[]>,
  rev: string | null,
): Section[] {
  const dirs: Record<string, boolean> = {}
  for (const key of Object.keys(dirChildren ?? {})) dirs[key] = true
  return sectionsFromRows(buildNodeRows(groups, { dirChildren, dirs, collapsed: {} }), rev)
}

/** Changed lines one file states, or 0 when unknown (untracked files, binaries). */
export function changedLines(entry: FileEntry): number {
  if (entry?.binary === true) return 0
  const added = typeof entry?.added === 'number' ? entry.added : 0
  const deleted = typeof entry?.deleted === 'number' ? entry.deleted : 0
  return added + deleted
}

/**
 * Which files stay folded when every file is expanded, and why.
 *
 * The tree starts with every file folded, so this budget governs only the
 * toolbar's expand action. A file over {@link FOLD_LINES} changed lines stays
 * folded on its own. The others open in order until their changed lines pass
 * {@link STREAM_BUDGET}; the rest stay folded so one large node cannot render
 * an unbounded page. Changed lines stand in for rendered lines, which also
 * include a few lines of context.
 */
export function budgetFolds(sections: readonly Section[]): Map<string, FoldReason> {
  const folds = new Map<string, FoldReason>()
  let rendered = 0
  for (const section of sections) {
    const lines = changedLines(section.entry)
    if (lines > FOLD_LINES) {
      folds.set(section.key, 'large')
      continue
    }
    if (rendered >= STREAM_BUDGET) {
      folds.set(section.key, 'budget')
      continue
    }
    rendered += lines
  }
  return folds
}

/**
 * Which whole-file readings the node's line budget turns back to their changes.
 *
 * Every open file renders its changed lines, and a file read whole also
 * renders the context lines it reported (`extra`, known once its comparison
 * arrives). Files take the {@link STREAM_BUDGET} in reading order, so a file
 * that loads later cannot take lines from one above it; a file whose context
 * would pass the budget keeps only its changes.
 */
export function wholeStreamLimits(
  sections: readonly { key: string, entry: FileEntry }[],
  open: (key: string) => boolean,
  whole: (key: string) => boolean,
  extra: Readonly<Record<string, number>>,
): Set<string> {
  const limited = new Set<string>()
  sections.reduce((rendered, { key, entry }) => {
    if (!open(key)) return rendered
    const changed = rendered + changedLines(entry)
    const lines = extra[key]
    if (!whole(key) || lines === undefined || lines === 0) return changed
    if (changed + lines <= STREAM_BUDGET) return changed + lines
    limited.add(key)
    return changed
  }, 0)
  return limited
}

/**
 * Whether one file is folded. A file opens only when the user asked for it:
 * the tree is a file list until then.
 */
export function isFolded(key: string, folds: Record<string, boolean>): boolean {
  return folds?.[key] !== false
}

/**
 * Whether any file of the node is currently unfolded, which decides whether
 * the toolbar button collapses or expands.
 */
export function hasUnfoldedFile(sections: readonly { key: string }[], folds: Record<string, boolean>): boolean {
  return sections.some(section => !isFolded(section.key, folds))
}

/** The fold choices that collapse every file of the node. */
export function allFileFolds(sections: readonly { key: string }[]): Record<string, boolean> {
  const folds: Record<string, boolean> = {}
  for (const section of sections) folds[section.key] = true
  return folds
}

/**
 * The fold choices that expand every file the folding budget allows. Files in
 * the budget stay folded and keep their localized reason.
 */
export function expandedFileFolds(
  sections: readonly { key: string }[],
  budget: ReadonlyMap<string, FoldReason>,
): Record<string, boolean> {
  const folds: Record<string, boolean> = {}
  for (const section of sections) folds[section.key] = budget.has(section.key)
  return folds
}

/** The comparison a commit row states in its toolbar. */
export function comparisonBase(parents: readonly string[], capabilities: { changeId?: boolean } | null): ComparisonBase {
  const [parent, ...merged] = parents
  if (parent === undefined) return { kind: 'root' }
  if (merged.length === 0) return { kind: 'parent', parent }
  // Jujutsu compares a merge against its parents' automatic merge, not
  // against the first parent alone; a backend with change ids works that way.
  return capabilities?.changeId === true ? { kind: 'autoMerge', parents } : { kind: 'merge', parent, merged }
}

/**
 * Placeholder height for a file whose comparison has not loaded, so the
 * tree's scroll height is close to its final height from the start.
 */
export function estimateHeight(entry: FileEntry): number {
  if (entry?.binary === true) return 56
  const lines = changedLines(entry)
  if (lines === 0) return 120
  // Changed lines plus roughly one hunk header and six context lines per 20 lines.
  const rows = Math.min(MAX_LINES, lines + Math.ceil(lines / 20) * 7)
  return rows * LINE_HEIGHT + 24
}

/**
 * The row a scroll offset is reading: the last one whose top is at or above
 * the offset.
 */
export function rowAt(tops: readonly number[], offset: number): number {
  if (tops.length === 0) return -1
  let low = 0
  let high = tops.length - 1
  let found = 0
  while (low <= high) {
    const middle = (low + high) >> 1
    if (tops[middle] <= offset) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

/** Keep the most recent writes up to `limit`. Reading a key does not refresh its position. */
export function rememberLru<K, V>(cache: Map<K, V> | null | undefined, key: K, value: V, limit: number): void {
  if (cache === undefined || cache === null) return
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) return
    cache.delete(oldest)
  }
}

/** What one commit's toolbar says about the work behind it. */
export function commitSummary(files: readonly FileEntry[] | null | undefined): {
  count: number
  added: number
  deleted: number
} {
  return summarizeEntries(files ?? [])
}

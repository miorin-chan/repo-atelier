/**
 * Session-scoped panel state.
 *
 * The Host owns Git; this module owns only what the panel remembers per
 * Session: repository, the selected timeline node, history range, expansion
 * and fold choices, layout choices, and the reading position. `sessionStorage`
 * is the boundary — losing it drops the panel back to defaults, never to an
 * error. Row keys left over from the old file-list model are dropped on read.
 */

import { isRowKey } from './detail/tree.js'
import { EMPTY_BROWSE, sanitizeBrowse } from './detail/browse.js'
import type { BrowseState } from './detail/browse.js'
import { sanitizeFollow } from './detail/follow.js'
import type { FollowState } from './detail/follow.js'
import { CONTEXT_FILES_MAX, CONTEXT_RANGES_MAX, normalizeRanges } from './diff/context.js'
import type { LineRange } from './diff/context.js'
import { isDiffStyle } from './diff/inline.js'
import type { DiffStyle } from './diff/inline.js'
import { isActivityEntryKey, isActivityEventKey, isActivityStopKey } from './history/activity-model.js'
import { stashSha } from './stash.js'
import { isBatchSyncMode } from './sync.js'
import type { BatchSyncMode } from './sync.js'
import { COLUMN_MIN } from './columns.js'
import type { PanelLayout } from './columns.js'

/** Prefix that keeps this plugin's keys apart from any other tab state. */
const KEY_PREFIX = 'vcs:'

/** The backend's virtual worktree token; the panel selects checkouts by path. */
export const WORKTREE = 'worktree'

const WORKTREE_PREFIX = 'worktree:'

/** The node token of one checkout, from its path. */
export function worktreeNode(path: string): string {
  return `${WORKTREE_PREFIX}${path}`
}

/** The checkout path one node token names, or null when it names another node. */
export function worktreePath(node: unknown): string | null {
  return typeof node === 'string' && node.startsWith(WORKTREE_PREFIX) && node.length > WORKTREE_PREFIX.length
    ? node.slice(WORKTREE_PREFIX.length)
    : null
}

/** The legacy single-workspace selection and the backend's working-copy token. */
export const WORKING_COPY = '@'

/** Ref modes a persisted range may name; the active backend narrows this list. */
export const REFS: readonly string[] = ['HEAD', '@', 'all']

/** History column width bounds, in CSS pixels. */
export const SIDEBAR_MIN = COLUMN_MIN.history
export const SIDEBAR_MAX = 480

/** Repositories column width bounds and default, in CSS pixels. */
export const OVERVIEW_MIN = COLUMN_MIN.repos
export const OVERVIEW_MAX = 600
export const OVERVIEW_WIDTH = 400

/** How the Repositories column orders its repositories, as rows and as tiles. */
export type ReposOrder = 'directory' | 'attention'
export type TimelineScope = 'repository' | 'all'

const ACTIVITY_EXPANDED_MAX = 200

/** Open an activity, remembering the most recently opened keys. */
export function expandActivity(keys: readonly string[], key: string): string[] {
  return keys.includes(key) ? [...keys] : [...keys, key].slice(-ACTIVITY_EXPANDED_MAX)
}

/** Directory keys of the commit file group, which belong to one commit only. */
const REVISION_DIR_PREFIX = /^(?:commit|stash-dir)\|/u

/** A persisted reading position in the change tree. */
export interface ReadingAnchor {
  /** The row key the position sits on. */
  key: string
  /** The offset below that row's top. */
  offset: number
}

/** The tree's two scopes: the files the step changed, or every file of its version. */
export type DetailView = 'changes' | 'files'

/** What the panel remembers per Session. */
export interface PanelState {
  /** The selected repository root, or null before one is chosen. */
  repo: string | null
  /** The selected checkout paths, in display order. */
  worktrees: string[]
  /** The selected timeline node, or null before the status answers. */
  node: string | null
  /** Whether the user picked the node rather than the status defaulting it. */
  nodeChosen: boolean
  /** The history range the timeline asks for. */
  ref: string
  /** Expanded directory keys. */
  dirs: Record<string, boolean>
  /** Collapsed change-tree keys. */
  collapsed: Record<string, boolean>
  /** Folded change-tree keys. */
  folds: Record<string, boolean>
  /** Unchanged new-side line ranges expanded in each file's comparison, by row key. */
  context: Record<string, LineRange[]>
  /** Files whose own whole-file choice overrides {@link wholeFile}, by row key. */
  wholeFiles: Record<string, boolean>
  /** The reading position in the change tree. */
  anchor: ReadingAnchor | null
  /** Whether the diff renders split rather than unified. */
  split: boolean
  /** Whether diff lines wrap. */
  wrap: boolean
  /** How a one-column diff draws rewritten lines. */
  diffStyle: DiffStyle
  /** Whether a scroll moves the cursor when it would leave the view. */
  cursorInView: boolean
  /** Whether open files show their whole text rather than only their changes. */
  wholeFile: boolean
  /** The tree's scope: the files the step changed, or every file of its version. */
  detailView: DetailView
  /** The unchanged paths "All files" has open, kept across nodes of the repository. */
  browse: BrowseState
  /** The file followed along the timeline, kept per repository across nodes. */
  follow: FollowState | null
  /** Whether staged and unstaged rows merge into one tree. */
  mergeStaging: boolean
  /** Whether the user folded the History column. */
  historyFolded: boolean
  /** The History column width, in CSS pixels. */
  sidebarWidth: number
  /** The timeline's vertical scroll offset. */
  timelineScroll: number
  timelineScope: TimelineScope
  activitySelected: string | null
  activityEntry: string | null
  activityExpanded: string[]
  activityScroll: number
  /** Whether the user folded the Repositories column, or null before discovery sets its default. */
  reposFolded: boolean | null
  /** The Repositories column width while another column takes the rest, in CSS pixels. */
  overviewWidth: number
  /** The Repositories column's order. */
  reposOrder: ReposOrder
  /** The batch sync's left-click action. */
  batchMode: BatchSyncMode
  /** Quiet repositories whose spine the user opened into a column. */
  tileExpanded: string[]
}

/** The status fields that pick the node a panel shows. */
export interface PreferredNodeStatus {
  /** Changed-file count. */
  total?: number
  /** The backend's own default node. */
  defaultNode?: string
  /** Branch facts, when the backend reports a branch. */
  branch?: {
    oid?: string | null
  } | null
}

/** The state a fresh Session starts with. */
export function defaultState(): PanelState {
  return {
    repo: null,
    worktrees: [],
    node: null,
    nodeChosen: false,
    ref: 'all',
    dirs: {},
    collapsed: {},
    folds: {},
    context: {},
    wholeFiles: {},
    anchor: null,
    split: false,
    wrap: true,
    diffStyle: 'auto',
    cursorInView: true,
    wholeFile: false,
    detailView: 'changes',
    browse: EMPTY_BROWSE,
    follow: null,
    mergeStaging: true,
    historyFolded: false,
    sidebarWidth: 320,
    timelineScroll: 0,
    timelineScope: 'repository',
    activitySelected: null,
    activityEntry: null,
    activityExpanded: [],
    activityScroll: 0,
    reposFolded: null,
    overviewWidth: OVERVIEW_WIDTH,
    reposOrder: 'attention',
    batchMode: 'sync',
    tileExpanded: [],
  }
}

/** Clamp a finite number into a range. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Whether a value is a non-null object to read fields from. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

/** A non-empty string, or null. */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** Copy only boolean-true entries whose key addresses a current row. */
function trueKeys(value: unknown): Record<string, boolean> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, boolean> = {}
  for (const [key, on] of Object.entries(value)) {
    if (on === true && isRowKey(key)) result[key] = true
  }
  return result
}

/** Copy only boolean entries whose key addresses a current row. */
function booleanKeys(value: unknown): Record<string, boolean> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, boolean> = {}
  for (const [key, on] of Object.entries(value)) {
    if (typeof on === 'boolean' && isRowKey(key)) result[key] = on
  }
  return result
}

/**
 * Copy the expanded ranges of row keys that address a current row, merged
 * and bounded so a stored state cannot grow past what one node shows.
 */
function contextRanges(value: unknown): Record<string, LineRange[]> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const files = Object.entries(value).flatMap(([key, ranges]): [string, LineRange[]][] => {
    if (!isRowKey(key) || !Array.isArray(ranges)) return []
    const pairs = ranges.filter((range): range is LineRange => Array.isArray(range) && range.length === 2
      && range.every(line => typeof line === 'number'))
    const merged = normalizeRanges(pairs).slice(-CONTEXT_RANGES_MAX)
    return merged.length === 0 ? [] : [[key, merged]]
  })
  return Object.fromEntries(files.slice(-CONTEXT_FILES_MAX))
}

/** Whether a value names a timeline node: a worktree, a commit, or a stash. */
export function isNode(value: unknown): value is string {
  return value === WORKTREE
    || value === WORKING_COPY
    || worktreePath(value) !== null
    || stashSha(value) !== null
    || (typeof value === 'string' && /^[0-9a-f]{7,64}$/iu.test(value))
}

/**
 * Normalize a reading position in the change tree: any row key plus the offset
 * below that row's top.
 */
function anchorOrNull(value: unknown): ReadingAnchor | null {
  if (!isRecord(value)) return null
  const stored = value
  if (!isRowKey(stored.key) || typeof stored.key !== 'string') return null
  if (typeof stored.offset !== 'number' || !Number.isFinite(stored.offset) || stored.offset < 0) return null
  return { key: stored.key, offset: stored.offset }
}

/** Rebuild a persisted state, dropping anything this version does not accept. */
export function sanitizeState(raw: unknown): PanelState {
  const state = defaultState()
  if (!isRecord(raw) || Array.isArray(raw)) return state
  const stored = raw
  state.repo = textOrNull(stored.repo)
  for (const field of ['worktrees', 'tileExpanded'] as const) {
    const paths = stored[field]
    if (Array.isArray(paths)) {
      state[field] = [...new Set(paths.filter((path): path is string => textOrNull(path) !== null))]
    }
  }
  state.node = isNode(stored.node) ? stored.node : null
  state.nodeChosen = state.node !== null && stored.nodeChosen === true
  if (typeof stored.ref === 'string' && REFS.includes(stored.ref)) state.ref = stored.ref
  state.dirs = trueKeys(stored.dirs)
  state.collapsed = trueKeys(stored.collapsed)
  state.folds = booleanKeys(stored.folds)
  state.context = contextRanges(stored.context)
  state.wholeFiles = booleanKeys(stored.wholeFiles)
  state.anchor = anchorOrNull(stored.anchor)
  state.split = stored.split === true
  state.wholeFile = stored.wholeFile === true
  if (stored.detailView === 'files') state.detailView = 'files'
  state.browse = sanitizeBrowse(stored.browse)
  state.follow = sanitizeFollow(stored.follow)
  // Line wrap, the cursor kept in view, and merged staging are the defaults;
  // only an explicit `false` turns them off.
  state.wrap = stored.wrap !== false
  if (isDiffStyle(stored.diffStyle)) state.diffStyle = stored.diffStyle
  state.cursorInView = stored.cursorInView !== false
  state.mergeStaging = stored.mergeStaging !== false
  state.historyFolded = stored.historyFolded === true
  if (typeof stored.sidebarWidth === 'number' && Number.isFinite(stored.sidebarWidth)) {
    state.sidebarWidth = clamp(Math.round(stored.sidebarWidth), SIDEBAR_MIN, SIDEBAR_MAX)
  }
  if (typeof stored.timelineScroll === 'number' && Number.isFinite(stored.timelineScroll) && stored.timelineScroll >= 0) {
    state.timelineScroll = stored.timelineScroll
  }
  if (stored.timelineScope === 'all') state.timelineScope = 'all'
  if (isActivityStopKey(stored.activitySelected)) state.activitySelected = stored.activitySelected
  if (isActivityEntryKey(stored.activityEntry)) state.activityEntry = stored.activityEntry
  if (Array.isArray(stored.activityExpanded)) {
    state.activityExpanded = [...new Set(stored.activityExpanded.filter(isActivityEventKey))].slice(-ACTIVITY_EXPANDED_MAX)
  }
  if (typeof stored.activityScroll === 'number' && Number.isFinite(stored.activityScroll) && stored.activityScroll >= 0) {
    state.activityScroll = stored.activityScroll
  }
  if (typeof stored.reposFolded === 'boolean') state.reposFolded = stored.reposFolded
  if (typeof stored.overviewWidth === 'number' && Number.isFinite(stored.overviewWidth)) {
    state.overviewWidth = clamp(Math.round(stored.overviewWidth), OVERVIEW_MIN, OVERVIEW_MAX)
  }
  if (stored.reposOrder === 'directory') state.reposOrder = 'directory'
  if (typeof stored.batchMode === 'string' && isBatchSyncMode(stored.batchMode)) state.batchMode = stored.batchMode
  return state
}

/** Let the first successful repository listing open Repositories when there are several, if nothing was restored or chosen. */
export function resolveReposDefault(state: PanelState, repositoryCount: number): PanelState {
  return state.reposFolded === null ? { ...state, reposFolded: repositoryCount < 2 } : state
}

/**
 * Whether the repositories are tiled: Repositories stays open while History is
 * folded, so Repositories takes History's width and lays its repositories out
 * as columns.
 */
export function isTiled(state: Pick<PanelState, 'reposFolded' | 'historyFolded'>): boolean {
  return state.reposFolded === false && state.historyFolded
}

/** The fold patch that tiles the repositories or returns them to the list. */
export function tilePatch(on: boolean): Partial<Pick<PanelState, 'reposFolded' | 'historyFolded'>> {
  return on ? { reposFolded: false, historyFolded: true } : { historyFolded: false }
}

/** The layout the fold state chose. A Repositories column not yet resolved counts as folded. */
export function panelLayout(state: Pick<PanelState, 'reposFolded' | 'historyFolded'>): PanelLayout {
  if (isTiled(state)) return 'tiles'
  if (state.reposFolded === false) return 'repos'
  return state.historyFolded ? 'step' : 'history'
}

/** The fold state of each layout. */
export const LAYOUT_FOLDS: Readonly<Record<PanelLayout, Readonly<Pick<PanelState, 'reposFolded' | 'historyFolded'>>>> = Object.freeze({
  repos: Object.freeze({ reposFolded: false, historyFolded: false }),
  history: Object.freeze({ reposFolded: true, historyFolded: false }),
  step: Object.freeze({ reposFolded: true, historyFolded: true }),
  tiles: Object.freeze({ reposFolded: false, historyFolded: true }),
})

/** A single repository has no cross-repository scope to select. */
export function resolveTimelineScope(scope: TimelineScope, repositoryCount: number): TimelineScope {
  return repositoryCount >= 2 ? scope : 'repository'
}

/**
 * Pick the node a panel shows when the user has not chosen one.
 *
 * An explicit choice always wins. Otherwise the working tree decides: its own
 * node when it has changes (that is what is being worked on), the HEAD commit
 * when it is clean, and the working tree again when there is no commit yet.
 */
export function preferredNode(
  state: Pick<PanelState, 'node' | 'nodeChosen'>,
  status: PreferredNodeStatus | null | undefined,
): string | null {
  if (state.nodeChosen && state.node !== null) return state.node
  if (status === null || status === undefined) return state.node
  // A backend names its own default (the working tree, or `@`). The Git-shaped
  // fallback below stays for older status payloads and for tests of that rule.
  if (typeof status.defaultNode === 'string' && status.defaultNode !== '') return status.defaultNode
  if ((status.total ?? 0) > 0) return WORKTREE
  return textOrNull(status.branch?.oid) ?? WORKTREE
}

/**
 * The state patch that moves the selection to another node.
 *
 * Reading position, fold choices, expanded context, and whole-file choices describe one node's diff stream, and
 * commit-group folders belong to one commit, so they reset with the node.
 * Working-tree folders and the followed file persist across nodes.
 */
export function nodePatch(state: PanelState, node: string, chosen: boolean): Partial<PanelState> {
  if (state.node === node) return chosen === state.nodeChosen ? {} : { nodeChosen: chosen }
  if ((worktreePath(state.node) ?? state.repo) !== (worktreePath(node) ?? state.repo)) {
    return { node, nodeChosen: chosen, anchor: null, folds: {}, context: {}, wholeFiles: {}, collapsed: {}, dirs: {} }
  }
  const collapsed: Record<string, boolean> = {}
  for (const key of Object.keys(state.collapsed ?? {})) {
    if (!REVISION_DIR_PREFIX.test(key)) collapsed[key] = true
  }
  return { node, nodeChosen: chosen, anchor: null, folds: {}, context: {}, wholeFiles: {}, collapsed }
}

/** The storage key for one Session. */
export function storageKey(scopeId: string): string {
  return `${KEY_PREFIX}${scopeId}`
}

/** Read one Session's panel state. */
export function loadState(scopeId: string, storage: Storage | undefined = globalThis.sessionStorage): PanelState {
  try {
    const raw = storage?.getItem(storageKey(scopeId))
    if (raw === null || raw === undefined) return defaultState()
    return sanitizeState(JSON.parse(raw))
  } catch {
    return defaultState()
  }
}

/** Persist one Session's panel state. */
export function saveState(scopeId: string, state: PanelState, storage: Storage | undefined = globalThis.sessionStorage): void {
  try {
    storage?.setItem(storageKey(scopeId), JSON.stringify(state))
  } catch {
    // A full or unavailable sessionStorage costs only restoration, never the panel.
  }
}

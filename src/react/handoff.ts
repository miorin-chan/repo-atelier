/**
 * Reading-context handoff between two mounted or unmounted Repo Atelier views
 * of the same repositories (for example, a narrow side panel and a full-width
 * workbench).
 *
 * A handoff transfers what the user is reading — repository, selected checkout
 * paths, timeline node, history range, the file tree's open directories, diff
 * expansions, scroll anchors, aggregate activity selection, and optionally the
 * tiled layout — while letting each surface keep its own layout geometry
 * (which columns it shows, their widths, and display toggles).
 */

import type { LineRange } from './diff/context.js'
import { clearPendingCommands } from './commands.js'
import {
  loadState, sanitizeState, saveState, WORKING_COPY, WORKTREE, worktreePath,
} from './state.js'
import type { PanelState, ReadingAnchor, ReposOrder, TimelineScope } from './state.js'

/** The reading-content slice of {@link PanelState} carried across two views. */
export interface ReadingSnapshot {
  repo: string | null
  worktrees: string[]
  node: string | null
  nodeChosen: boolean
  expanded: boolean
  ref: string
  dirs: Record<string, boolean>
  collapsed: Record<string, boolean>
  folds: Record<string, boolean>
  context: Record<string, LineRange[]>
  anchor: ReadingAnchor | null
  treeDirs: string[]
  timelineScroll: number
  timelineScope: TimelineScope
  activitySelected: string | null
  activityEntry: string | null
  activityExpanded: string[]
  activityScroll: number
  tiled: boolean
  reposOrder: ReposOrder
  listFilters: PanelState['listFilters']
  overviewScroll: number
  tileExpanded: string[]
}

/** Options controlling how a reading snapshot merges into the destination view. */
export interface ReadingHandoffOptions {
  /**
   * Carry the source's tiled state when true (the default); when false, exit
   * tiled presentation so a narrow surface does not inherit a wide tiled grid.
   */
  preserveTiled?: boolean
}

/** One delivered reading handoff event. */
export interface ReadingHandoff {
  snapshot: ReadingSnapshot
  preserveTiled: boolean
}

type ReadingReader = () => ReadingSnapshot
type HandoffListener = (handoff: ReadingHandoff) => void

const readers = new Map<string, ReadingReader>()
const listeners = new Map<string, Set<HandoffListener>>()
const pending = new Map<string, ReadingHandoff>()

/** Release queued work without touching the user's persisted reading positions. */
export function clearPendingPanelRequests(scopeId?: string): void {
  clearPendingCommands(scopeId)
  if (scopeId === undefined) pending.clear()
  else pending.delete(scopeId)
}

/** Extract a clean, detached reading snapshot from a full panel state. */
export function extractReadingSnapshot(state: PanelState): ReadingSnapshot {
  const clean = sanitizeState(state)
  return {
    repo: clean.repo,
    worktrees: clean.worktrees,
    node: clean.node,
    nodeChosen: clean.nodeChosen,
    expanded: clean.expanded,
    ref: clean.ref,
    dirs: clean.dirs,
    collapsed: clean.collapsed,
    folds: clean.folds,
    context: clean.context,
    anchor: clean.anchor,
    treeDirs: clean.treeDirs,
    timelineScroll: clean.timelineScroll,
    timelineScope: clean.timelineScope,
    activitySelected: clean.activitySelected,
    activityEntry: clean.activityEntry,
    activityExpanded: clean.activityExpanded,
    activityScroll: clean.activityScroll,
    tiled: clean.layout === 'tiles',
    reposOrder: clean.reposOrder,
    listFilters: clean.listFilters,
    overviewScroll: clean.overviewScroll,
    tileExpanded: clean.tileExpanded,
  }
}

/**
 * Whether a snapshot holds a concrete reading location worth transferring.
 * Avoids overwriting a populated destination with an unloaded source view.
 */
export function hasReadingContent(snapshot: ReadingSnapshot): boolean {
  return snapshot.repo !== null || snapshot.timelineScope === 'all' || snapshot.tiled
}

/**
 * Node token that may sit beyond the first history page and need incremental
 * history loading after handoff, or null for working-tree / aggregate targets.
 */
export function pendingRevealNode(snapshot: ReadingSnapshot): string | null {
  if (snapshot.timelineScope !== 'repository') return null
  const { node } = snapshot
  if (node === null || node === WORKTREE || node === WORKING_COPY || worktreePath(node) !== null) return null
  return node
}

/**
 * Merge a reading snapshot into a destination surface's panel state while
 * preserving the destination's own layout geometry and display toggles.
 */
export function applyReadingSnapshot(
  target: PanelState,
  snapshot: ReadingSnapshot,
  options: ReadingHandoffOptions = {},
): PanelState {
  const preserveTiled = options.preserveTiled !== false
  const nextTiled = preserveTiled && snapshot.tiled
  // Leaving the tiles keeps Repositories open as a list beside History.
  const layout = nextTiled ? 'tiles' : target.layout === 'tiles' ? 'repos' : target.layout
  return sanitizeState({
    ...target,
    repo: snapshot.repo,
    worktrees: snapshot.worktrees,
    node: snapshot.node,
    nodeChosen: snapshot.nodeChosen,
    expanded: snapshot.expanded,
    ref: snapshot.ref,
    dirs: snapshot.dirs,
    collapsed: snapshot.collapsed,
    folds: snapshot.folds,
    context: snapshot.context,
    anchor: snapshot.anchor,
    treeDirs: snapshot.treeDirs,
    timelineScroll: snapshot.timelineScroll,
    timelineScope: snapshot.timelineScope,
    activitySelected: snapshot.activitySelected,
    activityEntry: snapshot.activityEntry,
    activityExpanded: snapshot.activityExpanded,
    activityScroll: snapshot.activityScroll,
    // The order is the Repositories column's, in the list and the tiles alike.
    reposOrder: snapshot.reposOrder,
    listFilters: snapshot.listFilters,
    overviewScroll: snapshot.overviewScroll,
    layout,
    ...(nextTiled ? { tileExpanded: snapshot.tileExpanded } : {}),
  })
}

/** Register a mounted panel's live reading-state reader for synchronous capture. */
export function registerReadingReader(scopeId: string, read: ReadingReader): () => void {
  readers.set(scopeId, read)
  return () => {
    if (readers.get(scopeId) === read) readers.delete(scopeId)
  }
}

/** Capture the live reading state of one scope, falling back to sessionStorage. */
export function captureReadingSnapshot(
  scopeId: string,
  storage: Storage | undefined = globalThis.sessionStorage,
): ReadingSnapshot {
  const live = readers.get(scopeId)
  if (live !== undefined) return live()
  return extractReadingSnapshot(loadState(scopeId, storage))
}

/** Subscribe one mounted panel to incoming reading handoffs, draining any queued one. */
export function onReadingHandoff(scopeId: string, listener: HandoffListener): () => void {
  const set = listeners.get(scopeId) ?? new Set<HandoffListener>()
  set.add(listener)
  listeners.set(scopeId, set)
  const waiting = pending.get(scopeId)
  if (waiting !== undefined) {
    pending.delete(scopeId)
    listener(waiting)
  }
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(scopeId)
  }
}

/**
 * Hand off the reading context from one scope to another.
 *
 * Writes the merged state to `sessionStorage` immediately so a cold-mounted
 * destination opens straight to the transferred reading location, and notifies
 * any already-mounted destination (or queues a pending handoff so a freshly
 * mounting destination can reveal commits outside the first history page).
 */
export function handoffReadingState(
  fromScopeId: string,
  toScopeId: string,
  options: ReadingHandoffOptions = {},
  storage: Storage | undefined = globalThis.sessionStorage,
): boolean {
  if (fromScopeId === '' || toScopeId === '' || fromScopeId === toScopeId) return false
  const snapshot = captureReadingSnapshot(fromScopeId, storage)
  if (!hasReadingContent(snapshot)) return false
  const preserveTiled = options.preserveTiled !== false
  const existing = loadState(toScopeId, storage)
  const merged = applyReadingSnapshot(existing, snapshot, { preserveTiled })
  saveState(toScopeId, merged, storage)
  const handoff: ReadingHandoff = { snapshot, preserveTiled }
  const set = listeners.get(toScopeId)
  if (set === undefined || set.size === 0) {
    pending.set(toScopeId, handoff)
  } else {
    pending.delete(toScopeId)
    for (const listener of set) listener(handoff)
  }
  return true
}

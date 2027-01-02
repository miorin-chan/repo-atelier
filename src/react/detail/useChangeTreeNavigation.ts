/**
 * Roving cursor, diff-stop traversal, `v` line-range mode, mouse/keyboard
 * handling, and diff-card command registration for the change tree.
 */

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject } from 'react'
import type { Api } from '../api.js'
import type {
  HunkHandler, LineCommands, LineDirection, LineRangeEvent, RowSpan, SpanSide,
} from '../diff/FileDiff.js'
import {
  BACK, changeStep, DOWN, findAncestor, FORWARD, hasAttr, hasClass, isDiscreteActionButton, isEditableTarget,
  isOverlayOrMenuTarget, movement, pageStep, rowStep, unmodified, UP,
} from '../keys.js'
import type { ElementLike } from '../keys.js'
import type { RowPointer } from './marks.js'
import type { RowStaging } from './rowStaging.js'
import type { FileEntry, FileRow, NavRow } from './tree.js'
import { revealSpan, treeView } from './tree-view.js'
import { dataValue, ROW_HEIGHT, stopKind, stopLine } from './useTreeScrollAnchor.js'
import type { DiffStopKind, LineWrite, PendingLineFocus, ScrollRestoreIntent } from './useTreeScrollAnchor.js'

/** A file to open, and the line of the node's version to open it at; null where no line is being read. */
export interface OpenTarget {
  path: string
  line: number | null
  /** The staged side of a temporary Git view opens the index, including index-only additions. */
  index?: true
}

/** The cursor stop: one tree row and, inside an open file, one diff stop. */
export interface Cursor {
  row: number
  stop: number
}

/** One keyboard stop inside a comparison. */
export interface DiffStop {
  top: number
  element: HTMLElement
  kind: DiffStopKind
}

/**
 * How a move places its target: `reveal` scrolls only when the target is out
 * of view, `align` puts it right below the sticky heads.
 */
export type Placement = 'reveal' | 'align'

/**
 * The line range of `v` mode: the file, the stop it started at, and the side
 * it covers. The cursor stop is its moving end.
 */
interface RangeMode {
  key: string
  anchor: number
  side: SpanSide
}

/** How far a range end moves: a line, to a hunk edge, almost a page, or to the comparison's end. */
type RangeStride = 'line' | 'hunk' | 'page' | 'end'

/** A React key event; React omits the native `isComposing` flag the handler reads. */
export interface KeyEvent extends ReactKeyboardEvent<HTMLElement> {
  isComposing?: boolean
}

/** Whether the node's version holds a file to open: a deleted file is gone, and a directory is not one. */
export function canOpen(entry: FileEntry): boolean {
  return entry.status !== 'D' && entry.directory !== true
}

/** Modifier keys pressed on their own, which start a shortcut rather than act. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'])

/** Named keys `v` mode holds back, since they would fold or leave the file and lose the range. */
const RANGE_INERT_KEYS = new Set(['Enter', 'ArrowLeft', 'ArrowRight'])

export interface UseChangeTreeNavigationParams {
  api: Api
  treeRef: MutableRefObject<HTMLDivElement | null>
  rowEls: MutableRefObject<Map<string, HTMLElement>>
  bodyEls: MutableRefObject<Map<string, HTMLElement>>
  sectionEls: MutableRefObject<Map<string, HTMLElement>>
  cursorRow: RowPointer
  navRows: readonly NavRow[]
  navIndexByKey: ReadonlyMap<string, number>
  grouped: boolean
  split: boolean
  wrap: boolean
  cursorInView: boolean
  stageDisabled: boolean
  isRowFolded: (row: { key: string }) => boolean
  flowTop: (element: ElementLike | null | undefined) => number
  alignmentTop: (row: NavRow) => number
  restoreIntentRef: MutableRefObject<ScrollRestoreIntent | null>
  cancelStageRestore: () => void
  onToggleRow: (row: NavRow, expanded: boolean) => void
  onOpenFile: ((target: OpenTarget) => void) | undefined
  onLeave: () => void
  report: () => unknown
  markReading: (row: NavRow, offset?: number) => void
  stagingRef: MutableRefObject<(row: NavRow) => RowStaging | null>
}

export function useChangeTreeNavigation({
  api, treeRef, rowEls, bodyEls, sectionEls, cursorRow, navRows, navIndexByKey,
  grouped, split, wrap, cursorInView, stageDisabled, isRowFolded, flowTop, alignmentTop,
  restoreIntentRef, cancelStageRestore, onToggleRow, onOpenFile, onLeave, report, markReading, stagingRef,
}: UseChangeTreeNavigationParams) {
  const frameRef = useRef(0)
  const hunkActionsRef = useRef(new Map<string, (HunkHandler | null)[]>())
  const selectionClearersRef = useRef(new Map<string, () => boolean>())
  const lineCommandsRef = useRef(new Map<string, LineCommands[]>())
  const lastInputRef = useRef<'scroll' | 'keyboard'>('scroll')
  const cursorRef = useRef<Cursor>({ row: 0, stop: -1 })
  const rangeRef = useRef<RangeMode | null>(null)
  const lineWriteRef = useRef<(LineWrite & { key: string }) | null>(null)

  const setCursorAt = useCallback((row: number, stop = -1) => {
    cursorRef.current = { row, stop }
    cursorRow.move(navRows[row]?.key ?? null)
  }, [cursorRow, navRows])

  /** Align one row below the sticky rows, but only when it is out of view. */
  const scrollRowIntoView = useCallback((index: number) => {
    const view = treeView(treeRef.current)
    const row = navRows[index]
    if (view === null || row === undefined) return
    const element = rowEls.current.get(row.key)
    if (element === undefined) return
    const top = flowTop(element)
    const alignment = alignmentTop(row)
    const aligned = Math.max(0, top - alignment)
    if (top < view.top + alignment) view.top = Math.min(view.top, aligned)
    else if (top + ROW_HEIGHT > view.top + view.height) view.top = aligned
  }, [alignmentTop, flowTop, navRows, rowEls, treeRef])

  /** Focus one row without letting the browser scroll it again. */
  const focusRowElement = useCallback((key: string) => {
    rowEls.current.get(key)?.focus({ preventScroll: true })
  }, [rowEls])

  const clearAnyDiffSelection = useCallback(() => {
    let cleared = false
    for (const clear of selectionClearersRef.current.values()) {
      if (clear()) cleared = true
    }
    return cleared
  }, [])

  const registerSelectionClear = useCallback((fileKey: string, clearer: (() => boolean) | null) => {
    if (clearer === null) selectionClearersRef.current.delete(fileKey)
    else selectionClearersRef.current.set(fileKey, clearer)
  }, [])

  /**
   * The keyboard stops inside one file's comparison in reading order: hunk
   * headers, lines, and gap rows. A side-by-side comparison draws each stop in
   * both columns; the left one stands for its row.
   */
  const stopElements = useCallback((key: string): HTMLElement[] => {
    const body = bodyEls.current.get(key)
    if (body === undefined) return []
    const elements = [...body.querySelectorAll<HTMLElement>('[data-diff-stop]')]
    return !split || wrap ? elements : elements.filter(element => (
      findAncestor(element, body, node => hasClass(node, 'vcs-diff-column') && node.dataset?.diffSide === 'right') === null
    ))
  }, [bodyEls, split, wrap])

  const diffStops = useCallback((key: string): DiffStop[] => (
    stopElements(key).map(element => ({ top: flowTop(element), element, kind: stopKind(element) }))
  ), [flowTop, stopElements])

  /** The stop an element is or sits in, inside one file's comparison; a right-column cell maps to its row. */
  const stopIndexOf = useCallback((key: string, element: unknown): number => {
    const body = bodyEls.current.get(key)
    if (body === undefined) return -1
    const node = findAncestor(element, body, candidate => hasAttr(candidate, 'data-diff-stop'))
    if (node === null) return -1
    const stops = diffStops(key)
    const exact = stops.findIndex(stop => stop.element === node)
    if (exact >= 0) return exact
    const top = flowTop(node)
    const kind = stopKind(node)
    return stops.findIndex(stop => stop.top === top && stop.kind === kind)
  }, [bodyEls, diffStops, flowTop])

  /** The stop of one hunk header, clamped to the hunks shown; -1 when the file shows none. */
  const hunkStop = useCallback((key: string, hunk: number) => {
    const headers = diffStops(key).flatMap((stop, at) => (stop.kind === 'hunk' ? [at] : []))
    return headers.length === 0 ? -1 : headers[Math.max(0, Math.min(hunk, headers.length - 1))]
  }, [diffStops])

  /** The hunk one stop heads, or -1 for a line or a gap row. */
  const stopHunk = useCallback((key: string, stop: number) => {
    const stops = diffStops(key)
    return stops[stop]?.kind === 'hunk' ? stops.slice(0, stop).filter(other => other.kind === 'hunk').length : -1
  }, [diffStops])

  /** The line commands of the comparison that drew one stop. */
  const commandsFor = useCallback((key: string, element: unknown): LineCommands | undefined => (
    lineCommandsRef.current.get(key)?.find(commands => commands.owns(element))
  ), [])

  /** Focus one diff stop without letting the browser scroll it again. */
  const focusStopElement = useCallback((key: string, stop: number) => {
    diffStops(key)[stop]?.element.focus?.({ preventScroll: true })
  }, [diffStops])

  const registerHunks = useCallback((fileKey: string, handlers: (HunkHandler | null)[]) => {
    if (handlers.length === 0) hunkActionsRef.current.delete(fileKey)
    else hunkActionsRef.current.set(fileKey, handlers)
    const intent = restoreIntentRef.current
    if (intent?.kind !== 'hunk' || intent.key !== fileKey) return
    const index = navIndexByKey.get(fileKey)
    if (index === undefined) return
    const doc = treeRef.current?.ownerDocument
    const active = doc?.activeElement
    const section = sectionEls.current.get(fileKey)
    const canMoveFocus = active === doc?.body || (section !== undefined && section.contains?.(active ?? null) === true)
    if (!canMoveFocus) {
      restoreIntentRef.current = null
      return
    }
    const stop = handlers.length > 0 ? hunkStop(fileKey, intent.hunk) : -1
    if (stop >= 0) {
      restoreIntentRef.current = null
      setCursorAt(index, stop)
      focusStopElement(fileKey, stop)
    }
  }, [focusStopElement, hunkStop, navIndexByKey, restoreIntentRef, sectionEls, setCursorAt, treeRef])

  /**
   * Put the cursor back after a keyboard line write: on the first line from
   * the written stop on that the same direction can still write, so repeated
   * `s` walks down the lines; on the written stop when none is left.
   */
  const placeLineCursor = useCallback((pending: PendingLineFocus) => {
    const index = navIndexByKey.get(pending.key)
    const row = index === undefined ? undefined : navRows[index]
    if (index === undefined || row?.kind !== 'file' || isRowFolded(row)) return
    const stops = diffStops(pending.key)
    if (stops.length === 0) return
    const writable = (stop: DiffStop) => {
      if (stop.kind !== 'line') return false
      const commands = commandsFor(pending.key, stop.element)
      const line = commands?.rowOf(stop.element)
      return commands !== undefined && line !== undefined
        && commands.writable(pending.direction, { from: line, to: line, side: commands.side })
    }
    const next = stops.findIndex((stop, at) => at >= pending.stop && writable(stop))
    const target = next >= 0 ? next : Math.min(pending.stop, stops.length - 1)
    setCursorAt(index, target)
    if (pending.focus) stops[target].element.focus?.({ preventScroll: true })
  }, [commandsFor, diffStops, isRowFolded, navIndexByKey, navRows, setCursorAt])
  const placeLineCursorRef = useRef(placeLineCursor)
  placeLineCursorRef.current = placeLineCursor

  const registerLines = useCallback((fileKey: string, list: LineCommands[]) => {
    if (list.length === 0) lineCommandsRef.current.delete(fileKey)
    else lineCommandsRef.current.set(fileKey, list)
    const intent = restoreIntentRef.current
    if (intent?.kind !== 'line-focus' || intent.pending.key !== fileKey) return
    if (Date.now() > intent.pending.until) {
      restoreIntentRef.current = null
      return
    }
    if (!list.some(commands => commands.diff !== intent.pending.diff)) return
    restoreIntentRef.current = null
    placeLineCursorRef.current(intent.pending)
  }, [restoreIntentRef])

  const lineRangeRef = useRef<(key: string, event: LineRangeEvent) => void>(() => undefined)
  const onLineRange = useCallback((key: string, event: LineRangeEvent) => { lineRangeRef.current(key, event) }, [])

  /** Move the keyboard cursor to one row, without entering its diff. */
  const focusRowAt = useCallback((index: number) => {
    const row = navRows[index]
    if (row === undefined) return
    setCursorAt(index, -1)
    scrollRowIntoView(index)
    focusRowElement(row.key)
    markReading(row, 0)
  }, [focusRowElement, markReading, navRows, scrollRowIntoView, setCursorAt])

  /** Whether one row currently shows the content below it. */
  const isExpanded = useCallback((row: NavRow) => (row.kind === 'file' ? !isRowFolded(row) : row.expanded), [isRowFolded])

  /**
   * Collapse or expand one row. A file head that has already scrolled past its
   * sticky slot keeps that slot when it collapses, so the next file takes over
   * right below it instead of the reader being pushed back up.
   */
  const toggle = useCallback((row: NavRow, expanded: boolean) => {
    lastInputRef.current = 'keyboard'
    if (row.kind === 'file' && expanded) {
      const view = treeView(treeRef.current)
      const element = rowEls.current.get(row.key)
      if (view !== null && element !== undefined && flowTop(element) <= view.top + alignmentTop(row)) {
        restoreIntentRef.current = { kind: 'align', key: row.key, alignment: alignmentTop(row) }
      }
    }
    onToggleRow(row, !expanded)
  }, [alignmentTop, flowTop, onToggleRow, restoreIntentRef, rowEls, treeRef])

  /** Top offsets of the diff stops inside one file's comparison. */
  const stopOffsets = useCallback((row: NavRow) => diffStops(row.key).map(stop => stop.top), [diffStops])

  /** Align one row directly below the sticky rows. */
  const alignRow = useCallback((index: number) => {
    const view = treeView(treeRef.current)
    const row = navRows[index]
    if (view === null || row === undefined) return
    const element = rowEls.current.get(row.key)
    if (element === undefined) return
    view.top = Math.max(0, flowTop(element) - alignmentTop(row))
  }, [alignmentTop, flowTop, navRows, rowEls, treeRef])

  /** The diff stop a scroll line is reading inside one row: the lowest one at or above it, or -1 for the row itself. */
  const hunkAtLine = useCallback((row: NavRow, line: number) => {
    if (row.kind !== 'file' || isRowFolded(row)) return -1
    let found = -1
    let best = Number.NEGATIVE_INFINITY
    stopOffsets(row).forEach((top, at) => {
      if (top <= line && top >= best) {
        best = top
        found = at
      }
    })
    return found
  }, [stopOffsets, isRowFolded])

  /** The tops of one row's diff stops while its comparison is open, else none. */
  const openStops = useCallback((row: NavRow) => (
    row.kind === 'file' && !isRowFolded(row) ? stopOffsets(row) : []
  ), [isRowFolded, stopOffsets])

  /**
   * The vertical stop at one scroll line: the last stop at or above it, or
   * with `below`, the first stop at or below it.
   */
  const stopAtLine = useCallback((line: number, below: boolean): Cursor => {
    let index = 0
    navRows.forEach((candidate, position) => {
      const element = rowEls.current.get(candidate.key)
      if (element !== undefined && flowTop(element) <= line) index = position
    })
    const row = navRows[index]
    const stop = hunkAtLine(row, line)
    const offsets = openStops(row)
    const head = rowEls.current.get(row.key)
    const top = stop >= 0 ? offsets[stop] : head === undefined ? line : flowTop(head)
    if (!below || top >= line) return { row: index, stop }
    if (stop + 1 < offsets.length) return { row: index, stop: stop + 1 }
    if (index + 1 < navRows.length) return { row: index + 1, stop: -1 }
    return { row: index, stop }
  }, [flowTop, hunkAtLine, navRows, openStops, rowEls])

  // The cursor follows its row when rows arrive above it; when its row is gone it takes the row now in that place.
  useLayoutEffect(() => {
    const index = cursorRow.current === null ? undefined : navIndexByKey.get(cursorRow.current)
    setCursorAt(index ?? cursorRef.current.row, cursorRef.current.stop)
  }, [cursorRow, navIndexByKey, setCursorAt])

  // The cursor stays inside the rendered rows and their loaded hunks.
  useLayoutEffect(() => {
    if (navRows.length === 0) {
      const current = cursorRef.current
      if (current.row !== 0 || current.stop !== -1) setCursorAt(0, -1)
      return
    }
    const row = Math.min(cursorRef.current.row, navRows.length - 1)
    if (row !== cursorRef.current.row) {
      setCursorAt(row, -1)
      return
    }
    if (cursorRef.current.stop < 0) return
    const target = navRows[row]
    const offsets = target.kind === 'file' && !isRowFolded(target) ? stopOffsets(target) : []
    if (cursorRef.current.stop >= offsets.length) setCursorAt(row, -1)
  }, [stopOffsets, isRowFolded, navRows, setCursorAt])

  const focusStop = useCallback((index: number, stop = -1, placement: Placement = 'reveal') => {
    const view = treeView(treeRef.current)
    const row = navRows[index]
    if (row === undefined) return
    const stickyBottom = (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const stops = stop >= 0 && row.kind === 'file' && !isRowFolded(row) ? diffStops(row.key) : []
    const target = stop >= 0 && stop < stops.length ? stop : -1
    setCursorAt(index, target)
    lastInputRef.current = 'keyboard'
    if (target >= 0) {
      const { top, element } = stops[target]
      if (view !== null) {
        if (placement === 'align') view.top = Math.max(0, top - stickyBottom)
        else revealSpan(view, top, element.offsetHeight || ROW_HEIGHT, stickyBottom)
      }
      element.focus?.({ preventScroll: true })
      const head = rowEls.current.get(row.key)
      const offset = view !== null && head !== undefined ? Math.max(0, view.top - flowTop(head)) : 0
      markReading(row, offset)
      return
    }
    if (placement === 'align') alignRow(index)
    else scrollRowIntoView(index)
    focusRowElement(row.key)
    markReading(row, 0)
  }, [alignRow, diffStops, flowTop, focusRowElement, grouped, isRowFolded, markReading, navRows, rowEls, scrollRowIntoView, setCursorAt, treeRef])

  /** Restore DOM focus to the current stop without scrolling. */
  const restoreFocus = useCallback(() => {
    if (navRows.length === 0) return false
    const rowIndex = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[rowIndex]
    if (row === undefined) return false
    const offsets = cursorRef.current.stop >= 0 && row.kind === 'file' && !isRowFolded(row)
      ? stopOffsets(row)
      : []
    if (cursorRef.current.stop >= 0 && cursorRef.current.stop < offsets.length) {
      focusStopElement(row.key, cursorRef.current.stop)
    } else {
      focusRowElement(row.key)
    }
    return true
  }, [focusStopElement, focusRowElement, stopOffsets, isRowFolded, navRows])

  /** Show what precedes the first row, such as the commit's message; false when it is on show. */
  const scrollToStart = useCallback(() => {
    const view = treeView(treeRef.current)
    if (view === null || view.top <= 0) return false
    lastInputRef.current = 'keyboard'
    view.top = 0
    return true
  }, [treeRef])

  /** `→` / `l`: expand a collapsed row, enter an open file's first stop, or step into an expanded group or directory. */
  const forward = useCallback(() => {
    const index = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[index]
    if (row === undefined) return
    lastInputRef.current = 'keyboard'
    if (!isExpanded(row)) {
      onToggleRow(row, true)
      return
    }
    if (row.kind === 'file') {
      if (cursorRef.current.stop < 0) {
        const offsets = stopOffsets(row)
        if (offsets.length > 0) focusStop(index, 0)
      }
      return
    }
    if (row.kind !== 'group' && row.kind !== 'dir') return
    const child = navRows[index + 1]
    if (child === undefined) return
    const inside = row.kind === 'group' ? child.kind !== 'group' : child.depth > row.depth
    if (inside) focusRowAt(index + 1)
  }, [focusRowAt, focusStop, stopOffsets, isExpanded, navRows, onToggleRow])

  /**
   * `←` / `h`: close the focused file when it is open; a closed file row leaves the tree.
   */
  const back = useCallback((): 'collapsed' | 'left' => {
    const index = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[index]
    if (row?.kind === 'file' && isExpanded(row)) {
      setCursorAt(index, -1)
      toggle(row, true)
      focusRowElement(row.key)
      markReading(row, 0)
      return 'collapsed'
    }
    onLeave()
    return 'left'
  }, [focusRowElement, isExpanded, markReading, navRows, onLeave, setCursorAt, toggle])

  /** Move the cursor through rows and the diff stops of open files as one list. */
  const moveStop = useCallback((direction: number) => {
    if (navRows.length === 0) return
    const rowIndex = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[rowIndex]
    if (row === undefined) return
    const offsets = row.kind === 'file' && !isRowFolded(row) ? stopOffsets(row) : []
    const hunk = cursorRef.current.stop >= 0 && cursorRef.current.stop < offsets.length ? cursorRef.current.stop : -1
    if (hunk >= 0) {
      const next = hunk + direction
      if (next >= 0 && next < offsets.length) {
        focusStop(rowIndex, next)
        return
      }
      if (direction < 0) {
        focusStop(rowIndex, -1)
        return
      }
      if (rowIndex + 1 < navRows.length) focusStop(rowIndex + 1, -1, 'align')
      return
    }
    if (direction > 0) {
      if (offsets.length > 0) {
        focusStop(rowIndex, 0)
        return
      }
      if (rowIndex + 1 < navRows.length) focusStop(rowIndex + 1, -1)
      return
    }
    if (rowIndex > 0) {
      const previous = navRows[rowIndex - 1]
      const previousOffsets = previous.kind === 'file' && !isRowFolded(previous) ? stopOffsets(previous) : []
      focusStop(rowIndex - 1, previousOffsets.length > 0 ? previousOffsets.length - 1 : -1)
      return
    }
    if (scrollToStart()) {
      focusRowElement(row.key)
      report()
    }
  }, [focusRowElement, focusStop, stopOffsets, isRowFolded, navRows, report, scrollToStart])

  /** Move one tree row, skipping the hunk level. */
  const moveRow = useCallback((direction: number) => {
    if (navRows.length === 0) return
    const current = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const target = Math.max(0, Math.min(current + direction, navRows.length - 1))
    if (target === current) {
      if (direction < 0 && current === 0 && cursorRef.current.stop < 0 && scrollToStart()) {
        focusRowElement(navRows[0].key)
        report()
      }
      return
    }
    focusStop(target, -1, cursorRef.current.stop >= 0 ? 'align' : 'reveal')
  }, [focusRowElement, focusStop, navRows, report, scrollToStart])

  /** `]` / `[`: jump to the next or previous hunk header in the flow, across files. */
  const moveChange = useCallback((direction: number) => {
    if (navRows.length === 0) return
    const rowIndex = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    for (let at = rowIndex; at >= 0 && at < navRows.length; at += direction) {
      const row = navRows[at]
      if (row.kind !== 'file' || isRowFolded(row)) continue
      const stops = diffStops(row.key)
      const current = at === rowIndex ? Math.min(cursorRef.current.stop, stops.length - 1) : -1
      const from = at === rowIndex ? current + direction : (direction > 0 ? 0 : stops.length - 1)
      for (let stop = from; stop >= 0 && stop < stops.length; stop += direction) {
        if (stops[stop].kind !== 'hunk') continue
        focusStop(at, stop, 'align')
        return
      }
    }
  }, [diffStops, focusStop, isRowFolded, navRows])

  /** The distance one page move scrolls: the view less two rows. */
  const pageDistance = useCallback(() => {
    const height = treeView(treeRef.current)?.height ?? 0
    return height <= 0 ? 0 : Math.max(ROW_HEIGHT, height - ROW_HEIGHT * 2)
  }, [treeRef])

  /** Scroll the view by a distance, as far as the tree's ends. */
  const scrollBy = useCallback((delta: number) => {
    const tree = treeRef.current
    const view = treeView(tree)
    if (tree === null || view === null) return
    const from = view.top
    lastInputRef.current = 'keyboard'
    view.top = delta > 0
      ? Math.max(from, Math.min(tree.offsetHeight - view.height, from + delta))
      : Math.min(from, Math.max(0, from + delta))
  }, [treeRef])

  /** `J` / `K` and paging keys: scroll almost a page and move the cursor as far. */
  const movePage = useCallback((direction: number) => {
    const view = treeView(treeRef.current)
    const distance = pageDistance()
    if (view === null || navRows.length === 0 || distance === 0) return
    const stickyBottom = (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const current = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[current]
    const stop = cursorRef.current.stop >= 0 && row.kind === 'file' && !isRowFolded(row)
      ? diffStops(row.key)[cursorRef.current.stop]
      : undefined
    const head = rowEls.current.get(row.key)
    const at = stop?.top ?? (head === undefined ? undefined : flowTop(head))
    const shown = at !== undefined && at >= view.top + stickyBottom && at < view.top + view.height
    const target = (shown ? at : view.top + stickyBottom) + distance * direction
    scrollBy(distance * direction)
    const landed = stopAtLine(target, direction < 0)
    if (landed.row === current && landed.stop === cursorRef.current.stop) {
      const last = landed.row === navRows.length - 1 && landed.stop === openStops(navRows[landed.row]).length - 1
      const first = landed.row === 0 && landed.stop < 0
      if (direction > 0 ? !last : !first) moveStop(direction)
      return
    }
    focusStop(landed.row, landed.stop)
  }, [diffStops, flowTop, focusStop, grouped, isRowFolded, moveStop, navRows, openStops, pageDistance, rowEls, scrollBy, stopAtLine, treeRef])

  /** Clear the range's selection and leave `v` mode; false when no range was open. */
  const exitRange = useCallback(() => {
    const range = rangeRef.current
    if (range === null) return false
    rangeRef.current = null
    for (const commands of lineCommandsRef.current.get(range.key) ?? []) commands.select(null)
    return true
  }, [])

  const rangeSpan = useCallback((range: RangeMode): { commands: LineCommands; span: RowSpan | null } | null => {
    const stops = diffStops(range.key)
    const anchor = stops[range.anchor]
    const commands = anchor === undefined ? undefined : commandsFor(range.key, anchor.element)
    if (commands === undefined) return null
    const low = Math.min(range.anchor, cursorRef.current.stop)
    const high = Math.max(range.anchor, cursorRef.current.stop)
    const rows = stops.slice(low, high + 1)
      .filter(stop => commands.owns(stop.element))
      .map(stop => commands.rowOf(stop.element))
      .filter((row): row is number => row !== undefined)
    if (rows.length === 0) return { commands, span: null }
    return { commands, span: { from: Math.min(...rows), to: Math.max(...rows), side: range.side } }
  }, [commandsFor, diffStops])

  const showRange = useCallback(() => {
    const range = rangeRef.current
    if (range === null) return
    const found = rangeSpan(range)
    if (found === null) {
      exitRange()
      return
    }
    found.commands.select(found.span)
  }, [exitRange, rangeSpan])

  const enterRange = useCallback(() => {
    const index = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[index]
    if (row?.kind !== 'file' || isRowFolded(row)) return false
    const stops = diffStops(row.key)
    const current = stops[cursorRef.current.stop]
    if (current === undefined || current.kind === 'gap') return false
    const anchor = current.kind === 'hunk' ? cursorRef.current.stop + 1 : cursorRef.current.stop
    const first = stops[anchor]
    const commands = first?.kind === 'line' ? commandsFor(row.key, first.element) : undefined
    if (commands === undefined || !commands.selectable) return false
    if (anchor !== cursorRef.current.stop) focusStop(index, anchor)
    rangeRef.current = { key: row.key, anchor, side: commands.side }
    showRange()
    return true
  }, [commandsFor, diffStops, focusStop, isRowFolded, navRows, showRange])

  const extendRange = useCallback((direction: number, stride: RangeStride) => {
    const range = rangeRef.current
    if (range === null) return
    const index = navIndexByKey.get(range.key)
    const stops = diffStops(range.key)
    const anchor = stops[range.anchor]
    const commands = anchor === undefined ? undefined : commandsFor(range.key, anchor.element)
    if (index === undefined || commands === undefined) {
      exitRange()
      return
    }
    const body = bodyEls.current.get(range.key)
    const isLine = (at: number) => stops[at]?.kind === 'line' && commands.owns(stops[at].element)
    const hunkOf = (at: number) => findAncestor(stops[at].element, body, node => hasClass(node, 'vcs-diff-hunk'))
    const isEdge = (at: number) => {
      const hunk = hunkOf(at)
      return hunk !== null && (!isLine(at + direction) || hunkOf(at + direction) !== hunk)
    }
    const from = cursorRef.current.stop
    const lines = stops.flatMap((_, at) => (isLine(at) ? [at] : []))
    const ahead = lines.filter(at => (direction > 0 ? at > from : at < from))
    if (ahead.length === 0) return
    const ordered = direction > 0 ? ahead : [...ahead].reverse()
    let target = ordered[0]
    if (stride === 'hunk') target = ordered.find(isEdge) ?? ordered[ordered.length - 1]
    if (stride === 'end') target = ordered[ordered.length - 1]
    if (stride === 'page') {
      const distance = pageDistance() * direction
      const goal = stops[from].top + distance
      target = ordered.filter(at => (direction > 0 ? stops[at].top <= goal : stops[at].top >= goal)).at(-1) ?? ordered[0]
      scrollBy(distance)
    }
    focusStop(index, target)
    showRange()
  }, [bodyEls, commandsFor, diffStops, exitRange, focusStop, navIndexByKey, pageDistance, scrollBy, showRange])

  const writeLines = useCallback((key: string, stop: number, commands: LineCommands, direction: LineDirection, span: RowSpan) => {
    lineWriteRef.current = { key, stop, direction, diff: commands.diff }
    try {
      void commands.write(direction, span)
    } finally {
      lineWriteRef.current = null
    }
  }, [])

  const runRangeKey = useCallback((event: KeyEvent): boolean => {
    const range = rangeRef.current
    if (range === null || !unmodified(event)) return false
    const change = changeStep(event)
    const page = pageStep(event)
    const direction = movement(event)
    const edge = event.key === 'End' ? 1 : event.key === 'Home' ? -1 : 0
    if (change !== 0 || page !== 0 || edge !== 0 || direction === DOWN || direction === UP) {
      event.preventDefault()
      if (change !== 0) extendRange(change, 'hunk')
      else if (page !== 0) extendRange(page, 'page')
      else if (edge !== 0) extendRange(edge, 'end')
      else extendRange(direction === DOWN ? 1 : -1, 'line')
      return true
    }
    if (event.key === 's' || event.key === 'u') {
      event.preventDefault()
      const found = rangeSpan(range)
      const write: LineDirection = event.key === 's' ? 'stage' : 'unstage'
      if (found?.span == null || !found.commands.writable(write, found.span)) return true
      rangeRef.current = null
      writeLines(range.key, Math.min(range.anchor, cursorRef.current.stop), found.commands, write, found.span)
      return true
    }
    if (event.key === 'v' || event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      exitRange()
      return true
    }
    if (event.key.length === 1 || RANGE_INERT_KEYS.has(event.key)) {
      event.preventDefault()
      return true
    }
    return false
  }, [exitRange, extendRange, rangeSpan, writeLines])

  const keepCursorInView = useCallback(() => {
    const root = treeRef.current
    const view = treeView(root)
    if (root === null || view === null || !cursorInView || rangeRef.current !== null || navRows.length === 0) return
    const index = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[index]
    const stop = cursorRef.current.stop >= 0 && row.kind === 'file' && !isRowFolded(row)
      ? diffStops(row.key)[cursorRef.current.stop]
      : undefined
    const head = rowEls.current.get(row.key)
    const element = stop?.element ?? head
    const at = stop?.top ?? (head === undefined ? undefined : flowTop(head))
    if (element === undefined || at === undefined) return
    const height = Math.min(ROW_HEIGHT, element.offsetHeight || ROW_HEIGHT)
    const viewTop = view.top + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const viewBottom = view.top + view.height
    let next: Cursor
    if (at < viewTop) next = stopAtLine(viewTop, true)
    else if (at + height > viewBottom) next = stopAtLine(viewBottom - ROW_HEIGHT, false)
    else return
    if (next.row === index && next.stop === cursorRef.current.stop) return
    setCursorAt(next.row, next.stop)
    const active = typeof document === 'undefined' ? null : document.activeElement
    const focusInside = active !== null
      && root.contains(active)
      && (hasClass(active, 'vcs-tree-row') || hasAttr(active, 'data-diff-stop'))
    if (!focusInside) return
    const key = navRows[next.row].key
    if (next.stop >= 0) focusStopElement(key, next.stop)
    else focusRowElement(key)
  }, [cursorInView, diffStops, flowTop, focusRowElement, focusStopElement, grouped, isRowFolded, navRows, rowEls, setCursorAt, stopAtLine, treeRef])

  const onTreeClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (findAncestor(event.target, event.currentTarget, node => hasAttr(node, 'data-line-stageable')) !== null) return
    exitRange()
    cancelStageRestore()
    const hunkNode = findAncestor(event.target, event.currentTarget, node => hasAttr(node, 'data-diff-stop'))
    const selection = typeof window === 'undefined' ? null : window.getSelection?.()
    const selecting = selection !== null && selection !== undefined && selection.isCollapsed === false && String(selection) !== ''
    if (hunkNode !== null && selecting && stopKind(hunkNode) === 'line') return
    if (hunkNode !== null) {
      const file = findAncestor(hunkNode, event.currentTarget, node => node?.dataset?.fileKey !== undefined)
      const key = dataValue(file, 'fileKey')
      if (key === undefined) return
      const index = navIndexByKey.get(key)
      if (index === undefined) return
      const row = navRows[index]
      const hunk = stopIndexOf(key, hunkNode)
      if (hunk < 0) return
      setCursorAt(index, hunk)
      lastInputRef.current = 'keyboard'
      hunkNode.focus?.({ preventScroll: true })
      if (findAncestor(event.target, hunkNode, node => hasAttr(node, 'data-gap-action')) !== null) {
        restoreIntentRef.current = { kind: 'stop', key, stop: hunk }
      }
      const element = rowEls.current.get(key)
      const view = treeView(treeRef.current)
      const offset = view === null || element === undefined ? 0 : Math.max(0, view.top - flowTop(element))
      markReading(row, offset)
      return
    }
    if (isEditableTarget(event.target)) return
    const interactive = findAncestor(event.target, event.currentTarget, node => {
      const tag = typeof node?.tagName === 'string' ? node.tagName.toUpperCase() : ''
      return tag === 'BUTTON' || tag === 'A'
    })
    if (interactive !== null) return
    if (selecting) return
    const file = findAncestor(event.target, event.currentTarget, node => node?.dataset?.fileKey !== undefined)
    if (file === null) {
      restoreFocus()
      return
    }
    const key = dataValue(file, 'fileKey')
    if (key === undefined) {
      restoreFocus()
      return
    }
    const index = navIndexByKey.get(key)
    if (index === undefined) {
      restoreFocus()
      return
    }
    const row = navRows[index]
    const hunkSection = findAncestor(event.target, file, node => hasClass(node, 'vcs-diff-hunk'))
    const hunkHeaderEl = hunkSection?.querySelector?.('[data-diff-hunk-header]') ?? null
    const hunk = hunkHeaderEl === null ? -1 : stopIndexOf(key, hunkHeaderEl)
    setCursorAt(index, hunk)
    lastInputRef.current = 'keyboard'
    if (hunk >= 0) focusStopElement(key, hunk)
    else focusRowElement(key)
    const element = rowEls.current.get(key)
    const view = treeView(treeRef.current)
    const offset = view === null || element === undefined ? 0 : Math.max(0, view.top - flowTop(element))
    markReading(row, offset)
  }

  const lineAtStop = useCallback((key: string, stop: number): number | null => {
    const stops = stopElements(key)
    const start = stops.slice(0, stop + 1).map(element => stopKind(element) === 'hunk').lastIndexOf(true)
    const above = stops.slice(start + 1, stop + 1).map(stopLine).filter(line => line !== null).at(-1)
    if (above !== undefined) return above
    const below = stops.slice(stop + 1).map(stopLine).find(line => line !== null)
    if (below === undefined || below === null) return null
    return stops[stop] !== undefined && stopKind(stops[stop]) === 'hunk' ? below : Math.max(1, below - 1)
  }, [stopElements])

  const readingLine = useCallback((row: FileRow): number | null => {
    if (isRowFolded(row)) return null
    if (navRows[cursorRef.current.row] === row && cursorRef.current.stop >= 0) return lineAtStop(row.key, cursorRef.current.stop)
    const view = treeView(treeRef.current)?.edges()
    const body = bodyEls.current.get(row.key)
    if (view === undefined || body === undefined) return null
    const box = body.getBoundingClientRect()
    const top = Math.max(view.top + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT, box.top)
    if (box.bottom <= top || box.top >= view.bottom) return null
    const line = [...body.querySelectorAll<HTMLElement>('[data-diff-new], [data-diff-gap]')].find(element => {
      const rect = element.getBoundingClientRect()
      return rect.bottom > top && rect.top < view.bottom
    })
    return stopLine(line)
  }, [bodyEls, grouped, isRowFolded, lineAtStop, navRows, treeRef])

  const fileTarget = useCallback((row: FileRow, line = readingLine(row)): OpenTarget => (
    api.gitView && row.group === 'staged' ? { path: row.path, line, index: true } : { path: row.path, line }
  ), [api.gitView, readingLine])

  const onTreeDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (findAncestor(event.target, event.currentTarget, node => hasAttr(node, 'data-line-stageable')) !== null) return
    const line = findAncestor(event.target, event.currentTarget, node => hasAttr(node, 'data-diff-stop'))
    if (line === null || stopKind(line) !== 'line') return
    const key = dataValue(findAncestor(line, event.currentTarget, node => node?.dataset?.fileKey !== undefined), 'fileKey')
    const row = key === undefined ? undefined : navRows[navIndexByKey.get(key) ?? -1]
    if (row?.kind !== 'file' || !canOpen(row.entry)) return
    window.getSelection?.()?.removeAllRanges()
    onOpenFile?.(fileTarget(row, lineAtStop(row.key, stopIndexOf(row.key, line))))
  }

  const runKeyDown = useCallback((event: KeyEvent, { fromOutside = false } = {}): boolean | 'collapsed' | 'left' => {
    if (isEditableTarget(event.target) || isOverlayOrMenuTarget(event.target, treeRef.current)) return false
    if (event.isComposing === true) return false
    if (rangeRef.current !== null && rangeSpan(rangeRef.current) === null) exitRange()
    if (rangeRef.current !== null) return runRangeKey(event)
    if (!fromOutside && event.key !== 's' && event.key !== 'u' && !MODIFIER_KEYS.has(event.key)) cancelStageRestore()
    if ((event.key === 'Enter' || event.key === ' ') && !fromOutside && isDiscreteActionButton(event.target, treeRef.current)) {
      return false
    }
    if (cursorRef.current.stop >= 0 && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      const current = navRows[Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))]
      const stop = current === undefined ? undefined : diffStops(current.key)[cursorRef.current.stop]
      if (current !== undefined && stop !== undefined && stop.kind === 'gap') {
        const expand = stop.element.querySelector<HTMLElement>('[data-gap-action="all"]')
        if (expand !== null) {
          restoreIntentRef.current = { kind: 'stop', key: current.key, stop: cursorRef.current.stop }
          expand.click()
        }
        return true
      }
      return back()
    }
    if (fromOutside && (event.key === 'Enter' || event.key === ' ') && navRows.length > 0) {
      event.preventDefault()
      const rowIndex = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
      const row = navRows[rowIndex]
      if (row !== undefined) {
        toggle(row, isExpanded(row))
        focusRowElement(row.key)
      }
      return true
    }
    if (!fromOutside && (event.key === 's' || event.key === 'u') && unmodified(event)) {
      const current = navRows[Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))]
      if (current === undefined) return false
      const stop = cursorRef.current.stop >= 0 ? diffStops(current.key)[cursorRef.current.stop] : undefined
      if (stop?.kind === 'line') {
        const commands = commandsFor(current.key, stop.element)
        const row = commands?.rowOf(stop.element)
        if (commands === undefined || row === undefined) return false
        const direction: LineDirection = event.key === 's' ? 'stage' : 'unstage'
        const span: RowSpan = { from: row, to: row, side: commands.side }
        if (!commands.writable(direction, span)) return false
        event.preventDefault()
        writeLines(current.key, cursorRef.current.stop, commands, direction, span)
        return true
      }
      let run
      if (cursorRef.current.stop >= 0) {
        const hunkAction = hunkActionsRef.current.get(current.key)?.[stopHunk(current.key, cursorRef.current.stop)]
        run = event.key === 's' ? hunkAction?.stage : hunkAction?.unstage
      } else {
        const staging = stagingRef.current(current)
        run = event.key === 's' ? staging?.stage : staging?.unstage
      }
      if (run === undefined) return false
      event.preventDefault()
      if (!stageDisabled) void run()
      return true
    }
    if (!fromOutside && event.key === 'v' && unmodified(event) && event.shiftKey !== true && enterRange()) {
      event.preventDefault()
      return true
    }
    const row = rowStep(event)
    if (row !== 0) {
      event.preventDefault()
      moveRow(row)
      return true
    }
    const change = changeStep(event)
    if (change !== 0) {
      event.preventDefault()
      moveChange(change)
      return true
    }
    const page = pageStep(event)
    if (page !== 0 && navRows.length > 0 && pageDistance() > 0) {
      event.preventDefault()
      movePage(page)
      return true
    }
    if (unmodified(event) && navRows.length > 0) {
      if (event.key === 'Home') {
        event.preventDefault()
        lastInputRef.current = 'keyboard'
        scrollToStart()
        setCursorAt(0, -1)
        focusRowElement(navRows[0].key)
        report()
        return true
      }
      if (event.key === 'End') {
        event.preventDefault()
        const last = navRows.length - 1
        const lastRow = navRows[last]
        const lastOffsets = lastRow.kind === 'file' && !isRowFolded(lastRow) ? stopOffsets(lastRow) : []
        focusStop(last, lastOffsets.length > 0 ? lastOffsets.length - 1 : -1, 'align')
        return true
      }
    }
    const direction = movement(event)
    if (direction === DOWN) {
      event.preventDefault()
      moveStop(1)
      return true
    }
    if (direction === UP) {
      event.preventDefault()
      moveStop(-1)
      return true
    }
    if (direction === FORWARD) {
      event.preventDefault()
      forward()
      return true
    }
    if (direction === BACK) {
      event.preventDefault()
      event.stopPropagation()
      return back()
    }
    if (event.key === 'Escape') {
      if (clearAnyDiffSelection()) {
        event.preventDefault()
        event.stopPropagation()
        return true
      }
      event.preventDefault()
      event.stopPropagation()
      onLeave()
      return 'left'
    }
    return false
  }, [
    back, cancelStageRestore, clearAnyDiffSelection, commandsFor, diffStops, enterRange, exitRange, focusRowElement, focusStop, forward, stopOffsets,
    isExpanded, isRowFolded, moveChange, movePage, moveRow, moveStop, navRows, onLeave, rangeSpan, report, restoreIntentRef, runRangeKey, scrollToStart,
    setCursorAt, stageDisabled, stagingRef, stopHunk, toggle, treeRef, writeLines, pageDistance,
  ])

  const onKeyDown = (event: KeyEvent) => {
    runKeyDown(event)
  }

  lineRangeRef.current = (key, event) => {
    if (event.kind === 'end') {
      if (rangeRef.current?.key === key) rangeRef.current = null
      return
    }
    const index = navIndexByKey.get(key)
    const anchor = stopIndexOf(key, event.anchor)
    const end = stopIndexOf(key, event.end)
    if (index === undefined || anchor < 0 || end < 0) return
    rangeRef.current = { key, anchor, side: event.side }
    if (restoreIntentRef.current?.kind === 'line-focus') restoreIntentRef.current = null
    setCursorAt(index, end)
    lastInputRef.current = 'keyboard'
    diffStops(key)[end]?.element.focus?.({ preventScroll: true })
  }

  const scrollFrameStepRef = useRef<() => void>(() => undefined)
  scrollFrameStepRef.current = () => {
    report()
    if (lastInputRef.current !== 'scroll') return
    keepCursorInView()
  }

  useEffect(() => {
    const scroller = treeView(treeRef.current)?.scroller
    if (scroller === undefined) return undefined
    const markScrolled = () => { lastInputRef.current = 'scroll' }
    const onScroll = () => {
      if (frameRef.current !== 0) return
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = 0
        scrollFrameStepRef.current()
      })
    }
    scroller.addEventListener('wheel', markScrolled, { passive: true })
    scroller.addEventListener('touchmove', markScrolled, { passive: true })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('wheel', markScrolled)
      scroller.removeEventListener('touchmove', markScrolled)
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [treeRef])

  useEffect(() => () => { cancelAnimationFrame(frameRef.current) }, [])

  return {
    cursorRef,
    lineWriteRef,
    lastInputRef,
    setCursorAt,
    stopElements,
    diffStops,
    stopIndexOf,
    hunkStop,
    hunkAtLine,
    focusRowElement,
    focusStopElement,
    focusStop,
    alignRow,
    restoreFocus,
    placeLineCursor,
    registerHunks,
    registerLines,
    registerSelectionClear,
    onLineRange,
    toggle,
    fileTarget,
    onTreeClick,
    onTreeDoubleClick,
    runKeyDown,
    onKeyDown,
  }
}

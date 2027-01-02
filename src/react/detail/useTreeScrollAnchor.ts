/**
 * Scroll position, line anchoring, and post-refresh focus restoration state
 * machine for the change tree.
 *
 * All seven mutually exclusive restoration targets live in a single
 * `ScrollRestoreIntent` discriminated union so competing transitions cannot
 * silently overlap.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { MutableRefObject } from 'react'
import type { LineDirection } from '../diff/FileDiff.js'
import type { LineRange } from '@miorin/workbench-ui/diff'
import { findAncestor, hasAttr, hasClass } from '../keys.js'
import type { ElementLike } from '../keys.js'
import type { RowPointer } from './marks.js'
import type { NavRow, TreeRow } from './tree.js'
import { offsetWithin, treeView } from './tree-view.js'

/** Height of one tree row and of one expanded file header, in CSS pixels. */
export const ROW_HEIGHT = 28

/** How long a keyboard line write waits for its file's next comparison to move the cursor. */
export const LINE_FOCUS_WAIT_MS = 4000

/**
 * The DOM stop a refresh restores focus to: the row, a hunk header, the hunk
 * of a pointer line write, or the line stop a keyboard line write started at.
 */
export type RestoreTo = 'row' | 'hunk' | 'line' | 'stop'

/** What one keyboard stop inside a comparison is. */
export type DiffStopKind = 'hunk' | 'line' | 'gap'

/** A keyboard line write: the stop it started at, the direction it wrote, and the comparison it read. */
export interface LineWrite {
  stop: number
  direction: LineDirection
  diff: object
}

/** Where a staging write left the cursor, restored after the refresh. */
export interface StageSourceState {
  key: string
  alternate: string | undefined
  hunk: number
  restoreTo: RestoreTo
  line?: LineWrite | undefined
}

/** Where the next render restores the reading position. */
export interface RefreshedAnchor {
  key: string
  alternate: string | undefined
  hunk: number
  restoreTo: RestoreTo
  line: LineWrite | undefined
  focused: boolean
  offset: number
  rows: readonly TreeRow[]
}

/**
 * A keyboard line write waiting for its file's next comparison to put the
 * cursor back; it moves once a comparison other than the one written draws.
 */
export interface PendingLineFocus extends LineWrite {
  key: string
  focus: boolean
  until: number
}

/**
 * One drawn line of a comparison, to find again after the lines around it
 * change. A line that stays drawn keeps its element; a deletion that merges
 * into its rewritten line keeps its old number, and an expanded line or a gap
 * row keeps its new one.
 */
export interface HeldLine {
  element: HTMLElement
  /** The old-side number of a deletion. */
  old: string | null
  line: number | null
}

/** The diff line under the reading position, held across a change of the lines around it. */
export interface LineAnchor {
  /** The line that holds the view, absent when no line is on screen. */
  reading?: { key: string; held: HeldLine; screenTop: number }
  /** The line the cursor is on, absent when it is on a row. */
  cursor?: { key: string; held: HeldLine }
}

/** Mutually exclusive scroll and focus restoration intents across renders. */
export type ScrollRestoreIntent =
  | { kind: 'preserve'; key: string; screenTop: number }
  | { kind: 'line'; anchor: LineAnchor }
  | { kind: 'align'; key: string; alignment: number }
  | { kind: 'refresh'; anchor: RefreshedAnchor }
  | { kind: 'hunk'; key: string; hunk: number }
  | { kind: 'stop'; key: string; stop: number }
  | { kind: 'line-focus'; pending: PendingLineFocus }

/**
 * Read one `data-` attribute. The DOM types an observer target and the active
 * element as `Element`, which does not declare `dataset`; the fake DOM used by
 * tests exposes the same dataset fields.
 */
export function dataValue(element: unknown, name: string): string | undefined {
  if (element === null || typeof element !== 'object') return undefined
  const dataset = (element as { dataset?: Record<string, string | undefined> }).dataset
  return dataset?.[name]
}

/** A line names its new side, and a folded gap names its first hidden line. */
export function stopLine(element: HTMLElement | undefined): number | null {
  if (element === undefined) return null
  const number = Number(element.getAttribute('data-diff-new') ?? element.getAttribute('data-gap-start'))
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

/** What one diff stop element is: a hunk header, a gap row, or a line. */
export function stopKind(element: unknown): DiffStopKind {
  if (hasAttr(element, 'data-diff-hunk-header')) return 'hunk'
  if (hasAttr(element, 'data-diff-gap')) return 'gap'
  return 'line'
}

export function holdLine(element: HTMLElement): HeldLine {
  return { element, old: element.getAttribute('data-diff-old'), line: stopLine(element) }
}

/** The element that draws a held line now, among one comparison's lines and gap rows. */
export function findHeldLine(held: HeldLine, body: HTMLElement): HTMLElement | null {
  if (held.element.isConnected) return held.element
  if (held.line === null) return held.old === null ? null : body.querySelector<HTMLElement>(`[data-diff-old="${held.old}"]`)
  const line = held.line
  return body.querySelector<HTMLElement>(`[data-diff-new="${line}"]`)
    ?? [...body.querySelectorAll<HTMLElement>('[data-diff-gap]')].find(gap => (
      Number(gap.getAttribute('data-gap-start')) <= line && line <= Number(gap.getAttribute('data-gap-end'))))
    ?? null
}

/**
 * Keys a reading position may fall back to when its exact row is not rendered,
 * from the row itself up to its group row.
 */
export function ancestorKeys(key: string): string[] {
  const candidates = [key]
  const bar = key.indexOf('|')
  if (bar < 0) return candidates
  const group = key.startsWith('stash|') || key.startsWith('stash-untracked|') ? 'stash-dir|' : key.slice(0, bar + 1)
  let path = key.slice(bar + 1)
  while (path.includes('/')) {
    path = path.slice(0, path.lastIndexOf('/'))
    candidates.push(`${group}${path}`)
  }
  candidates.push(group)
  return candidates
}

/** Return an existing cached map value, or insert and return `create()`. */
export function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key)
  if (value === undefined) {
    value = create()
    map.set(key, value)
  }
  return value
}

/** Stable per-key DOM ref binders backed by one element map. */
export function useElementMapRef<K, E extends HTMLElement>(
  onChange?: (previous: E | undefined, next: E | null) => void,
): [MutableRefObject<Map<K, E>>, (key: K) => (element: E | null) => void] {
  const mapRef = useRef(new Map<K, E>())
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const bind = useMemo(() => {
    const callbacks = new Map<K, (element: E | null) => void>()
    return (key: K) => getOrCreate(callbacks, key, () => element => {
      const previous = mapRef.current.get(key)
      if (element === null) mapRef.current.delete(key)
      else mapRef.current.set(key, element)
      onChangeRef.current?.(previous, element)
    })
  }, [])
  return [mapRef, bind]
}

export interface ScrollAnchorNavigationBridge {
  cursorRef: MutableRefObject<{ row: number; stop: number }>
  stopElements: (key: string) => HTMLElement[]
  diffStops: (key: string) => { top: number; element: HTMLElement; kind: DiffStopKind }[]
  stopIndexOf: (key: string, element: unknown) => number
  hunkStop: (key: string, hunk: number) => number
  hunkAtLine: (row: NavRow, line: number) => number
  setCursorAt: (row: number, stop?: number) => void
  focusRowElement: (key: string) => void
  focusStopElement: (key: string, stop: number) => void
  placeLineCursor: (pending: PendingLineFocus) => void
  report: () => unknown
  indexOfKey: (key: string | null) => number
  isRowFolded: (row: { key: string }) => boolean
}

export interface UseTreeScrollAnchorParams {
  treeRef: MutableRefObject<HTMLDivElement | null>
  rowEls: MutableRefObject<Map<string, HTMLElement>>
  bodyEls: MutableRefObject<Map<string, HTMLElement>>
  sectionEls: MutableRefObject<Map<string, HTMLElement>>
  readingRow: RowPointer
  restoredRef: MutableRefObject<boolean>
  rows: readonly TreeRow[]
  navRows: readonly NavRow[]
  navIndexByKey: ReadonlyMap<string, number>
  grouped: boolean
  revision: number
  context: Record<string, LineRange[]> | undefined
  diffStyle: string
  wholeFile: boolean
}

/**
 * Own the change tree's scroll/focus restoration intent machine and offset
 * measurement helpers.
 */
export function useTreeScrollAnchor(params: UseTreeScrollAnchorParams) {
  const {
    treeRef, rowEls, bodyEls, sectionEls, readingRow, restoredRef,
    rows, navRows, navIndexByKey, grouped,
  } = params
  const restoreIntentRef = useRef<ScrollRestoreIntent | null>(null)
  const stageSource = useRef<StageSourceState | null>(null)
  const navBridgeRef = useRef<ScrollAnchorNavigationBridge | null>(null)

  /** The top offset of one element inside the tree, ignoring sticky displacement. */
  const flowTop = useCallback((element: ElementLike | null | undefined): number => {
    const root = treeRef.current
    if (element === null || element === undefined || root === null) return 0
    // Group and file heads stick while scrolling, shifting their own
    // `offsetTop`; the static container around each head holds its layout
    // position in the tree.
    let node = element
    if (hasClass(node, 'vcs-tree-file-head')) {
      node = findAncestor(node, root, candidate => hasClass(candidate, 'vcs-tree-file')) ?? node
    } else if (hasClass(node, 'vcs-tree-group-head')) {
      node = findAncestor(node, root, candidate => hasClass(candidate, 'vcs-tree-group')) ?? node
    }
    return offsetWithin(node as HTMLElement, root)
  }, [treeRef])

  /** The tree top a row is aligned to, leaving the sticky rows in view. */
  const alignmentTop = useCallback((row: NavRow) => {
    if (!grouped) return 0
    return row.kind === 'group' ? 0 : ROW_HEIGHT
  }, [grouped])

  const cancelStageRestore = useCallback(() => {
    stageSource.current = null
    const intent = restoreIntentRef.current
    if (intent === null) return
    if (intent.kind === 'hunk' || intent.kind === 'line-focus') {
      restoreIntentRef.current = null
    } else if (intent.kind === 'refresh' && intent.anchor.restoreTo !== 'row') {
      restoreIntentRef.current = {
        kind: 'refresh',
        anchor: {
          ...intent.anchor,
          hunk: -1,
          restoreTo: 'row',
          line: undefined,
          focused: false,
        },
      }
    }
  }, [])

  const pendingRestoreKey = useCallback((): string | undefined => {
    if (stageSource.current !== null) return stageSource.current.key
    const intent = restoreIntentRef.current
    if (intent === null) return undefined
    if (intent.kind === 'hunk') return intent.key
    if (intent.kind === 'line-focus') return intent.pending.key
    if (intent.kind === 'refresh' && intent.anchor.restoreTo !== 'row') return intent.anchor.key
    return undefined
  }, [])

  /** Save the cursor row's screen position, run one change, then restore it. */
  const preserve = useCallback((callback: () => void) => {
    const bridge = navBridgeRef.current
    if (bridge === null) {
      callback()
      return
    }
    const view = treeView(treeRef.current)
    const row = navRows[Math.max(0, Math.min(bridge.cursorRef.current.row, navRows.length - 1))]
    const element = row === undefined ? undefined : rowEls.current.get(row.key)
    restoreIntentRef.current = view === null || element === undefined
      ? null
      : { kind: 'preserve', key: row.key, screenTop: element.getBoundingClientRect().top - view.edges().top }
    callback()
  }, [navRows, rowEls, treeRef])

  /**
   * Save the diff line under the reading position, run one change, and put
   * the line back where it was once the change renders.
   */
  const preserveLine = useCallback((callback: () => void) => {
    const bridge = navBridgeRef.current
    if (bridge === null) {
      callback()
      return
    }
    const anchor: LineAnchor = {}
    restoreIntentRef.current = { kind: 'line', anchor }
    const cursorRow = navRows[bridge.cursorRef.current.row]
    const cursorStop = cursorRow === undefined ? undefined : bridge.stopElements(cursorRow.key)[bridge.cursorRef.current.stop]
    if (cursorStop !== undefined) anchor.cursor = { key: cursorRow.key, held: holdLine(cursorStop) }
    const box = treeView(treeRef.current)?.edges()
    if (box !== undefined) {
      const reading = box.top + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
      const onScreen = (rect: DOMRect) => rect.bottom > reading && rect.top < box.bottom && rect.height > 0
      const visible = [...bodyEls.current]
        .map(([fileKey, element]) => [fileKey, element, element.getBoundingClientRect()] as const)
        .filter(([, , rect]) => onScreen(rect))
        .sort((a, b) => a[2].top - b[2].top)
        .map(([fileKey, element]) => [fileKey, [...element.querySelectorAll<HTMLElement>(
          '[data-diff-line], [data-diff-gap], [data-diff-hunk-header]',
        )].filter(candidate => onScreen(candidate.getBoundingClientRect()))] as const)
      const survives = (candidate: HTMLElement) => !hasAttr(candidate, 'data-diff-context') && !hasAttr(candidate, 'data-diff-gap')
      const held = visible.flatMap(([fileKey, elements]) => elements.filter(survives).map(element => [fileKey, element] as const))[0]
        ?? visible.flatMap(([fileKey, elements]) => elements.map(element => [fileKey, element] as const))[0]
      const [key, element] = held ?? []
      if (key !== undefined && element !== undefined) {
        anchor.reading = { key, held: holdLine(element), screenTop: element.getBoundingClientRect().top - box.top }
      }
    }
    callback()
  }, [bodyEls, grouped, navRows, treeRef])

  const lastRevisionRef = useRef(params.revision)
  // A refresh reloads the node's data; remember the reading row so the same
  // row can be shown again once the new rows arrive.
  useEffect(() => {
    if (lastRevisionRef.current === params.revision) return
    lastRevisionRef.current = params.revision
    if (!restoredRef.current) return
    const root = treeRef.current
    const view = treeView(root)
    const staging = stageSource.current
    stageSource.current = null
    const key = staging?.key ?? readingRow.current
    if (root === null || view === null || key === null) return
    const element = rowEls.current.get(key)
    const rowHeadWrap = element === undefined
      ? null
      : findAncestor(element, root, candidate => hasClass(candidate, 'vcs-tree-head'))
    const container = sectionEls.current.get(key) ?? rowHeadWrap
    const active = root.ownerDocument.activeElement
    restoreIntentRef.current = {
      kind: 'refresh',
      anchor: {
        key,
        alternate: staging?.alternate,
        hunk: staging?.hunk ?? -1,
        restoreTo: staging?.restoreTo ?? 'row',
        line: staging?.line,
        focused: staging !== null && (
          container?.contains?.(active) === true
          || ((staging.restoreTo === 'hunk' || staging.restoreTo === 'stop') && active === root.ownerDocument.body)
        ),
        offset: element === undefined ? 0 : Math.max(0, view.top - flowTop(element)),
        rows,
      },
    }
  }, [params.revision, flowTop]) // eslint-disable-line react-hooks/exhaustive-deps

  // Consume a pending refresh anchor once the updated row list commits.
  useLayoutEffect(() => {
    const intent = restoreIntentRef.current
    const bridge = navBridgeRef.current
    if (intent?.kind !== 'refresh' || bridge === null || rows === intent.anchor.rows) return
    const pending = intent.anchor
    restoreIntentRef.current = null
    const root = treeRef.current
    const view = treeView(root)
    if (root === null || view === null) return
    const alternateIndex = pending.alternate === undefined ? undefined : navIndexByKey.get(pending.alternate)
    const index = navIndexByKey.get(pending.key) ?? alternateIndex ?? bridge.indexOfKey(pending.key)
    const row = navRows[index < 0 && pending.focused ? 0 : index]
    const element = row === undefined ? undefined : rowEls.current.get(row.key)
    if (element !== undefined && view.top >= 0) {
      view.top = flowTop(element) + (row.key === pending.key ? pending.offset : 0)
    }
    bridge.report()
    const doc = root.ownerDocument
    const active = doc.activeElement
    if (pending.restoreTo === 'hunk' && pending.hunk >= 0 && row !== undefined && row.key === pending.key) {
      const canRestoreHunk = active === doc.body
        || sectionEls.current.get(row.key)?.contains(active) === true
        || (pending.focused && !root.contains(active))
      if (canRestoreHunk) {
        const stop = row.kind === 'file' && !bridge.isRowFolded(row) ? bridge.hunkStop(row.key, pending.hunk) : -1
        restoreIntentRef.current = { kind: 'hunk', key: row.key, hunk: pending.hunk }
        if (stop >= 0) {
          bridge.setCursorAt(index, stop)
          bridge.focusStopElement(row.key, stop)
          return
        }
      }
    }
    if (pending.restoreTo === 'stop' && pending.line !== undefined && row !== undefined && row.key === pending.key && index >= 0) {
      const focus = pending.focused || active === doc.body || sectionEls.current.get(row.key)?.contains(active) === true
      const waiting: PendingLineFocus = { key: row.key, ...pending.line, focus, until: Date.now() + LINE_FOCUS_WAIT_MS }
      restoreIntentRef.current = { kind: 'line-focus', pending: waiting }
      bridge.placeLineCursor(waiting)
      return
    }
    if (root.contains(active)) {
      const focusedKey = dataValue(active, 'rowKey')
      const focusedIndex = focusedKey === undefined ? undefined : navIndexByKey.get(focusedKey)
      if (focusedIndex !== undefined) {
        bridge.setCursorAt(focusedIndex, -1)
        return
      }
      if (hasAttr(active, 'data-diff-stop')) {
        const file = findAncestor(active, root, candidate => candidate?.dataset?.fileKey !== undefined)
        const fileKey = dataValue(file, 'fileKey')
        const fileIndex = fileKey === undefined ? undefined : navIndexByKey.get(fileKey)
        if (fileKey !== undefined && fileIndex !== undefined) {
          const focusedStop = bridge.stopIndexOf(fileKey, active)
          if (focusedStop >= 0) {
            bridge.setCursorAt(fileIndex, focusedStop)
            return
          }
        }
      }
    }
    const line = view.top + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const hunk = row === undefined ? -1 : bridge.hunkAtLine(row, line)
    bridge.setCursorAt(index >= 0 ? index : 0, hunk)
    if (pending.focused && active === doc.body) {
      if (pending.restoreTo === 'line' && pending.hunk >= 0 && row !== undefined && row.key === pending.key) {
        const stop = row.kind === 'file' && !bridge.isRowFolded(row) ? bridge.hunkStop(row.key, pending.hunk) : -1
        if (stop >= 0) {
          bridge.setCursorAt(index, stop)
          bridge.focusStopElement(row.key, stop)
          return
        }
      }
      if (row !== undefined) bridge.focusRowElement(row.key)
      else root.focus({ preventScroll: true })
    }
  })

  // Expanding a gap re-renders its file: focus stays on the stop it held.
  useLayoutEffect(() => {
    const intent = restoreIntentRef.current
    const bridge = navBridgeRef.current
    if (intent?.kind !== 'stop' || bridge === null) return
    restoreIntentRef.current = null
    const index = navIndexByKey.get(intent.key)
    const stops = bridge.diffStops(intent.key)
    if (index === undefined || stops.length === 0) return
    const stop = Math.min(intent.stop, stops.length - 1)
    bridge.setCursorAt(index, stop)
    bridge.focusStopElement(intent.key, stop)
  }, [params.context, navIndexByKey])

  // Restore the diff line under the reading position when display style or whole-file mode toggles.
  useLayoutEffect(() => {
    const intent = restoreIntentRef.current
    const bridge = navBridgeRef.current
    if (intent?.kind !== 'line' || bridge === null) return
    restoreIntentRef.current = null
    const { anchor } = intent
    if (anchor.cursor !== undefined) {
      const { key, held } = anchor.cursor
      const row = navIndexByKey.get(key)
      const body = bodyEls.current.get(key)
      const element = body === undefined ? null : findHeldLine(held, body)
      const stop = element === null ? -1 : bridge.stopIndexOf(key, element)
      if (row !== undefined && stop >= 0) bridge.setCursorAt(row, stop)
    }
    if (anchor.reading === undefined) return
    const { key, held, screenTop } = anchor.reading
    const view = treeView(treeRef.current)
    const body = bodyEls.current.get(key)
    const target = body === undefined ? null : findHeldLine(held, body)
    if (view === null || target === null) return
    view.top += target.getBoundingClientRect().top - view.edges().top - screenTop
    bridge.report()
  }, [params.diffStyle, navIndexByKey, params.wholeFile, bodyEls, treeRef])

  // Restore row screen position after bulk fold or keep a just-collapsed file head stuck in place.
  useLayoutEffect(() => {
    const intent = restoreIntentRef.current
    const bridge = navBridgeRef.current
    if (intent === null) return
    if (intent.kind === 'preserve') {
      restoreIntentRef.current = null
      const view = treeView(treeRef.current)
      const element = rowEls.current.get(intent.key)
      if (view === null || element === undefined) return
      view.top = flowTop(element) - intent.screenTop
    } else if (intent.kind === 'align') {
      restoreIntentRef.current = null
      const view = treeView(treeRef.current)
      const element = rowEls.current.get(intent.key)
      if (view === null || element === undefined) return
      view.top = Math.max(0, flowTop(element) - intent.alignment)
      bridge?.report()
    }
  })

  return {
    restoreIntentRef,
    stageSource,
    navBridgeRef,
    flowTop,
    alignmentTop,
    cancelStageRestore,
    pendingRestoreKey,
    preserve,
    preserveLine,
  }
}

/**
 * The change tree: one node's files as collapsible rows, where a file row is
 * also the header of its comparison.
 *
 * Row staging lives in `./rowStaging.ts`, scroll/focus restoration in
 * `./useTreeScrollAnchor.ts`, cursor/keyboard/range navigation in
 * `./useChangeTreeNavigation.ts`, and per-card comparison loading in
 * `./useFileComparison.ts` / `./FileCardBody.tsx`.
 */

import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent, MutableRefObject, ReactNode } from 'react'
import type { Translate } from '../translate.js'
import type { Api, StageRequest } from '../api.js'
import { isValidDiff } from '../diff/FileDiff.js'
import type { VcsFileDiff, VcsTextDiff } from '../diff/FileDiff.js'
import type { DiffStyle, LineRange } from '@miorin/workbench-ui/diff'
import { Tooltip } from '../primitives.js'
import { formatPlural, lineCounts, splitPath, statusKey } from '../format.js'
import { findAncestor, isNavigationStop } from '../keys.js'
import type { ElementLike } from '../keys.js'
import { Button, Chevron, LineStat, UntrackedStat } from '../ui.jsx'
import { Bar, barWidth } from '../skeleton.jsx'
import {
  DIFF_CACHE_LIMIT, diffCacheKey, isFolded, rememberLru, rowAt, wholeStreamLimits,
} from './detail.js'
import type { FoldReason } from './detail.js'
import { keepsActiveFiles } from './comparison.js'
import { cachedContent, contentKey, isFileContent, rememberContent } from './content.js'
import type { ContentFetch } from './content.js'
import { CONCURRENCY, TaskPool } from '../../core/concurrency.js'
import { StageAction } from './StageAction.js'
import { StageCheckbox } from './StageCheckbox.js'
import { FileStageMenu } from './FileStageMenu.jsx'
import { DraftDot } from './FileTree.jsx'
import { createRowPointer, createRowSet, EVERY_ROW, useRowMark } from './marks.js'
import type { RowMark } from './marks.js'
import { buildRowStaging, stageKeys } from './rowStaging.js'
import type { RowStaging } from './rowStaging.js'
import { counterpartKey, STAGE, UNSTAGE } from './stage.js'
import { rowBodyId } from './tree.js'
import type { DirRow, FileEntry, FileRow, GroupRow, LoadingRow, NavRow, TreeRow } from './tree.js'
import { treeView } from './tree-view.js'
import type { ReadingAnchor } from '../state.js'
import {
  ancestorKeys, dataValue, ROW_HEIGHT, stopLine, useElementMapRef, useTreeScrollAnchor,
} from './useTreeScrollAnchor.js'
import type { RestoreTo, StageSourceState } from './useTreeScrollAnchor.js'
import { canOpen, useChangeTreeNavigation } from './useChangeTreeNavigation.js'
import type { KeyEvent, OpenTarget } from './useChangeTreeNavigation.js'
import { FileBody } from './FileCardBody.jsx'
import type { DiffAnswer, DiffAnswerResult, DiffComparison, DiffFetch, DiffFetchResult, FileStage } from './useFileComparison.js'

export type { DiffAnswer, DiffAnswerResult, DiffComparison, DiffFetch, DiffFetchResult, OpenTarget, RowStaging }

/** Distance beyond the viewport at which a file starts loading. */
const PRELOAD_MARGIN = '800px 0px'

/** A ready comparison. Line-staging metadata only rides a text comparison. */
export type ReadyDiff = VcsFileDiff & Partial<Pick<VcsTextDiff, 'lineStaging' | 'fingerprint'>>

/** Run one staging write; resolves whether the write was accepted. */
export type ChangeStage = (target: StageRequest, meta?: { focusRow?: boolean; hunk?: number; restoreTo?: RestoreTo }) => Promise<boolean>

/** How one row expands or collapses. */
export interface RowExpansion {
  collapsed: Record<string, boolean>
  dirs: Record<string, boolean>
}

/** Bulk fold direction the toolbar asks for. */
export type BulkFoldMode = 'collapse' | 'expand'

/** The tree rows one render showed, kept until an interaction can end. */
interface DisplayedTree {
  rows: readonly TreeRow[]
  rowExpansion: RowExpansion
  revision: number
  api: Api
  repo: string
  before: ReactNode
}

/** A failed request's readable fields: the DOM abort name and the Host code. */
interface RequestFailure {
  name?: string
  code?: string
}

/** A place in one card: a new-side line of its comparison, or null for the card itself. */
interface CardTarget {
  key: string
  line: number | null
}

/** The tree controls the detail pane drives from outside the tree. */
export interface ChangeTreeControl {
  readingAnchor(): ReadingAnchor | null
  focusReading(): boolean
  restoreFocus(): boolean
  handleKeyDown(event: ReactKeyboardEvent<HTMLElement>): boolean
  bulkFold(mode: BulkFoldMode): void
  /** Run a change that adds or removes context, keeping the diff line under the reading position in place. */
  preserveLine(callback: () => void): void
  /** The file under the cursor and the line to open it at, or null on a row that cannot be opened. */
  openTarget(): OpenTarget | null
  /** Put the cursor on one card once it is drawn, at a new-side line of its comparison when one is named. */
  reveal(key: string, line: number | null): void
}

/** Props of one row's button. */
interface RowButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  rowKey: string
  cursorRow: RowMark
  readingRow: RowMark
}

/** The button of one row, which shows by itself whether the cursor is on the row and whether the row is being read. */
const RowButton = forwardRef<HTMLButtonElement, RowButtonProps>(function RowButton(
  { rowKey, cursorRow, readingRow, ...rest }, ref,
) {
  const atCursor = useRowMark(cursorRow, rowKey)
  const reading = useRowMark(readingRow, rowKey)
  return (
    <button
      ref={ref}
      type="button"
      data-row-key={rowKey}
      tabIndex={atCursor ? 0 : -1}
      aria-current={reading ? 'location' : undefined}
      {...rest}
    />
  )
})

/** Props of the change tree of one node. */
export interface ChangeTreeProps {
  api: Api
  repo: string
  rev: string | null
  rows: readonly TreeRow[]
  rowExpansion: RowExpansion
  budget: ReadonlyMap<string, FoldReason>
  folds: Record<string, boolean>
  /** Unchanged lines each file expanded, by row key. */
  context?: Record<string, LineRange[]>
  onSetContext?: (key: string, ranges: LineRange[]) => void
  /** Whether the repository reads full texts, which fill the gaps between hunks. */
  canReadContent?: boolean
  /** Whether files show their whole text. */
  wholeFile?: boolean
  /** Open one file in the file layer; absent where the repository cannot list or read files. */
  onOpenFile?: ((target: OpenTarget) => void) | undefined
  /** The files with unsaved edits. */
  drafts?: ReadonlySet<string>
  split: boolean
  wrap: boolean
  diffStyle: DiffStyle
  /** Whether a scroll moves the cursor when it would leave the view; otherwise the cursor stays put. */
  cursorInView?: boolean
  revision: number
  backgroundDiffRevision: number | undefined
  cache: Map<string, DiffFetchResult>
  initialAnchor: ReadingAnchor | null
  onReading: (anchor: ReadingAnchor | null) => void
  onToggleRow: (row: NavRow, expanded: boolean) => void
  onBulkFold: (mode: BulkFoldMode) => void
  onLeave: () => void
  control: MutableRefObject<ChangeTreeControl | null>
  before?: ReactNode
  onStage?: ChangeStage
  partiallyStaged?: ReadonlySet<string>
  stageDisabled: boolean
  onInteractionChange?: (interacting: boolean) => void
  t: Translate
  locale?: string
}

/** A renamed file's old name; one that moved shows where from, since its name may be the same. */
function formerName(from: string, to: string): string {
  const old = splitPath(from)
  return old.dir === splitPath(to).dir ? old.base : from
}

/** Render the change tree of one node. */
export function ChangeTree({
  api, repo, rev, rows: nextRows, rowExpansion, budget, folds, context, onSetContext, canReadContent = false,
  wholeFile = false, onOpenFile, drafts, split, wrap, diffStyle, cursorInView = true, revision, backgroundDiffRevision,
  cache, initialAnchor = null, onReading, onToggleRow, onBulkFold, onLeave, control, before = null, onStage,
  partiallyStaged, stageDisabled, onInteractionChange, t, locale,
}: ChangeTreeProps) {
  const treeRef = useRef<HTMLDivElement | null>(null)
  const displayedTree = useRef<DisplayedTree | null>(null)
  const [activeFiles, setActiveFiles] = useState<Set<string>>(() => new Set())
  const reportInteraction = useCallback((key: string, active: boolean) => {
    setActiveFiles(previous => {
      if (previous.has(key) === active) return previous
      const next = new Set(previous)
      if (active) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  const interacting = activeFiles.size > 0
  const interactionListener = useRef<((interacting: boolean) => void) | undefined>(onInteractionChange)
  useLayoutEffect(() => { interactionListener.current = onInteractionChange }, [onInteractionChange])
  useLayoutEffect(() => {
    if (interacting) interactionListener.current?.(true)
    return () => { if (interacting) interactionListener.current?.(false) }
  }, [interacting])

  // A status update can remove a file or move it under a different compressed
  // directory. Keep its DOM mounted until the current interaction can end.
  const previous = displayedTree.current
  const holdTree = backgroundDiffRevision !== undefined && previous !== null
    && previous.revision === revision && previous.api === api && previous.repo === repo
    && previous.rowExpansion === rowExpansion
    && !keepsActiveFiles(previous.rows, nextRows, activeFiles)
  const rows = holdTree && previous !== null ? previous.rows : nextRows
  useLayoutEffect(() => {
    if (!holdTree) displayedTree.current = { rows, rowExpansion, revision, api, repo, before }
  }, [holdTree, rows, rowExpansion, revision, api, repo, before])

  const observerRef = useRef<IntersectionObserver | null>(null)
  const [rowEls, bindRow] = useElementMapRef<string, HTMLElement>()
  const [bodyEls, bindBody] = useElementMapRef<string, HTMLElement>()
  const [sectionEls, bindSection] = useElementMapRef<string, HTMLElement>((prev, next) => {
    if (prev !== undefined) observerRef.current?.unobserve(prev)
    if (next !== null) observerRef.current?.observe(next)
  })
  const restoredRef = useRef(false)
  const queue = useMemo(() => new TaskPool(CONCURRENCY.diff), [])
  // Scrolling and the cursor change these marks without rendering the tree.
  const [observedFiles] = useState(() => (typeof IntersectionObserver === 'undefined' ? null : createRowSet()))
  const nearFiles = observedFiles ?? EVERY_ROW
  const [cursorRow] = useState(() => createRowPointer(null))
  const [readingRow] = useState(() => createRowPointer(initialAnchor?.key ?? null))
  const stagingRef = useRef<(row: NavRow) => RowStaging | null>(() => null)

  const navRows = useMemo(() => rows.filter((row): row is NavRow => row.kind !== 'loading'), [rows])
  const grouped = useMemo(() => rows.some(row => row.kind === 'group'), [rows])
  const gutter = onStage !== undefined || rows.some(row => row.group === 'merged')
  const navIndexByKey = useMemo(() => {
    const index = new Map<string, number>()
    navRows.forEach((row, at) => index.set(row.key, at))
    return index
  }, [navRows])

  const isRowFolded = useCallback((row: { key: string }) => isFolded(row.key, folds), [folds])

  const wholeExtra = useRef<Record<string, number>>({})
  const findLimited = useCallback(() => wholeStreamLimits(
    rows.filter((row): row is FileRow => row.kind === 'file'),
    key => !isFolded(key, folds),
    () => wholeFile,
    wholeExtra.current,
  ), [folds, rows, wholeFile])
  const [limitChanges, setLimitChanges] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const wholeLimited = useMemo(findLimited, [findLimited, limitChanges])
  const limitsRef = useRef({ findLimited, wholeLimited })
  limitsRef.current = { findLimited, wholeLimited }
  const reportWhole = useCallback((key: string, lines: number | null) => {
    const { [key]: known, ...rest } = wholeExtra.current
    if ((known ?? null) === lines) return
    wholeExtra.current = lines === null ? rest : { ...rest, [key]: lines }
    const { findLimited: find, wholeLimited: before } = limitsRef.current
    const after = find()
    if (after.size !== before.size || [...after].some(limited => !before.has(limited))) setLimitChanges(count => count + 1)
  }, [])

  const [revealed, setRevealed] = useState<CardTarget | null>(null)
  const [resume, setResume] = useState(() => (
    initialAnchor === null || initialAnchor.offset === 0 || isRowFolded(initialAnchor) ? null : { ...initialAnchor, line: null }
  ))
  const target: CardTarget | null = revealed ?? resume
  const [drawnTarget, setDrawnTarget] = useState<CardTarget | null>(null)
  const awaitingBody = resume !== null && target === resume && drawnTarget !== resume
    && navIndexByKey.has(resume.key) && !isRowFolded(resume) ? resume : null
  const onTargetDrawn = useCallback(() => { setDrawnTarget(target) }, [target])
  const cancelPending = revealed === null && resume === null ? undefined : () => {
    setRevealed(null)
    setResume(null)
  }
  const someUnfolded = useMemo(
    () => rows.some(row => row.kind === 'file' && !isRowFolded(row)),
    [isRowFolded, rows],
  )

  const cacheRef = useRef(cache)
  cacheRef.current = cache

  const request = useCallback<DiffFetch>((diffTarget, answerRevision, worktreeRevision, onAnswer, fresh = false) => {
    const requestCache = cacheRef.current
    const key = diffCacheKey(repo, diffTarget, answerRevision, worktreeRevision)
    const cached = fresh ? undefined : requestCache.get(key)
    if (cached !== undefined) {
      onAnswer(cached)
      return undefined
    }
    const controller = new AbortController()
    let settled = false
    const { signal } = controller
    void queue.run(() => api.diff(repo, diffTarget, signal), signal).then(diff => {
      if (signal.aborted) return
      settled = true
      if (!isValidDiff(diff)) {
        onAnswer({ status: 'error', diff: null })
        return
      }
      const result: DiffFetchResult = { status: 'ready', diff }
      rememberLru(requestCache, key, result, DIFF_CACHE_LIMIT)
      onAnswer(result)
    }, (error: RequestFailure) => {
      if (error?.name === 'AbortError' || signal.aborted) return
      settled = true
      onAnswer({ status: error?.code === 'not-found' ? 'missing' : 'error', diff: null })
    })
    return () => { if (!settled) controller.abort() }
  }, [api, queue, repo])

  const requestContent = useCallback<ContentFetch>((contentTarget, newOid, onAnswer) => {
    const key = contentKey(repo, contentTarget, newOid)
    const cached = api.gitView ? undefined : cachedContent(key)
    if (cached !== undefined) {
      onAnswer({ status: 'ready', content: cached })
      return undefined
    }
    const controller = new AbortController()
    let settled = false
    const { signal } = controller
    void queue.run(() => api.file(repo, contentTarget, signal), signal).then(content => {
      if (signal.aborted) return
      settled = true
      if (!isFileContent(content)) {
        onAnswer({ status: 'error' })
        return
      }
      if (!api.gitView) rememberContent(key, contentTarget, newOid, content)
      onAnswer({ status: 'ready', content })
    }, (error: RequestFailure) => {
      if (error?.name === 'AbortError' || signal.aborted) return
      settled = true
      onAnswer({ status: 'error' })
    })
    return () => { if (!settled) controller.abort() }
  }, [api, queue, repo])

  const setContextRef = useRef(onSetContext)
  setContextRef.current = onSetContext
  const setFileContext = useCallback((key: string, ranges: LineRange[]) => { setContextRef.current?.(key, ranges) }, [])

  useEffect(() => {
    const root = treeView(treeRef.current)?.scroller
    if (root === undefined || observedFiles === null) return undefined
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const key = dataValue(entry.target, 'fileKey')
        if (key !== undefined) observedFiles.set(key, entry.isIntersecting)
      }
    }, { root, rootMargin: PRELOAD_MARGIN })
    observerRef.current = observer
    for (const element of sectionEls.current.values()) observer.observe(element)
    return () => {
      observer.disconnect()
      observerRef.current = null
    }
  }, [observedFiles, sectionEls])

  const indexOfKey = useCallback((key: string | null) => {
    if (key === null) return -1
    for (const candidate of ancestorKeys(key)) {
      const index = navIndexByKey.get(candidate)
      if (index !== undefined) return index
    }
    return -1
  }, [navIndexByKey])

  const awaitingFolder = api.gitView && initialAnchor !== null && rows.some(row =>
    row.kind === 'loading' && initialAnchor.key.startsWith(`${row.key}/`))

  const anchor = useTreeScrollAnchor({
    treeRef, rowEls, bodyEls, sectionEls, readingRow, restoredRef,
    rows, navRows, navIndexByKey, grouped, revision, context, diffStyle, wholeFile,
  })

  const report = useCallback((): ReadingAnchor | undefined => {
    const view = treeView(treeRef.current)
    if (view === null) return
    if (!restoredRef.current && awaitingFolder) return
    if (awaitingBody !== null) return { key: awaitingBody.key, offset: awaitingBody.offset }
    const tops: number[] = []
    const keys: string[] = []
    for (const row of navRows) {
      const element = rowEls.current.get(row.key)
      if (element === undefined) continue
      keys.push(row.key)
      tops.push(anchor.flowTop(element))
    }
    if (keys.length === 0) {
      if (!restoredRef.current) return
      readingRow.move(null)
      onReading(null)
      return
    }
    const offset = view.top + 1
    if (offset < tops[0]) {
      readingRow.move(null)
      onReading(null)
      return
    }
    const index = rowAt(tops, offset)
    const key = keys[index]
    readingRow.move(key)
    const nextAnchor = { key, offset: Math.max(0, view.top - tops[index]) }
    onReading(nextAnchor)
    return nextAnchor
  }, [anchor.flowTop, awaitingBody, awaitingFolder, navRows, onReading, readingRow, rowEls])

  const markReading = useCallback((row: NavRow, offset = 0) => {
    readingRow.move(row.key)
    onReading({ key: row.key, offset })
  }, [onReading, readingRow])

  const nav = useChangeTreeNavigation({
    api, treeRef, rowEls, bodyEls, sectionEls, cursorRow, navRows, navIndexByKey,
    grouped, split, wrap, cursorInView, stageDisabled, isRowFolded,
    flowTop: anchor.flowTop, alignmentTop: anchor.alignmentTop,
    restoreIntentRef: anchor.restoreIntentRef, cancelStageRestore: anchor.cancelStageRestore,
    onToggleRow, onOpenFile, onLeave, report, markReading, stagingRef,
  })

  anchor.navBridgeRef.current = {
    cursorRef: nav.cursorRef,
    stopElements: nav.stopElements,
    diffStops: nav.diffStops,
    stopIndexOf: nav.stopIndexOf,
    hunkStop: nav.hunkStop,
    hunkAtLine: nav.hunkAtLine,
    setCursorAt: nav.setCursorAt,
    focusRowElement: nav.focusRowElement,
    focusStopElement: nav.focusStopElement,
    placeLineCursor: nav.placeLineCursor,
    report,
    indexOfKey,
    isRowFolded,
  }

  // Restore the reading position once the rows exist.
  useLayoutEffect(() => {
    if (restoredRef.current || navRows.length === 0 || awaitingFolder) return
    restoredRef.current = true
    const view = treeView(treeRef.current)
    if (view === null || initialAnchor === null) {
      report()
      return
    }
    const index = indexOfKey(initialAnchor.key)
    const row = index < 0 ? undefined : navRows[index]
    const element = row === undefined ? undefined : rowEls.current.get(row.key)
    if (element !== undefined) {
      const exact = row?.key === initialAnchor.key
      view.top = anchor.flowTop(element) + (exact && awaitingBody === null ? initialAnchor.offset : 0)
    }
    const line = view.top + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const hunk = row === undefined ? -1 : nav.hunkAtLine(row, line)
    nav.setCursorAt(index >= 0 ? index : 0, hunk)
    report()
  }, [anchor.flowTop, awaitingBody, awaitingFolder, grouped, indexOfKey, initialAnchor, nav.hunkAtLine, nav.setCursorAt, navRows, report, rowEls])

  useLayoutEffect(() => { report() }, [report])

  useEffect(() => {
    const root = treeRef.current
    if (root === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => { report() })
    observer.observe(root)
    return () => { observer.disconnect() }
  }, [report])

  // Bring a revealed card into the lazy loading window before waiting for its body.
  useLayoutEffect(() => {
    if (revealed === null) return
    const index = navIndexByKey.get(revealed.key)
    if (index === undefined) return
    nav.lastInputRef.current = 'keyboard'
    nav.alignRow(index)
    nav.setCursorAt(index)
    nav.focusRowElement(revealed.key)
    if (revealed.line === null) setRevealed(null)
  }, [nav.alignRow, nav.focusRowElement, nav.lastInputRef, nav.setCursorAt, navIndexByKey, revealed])

  useLayoutEffect(() => {
    if (target === null || target !== drawnTarget) return
    const root = treeRef.current
    const view = treeView(root)
    const index = navIndexByKey.get(target.key)
    const head = rowEls.current.get(target.key)
    if (root === null || view === null || index === undefined || head === undefined) return
    const stops = target.line === null ? [] : nav.stopElements(target.key)
    let stop = -1
    if (target.line !== null) {
      for (const [at, candidate] of stops.entries()) {
        const line = stopLine(candidate)
        if (line === null) continue
        if (line > target.line && stop >= 0) break
        stop = at
        if (line >= target.line) break
      }
    }
    if (target === resume) {
      view.top = anchor.flowTop(head) + resume.offset
      setResume(null)
    } else if (stop >= 0) {
      view.top = Math.max(0, anchor.flowTop(stops[stop]) - anchor.alignmentTop(navRows[index]) - ROW_HEIGHT)
    } else nav.alignRow(index)
    nav.setCursorAt(index, stop)
    nav.lastInputRef.current = 'keyboard'
    const active = root.ownerDocument.activeElement
    if (active === root || active === head) {
      const destination = stops[stop] ?? head
      destination.focus({ preventScroll: true })
    }
    report()
    if (target === revealed) setRevealed(null)
  })

  useLayoutEffect(() => {
    control.current = {
      readingAnchor() {
        const currentAnchor = report()
        if (currentAnchor !== undefined) return currentAnchor
        const row = navRows[nav.cursorRef.current.row]
        return row === undefined ? null : { key: row.key, offset: 0 }
      },
      focusReading() {
        if (navRows.length === 0) return false
        const row = Math.max(0, Math.min(nav.cursorRef.current.row, navRows.length - 1))
        nav.focusStop(row, nav.cursorRef.current.stop)
        return true
      },
      restoreFocus: nav.restoreFocus,
      handleKeyDown(event: KeyEvent) {
        const root: ElementLike | null = treeRef.current
        const fromOutside = !root?.contains?.(event.target)
        const result = nav.runKeyDown(event, { fromOutside })
        if (result === false) return false
        if (result !== 'left') {
          const active = typeof document === 'undefined' ? null : document.activeElement
          if (!isNavigationStop(active, treeRef.current)) nav.restoreFocus()
        }
        return true
      },
      bulkFold(mode: BulkFoldMode) {
        anchor.preserve(() => { onBulkFold(mode) })
      },
      preserveLine: anchor.preserveLine,
      openTarget() {
        const row = navRows[nav.cursorRef.current.row]
        return row?.kind === 'file' && canOpen(row.entry) ? nav.fileTarget(row) : null
      },
      reveal(key: string, line: number | null) { setRevealed({ key, line }) },
    }
    return () => { control.current = null }
  }, [anchor.preserve, anchor.preserveLine, control, nav.cursorRef, nav.fileTarget, nav.focusStop, nav.restoreFocus, nav.runKeyDown, navRows, onBulkFold, report])

  const activateRow = (row: NavRow, expanded: boolean) => {
    const index = navIndexByKey.get(row.key)
    if (index !== undefined) nav.setCursorAt(index)
    nav.focusRowElement(row.key)
    nav.toggle(row, expanded)
  }

  const runStage = async (
    key: string,
    stageTarget: StageRequest,
    alternate: string | undefined,
    { focusRow = false, hunk = -1, restoreTo = 'row' }: { focusRow?: boolean; hunk?: number; restoreTo?: RestoreTo } = {},
  ): Promise<boolean> => {
    const keyed = nav.lineWriteRef.current
    nav.lineWriteRef.current = null
    const line = keyed !== null && keyed.key === key && restoreTo === 'line'
      ? { stop: keyed.stop, direction: keyed.direction, diff: keyed.diff }
      : undefined
    const source: StageSourceState = { key, alternate, hunk, restoreTo: line === undefined ? restoreTo : 'stop', line }
    anchor.stageSource.current = source
    const index = navIndexByKey.get(key)
    if (index !== undefined && line !== undefined) {
      nav.setCursorAt(index, line.stop)
      nav.focusStopElement(key, line.stop)
    } else if (index !== undefined) {
      nav.setCursorAt(index, hunk >= 0 ? nav.hunkStop(key, hunk) : -1)
    }
    if (focusRow) nav.focusRowElement(key)
    const accepted = await onStage!(stageTarget)
    if (!accepted && anchor.stageSource.current === source) anchor.stageSource.current = null
    return accepted
  }
  const runStageRef = useRef(runStage)
  runStageRef.current = runStage
  const stageFile = useCallback<FileStage>((key, stageTarget, meta) => runStageRef.current(key, stageTarget, counterpartKey(key), meta), [])

  const rowStaging = (row: NavRow): RowStaging | null => buildRowStaging(row, {
    gutter, rev, onStage, partiallyStaged, stageDisabled, t, runStage,
  })
  stagingRef.current = rowStaging

  const renderGutter = (row: NavRow, staging: RowStaging | null) => {
    if (!gutter) return null
    let gutterControl = null
    if (staging !== null && !(row.kind === 'file' && staging.conflict)) {
      const className = row.kind === 'file' ? 'vcs-stage-file' : 'vcs-stage-folder'
      gutterControl = staging.merged
        ? (
          <StageCheckbox
            className={className}
            checked={row.kind === 'file' ? (staging.mixed ? 'mixed' : staging.unstaging) : staging.state}
            disabled={staging.disabled}
            label={staging.label}
            tabIndex={-1}
            onToggle={() => { void (row.kind === 'file' ? staging.primaryWrite : (staging.unstaging ? staging.unstage : staging.stage))?.() }}
          />
        )
        : (
          <StageAction
            className={className}
            direction={staging.unstaging ? UNSTAGE : STAGE}
            partial={row.kind === 'file' && staging.mixed}
            disabled={staging.disabled}
            label={staging.label}
            onRun={() => (staging.unstaging ? staging.unstage : staging.stage)?.()}
          />
        )
    }
    return <span className="vcs-stage-gutter">{gutterControl}</span>
  }

  const levelStyle = (row: DirRow | FileRow | LoadingRow) => ({ '--vcs-level': row.depth + (grouped ? 1 : 0) }) as CSSProperties
  const fileStat = (entry: FileEntry) => {
    if (entry.untracked === true) return null
    if (entry.binary === true) return <span className="vcs-tree-stat vcs-dim">{t('changes.binary')}</span>
    const counts = lineCounts(entry)
    return (
      <span className="vcs-tree-stat">
        <LineStat added={counts.added ?? 0} deleted={counts.deleted ?? 0} locale={locale} />
      </span>
    )
  }
  const rowProps = (row: NavRow) => ({ rowKey: row.key, cursorRow, readingRow, ref: bindRow(row.key) })
  const renderLoading = (row: LoadingRow) => (
    <div
      key={`loading:${row.key}`}
      className="vcs-tree-row vcs-tree-loading vcs-skeleton"
      role="status"
      aria-busy="true"
      style={levelStyle(row)}
    >
      <span className="vcs-sr-only">{t('changes.loadingDirectory')}</span>
      <span className="vcs-skeleton-shape vcs-skeleton-glyph" />
      <Bar width={barWidth(row.depth + 2, 0.4)} />
    </div>
  )
  const renderGroup = (row: GroupRow, children: ReactNode) => {
    const bodyId = rowBodyId(row.key)
    const staging = rowStaging(row)
    return (
      <div key={row.key} className="vcs-tree-group">
        <div className="vcs-tree-head vcs-tree-group-head-wrap">
          {renderGutter(row, staging)}
          <RowButton
            className="vcs-tree-row vcs-tree-group-head"
            aria-expanded={row.expanded}
            aria-controls={bodyId}
            aria-keyshortcuts={stageKeys(staging)}
            {...rowProps(row)}
            onClick={() => { activateRow(row, row.expanded) }}
          >
            <Chevron open={row.expanded} />
            <span className="vcs-tree-group-name">{t(row.group === 'untracked' ? 'status.untracked' : `changes.${row.group}`)}</span>
            <span className="vcs-tree-spacer" />
            <span className="vcs-tree-stat vcs-dim">{formatPlural(t, 'detail.fileCount', row.count, locale)}</span>
            <span className="vcs-tree-stat">
              <UntrackedStat added={row.untrackedAdded} t={t} locale={locale} />
              <LineStat added={row.added} deleted={row.deleted} locale={locale} />
            </span>
          </RowButton>
        </div>
        <div className="vcs-tree-group-body" id={bodyId}>{children}</div>
      </div>
    )
  }
  const renderDir = (row: DirRow, children: ReactNode) => {
    const bodyId = rowBodyId(row.key)
    const staging = rowStaging(row)
    return (
      <div key={row.key} className="vcs-tree-dir" style={levelStyle(row)}>
        <div className="vcs-tree-head vcs-tree-dir-head-wrap">
          {renderGutter(row, staging)}
          <Tooltip label={row.path} side="top" delayMs={450} onlyWhenClipped={row.path === row.name} maxWidth={400}>
            <RowButton
              className="vcs-tree-row vcs-tree-dir-head"
              aria-expanded={row.expanded}
              aria-controls={bodyId}
              aria-keyshortcuts={stageKeys(staging)}
              {...rowProps(row)}
              onClick={() => { activateRow(row, row.expanded) }}
            >
              <Chevron open={row.expanded} />
              {row.loadable
                ? (
                  <>
                    <span className="vcs-status vcs-status-untracked" aria-hidden="true">U</span>
                    <span className="vcs-sr-only">{t('status.untracked')}</span>
                  </>
                )
                : null}
              <span className="vcs-tree-dir-name">{row.name}</span>
            </RowButton>
          </Tooltip>
        </div>
        <div className="vcs-tree-dir-body" id={bodyId}>{children}</div>
      </div>
    )
  }
  const renderFile = (row: FileRow) => {
    const expanded = !isRowFolded(row)
    const foldReason = expanded || !someUnfolded ? undefined : budget.get(row.key)
    const parts = splitPath(row.entry.path)
    const bodyId = rowBodyId(row.key)
    const statusClass = row.entry.untracked === true ? 'vcs-status-untracked' : `vcs-status-${row.entry.status}`
    const staging = rowStaging(row)
    return (
      <section
        key={row.key}
        className="vcs-tree-file"
        data-file-key={row.key}
        data-open={expanded ? 'true' : undefined}
        style={levelStyle(row)}
        ref={bindSection(row.key)}
      >
        <div className="vcs-tree-head vcs-tree-file-head-wrap" data-open={expanded ? 'true' : undefined}>
          {renderGutter(row, staging)}
          <div className="vcs-card-head">
            <Tooltip
              label={row.entry.origPath === undefined ? row.path : `${row.entry.origPath} → ${row.path}`}
              side="top"
              delayMs={450}
              onlyWhenClipped={row.entry.origPath === undefined && row.path === row.name}
              maxWidth={420}
            >
              <RowButton
                className="vcs-tree-row vcs-tree-file-head"
                aria-expanded={expanded}
                aria-controls={bodyId}
                aria-keyshortcuts={stageKeys(staging)}
                {...rowProps(row)}
                onClick={() => { activateRow(row, expanded) }}
              >
                <span className={`vcs-status ${statusClass}`} aria-hidden="true">{row.entry.status}</span>
                <span className="vcs-sr-only">{t(statusKey(row.entry.status, row.entry.untracked === true))}</span>
                <span className="vcs-tree-file-name">
                  {row.entry.origPath === undefined
                    ? null
                    : <span className="vcs-dim">{formerName(row.entry.origPath, row.path)} →</span>}
                  <strong>{row.name}</strong>
                  {expanded && parts.dir !== '' ? <span className="vcs-tree-parent vcs-dim">{parts.dir}</span> : null}
                </span>
                {drafts?.has(row.path) ? <DraftDot t={t} /> : null}
                {fileStat(row.entry)}
              </RowButton>
            </Tooltip>
            {expanded && onOpenFile !== undefined && canOpen(row.entry) ? (
              <Tooltip label={t('file.openHint')} shortcutKeys={['F']} side="top" align="end" delayMs={350}>
                <Button
                  variant="ghost"
                  className="vcs-card-open"
                  aria-label={`${t('file.open')} · ${row.path}`}
                  onClick={() => { onOpenFile(nav.fileTarget(row)) }}
                >
                  {t('file.open')}
                </Button>
              </Tooltip>
            ) : null}
            {staging?.merged && staging.mixed && staging.stagedWrite !== undefined ? (
              <FileStageMenu path={row.entry.path} disabled={stageDisabled} t={t} onUnstage={() => {
                nav.focusRowElement(row.key)
                void staging.stagedWrite?.()
              }} />
            ) : null}
          </div>
        </div>
        <div className={expanded ? 'vcs-tree-file-body vcs-card-body' : 'vcs-tree-file-body'} id={bodyId} ref={bindBody(row.key)}>
          <FileBody
            key={api.gitView && rev === null ? revision : undefined}
            fileKey={row.key}
            onRendered={target?.key === row.key ? onTargetDrawn : undefined}
            group={row.group}
            entry={row.entry}
            repo={repo}
            rev={rev}
            nearFiles={nearFiles}
            folded={!expanded}
            foldReason={foldReason}
            request={request}
            revision={revision}
            backgroundDiffRevision={backgroundDiffRevision}
            interacting={activeFiles.has(row.key)}
            onInteractionChange={backgroundDiffRevision === undefined ? undefined : reportInteraction}
            split={split}
            wrap={wrap}
            diffStyle={diffStyle}
            onStage={onStage === undefined ? undefined : stageFile}
            stageDisabled={stageDisabled}
            onRegisterHunks={nav.registerHunks}
            onRegisterSelectionClear={nav.registerSelectionClear}
            onRegisterLines={nav.registerLines}
            onLineRange={nav.onLineRange}
            requestContent={canReadContent ? requestContent : undefined}
            contextRanges={context?.[row.key]}
            onSetContext={onSetContext === undefined ? undefined : setFileContext}
            whole={wholeFile && !wholeLimited.has(row.key)}
            wholeLimited={wholeLimited.has(row.key)}
            onReportWhole={canReadContent ? reportWhole : undefined}
            t={t}
            locale={locale}
          />
        </div>
      </section>
    )
  }

  const renderRows = () => {
    const renderRange = (from: number, to: number): ReactNode[] => {
      const elements: ReactNode[] = []
      let index = from
      while (index < to) {
        const row = rows[index]
        if (row.kind === 'file') {
          elements.push(renderFile(row))
          index += 1
          continue
        }
        if (row.kind === 'loading') {
          elements.push(renderLoading(row))
          index += 1
          continue
        }
        let end = index + 1
        if (row.kind === 'group') {
          while (end < to && rows[end].kind !== 'group') end += 1
        } else {
          while (end < to && rows[end].kind !== 'group' && rows[end].depth > row.depth) end += 1
        }
        const children = renderRange(index + 1, end)
        elements.push(row.kind === 'group' ? renderGroup(row, children) : renderDir(row, children))
        index = end
      }
      return elements
    }
    return renderRange(0, rows.length)
  }

  const onTreeFocusCapture = (event: ReactFocusEvent<HTMLDivElement>) => {
    const pendingKey = anchor.pendingRestoreKey()
    if (pendingKey === undefined) return
    const file = findAncestor(event.target, event.currentTarget, node => node?.dataset?.fileKey !== undefined)
    const targetKey = dataValue(file, 'fileKey') ?? dataValue(event.target, 'rowKey')
    if (targetKey !== undefined && targetKey !== pendingKey) anchor.cancelStageRestore()
  }

  return (
    <div
      ref={treeRef}
      className="vcs-tree"
      data-grouped={grouped ? 'true' : undefined}
      data-gutter={gutter ? 'true' : undefined}
      role="region"
      tabIndex={-1}
      aria-label={t('tree.label')}
      data-zone="tree"
      onPointerDownCapture={cancelPending}
      onKeyDownCapture={cancelPending}
      onWheelCapture={cancelPending}
      onFocusCapture={onTreeFocusCapture}
      onClick={nav.onTreeClick}
      onDoubleClick={onOpenFile === undefined ? undefined : nav.onTreeDoubleClick}
      onKeyDown={nav.onKeyDown}
    >
      {holdTree && previous !== null ? previous.before : before}
      {renderRows()}
    </div>
  )
}

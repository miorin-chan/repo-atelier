/**
 * The change tree: one node's files as collapsible rows, where a file row is
 * also the header of its comparison.
 *
 * A file asks for its comparison only when it comes near the viewport, and a
 * shared queue keeps a few requests in flight; a file that scrolls away before
 * its turn never reaches the Host. Until its comparison arrives the file holds
 * an estimated height, so the scroll height settles early. The group row and
 * the expanded file row stick above the body they belong to, so the reader
 * always knows which group and file own the next hunk.
 *
 * Keyboard and scroll share one cursor over a single vertical list: tree rows
 * and the hunk headers, lines, and gap rows of open comparisons. Up/down or
 * `j`/`k` move one stop; Shift with them, `J`/`K`, or the paging keys move
 * almost a page; brackets jump between hunk headers and braces move rows. The
 * wheel and trackpad leave the cursor where it is until the scroll would take
 * it out of view, then move it to the nearest edge; a setting keeps it put
 * instead. `v` holds one end of a line range while the cursor moves the other.
 *
 * What changes while the tree scrolls or the cursor moves is kept outside the
 * tree's state (see `marks.ts`), so that only the rows concerned render.
 */

import { forwardRef, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ButtonHTMLAttributes, CSSProperties, FocusEvent as ReactFocusEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject, ReactNode,
} from 'react'
import type { Translate } from '../translate.js'
import type { Api, DiffTarget, StageRequest } from '../api.js'
import { FileDiff, isValidDiff, MAX_RENDERED_LINES } from '../diff/FileDiff.js'
import type {
  ContextBlock, DiffContext, DiffSide, HunkHandler, InteractionChange, LineCommands, LineDirection, LineRangeChange, LineRangeEvent,
  RegisterHunks, RegisterLines, RegisterSelectionClear, RowSpan, SpanSide, StageLines, StageMeta, StageSource, VcsFileDiff, VcsTextDiff,
} from '../diff/FileDiff.js'
import { diffGaps, expandRange, knownLineCount, lastHunkLine, rangeLines, sameContent, textLines, wholeFileRanges } from '../diff/context.js'
import type { Gap, LineRange } from '../diff/context.js'
import type { DiffStyle } from '../diff/inline.js'
import { mergeDiffs } from '../diff/merge.js'
import { Tooltip } from '../primitives.js'
import { formatPlural, lineCounts, splitPath, statusKey } from '../format.js'
import {
  BACK, changeStep, DOWN, findAncestor, FORWARD, hasAttr, hasClass, isDiscreteActionButton, isEditableTarget,
  isNavigationStop, isOverlayOrMenuTarget, movement, pageStep, rowStep, unmodified, UP,
} from '../keys.js'
import type { ElementLike } from '../keys.js'
import { CheckIcon, Chevron, CopyIcon, EditIcon, IconButton, LineStat, PinIcon, UntrackedStat, WholeFileIcon } from '../ui.jsx'
import { Bar, barWidth } from '../skeleton.jsx'
import {
  DIFF_CACHE_LIMIT, MAX_PARALLEL, changedLines, diffCacheKey, diffTargets, estimateHeight, isFolded, rememberLru, rowAt, wholeStreamLimits,
} from './detail.js'
import type { FoldReason } from './detail.js'
import { adoptComparison, keepsActiveFiles } from './comparison.js'
import { cachedContent, canFillGaps, contentKey, contentTarget, isFileContent, rememberContent } from './content.js'
import type { ContentFetch, ContentFetchResult } from './content.js'
import type { ComparisonAnswer } from './comparison.js'
import { createQueue } from './queue.js'
import type { RequestQueue } from './queue.js'
import { StageAction } from './StageAction.js'
import { StageCheckbox } from './StageCheckbox.js'
import { FileStageMenu } from './FileStageMenu.jsx'
import { FileText } from './FileText.jsx'
import type { ChangeSource } from './FileText.jsx'
import { followKey } from './follow.js'
import { createRowPointer, createRowSet, EVERY_ROW, useRowMark } from './marks.js'
import type { RowMark } from './marks.js'
import { ReadingToggle } from './ReadingToggle.jsx'
import type { FileVersion } from './browse.js'
import { counterpartKey, isStageable, mergedStageState, STAGE, stageFiles, UNSTAGE } from './stage.js'
import type { StageDirection } from './stage.js'
import { rowBodyId } from './tree.js'
import type { DirRow, FileEntry, FileRow, GroupRow, LoadingRow, NavRow, TreeRow } from './tree.js'
import type { ReadingAnchor } from '../state.js'
import { EDIT_MAX_BYTES } from '../../core/edit.js'

/** Distance beyond the viewport at which a file starts loading. */
const PRELOAD_MARGIN = '800px 0px'

/** Height of one tree row and of one expanded file header, in CSS pixels. */
const ROW_HEIGHT = 28

/** A ready comparison. Line-staging metadata only rides a text comparison. */
export type ReadyDiff = VcsFileDiff & Partial<Pick<VcsTextDiff, 'lineStaging' | 'fingerprint'>>

/** One answer the queue gives for one comparison target. */
export type DiffFetchResult =
  | { status: 'ready'; diff: ReadyDiff }
  | { status: 'missing' | 'error'; diff: null }

/**
 * Ask for one target's comparison; the returned canceller drops it from the
 * queue. `fresh` skips the cached answer and replaces it.
 */
export type DiffFetch = (
  target: DiffTarget,
  answerRevision: number,
  worktreeRevision: number | undefined,
  onAnswer: (result: DiffFetchResult) => void,
  fresh?: boolean,
) => (() => void) | undefined

/** The identity of one comparison request; adopted into the next answer. */
export interface DiffComparison {
  load: DiffFetch
  repo: string
  revision: number
  worktreeRevision: number | undefined
  targetsKey: string
  attempt: number
}

/** One source's settled comparison, with the target it was asked for. */
export type DiffAnswerResult =
  | { target: string; source: DiffTarget; status: 'ready'; diff: ReadyDiff }
  | { target: string; source: DiffTarget; status: 'missing' | 'error'; diff: null }

/** One complete answer for every source of a file. */
export type DiffAnswer = ComparisonAnswer<DiffComparison, DiffAnswerResult>

/** Run one staging write; resolves whether the write was accepted. */
export type ChangeStage = (target: StageRequest, meta?: StageMeta) => Promise<boolean>

/** Run one staging write from a file's comparison. */
type FileStage = (fileKey: string, target: StageRequest, meta?: StageMeta) => Promise<boolean>

/** How one row expands or collapses. */
export interface RowExpansion {
  collapsed: Record<string, boolean>
  dirs: Record<string, boolean>
}

/** Bulk fold direction the toolbar asks for. */
export type BulkFoldMode = 'collapse' | 'expand'

/**
 * The DOM stop a refresh restores focus to: the row, a hunk header, the hunk
 * of a pointer line write, or the line stop a keyboard line write started at.
 */
type RestoreTo = 'row' | 'hunk' | 'line' | 'stop'

/** A keyboard line write: the stop it started at, the direction it wrote, and the comparison it read. */
interface LineWrite {
  stop: number
  direction: LineDirection
  diff: object
}

/** Where a staging write left the cursor, restored after the refresh. */
interface StageSourceState {
  key: string
  alternate: string | undefined
  hunk: number
  restoreTo: RestoreTo
  line?: LineWrite | undefined
}

/** The tree rows one render showed, kept until an interaction can end. */
interface DisplayedTree {
  rows: readonly TreeRow[]
  rowExpansion: RowExpansion
  revision: number
  api: Api
  repo: string
  before: ReactNode
}

/** Where the next render restores the reading position. */
interface RefreshedAnchor {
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
 * The cursor stop: one tree row and, inside an open file, one diff stop (a
 * hunk header, a line, or a gap row), counted from the top of the file's comparison.
 */
interface Cursor {
  row: number
  stop: number
}

/** What one keyboard stop inside a comparison is. */
type DiffStopKind = 'hunk' | 'line' | 'gap'

/** One keyboard stop inside a comparison. */
interface DiffStop {
  top: number
  element: HTMLElement
  kind: DiffStopKind
}

/**
 * How a move places its target: `reveal` scrolls only when the target is out
 * of view, `align` puts it right below the sticky heads.
 */
type Placement = 'reveal' | 'align'

/**
 * The line range of `v` mode: the file, the stop it started at, and the cells
 * it covers. The cursor stop is its moving end.
 */
interface RangeMode {
  key: string
  anchor: number
  side: SpanSide
}

/**
 * A keyboard line write waiting for its file's next comparison to put the
 * cursor back; it moves once a comparison other than the one written draws.
 */
interface PendingLineFocus extends LineWrite {
  key: string
  focus: boolean
  until: number
}

/** What one row's staging controls would write, or why they cannot. */
export interface RowStaging {
  merged: boolean
  mixed?: boolean
  conflict?: boolean
  state?: boolean | 'mixed'
  label: string
  unstaging: boolean
  stage?: () => Promise<boolean>
  unstage?: () => Promise<boolean>
  stagedWrite?: () => Promise<boolean>
  primaryWrite?: () => Promise<boolean>
  disabled: boolean
}

/** A React key event; React omits the native `isComposing` flag the handler reads. */
interface KeyEvent extends ReactKeyboardEvent<HTMLElement> {
  isComposing?: boolean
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
  /**
   * The path being read and the new-side line at the reading position, for
   * the other reading to open at; a directory's path ends in `/`.
   */
  readingLine(): { path: string, line: number | null } | null
  /** Turn the file under the cursor between its diff and its source, keeping the line; false when it has no source. */
  toggleReading(): boolean
  /** Run a change of the rows, keeping the cursor row where it is on screen. */
  preserveRow(callback: () => void): void
  /** Put the cursor on one row and focus it, once the row is drawn. */
  focusRow(key: string): void
  /** The file row under the cursor, or null on a group or directory row. */
  cursorFile(): FileRow | null
  /**
   * The new-side line being read in one path's cards: the cursor's line when
   * it is on one of them, else the first line below the sticky heads of a
   * card in view; null when the reader is elsewhere.
   */
  followLine(path: string): number | null
}

/** Undefined waits for the version comparison. Null names just the card. */
interface CardTarget {
  key: string
  line: number | null | undefined
}

/** A line names its new side, and a folded gap names its first hidden line. */
function stopLine(element: HTMLElement | undefined): number | null {
  if (element === undefined) return null
  const number = Number(element.getAttribute('data-diff-new') ?? element.getAttribute('data-gap-start'))
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

/**
 * One drawn line of a comparison, to find again after the lines around it
 * change. A line that stays drawn keeps its element; a deletion that merges
 * into its rewritten line keeps its old number, and an expanded line or a gap
 * row keeps its new one.
 */
interface HeldLine {
  element: HTMLElement
  /** The old-side number of a deletion. */
  old: string | null
  line: number | null
}

function holdLine(element: HTMLElement): HeldLine {
  return { element, old: element.getAttribute('data-diff-old'), line: stopLine(element) }
}

/** The element that draws a held line now, among one comparison's lines and gap rows. */
function findHeldLine(held: HeldLine, body: HTMLElement): HTMLElement | null {
  if (held.element.isConnected) return held.element
  if (held.line === null) return held.old === null ? null : body.querySelector<HTMLElement>(`[data-diff-old="${held.old}"]`)
  const line = held.line
  return body.querySelector<HTMLElement>(`[data-diff-new="${line}"]`)
    ?? [...body.querySelectorAll<HTMLElement>('[data-diff-gap]')].find(gap => (
      Number(gap.getAttribute('data-gap-start')) <= line && line <= Number(gap.getAttribute('data-gap-end'))))
    ?? null
}

/** How long a path search can wait for the row's directory listing. */
const REVEAL_WAIT_MS = 4000

/** The diff line under the reading position, held across a change of the lines around it. */
interface LineAnchor {
  /** The line that holds the view, absent when no line is on screen. */
  reading?: { key: string, held: HeldLine, screenTop: number }
  /** The line the cursor is on, absent when it is on a row. */
  cursor?: { key: string, held: HeldLine }
}

/** A failed request's readable fields: the DOM abort name and the Host code. */
interface RequestFailure {
  name?: string
  code?: string
}

/**
 * Read one `data-` attribute. The DOM types an observer target and the active
 * element as `Element`, which does not declare `dataset`; the fake DOM used by
 * tests exposes the same dataset fields.
 */
function dataValue(element: unknown, name: string): string | undefined {
  if (element === null || typeof element !== 'object') return undefined
  const dataset = (element as { dataset?: Record<string, string | undefined> }).dataset
  return dataset?.[name]
}

/** The identity of one comparison request. */
function targetKey(target: DiffTarget): string {
  return JSON.stringify([target.scope, target.path, target.oldPath, target.rev])
}

/** Return an existing cached map value, or insert and return `create()`. */
function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key)
  if (value === undefined) {
    value = create()
    map.set(key, value)
  }
  return value
}

/** Stable per-key DOM ref binders backed by one element map. */
function useElementMapRef<K, E extends HTMLElement>(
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

/** The localized reason a folded file gives when the folding budget kept it closed. */
function foldedText(reason: FoldReason, entry: FileEntry, t: Translate, locale: string | undefined): string {
  if (reason === 'large') return formatPlural(t, 'stream.foldedLarge', changedLines(entry), locale)
  return t('stream.foldedBudget')
}

/**
 * Keys a reading position may fall back to when its exact row is not rendered,
 * from the row itself up to its group row.
 */
function ancestorKeys(key: string): string[] {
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

/** What one diff stop element is: a hunk header, a gap row, or a line. */
function stopKind(element: unknown): DiffStopKind {
  if (hasAttr(element, 'data-diff-hunk-header')) return 'hunk'
  if (hasAttr(element, 'data-diff-gap')) return 'gap'
  return 'line'
}

/**
 * Scroll the least that shows a span of the tree below its sticky heads; a
 * span taller than the view keeps its top in view.
 */
function revealSpan(root: HTMLElement, top: number, height: number, stickyBottom: number): void {
  const viewTop = root.scrollTop + stickyBottom
  const viewBottom = root.scrollTop + root.clientHeight
  if (top < viewTop) root.scrollTop = Math.max(0, top - stickyBottom)
  else if (top + height > viewBottom) root.scrollTop = Math.max(0, Math.min(top - stickyBottom, top + height - root.clientHeight))
}

/** How long a keyboard line write waits for its file's next comparison to move the cursor. */
const LINE_FOCUS_WAIT_MS = 4000

/** Modifier keys pressed on their own, which start a shortcut rather than act. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'])

/** Named keys `v` mode holds back, since they would fold or leave the file and lose the range. */
const RANGE_INERT_KEYS = new Set(['Enter', 'ArrowLeft', 'ArrowRight'])

/** How far a range end moves: a line, to a hunk edge, almost a page, or to the comparison's end. */
type RangeStride = 'line' | 'hunk' | 'page' | 'end'

/** Props of one file's comparison body. */
interface FileBodyProps {
  fileKey: string
  group: string
  entry: FileEntry
  repo: string
  rev: string | null
  nearFiles: RowMark
  folded: boolean
  foldReason: FoldReason | undefined
  request: DiffFetch
  revision: number
  backgroundDiffRevision: number | undefined
  split: boolean
  wrap: boolean
  diffStyle: DiffStyle
  onStage: FileStage | undefined
  stageDisabled: boolean
  onRegisterHunks: ((fileKey: string, handlers: (HunkHandler | null)[]) => void) | undefined
  onRegisterSelectionClear: ((fileKey: string, clear: (() => boolean) | null) => void) | undefined
  /** Report the line commands of the file's comparisons, in source order. */
  onRegisterLines: ((fileKey: string, commands: LineCommands[]) => void) | undefined
  onLineRange: ((fileKey: string, event: LineRangeEvent) => void) | undefined
  onInteractionChange: ((fileKey: string, interacting: boolean) => void) | undefined
  interacting: boolean
  /** Read the full texts that fill gaps; absent when the repository cannot. */
  requestContent: ContentFetch | undefined
  /** The unchanged lines this file expanded. */
  contextRanges: readonly LineRange[] | undefined
  onSetContext: ((fileKey: string, ranges: LineRange[]) => void) | undefined
  /** Whether this file shows every gap its line cap allows. */
  whole: boolean
  /** Whether the file asked to be read whole but the node's line budget kept it to its changes. */
  wholeLimited: boolean
  /** Report the context lines a whole-file reading adds, or null when this file cannot be read whole. */
  onReportWhole: ((fileKey: string, lines: number | null) => void) | undefined
  onRendered?: () => void
  t: Translate
  locale: string | undefined
}

/** One file's full text as one answer gave it. */
interface ContentAnswer {
  key: string
  result: ContentFetchResult
}

/** Ranges of a file that expanded nothing. */
const NO_CONTEXT: readonly LineRange[] = Object.freeze([])

/** Why one full-text answer cannot fill a comparison's gaps, or undefined when it can. */
function contentBlock(result: ContentFetchResult, diff: VcsTextDiff & { newOid: string }): ContextBlock | undefined {
  if (result.status === 'error') return 'error'
  const { content } = result
  if (content.kind === 'binary') return 'binary'
  if (content.kind === 'oversized') return 'oversized'
  if (content.kind !== 'text') return 'changed'
  if (content.conflict === true) return 'conflict'
  if (!sameContent(diff.newOid, content.oid) || content.lines < lastHunkLine(diff.hunks)) return 'changed'
  return undefined
}

/**
 * One file's comparison, or the reason it is folded.
 *
 * The comparison is requested when the file is both unfolded and near the
 * viewport. A placeholder holds the estimated height until then, so rows below
 * do not jump when the answer arrives.
 */
const FileBody = memo(function FileBody({
  fileKey, group, entry, repo, rev, nearFiles, folded, foldReason, request, revision, backgroundDiffRevision,
  split, wrap, diffStyle, onStage, stageDisabled, onRegisterHunks, onRegisterSelectionClear, onRegisterLines, onLineRange, onInteractionChange,
  interacting, requestContent, contextRanges = NO_CONTEXT, onSetContext, whole, wholeLimited, onReportWhole, onRendered, t, locale,
}: FileBodyProps) {
  const near = useRowMark(nearFiles, fileKey)
  const [shown, setShown] = useState<DiffAnswer | null>(null)
  const [content, setContent] = useState<ContentAnswer | null>(null)
  const [contentAttempt, setContentAttempt] = useState(0)
  // The diff attempt that re-reads the comparison after its full text disagreed with it.
  const [reread, setReread] = useState<number | null>(null)
  const [loaded, setLoaded] = useState<DiffAnswer | null>(null)
  const [attempt, setAttempt] = useState(0)
  const targets = diffTargets(group, entry, rev)
  const targetsKey = targets.map(targetKey).join('\0')
  // A Jujutsu working copy uses commit targets. New snapshots have new SHAs,
  // so these cache entries can be shared with the immutable commit details.
  const worktreeRevision = rev === null ? backgroundDiffRevision : undefined
  const comparison = useMemo(() => ({ load: request, repo, revision, worktreeRevision, targetsKey, attempt }),
    [request, repo, revision, worktreeRevision, targetsKey, attempt])
  const answer = shown?.request.repo === repo ? shown : null
  const targetChanged = answer !== null && answer.request.targetsKey !== targetsKey
  const backgroundUpdate = answer !== null && answer.request.load === request && answer.request.revision === revision && (
    answer.request.worktreeRevision !== worktreeRevision
    || (rev !== null && backgroundDiffRevision !== undefined && targetChanged)
  )
  const selectionTargets = backgroundUpdate ? answer.request.targetsKey : targetsKey
  const selectionScope = useMemo(() => ({ request, revision, selectionTargets }), [request, revision, selectionTargets])
  const hunksBySourceRef = useRef(new Map<number, (HunkHandler | null)[]>())
  const clearBySourceRef = useRef(new Map<number, () => boolean>())
  const linesBySourceRef = useRef(new Map<number, LineCommands>())

  const publishHunks = useCallback(() => {
    if (onRegisterHunks === undefined) return
    const combinedList: (HunkHandler | null)[] = []
    const keys = [...hunksBySourceRef.current.keys()].sort((a, b) => a - b)
    for (const key of keys) combinedList.push(...(hunksBySourceRef.current.get(key) ?? []))
    onRegisterHunks(fileKey, combinedList)
  }, [fileKey, onRegisterHunks])

  const registerSourceHunks = useMemo(() => {
    const cache = new Map<number, RegisterHunks>()
    return (sourceIndex: number): RegisterHunks => getOrCreate(cache, sourceIndex, () => handlers => {
      if (handlers.length === 0) hunksBySourceRef.current.delete(sourceIndex)
      else hunksBySourceRef.current.set(sourceIndex, handlers)
      publishHunks()
    })
  }, [publishHunks])

  const registerSourceClear = useMemo(() => {
    const cache = new Map<number, RegisterSelectionClear>()
    return (sourceIndex: number): RegisterSelectionClear => getOrCreate(cache, sourceIndex, () => clearer => {
      if (clearer === null) clearBySourceRef.current.delete(sourceIndex)
      else clearBySourceRef.current.set(sourceIndex, clearer)
      if (onRegisterSelectionClear === undefined) return
      if (clearBySourceRef.current.size === 0) {
        onRegisterSelectionClear(fileKey, null)
      } else {
        onRegisterSelectionClear(fileKey, () => {
          let cleared = false
          for (const clear of clearBySourceRef.current.values()) {
            if (clear()) cleared = true
          }
          return cleared
        })
      }
    })
  }, [fileKey, onRegisterSelectionClear])

  const registerSourceLines = useMemo(() => {
    const cache = new Map<number, RegisterLines>()
    return (sourceIndex: number): RegisterLines => getOrCreate(cache, sourceIndex, () => commands => {
      if (commands === null) linesBySourceRef.current.delete(sourceIndex)
      else linesBySourceRef.current.set(sourceIndex, commands)
      const ordered = [...linesBySourceRef.current].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry)
      onRegisterLines?.(fileKey, ordered)
    })
  }, [fileKey, onRegisterLines])

  const reportLineRange = useMemo<LineRangeChange | undefined>(
    () => (onLineRange === undefined ? undefined : event => { onLineRange(fileKey, event) }),
    [fileKey, onLineRange],
  )

  const reportSourceInteraction = useMemo<(sourceIndex: number) => InteractionChange | undefined>(() => {
    if (onInteractionChange === undefined) return () => undefined
    const active = new Set<number>()
    const callbacks = new Map<number, InteractionChange>()
    return (sourceIndex: number): InteractionChange => getOrCreate(callbacks, sourceIndex, () => interacting => {
      if (interacting) active.add(sourceIndex)
      else active.delete(sourceIndex)
      onInteractionChange(fileKey, active.size > 0)
    })
  }, [fileKey, onInteractionChange])

  useLayoutEffect(() => {
    if (!folded) return undefined
    hunksBySourceRef.current.clear()
    clearBySourceRef.current.clear()
    linesBySourceRef.current.clear()
    onRegisterHunks?.(fileKey, [])
    onRegisterSelectionClear?.(fileKey, null)
    onRegisterLines?.(fileKey, [])
    return undefined
  }, [fileKey, folded, onRegisterHunks, onRegisterLines, onRegisterSelectionClear])

  useLayoutEffect(() => () => {
    hunksBySourceRef.current.clear()
    clearBySourceRef.current.clear()
    linesBySourceRef.current.clear()
    onRegisterHunks?.(fileKey, [])
    onRegisterSelectionClear?.(fileKey, null)
    onRegisterLines?.(fileKey, [])
  }, [fileKey, onRegisterHunks, onRegisterLines, onRegisterSelectionClear])

  useEffect(() => {
    if (folded || !near || loaded?.request === comparison) return undefined
    // Settle both sources together so a merged file cannot mix revisions.
    const results = new Map<string, DiffAnswerResult>()
    const fresh = reread === attempt
    const cancel = targets.map(target => request(target, revision, worktreeRevision, result => {
      results.set(target.scope, { ...result, target: targetKey(target), source: target })
      if (results.size === targets.length) {
        setLoaded({ results: targets.map(source => results.get(source.scope)!), request: comparison })
      }
    }, fresh))
    return () => { for (const stop of cancel) stop?.() }
    // `comparison` keys both `targets` and `loaded`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folded, near, comparison])

  useLayoutEffect(() => {
    const next = adoptComparison(shown, loaded, comparison, backgroundUpdate && interacting)
    if (next !== shown) setShown(next)
  }, [shown, loaded, comparison, backgroundUpdate, interacting])

  const results = answer?.results ?? []
  const combined = useMemo(() => {
    const [staged, unstaged] = results
    if (group !== 'merged' || staged?.diff?.kind !== 'text' || unstaged?.diff?.kind !== 'text'
      || staged.diff.indexOid === undefined || staged.diff.indexOid !== unstaged.diff.indexOid
      || staged.diff.hunks.length === 0 || unstaged.diff.hunks.length === 0 || staged.diff.coarse || unstaged.diff.coarse) return null
    // The combined comparison ends at the working tree, as the unstaged one does.
    const diff = { ...mergeDiffs(staged.diff, unstaged.diff), newOid: unstaged.diff.newOid }
    const length = diff.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
    return length <= MAX_RENDERED_LINES ? diff : null
  }, [results, group])

  // The one comparison whose gaps a full text fills: the combined one, or a
  // file's only source. Separate staged and unstaged comparisons keep their gaps.
  const single = combined === null && results.length === 1 && results[0].status === 'ready' ? results[0] : null
  const fillable = combined ?? single?.diff ?? null
  const fillSource = combined !== null ? results[1]?.source : single?.source
  const fillTarget = requestContent === undefined || fillSource === undefined || !canFillGaps(fillable)
    ? null
    : contentTarget(fillSource)
  const conflicted = entry.conflict === true || entry.status === 'U'
  const fillOid = canFillGaps(fillable) ? fillable.newOid : ''
  // Hunks that reach both ends of the file leave nothing for a full text to fill.
  const known = canFillGaps(fillable) ? knownLineCount(fillable.hunks) : undefined
  const hasGaps = canFillGaps(fillable) && (known === undefined || diffGaps(fillable.hunks, known).length > 0)
  const readable = fillTarget !== null
  const fillKey = fillTarget === null || conflicted || !hasGaps ? null : contentKey(repo, fillTarget, fillOid)
  const currentContent = content !== null && content.key === fillKey ? content : null

  useEffect(() => {
    if (folded || !near || fillKey === null || fillTarget === null || requestContent === undefined) return undefined
    if (content?.key === fillKey && content.result.status === 'ready' && contentAttempt === 0) return undefined
    return requestContent(fillTarget, fillOid, result => { setContent({ key: fillKey, result }) })
    // `fillKey` names the target and the object id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folded, near, fillKey, contentAttempt, requestContent])

  // A full text that disagrees with its comparison means the file changed
  // between the two reads. Read the comparison once more, bypassing its cache;
  // only a second disagreement says the file changed.
  const block = currentContent !== null && canFillGaps(fillable) ? contentBlock(currentContent.result, fillable) : undefined
  const mismatch = block === 'changed'
  const matched = currentContent !== null && block === undefined
  const rereading = reread !== null && (answer?.request.attempt ?? attempt) < reread
  useEffect(() => {
    if (matched && reread !== null) setReread(null)
    if (!mismatch || reread !== null) return
    const next = attempt + 1
    setReread(next)
    setAttempt(next)
    setContentAttempt(value => value + 1)
  }, [attempt, matched, mismatch, reread])

  const fullLines = useMemo(() => {
    if (currentContent === null || block !== undefined) return null
    const { result } = currentContent
    return result.status === 'ready' && result.content.kind === 'text' ? textLines(result.content.text) : null
  }, [block, currentContent])

  const diffContext = useMemo((): DiffContext | undefined => {
    if (!canFillGaps(fillable) || !hasGaps || !readable || onSetContext === undefined) return undefined
    const onExpand = (range: LineRange, gaps: readonly Gap[]) => {
      onSetContext(fileKey, expandRange(contextRanges, gaps, range))
    }
    const shared = { ranges: contextRanges, onExpand, whole, limited: wholeLimited ? 'stream' as const : undefined }
    if (conflicted) return { ...shared, lines: null, total: undefined, blocked: 'conflict' }
    if (currentContent === null || rereading) return { ...shared, lines: null, total: undefined }
    if (fullLines === null) {
      return {
        ...shared, lines: null, total: undefined, blocked: contentBlock(currentContent.result, fillable) ?? 'error',
        onRetry: () => { setContentAttempt(value => value + 1) },
      }
    }
    return { ...shared, lines: fullLines, total: fullLines.length }
  }, [conflicted, contextRanges, currentContent, fileKey, fillable, fullLines, hasGaps, onSetContext, readable, rereading,
    whole, wholeLimited])

  // What a whole-file reading of this file would add, which the node's line
  // budget counts. Middle gaps are known from the hunks alone; the gap after
  // the last hunk counts once the full text gives the line count.
  const wholeLines = useMemo(() => {
    if (diffContext === undefined || diffContext.blocked !== undefined || !canFillGaps(fillable)) return null
    const hunkLines = fillable.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
    if (hunkLines >= MAX_RENDERED_LINES) return null
    const gaps = diffGaps(fillable.hunks, fullLines?.length ?? known)
    return rangeLines(wholeFileRanges(gaps, contextRanges, MAX_RENDERED_LINES - hunkLines).ranges)
  }, [contextRanges, diffContext, fillable, fullLines, known])
  useEffect(() => { onReportWhole?.(fileKey, folded ? null : wholeLines) }, [fileKey, folded, onReportWhole, wholeLines])
  useEffect(() => () => { onReportWhole?.(fileKey, null) }, [fileKey, onReportWhole])

  // The trailing gap is known only after the optional full text has arrived.
  const drawn = !folded && answer !== null && (diffContext === undefined || diffContext.lines !== null || diffContext.blocked !== undefined)
  useLayoutEffect(() => { if (drawn) onRendered?.() }, [drawn, onRendered])

  // Separate staged and unstaged comparisons share one row and its expanded
  // ranges, but number their new sides differently; their gaps say so.
  const separateContext = useMemo((): DiffContext | undefined => (
    combined !== null || requestContent === undefined || onSetContext === undefined || results.length < 2
      ? undefined
      : { lines: null, total: undefined, ranges: NO_CONTEXT, blocked: 'separate', onExpand: () => undefined }
  ), [combined, onSetContext, requestContent, results.length])

  if (folded) {
    if (foldReason === undefined) return null
    return <p className="vcs-tree-folded">{foldedText(foldReason, entry, t, locale)}</p>
  }
  if (answer === null) {
    // A card far from the viewport waits for nothing yet, and its outline would keep pulsing out of sight.
    return (
      <div className="vcs-tree-placeholder" style={{ height: `${estimateHeight(entry)}px` }}>
        {near
          ? <FileDiff state="loading" split={split} wrap={wrap} diffStyle={diffStyle} retry={() => undefined} t={t} locale={locale} />
          : null}
      </div>
    )
  }
  const busy = stageDisabled || answer.request.load !== request || answer.request.revision !== revision
    || (targetChanged && !backgroundUpdate)
  const retry = () => { setAttempt(value => value + 1) }
  const stageLines = (target: DiffTarget): StageLines | undefined => onStage === undefined
    ? undefined
    : (fingerprint, lines, meta) => onStage(fileKey, { ...target, fingerprint, lines }, meta)
  if (combined !== null) {
    const stageSources: Partial<Record<DiffSide, StageSource>> = Object.fromEntries(results.map(({ source, diff }) => [source.scope, {
      fingerprint: diff!.lineStaging === true ? diff!.fingerprint : undefined,
      onStageLines: stageLines(source),
    }]))
    return <FileDiff state={combined} split={split} wrap={wrap} diffStyle={diffStyle} retry={retry} stageSources={stageSources}
      stageDisabled={busy} showStageState={true} selectionScope={selectionScope} context={diffContext}
      onRegisterHunks={registerSourceHunks(0)} onRegisterSelectionClear={registerSourceClear(0)}
      onRegisterLines={registerSourceLines(0)} onLineRange={reportLineRange}
      onInteractionChange={reportSourceInteraction(0)} t={t} locale={locale} />
  }
  const renderDiff = ({ status, diff, source }: DiffAnswerResult, sourceIndex: number) => (
    <FileDiff
      state={status === 'ready' ? diff : status}
      split={split}
      wrap={wrap}
      diffStyle={diffStyle}
      retry={retry}
      onStageLines={stageLines(source)}
      // Read-only scopes reach here too; FileDiff only reads the scope as a
      // staging side when line staging is enabled.
      stageScope={source.scope as DiffSide}
      stageDisabled={busy}
      showStageState={group === 'merged'}
      selectionScope={selectionScope}
      onRegisterHunks={registerSourceHunks(sourceIndex)}
      onRegisterSelectionClear={registerSourceClear(sourceIndex)}
      onRegisterLines={registerSourceLines(sourceIndex)}
      onLineRange={reportLineRange}
      onInteractionChange={reportSourceInteraction(sourceIndex)}
      context={results.length === 1 ? diffContext : canFillGaps(diff) ? separateContext : undefined}
      t={t}
      locale={locale}
    />
  )
  if (results.length === 1) return renderDiff(results[0], 0)
  return results.map((result, sourceIndex) => (
    <div className="vcs-diff-source" key={result.source.scope}>
      <div className="vcs-diff-source-label">{t(result.source.scope === 'staged' ? 'changes.staged' : 'changes.unstaged')}</div>
      {renderDiff(result, sourceIndex)}
    </div>
  ))
})

/** Draws part of a card only while the card's row carries a mark, or for as long as `always` holds. */
function WhileMarked({ mark, rowKey, always = false, children }: { mark: RowMark; rowKey: string; always?: boolean; children: ReactNode }) {
  const marked = useRowMark(mark, rowKey)
  return always || marked ? children : null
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

/** What a changed file's card reads in source: the node's version and the paths that read so. */
export interface TreeSource {
  version: FileVersion
  /** Changes when a working tree changes, so a source is read again. */
  freshness: string
  targets: (entry: FileEntry) => readonly DiffTarget[]
  changes: ChangeSource
  paths: ReadonlySet<string>
  onSet: (path: string, source: boolean) => void
}

/** Whether a file has a text at the node's version to read: a deleted file has none. */
function hasSource(entry: FileEntry): boolean {
  return entry.status !== 'D' && entry.directory !== true
}

/** Open one file for a quick edit at the line being read; `restore` takes focus back to its card. */
export type EditFile = (path: string, line: number | null, restore: () => void) => void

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
  /** Whether files show their whole text by default. */
  wholeFile?: boolean
  /** Files whose explicit choice overrides {@link wholeFile}, by row key. */
  wholeFiles?: Record<string, boolean>
  onSetFileWhole?: (key: string, whole: boolean) => void
  /**
   * Where a changed file's source is read: the node's version, the
   * comparisons that mark its lines, and the paths that read as source.
   */
  source?: TreeSource
  /** The path followed along the timeline, whose cards are open on every node. */
  followed?: string | null
  followTarget?: CardTarget | null
  restoredLine?: number | null
  onArrived?: () => void
  /** Follow a file, or stop following it; absent where the panel offers no following. */
  onFollow?: (row: FileRow) => void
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
  /** Edit a file shown from disk; absent where files are read-only. */
  onEditFile?: EditFile
  partiallyStaged?: ReadonlySet<string>
  stageDisabled: boolean
  onInteractionChange?: (interacting: boolean) => void
  t: Translate
  locale?: string
}

/** Render the change tree of one node. */
export function ChangeTree({
  api, repo, rev, rows: nextRows, rowExpansion, budget, folds, context, onSetContext, canReadContent = false,
  wholeFile = false, wholeFiles, onSetFileWhole, source, followed = null, onFollow,
  followTarget = null, restoredLine = null, onArrived, split, wrap, diffStyle, cursorInView = true, revision, backgroundDiffRevision,
  cache, initialAnchor = null, onReading, onToggleRow, onBulkFold, onLeave, control, before = null, onStage, onEditFile,
  partiallyStaged, stageDisabled, onInteractionChange, t, locale,
}: ChangeTreeProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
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
  const [sectionEls, bindSection] = useElementMapRef<string, HTMLElement>((previous, next) => {
    if (previous !== undefined) observerRef.current?.unobserve(previous)
    if (next !== null) observerRef.current?.observe(next)
  })
  const frameRef = useRef(0)
  const pendingPreserve = useRef<{ key: string; screenTop: number } | null>(null)
  const pendingLine = useRef<LineAnchor | null>(null)
  const pendingAlign = useRef<{ key: string; alignment: number } | null>(null)
  const refreshAnchor = useRef<RefreshedAnchor | null>(null)
  const pendingHunkFocusRef = useRef<{ key: string; hunk: number } | null>(null)
  const stageSource = useRef<StageSourceState | null>(null)
  const hunkActionsRef = useRef(new Map<string, (HunkHandler | null)[]>())
  const selectionClearersRef = useRef(new Map<string, () => boolean>())
  const restoredRef = useRef(false)
  const lastInputRef = useRef<'scroll' | 'keyboard'>('scroll')
  const queue = useMemo<RequestQueue>(() => createQueue(MAX_PARALLEL), [])
  // Scrolling and the cursor change these marks without rendering the tree.
  const [observedFiles] = useState(() => (typeof IntersectionObserver === 'undefined' ? null : createRowSet()))
  const nearFiles = observedFiles ?? EVERY_ROW
  const [cursorRow] = useState(() => createRowPointer(null))
  const [readingRow] = useState(() => createRowPointer(initialAnchor?.key ?? null))
  const cursorRef = useRef<Cursor>({ row: 0, stop: -1 })
  const pendingStopFocusRef = useRef<{ key: string; stop: number } | null>(null)
  const lineCommandsRef = useRef(new Map<string, LineCommands[]>())
  const rangeRef = useRef<RangeMode | null>(null)
  const lineWriteRef = useRef<(LineWrite & { key: string }) | null>(null)
  const pendingLineFocusRef = useRef<PendingLineFocus | null>(null)

  const navRows = useMemo(() => rows.filter((row): row is NavRow => row.kind !== 'loading'), [rows])
  const grouped = useMemo(() => rows.some(row => row.kind === 'group'), [rows])
  // A working tree that can be staged draws a gutter; merged rows keep it to
  // show their staged state even while writes are unavailable.
  const gutter = onStage !== undefined || rows.some(row => row.group === 'merged')
  const stagingRef = useRef<(row: NavRow) => RowStaging | null>(() => null)
  const navIndexByKey = useMemo(() => {
    const index = new Map<string, number>()
    navRows.forEach((row, at) => index.set(row.key, at))
    return index
  }, [navRows])

  /** Whether one file row is folded under the current rules. */
  const isRowFolded = useCallback((row: { key: string }) => isFolded(row.key, folds), [folds])

  const wholeOf = useCallback((key: string) => wholeFiles?.[key] ?? wholeFile, [wholeFile, wholeFiles])
  // Context lines each open file adds when read whole; absent for files that cannot be. Cards report
  // them as they load, so a card's switch follows its own mark, and the tree renders only when a
  // report changes which files the node's line budget turns back to their changes.
  const wholeExtra = useRef<Record<string, number>>({})
  const [wholeKnown] = useState(() => createRowSet())
  const findLimited = useCallback(() => wholeStreamLimits(
    rows.filter((row): row is FileRow => row.kind === 'file'),
    key => !isFolded(key, folds),
    wholeOf,
    wholeExtra.current,
  ), [folds, rows, wholeOf])
  const [limitChanges, setLimitChanges] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const wholeLimited = useMemo(findLimited, [findLimited, limitChanges])
  const limitsRef = useRef({ findLimited, wholeLimited })
  limitsRef.current = { findLimited, wholeLimited }
  const reportWhole = useCallback((key: string, lines: number | null) => {
    const { [key]: known, ...rest } = wholeExtra.current
    if ((known ?? null) === lines) return
    wholeExtra.current = lines === null ? rest : { ...rest, [key]: lines }
    wholeKnown.set(key, lines !== null)
    const { findLimited: find, wholeLimited: before } = limitsRef.current
    const after = find()
    if (after.size !== before.size || [...after].some(limited => !before.has(limited))) setLimitChanges(count => count + 1)
  }, [wholeKnown])
  const readsSource = useCallback(
    (row: FileRow) => source !== undefined && hasSource(row.entry) && (row.entry.unchanged === true || source.paths.has(row.entry.path)),
    [source],
  )
  // Follow, reading switches, and restoration share one lookup in the final
  // rendered stops. Only the requested card wakes the tree when it is ready.
  const [turnTarget, setTurnTarget] = useState<CardTarget | null>(null)
  const [resume, setResume] = useState(() => {
    if (initialAnchor === null) return null
    const pinned = initialAnchor.key.slice(initialAnchor.key.indexOf('|') + 1) === followed
    // Any expanded file may be taller than its placeholder. Only the followed
    // file also has a saved source line to restore when its body arrives.
    if (!pinned && (initialAnchor.offset === 0 || isRowFolded(initialAnchor))) return null
    return { ...initialAnchor, line: pinned ? restoredLine : null }
  })
  const target = followTarget ?? turnTarget ?? resume
  const [drawnTarget, setDrawnTarget] = useState<CardTarget | null>(null)
  const awaitingBody = resume !== null && target === resume && drawnTarget !== resume
    && navIndexByKey.has(resume.key) && !isRowFolded(resume) ? resume : null
  const onTargetDrawn = useCallback(() => { setDrawnTarget(target) }, [target])
  // A new gesture supersedes a pending reading switch or a slow restore.
  // Otherwise, reopening a card later could still pull the cursor back.
  const cancelPending = turnTarget === null && resume === null ? undefined : () => {
    setTurnTarget(null)
    setResume(null)
  }
  // A source card's head copies the text it shows.
  const [sourceTexts, setSourceTexts] = useState(() => new Map<string, string>())
  const onSourceText = useCallback((key: string, text: string | null) => {
    setSourceTexts(previous => {
      if ((previous.get(key) ?? null) === text) return previous
      const next = new Map(previous)
      if (text === null) next.delete(key)
      else next.set(key, text)
      return next
    })
  }, [])
  const [copied, setCopied] = useState<string | null>(null)
  const copySource = (key: string) => {
    const text = sourceTexts.get(key)
    if (text === undefined || navigator.clipboard?.writeText === undefined) return
    navigator.clipboard.writeText(text).then(() => {
      setCopied(key)
      setTimeout(() => { setCopied(value => (value === key ? null : value)) }, 1600)
    }).catch(() => { setCopied(null) })
  }

  // Folding reasons describe why some files stay closed while diffs are being
  // read; in the collapsed default they would only repeat the file list.
  const someUnfolded = useMemo(
    () => rows.some(row => row.kind === 'file' && !isRowFolded(row)),
    [isRowFolded, rows],
  )

  const setCursorAt = useCallback((row: number, stop = -1) => {
    cursorRef.current = { row, stop }
    cursorRow.move(navRows[row]?.key ?? null)
  }, [cursorRow, navRows])

  /** The top offset of one element inside the scrolling tree, ignoring sticky displacement. */
  const flowTop = useCallback((element: ElementLike | null | undefined): number => {
    const root = scrollRef.current
    if (element === null || element === undefined || root === null) return 0
    // Group and file heads stick while scrolling, shifting their own
    // `offsetTop`; the static container around each head holds its layout
    // position in the tree.
    let node: ElementLike | null | undefined = element
    if (hasClass(node, 'vcs-tree-file-head')) {
      node = findAncestor(node, root, candidate => hasClass(candidate, 'vcs-tree-file')) ?? node
    } else if (hasClass(node, 'vcs-tree-group-head')) {
      node = findAncestor(node, root, candidate => hasClass(candidate, 'vcs-tree-group')) ?? node
    }
    let top = 0
    while (node !== null && node !== undefined && node !== root) {
      top += node.offsetTop ?? 0
      node = node.offsetParent ?? null
    }
    return top
  }, [])

  /** The tree top a row is aligned to, leaving the sticky rows in view. */
  const alignmentTop = useCallback((row: NavRow) => {
    if (!grouped) return 0
    return row.kind === 'group' ? 0 : ROW_HEIGHT
  }, [grouped])

  const cacheRef = useRef(cache)
  cacheRef.current = cache

  /** Ask for one comparison through the cache and the queue; returns a canceller. */
  const request = useCallback<DiffFetch>((target, answerRevision, worktreeRevision, onAnswer, fresh = false) => {
    const requestCache = cacheRef.current
    const key = diffCacheKey(repo, target, answerRevision, worktreeRevision)
    const cached = fresh ? undefined : requestCache.get(key)
    if (cached !== undefined) {
      onAnswer(cached)
      return undefined
    }
    const controller = new AbortController()
    let settled = false
    const cancel = queue.enqueue(() => {
      if (controller.signal.aborted) return Promise.resolve()
      return api.diff(repo, target, controller.signal).then(diff => {
        if (controller.signal.aborted) return
        settled = true
        if (!isValidDiff(diff)) {
          onAnswer({ status: 'error', diff: null })
          return
        }
        const result: DiffFetchResult = { status: 'ready', diff }
        rememberLru(requestCache, key, result, DIFF_CACHE_LIMIT)
        onAnswer(result)
      }, (error: RequestFailure) => {
        if (error?.name === 'AbortError' || controller.signal.aborted) return
        settled = true
        onAnswer({ status: error?.code === 'not-found' ? 'missing' : 'error', diff: null })
      })
    })
    return () => {
      if (settled) return
      cancel()
      controller.abort()
    }
  }, [api, queue, repo])

  /** Ask for one full text through the shared cache and the queue; returns a canceller. */
  const requestContent = useCallback<ContentFetch>((target, newOid, onAnswer) => {
    const key = contentKey(repo, target, newOid)
    const cached = cachedContent(key)
    if (cached !== undefined) {
      onAnswer({ status: 'ready', content: cached })
      return undefined
    }
    const controller = new AbortController()
    let settled = false
    const cancel = queue.enqueue(() => {
      if (controller.signal.aborted) return Promise.resolve()
      return api.file(repo, target, controller.signal).then(content => {
        if (controller.signal.aborted) return
        settled = true
        if (!isFileContent(content)) {
          onAnswer({ status: 'error' })
          return
        }
        rememberContent(key, target, newOid, content)
        onAnswer({ status: 'ready', content })
      }, (error: RequestFailure) => {
        if (error?.name === 'AbortError' || controller.signal.aborted) return
        settled = true
        onAnswer({ status: 'error' })
      })
    })
    return () => {
      if (settled) return
      cancel()
      controller.abort()
    }
  }, [api, queue, repo])

  // The parent's callback may change every render; FileBody keeps one.
  const setContextRef = useRef(onSetContext)
  setContextRef.current = onSetContext
  const setFileContext = useCallback((key: string, ranges: LineRange[]) => { setContextRef.current?.(key, ranges) }, [])

  // Files near the viewport, as the browser reports them.
  useEffect(() => {
    const root = scrollRef.current
    if (root === null || observedFiles === null) return undefined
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
  }, [observedFiles])

  /** The row index of one key, falling back to its nearest rendered ancestor. */
  const indexOfKey = useCallback((key: string | null) => {
    if (key === null) return -1
    for (const candidate of ancestorKeys(key)) {
      const index = navIndexByKey.get(candidate)
      if (index !== undefined) return index
    }
    return -1
  }, [navIndexByKey])

  /** Report the row being read and the offset below its top. */
  const report = useCallback((): ReadingAnchor | undefined => {
    const root = scrollRef.current
    if (root === null) return
    // Switching away again during loading must not save a clamped scrollTop.
    if (awaitingBody !== null) return { key: awaitingBody.key, offset: awaitingBody.offset }
    const tops: number[] = []
    const keys: string[] = []
    for (const row of navRows) {
      const element = rowEls.current.get(row.key)
      if (element === undefined) continue
      keys.push(row.key)
      tops.push(flowTop(element))
    }
    if (keys.length === 0) {
      // While the node is loading, its saved position still belongs to the
      // rows about to arrive. An empty skeleton has no new position to save.
      if (!restoredRef.current) return
      readingRow.move(null)
      onReading(null)
      return
    }
    const offset = root.scrollTop + 1
    if (offset < tops[0]) {
      readingRow.move(null)
      onReading(null)
      return
    }
    const index = rowAt(tops, offset)
    const key = keys[index]
    readingRow.move(key)
    const anchor = { key, offset: Math.max(0, root.scrollTop - tops[index]) }
    onReading(anchor)
    return anchor
  }, [awaitingBody, flowTop, navRows, onReading, readingRow])

  /** Align one row below the sticky rows, but only when it is out of view. */
  const scrollRowIntoView = useCallback((index: number) => {
    const root = scrollRef.current
    const row = navRows[index]
    if (root === null || row === undefined) return
    const element = rowEls.current.get(row.key)
    if (element === undefined) return
    const top = flowTop(element)
    const alignment = alignmentTop(row)
    const viewTop = root.scrollTop + alignment
    const viewBottom = root.scrollTop + root.clientHeight
    if (top < viewTop || top + ROW_HEIGHT > viewBottom) {
      root.scrollTop = Math.max(0, top - alignment)
    }
  }, [alignmentTop, flowTop, navRows])

  /** Focus one row without letting the browser scroll it again. */
  const focusRowElement = useCallback((key: string) => {
    rowEls.current.get(key)?.focus({ preventScroll: true })
  }, [])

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
  }, [split, wrap])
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
  }, [diffStops, flowTop])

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

  const cancelStageRestore = useCallback(() => {
    stageSource.current = null
    pendingHunkFocusRef.current = null
    pendingLineFocusRef.current = null
    if (refreshAnchor.current !== null && refreshAnchor.current.restoreTo !== 'row') {
      refreshAnchor.current = {
        ...refreshAnchor.current,
        hunk: -1,
        restoreTo: 'row',
        line: undefined,
        focused: false,
      }
    }
  }, [])

  const registerHunks = useCallback((fileKey: string, handlers: (HunkHandler | null)[]) => {
    if (handlers.length === 0) hunkActionsRef.current.delete(fileKey)
    else hunkActionsRef.current.set(fileKey, handlers)
    const pending = pendingHunkFocusRef.current
    if (pending === null || pending.key !== fileKey) return
    const index = navIndexByKey.get(fileKey)
    if (index === undefined) return
    const root = scrollRef.current
    const doc = root?.ownerDocument
    const active = doc?.activeElement
    const section = sectionEls.current.get(fileKey)
    const canMoveFocus = active === doc?.body || (section !== undefined && section.contains?.(active ?? null) === true)
    if (!canMoveFocus) {
      pendingHunkFocusRef.current = null
      return
    }
    const stop = handlers.length > 0 ? hunkStop(fileKey, pending.hunk) : -1
    if (stop >= 0) {
      pendingHunkFocusRef.current = null
      setCursorAt(index, stop)
      focusStopElement(fileKey, stop)
    }
  }, [focusStopElement, hunkStop, navIndexByKey, setCursorAt])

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

  /**
   * Keep one file's line commands; a waiting line write moves the cursor once
   * a new comparison draws. A comparison re-registers on every selection
   * change, so an empty list here is not the end of a range: the range checks
   * that its comparison is still drawn before each key instead.
   */
  const registerLines = useCallback((fileKey: string, list: LineCommands[]) => {
    if (list.length === 0) lineCommandsRef.current.delete(fileKey)
    else lineCommandsRef.current.set(fileKey, list)
    const pending = pendingLineFocusRef.current
    if (pending === null || pending.key !== fileKey) return
    if (Date.now() > pending.until) {
      pendingLineFocusRef.current = null
      return
    }
    if (!list.some(commands => commands.diff !== pending.diff)) return
    pendingLineFocusRef.current = null
    placeLineCursorRef.current(pending)
  }, [])

  /**
   * A pointer range drawn in the number column enters `v` mode with the row it
   * pressed as the anchor and the row it reached as the cursor; the end of a
   * selection ends the mode.
   */
  const lineRangeRef = useRef<(key: string, event: LineRangeEvent) => void>(() => undefined)
  const onLineRange = useCallback((key: string, event: LineRangeEvent) => { lineRangeRef.current(key, event) }, [])

  /** Report a row as the reading position while leaving the scroll offset explicit. */
  const markReading = useCallback((row: NavRow, offset = 0) => {
    readingRow.move(row.key)
    onReading({ key: row.key, offset })
  }, [onReading, readingRow])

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
      const root = scrollRef.current
      const element = rowEls.current.get(row.key)
      if (root !== null && element !== undefined && flowTop(element) <= root.scrollTop + alignmentTop(row)) {
        pendingAlign.current = { key: row.key, alignment: alignmentTop(row) }
      }
    }
    onToggleRow(row, !expanded)
  }, [alignmentTop, flowTop, onToggleRow])

  /** Top offsets of the diff stops inside one file's comparison. */
  const stopOffsets = useCallback((row: NavRow) => diffStops(row.key).map(stop => stop.top), [diffStops])

  /** Align one row directly below the sticky rows. */
  const alignRow = useCallback((index: number) => {
    const root = scrollRef.current
    const row = navRows[index]
    if (root === null || row === undefined) return
    const element = rowEls.current.get(row.key)
    if (element === undefined) return
    root.scrollTop = Math.max(0, flowTop(element) - alignmentTop(row))
  }, [alignmentTop, flowTop, navRows])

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
  }, [flowTop, hunkAtLine, navRows, openStops])

  // The cursor follows its row when rows arrive above it, as "All files" lists a directory;
  // when its row is gone it takes the row now in that place.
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

  /**
   * Focus one vertical stop: a tree row or one diff stop of an open file.
   * `reveal` scrolls only as far as the stop needs, so reading line by line
   * does not move the view each step; `align` puts it below the sticky heads,
   * which a hunk jump and a cross-row move use so focus, reading state, and
   * the visible position describe the same place.
   */
  const focusStop = useCallback((index: number, stop = -1, placement: Placement = 'reveal') => {
    const root = scrollRef.current
    const row = navRows[index]
    if (row === undefined) return
    const stickyBottom = (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const stops = stop >= 0 && row.kind === 'file' && !isRowFolded(row) ? diffStops(row.key) : []
    const target = stop >= 0 && stop < stops.length ? stop : -1
    setCursorAt(index, target)
    lastInputRef.current = 'keyboard'
    if (target >= 0) {
      const { top, element } = stops[target]
      if (root !== null) {
        if (placement === 'align') root.scrollTop = Math.max(0, top - stickyBottom)
        else revealSpan(root, top, element.offsetHeight || ROW_HEIGHT, stickyBottom)
      }
      element.focus?.({ preventScroll: true })
      const head = rowEls.current.get(row.key)
      const offset = root !== null && head !== undefined ? Math.max(0, root.scrollTop - flowTop(head)) : 0
      markReading(row, offset)
      return
    }
    if (placement === 'align') alignRow(index)
    else scrollRowIntoView(index)
    focusRowElement(row.key)
    markReading(row, 0)
  }, [alignRow, diffStops, flowTop, focusRowElement, grouped, isRowFolded, markReading, navRows, scrollRowIntoView, setCursorAt])

  /** Restore DOM focus to the current stop without changing scrollTop. */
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
   * `←` / `h`: close the focused file when it is open, so the first back
   * step leaves the diff level. A closed file row has nothing below it, so the
   * same key then leaves the tree. Returns `'left'` when it exits the tree.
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
    if (scrollRef.current !== null && scrollRef.current.scrollTop > 0) {
      lastInputRef.current = 'keyboard'
      scrollRef.current.scrollTop = 0
      focusRowElement(row.key)
      report()
    }
  }, [focusRowElement, focusStop, stopOffsets, isRowFolded, navRows, report])

  /** Move one tree row, skipping the hunk level. */
  const moveRow = useCallback((direction: number) => {
    if (navRows.length === 0) return
    const current = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const target = Math.max(0, Math.min(current + direction, navRows.length - 1))
    if (target === current) {
      if (direction < 0 && current === 0 && cursorRef.current.stop < 0
        && scrollRef.current !== null && scrollRef.current.scrollTop > 0) {
        lastInputRef.current = 'keyboard'
        scrollRef.current.scrollTop = 0
        focusRowElement(navRows[0].key)
        report()
      }
      return
    }
    focusStop(target, -1, cursorRef.current.stop >= 0 ? 'align' : 'reveal')
  }, [focusRowElement, focusStop, navRows, report])

  /**
   * `]` / `[`: jump to the next or previous hunk header in the flow, across
   * files. Folded files hold none; inside a hunk `[` first reaches its header.
   */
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

  /** The distance one page move scrolls: the view less two rows, so the rows at its edge stay in sight. */
  const pageDistance = useCallback(() => {
    const root = scrollRef.current
    return root === null || root.clientHeight <= 0 ? 0 : Math.max(ROW_HEIGHT, root.clientHeight - ROW_HEIGHT * 2)
  }, [])

  /** Scroll the view by a distance, clamped to its ends, and say how far it moved. */
  const scrollBy = useCallback((delta: number) => {
    const root = scrollRef.current
    if (root === null) return 0
    const before = root.scrollTop
    const maxTop = typeof root.scrollHeight === 'number' ? Math.max(0, root.scrollHeight - root.clientHeight) : Number.POSITIVE_INFINITY
    lastInputRef.current = 'keyboard'
    root.scrollTop = Math.max(0, Math.min(maxTop, before + delta))
    return root.scrollTop - before
  }, [])

  /**
   * `J` / `K` and the paging keys: scroll almost a page and move the cursor as
   * far, so it keeps its place on screen and `K` undoes `J`. Where the view
   * cannot scroll further the cursor goes the rest of the way, to the first or
   * last stop; a cursor out of view starts from the line being read.
   */
  const movePage = useCallback((direction: number) => {
    const root = scrollRef.current
    const distance = pageDistance()
    if (root === null || navRows.length === 0 || distance === 0) return
    const stickyBottom = (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const current = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[current]
    const stop = cursorRef.current.stop >= 0 && row.kind === 'file' && !isRowFolded(row)
      ? diffStops(row.key)[cursorRef.current.stop]
      : undefined
    const head = rowEls.current.get(row.key)
    const at = stop?.top ?? (head === undefined ? undefined : flowTop(head))
    const shown = at !== undefined && at >= root.scrollTop + stickyBottom && at < root.scrollTop + root.clientHeight
    const target = (shown ? at : root.scrollTop + stickyBottom) + distance * direction
    scrollBy(distance * direction)
    // Going down, the last stop at or above the target; going up, the first at
    // or below it. Evenly spaced lines then make `K` land where `J` started.
    const landed = stopAtLine(target, direction < 0)
    if (landed.row === current && landed.stop === cursorRef.current.stop) {
      // The page held no other stop, as at either end of the list: step once instead.
      const last = landed.row === navRows.length - 1 && landed.stop === openStops(navRows[landed.row]).length - 1
      const first = landed.row === 0 && landed.stop < 0
      if (direction > 0 ? !last : !first) moveStop(direction)
      return
    }
    focusStop(landed.row, landed.stop)
  }, [diffStops, flowTop, focusStop, grouped, isRowFolded, moveStop, navRows, openStops, pageDistance, scrollBy, stopAtLine])

  /** Clear the range's selection and leave `v` mode; false when no range was open. */
  const exitRange = useCallback(() => {
    const range = rangeRef.current
    if (range === null) return false
    rangeRef.current = null
    for (const commands of lineCommandsRef.current.get(range.key) ?? []) commands.select(null)
    return true
  }, [])

  /**
   * The range's comparison and the rows between its anchor and the cursor;
   * the span is null when those stops hold no hunk line.
   */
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

  /** Draw the range as its comparison's line selection. */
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

  /**
   * `v`: start a range at the line under the cursor, or at the first line of
   * the hunk whose header it is on. Only a comparison that selects lines has one.
   */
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

  /**
   * Move the range's free end inside its comparison: one line; to the next
   * hunk edge, which is a hunk's last line going down and its first going up;
   * almost a page, scrolling the view as far; or to the comparison's end.
   */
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
      // The farthest line the page reaches, and at least the next one.
      target = ordered.filter(at => (direction > 0 ? stops[at].top <= goal : stops[at].top >= goal)).at(-1) ?? ordered[0]
      scrollBy(distance)
    }
    focusStop(index, target)
    showRange()
  }, [commandsFor, diffStops, exitRange, focusStop, navIndexByKey, pageDistance, scrollBy, showRange])

  /**
   * Write the lines of a span in one direction from a keyboard key, keeping
   * the stop it started at so the refresh can move on to the next line.
   */
  const writeLines = useCallback((key: string, stop: number, commands: LineCommands, direction: LineDirection, span: RowSpan) => {
    lineWriteRef.current = { key, stop, direction, diff: commands.diff }
    try {
      void commands.write(direction, span)
    } finally {
      lineWriteRef.current = null
    }
  }, [])

  /** The keys of `v` mode: extend, write, or leave; other keys stay inert so the range is not lost. */
  const runRangeKey = useCallback((event: KeyEvent): boolean => {
    const range = rangeRef.current
    if (range === null || !unmodified(event)) return false
    // Every vertical move extends the range; it stops at its comparison's edge.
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

  /**
   * After a scroll the user made, move the cursor only when the scroll would
   * take it out of view: to the first stop below the sticky heads, or to the
   * last one above the bottom edge. Tree focus moves with it when inside. A
   * range keeps its end, and with the setting off the cursor stays put.
   */
  const keepCursorInView = useCallback(() => {
    const root = scrollRef.current
    if (root === null || !cursorInView || rangeRef.current !== null || navRows.length === 0) return
    const index = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
    const row = navRows[index]
    const stop = cursorRef.current.stop >= 0 && row.kind === 'file' && !isRowFolded(row)
      ? diffStops(row.key)[cursorRef.current.stop]
      : undefined
    const head = rowEls.current.get(row.key)
    const element = stop?.element ?? head
    const at = stop?.top ?? (head === undefined ? undefined : flowTop(head))
    if (element === undefined || at === undefined) return
    // A wrapped line counts as shown while its first row is.
    const height = Math.min(ROW_HEIGHT, element.offsetHeight || ROW_HEIGHT)
    const viewTop = root.scrollTop + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const viewBottom = root.scrollTop + root.clientHeight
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
  }, [cursorInView, diffStops, flowTop, focusRowElement, focusStopElement, grouped, isRowFolded, navRows, setCursorAt, stopAtLine])

  /**
   * Clicks on diff stops adopt that stop, a line included; header and empty
   * clicks keep focus ready. A click elsewhere ends `v` mode.
   */
  const onTreeClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    // The number column's clicks are the comparison's own line gestures.
    if (findAncestor(event.target, event.currentTarget, node => hasAttr(node, 'data-line-stageable')) !== null) return
    exitRange()
    cancelStageRestore()
    const hunkNode = findAncestor(event.target, event.currentTarget, node => hasAttr(node, 'data-diff-stop'))
    const selection = typeof window === 'undefined' ? null : window.getSelection?.()
    const selecting = selection !== null && selection !== undefined && selection.isCollapsed === false && String(selection) !== ''
    // A line holding a text selection keeps it for copying.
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
      // An expanded gap row may move or close; focus stays on the stop it held.
      if (findAncestor(event.target, hunkNode, node => hasAttr(node, 'data-gap-action')) !== null) {
        pendingStopFocusRef.current = { key, stop: hunk }
      }
      const element = rowEls.current.get(key)
      const root = scrollRef.current
      const offset = root === null || element === undefined ? 0 : Math.max(0, root.scrollTop - flowTop(element))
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
    const root = scrollRef.current
    const offset = root === null || element === undefined ? 0 : Math.max(0, root.scrollTop - flowTop(element))
    markReading(row, offset)
  }

  const runKeyDown = useCallback((event: KeyEvent, { fromOutside = false } = {}): boolean | 'collapsed' | 'left' => {
    if (isEditableTarget(event.target) || isOverlayOrMenuTarget(event.target, scrollRef.current)) return false
    if (event.isComposing === true) return false
    // A range whose comparison is gone (folded, or redrawn) ends before the key acts.
    if (rangeRef.current !== null && rangeSpan(rangeRef.current) === null) exitRange()
    if (rangeRef.current !== null) return runRangeKey(event)
    // A key other than a staging key moves on from a pending hunk or line write.
    if (!fromOutside && event.key !== 's' && event.key !== 'u' && !MODIFIER_KEYS.has(event.key)) cancelStageRestore()
    if ((event.key === 'Enter' || event.key === ' ') && !fromOutside && isDiscreteActionButton(event.target, scrollRef.current)) {
      return false
    }
    // Diff stops are not buttons. Space/Enter on a gap row expands the whole
    // run; on a hunk header or a line they act on the owning file.
    if (cursorRef.current.stop >= 0 && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      const current = navRows[Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))]
      const stop = current === undefined ? undefined : diffStops(current.key)[cursorRef.current.stop]
      if (current !== undefined && stop !== undefined && stop.kind === 'gap') {
        const expand = stop.element.querySelector<HTMLElement>('[data-gap-action="all"]')
        if (expand !== null) {
          pendingStopFocusRef.current = { key: current.key, stop: cursorRef.current.stop }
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
    // `s` stages and `u` unstages the row, hunk, or line under the cursor.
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
    // `v` starts a line range at the cursor.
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
    if (page !== 0 && navRows.length > 0 && (scrollRef.current?.clientHeight ?? 0) > 0) {
      event.preventDefault()
      movePage(page)
      return true
    }
    if (unmodified(event) && navRows.length > 0) {
      if (event.key === 'Home') {
        event.preventDefault()
        lastInputRef.current = 'keyboard'
        if (scrollRef.current !== null) scrollRef.current.scrollTop = 0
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
    isExpanded, isRowFolded, moveChange, movePage, moveRow, moveStop, navRows, onLeave, rangeSpan, report, runRangeKey, setCursorAt,
    stageDisabled, stopHunk,
    toggle, writeLines,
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
    pendingLineFocusRef.current = null
    setCursorAt(index, end)
    lastInputRef.current = 'keyboard'
    diffStops(key)[end]?.element.focus?.({ preventScroll: true })
  }

  // Wheel and trackpad scrolling is the user moving the reading position.
  useEffect(() => {
    const root = scrollRef.current
    if (root === null) return undefined
    const markScrolled = () => { lastInputRef.current = 'scroll' }
    root.addEventListener('wheel', markScrolled, { passive: true })
    root.addEventListener('touchmove', markScrolled, { passive: true })
    return () => {
      root.removeEventListener('wheel', markScrolled)
      root.removeEventListener('touchmove', markScrolled)
    }
  }, [])

  const scrollFrameStepRef = useRef<() => void>(() => undefined)
  scrollFrameStepRef.current = () => {
    report()
    if (lastInputRef.current !== 'scroll') return
    keepCursorInView()
  }

  const onScroll = () => {
    if (frameRef.current !== 0) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      scrollFrameStepRef.current()
    })
  }

  const lastRevisionRef = useRef(revision)
  // A refresh reloads the node's data; remember the reading row so the same
  // row can be shown again once the new rows arrive.
  useEffect(() => {
    if (lastRevisionRef.current === revision) return
    lastRevisionRef.current = revision
    if (!restoredRef.current) return
    const root = scrollRef.current
    const staging = stageSource.current
    stageSource.current = null
    const key = staging?.key ?? readingRow.current
    if (root === null || key === null) return
    const element = rowEls.current.get(key)
    const rowHeadWrap = element === undefined
      ? null
      : findAncestor(element, root, candidate => hasClass(candidate, 'vcs-tree-head'))
    const container = sectionEls.current.get(key) ?? rowHeadWrap
    const active = root.ownerDocument.activeElement
    refreshAnchor.current = {
      key,
      alternate: staging?.alternate,
      hunk: staging?.hunk ?? -1,
      restoreTo: staging?.restoreTo ?? 'row',
      line: staging?.line,
      focused: staging !== null && (
        container?.contains?.(active) === true
        || ((staging.restoreTo === 'hunk' || staging.restoreTo === 'stop') && active === root.ownerDocument.body)
      ),
      offset: element === undefined ? 0 : Math.max(0, root.scrollTop - flowTop(element)),
      rows,
    }
  }, [revision, flowTop]) // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const pending = refreshAnchor.current
    if (pending === null || rows === pending.rows) return
    refreshAnchor.current = null
    pendingHunkFocusRef.current = null
    const root = scrollRef.current
    if (root === null) return
    const alternateIndex = pending.alternate === undefined ? undefined : navIndexByKey.get(pending.alternate)
    const index = navIndexByKey.get(pending.key) ?? alternateIndex ?? indexOfKey(pending.key)
    const row = navRows[index < 0 && pending.focused ? 0 : index]
    const element = row === undefined ? undefined : rowEls.current.get(row.key)
    if (element !== undefined) {
      root.scrollTop = Math.max(0, flowTop(element) + (row.key === pending.key ? pending.offset : 0))
    }
    report()
    const doc = root.ownerDocument
    const active = doc.activeElement
    // Preserve hunk focus when a hunk write refreshes the same file; async
    // diff reloads finish via `pendingHunkFocusRef` once updated hunks mount.
    if (pending.restoreTo === 'hunk' && pending.hunk >= 0 && row !== undefined && row.key === pending.key) {
      const canRestoreHunk = active === doc.body
        || sectionEls.current.get(row.key)?.contains(active) === true
        || (pending.focused && !root.contains(active))
      if (canRestoreHunk) {
        const stop = row.kind === 'file' && !isRowFolded(row) ? hunkStop(row.key, pending.hunk) : -1
        pendingHunkFocusRef.current = { key: row.key, hunk: pending.hunk }
        if (stop >= 0) {
          setCursorAt(index, stop)
          focusStopElement(row.key, stop)
          return
        }
      }
    }
    // A keyboard line write moves on from the line it wrote once its file
    // draws the next comparison; until then the cursor holds that stop.
    if (pending.restoreTo === 'stop' && pending.line !== undefined && row !== undefined && row.key === pending.key && index >= 0) {
      const focus = pending.focused || active === doc.body || sectionEls.current.get(row.key)?.contains(active) === true
      const waiting = { key: row.key, ...pending.line, focus, until: Date.now() + LINE_FOCUS_WAIT_MS }
      pendingLineFocusRef.current = waiting
      placeLineCursor(waiting)
      return
    }
    // Focus marks the stop keys act on, so a row or hunk that kept focus
    // through the refresh stays the cursor even when the reading row is another one.
    if (root.contains(active)) {
      const focusedKey = dataValue(active, 'rowKey')
      const focusedIndex = focusedKey === undefined ? undefined : navIndexByKey.get(focusedKey)
      if (focusedIndex !== undefined) {
        setCursorAt(focusedIndex, -1)
        return
      }
      if (hasAttr(active, 'data-diff-stop')) {
        const file = findAncestor(active, root, candidate => candidate?.dataset?.fileKey !== undefined)
        const fileKey = dataValue(file, 'fileKey')
        const fileIndex = fileKey === undefined ? undefined : navIndexByKey.get(fileKey)
        if (fileKey !== undefined && fileIndex !== undefined) {
          const focusedStop = stopIndexOf(fileKey, active)
          if (focusedStop >= 0) {
            setCursorAt(fileIndex, focusedStop)
            return
          }
        }
      }
    }
    const line = root.scrollTop + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const hunk = row === undefined ? -1 : hunkAtLine(row, line)
    setCursorAt(index >= 0 ? index : 0, hunk)
    if (pending.focused && active === doc.body) {
      if (pending.restoreTo === 'line' && pending.hunk >= 0 && row !== undefined && row.key === pending.key) {
        const stop = row.kind === 'file' && !isRowFolded(row) ? hunkStop(row.key, pending.hunk) : -1
        if (stop >= 0) {
          setCursorAt(index, stop)
          focusStopElement(row.key, stop)
          return
        }
      }
      if (row !== undefined) focusRowElement(row.key)
      else root.focus({ preventScroll: true })
    }
  }, [
    flowTop, focusStopElement, focusRowElement, grouped, hunkAtLine, hunkStop, indexOfKey, isRowFolded,
    navIndexByKey, navRows, placeLineCursor, report, rows, setCursorAt, stopIndexOf,
  ])

  // Expanding a gap re-renders its file: the gap row moves down, shrinks, or
  // closes. Focus stays on the stop it held, which is the next one once the
  // gap closes.
  useLayoutEffect(() => {
    const pending = pendingStopFocusRef.current
    if (pending === null) return
    pendingStopFocusRef.current = null
    const index = navIndexByKey.get(pending.key)
    const stops = diffStops(pending.key)
    if (index === undefined || stops.length === 0) return
    const stop = Math.min(pending.stop, stops.length - 1)
    setCursorAt(index, stop)
    focusStopElement(pending.key, stop)
  }, [context, diffStops, focusStopElement, navIndexByKey, setCursorAt])

  // Restore the reading position once the rows exist.
  useLayoutEffect(() => {
    if (restoredRef.current || navRows.length === 0) return
    restoredRef.current = true
    const root = scrollRef.current
    if (root === null || initialAnchor === null) {
      report()
      return
    }
    const index = indexOfKey(initialAnchor.key)
    const row = index < 0 ? undefined : navRows[index]
    const element = row === undefined ? undefined : rowEls.current.get(row.key)
    if (element !== undefined) {
      const exact = row?.key === initialAnchor.key
      // A large offset could move a short placeholder outside the lazy loading window.
      root.scrollTop = flowTop(element) + (exact && awaitingBody === null ? initialAnchor.offset : 0)
    }
    const line = root.scrollTop + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    const hunk = row === undefined ? -1 : hunkAtLine(row, line)
    setCursorAt(index >= 0 ? index : 0, hunk)
    report()
  }, [awaitingBody, flowTop, grouped, hunkAtLine, indexOfKey, initialAnchor, navRows, report, setCursorAt])

  // Rows changed: re-report the reading row so folding never leaves it stale.
  useLayoutEffect(() => {
    report()
  }, [report])

  // The tree's own width can change without the rows changing (window resize).
  useEffect(() => {
    const root = scrollRef.current
    if (root === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => { report() })
    observer.observe(root)
    return () => { observer.disconnect() }
  }, [report])

  useEffect(() => () => { cancelAnimationFrame(frameRef.current) }, [])

  /** Save the cursor row's screen position, run one change, then restore it. */
  const preserve = useCallback((callback: () => void) => {
    const root = scrollRef.current
    const row = navRows[Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))]
    const element = row === undefined ? undefined : rowEls.current.get(row.key)
    if (root === null || element === undefined) {
      pendingPreserve.current = null
    } else {
      const screenTop = typeof element.getBoundingClientRect === 'function' && typeof root.getBoundingClientRect === 'function'
        ? element.getBoundingClientRect().top - root.getBoundingClientRect().top
        : flowTop(element) - root.scrollTop
      pendingPreserve.current = { key: row.key, screenTop }
    }
    callback()
  }, [flowTop, navRows])

  /**
   * Save the diff line under the reading position, run one change, and put
   * the line back where it was once the change renders. Context that appears
   * or disappears above the line would otherwise move it by thousands of
   * pixels. The cursor keeps its line the same way: it is a position among the
   * drawn lines, which the change renumbers.
   */
  const preserveLine = useCallback((callback: () => void) => {
    const anchor: LineAnchor = {}
    pendingLine.current = anchor
    const cursorRow = navRows[cursorRef.current.row]
    const cursorStop = cursorRow === undefined ? undefined : stopElements(cursorRow.key)[cursorRef.current.stop]
    if (cursorStop !== undefined) anchor.cursor = { key: cursorRow.key, held: holdLine(cursorStop) }
    const root = scrollRef.current
    if (root !== null && typeof root.getBoundingClientRect === 'function') {
      const box = root.getBoundingClientRect()
      const reading = box.top + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
      const onScreen = (rect: DOMRect) => rect.bottom > reading && rect.top < box.bottom && rect.height > 0
      // Hunk lines keep their elements and their place in the change, so the
      // first one on screen holds the view; without one, the first expanded
      // line or gap row on screen does.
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
  }, [grouped, navRows, stopElements])

  // A row asked for from outside, such as a jumped-to path, takes the cursor once its listing draws it.
  const [pendingRowFocus, setPendingRowFocus] = useState<{ key: string, until: number } | null>(null)
  useLayoutEffect(() => {
    const pending = pendingRowFocus
    if (pending === null) return
    if (Date.now() > pending.until) {
      setPendingRowFocus(null)
      return
    }
    const index = navIndexByKey.get(pending.key)
    if (index === undefined || !rowEls.current.has(pending.key)) return
    setPendingRowFocus(null)
    lastInputRef.current = 'keyboard'
    focusStop(index, -1, 'align')
  })

  // Bring an offscreen card into the lazy loading window before waiting for
  // its body. Moving the cursor must leave a reader in History on the timeline.
  useLayoutEffect(() => {
    if (followTarget === null) return
    const index = navIndexByKey.get(followTarget.key)
    if (index === undefined) return
    lastInputRef.current = 'keyboard'
    alignRow(index)
    setCursorAt(index)
  }, [alignRow, followTarget, navIndexByKey, setCursorAt])

  useLayoutEffect(() => {
    if (target === null || target !== drawnTarget || target.line === undefined) return
    const root = scrollRef.current
    const index = navIndexByKey.get(target.key)
    const head = rowEls.current.get(target.key)
    if (root === null || index === undefined || head === undefined) return
    const stops = target.line === null ? [] : stopElements(target.key)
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
      // The saved pixel offset may have been clamped by the loading placeholder.
      root.scrollTop = flowTop(head) + resume.offset
      setResume(null)
    } else if (stop >= 0) {
      root.scrollTop = Math.max(0, flowTop(stops[stop]) - alignmentTop(navRows[index]) - ROW_HEIGHT)
    } else alignRow(index)
    setCursorAt(index, stop)
    lastInputRef.current = 'keyboard'
    const active = root.ownerDocument.activeElement
    if (active === root || active === head || (target === followTarget && root.contains(active) && isNavigationStop(active, root))) {
      const destination = stops[stop] ?? head
      destination.focus({ preventScroll: true })
    }
    report()
    if (target === followTarget) onArrived?.()
    if (target === turnTarget) setTurnTarget(null)
  })

  useLayoutEffect(() => {
    const anchor = pendingLine.current
    if (anchor === null) return
    pendingLine.current = null
    if (anchor.cursor !== undefined) {
      const { key, held } = anchor.cursor
      const row = navIndexByKey.get(key)
      const body = bodyEls.current.get(key)
      const element = body === undefined ? null : findHeldLine(held, body)
      const stop = element === null ? -1 : stopIndexOf(key, element)
      if (row !== undefined && stop >= 0) setCursorAt(row, stop)
    }
    if (anchor.reading === undefined) return
    const { key, held, screenTop } = anchor.reading
    const root = scrollRef.current
    const body = bodyEls.current.get(key)
    const target = body === undefined ? null : findHeldLine(held, body)
    if (root === null || target === null) return
    root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top - screenTop
    report()
  }, [diffStyle, navIndexByKey, report, setCursorAt, stopIndexOf, wholeFile, wholeFiles])

  useLayoutEffect(() => {
    const pending = pendingPreserve.current
    if (pending === null) return
    pendingPreserve.current = null
    const root = scrollRef.current
    const element = rowEls.current.get(pending.key)
    if (root === null || element === undefined) return
    root.scrollTop = Math.max(0, flowTop(element) - pending.screenTop)
  })

  // Keep a just-collapsed file head in the slot it held while stuck.
  useLayoutEffect(() => {
    const pending = pendingAlign.current
    if (pending === null) return
    pendingAlign.current = null
    const root = scrollRef.current
    const element = rowEls.current.get(pending.key)
    if (root === null || element === undefined) return
    root.scrollTop = Math.max(0, flowTop(element) - pending.alignment)
    report()
  })

  /** Expose the tree's focus, keyboard, and bulk-fold hooks to the detail pane. */
  useLayoutEffect(() => {
    /** The new-side line of a card's first drawn line whose bottom is below `y`. */
    const lineBelow = (body: HTMLElement, y: number, bottom = Infinity): number | null => {
      const line = [...body.querySelectorAll<HTMLElement>('[data-diff-new], [data-diff-gap]')]
        .find(element => {
          const box = element.getBoundingClientRect()
          return box.bottom > y && box.top < bottom
        })
      return stopLine(line)
    }
    /** The line the reader reads: just below the sticky heads. */
    const readingTop = (root: HTMLElement) => root.getBoundingClientRect().top + (grouped ? ROW_HEIGHT : 0) + ROW_HEIGHT
    control.current = {
      readingAnchor() {
        const anchor = report()
        if (anchor !== undefined) return anchor
        const row = navRows[cursorRef.current.row]
        return row === undefined ? null : { key: row.key, offset: 0 }
      },
      focusReading() {
        if (navRows.length === 0) return false
        const row = Math.max(0, Math.min(cursorRef.current.row, navRows.length - 1))
        focusStop(row, cursorRef.current.stop)
        return true
      },
      restoreFocus,
      handleKeyDown(event: KeyEvent) {
        const root: ElementLike | null = scrollRef.current
        const fromOutside = !root?.contains?.(event.target)
        const result = runKeyDown(event, { fromOutside })
        if (result === false) return false
        if (result !== 'left') {
          const active = typeof document === 'undefined' ? null : document.activeElement
          if (!isNavigationStop(active, scrollRef.current)) restoreFocus()
        }
        return true
      },
      bulkFold(mode: BulkFoldMode) {
        preserve(() => { onBulkFold(mode) })
      },
      preserveLine,
      preserveRow: preserve,
      focusRow(key: string) {
        setPendingRowFocus({ key, until: Date.now() + REVEAL_WAIT_MS })
      },
      cursorFile() {
        const row = navRows[cursorRef.current.row]
        return row?.kind === 'file' && row.entry.directory !== true ? row : null
      },
      followLine(path: string) {
        const key = followKey(navRows, path)
        if (key === null) return null
        const row = navRows[navIndexByKey.get(key)!]
        if (row.kind !== 'file' || !hasSource(row.entry) || isRowFolded(row)) return null
        if (navRows[cursorRef.current.row] === row && cursorRef.current.stop >= 0) {
          const line = stopLine(stopElements(key)[cursorRef.current.stop])
          if (line !== null) return line
        }
        const root = scrollRef.current
        const body = bodyEls.current.get(key)
        if (root === null || body === undefined || typeof root.getBoundingClientRect !== 'function') return null
        const reading = readingTop(root)
        const bottom = root.getBoundingClientRect().bottom
        const rect = body.getBoundingClientRect()
        return rect.bottom <= reading || rect.top >= bottom ? null : lineBelow(body, Math.max(reading, rect.top), bottom)
      },
      toggleReading() {
        const row = navRows[cursorRef.current.row]
        if (row?.kind !== 'file' || source === undefined || !hasSource(row.entry) || row.entry.unchanged === true) return false
        const reading = this.readingLine()
        const line = reading?.path === row.path && !isRowFolded(row) ? reading.line : null
        turnReadingRef.current(row, !readsSource(row), line)
        return true
      },
      readingLine() {
        // A cursor on a line or gap row names its line exactly.
        const cursorRow = navRows[cursorRef.current.row]
        if (cursorRow?.kind === 'file' && cursorRef.current.stop >= 0 && !isRowFolded(cursorRow)) {
          const line = stopLine(stopElements(cursorRow.key)[cursorRef.current.stop])
          if (line !== null) return { path: cursorRow.path, line }
        }
        const root = scrollRef.current
        if (root !== null && typeof root.getBoundingClientRect === 'function') {
          const reading = readingTop(root)
          for (const [key, body] of bodyEls.current) {
            const rect = body.getBoundingClientRect()
            if (rect.top > reading || rect.bottom <= reading) continue
            const row = navRows.find(candidate => candidate.key === key)
            if (row?.kind !== 'file') break
            return { path: row.path, line: lineBelow(body, reading) }
          }
        }
        // Outside an open file the cursor row says where the reader is.
        const row = navRows[cursorRef.current.row] ?? navRows.find(candidate => candidate.key === report()?.key)
        if (row === undefined || row.kind === 'group') return null
        return { path: row.path, line: null }
      },
    }
    return () => { control.current = null }
  }, [control, focusStop, grouped, isRowFolded, navIndexByKey, navRows, onBulkFold, preserve, preserveLine, readsSource, report, restoreFocus, runKeyDown, source, stopElements])

  /** The click handler every row shares: move the cursor, focus it, and flip the row. */
  const activateRow = (row: NavRow, expanded: boolean) => {
    const index = navIndexByKey.get(row.key)
    if (index !== undefined) setCursorAt(index)
    focusRowElement(row.key)
    toggle(row, expanded)
  }

  /**
   * Read one file as its diff or its source, opening it, with the cursor on
   * its head while the body changes and then on the line it was reading.
   */
  const turnReading = (row: FileRow, toSource: boolean, line: number | null) => {
    if (source === undefined || !hasSource(row.entry) || row.entry.unchanged === true) return
    const index = navIndexByKey.get(row.key)
    if (index !== undefined) setCursorAt(index)
    focusRowElement(row.key)
    if (isRowFolded(row)) toggle(row, false)
    source.onSet(row.entry.path, toSource)
    setTurnTarget(line === null ? null : { key: row.key, line })
  }
  const turnReadingRef = useRef(turnReading)
  turnReadingRef.current = turnReading

  /**
   * Run one staging write from a row, hunk, or line selection, keeping the
   * owning row (and hunk stop, when applicable) as the anchor across refresh.
   */
  const runStage = async (
    key: string,
    target: StageRequest,
    alternate: string | undefined,
    { focusRow = false, hunk = -1, restoreTo = 'row' }: { focusRow?: boolean; hunk?: number; restoreTo?: RestoreTo } = {},
  ): Promise<boolean> => {
    // A keyboard line write keeps the cursor on the line stop it started at.
    const keyed = lineWriteRef.current
    lineWriteRef.current = null
    const line = keyed !== null && keyed.key === key && restoreTo === 'line'
      ? { stop: keyed.stop, direction: keyed.direction, diff: keyed.diff }
      : undefined
    const source: StageSourceState = { key, alternate, hunk, restoreTo: line === undefined ? restoreTo : 'stop', line }
    stageSource.current = source
    const index = navIndexByKey.get(key)
    if (index !== undefined && line !== undefined) {
      setCursorAt(index, line.stop)
      focusStopElement(key, line.stop)
    } else if (index !== undefined) {
      setCursorAt(index, hunk >= 0 ? hunkStop(key, hunk) : -1)
    }
    if (focusRow) focusRowElement(key)
    const accepted = await onStage!(target)
    if (!accepted && stageSource.current === source) stageSource.current = null
    return accepted
  }
  // `runStage` reads the latest rows, while every card keeps one callback for its line and hunk writes.
  // Such a write belongs to the displayed comparison: the Host validates its fingerprint even if
  // newer status now reports a conflict.
  const runStageRef = useRef(runStage)
  runStageRef.current = runStage
  const stageFile = useCallback<FileStage>((key, target, meta) => runStageRef.current(key, target, counterpartKey(key), meta), [])

  /**
   * One row's staging: the writes `s` and `u` run, and the gutter control.
   * Separate groups give each row one direction; merged rows have both.
   */
  const rowStaging = (row: NavRow): RowStaging | null => {
    if (!gutter) return null
    // An unchanged path has nothing to stage.
    if ((row.kind === 'file' && row.entry.unchanged === true) || (row.kind === 'dir' && row.unchanged === true)) return null
    const merged = row.group === 'merged'
    if (row.kind === 'file') {
      const targets = diffTargets(row.group, row.entry, rev)
      const stagedTarget = targets.find(target => target.scope === 'staged')
      const unstagedTarget = targets.find(target => target.scope !== 'staged')
      const primary = unstagedTarget ?? stagedTarget
      const mixed = row.entry.partiallyStaged === true || partiallyStaged?.has(row.entry.path) === true
      const unstaging = primary!.scope === 'staged' && (!merged || !mixed)
      const conflict = !isStageable(row.entry)
      const writable = onStage !== undefined && !conflict
      const alternate = merged ? undefined : counterpartKey(row.key)
      const write = (target: DiffTarget | undefined) => (writable && target !== undefined
        ? () => runStage(row.key, target, alternate, { focusRow: true })
        : undefined)
      const label = t(mixed
        ? (unstaging ? 'stage.unstageAllFileChanges' : 'stage.stageRemainingFileChanges')
        : (unstaging ? 'stage.unstageFile' : 'stage.stageFile'))
      return {
        merged, mixed, conflict, label: `${label} · ${row.entry.path}`, unstaging,
        stagedWrite: write(stagedTarget),
        primaryWrite: write(primary),
        stage: merged ? write(unstagedTarget) : (unstaging ? undefined : write(primary)),
        unstage: merged ? write(stagedTarget) : (unstaging ? write(primary) : undefined),
        disabled: stageDisabled || !writable || (merged && mixed && unstagedTarget === undefined),
      }
    }
    if (row.kind !== 'dir' && row.kind !== 'group') return null
    const entries = row.entries ?? []
    const write = (direction: StageDirection) => {
      const files = stageFiles(row.group, entries, direction)
      if (onStage === undefined || files.length === 0) return undefined
      const scope = direction === STAGE ? 'unstaged' : 'staged'
      return () => runStage(row.key, { scope, files }, merged ? undefined : counterpartKey(row.key), { focusRow: true })
    }
    const stage = write(STAGE)
    const unstage = write(UNSTAGE)
    const state = merged ? mergedStageState(entries) : undefined
    const unstaging = merged ? state === true : row.group === 'staged'
    const key = row.kind === 'group'
      ? (unstaging ? 'stage.unstageAll' : 'stage.stageAll')
      : (unstaging ? 'stage.unstageFolder' : 'stage.stageFolder')
    const target = row.kind === 'group' ? '' : ` · ${row.path}`
    return {
      merged, state, unstaging, stage, unstage, label: `${t(key)}${target}`,
      disabled: stageDisabled || (unstaging ? unstage : stage) === undefined,
    }
  }
  stagingRef.current = rowStaging

  /** The keys a row's staging answers to, for assistive technology. */
  const stageKeys = (staging: RowStaging | null) => [staging?.stage === undefined ? null : 's', staging?.unstage === undefined ? null : 'u']
    .filter(key => key !== null).join(' ') || undefined

  /** The gutter cell of one row: a command under separate groups, a tri-state mark when merged. */
  const renderGutter = (row: NavRow, staging: RowStaging | null) => {
    if (!gutter) return null
    let control = null
    if (staging !== null && !(row.kind === 'file' && staging.conflict)) {
      const className = row.kind === 'file' ? 'vcs-stage-file' : 'vcs-stage-folder'
      control = staging.merged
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
    return <span className="vcs-stage-gutter">{control}</span>
  }

  /**
   * The tree level of a directory, file, or loading row, for the stylesheet:
   * the row's content, cursor pill, and open file card all start at its indent.
   * Group rows stay at the tree's root level.
   */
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
            <span className="vcs-tree-group-name">{t(`changes.${row.group}`)}</span>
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
      <div key={row.key} className="vcs-tree-dir" data-unchanged={row.unchanged === true ? '' : undefined} style={levelStyle(row)}>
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
    const asSource = readsSource(row)
    const unchanged = row.entry.unchanged === true
    // The reading line of this card, when the reading position is in it.
    const cardLine = () => {
      const reading = control.current?.readingLine() ?? null
      return reading?.path === row.path ? reading.line : null
    }
    return (
      <section
        key={row.key}
        className="vcs-tree-file"
        data-file-key={row.key}
        data-open={expanded ? 'true' : undefined}
        data-unchanged={unchanged ? '' : undefined}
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
                <span className="vcs-sr-only">{unchanged ? t('tree.unchanged') : t(statusKey(row.entry.status, row.entry.untracked === true))}</span>
                <span className="vcs-tree-file-name">
                  {row.entry.origPath === undefined
                    ? null
                    : <span className="vcs-dim">{splitPath(row.entry.origPath).base} →</span>}
                  <strong>{row.name}</strong>
                  {expanded && parts.dir !== '' ? <span className="vcs-tree-parent vcs-dim">{parts.dir}</span> : null}
                </span>
                {unchanged && followed === row.path && sourceTexts.has(row.key)
                  ? <span className="vcs-tree-stat vcs-dim" aria-hidden="true">{t('tree.unchanged')}</span>
                  : fileStat(row.entry)}
              </RowButton>
            </Tooltip>
            {expanded && source !== undefined && hasSource(row.entry) && !unchanged ? (
              <ReadingToggle
                reading={asSource ? 'source' : 'diff'}
                onChoose={reading => { turnReading(row, reading === 'source', cardLine()) }}
                t={t}
              />
            ) : null}
            {expanded && asSource && sourceTexts.has(row.key) ? (
              <IconButton
                className="vcs-card-tool"
                label={t('browse.copy')}
                title={t(copied === row.key ? 'status.copied' : 'browse.copy')}
                tooltipSide="top"
                tooltipAlign="end"
                onClick={() => { copySource(row.key) }}
              >
                {copied === row.key ? <CheckIcon /> : <CopyIcon />}
              </IconButton>
            ) : null}
            {onEditFile !== undefined && expanded && asSource && isStageable(row.entry)
              && (sourceTexts.get(row.key)?.length ?? Infinity) <= EDIT_MAX_BYTES ? (
              <IconButton
                className="vcs-card-tool"
                label={t('edit.title')}
                title={t('edit.title')}
                tooltipSide="top"
                tooltipAlign="end"
                onClick={() => { onEditFile(row.path, cardLine(), () => { focusRowElement(row.key) }) }}
              >
                <EditIcon />
              </IconButton>
            ) : null}
            {expanded && !asSource && onSetFileWhole !== undefined ? (
              <WhileMarked mark={wholeKnown} rowKey={row.key}>
                <IconButton
                  className="vcs-card-tool"
                  label={t('diff.wholeAria')}
                  pressed={wholeOf(row.key)}
                  title={t(wholeOf(row.key) ? 'diff.fileWholeOff' : 'diff.fileWholeOn')}
                  description={wholeLimited.has(row.key) ? t('context.wholeStream') : undefined}
                  tooltipSide="top"
                  tooltipAlign="end"
                  onClick={() => { preserveLine(() => { onSetFileWhole(row.key, !wholeOf(row.key)) }) }}
                >
                  <WholeFileIcon whole={wholeOf(row.key) && !wholeLimited.has(row.key)} />
                </IconButton>
              </WhileMarked>
            ) : null}
            {expanded && onFollow !== undefined && row.entry.directory !== true ? (
              <IconButton
                className="vcs-card-tool vcs-follow-pin"
                label={t('follow.pin')}
                pressed={followed === row.path}
                title={t(followed === row.path ? 'follow.stopHint' : 'follow.startHint')}
                tooltipSide="top"
                tooltipAlign="end"
                tooltipMaxWidth={320}
                onClick={() => {
                  const index = navIndexByKey.get(row.key)
                  if (index !== undefined && cursorRef.current.row === index && cursorRef.current.stop >= 0) {
                    focusStopElement(row.key, cursorRef.current.stop)
                  } else {
                    if (index !== undefined) setCursorAt(index)
                    focusRowElement(row.key)
                  }
                  onFollow(row)
                }}
              >
                <PinIcon />
              </IconButton>
            ) : null}
            {staging?.merged && staging.mixed && staging.stagedWrite !== undefined ? (
              <FileStageMenu path={row.entry.path} disabled={stageDisabled} t={t} onUnstage={() => {
                focusRowElement(row.key)
                void staging.stagedWrite?.()
              }} />
            ) : null}
          </div>
        </div>
        <div className={expanded ? 'vcs-tree-file-body vcs-card-body' : 'vcs-tree-file-body'} id={bodyId} ref={bindBody(row.key)}>
          {asSource && source !== undefined ? (
            expanded ? (
              <WhileMarked mark={nearFiles} rowKey={row.key} always={followed === row.path}>
                <FileText
                  api={api}
                  repo={repo}
                  version={source.version}
                  path={row.entry.path}
                  freshness={source.freshness}
                  allChanged={row.entry.untracked === true || row.entry.status === 'A'}
                  diffTargets={unchanged || row.entry.untracked === true || row.entry.status === 'A' ? undefined : source.targets(row.entry)}
                  changeSource={source.changes}
                  wrap={wrap}
                  stops
                  fileKey={row.key}
                  targetLine={target?.key === row.key ? target.line : undefined}
                  onText={onSourceText}
                  onRendered={target?.key === row.key ? onTargetDrawn : undefined}
                  onShowChange={(_path, line) => { turnReading(row, false, line) }}
                  t={t}
                  locale={locale}
                />
              </WhileMarked>
            ) : null
          ) : (
            <FileBody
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
              onRegisterHunks={registerHunks}
              onRegisterSelectionClear={registerSelectionClear}
              onRegisterLines={registerLines}
              onLineRange={onLineRange}
              requestContent={canReadContent ? requestContent : undefined}
              contextRanges={context?.[row.key]}
              onSetContext={onSetContext === undefined ? undefined : setFileContext}
              whole={wholeOf(row.key) && !wholeLimited.has(row.key)}
              wholeLimited={wholeLimited.has(row.key)}
              onReportWhole={onSetFileWhole === undefined ? undefined : reportWhole}
              t={t}
              locale={locale}
            />
          )}
        </div>
      </section>
    )
  }

  /** Render the flat row list as nested row groups. */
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
    const pendingKey = stageSource.current?.key
      ?? pendingHunkFocusRef.current?.key
      ?? pendingLineFocusRef.current?.key
      ?? (refreshAnchor.current !== null && refreshAnchor.current.restoreTo !== 'row' ? refreshAnchor.current.key : undefined)
    if (pendingKey === undefined) return
    const file = findAncestor(event.target, event.currentTarget, node => node?.dataset?.fileKey !== undefined)
    const targetKey = dataValue(file, 'fileKey') ?? dataValue(event.target, 'rowKey')
    if (targetKey !== undefined && targetKey !== pendingKey) cancelStageRestore()
  }

  return (
    <div
      ref={scrollRef}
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
      onClick={onTreeClick}
      onKeyDown={onKeyDown}
      onScroll={onScroll}
    >
      {holdTree && previous !== null ? previous.before : before}
      {renderRows()}
    </div>
  )
}

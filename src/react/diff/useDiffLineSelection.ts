/**
 * VCS line-staging, hunk actions, gutter drag, native text selection range,
 * floating selection toolbar, and keyboard registration hook layered on top
 * of `@miorin/workbench-ui/diff`.
 *
 * Written without JSX so `node --test` stubs that mock only `'react'` can load it.
 */

import { hunkRows, renderedHunks, splitRows, unifiedRows as baseUnifiedRows } from '@miorin/workbench-ui/diff'
import type { DiffHunk, DiffStyle, HunkActionsSlot, HunkRow, RenderSide, UnifiedRow } from '@miorin/workbench-ui/diff'
import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactElement,
} from 'react'
import { formatCount } from '../format.js'
import { findAncestor } from '../keys.js'
import type { ElementLike } from '../keys.js'
import { Button, Tooltip, useHasHostTooltip } from '../primitives.js'
import type { Translate } from '../translate.js'

/** Which comparison one hunk or line came from. */
export type DiffSide = 'staged' | 'unstaged'

/** The scope a rendered comparison belongs to. */
export type StageScope = DiffSide | 'commit' | 'untracked'

/** Where one rendered line may be staged from, in its comparison's coordinates. */
export interface LineOrigin {
  readonly side: DiffSide
  readonly hunk: number
  readonly line: number
}

/** One served hunk: header coordinates, lines, and optional merged staging origins. */
export interface VcsHunk extends DiffHunk {
  side?: DiffSide
  origins?: (LineOrigin | null)[]
}

/** A text comparison as the Host serves it. */
export interface VcsTextDiff {
  kind: 'text'
  path: string
  before: boolean
  after: boolean
  hunks: VcsHunk[]
  coarse?: boolean
  lineStaging?: boolean
  fingerprint?: string
  indexOid?: string
  newOid?: string
}

/** One changed line addressed for staging. */
export interface LineRef {
  hunk: number
  line: number
}

/** Where the view should return after a staging write. */
export interface StageMeta {
  hunk: number
  restoreTo: 'hunk' | 'line'
}

/** Write selected lines to the index; resolves to whether the write ran. */
export type StageLines = (fingerprint: string, lines: LineRef[], meta: StageMeta) => boolean | Promise<boolean>

/** One comparison's line-staging writer state. */
export interface StageSource {
  fingerprint: string | undefined
  onStageLines: StageLines | undefined
}

/** One hunk's registered staging actions. */
export interface HunkHandler {
  stage: (() => boolean | Promise<boolean>) | undefined
  unstage: (() => boolean | Promise<boolean>) | undefined
}

export type RegisterHunks = (handlers: (HunkHandler | null)[]) => void
export type RegisterSelectionClear = (clear: (() => boolean) | null) => void
export type InteractionChange = (interacting: boolean) => void
export type SelectionScope = object
export type SpanSide = RenderSide | 'both'

export interface RowSpan {
  from: number
  to: number
  side: SpanSide
}

export type LineDirection = 'stage' | 'unstage'

export interface LineCommands {
  readonly diff: object
  readonly side: SpanSide
  readonly selectable: boolean
  owns(element: unknown): boolean
  rowOf(element: unknown): number | undefined
  writable(direction: LineDirection, span: RowSpan): boolean
  write(direction: LineDirection, span: RowSpan): Promise<boolean> | undefined
  select(span: RowSpan | null): void
}

export type RegisterLines = (commands: LineCommands | null) => void

export type LineRangeEvent =
  | { kind: 'pointer'; side: RenderSide; anchor: Element | null; end: Element | null }
  | { kind: 'end' }

export type LineRangeChange = (event: LineRangeEvent) => void

export interface StageTarget {
  origin: LineOrigin
  checked: boolean
  key: string
  hunkPosition: number
  kind: HunkRow['kind']
  number: number
  label: string
}

export type RowTargets = readonly [StageTarget, ...StageTarget[]]

interface OrderedTarget {
  seq: number
  key: string
}

interface OrderedBySide {
  unified: OrderedTarget[]
  left: OrderedTarget[]
  right: OrderedTarget[]
}

interface HunkSpec {
  position: number
  mixed: boolean
  hasStage: boolean
  hasUnstage: boolean
  stageable: boolean
  unstageable: boolean
  stage: (() => Promise<boolean>) | undefined
  unstage: (() => Promise<boolean>) | undefined
  shortcuts: string | undefined
}

type ApplicableStageSource = StageSource & { onStageLines: StageLines; fingerprint: string }

interface DiffSelection {
  mode: 'gutter' | 'text' | 'range'
  side: string
  keys: string[]
  top: number
}

interface GutterDrag {
  pointerId: number
  side: RenderSide
  startSeq: number
  currentSeq: number
  moved: boolean
}

interface PointerEndEvent {
  type: string
  pointerId?: number
}

function lineStageGlyph(direction: 'stage' | 'unstage') {
  return h('svg', {
    className: 'vcs-diff-line-stage-icon',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'aria-hidden': 'true',
  }, h('path', {
    d: direction === 'stage' ? 'M8 3.5v9M3.5 8h9' : 'M3.5 8h9',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
  }))
}

function plainNumber(number: number | undefined, seq: number, side: RenderSide) {
  return h('span', {
    className: 'vcs-diff-number',
    'data-stage-row-seq': seq,
    'data-stage-side': side,
  }, number ?? '')
}

function floatingTop(root: HTMLElement | null, anchor: Element | null): number {
  if (root === null || anchor === null) return 8
  if (typeof root.getBoundingClientRect !== 'function' || typeof anchor.getBoundingClientRect !== 'function') return 8
  const rootRect = root.getBoundingClientRect()
  const anchorRect = anchor.getBoundingClientRect()
  const below = anchorRect.bottom - rootRect.top + 4
  const maxTop = Math.max(8, (root.clientHeight || rootRect.height || 0) - 34)
  if (below <= maxTop) return Math.max(8, below)
  const above = anchorRect.top - rootRect.top - 32
  return Math.max(8, Math.min(maxTop, above))
}

function nativeDiffSelection(body: HTMLElement | null): Selection | null {
  if (body === null) return null
  const selection = body.ownerDocument?.getSelection?.() ?? globalThis.window?.getSelection?.()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  for (let index = 0; index < selection.rangeCount; index += 1) {
    if (selection.getRangeAt(index).intersectsNode?.(body)) return selection
  }
  return null
}

/** Check whether two lines of a VCS hunk may merge into a unified rewrite row. */
export function sameOriginSide(hunk: VcsHunk, delLine: number, addLine: number): boolean {
  return hunk.origins?.[delLine]?.side === hunk.origins?.[addLine]?.side
}

/** Unified rows respecting VCS merged staging sides. */
export function unifiedRows(hunk: VcsHunk, style: DiffStyle): UnifiedRow[] {
  return baseUnifiedRows(hunk, style, (from, to) => sameOriginSide(hunk, from, to))
}

export interface UseDiffLineSelectionParams {
  diff: VcsTextDiff
  split: boolean
  wrap: boolean
  diffStyle: DiffStyle
  onStageLines?: StageLines | undefined
  stageScope?: StageScope | undefined
  stageDisabled?: boolean | undefined
  stageSources?: Partial<Record<DiffSide, StageSource>> | undefined
  showStageState?: boolean | undefined
  onRegisterHunks?: RegisterHunks | undefined
  onRegisterSelectionClear?: RegisterSelectionClear | undefined
  onRegisterLines?: RegisterLines | undefined
  onLineRange?: LineRangeChange | undefined
  onInteractionChange?: InteractionChange | undefined
  selectionScope?: SelectionScope | undefined
  t: Translate
  locale?: string | undefined
}

/** Bind VCS line staging, range selection, and hunk handlers for one rendered diff. */
export function useDiffLineSelection({
  diff,
  split,
  wrap,
  diffStyle,
  onStageLines,
  stageScope,
  stageDisabled,
  stageSources,
  showStageState,
  onRegisterHunks,
  onRegisterSelectionClear,
  onRegisterLines,
  onLineRange,
  onInteractionChange,
  selectionScope,
  t,
  locale,
}: UseDiffLineSelectionParams) {
  const { hunks, truncated } = useMemo(() => renderedHunks(diff.hunks), [diff.hunks])
  const unified = useMemo(() => (split ? [] : hunks.map(hunk => unifiedRows(hunk, diffStyle))), [diffStyle, hunks, split])
  const rootRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const hostTooltip = useHasHostTooltip()
  const [selection, setSelection] = useState<DiffSelection | null>(null)
  const dragRef = useRef<GutterDrag | null>(null)
  const gutterReleaseRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastAnchorRef = useRef<{ side: string; seq: number } | null>(null)
  const suppressClickRef = useRef(false)
  const selectingSideRef = useRef<string | null>(null)
  const textPointerRef = useRef<number | null>(null)
  const selectionRef = useRef<DiffSelection | null>(null)
  const pendingWritesRef = useRef(new Set<object>())
  const interactionRef = useRef(false)

  const reportInteraction = useCallback(() => {
    if (onInteractionChange === undefined) return
    const body = bodyRef.current
    const active = body !== null && (dragRef.current !== null || gutterReleaseRef.current !== null
      || textPointerRef.current !== null || selectionRef.current !== null || pendingWritesRef.current.size > 0
      || nativeDiffSelection(body) !== null)
    if (active === interactionRef.current) return
    interactionRef.current = active
    onInteractionChange(active)
  }, [onInteractionChange])

  const canStage = Boolean(showStageState) || (!truncated && diff.lineStaging === true
    && typeof diff.fingerprint === 'string' && typeof onStageLines === 'function')

  const { stageTargets, targetByKey, orderedBySide } = useMemo((): {
    stageTargets: Map<string, StageTarget>[]
    targetByKey: Map<string, StageTarget>
    orderedBySide: OrderedBySide
  } => {
    const byKey = new Map<string, StageTarget>()
    const bySide: OrderedBySide = { unified: [], left: [], right: [] }
    if (!canStage) return { stageTargets: [], targetByKey: byKey, orderedBySide: bySide }
    const maps = hunks.map((hunk, position) => {
      const targets = new Map<string, StageTarget>()
      hunkRows(hunk).forEach((row, line) => {
        if (row.kind === 'context') return
        const side: DiffSide = stageScope === 'staged' || stageScope === 'unstaged' ? stageScope : 'unstaged'
        const origin: LineOrigin = hunk.origins?.[line] ?? { side, hunk: position, line }
        const checked = origin.side === 'staged'
        const action = t(checked ? 'stage.unstageLine' : 'stage.stageLine')
        const number = row.kind === 'add' ? row.new : row.old
        const description = t(row.kind === 'add' ? 'stage.addedLine' : 'stage.deletedLine', { number: formatCount(number, locale) })
        const key = `${position}:${line}`
        const item: StageTarget = {
          origin,
          checked,
          key,
          hunkPosition: position,
          kind: row.kind,
          number,
          label: `${action} · ${description}`,
        }
        targets.set(`${row.kind}:${number}`, item)
        byKey.set(key, item)
      })
      return targets
    })
    let unifiedSeq = 0
    let splitSeq = 0
    hunks.forEach((hunk, position) => {
      const targets = maps[position]
      unified[position]?.forEach(row => {
        for (const line of row.kind === 'rewrite' ? [row.del, row.add] : [row.line]) {
          const key = `${position}:${line}`
          if (byKey.has(key)) bySide.unified.push({ seq: unifiedSeq, key })
        }
        unifiedSeq += 1
      })
      splitRows(hunk).forEach(row => {
        for (const side of ['left', 'right'] as const) {
          const cell = row[side]
          if (cell !== undefined && cell.kind !== 'context') {
            const target = targets.get(`${cell.kind}:${cell.no}`)
            if (target !== undefined) bySide[side].push({ seq: splitSeq, key: target.key })
          }
        }
        splitSeq += 1
      })
    })
    return { stageTargets: maps, targetByKey: byKey, orderedBySide: bySide }
  }, [canStage, hunks, locale, stageScope, t, unified])

  const rangeListener = useRef(onLineRange)
  rangeListener.current = onLineRange
  const endRange = useCallback(() => { rangeListener.current?.({ kind: 'end' }) }, [])

  useLayoutEffect(() => {
    const body = bodyRef.current
    setSelection(null)
    endRange()
    dragRef.current = null
    textPointerRef.current = null
    selectingSideRef.current = null
    lastAnchorRef.current = null
    selectionRef.current = null
    pendingWritesRef.current = new Set<object>()
    if (body !== null) delete body.dataset.selectingSide
    return () => {
      clearTimeout(gutterReleaseRef.current ?? undefined)
      gutterReleaseRef.current = null
      suppressClickRef.current = false
      if (interactionRef.current) onInteractionChange?.(false)
      interactionRef.current = false
      nativeDiffSelection(body)?.removeAllRanges()
    }
  }, [diff, split, wrap, diffStyle, selectionScope, onInteractionChange, endRange])

  useLayoutEffect(() => {
    selectionRef.current = selection
    reportInteraction()
  }, [selection, reportInteraction])

  const clearSelection = useCallback(() => {
    const native = nativeDiffSelection(bodyRef.current)
    if (selection === null && native === null && dragRef.current === null) return false
    setSelection(null)
    endRange()
    dragRef.current = null
    native?.removeAllRanges()
    reportInteraction()
    return true
  }, [selection, endRange, reportInteraction])

  useLayoutEffect(() => {
    if (onRegisterSelectionClear === undefined) return undefined
    onRegisterSelectionClear(clearSelection)
    return () => { onRegisterSelectionClear(null) }
  }, [clearSelection, onRegisterSelectionClear])

  useEffect(() => {
    if (selection === null || typeof window === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const body = bodyRef.current
      if (body !== null) {
        const tree = findAncestor(body, null, (node: ElementLike) => node?.dataset?.zone === 'tree')
        if (tree !== null && tree.contains?.(event.target)) return
      }
      event.preventDefault()
      clearSelection()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [clearSelection, selection])

  const sourceFor = useCallback((side: DiffSide): StageSource | undefined => {
    if (stageSources !== undefined) return stageSources[side]
    return { onStageLines, fingerprint: diff.lineStaging === true ? diff.fingerprint : undefined }
  }, [diff.fingerprint, diff.lineStaging, onStageLines, stageSources])

  const canApply = useCallback((source: StageSource | undefined): source is ApplicableStageSource => !stageDisabled && !truncated
    && typeof source?.onStageLines === 'function' && typeof source?.fingerprint === 'string', [stageDisabled, truncated])

  const applyChanges = useCallback(async (source: StageSource | undefined, lines: LineRef[], meta: StageMeta): Promise<boolean> => {
    if (!canApply(source) || lines.length === 0) return false
    const pendingWrites = pendingWritesRef.current
    const write: object = {}
    pendingWrites.add(write)
    reportInteraction()
    try {
      return await source.onStageLines(source.fingerprint, lines, meta)
    } finally {
      pendingWrites.delete(write)
      reportInteraction()
    }
  }, [canApply, reportInteraction])

  const hunkSpecs = useMemo((): (HunkSpec | null)[] => hunks.map((_, position) => {
    const targets = stageTargets[position]
    if (targets === undefined || targets.size === 0) return null
    const changes = [...targets.values()]
    const unstaged = changes.filter(change => !change.checked)
    const staged = changes.filter(change => change.checked)
    const stageSource = unstaged.length > 0 ? sourceFor(unstaged[0].origin.side) : undefined
    const unstageSource = staged.length > 0 ? sourceFor(staged[0].origin.side) : undefined
    const stageable = unstaged.length > 0 && canApply(stageSource)
    const unstageable = staged.length > 0 && canApply(unstageSource)
    const stageLinesPayload = unstaged.map(({ origin }): LineRef => ({ hunk: origin.hunk, line: origin.line }))
    const unstageLinesPayload = staged.map(({ origin }): LineRef => ({ hunk: origin.hunk, line: origin.line }))
    const meta: StageMeta = { hunk: position, restoreTo: 'hunk' }
    const stage = unstaged.length > 0 ? () => applyChanges(stageSource, stageLinesPayload, meta) : undefined
    const unstage = staged.length > 0 ? () => applyChanges(unstageSource, unstageLinesPayload, meta) : undefined
    const mixed = unstaged.length > 0 && staged.length > 0
    const shortcuts = [stageable ? 's' : null, unstageable ? 'u' : null].filter(Boolean).join(' ') || undefined
    return { position, mixed, hasStage: unstaged.length > 0, hasUnstage: staged.length > 0, stageable, unstageable, stage, unstage, shortcuts }
  }), [applyChanges, canApply, hunks, sourceFor, stageTargets])

  useLayoutEffect(() => {
    if (onRegisterHunks === undefined) return undefined
    onRegisterHunks(hunkSpecs.map(spec => (spec === null
      ? null
      : { stage: spec.hasStage ? spec.stage : undefined, unstage: spec.hasUnstage ? spec.unstage : undefined })))
    return () => { onRegisterHunks([]) }
  }, [hunkSpecs, onRegisterHunks])

  const renderHunkActions = (position: number): HunkActionsSlot | null => {
    const spec = hunkSpecs[position]
    if (spec === null || spec === undefined) return null
    const number = formatCount(position + 1, locale)
    const buttons: ReactElement[] = []
    const pushHunkButton = (direction: 'stage' | 'unstage', label: string, text: string, enabled: boolean, run?: () => Promise<boolean>) => {
      buttons.push(h(
        Tooltip,
        { key: direction, label, side: 'top', delayMs: 250, maxWidth: 320 },
        h('button', {
          type: 'button',
          className: 'vcs-diff-hunk-btn',
          tabIndex: -1,
          'data-stage-hunk': position,
          'data-stage-direction': direction,
          'aria-label': label,
          'aria-disabled': !enabled ? 'true' : undefined,
          onMouseDown: (event: ReactMouseEvent) => { event.preventDefault() },
          onKeyDown: (event: ReactKeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation() },
          onClick: (event: ReactMouseEvent) => {
            event.stopPropagation()
            if (enabled) void run?.()
          },
        }, text),
      ))
    }
    if (spec.hasStage) {
      pushHunkButton(
        'stage',
        t(spec.mixed ? 'stage.stageRemainingHunk' : 'stage.stageHunk', { number }),
        t(spec.mixed ? 'stage.stageRemainingHunkButton' : 'stage.stageHunkButton'),
        spec.stageable,
        spec.stage,
      )
    }
    if (spec.hasUnstage) {
      pushHunkButton('unstage', t('stage.unstageHunk', { number }), t('stage.unstageHunkButton'), spec.unstageable, spec.unstage)
    }
    if (buttons.length === 0) return null
    return { keyShortcuts: spec.shortcuts, node: h('span', { className: 'vcs-diff-hunk-actions' }, buttons) }
  }

  const keysInRange = useCallback((side: SpanSide, startSeq: number, endSeq: number): string[] => {
    const low = Math.min(startSeq, endSeq)
    const high = Math.max(startSeq, endSeq)
    const list = side === 'both'
      ? [...orderedBySide.left, ...orderedBySide.right].sort((a, b) => a.seq - b.seq)
      : orderedBySide[side] ?? []
    return list.filter(entry => entry.seq >= low && entry.seq <= high).map(entry => entry.key)
  }, [orderedBySide])

  const rowElementFor = useCallback((side: SpanSide, seq: number): Element | null => {
    const body = bodyRef.current
    if (body === null) return null
    return body.querySelector(`[data-diff-row-seq="${seq}"][data-diff-side="${side}"]`)
      ?? body.querySelector(`[data-diff-row-seq="${seq}"]`)
  }, [])

  const applyGutterRange = useCallback((side: RenderSide, startSeq: number, endSeq: number): void => {
    const keys = keysInRange(side, startSeq, endSeq)
    if (keys.length === 0) {
      setSelection(null)
      endRange()
      return
    }
    const anchorEl = rowElementFor(side, Math.max(startSeq, endSeq))
    setSelection({ mode: 'gutter', side, keys, top: floatingTop(rootRef.current, anchorEl) })
    rangeListener.current?.({ kind: 'pointer', side, anchor: rowElementFor(side, startSeq), end: rowElementFor(side, endSeq) })
  }, [endRange, keysInRange, rowElementFor])

  const spanTargets = useCallback((direction: LineDirection, span: RowSpan): StageTarget[] => (
    keysInRange(span.side, span.from, span.to)
      .map(key => targetByKey.get(key))
      .filter((target): target is StageTarget => target !== undefined && target.checked === (direction === 'unstage'))
  ), [keysInRange, targetByKey])

  const lineCommands = useMemo((): LineCommands => ({
    diff,
    side: split ? 'both' : 'unified',
    selectable: canStage,
    owns: element => bodyRef.current?.contains(element as Node) === true,
    rowOf: element => {
      const stop = findAncestor(element, bodyRef.current, (node: ElementLike) => node?.dataset?.diffStop === 'line')
      if (stop === null) return undefined
      const own = stop.dataset?.diffRowSeq ?? stop.querySelector?.('[data-diff-row-seq]')?.dataset?.diffRowSeq
      const seq = Number(own)
      return own === undefined || !Number.isInteger(seq) ? undefined : seq
    },
    writable: (direction, span) => {
      const targets = spanTargets(direction, span)
      return targets.length > 0 && canApply(sourceFor(targets[0].origin.side))
    },
    write: (direction, span) => {
      const targets = spanTargets(direction, span)
      if (targets.length === 0) return undefined
      const source = sourceFor(targets[0].origin.side)
      if (!canApply(source)) return undefined
      setSelection(null)
      nativeDiffSelection(bodyRef.current)?.removeAllRanges()
      const payload = targets.map(({ origin }): LineRef => ({ hunk: origin.hunk, line: origin.line }))
      return applyChanges(source, payload, { hunk: targets[0].hunkPosition, restoreTo: 'line' })
    },
    select: span => {
      const keys = span === null ? [] : keysInRange(span.side, span.from, span.to)
      if (span === null || keys.length === 0) {
        setSelection(previous => (previous === null ? previous : null))
        return
      }
      const end = rowElementFor(span.side === 'both' ? 'left' : span.side, Math.max(span.from, span.to))
      setSelection({ mode: 'range', side: span.side, keys, top: floatingTop(rootRef.current, end) })
    },
  }), [applyChanges, canApply, canStage, diff, keysInRange, rowElementFor, sourceFor, spanTargets, split])

  useLayoutEffect(() => {
    if (onRegisterLines === undefined) return undefined
    onRegisterLines(lineCommands)
    return () => { onRegisterLines(null) }
  }, [lineCommands, onRegisterLines])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onPointerMove = (event: PointerEvent): void => {
      const drag = dragRef.current
      if (drag === null || event.pointerId !== drag.pointerId) return
      const doc = bodyRef.current?.ownerDocument
      const hit = doc?.elementFromPoint?.(event.clientX, event.clientY)
      const cell = hit === null || hit === undefined
        ? null
        : findAncestor(hit, bodyRef.current, (node: ElementLike) => node?.dataset?.stageRowSeq !== undefined)
      if (cell === null || cell.dataset?.stageSide !== drag.side) return
      const seq = Number(cell.dataset?.stageRowSeq)
      if (!Number.isFinite(seq) || seq === drag.currentSeq) return
      drag.currentSeq = seq
      drag.moved = true
      applyGutterRange(drag.side, drag.startSeq, seq)
    }
    const onPointerUp = (event: PointerEndEvent): void => {
      const drag = dragRef.current
      if (drag === null || (event.type !== 'blur' && event.pointerId !== drag.pointerId)) return
      dragRef.current = null
      if (drag.moved) {
        suppressClickRef.current = true
        lastAnchorRef.current = { side: drag.side, seq: drag.currentSeq }
      }
      clearTimeout(gutterReleaseRef.current ?? undefined)
      gutterReleaseRef.current = setTimeout(() => {
        gutterReleaseRef.current = null
        suppressClickRef.current = false
        reportInteraction()
      }, 0)
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerUp)
    window.addEventListener('blur', onPointerUp)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      window.removeEventListener('blur', onPointerUp)
    }
  }, [applyGutterRange, reportInteraction])

  const syncTextSelection = useCallback((): void => {
    const body = bodyRef.current
    if (body === null || !canStage || typeof window === 'undefined') return
    const native = window.getSelection?.()
    if (native === null || native === undefined || native.isCollapsed || native.rangeCount === 0) {
      setSelection(prev => (prev?.mode === 'text' ? null : prev))
      return
    }
    const range = native.getRangeAt(0)
    if (!body.contains?.(range.startContainer) || !body.contains?.(range.endContainer)) {
      setSelection(prev => (prev?.mode === 'text' ? null : prev))
      return
    }
    const startRowEl = findAncestor(
      range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement,
      body,
      (node: ElementLike) => node?.dataset?.diffRowSeq !== undefined,
    )
    const activeSide = selectingSideRef.current ?? startRowEl?.dataset?.diffSide ?? 'unified'
    const rowNodes = Array.from(body.querySelectorAll<HTMLElement>('[data-diff-row-seq]'))
    const intersected: HTMLElement[] = []
    for (const node of rowNodes) {
      if (split && node.dataset?.diffSide !== activeSide) continue
      if (typeof range.intersectsNode === 'function' && !range.intersectsNode(node)) continue
      intersected.push(node)
    }
    if (intersected.length < 2) {
      setSelection(prev => (prev?.mode === 'text' ? null : prev))
      return
    }
    const rows = new Set(intersected.map(node => Number(node.dataset.diffRowSeq)))
    const keys = (orderedBySide[activeSide as RenderSide] ?? []).filter(entry => rows.has(entry.seq)).map(entry => entry.key)
    if (keys.length === 0) {
      setSelection(prev => (prev?.mode === 'text' ? null : prev))
      return
    }
    setSelection({ mode: 'text', side: activeSide, keys, top: floatingTop(rootRef.current, intersected.at(-1) ?? null) })
  }, [canStage, orderedBySide, split])

  useEffect(() => {
    const doc = bodyRef.current?.ownerDocument
    const view = doc?.defaultView ?? globalThis.window
    if (!view || (!canStage && onInteractionChange === undefined)) return undefined
    const onSelectionChange = () => {
      if (dragRef.current !== null) return
      if (selectionRef.current?.mode === 'text' && nativeDiffSelection(bodyRef.current) === null) {
        setSelection(previous => (previous?.mode === 'text' ? null : previous))
      }
      reportInteraction()
    }
    const onWindowPointerUp = (event: PointerEndEvent): void => {
      if (textPointerRef.current !== null && event.type !== 'blur' && event.pointerId !== textPointerRef.current) return
      if (bodyRef.current !== null) delete bodyRef.current.dataset.selectingSide
      if (event.type === 'pointerup') syncTextSelection()
      selectingSideRef.current = null
      textPointerRef.current = null
      reportInteraction()
    }
    doc?.addEventListener('selectionchange', onSelectionChange)
    view.addEventListener('pointerup', onWindowPointerUp)
    view.addEventListener('pointercancel', onWindowPointerUp)
    view.addEventListener('blur', onWindowPointerUp)
    return () => {
      doc?.removeEventListener('selectionchange', onSelectionChange)
      view.removeEventListener('pointerup', onWindowPointerUp)
      view.removeEventListener('pointercancel', onWindowPointerUp)
      view.removeEventListener('blur', onWindowPointerUp)
    }
  }, [canStage, onInteractionChange, reportInteraction, syncTextSelection])

  const handleNumberPointerDown = (event: ReactPointerEvent<HTMLSpanElement>, targets: RowTargets, seq: number, side: RenderSide): void => {
    if (event.button !== undefined && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    if (!canApply(sourceFor(targets[0].origin.side))) return
    nativeDiffSelection(bodyRef.current)?.removeAllRanges()
    if (event.shiftKey && lastAnchorRef.current !== null && lastAnchorRef.current.side === side) {
      suppressClickRef.current = true
      setTimeout(() => { suppressClickRef.current = false }, 0)
      applyGutterRange(side, lastAnchorRef.current.seq, seq)
      return
    }
    if (event.pointerType === 'touch') {
      suppressClickRef.current = true
      setTimeout(() => { suppressClickRef.current = false }, 0)
      setSelection(prev => {
        const nextSet = new Set(prev?.mode === 'gutter' && prev.side === side ? prev.keys : [])
        const drop = nextSet.has(targets[0].key)
        for (const { key } of targets) {
          if (drop) nextSet.delete(key)
          else nextSet.add(key)
        }
        if (nextSet.size === 0) return null
        const keys = (orderedBySide[side] ?? []).map(item => item.key).filter(key => nextSet.has(key))
        return { mode: 'gutter', side, keys, top: floatingTop(rootRef.current, rowElementFor(side, seq)) }
      })
      lastAnchorRef.current = { side, seq }
      return
    }
    dragRef.current = { pointerId: event.pointerId, side, startSeq: seq, currentSeq: seq, moved: false }
    reportInteraction()
  }

  const handleNumberPointerEnter = (seq: number, side: RenderSide): void => {
    const drag = dragRef.current
    if (drag === null || drag.side !== side || seq === drag.currentSeq) return
    drag.currentSeq = seq
    drag.moved = true
    applyGutterRange(side, drag.startSeq, seq)
  }

  const handleLineButtonClick = (event: ReactMouseEvent<HTMLButtonElement>, targets: RowTargets, seq: number, side: RenderSide): void => {
    event.stopPropagation()
    if (suppressClickRef.current) return
    const source = sourceFor(targets[0].origin.side)
    if (!canApply(source)) return
    if (event.shiftKey && lastAnchorRef.current !== null && lastAnchorRef.current.side === side) {
      applyGutterRange(side, lastAnchorRef.current.seq, seq)
      return
    }
    lastAnchorRef.current = { side, seq }
    setSelection(null)
    endRange()
    void applyChanges(source, targets.map(({ origin }): LineRef => ({ hunk: origin.hunk, line: origin.line })), {
      hunk: targets[0].hunkPosition,
      restoreTo: 'line',
    })
  }

  const onBodyPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const target = event.target
    if (findAncestor(target, bodyRef.current, (node: ElementLike) => node?.classList?.contains?.('vcs-diff-selection-bar') === true)) return
    if (findAncestor(target, bodyRef.current, (node: ElementLike) => node?.dataset?.lineStageable !== undefined)) return
    if (selection?.mode === 'gutter' || selection?.mode === 'range') {
      setSelection(null)
      endRange()
    }
    if (onInteractionChange !== undefined && event.button === 0
      && findAncestor(target, bodyRef.current, (node: ElementLike) => node?.dataset?.diffRowSeq !== undefined) !== null) {
      textPointerRef.current = event.pointerId
      reportInteraction()
    }
    if (split) {
      const cell = findAncestor(target, bodyRef.current, (node: ElementLike) => node?.dataset?.diffSide !== undefined)
      const side = cell?.dataset?.diffSide ?? null
      selectingSideRef.current = side
      if (wrap && side !== null && bodyRef.current?.dataset !== undefined) {
        bodyRef.current.dataset.selectingSide = side
      }
    }
  }

  const onBodyClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (suppressClickRef.current) event.stopPropagation()
  }

  const selectedSet = useMemo(() => new Set(selection?.keys ?? []), [selection])

  const getRowAttributes = (position: number, kind: HunkRow['kind'] | undefined, number: number | undefined) => {
    if (kind === undefined || kind === 'context') return undefined
    const target = stageTargets[position]?.get(`${kind}:${number}`)
    if (target === undefined) return undefined
    return {
      'data-stage-state': showStageState ? (target.checked ? 'staged' : 'unstaged') : undefined,
      'data-line-selected': selectedSet.has(target.key) ? '' : undefined,
    }
  }

  const stageNumber = (targets: RowTargets, label: string, number: number | undefined, seq: number, side: RenderSide) => {
    const disabled = !canApply(sourceFor(targets[0].origin.side))
    const direction: 'stage' | 'unstage' = targets[0].checked ? 'unstage' : 'stage'
    return h(
      'span',
      {
        className: 'vcs-diff-number vcs-diff-number-stageable',
        'data-line-stageable': '',
        'data-stage-row-seq': seq,
        'data-stage-side': side,
        onPointerDown: (event: ReactPointerEvent<HTMLSpanElement>) => { handleNumberPointerDown(event, targets, seq, side) },
        onPointerEnter: () => { handleNumberPointerEnter(seq, side) },
      },
      h('span', { className: 'vcs-diff-number-text', 'aria-hidden': 'true' }, number ?? ''),
      h(
        'button',
        {
          type: 'button',
          className: 'vcs-diff-line-stage',
          tabIndex: -1,
          'data-stage-line': targets.map(({ key }) => key).join(' '),
          'data-stage-direction': direction,
          'aria-label': label,
          'aria-disabled': disabled || undefined,
          title: hostTooltip ? undefined : label,
          'data-vcs-tip': hostTooltip ? label : undefined,
          onClick: (event: ReactMouseEvent<HTMLButtonElement>) => { handleLineButtonClick(event, targets, seq, side) },
        },
        lineStageGlyph(direction),
      ),
    )
  }

  const renderLineNumber = (position: number, kind: HunkRow['kind'] | undefined, number: number | undefined, seq: number, side: RenderSide) => {
    const target = kind === undefined || kind === 'context' ? undefined : stageTargets[position]?.get(`${kind}:${number}`)
    return target === undefined ? plainNumber(number, seq, side) : stageNumber([target], target.label, number, seq, side)
  }

  const renderRewriteNumber = (position: number, row: UnifiedRow & { kind: 'rewrite' }, number: number, seq: number) => {
    const del = targetByKey.get(`${position}:${row.del}`)
    const add = targetByKey.get(`${position}:${row.add}`)
    if (del === undefined || add === undefined) return plainNumber(number, seq, 'unified')
    const action = t(add.checked ? 'stage.unstageLine' : 'stage.stageLine')
    const label = `${action} · ${t('stage.rewrittenLine', { number: formatCount(row.new, locale) })}`
    return stageNumber([del, add], label, number, seq, 'unified')
  }

  const selectionBar = useMemo((): ReactElement | null => {
    if (selection === null || selection.keys.length === 0) return null
    const toStage: StageTarget[] = []
    const toUnstage: StageTarget[] = []
    for (const key of selection.keys) {
      const target = targetByKey.get(key)
      if (target === undefined) continue
      if (target.checked) toUnstage.push(target)
      else toStage.push(target)
    }
    const buttons: ReactElement[] = []
    const pushSelectionButton = (direction: 'stage' | 'unstage', targets: StageTarget[], key: string) => {
      if (targets.length === 0) return
      const source = sourceFor(targets[0].origin.side)
      const disabled = !canApply(source)
      buttons.push(h(
        Tooltip,
        { key: direction, shortcutKeys: [direction === 'stage' ? 's' : 'u'], side: 'top', delayMs: 250 },
        h(Button, {
          variant: direction === 'stage' ? 'primary' : 'outline',
          size: 'sm',
          className: 'vcs-diff-selection-btn',
          'data-stage-selection': direction,
          'aria-disabled': disabled || undefined,
          onMouseDown: (event: ReactMouseEvent) => { event.preventDefault() },
          onClick: (event: ReactMouseEvent) => {
            event.stopPropagation()
            if (disabled) return
            const payload = targets.map(({ origin }): LineRef => ({ hunk: origin.hunk, line: origin.line }))
            const hunkPosition = targets[0].hunkPosition
            clearSelection()
            void applyChanges(source, payload, { hunk: hunkPosition, restoreTo: 'line' })
          },
        }, t(key, { count: formatCount(targets.length, locale) })),
      ))
    }
    pushSelectionButton('stage', toStage, 'stage.stageSelected')
    pushSelectionButton('unstage', toUnstage, 'stage.unstageSelected')
    if (buttons.length === 0) return null
    return h('div', {
      className: 'vcs-diff-selection-bar',
      role: 'toolbar',
      style: { top: `${selection.top}px` },
      onMouseDown: (event: ReactMouseEvent) => { event.preventDefault() },
    }, buttons)
  }, [applyChanges, canApply, clearSelection, locale, selection, sourceFor, t, targetByKey])

  return {
    rootRef,
    bodyRef,
    bodyAttributes: { 'data-line-staging': canStage || undefined },
    onBodyPointerDown,
    onBodyClick,
    renderHunkActions,
    renderLineNumber,
    renderRewriteNumber,
    getRowAttributes,
    overlay: selectionBar,
  }
}

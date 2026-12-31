/** The scroll window, the open row's room, roving focus, and movement keys every timeline shares. */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { UIEvent } from 'react'
import { BACK, DOWN, FORWARD, isDiscreteActionButton, isEditableTarget, movement, pageStep, unmodified, UP } from '../keys.js'
import { DEFAULT_ROW_HEIGHT, TWO_LINE_ROW_HEIGHT } from './layout.js'
import { OPEN_ROW_EXTRA, rowAt, rowTop } from './rows.js'
import type { RowGap } from './rows.js'

const RENDER_BUFFER_ROWS = 10

/** The keyboard event fields both DOM and React events carry. */
export interface TimelineKeyEvent {
  key: string
  isComposing?: boolean
  shiftKey: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  target: EventTarget | null
  preventDefault(): void
  getModifierState?: ((...args: never[]) => boolean)
}

export interface TimelineControl {
  restoreFocus: () => boolean
  revealSelection: () => void
  handleKeyDown: (event: TimelineKeyEvent) => boolean
}

interface TimelineNavigationOptions {
  /** What each row is, in order. The first visible row keeps its place when the rows around it change. */
  keys: readonly string[]
  /** The height of a row, where it is not one line; such a list opens no row. */
  rowHeight?: number
  focusRow: number
  selectedRow: number
  /** What the selected row stands for; the view follows it when it changes. */
  selection: string | null | undefined
  /** The row that shows its step below it, or -1. */
  openRow?: number
  /** Allow saved scroll to restore once the rows it describes have loaded. */
  readyToRestore: boolean
  initialScrollTop: number
  onScrollOffset?: (top: number) => void
  onMove: (delta: number) => void
  /** Read the selected row's step. */
  onOpen: () => void
  /** Close the open row's step. */
  onClose?: () => void
  control?: { current: TimelineControl | null }
  /** Only explicit moves scroll to the selection; without it, every new selection does. */
  scrollRequest?: number
  topInset?: number
  unshifted?: boolean
  onKey?: (event: TimelineKeyEvent) => boolean
}

export function useTimelineNavigation({
  keys, rowHeight = DEFAULT_ROW_HEIGHT, focusRow, selectedRow, selection, openRow: wantedRow = -1, readyToRestore, initialScrollTop, onScrollOffset,
  onMove, onOpen, onClose, control, scrollRequest, topInset = 0, unshifted = false, onKey,
}: TimelineNavigationOptions) {
  const rowCount = keys.length
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const [visibleFirst, setVisibleFirst] = useState(0)
  const [viewport, setViewport] = useState(0)
  const [step, setStep] = useState<HTMLElement | null>(null)
  const [room, setRoom] = useState(OPEN_ROW_EXTRA)
  const openRow = wantedRow < rowCount ? wantedRow : -1
  const gap = useMemo<RowGap | null>(() => (openRow < 0 ? null : { after: openRow, height: room }), [openRow, room])
  const gapRef = useRef(gap)
  gapRef.current = gap
  const latestTop = useRef(0)
  const restoreRef = useRef<number | null>(initialScrollTop)
  const drawn = useRef({ keys, gap })
  const onScrollOffsetRef = useRef(onScrollOffset)
  onScrollOffsetRef.current = onScrollOffset
  const selectedRef = useRef(selectedRow)
  selectedRef.current = selectedRow
  const recordScroll = useCallback((top: number) => {
    latestTop.current = top
    setVisibleFirst(rowAt(top, gapRef.current, rowHeight))
    onScrollOffsetRef.current?.(top)
  }, [rowHeight])
  const setScroll = useCallback((element: HTMLDivElement, top: number) => {
    element.scrollTop = top
    recordScroll(element.scrollTop)
  }, [recordScroll])
  const onScroll = (event: UIEvent<HTMLDivElement>) => { recordScroll(event.currentTarget.scrollTop) }

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (element === null) return undefined
    const measure = () => { setViewport(element.clientHeight) }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])

  // The step sizes itself; the rows after it and the lanes beside it follow.
  useLayoutEffect(() => {
    if (step === null) return undefined
    const measure = () => {
      const height = OPEN_ROW_EXTRA + step.offsetHeight
      rowsRef.current?.style.setProperty('--vcs-open-room', `${height}px`)
      setRoom(height)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(step)
    return () => { observer.disconnect() }
  }, [step])

  useEffect(() => {
    const element = scrollRef.current
    if (element === null || restoreRef.current === null || !readyToRestore) return
    // Past the open row the position belongs to its step, which restores it by its own rows.
    const own = gapRef.current === null ? Infinity : rowTop(gapRef.current.after, gapRef.current, rowHeight)
    if (restoreRef.current <= own || element.scrollTop < own) setScroll(element, Math.min(restoreRef.current, own))
    else recordScroll(element.scrollTop)
    restoreRef.current = null
  }, [readyToRestore, recordScroll, rowHeight, setScroll])

  // Rows arrive, and steps open, close, and grow. The row just chosen stays where it was
  // pressed; otherwise the first visible row stays, with the reader's place in its step.
  // A list at its very top stays there, so new rows show as they arrive.
  useLayoutEffect(() => {
    const previous = drawn.current
    drawn.current = { keys, gap }
    const element = scrollRef.current
    if (element === null || restoreRef.current !== null || (previous.keys === keys && previous.gap === gap)) return
    const top = latestTop.current
    const opened = gap === null ? undefined : keys[gap.after]
    const closed = previous.gap === null ? undefined : previous.keys[previous.gap.after]
    const chosen = opened === undefined || opened === closed ? -1 : previous.keys.indexOf(opened)
    const chosenAt = rowTop(chosen, previous.gap, rowHeight) - top
    const from = chosen >= 0 && chosenAt >= 0 && chosenAt < element.clientHeight ? chosen : rowAt(top, previous.gap, rowHeight)
    const to = keys.indexOf(previous.keys[from])
    // A step that closes around the reader leaves its row at the top.
    const offset = to >= 0 && previous.gap?.after === from && gap?.after !== to
      ? Math.min(0, top - rowTop(from, previous.gap, rowHeight)) : top - rowTop(from, previous.gap, rowHeight)
    const next = to < 0 || (top === 0 && from !== chosen) ? top : rowTop(to, gap, rowHeight) + offset
    // An unmoved view may already have been scrolled by the step itself.
    if (next === top) recordScroll(element.scrollTop)
    else setScroll(element, next)
  }, [gap, keys, recordScroll, rowHeight, setScroll])

  const follow = scrollRequest ?? (selectedRow < 0 ? null : selection)
  const revealSelection = useCallback(() => {
    const element = scrollRef.current
    const selected = selectedRef.current
    if (element === null || selected < 0 || element.clientHeight <= 0) return
    const top = rowTop(selected, gapRef.current, rowHeight)
    const bottom = top + (selected === gapRef.current?.after ? TWO_LINE_ROW_HEIGHT : rowHeight)
    // An open row leaves half of the view to its step.
    const room = gapRef.current === null ? element.clientHeight : Math.max(TWO_LINE_ROW_HEIGHT, Math.floor(element.clientHeight / 2))
    let nextTop = element.scrollTop
    if (top < element.scrollTop + topInset) nextTop = Math.max(0, top - topInset)
    else if (bottom > element.scrollTop + room) nextTop = Math.max(0, bottom - room)
    if (nextTop !== element.scrollTop) setScroll(element, nextTop)
  }, [rowHeight, setScroll, topInset])
  const opened = openRow >= 0
  useLayoutEffect(revealSelection, [follow, opened, revealSelection])

  // Include a partially visible bottom row without rerendering for each pixel.
  const first = Math.max(0, visibleFirst - RENDER_BUFFER_ROWS)
  const last = Math.min(rowCount, visibleFirst + Math.ceil(viewport / rowHeight) + 1 + RENDER_BUFFER_ROWS)
  // The focused row and the open one stay mounted wherever the view goes.
  const kept = [...new Set([focusRow, openRow])].filter(index => index >= 0 && index < rowCount && (index < first || index >= last))
  const indices = [...kept, ...Array.from({ length: Math.max(0, last - first) }, (_, at) => first + at)].sort((a, b) => a - b)
  const pageRows = Math.max(1, Math.floor((viewport > 0 ? viewport : rowHeight * 8) / rowHeight) - 1)

  const runKeyDown = useCallback((event: TimelineKeyEvent) => {
    // `J` / `K` and Shift with up/down page as the paging keys do, even where other Shift keys belong to the zone.
    const page = pageStep(event)
    if (!unmodified(event) || (unshifted && event.shiftKey && page === 0)) return false
    if (event.isComposing === true || isEditableTarget(event.target)) return false
    if (event.key === 'Enter' && isDiscreteActionButton(event.target, scrollRef.current)) return false
    const direction = movement(event)
    const delta = direction === DOWN ? 1 : direction === UP ? -1
      : page !== 0 ? page * pageRows
        : event.key === 'Home' ? -Math.max(1, rowCount) : event.key === 'End' ? Math.max(1, rowCount) : 0
    if (delta !== 0) {
      event.preventDefault()
      onMove(delta)
      return true
    }
    if (direction === FORWARD || event.key === 'Enter') {
      event.preventDefault()
      onOpen()
      return true
    }
    if (opened && onClose !== undefined && (direction === BACK || event.key === 'Escape')) {
      event.preventDefault()
      onClose()
      return true
    }
    return onKey?.(event) === true
  }, [onClose, onKey, onMove, onOpen, opened, pageRows, rowCount, unshifted])

  const restoreFocus = useCallback(() => {
    const scroll = scrollRef.current
    if (scroll === null) return false
    const target = scroll.querySelector<HTMLElement>(`[data-timeline-index="${focusRow}"]`) ?? scroll
    target.focus({ preventScroll: true })
    return true
  }, [focusRow])

  useLayoutEffect(() => {
    if (control === undefined || control === null) return undefined
    control.current = {
      restoreFocus,
      revealSelection,
      handleKeyDown(event) {
        if (!runKeyDown(event)) return false
        const active = typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null
        if (active?.dataset?.timelineIndex === undefined || !scrollRef.current?.contains(active)) restoreFocus()
        return true
      },
    }
    return () => { control.current = null }
  }, [control, restoreFocus, revealSelection, runKeyDown])

  /** The keys of the rows; the step below the open one answers its own. */
  const onKeyDown = (event: TimelineKeyEvent) => {
    if (step === null || !step.contains(event.target as Node | null)) runKeyDown(event)
  }

  return { scrollRef, rowsRef, stepRef: setStep, rowHeight, openRow, gap, viewport, visibleFirst, first, last, indices, onScroll, onKeyDown }
}

/**
 * Fullscreen sizing, FLIP transitions, column toggling, state traversal, and
 * keyboard handling for the Repositories column and tiled layout.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject } from 'react'
import type { RepositoryInfo } from './api.js'
import { LAYOUT_COLUMNS } from './columns.js'
import type { ColumnId, PanelLayout } from './columns.js'
import { BACK, findAncestor, hasClass, movement, zoneOf } from './keys.js'
import {
  buildSkeleton, columnOrder, filterCounts, FILTERS, orderTiles, stepIndex, traversal,
} from './overview/model.js'
import type { FilterId, PointerView, RepositoryView } from './overview/model.js'
import { clearMotionGhosts, copyTiles, enterTiles, fadeOutInPlace, leaveTiles, reducedMotion } from './overview/motion.js'
import type { LeavingTile } from './overview/motion.js'
import type { OverviewControl } from './overview/OverviewPane.jsx'
import type { TileColumn, TiledControl } from './overview/TiledView.jsx'
import { historyOf } from './overview/useTileHistories.js'
import type { ColumnHistory } from './overview/useTileHistories.js'
import type { PanelState, ReposOrder } from './state.js'
import type { FocusIntent } from './usePanelFocus.js'

/** The width the tiled layout asks the Sidebar for before requesting fullscreen. */
const TILE_ROOM = 900

/** Where the tiled layout's state traversal stands. */
export interface TileTraversal {
  filter: FilterId | null
  index: number
  focus: string | null
}

export const NO_TRAVERSAL: TileTraversal = Object.freeze({ filter: null, index: -1, focus: null })

type TileTransition =
  | { into: 'tile'; sources: ReadonlyMap<string, DOMRect> }
  | { into: 'timeline'; tiles: readonly LeavingTile[] }

export interface PanelPresentationLike {
  fullscreen: boolean
  floating: boolean
  toggleFullscreen: (element: HTMLElement | null) => boolean
}

export interface UseTileControllerParams {
  rootRef: MutableRefObject<HTMLDivElement | null>
  stateRef: MutableRefObject<PanelState>
  overviewControl: MutableRefObject<OverviewControl | null>
  tiledControl: MutableRefObject<TiledControl | null>
  panelOwnsFocusRef: MutableRefObject<boolean>
  focusIntentRef: MutableRefObject<FocusIntent>
  navZoneRef: MutableRefObject<'timeline' | 'tree'>
  visible: boolean
  measured: boolean
  width: number
  presentation: PanelPresentationLike | undefined
  tiled: boolean
  reposShown: boolean
  showTimeline: boolean
  stepOpen: boolean
  allScope: boolean
  repo: string | null
  reposOrder: ReposOrder
  tileExpanded: readonly string[]
  repositoriesList: readonly RepositoryInfo[]
  viewByPath: ReadonlyMap<string, RepositoryView>
  tileHistories: ReadonlyMap<string, ColumnHistory>
  update: (patch: Partial<PanelState>) => void
  setReading: (column: ColumnId) => void
  requestReadyFocus: (waitForHost?: boolean) => void
  requestRestoreFocus: () => void
  requestOverviewFocus: (from: Element | null) => void
  clearFocusIntent: () => void
  restoreNavFocus: () => boolean
  revealPointer: (pointer: PointerView, keyboard: boolean) => void
  selectOverviewRepository: (path: string, keyboard: boolean) => void
}

export function useTileController({
  rootRef, stateRef, overviewControl, tiledControl, panelOwnsFocusRef, focusIntentRef, navZoneRef,
  visible, measured, width, presentation, tiled, reposShown, showTimeline, stepOpen,
  allScope, repo, reposOrder, tileExpanded, repositoriesList, viewByPath, tileHistories,
  update, setReading, requestReadyFocus, requestRestoreFocus, requestOverviewFocus,
  clearFocusIntent, restoreNavFocus, revealPointer, selectOverviewRepository,
}: UseTileControllerParams) {
  const [tileTraversal, setTileTraversal] = useState<TileTraversal>(NO_TRAVERSAL)
  const fullscreenRequestedRef = useRef(false)
  const motionRef = useRef<TileTransition | null>(null)
  const tileTransition = motionRef.current
  const presentationRef = useRef(presentation)
  presentationRef.current = presentation
  const widthRef = useRef(width)
  widthRef.current = width
  const layoutRef = useRef({ reposShown })
  layoutRef.current = { reposShown }

  const skeletons = useMemo(() => {
    const result = new Map<string, ReturnType<typeof buildSkeleton>>()
    for (const [path, history] of tileHistories) {
      const view = viewByPath.get(path)
      if (view === undefined || history.status !== 'ready') continue
      const tags = history.commits.flatMap(commit => (commit.refs ?? [])
        .filter(reference => reference.kind === 'tag').map(reference => ({ name: reference.name, sha: commit.sha })))
      result.set(path, buildSkeleton(history.commits, view.pointers, tags))
    }
    return result
  }, [tileHistories, viewByPath])

  const tileColumns = useMemo<TileColumn[]>(() => orderTiles(
    repositoriesList, viewByPath, reposOrder,
  ).map(entry => ({
    entry,
    view: viewByPath.get(entry.path) ?? null,
    skeleton: skeletons.get(entry.path) ?? null,
    history: historyOf(tileHistories, entry.path),
  })), [repositoriesList, skeletons, reposOrder, tileHistories, viewByPath])

  const tileCounts = useMemo(
    () => filterCounts(tileColumns.flatMap(column => column.view === null ? [] : [column.view])),
    [tileColumns],
  )

  const orderedTilePointers = useMemo(
    () => tileColumns.flatMap(column => column.view === null ? [] : [{ repo: column.entry.path, pointers: columnOrder(column.skeleton, column.view) }]),
    [tileColumns],
  )

  const tileHits = useMemo(
    () => tileTraversal.filter === null ? [] : traversal(orderedTilePointers, tileTraversal.filter),
    [orderedTilePointers, tileTraversal.filter],
  )

  /** Ask the Sidebar for its fullscreen presentation when the panel is narrower than `needed`. */
  const requestRoom = useCallback((needed: number) => {
    const current = presentationRef.current
    if (current === undefined || current.fullscreen || current.floating || widthRef.current >= needed) return
    if (current.toggleFullscreen(rootRef.current)) fullscreenRequestedRef.current = true
  }, [rootRef])

  /** Give back the fullscreen presentation this panel asked for. */
  const releaseRoom = useCallback(() => {
    if (!fullscreenRequestedRef.current) return
    fullscreenRequestedRef.current = false
    const current = presentationRef.current
    if (current?.fullscreen === true) current.toggleFullscreen(rootRef.current)
  }, [rootRef])

  useEffect(() => {
    if (!visible || !measured) return
    if (tiled) requestRoom(TILE_ROOM)
    else releaseRoom()
  }, [measured, releaseRoom, requestRoom, tiled, visible])

  /**
   * Tile the repositories or return them to the list, recording the boxes that
   * will be gone after the render. Leaving the tiles brings History back
   * beside Repositories.
   */
  const setTiled = useCallback((on: boolean) => {
    const current = stateRef.current
    if ((current.layout === 'tiles') === on) return
    const root = rootRef.current
    clearMotionGhosts(root)
    const animate = typeof root?.animate === 'function' && !reducedMotion()
    if (on) {
      const sources = (animate ? overviewControl.current?.repositoryRects() : undefined) ?? new Map()
      if (animate) {
        const sidebar = root?.querySelector<HTMLElement>('.vcs-sidebar')
        if (current.timelineScope === 'all') fadeOutInPlace(root, sidebar ?? null, 0)
        else if (current.repo !== null && sidebar != null) sources.set(current.repo, sidebar.getBoundingClientRect())
      }
      motionRef.current = { into: 'tile', sources }
      update({ layout: 'tiles' })
      setReading('repos')
    } else {
      const boxes = animate ? tiledControl.current?.columnRects() : undefined
      motionRef.current = { into: 'timeline', tiles: boxes === undefined ? [] : copyTiles(root, boxes) }
      setTileTraversal(NO_TRAVERSAL)
      update({ layout: 'repos' })
      setReading('history')
    }
  }, [overviewControl, rootRef, setReading, stateRef, tiledControl, update])

  useLayoutEffect(() => {
    if (tileTransition === null || (tileTransition.into === 'tile') !== tiled) return
    motionRef.current = null
    const root = rootRef.current
    if (tileTransition.into === 'tile') {
      enterTiles(root, tileTransition.sources)
      if (panelOwnsFocusRef.current) tiledControl.current?.focus()
    } else {
      leaveTiles(root, tileTransition.tiles, allScope ? null : repo, overviewControl.current?.repositoryRects() ?? new Map())
      if (panelOwnsFocusRef.current && focusIntentRef.current.kind !== 'overview') {
        navZoneRef.current = 'timeline'
        requestReadyFocus(false)
        if (!restoreNavFocus()) rootRef.current?.focus({ preventScroll: true })
      }
    }
  })

  /** Unfold a column, if the user folded it, and read it. */
  const openColumn = useCallback((id: ColumnId) => {
    const current = stateRef.current
    if (id === 'repos') {
      requestOverviewFocus(rootRef.current?.ownerDocument.activeElement ?? null)
      if (current.layout !== 'tiles') update({ layout: 'repos' })
    } else {
      if (current.layout === 'tiles') setTiled(false)
      navZoneRef.current = 'timeline'
      panelOwnsFocusRef.current = true
      requestRestoreFocus()
    }
    setReading(id)
  }, [navZoneRef, panelOwnsFocusRef, requestOverviewFocus, requestRestoreFocus, rootRef, setReading, setTiled, stateRef, update])

  /** The overview shortcut: fold Repositories while it shows, else unfold it. */
  const toggleRepos = useCallback(() => {
    if (!layoutRef.current.reposShown) {
      openColumn('repos')
      return
    }
    setTileTraversal(NO_TRAVERSAL)
    update({ layout: 'history' })
    setReading('history')
    navZoneRef.current = 'timeline'
    if (panelOwnsFocusRef.current) requestRestoreFocus()
  }, [navZoneRef, openColumn, panelOwnsFocusRef, requestRestoreFocus, setReading, update])

  /** Apply a layout from the layout menu. */
  const chooseLayout = useCallback((next: PanelLayout) => {
    if (next === 'tiles') {
      setTiled(true)
      return
    }
    const untile = stateRef.current.layout === 'tiles'
    if (untile) setTiled(false)
    update({ layout: next })
    if (!untile) openColumn(LAYOUT_COLUMNS[next][0])
  }, [openColumn, setTiled, stateRef, update])

  /** Step to the next or previous pointer of one state; a spine holding it opens. */
  const stepTraversal = useCallback((filter: FilterId, direction: 1 | -1) => {
    const hits = traversal(orderedTilePointers, filter)
    if (hits.length === 0) return
    const index = tileTraversal.filter === filter ? stepIndex(hits.length, tileTraversal.index, direction) : direction > 0 ? 0 : hits.length - 1
    const hit = hits[index]
    setTileTraversal({ filter, index, focus: hit.id })
    if (viewByPath.get(hit.repo)?.quiet === true && !tileExpanded.includes(hit.repo)) {
      update({ tileExpanded: [...tileExpanded, hit.repo] })
    }
  }, [orderedTilePointers, tileExpanded, tileTraversal.filter, tileTraversal.index, update, viewByPath])

  const focusTilePointer = useCallback((id: string | null) => {
    setTileTraversal(previous => {
      const index = previous.filter === null ? -1 : tileHits.findIndex(hit => hit.id === id)
      return { filter: previous.filter, index: index >= 0 ? index : Math.min(previous.index, tileHits.length - 1), focus: id }
    })
  }, [tileHits])

  /** Leave the tiled layout and read a pointer, or a repository, in the stacked timeline. */
  const openFromTile = useCallback((path: string, pointer: PointerView | null) => {
    setTiled(false)
    if (pointer !== null) revealPointer(pointer, true)
    else selectOverviewRepository(path, true)
  }, [revealPointer, selectOverviewRepository, setTiled])

  useEffect(() => {
    if (!tiled || tileTraversal.focus === null) return
    tiledControl.current?.reveal(tileTraversal.focus)
  }, [tiled, tileTraversal.focus, tileTraversal.index, tiledControl])

  /** Keys of Repositories and the tiles. */
  const handleLayoutKey = useCallback((event: ReactKeyboardEvent<HTMLDivElement>): boolean => {
    if (event.metaKey || event.ctrlKey || event.altKey) return false
    const handled = () => {
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    if (event.key === 't' || event.key === 'T') {
      setTiled(!tiled)
      return handled()
    }
    if (event.key === '/' && reposShown && !tiled) {
      overviewControl.current?.focusSearch()
      return handled()
    }
    if (tiled) {
      const digit = /^Digit([1-7])$/u.exec(event.code ?? '')
      const insideList = findAncestor(event.target, rootRef.current, node => hasClass(node, 'vcs-tile-body')) !== null
      if (digit !== null) {
        stepTraversal(FILTERS[Number(digit[1]) - 1], event.shiftKey ? -1 : 1)
        return handled()
      }
      if ((event.key === 'n' || event.key === 'N') && tileTraversal.filter !== null) {
        stepTraversal(tileTraversal.filter, event.shiftKey ? -1 : 1)
        return handled()
      }
      if (event.key === 'Escape') {
        if (tileTraversal.filter !== null) setTileTraversal(previous => ({ ...previous, filter: null, index: -1 }))
        else setTiled(false)
        return handled()
      }
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !insideList) {
        tiledControl.current?.scrollColumns(event.key === 'ArrowRight' ? 1 : -1)
        return handled()
      }
      if (event.key === 'Enter' && tileTraversal.focus !== null) {
        const onOtherButton = findAncestor(event.target, rootRef.current, node => (
          typeof node?.tagName === 'string' && node.tagName.toUpperCase() === 'BUTTON' && !hasClass(node, 'vcs-pointer-chip')
        )) !== null
        if (onOtherButton) return false
        const pointer = tileColumns.flatMap(column => column.view?.pointers ?? []).find(item => item.id === tileTraversal.focus)
        if (pointer !== undefined) openFromTile(pointer.repo, pointer)
        return handled()
      }
      return event.key !== 'Tab'
    }
    if (showTimeline && !stepOpen && movement(event) === BACK && zoneOf(event.target, rootRef.current) !== 'tree'
      && navZoneRef.current === 'timeline') {
      if (!reposShown) {
        openColumn('repos')
        return handled()
      }
      if (overviewControl.current?.focus() === true) {
        clearFocusIntent()
        return handled()
      }
    }
    return false
  }, [
    clearFocusIntent, navZoneRef, openColumn, openFromTile, overviewControl, reposShown, rootRef,
    setTiled, showTimeline, stepOpen, stepTraversal, tileColumns, tileTraversal.filter, tileTraversal.focus,
    tiled, tiledControl,
  ])

  return {
    tileTraversal,
    tileColumns,
    tileCounts,
    tileHits,
    setTiled,
    openColumn,
    toggleRepos,
    chooseLayout,
    stepTraversal,
    focusTilePointer,
    openFromTile,
    handleLayoutKey,
  }
}

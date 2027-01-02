/**
 * Panel-level focus ownership and deferred focus-intent state machine.
 *
 * Consolidates the five pending focus refs (`ready`, `restore`, `detail`,
 * `overview`, and `host wait`) into one `FocusIntent` discriminated union so
 * competing transitions explicitly supersede each other.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, MutableRefObject } from 'react'
import type { ColumnId } from './columns.js'
import type { DetailPaneControl } from './detail/DetailPane.jsx'
import type { TimelineControl } from './history/useTimelineNavigation.js'
import type { OverviewControl } from './overview/OverviewPane.jsx'
import type { TiledControl } from './overview/TiledView.jsx'
import {
  canClaimFocusFrom, findAncestor, hasClass, isDiscreteActionButton, isEditableTarget, isNavigationStop,
  isOverlayOrMenuTarget, zoneOf,
} from './keys.js'
import type { PanelState } from './state.js'

/** Mutually exclusive pending focus destination inside the panel. */
export type FocusIntent =
  | { kind: 'idle' }
  | { kind: 'ready'; waitForHost: boolean }
  | { kind: 'restore'; fallbackToReady?: boolean }
  | { kind: 'detail' }
  | { kind: 'overview'; from: Element | null }

const IDLE_FOCUS: FocusIntent = { kind: 'idle' }

export interface UsePanelFocusParams {
  rootRef: MutableRefObject<HTMLDivElement | null>
  stateRef: MutableRefObject<PanelState>
  timelineControl: MutableRefObject<TimelineControl | null>
  detailControl: MutableRefObject<DetailPaneControl | null>
  overviewControl: MutableRefObject<OverviewControl | null>
  tiledControl: MutableRefObject<TiledControl | null>
  visible: boolean
  focusRequest: number
  repositoriesStatus: string
  repositoryCount: number
  repo: string | null
  missingTool: boolean
  reposShown: boolean
  showTimeline: boolean
  tiled: boolean
  stepOpen: boolean
  covered: boolean
  hasOpenOverlay: boolean
  activeSelectedRow: number
  allScope: boolean
  reading: ColumnId
  turnFilter: boolean
  availableTurnGraphCount: number
  timelineSettled: boolean
  graphRevision: number
}

/** Own keyboard focus zone, ownership tracking, and deferred focus intents. */
export function usePanelFocus({
  rootRef, stateRef, timelineControl, detailControl, overviewControl, tiledControl,
  visible, focusRequest, repositoriesStatus, repositoryCount, repo, missingTool,
  reposShown, showTimeline, tiled, stepOpen, covered, hasOpenOverlay,
  activeSelectedRow, allScope, reading, turnFilter, availableTurnGraphCount, timelineSettled, graphRevision,
}: UsePanelFocusParams) {
  const navZoneRef = useRef<'timeline' | 'tree'>('timeline')
  const panelOwnsFocusRef = useRef(false)
  const focusIntentRef = useRef<FocusIntent>(IDLE_FOCUS)
  const [focusTick, setFocusTick] = useState(0)
  const restoreNavFocusRef = useRef<() => boolean>(() => false)

  const clearFocusIntent = useCallback(() => {
    focusIntentRef.current = IDLE_FOCUS
  }, [])

  const requestReadyFocus = useCallback((waitForHost = false) => {
    focusIntentRef.current = { kind: 'ready', waitForHost }
  }, [])

  const requestRestoreFocus = useCallback((fallbackToReady = false) => {
    focusIntentRef.current = { kind: 'restore', fallbackToReady }
  }, [])

  const requestDetailFocus = useCallback(() => {
    focusIntentRef.current = { kind: 'detail' }
  }, [])

  const requestOverviewFocus = useCallback((from: Element | null) => {
    focusIntentRef.current = { kind: 'overview', from }
  }, [])

  const bumpFocusTick = useCallback(() => {
    setFocusTick(value => value + 1)
  }, [])

  // Snapshot live focus ownership before reconciliation so layout recovery sees
  // when a render unmounted the currently focused stop.
  const activeDuringRender = typeof document === 'undefined' ? null : document.activeElement
  if (rootRef.current !== null && activeDuringRender !== null && rootRef.current.contains(activeDuringRender)) {
    panelOwnsFocusRef.current = true
    const intentKind = focusIntentRef.current.kind
    if (intentKind !== 'restore' && intentKind !== 'detail') {
      const activeZone = zoneOf(activeDuringRender, rootRef.current)
      if (activeZone !== null) navZoneRef.current = activeZone
    }
  }

  /**
   * Restore keyboard focus to the panel's active navigation stop without
   * scrolling the viewport.
   */
  const restoreNavFocus = useCallback((): boolean => {
    if (!visible || repositoriesStatus !== 'ready' || stateRef.current.repo === null || missingTool) {
      return false
    }
    if (!showTimeline) {
      if (tiled) {
        tiledControl.current?.focus()
        return tiledControl.current !== null
      }
      return overviewControl.current?.focus() === true
    }
    if (stepOpen && (navZoneRef.current === 'tree' || covered) && detailControl.current?.restoreFocus() === true) {
      panelOwnsFocusRef.current = true
      navZoneRef.current = 'tree'
      return true
    }
    if (timelineControl.current?.restoreFocus() !== true) return false
    panelOwnsFocusRef.current = true
    navZoneRef.current = 'timeline'
    return true
  }, [covered, detailControl, missingTool, overviewControl, repositoriesStatus, showTimeline, stateRef, stepOpen, tiled, tiledControl, timelineControl, visible])
  restoreNavFocusRef.current = restoreNavFocus

  // Claim focus into the panel when opened, revealed, or visibly mounted
  // without an external owner (wait two frames for the Sidebar host's pane focus).
  useEffect(() => {
    if (!visible) {
      const intent = focusIntentRef.current
      if (intent.kind === 'ready') clearFocusIntent()
      return undefined
    }
    if (focusRequest === 0 && stateRef.current.layout !== null && stateRef.current.layout !== 'history') return undefined
    requestReadyFocus(true)
    if (focusRequest > 0) navZoneRef.current = 'timeline'
    let second: number | undefined
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        if (focusIntentRef.current.kind === 'ready' && focusIntentRef.current.waitForHost) {
          focusIntentRef.current = { kind: 'ready', waitForHost: false }
        }
        setFocusTick(value => value + 1)
      })
    })
    return () => {
      cancelAnimationFrame(first)
      if (second !== undefined) cancelAnimationFrame(second)
    }
  }, [clearFocusIntent, focusRequest, requestReadyFocus, stateRef, visible])

  // Clicking outside the panel relinquishes panel focus ownership so background
  // updates never pull focus back out of Chat or Terminal.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node | null)) {
        panelOwnsFocusRef.current = false
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => { document.removeEventListener('pointerdown', onPointerDown, true) }
  }, [rootRef])

  // An explicit opening requests focus on the current repository. Discovery
  // is enough to land on that row; the pointer stream can still be pending.
  useLayoutEffect(() => {
    const intent = focusIntentRef.current
    if (intent.kind !== 'overview' || !reposShown || overviewControl.current === null
      || !visible || hasOpenOverlay || repositoriesStatus === 'loading') return
    clearFocusIntent()
    const root = rootRef.current
    const active = root?.ownerDocument.activeElement
    if (active !== intent.from && !canClaimFocusFrom(active, root)) return
    overviewControl.current?.focusCurrent()
  })

  // Apply deferred navigation focus and recover synchronously when a render
  // unmounted the currently focused stop while the panel owned focus.
  useLayoutEffect(() => {
    if (focusIntentRef.current.kind === 'restore') {
      const { fallbackToReady } = focusIntentRef.current
      clearFocusIntent()
      const restored = visible && !hasOpenOverlay ? restoreNavFocus() : false
      if (fallbackToReady && (!restored || !timelineSettled)) requestReadyFocus(false)
      return
    }
    if (!visible || !panelOwnsFocusRef.current || hasOpenOverlay) return
    const doc = typeof document === 'undefined' ? null : document
    const active = doc?.activeElement ?? null
    if (active === null || active === doc?.body || active === doc?.documentElement) {
      if (canClaimFocusFrom(active, rootRef.current)) restoreNavFocus()
    }
  })

  // Keep timeline DOM focus aligned with the active row whenever a timeline
  // row holds focus (such as after range switches or status default updates).
  useLayoutEffect(() => {
    if (!visible || activeSelectedRow < 0 || !showTimeline || hasOpenOverlay) return
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (active === null) return
    const index = (active as HTMLElement).dataset.timelineIndex
    if (index === undefined) return
    if (!rootRef.current?.contains(active)) return
    if (index === String(activeSelectedRow)) return
    timelineControl.current?.restoreFocus()
  }, [activeSelectedRow, allScope, hasOpenOverlay, rootRef, showTimeline, timelineControl, visible])

  // Once the panel settles after becoming visible or receiving an open
  // request, land focus on its active navigation stop unless another control owns it.
  useEffect(() => {
    const intent = focusIntentRef.current
    if (!visible || intent.kind !== 'ready') return
    if (intent.waitForHost) return
    if (repositoriesStatus === 'loading') return
    if (repositoriesStatus === 'ready' && repo === null && repositoryCount > 0) return
    const readingRepos = reading === 'repos' && reposShown && !tiled
    const chooseTurnGraph = turnFilter && availableTurnGraphCount > 0 && readingRepos
    if (repositoriesStatus !== 'ready' || (!chooseTurnGraph && (repo === null || missingTool))) {
      clearFocusIntent()
      return
    }
    const reposFirst = readingRepos || (reposShown && !tiled && !showTimeline)
    if (!reposFirst && showTimeline && !timelineSettled) return
    clearFocusIntent()
    if (hasOpenOverlay) return
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (!canClaimFocusFrom(active, rootRef.current)) return
    if (reposFirst) {
      if (overviewControl.current?.focus() === true) panelOwnsFocusRef.current = true
    } else restoreNavFocus()
  }, [
    availableTurnGraphCount, clearFocusIntent, focusRequest, focusTick, hasOpenOverlay, missingTool, overviewControl,
    reading, repo, reposShown, repositoryCount, repositoriesStatus, restoreNavFocus, rootRef, showTimeline,
    tiled, timelineSettled, graphRevision, turnFilter, visible,
  ])

  // Switching back to this window or browser tab finds keyboard navigation ready.
  useEffect(() => {
    if (!visible) return undefined
    const ensureReadyFocus = () => {
      if (hasOpenOverlay) return
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (findAncestor(active, rootRef.current, node => hasClass(node, 'vcs-overview')) !== null) return
      if (!canClaimFocusFrom(active, rootRef.current)) return
      if (!restoreNavFocus()) requestReadyFocus(false)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') ensureReadyFocus()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', ensureReadyFocus)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', ensureReadyFocus)
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [hasOpenOverlay, requestReadyFocus, restoreNavFocus, rootRef, visible])

  const onDetailSettled = useCallback((hasRows: boolean) => {
    if (focusIntentRef.current.kind !== 'detail') return
    clearFocusIntent()
    if (!hasRows) {
      navZoneRef.current = 'timeline'
      return
    }
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (!canClaimFocusFrom(active, rootRef.current)) return
    if (detailControl.current?.focusNav() === true) {
      panelOwnsFocusRef.current = true
      navZoneRef.current = 'tree'
    }
  }, [clearFocusIntent, detailControl, rootRef])

  const leaveDetail = useCallback(() => {
    clearFocusIntent()
    panelOwnsFocusRef.current = true
    navZoneRef.current = 'timeline'
    if (!restoreNavFocus()) requestRestoreFocus()
  }, [clearFocusIntent, requestRestoreFocus, restoreNavFocus])

  const onMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== undefined && event.button !== 0) return
    if (hasOpenOverlay) return
    if (!isDiscreteActionButton(event.target, rootRef.current)) return
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (active !== null && rootRef.current?.contains(active)) {
      event.preventDefault()
    }
  }, [hasOpenOverlay, rootRef])

  const onClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || hasOpenOverlay) return
    if (event.detail === 0) return
    if (isEditableTarget(event.target)) return
    if (isOverlayOrMenuTarget(event.target, rootRef.current)) return
    if (isNavigationStop(event.target, rootRef.current)) {
      if (zoneOf(event.target, rootRef.current) === 'tree') navZoneRef.current = 'tree'
      return
    }
    if (isDiscreteActionButton(event.target, rootRef.current)) {
      restoreNavFocus()
      return
    }
    const selection = typeof window === 'undefined' ? null : window.getSelection?.()
    if (selection !== null && selection !== undefined && selection.isCollapsed === false && String(selection) !== '') {
      panelOwnsFocusRef.current = true
      const zone = zoneOf(event.target, rootRef.current)
      if (zone !== null) navZoneRef.current = zone
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (active === null || !rootRef.current?.contains(active)) {
        rootRef.current?.focus({ preventScroll: true })
      }
      return
    }
    const zone = zoneOf(event.target, rootRef.current)
    if (zone !== null) navZoneRef.current = zone
    else if (findAncestor(event.target, rootRef.current, node => node.dataset?.zone === 'step') === null
      && findAncestor(event.target, rootRef.current, node => hasClass(node, 'vcs-sidebar')) !== null) {
      navZoneRef.current = 'timeline'
    }
    restoreNavFocus()
  }, [hasOpenOverlay, restoreNavFocus, rootRef])

  return {
    navZoneRef,
    panelOwnsFocusRef,
    focusIntentRef,
    focusTick,
    bumpFocusTick,
    clearFocusIntent,
    requestReadyFocus,
    requestRestoreFocus,
    requestDetailFocus,
    requestOverviewFocus,
    restoreNavFocus,
    restoreNavFocusRef,
    onDetailSettled,
    leaveDetail,
    onMouseDown,
    onClick,
  }
}

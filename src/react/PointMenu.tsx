/**
 * A menu that opens at a point, for the actions of whatever is under the
 * pointer or the cursor: it measures itself, stays inside the viewport, takes
 * the focus, and is walked and dismissed as every floating menu is.
 *
 * The caller draws the items and marks each with `data-ops-item`.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useFloatingMenu } from './useFloatingMenu.js'

const MARGIN = 8

/** Where a menu opens, in viewport coordinates. */
export interface MenuPoint {
  x: number
  y: number
}

/** The measured or estimated menu box. */
interface MenuSize {
  width: number
  height: number
}

/** Keep one menu inside the viewport. */
function menuPosition(point: MenuPoint, size: MenuSize): { left: number, top: number } {
  if (typeof window === 'undefined') return { left: point.x, top: point.y }
  return {
    left: Math.max(MARGIN, Math.min(point.x, window.innerWidth - size.width - MARGIN)),
    top: Math.max(MARGIN, Math.min(point.y, window.innerHeight - size.height - MARGIN)),
  }
}

export interface PointMenuProps {
  /** Where the menu opens; another object opens it anew. */
  point: MenuPoint
  /** The size to place it by until it is measured, which a headless harness never does. */
  estimate: MenuSize
  label: string
  /** The kind of thing it acts on, as `data-ref-kind`. */
  kind: string
  onClose: (restoreFocus: boolean) => void
  children: ReactNode
}

/** Render the open menu. */
export function PointMenu({ point, estimate, label, kind, onClose, children }: PointMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [measured, setMeasured] = useState<{ point: MenuPoint, size: MenuSize } | null>(null)
  const { onKeyDown, onBlur } = useFloatingMenu({ open: true, menuRef, itemSelector: '[data-ops-item]', onClose })

  // Measure actual rendered size so clamping stays exact across font sizes and separators.
  useLayoutEffect(() => {
    const width = menuRef.current?.offsetWidth ?? 0
    const height = menuRef.current?.offsetHeight ?? 0
    if (width > 0 && height > 0) setMeasured({ point, size: { width, height } })
  }, [point])

  // Move focus into the menu once it appears.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const menu = menuRef.current
      // A late eligibility check may append an action while the reader is already in the menu.
      if (menu?.contains(document.activeElement)) return
      ;(menu?.querySelector<HTMLElement>('[data-ops-item][aria-checked="true"]') ?? menu?.querySelector<HTMLElement>('[data-ops-item]'))?.focus()
    })
    return () => { cancelAnimationFrame(frame) }
  }, [point])

  const position = menuPosition(point, measured?.point === point ? measured.size : estimate)
  return (
    <div
      ref={menuRef}
      className="vcs-ref-ops"
      role="menu"
      aria-label={label}
      data-ref-kind={kind}
      tabIndex={-1}
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      onMouseDown={event => {
        // A pointer event's target is an Element; the DOM typings only promise
        // an EventTarget. A non-element target also has no button ancestor.
        const source = event.target as Element | null
        if (!source?.closest?.('button')) event.preventDefault()
      }}
    >
      {children}
    </div>
  )
}

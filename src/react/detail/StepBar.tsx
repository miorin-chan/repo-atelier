/** The actions of an open step, at the end of the row it belongs to. */

import { useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { findAncestor, hasClass } from '../keys.js'

/**
 * The bar lies over the end of its row and stays pinned with it. The row keeps
 * that much room free, so its text ends where the actions start.
 */
export function StepBar({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const bar = ref.current
    const rows = findAncestor(bar, null, node => hasClass(node, 'vcs-timeline-rows')) as HTMLElement | null
    if (bar === null || rows === null) return undefined
    const measure = () => { rows.style.setProperty('--vcs-step-tools', `${bar.offsetWidth}px`) }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(bar)
    return () => {
      observer?.disconnect()
      rows.style.removeProperty('--vcs-step-tools')
    }
  }, [])
  return (
    <div className="vcs-step-bar">
      <div ref={ref} className="vcs-step-tools">{children}</div>
    </div>
  )
}

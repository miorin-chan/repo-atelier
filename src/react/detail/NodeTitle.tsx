/** The title of the open step, for when its row does not say it in full. */

import { useLayoutEffect, useRef, useState } from 'react'
import { findAncestor, hasClass } from '../keys.js'

/** Whether the open row beside a step spells out this title. */
function rowSays(step: HTMLElement, title: string): boolean {
  const row = step.parentElement?.querySelector('.vcs-timeline-entry[data-open]')?.querySelector('.vcs-timeline-title') ?? null
  return row !== null && row.textContent === title && row.scrollWidth <= row.clientWidth
}

/**
 * The row above a step is its heading, so the title appears here only when that
 * row cuts it off, or names something else, such as the repository a shared
 * change landed in.
 */
export function NodeTitle({ title }: { title: string }) {
  const ref = useRef<HTMLHeadingElement>(null)
  const [repeated, setRepeated] = useState(false)
  useLayoutEffect(() => {
    const step = findAncestor(ref.current, null, node => hasClass(node, 'vcs-timeline-step')) as HTMLElement | null
    if (step === null) return undefined
    // The step is as wide as the text of its row, and outlives rows that a reload replaces.
    const measure = () => { setRepeated(rowSays(step, title)) }
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(step)
    return () => { observer.disconnect() }
  }, [title])
  return <h2 ref={ref} className="vcs-node-title" hidden={repeated}>{title}</h2>
}

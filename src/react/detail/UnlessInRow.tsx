/** What a step says only where its open row does not. */

import { createElement, useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { findAncestor, hasClass } from '../keys.js'

/** The parts of a row that a step can repeat, by the elements that hold them. */
const ROW_PARTS = {
  title: '.vcs-timeline-title',
  repository: '.vcs-activity-repo-name',
  ref: '.vcs-ref',
  refGroup: '.vcs-ref-group',
  id: '.vcs-copy-id',
  author: '.vcs-timeline-author',
  time: '.vcs-timeline-time',
  fact: '.vcs-timeline-fact',
} as const

/** Whether nothing of an element is cut off, by itself or by the line of the row that holds it, and it has not wrapped off that line. */
function whole(element: Element): boolean {
  if (element.scrollWidth > element.clientWidth && element.clientWidth > 0) return false
  if (![...element.querySelectorAll('.vcs-ref')].every(whole)) return false
  const line = findAncestor(element, null, node => hasClass(node, 'vcs-timeline-meta') || hasClass(node, 'vcs-timeline-title')) as Element | null
  if (line === null) return true
  const [part, room] = [element, line].map(item => item.getBoundingClientRect())
  return part.left + part.width <= room.left + room.width + 1 && part.top <= room.top + room.height
}

/**
 * A fact that shows only while the open row above does not spell it out: the
 * row is a revision's heading, and its step adds what that row leaves out or
 * cuts off. `text` is what the row would say, by default this element's own text.
 */
export function UnlessInRow({ as = 'span', part, text, className, children }: {
  as?: 'span' | 'h2'
  part: keyof typeof ROW_PARTS
  text?: string
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLElement | null>(null)
  const [repeated, setRepeated] = useState(false)
  const watch = useRef<{ observer: ResizeObserver; line: Element | null } | null>(null)
  const measure = useCallback(() => {
    const own = ref.current
    const step = findAncestor(own, null, node => hasClass(node, 'vcs-timeline-step')) as HTMLElement | null
    const row = step?.parentElement?.querySelector('.vcs-timeline-entry[data-open]') ?? null
    if (own === null || row === null) return
    // A history reload can replace the row, so each look follows the one that is there.
    const line = row.querySelector('.vcs-timeline-line')
    if (watch.current !== null && watch.current.line !== line) {
      watch.current.observer.disconnect()
      watch.current.line = line
      if (line !== null) watch.current.observer.observe(line)
    }
    const said = text ?? own.textContent
    setRepeated([...row.querySelectorAll(ROW_PARTS[part])].some(element => element.textContent === said && whole(element)))
  }, [part, text])
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    watch.current = { observer, line: null }
    return () => { observer.disconnect(); watch.current = null }
  }, [measure])
  // The row's width is that of its first line; its texts change only in a render, which reaches this step too.
  useLayoutEffect(measure)
  return createElement(as, { ref, className, hidden: repeated }, children)
}

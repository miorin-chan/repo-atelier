/**
 * The change tree's window onto the timeline that holds it.
 *
 * The tree has no scrollport of its own: it opens under its revision's row and
 * scrolls with the timeline. The row and the step's bar stay pinned above it,
 * so the tree is read through what is left of the view below them. Offsets
 * here count from the tree's own top.
 */

import { findAncestor, hasClass } from '../keys.js'

/** The part of the timeline's view a change tree is read through. */
export interface TreeView {
  /** The element that scrolls. */
  readonly scroller: HTMLElement
  /** The tree offset at the top edge; negative while the tree starts further down the screen. */
  top: number
  readonly height: number
  /** The top and bottom edge on screen. */
  edges(): { top: number; bottom: number }
}

/** The layout offset of one element from the top of an ancestor. */
export function offsetWithin(element: HTMLElement, ancestor: HTMLElement): number {
  let top = 0
  for (let node: HTMLElement | null = element; node !== null && node !== ancestor; node = node.offsetParent as HTMLElement | null) {
    top += node.offsetTop
  }
  return top
}

/** The view of one tree, or null while no timeline holds it. */
export function treeView(tree: HTMLElement | null): TreeView | null {
  const step = findAncestor(tree, null, node => hasClass(node, 'vcs-timeline-step')) as HTMLElement | null
  const scroller = findAncestor(step, null, node => hasClass(node, 'vcs-timeline-scroll')) as HTMLElement | null
  if (tree === null || step === null || scroller === null) return null
  const start = offsetWithin(step, scroller)
  // What precedes the tree in its step, the room of its row and the bar, is what stays pinned.
  const pinned = offsetWithin(tree, step)
  return {
    scroller,
    get top() { return scroller.scrollTop - start },
    set top(value) { scroller.scrollTop = Math.max(0, start + value) },
    get height() { return Math.max(0, scroller.clientHeight - pinned) },
    edges() {
      const { top, bottom } = scroller.getBoundingClientRect()
      return { top: top + pinned, bottom }
    },
  }
}

/**
 * Scroll the least that shows a span of the tree below its sticky heads; a
 * span taller than the view keeps its top in view.
 */
export function revealSpan(view: TreeView, top: number, height: number, stickyBottom: number): void {
  if (top < view.top + stickyBottom) view.top = Math.min(view.top, Math.max(0, top - stickyBottom))
  else if (top + height > view.top + view.height) view.top = Math.min(top - stickyBottom, top + height - view.height)
}

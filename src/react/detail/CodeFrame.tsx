/**
 * The frame that reads the timeline and its open step, or one file.
 *
 * A revision's detail lives inside the timeline's rows, yet the file it opens
 * takes the whole frame. The detail therefore hands its file layer up to this
 * frame, which draws it over the timeline and holds the timeline inert until
 * the layer closes. The timeline stays mounted, so closing the layer finds
 * every row, fold, and scroll offset untouched.
 */

import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'

/** Where a detail puts the file layer it opened. */
export interface CodeFrameSlot {
  /** Draw a layer over the frame, or null to show the timeline again. */
  show(layer: ReactNode): void
  layer(): ReactNode
  covered(): boolean
  subscribe(listener: () => void): () => void
}

export function createCodeFrame(): CodeFrameSlot {
  const listeners = new Set<() => void>()
  let current: ReactNode = null
  return {
    show(layer) {
      if (layer === current) return
      current = layer
      for (const listener of listeners) listener()
    },
    layer: () => current,
    covered: () => current !== null,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** Draw the frame's content, and the file layer over it while one is open. */
export function CodeFrame({ slot, children }: { slot: CodeFrameSlot; children: ReactNode }) {
  const layer = useSyncExternalStore(slot.subscribe, slot.layer)
  return (
    <div className="vcs-code-frame">
      <div className="vcs-code-frame-base" inert={layer !== null}>{children}</div>
      {layer}
    </div>
  )
}

/**
 * The frame that reads the timeline and its open step, or one file.
 * Delegates to `@miorin/workbench-ui/layout`'s `LayerFrame`.
 */

import { createLayerFrame, LayerFrame } from '@miorin/workbench-ui/layout'
import type { LayerFrameSlot } from '@miorin/workbench-ui/layout'
import type { ReactNode } from 'react'

export type CodeFrameSlot = LayerFrameSlot

export function createCodeFrame(): CodeFrameSlot {
  return createLayerFrame()
}

export function CodeFrame({ slot, children }: { slot: CodeFrameSlot; children: ReactNode }) {
  return <LayerFrame slot={slot} classPrefix="vcs-code-frame">{children}</LayerFrame>
}

/**
 * Where the rows of a timeline sit while one of them shows its step.
 *
 * Every row has one height. The open row makes room below itself, so the rows
 * after it move down by that much and the lanes that pass it grow longer.
 */

import { DEFAULT_ROW_HEIGHT } from './layout.js'
import type { GraphPoint } from './layout.js'

/** The room an open row makes for its step. */
export interface RowGap {
  /** The open row. */
  after: number
  /** The height of its step, in CSS pixels. */
  height: number
}

/** The top of one row, in CSS pixels. */
export function rowTop(index: number, gap: RowGap | null): number {
  return index * DEFAULT_ROW_HEIGHT + (gap !== null && index > gap.after ? gap.height : 0)
}

/** The row at one offset; the room below the open row belongs to it. */
export function rowAt(top: number, gap: RowGap | null): number {
  if (gap !== null && top >= rowTop(gap.after + 1, gap)) return Math.floor((top - gap.height) / DEFAULT_ROW_HEIGHT)
  return Math.max(0, Math.min(gap?.after ?? Infinity, Math.floor(top / DEFAULT_ROW_HEIGHT)))
}

/**
 * Stretch a lane over the room below the open row. A lane keeps its lane
 * across the room and bends only in the row after it, so both rows look as
 * they do side by side.
 */
export function stretchLane(points: readonly GraphPoint[], gap: RowGap): GraphPoint[] {
  const edge = gap.after + 1
  const room = gap.height / DEFAULT_ROW_HEIGHT
  return points.flatMap(({ x, y }, at) => {
    if (y <= edge) return [{ x, y }]
    const previous = points[at - 1]
    const crosses = previous !== undefined && previous.y <= edge && previous.x !== x
    return [...(crosses ? [{ x: previous.x, y: previous.y + room }] : []), { x, y: y + room }]
  })
}

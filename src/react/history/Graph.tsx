/**
 * SVG lane-graph overlay for the timeline (working tree + commit history).
 *
 * The SVG scrolls natively with the rows. Its position and viewBox cover the
 * same buffered slice of the list, so shifting the window never moves a dot
 * relative to its row, even between browser scroll and React updates.
 *
 * Lane geometry comes from `layout.js` in upstream pixel space: x is already in
 * pixels (lane centers 10, 22, 34, ...) and y is in rows (commit i at row
 * center i + 0.5). What lies below the open row moves down by its step's
 * height, and the lanes beside the step stretch over it.
 */

import { useMemo } from 'react'
import {
  COLOR_PALETTE,
  DEFAULT_ROW_HEIGHT,
  LANE_UNIT,
  buildPathD,
  graphWidth,
  resolveColor,
} from './layout.js'
import type { GraphLayout, GraphLink } from './layout.js'
import { rowTop, stretchLane } from './rows.js'
import type { RowGap } from './rows.js'
import { useTokenVar } from '../theme.js'

// `graphWidth`, `buildPathD` and the lane constants are re-exported so the
// history view can take its whole graph API from this module.
export { buildPathD, COLOR_PALETTE, DEFAULT_ROW_HEIGHT, LANE_UNIT, graphWidth }

// The lane geometry types live with the layout that produces them; re-export
// them here so the history view imports its whole graph API from one module.
export type { GraphDot, GraphDotType, GraphLayout, GraphLink, GraphPath, GraphPoint } from './layout.js'

/** Radius of a regular commit dot, in pixels. */
export const DOT_RADIUS = 3.5

/** Radius of the HEAD ring, in pixels. */
export const HEAD_DOT_RADIUS = 4

/** Radius of the subtle ring drawn around the selected commit dot. */
export const SELECTED_RING_RADIUS = 6.5

/** The timeline lane graph's props. */
export interface GraphProps {
  layout: GraphLayout
  /** Buffered row range [first, last), excluding any detached focus row. */
  first: number
  last: number
  /** The room the open row makes for its step. */
  gap?: RowGap | null
  width?: number
  selectedIndex?: number
  highlightStash?: boolean
  /** The height of a row, where it is not the timeline's; such a list has no open row. */
  rowHeight?: number
}

/** Timeline lane graph. */
export function Graph({
  layout,
  first: visibleStartRow,
  last: visibleEndRow,
  gap = null,
  width = 120,
  selectedIndex = -1,
  highlightStash = false,
  rowHeight = DEFAULT_ROW_HEIGHT,
}: GraphProps) {
  const tv = useTokenVar()
  const paths = layout?.paths ?? []
  const links = layout?.links ?? []
  const dots = layout?.dots ?? []

  // Geometry in content coordinates, recomputed only when the layout or the
  // open row's room changes: scrolling must not rebuild SVG `d` strings.
  const { pathDs, pathBounds } = useMemo(() => {
    const ds = new Array<string>(paths.length)
    const bounds = new Array<{ minY: number; maxY: number }>(paths.length)
    for (let i = 0; i < paths.length; i++) {
      const points = paths[i].points
      ds[i] = buildPathD(gap === null ? points : stretchLane(points, gap), rowHeight)
      let minY = Infinity
      let maxY = -Infinity
      for (let j = 0; j < points.length; j++) {
        const y = points[j].y
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      bounds[i] = { minY, maxY }
    }
    return { pathDs: ds, pathBounds: bounds }
  }, [gap, paths, rowHeight])

  // A path or link can enter the drawn window from either side, so keep
  // everything whose row span touches the buffered window.
  const visiblePaths = useMemo(() => {
    const visible: { key: number; d: string; color: string; dashed: boolean }[] = []
    for (let i = 0; i < pathDs.length; i++) {
      if (!pathDs[i]) continue
      const bounds = pathBounds[i]
      if (bounds.maxY < visibleStartRow - 1 || bounds.minY > visibleEndRow + 1) continue
      const path = paths[i]
      visible.push({ key: i, d: pathDs[i],
        color: path.neutral ? tv('alias-border-l2') : resolveColor(path.color), dashed: path.dashed === true })
    }
    return visible
  }, [pathDs, pathBounds, paths, visibleStartRow, visibleEndRow, tv])

  const visibleLinks = useMemo(() => {
    const visible: {
      key: number
      start: GraphLink['start']
      control: GraphLink['control']
      end: GraphLink['end']
      color: string
    }[] = []
    for (let i = 0; i < links.length; i++) {
      const link = links[i]
      const lowY = Math.min(link.start.y, link.end.y)
      const highY = Math.max(link.start.y, link.end.y)
      if (highY < visibleStartRow - 1 || lowY > visibleEndRow + 1) continue
      visible.push({
        key: i,
        start: link.start,
        control: link.control,
        end: link.end,
        color: resolveColor(link.color),
      })
    }
    return visible
  }, [links, visibleStartRow, visibleEndRow])

  const visibleDots = useMemo(() => {
    return dots.slice(visibleStartRow, visibleEndRow).flatMap((dot, offset) => dot === null ? [] : [{
      index: visibleStartRow + offset,
      center: dot.center,
      color: dot.type === 'stash' && highlightStash ? 'var(--vcs-state-stash)'
        : dot.neutral ? tv('alias-label-tertiary') : resolveColor(dot.color),
      type: dot.type,
      selected: visibleStartRow + offset === selectedIndex,
    }])
  }, [dots, highlightStash, visibleStartRow, visibleEndRow, selectedIndex, tv])

  if (visibleEndRow <= visibleStartRow || width <= 0) return null

  /** How far one row's marks sit below where they would without an open step. */
  const shift = (row: number) => rowTop(row, gap, rowHeight) - row * rowHeight
  const top = rowTop(visibleStartRow, gap, rowHeight)
  const height = rowTop(visibleEndRow, gap, rowHeight) - top

  return (
    <svg
      className="vcs-graph"
      aria-hidden="true"
      width={width}
      height={height}
      style={{ top }}
      viewBox={`0 ${top} ${width} ${height}`}
    >
      <g>
        {visiblePaths.map((path) => (path.dashed ? (
          <path key={`path-${path.key}`} className="vcs-graph-path vcs-graph-path-dashed" d={path.d} stroke={path.color} />
        ) : (
          <g key={`path-${path.key}`}>
            <path className="vcs-graph-path-halo" d={path.d} stroke={path.color} />
            <path className="vcs-graph-path" d={path.d} stroke={path.color} />
          </g>
        )))}

        {visibleLinks.map((link) => {
          const d = linkPathD(link, rowHeight, shift(Math.floor(link.start.y)))
          return (
            <g key={`link-${link.key}`}>
              <path className="vcs-graph-link-halo" d={d} stroke={link.color} />
              <path className="vcs-graph-link" d={d} stroke={link.color} />
            </g>
          )
        })}

        {visibleDots.map((dot) => {
          const cx = dot.center.x
          const cy = dot.center.y * rowHeight + shift(dot.index)
          const shape = (() => {
            switch (dot.type) {
              case 'stash':
                return <rect className="vcs-graph-dot vcs-graph-dot-stash"
                  x={-4} y={-4} width={8} height={8} rx={1} transform={`translate(${cx} ${cy}) rotate(45)`} />
              case 'batch':
                return <rect className="vcs-graph-dot vcs-graph-dot-batch"
                  x={cx - 4} y={cy - 4} width={8} height={8} rx={1.5} fill={dot.color} />
              case 'head':
              case 'worktree':
              case 'working':
              case 'merge':
                return <circle className={`vcs-graph-dot vcs-graph-dot-${dot.type}`} cx={cx} cy={cy}
                  r={dot.type === 'merge' ? DOT_RADIUS : HEAD_DOT_RADIUS} fill={tv('alias-bg-base')} stroke={dot.color} />
              case 'burst':
                return <>
                  <circle className="vcs-graph-dot vcs-graph-dot-burst" cx={cx} cy={cy} r={DOT_RADIUS + 2.5} stroke={dot.color} />
                  <circle className="vcs-graph-dot" cx={cx} cy={cy} r={DOT_RADIUS} fill={dot.color} />
                </>
              case 'default':
                return <circle className="vcs-graph-dot" cx={cx} cy={cy} r={DOT_RADIUS} fill={dot.color} />
            }
          })()
          return (
            <g key={`dot-${dot.index}`}>
              {dot.selected && (dot.type !== 'stash' || highlightStash)
                ? <circle className="vcs-graph-dot-selected" cx={cx} cy={cy} r={SELECTED_RING_RADIUS} stroke={dot.color} />
                : null}
              {shape}
            </g>
          )
        })}
      </g>
    </svg>
  )
}

/** Build the quadratic merge-edge `d` attribute: start → control → end. The edge stays inside its row. */
function linkPathD(link: Pick<GraphLink, 'start' | 'control' | 'end'>, rowHeight: number, shift: number): string {
  const startX = link.start.x
  const startY = link.start.y * rowHeight + shift
  const controlX = link.control.x
  const controlY = link.control.y * rowHeight + shift
  const endX = link.end.x
  const endY = link.end.y * rowHeight + shift
  return `M ${startX} ${startY} Q ${controlX} ${controlY}, ${endX} ${endY}`
}

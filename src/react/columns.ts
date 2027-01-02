/**
 * The panel's two columns, and how the layout and the width decide which show.
 *
 * The panel reads left to right: Repositories (where) and History (when, and
 * what each step changed: the selected revision opens its changes under its
 * own row). History only makes sense with its repository in reach, so a
 * folded Repositories column is named as context at the start of History's
 * header. A panel too narrow for both columns shows the one being read.
 */

import { COLUMN_MIN, LAYOUT_COLUMNS, PANEL_LAYOUTS } from './state-schema.js'
import type { ColumnId, PanelLayout } from './state-schema.js'
export { COLUMN_MIN, LAYOUT_COLUMNS, PANEL_LAYOUTS }
export type { ColumnId, PanelLayout }

/** The narrowest panel that shows every column of a layout side by side. */
export function layoutWidth(layout: PanelLayout): number {
  return LAYOUT_COLUMNS[layout].reduce((sum, id) => sum + COLUMN_MIN[id], 0)
}

/** What decides the columns on show. */
export interface ColumnLayoutInput {
  /** The panel width; 0 before the first measurement shows every open column. */
  width: number
  layout: PanelLayout
  /** The column being read: it shows when only one fits. */
  reading: ColumnId
  /** The width the user gave Repositories, used while History takes the rest. */
  reposWidth: number
}

/** One column on show. */
export interface ShownColumn {
  id: ColumnId
  /** The drawn width, or null for the column that takes the rest. */
  width: number | null
}

/**
 * Lay out the columns on show. Side by side, Repositories keeps its own width
 * until History would drop below its minimum; a column shown alone takes the
 * whole width.
 */
export function columnLayout({ width, layout, reading, reposWidth }: ColumnLayoutInput): ShownColumn[] {
  const open = LAYOUT_COLUMNS[layout]
  if (open.length === 1) return [{ id: open[0], width: null }]
  if (width > 0 && width < layoutWidth(layout)) return [{ id: reading, width: null }]
  const wanted = Math.max(COLUMN_MIN.repos, reposWidth)
  return [
    { id: 'repos', width: width > 0 ? Math.min(wanted, width - COLUMN_MIN.history) : wanted },
    { id: 'history', width: null },
  ]
}

/** Whether a column is on show in a layout. */
export function isShown(layout: readonly ShownColumn[], id: ColumnId): boolean {
  return layout.some(column => column.id === id)
}

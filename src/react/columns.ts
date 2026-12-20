/**
 * The panel's three columns, and how folding and width decide which of them show.
 *
 * The panel reads left to right: Repositories (where), History (when), and
 * Step (what). Each column shows the selection of the column to its left, so
 * a column only makes sense with its left neighbours in reach. Folding is the
 * one way a column leaves the screen: the user picks a layout that folds
 * Repositories or History, and a panel too narrow for every open column folds
 * them from the left. A folded column to the left of a shown one is named as
 * context at the start of the next shown column's header.
 */

/** One column of the panel, in reading order. */
export type ColumnId = 'repos' | 'history' | 'step'

/** The columns in reading order. */
export const COLUMNS: readonly ColumnId[] = Object.freeze(['repos', 'history', 'step'])

/** The narrowest each column may be drawn. */
export const COLUMN_MIN: Readonly<Record<ColumnId, number>> = Object.freeze({ repos: 280, history: 300, step: 440 })

/**
 * The column layouts the user chooses from. `repos`, `history`, and `step`
 * name the first open column, every column to its right staying open;
 * `tiles` widens Repositories into tiles that fill the panel by themselves.
 */
export type PanelLayout = 'repos' | 'history' | 'step' | 'tiles'

/** The layouts in the order the layout menu lists them. */
export const PANEL_LAYOUTS: readonly PanelLayout[] = Object.freeze(['repos', 'history', 'step', 'tiles'])

/** The columns each layout keeps open, in reading order. */
export const LAYOUT_COLUMNS: Readonly<Record<PanelLayout, readonly ColumnId[]>> = Object.freeze({
  repos: Object.freeze(['repos', 'history', 'step'] as const),
  history: Object.freeze(['history', 'step'] as const),
  step: Object.freeze(['step'] as const),
  tiles: Object.freeze(['repos'] as const),
})

/** The narrowest panel that shows every column of a layout side by side. */
export function layoutWidth(layout: PanelLayout): number {
  return LAYOUT_COLUMNS[layout].reduce((sum, id) => sum + COLUMN_MIN[id], 0)
}

/** What decides the columns on show. */
export interface ColumnLayoutInput {
  /** The panel width; 0 before the first measurement shows every open column. */
  width: number
  /** The columns the user has not folded. Step always counts as open. */
  open: ReadonlySet<ColumnId>
  /** The column being read: it always shows, and the columns on show end at it or to its right. */
  reading: ColumnId
  /** The widths the user gave Repositories and History, used while another column takes the rest. */
  widths: Readonly<{ repos: number; history: number }>
  /** The column that fills the panel by itself, folding every other one: Repositories while tiled. */
  alone?: ColumnId | null
}

/** One column on show. */
export interface ShownColumn {
  id: ColumnId
  /** The folded columns between the previous shown column and this one, in reading order. */
  folded: ColumnId[]
  /** The drawn width, or null for the column that takes the rest. */
  width: number | null
}

/** The width a column asks for when it does not take the rest. */
function preferredWidth(id: ColumnId, widths: ColumnLayoutInput['widths']): number {
  return id === 'step' ? COLUMN_MIN.step : Math.max(COLUMN_MIN[id], widths[id])
}

/**
 * Lay out the columns on show.
 *
 * The open columns form a run in reading order. The panel shows the longest
 * window of that run that fits by minimum widths and holds the reading
 * column, preferring windows that end further right: what was selected stays
 * readable beside the column it came from. Fixed columns keep their own
 * width until the flexible one would drop below its minimum, then shrink from
 * the left. A column shown alone takes the whole width.
 */
export function columnLayout(input: ColumnLayoutInput): ShownColumn[] {
  if (input.alone != null) return [{ id: input.alone, folded: COLUMNS.slice(0, COLUMNS.indexOf(input.alone)), width: null }]
  const open = COLUMNS.filter(id => id === 'step' || input.open.has(id))
  // A folded reading column hands the reading to the next open one on its right.
  const readingAt = COLUMNS.indexOf(input.reading)
  const reading = open.find(id => COLUMNS.indexOf(id) >= readingAt) ?? 'step'
  const at = open.indexOf(reading)
  const fits = (window: readonly ColumnId[]): boolean => input.width <= 0
    || window.reduce((sum, id) => sum + COLUMN_MIN[id], 0) <= input.width

  let window: ColumnId[] = [reading]
  for (let count = open.length; count > 1; count -= 1) {
    const start = Math.min(at, open.length - count)
    const candidate = open.slice(start, start + count)
    if (fits(candidate)) {
      window = candidate
      break
    }
  }

  const flex = window[window.length - 1]
  const widths = new Map(window.map(id => [id, id === flex ? 0 : preferredWidth(id, input.widths)]))
  if (input.width > 0) {
    // Shrink fixed columns from the left until the flexible one has its minimum.
    let excess = [...widths.values()].reduce((sum, value) => sum + value, 0) + COLUMN_MIN[flex] - input.width
    for (const id of window) {
      if (excess <= 0) break
      if (id === flex) continue
      const width = widths.get(id) ?? 0
      const shrink = Math.min(excess, width - COLUMN_MIN[id])
      widths.set(id, width - shrink)
      excess -= shrink
    }
  }

  return window.map((id, index) => {
    const from = index === 0 ? 0 : COLUMNS.indexOf(window[index - 1]) + 1
    return {
      id,
      folded: COLUMNS.slice(from, COLUMNS.indexOf(id)),
      width: id === flex ? null : widths.get(id) ?? null,
    }
  })
}

/** Whether a column is on show in a layout. */
export function isShown(layout: readonly ShownColumn[], id: ColumnId): boolean {
  return layout.some(column => column.id === id)
}

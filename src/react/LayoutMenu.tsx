/**
 * The panel's one layout control, at the end of the rightmost title row: the
 * panel's top-right corner.
 *
 * Every way to change which columns show lives in this menu: the four
 * layouts, the column a panel too narrow for its layout shows, and the host's
 * cross-view jump. Step folds only for the tiles, so whenever two columns show
 * the button sits in Step's header and does not move; while tiled it ends the
 * Repositories header instead. It wears the chosen layout, so it also tells
 * which columns are folded. Names in the headers stay plain text.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Translate } from './translate.js'
import { layoutWidth, PANEL_LAYOUTS } from './columns.js'
import type { ColumnId, PanelLayout } from './columns.js'
import type { DetailView } from './state.js'
import { formatCount } from './format.js'
import { Tooltip } from './primitives.js'
import { menuPosition, useFloatingMenu } from './useFloatingMenu.js'
import type { MenuPosition } from './useFloatingMenu.js'
import { CheckIcon, DiagonalArrowIcon, LayoutIcon } from './ui.jsx'

/** Direction of a cross-view jump: up-left to a wider view, down-right to a narrower one. */
export type ViewJumpDirection = 'up-left' | 'down-right'

/** A host-provided jump that shows the same reading in another view. */
export interface ViewJump {
  readonly direction: ViewJumpDirection
  /** The menu item's label. */
  readonly label: string
  /** A longer description of the destination, for the item's tooltip. */
  readonly title: string
  readonly onJump: () => void
}

/** The columns a panel too narrow for its layout shows one at a time. */
export interface LayoutReading {
  /** The column on show. */
  current: ColumnId
  /** The layout's columns, in reading order. */
  columns: readonly ColumnId[]
  onRead: (column: ColumnId) => void
}

export interface LayoutMenuProps {
  layout: PanelLayout
  /** The panel width, 0 before the first measurement. */
  width: number
  onLayout: (layout: PanelLayout) => void
  /** Set while the panel shows fewer columns than the layout keeps open. */
  reading?: LayoutReading | null
  jump?: ViewJump | undefined
  /** What Step shows, which names it in the menu: the step's changes, or its version's whole file tree. */
  stepScope?: DetailView
  t: Translate
  locale?: string
}

/** Width of the layout menu in CSS pixels. */
const LAYOUT_MENU_WIDTH = 240

/** The items the arrow keys walk through. */
const ITEMS = '[role="menuitemradio"], [role="menuitem"]'

const LAYOUT_LABEL: Readonly<Record<DetailView, Readonly<Record<PanelLayout, string>>>> = {
  changes: {
    repos: 'layout.repos.changes', history: 'layout.history.changes', step: 'layout.step.changes', tiles: 'layout.tiles',
  },
  files: {
    repos: 'layout.repos.files', history: 'layout.history.files', step: 'layout.step.files', tiles: 'layout.tiles',
  },
}

const COLUMN_LABEL: Readonly<Record<DetailView, Readonly<Record<ColumnId, string>>>> = {
  changes: { repos: 'column.repos', history: 'column.history', step: 'column.step.changes' },
  files: { repos: 'column.repos', history: 'column.history', step: 'column.step.files' },
}

/** The layout button and its menu. */
export function LayoutMenu({ layout, width, onLayout, reading = null, jump, stepScope = 'changes', t, locale }: LayoutMenuProps) {
  const [position, setPosition] = useState<MenuPosition | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const open = position !== null
  const close = useCallback((restore: boolean) => {
    setPosition(null)
    if (restore) triggerRef.current?.focus({ preventScroll: true })
  }, [])
  const { onKeyDown, onBlur } = useFloatingMenu({ open, menuRef, triggerRef, itemSelector: ITEMS, onClose: close })
  useEffect(() => {
    if (!open) return undefined
    const frame = requestAnimationFrame(() => {
      const items = menuRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? []
      const checked = Array.from(items).find(item => item.getAttribute('aria-checked') === 'true')
      ;(checked ?? items[0])?.focus({ preventScroll: true })
    })
    return () => { cancelAnimationFrame(frame) }
  }, [open])
  const toggle = () => {
    if (open) close(false)
    else setPosition(menuPosition(triggerRef.current, LAYOUT_MENU_WIDTH, 'end'))
  }
  // A choice moves the reading, and the column it opens takes focus.
  const choose = (act: () => void) => {
    close(false)
    act()
  }

  const label = t('layout.menu')
  const current = t(LAYOUT_LABEL[stepScope][layout])
  return (
    <div className="vcs-picker-wrap vcs-layout-wrap" onBlur={onBlur}>
      <Tooltip label={`${label} · ${current}`} side="bottom" align="end" delayMs={250} disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          className="vcs-icon-button vcs-layout-button"
          data-layout={layout}
          aria-label={label}
          aria-description={current}
          aria-haspopup="menu"
          aria-expanded={open ? 'true' : undefined}
          onClick={toggle}
          onKeyDown={event => {
            if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
            event.preventDefault()
            toggle()
          }}
        >
          <LayoutIcon layout={layout} />
        </button>
      </Tooltip>
      {position === null ? null : (
        <div
          ref={menuRef}
          className="vcs-picker-menu vcs-layout-menu"
          role="menu"
          aria-label={label}
          tabIndex={-1}
          style={{ ...position, width: `${LAYOUT_MENU_WIDTH}px` }}
          onKeyDown={onKeyDown}
        >
          <div role="group" aria-label={label}>
            {PANEL_LAYOUTS.map(option => {
              const needed = layoutWidth(option)
              // A layout wider than the panel is kept as the preference and shows its columns in turn.
              const narrow = width > 0 && width < needed
                ? t('layout.narrow', { width: formatCount(needed, locale) })
                : undefined
              const hint = option === 'tiles' ? [t('tile.on'), narrow].filter(Boolean).join('\n') : narrow
              return (
                <Tooltip key={option} label={hint} side="left" delayMs={300} maxWidth={300}>
                  <button
                    type="button"
                    role="menuitemradio"
                    className="vcs-menu-item vcs-layout-item"
                    tabIndex={-1}
                    aria-checked={option === layout}
                    aria-description={narrow}
                    data-layout={option}
                    onClick={() => { choose(() => { onLayout(option) }) }}
                  >
                    <LayoutIcon layout={option} />
                    <span className="vcs-menu-item-name">{t(LAYOUT_LABEL[stepScope][option])}</span>
                    {option === layout ? <CheckIcon /> : null}
                  </button>
                </Tooltip>
              )
            })}
          </div>
          {reading === null ? null : (
            <>
              <div className="vcs-ref-ops-sep" role="separator" />
              <div role="group" aria-label={t('layout.reading')}>
                <div className="vcs-picker-section-header vcs-picker-header-title" aria-hidden="true">{t('layout.reading')}</div>
                {reading.columns.map(column => (
                  <button
                    key={column}
                    type="button"
                    role="menuitemradio"
                    className="vcs-menu-item vcs-layout-reading"
                    tabIndex={-1}
                    aria-checked={column === reading.current}
                    data-column={column}
                    onClick={() => { choose(() => { reading.onRead(column) }) }}
                  >
                    <span className="vcs-menu-item-name">{t(COLUMN_LABEL[stepScope][column])}</span>
                    {column === reading.current ? <CheckIcon /> : null}
                  </button>
                ))}
              </div>
            </>
          )}
          {jump === undefined ? null : (
            <>
              <div className="vcs-ref-ops-sep" role="separator" />
              <Tooltip label={jump.title} side="left" delayMs={300} maxWidth={340}>
                <button
                  type="button"
                  role="menuitem"
                  className="vcs-menu-item vcs-view-jump"
                  tabIndex={-1}
                  data-direction={jump.direction}
                  onClick={() => { choose(jump.onJump) }}
                >
                  <DiagonalArrowIcon direction={jump.direction} />
                  <span className="vcs-menu-item-name">{jump.label}</span>
                </button>
              </Tooltip>
            </>
          )}
        </div>
      )}
    </div>
  )
}

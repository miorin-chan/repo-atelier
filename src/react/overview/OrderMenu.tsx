/**
 * The Repositories column's order: by attention, or by folder. One order sorts
 * the rows inside their sections and the tiles alike, so it sits with the
 * column's other actions in its header.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Translate } from '../translate.js'
import { Tooltip } from '../primitives.js'
import type { ReposOrder } from '../state.js'
import { CheckIcon, OrderIcon } from '../ui.jsx'
import { useFloatingMenu } from '../useFloatingMenu.js'

const MENU_WIDTH = 200
const MENU_MARGIN = 8
const MENU_GAP = 6

const ORDERS: ReadonlyArray<{ value: ReposOrder, label: string }> = [
  { value: 'attention', label: 'overview.orderAttention' },
  { value: 'directory', label: 'overview.orderDirectory' },
]

export interface OrderMenuProps {
  order: ReposOrder
  onOrder: (order: ReposOrder) => void
  t: Translate
}

export function OrderMenu({ order, onOrder, t }: OrderMenuProps) {
  // The menu hangs under the header's end, which clips its children, so it is fixed.
  const [position, setPosition] = useState<{ left: number, top: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const open = position !== null

  const close = useCallback((restoreFocus: boolean) => {
    setPosition(null)
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }, [])
  const { onKeyDown, onBlur } = useFloatingMenu({
    open, menuRef, triggerRef, itemSelector: '[role="menuitemradio"]', onClose: close,
  })

  useEffect(() => {
    if (!open) return undefined
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true })
    })
    return () => { cancelAnimationFrame(frame) }
  }, [open])

  const toggle = () => {
    if (open) { close(false); return }
    const rect = triggerRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const viewport = typeof window === 'undefined' ? rect.right + MENU_MARGIN : window.innerWidth
    setPosition({
      left: Math.max(MENU_MARGIN, Math.min(rect.right - MENU_WIDTH, viewport - MENU_WIDTH - MENU_MARGIN)),
      top: rect.bottom + MENU_GAP,
    })
  }

  const current = ORDERS.find(entry => entry.value === order) ?? ORDERS[0]
  return (
    <div className="vcs-picker-wrap" onBlur={onBlur}>
      <Tooltip label={`${t('overview.order')}: ${t(current.label)}`} side="bottom" align="end" delayMs={250} disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          className="vcs-icon-button vcs-order-button"
          aria-label={t('overview.order')}
          aria-haspopup="menu"
          aria-expanded={open ? 'true' : undefined}
          onClick={toggle}
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' || open) return
            event.preventDefault()
            toggle()
          }}
        >
          <OrderIcon />
        </button>
      </Tooltip>
      {position === null ? null : (
        <div
          ref={menuRef}
          className="vcs-picker-menu vcs-order-menu"
          role="menu"
          aria-label={t('overview.order')}
          tabIndex={-1}
          style={{ ...position, width: `${MENU_WIDTH}px` }}
          onKeyDown={onKeyDown}
        >
          {ORDERS.map(entry => (
            <button
              key={entry.value}
              type="button"
              role="menuitemradio"
              className="vcs-menu-item"
              tabIndex={-1}
              aria-checked={entry.value === order}
              onClick={() => {
                if (entry.value !== order) onOrder(entry.value)
                close(true)
              }}
            >
              <span className="vcs-menu-item-name">{t(entry.label)}</span>
              {entry.value === order ? <CheckIcon /> : null}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

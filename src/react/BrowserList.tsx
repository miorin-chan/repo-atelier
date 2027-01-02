/**
 * Shared searchable ref/name browser keyboard movement and row action layout
 * used by `RefBrowser` and `NameBrowser`.
 */

import type { KeyboardEvent, ReactNode } from 'react'
import { anchorMenuPoint, isContextMenuKey, unmodified } from './keys.js'
import type { MenuPoint } from './PointMenu.jsx'
import { Tooltip } from './primitives.js'
import { MoreIcon } from './ui.jsx'

export function menuPointAtAnchor(anchor: HTMLElement): MenuPoint {
  const { clientX, clientY } = anchorMenuPoint(anchor)
  return { x: clientX, y: clientY }
}

export function moveInList(event: KeyboardEvent<HTMLElement>, list: HTMLElement | null, fromSearch = false) {
  if (!list || !unmodified(event) || event.shiftKey || event.nativeEvent?.isComposing) return
  const { key } = event
  if (fromSearch && key !== 'ArrowUp' && key !== 'ArrowDown') return
  const names = Array.from(list.querySelectorAll<HTMLElement>('.vcs-ref-name'))
  const index = names.findIndex(name => name.parentElement?.contains(event.target as Node))
  if (!fromSearch && index < 0) return
  const position = key === 'Home' ? 0 : key === 'End' ? names.length - 1
    : key === 'ArrowDown' ? Math.min(index + 1, names.length - 1)
    : key === 'ArrowUp' ? fromSearch ? names.length - 1 : Math.max(0, index - 1)
    : key === 'ArrowLeft' || key === 'ArrowRight' ? index : -1
  const name = names[position]
  if (!name) return
  event.preventDefault()
  event.stopPropagation()
  const toMenu = key === 'ArrowRight' || (key !== 'ArrowLeft' && !fromSearch && event.target !== names[index])
  const target = toMenu ? name.parentElement?.querySelector<HTMLElement>('.vcs-ref-more') : name
  target?.focus()
}

export interface BrowserRowProps {
  label: string
  tooltip: string
  current?: boolean | undefined
  description?: string | undefined
  menuLabel: string
  onActivate: (anchor: HTMLElement) => void
  onOpenMenu: (anchor: HTMLElement, point: MenuPoint) => void
  children: ReactNode
}

/** One keyboard-navigable ref/name row with a context menu trigger. */
export function BrowserRow({
  label,
  tooltip,
  current,
  description,
  menuLabel,
  onActivate,
  onOpenMenu,
  children,
}: BrowserRowProps) {
  return (
    <div
      className="vcs-ref-row"
      onContextMenu={event => {
        event.preventDefault()
        event.stopPropagation()
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.vcs-ref-name, .vcs-ref-more'))
        const anchor = controls.find(control => control.contains(event.target as Node)) ?? controls[0]
        if (anchor) onOpenMenu(anchor, { x: event.clientX, y: event.clientY })
      }}
      onKeyDown={event => {
        if (!isContextMenuKey(event)) return
        event.preventDefault()
        event.stopPropagation()
        const target = event.target as HTMLElement
        onOpenMenu(target, menuPointAtAnchor(target))
      }}
    >
      <Tooltip label={tooltip} side="top" maxWidth={380}>
        <button
          type="button"
          className="vcs-menu-item vcs-ref-name"
          aria-label={label}
          aria-current={current || undefined}
          aria-description={description}
          aria-keyshortcuts="Shift+F10"
          onClick={event => { onActivate(event.currentTarget) }}
        >
          {children}
        </button>
      </Tooltip>
      <Tooltip label={menuLabel} side="top">
        <button
          type="button"
          className="vcs-icon-button vcs-ref-more"
          aria-label={menuLabel}
          aria-haspopup="menu"
          onClick={event => { onOpenMenu(event.currentTarget, menuPointAtAnchor(event.currentTarget)) }}
        >
          <MoreIcon />
        </button>
      </Tooltip>
    </div>
  )
}

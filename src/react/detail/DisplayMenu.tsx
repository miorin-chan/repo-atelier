/**
 * The display options of a narrow detail toolbar, gathered in one menu.
 *
 * A wide toolbar shows each option as its own icon button. Once the tree is
 * too narrow for a side-by-side comparison, the staging layout, whole file,
 * split, wrap, and cursor-in-view options move into this menu, so the node's
 * identity keeps its room. Each option stays a checkbox: choosing one toggles
 * it and keeps the menu open.
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { Translate } from '../translate.js'
import { Tooltip } from '../primitives.js'
import { useFloatingMenu } from '../useFloatingMenu.js'
import { CheckIcon, DisplayOptionsIcon } from '../ui.jsx'

/** One display option. */
export interface DisplayOption {
  id: string
  label: string
  checked: boolean
  /** What limits the option right now, when something does. */
  description?: string | undefined
  onToggle: () => void
}

/** Props of the display menu. */
export interface DisplayMenuProps {
  options: readonly DisplayOption[]
  t: Translate
}

/** The menu button and its checkbox items. */
export function DisplayMenu({ options, t }: DisplayMenuProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const close = useCallback((restore: boolean) => {
    setOpen(false)
    if (restore) triggerRef.current?.focus({ preventScroll: true })
  }, [])
  // The toolbar stays put while the tree scrolls, and an option that changes
  // the tree's layout scrolls it to keep the reading line, so a scroll does not close the menu.
  const { onKeyDown, onBlur } = useFloatingMenu({
    open, menuRef, triggerRef, itemSelector: '[role="menuitemcheckbox"]', onClose: close, dismissOnScroll: false,
  })
  useLayoutEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[role="menuitemcheckbox"]')?.focus({ preventScroll: true })
  }, [open])
  const label = t('detail.display')
  return (
    <span className="vcs-display-menu">
      <Tooltip label={label} side="bottom" align="end" disabled={open} delayMs={250}>
        <button
          type="button"
          ref={triggerRef}
          className="vcs-icon-button vcs-diff-tool"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => { setOpen(value => !value) }}
        >
          <DisplayOptionsIcon />
        </button>
      </Tooltip>
      {open ? (
        <div ref={menuRef} className="vcs-display-popup" role="menu" aria-label={label} onKeyDown={onKeyDown} onBlur={event => {
          if (event.relatedTarget !== triggerRef.current) onBlur(event)
        }}>
          {options.map(option => (
            <Tooltip key={option.id} label={option.description} side="left" delayMs={300} maxWidth={300}>
              <button
                type="button"
                className="vcs-menu-item"
                role="menuitemcheckbox"
                tabIndex={-1}
                aria-checked={option.checked}
                aria-description={option.description}
                data-display-option={option.id}
                onClick={option.onToggle}
              >
                <span className="vcs-menu-item-name">{option.label}</span>
                {option.checked ? <CheckIcon /> : null}
              </button>
            </Tooltip>
          ))}
        </div>
      ) : null}
    </span>
  )
}

/**
 * The Step header's Render menu: every rendering preference of the reading in
 * one place, at every width, so a narrowing header moves no button. The staging
 * layout, whole file, split, wrap, and cursor-in-view options are checkboxes:
 * choosing one toggles it and keeps the menu open. Each option leads with the
 * icon of what it renders, and the check mark after its name states the choice.
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentType } from 'react'
import type { Translate } from '../translate.js'
import { Tooltip } from '../primitives.js'
import { useFloatingMenu } from '../useFloatingMenu.js'
import {
  CheckIcon, CompareSplitIcon, CursorInViewIcon, RenderIcon, StagingLayersIcon, WholeFileIcon, WrapLinesIcon,
} from '../ui.jsx'

/** The rendering preferences the menu offers. */
export type RenderOptionId = 'staging' | 'whole' | 'split' | 'wrap' | 'cursor'

/** The icon each option leads with. */
const OPTION_ICON: Record<RenderOptionId, ComponentType> = {
  staging: StagingLayersIcon,
  whole: () => <WholeFileIcon whole />,
  split: CompareSplitIcon,
  wrap: WrapLinesIcon,
  cursor: CursorInViewIcon,
}

/** One display option. */
export interface RenderOption {
  id: RenderOptionId
  label: string
  checked: boolean
  /** What limits the option right now, when something does. */
  description?: string | undefined
  onToggle: () => void
}

/** Props of the display menu. */
export interface RenderMenuProps {
  options: readonly RenderOption[]
  t: Translate
}

/** The menu button and its checkbox items. */
export function RenderMenu({ options, t }: RenderMenuProps) {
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
  const label = t('detail.render')
  return (
    <span className="vcs-render-menu">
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
          <RenderIcon />
        </button>
      </Tooltip>
      {open ? (
        <div ref={menuRef} className="vcs-render-popup" role="menu" aria-label={label} onKeyDown={onKeyDown} onBlur={event => {
          if (event.relatedTarget !== triggerRef.current) onBlur(event)
        }}>
          {options.map(option => {
            const OptionIcon = OPTION_ICON[option.id]
            return (
              <Tooltip key={option.id} label={option.description} side="left" delayMs={300} maxWidth={300}>
                <button
                  type="button"
                  className="vcs-menu-item"
                  role="menuitemcheckbox"
                  tabIndex={-1}
                  aria-checked={option.checked}
                  aria-description={option.description}
                  data-render-option={option.id}
                  onClick={option.onToggle}
                >
                  <OptionIcon />
                  <span className="vcs-menu-item-name">{option.label}</span>
                  {option.checked ? <CheckIcon /> : null}
                </button>
              </Tooltip>
            )
          })}
        </div>
      ) : null}
    </span>
  )
}

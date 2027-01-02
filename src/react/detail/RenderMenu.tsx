/**
 * The Render menu at the end of the timeline's header and of the file layer's:
 * every rendering preference of the reading in one place, at every width, so
 * neither a narrowing column nor an opening file moves its button. The staging layout, whole file, split, wrap, and
 * cursor-in-view options are checkboxes, and how rewritten lines are drawn is
 * one choice of three: choosing an item applies it and keeps the menu open.
 * Each item leads with the icon of what it renders, and the check mark after
 * its name states the choice.
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentType } from 'react'
import type { Translate } from '../translate.js'
import { Tooltip } from '../primitives.js'
import { useFloatingMenu } from '../useFloatingMenu.js'
import {
  AuthorIcon, CheckIcon, CompareSplitIcon, CursorInViewIcon, RenderIcon, RewrittenLinesIcon, ShowHiddenIcon, StagingLayersIcon, WholeFileIcon, WrapLinesIcon,
} from '../ui.jsx'
import { DIFF_STYLES } from '@miorin/workbench-ui/diff'
import type { DiffStyle } from '@miorin/workbench-ui/diff'

/** The rendering preferences the menu offers. */
export type RenderOptionId = 'staging' | 'whole' | 'split' | 'wrap' | 'cursor' | 'ignored' | 'pictures'

/** The icon each option leads with. */
const OPTION_ICON: Record<RenderOptionId, ComponentType> = {
  staging: StagingLayersIcon,
  whole: WholeFileIcon,
  split: CompareSplitIcon,
  wrap: WrapLinesIcon,
  cursor: CursorInViewIcon,
  ignored: ShowHiddenIcon,
  pictures: AuthorIcon,
}

/** One display option. */
export interface RenderOption {
  id: RenderOptionId
  label: string
  checked: boolean
  /** What limits the option right now, when something does. */
  description?: string | undefined
  /** What choosing it does beyond the panel, which shows before it is chosen. */
  notice?: string | undefined
  onToggle: () => void
}

/** The items the arrow keys walk through. */
const ITEMS = '[role="menuitemcheckbox"], [role="menuitemradio"]'

const DIFF_STYLE_LABEL: Readonly<Record<DiffStyle, string>> = {
  auto: 'diff.rewrittenAuto', lines: 'diff.rewrittenLines', inline: 'diff.rewrittenInline',
}

/** How rewritten lines are drawn, and what the choice does now. */
export interface RewrittenChoice {
  diffStyle: DiffStyle
  /** Whether diffs show side by side now, where the choice changes nothing. */
  sideBySide: boolean
  onDiffStyle: (style: DiffStyle) => void
}

/** Props of the display menu. */
export interface RenderMenuProps {
  options: readonly RenderOption[]
  /** The choice of how a one-column diff draws rewritten lines; absent where no diff shows. */
  rewritten?: RewrittenChoice | undefined
  t: Translate
}

/** The menu button and its items. */
export function RenderMenu({ options, rewritten, t }: RenderMenuProps) {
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
    open, menuRef, triggerRef, itemSelector: ITEMS, onClose: close, dismissOnScroll: false,
  })
  useLayoutEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>(ITEMS)?.focus({ preventScroll: true })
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
                  aria-description={option.notice ?? option.description}
                  data-render-option={option.id}
                  onClick={option.onToggle}
                >
                  <OptionIcon />
                  <span className="vcs-menu-item-name">
                    {option.label}
                    {option.notice === undefined ? null : <span className="vcs-menu-item-notice" aria-hidden="true">{option.notice}</span>}
                  </span>
                  {option.checked ? <CheckIcon /> : null}
                </button>
              </Tooltip>
            )
          })}
          {rewritten === undefined ? null : <RewrittenLines {...rewritten} t={t} />}
        </div>
      ) : null}
    </span>
  )
}

/** The three ways to draw a rewritten line. */
function RewrittenLines({ diffStyle, sideBySide, onDiffStyle, t }: RewrittenChoice & { t: Translate }) {
  return (
    <>
      <div className="vcs-ref-ops-sep" role="separator" />
      <div role="group" aria-label={t('diff.rewritten')}>
        <div className="vcs-picker-section-header vcs-picker-header-title" aria-hidden="true">{t('diff.rewritten')}</div>
        {DIFF_STYLES.map(style => {
          const hint = [
            style === 'auto' ? t('diff.rewrittenAutoHint') : undefined, sideBySide ? t('diff.rewrittenSplit') : undefined,
          ].filter(Boolean).join('\n') || undefined
          return (
            <Tooltip key={style} label={hint} side="left" delayMs={300} maxWidth={300}>
              <button
                type="button"
                className="vcs-menu-item"
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={style === diffStyle}
                aria-description={hint}
                data-diff-style={style}
                onClick={() => { onDiffStyle(style) }}
              >
                <RewrittenLinesIcon style={style} />
                <span className="vcs-menu-item-name">{t(DIFF_STYLE_LABEL[style])}</span>
                {style === diffStyle ? <CheckIcon /> : null}
              </button>
            </Tooltip>
          )
        })}
      </div>
    </>
  )
}

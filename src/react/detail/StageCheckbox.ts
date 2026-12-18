import { createElement as h } from 'react'
import type { ButtonHTMLAttributes } from 'react'
import { Tooltip } from '../primitives.js'

/** Props of one tri-state Git index control. */
export interface StageCheckboxProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onToggle' | 'checked' | 'disabled' | 'className'> {
  checked?: boolean | 'mixed'
  disabled?: boolean
  label: string
  onToggle: (element: HTMLElement) => void | Promise<void>
  className?: string
}

/** A Git index state whose action is applied by the Host before the state changes. */
export function StageCheckbox({ checked, disabled, label, onToggle, className = '', ...props }: StageCheckboxProps) {
  return h(
    Tooltip,
    { label, side: 'right', delayMs: 300, maxWidth: 320 },
    h('button', {
      ...props,
      type: 'button',
      role: 'checkbox',
      className: `vcs-stage-checkbox ${className}`,
      'aria-checked': checked,
      'aria-disabled': disabled || undefined,
      'aria-label': label,
      onClick: event => {
        event.stopPropagation()
        if (disabled) return
        event.currentTarget.focus({ preventScroll: true })
        void onToggle(event.currentTarget)
      },
    }, h('span', { className: 'vcs-stage-mark', 'aria-hidden': 'true' })),
  )
}

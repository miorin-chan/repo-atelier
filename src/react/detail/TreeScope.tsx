/**
 * The tree's scope, at the top of the tree: the files this step changed, or
 * every file of its version. It picks what the tree lists, so it sits with the
 * tree rather than in the column header, and a row of its own leaves room
 * beside it for the tree's other controls.
 */

import type { KeyboardEvent, ReactNode } from 'react'
import type { Translate } from '../translate.js'
import { formatCount } from '../format.js'
import { Tooltip } from '../primitives.js'
import type { DetailView } from '../state.js'

export interface TreeScopeProps {
  scope: DetailView
  /** How many files the step changed. */
  changed: number
  onScope: (scope: DetailView) => void
  /** Controls beside the scope, such as the path search. */
  children?: ReactNode
  t: Translate
  locale?: string
}

const SCOPES: ReadonlyArray<{ value: DetailView, label: string, hint: string }> = [
  { value: 'changes', label: 'detail.scopeChanged', hint: 'detail.scopeChangedHint' },
  { value: 'files', label: 'detail.scopeAll', hint: 'detail.scopeAllHint' },
]

export function TreeScope({ scope, changed, onScope, children = null, t, locale }: TreeScopeProps) {
  // One radio group: arrows move the choice, and Tab leaves from the chosen one.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    event.stopPropagation()
    const next = scope === 'changes' ? 'files' : 'changes'
    onScope(next)
    const group = event.currentTarget.parentElement
    requestAnimationFrame(() => {
      group?.querySelector<HTMLElement>(`[data-scope="${next}"]`)?.focus({ preventScroll: true })
    })
  }
  return (
    <div className="vcs-tree-scope">
      <div className="vcs-tree-scope-choices" role="radiogroup" aria-label={t('detail.scope')}>
        {SCOPES.map(entry => {
          const checked = entry.value === scope
          return (
            <Tooltip key={entry.value} label={t(entry.hint)} side="bottom" delayMs={300} maxWidth={320}>
              <button
                type="button"
                role="radio"
                className="vcs-scope-option"
                data-scope={entry.value}
                aria-checked={checked}
                tabIndex={checked ? 0 : -1}
                onClick={() => { if (!checked) onScope(entry.value) }}
                onKeyDown={onKeyDown}
              >
                {t(entry.label)}
                {entry.value === 'changes' ? <b>{formatCount(changed, locale)}</b> : null}
              </button>
            </Tooltip>
          )
        })}
      </div>
      {children}
    </div>
  )
}

/**
 * The Repositories column's state chips, one per pointer state, in the list
 * and the tiles alike. In the list a chip filters the rows to its state; in the
 * tiles it steps through that state's pointers (number keys 1–7, Shift steps
 * back). The list leaves out a state with nothing in it unless it is chosen;
 * the tiles keep all seven, so each number key stays on its chip.
 */

import type { ReactNode } from 'react'
import type { Translate } from '../translate.js'

import { formatCount } from '../format.js'
import { Tooltip } from '../primitives.js'
import type { FilterId } from './model.js'
import { FILTERS } from './model.js'
import { FILTER_KEYS } from './labels.js'

/** What pressing a chip does. */
export type ChipMode =
  | { kind: 'filter', onToggle: (id: FilterId) => void }
  /** `index` is the position in the active traversal, from 0, of its `total` hits. */
  | { kind: 'step', index: number, total: number, onStep: (id: FilterId, direction: 1 | -1) => void }

export interface StateChipsProps {
  counts: Readonly<Record<FilterId, number>>
  /** The chosen state: the list's filter, or the tiles' traversal. */
  active: FilterId | null
  mode: ChipMode
  /** Chips before the states, such as the turn graph filter. */
  leading?: ReactNode
  t: Translate
  locale?: string
}

export function StateChips({ counts, active, mode, leading = null, t, locale }: StateChipsProps) {
  const stepping = mode.kind === 'step'
  return (
    <div className="vcs-state-chips" role="group" aria-label={t(stepping ? 'tile.states' : 'overview.filters')}>
      {leading}
      {FILTERS.map((id, position) => {
        const count = counts[id]
        const pressed = active === id
        if (!stepping && count === 0 && !pressed) return null
        const label = t(FILTER_KEYS[id])
        const tip = !stepping ? `${t('overview.filters')}: ${label} (${formatCount(count, locale)})`
          : count === 0 ? t('tile.none', { state: label }) : t('tile.next', { state: label })
        return (
          <Tooltip key={id} label={tip} side="bottom" delayMs={stepping ? 250 : 350} maxWidth={320}>
            <button
              type="button"
              className="vcs-state-chip"
              data-state={id}
              aria-pressed={pressed}
              aria-disabled={(stepping && count === 0) || undefined}
              data-zero={count === 0 || undefined}
              onClick={event => {
                if (mode.kind === 'filter') mode.onToggle(id)
                else if (count > 0) mode.onStep(id, event.shiftKey ? -1 : 1)
              }}
            >
              <span className="vcs-state-dot" aria-hidden="true" />
              {label}
              <b>{count}</b>
              {stepping && pressed && mode.total > 0 ? <span className="vcs-state-position">{mode.index + 1}/{mode.total}</span> : null}
              {stepping ? <kbd aria-hidden="true">{position + 1}</kbd> : null}
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}

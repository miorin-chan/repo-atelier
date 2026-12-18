/**
 * The header each column opens with.
 *
 * A header names its column's subject on the left and carries only the
 * actions on that subject on the right; the three headers stand on one row
 * and read as a path. A column folded to the left of this one leaves a crumb
 * at the header's start, which unfolds it.
 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { Translate } from './translate.js'
import type { ColumnId } from './columns.js'
import { Tooltip } from './primitives.js'
import { BackIcon, ColumnFoldIcon, IconButton } from './ui.jsx'

/** One folded column as its crumb shows it. */
export interface Crumb {
  id: ColumnId
  /** The folded column's subject, such as the workspace or the repository name. */
  label: string
  /** A longer description for the tooltip, such as a path. */
  detail?: string | undefined
  onOpen: () => void
}

/** The crumbs of the columns folded to the left of one header. */
export function Crumbs({ crumbs, t }: { crumbs: readonly Crumb[]; t: Translate }) {
  if (crumbs.length === 0) return null
  return (
    <span className="vcs-crumbs" role="group" aria-label={t('column.folded')}>
      {crumbs.map(crumb => (
        <Tooltip
          key={crumb.id}
          label={[crumb.detail, t(crumb.id === 'repos' ? 'column.unfoldRepos' : 'column.unfoldHistory')].filter(Boolean).join('\n')}
          side="bottom"
          delayMs={300}
          maxWidth={360}
        >
          <button
            type="button"
            className="vcs-crumb"
            data-column={crumb.id}
            aria-label={t('column.unfold', { name: crumb.label })}
            onMouseDown={event => { event.stopPropagation() }}
            onClick={event => { event.stopPropagation(); crumb.onOpen() }}
          >
            <BackIcon />
            <span className="vcs-crumb-label">{crumb.label}</span>
          </button>
        </Tooltip>
      ))}
    </span>
  )
}

/** The button that folds a column into a crumb of the next one. */
export function FoldButton({ column, onFold, t }: { column: 'repos' | 'history'; onFold: () => void; t: Translate }) {
  return (
    <IconButton
      label={t(column === 'repos' ? 'column.foldRepos' : 'column.foldHistory')}
      onClick={onFold}
      className="vcs-column-fold"
      tooltipSide="bottom"
      tooltipAlign="end"
    >
      <ColumnFoldIcon />
    </IconButton>
  )
}

export interface ColumnHeaderProps {
  column: ColumnId
  crumbs?: readonly Crumb[]
  /** The column's subject; it shrinks first when the header runs out of room. */
  subject: ReactNode
  /** The actions on the subject, at the header's end. */
  actions?: ReactNode
  /** The host's trailing control, given only to the rightmost header. */
  trailing?: ReactNode
  t: Translate
}

/** Render one column's header. */
export function ColumnHeader({ column, crumbs = [], subject, actions = null, trailing = null, t }: ColumnHeaderProps) {
  return (
    <div className="vcs-column-head" data-column={column}>
      <Crumbs crumbs={crumbs} t={t} />
      <div className="vcs-column-subject">{subject}</div>
      {actions === null && trailing === null ? null : (
        <div className="vcs-column-actions">
          {actions}
          {trailing}
        </div>
      )}
    </div>
  )
}

/** Milliseconds the progress line takes to fade out; matches `.vcs-progress` in `styles.css`. */
const PROGRESS_FADE = 240

/** Whether work is running and what to announce for it. */
interface ProgressLineProps {
  busy: boolean
  label: string
}

/**
 * The thin sweep along the bottom edge of the header row. It stays mounted,
 * so it fades out from wherever its fade-in had got to instead of vanishing
 * mid-sweep; the sweep itself only runs while busy and during the fade.
 */
export function ProgressLine({ busy, label }: ProgressLineProps) {
  // Set once work starts; cleared when the fade-out after it has finished.
  const [sweeping, setSweeping] = useState(busy)
  useEffect(() => {
    if (busy) {
      setSweeping(true)
      return undefined
    }
    const timer = setTimeout(() => { setSweeping(false) }, PROGRESS_FADE)
    return () => { clearTimeout(timer) }
  }, [busy])
  return (
    <span
      className="vcs-progress"
      role="status"
      data-busy={busy ? 'true' : undefined}
      data-sweeping={busy || sweeping ? 'true' : undefined}
    >
      {busy ? <span className="vcs-sr-only">{label}</span> : null}
    </span>
  )
}

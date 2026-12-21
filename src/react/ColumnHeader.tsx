/**
 * The header each column opens with.
 *
 * A header has two rows. The title row names the column's subject and carries
 * no action, so a long repository or branch name keeps the row to itself; the
 * three title rows stand side by side and read as a path. The tools row below
 * holds the actions on that subject, the frequent ones at its start and the
 * rare ones at its end. A column folded to the left of this one is named as
 * quiet context before the subject; the panel's one layout control, at the
 * end of the rightmost title row, unfolds it again.
 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { ColumnId } from './columns.js'
import { repositoryTitle } from './format.js'
import { Tooltip } from './primitives.js'

/** One folded column to the left of a header, named as context. */
export interface FoldedColumn {
  id: ColumnId
  /** The folded column's subject, such as the workspace name or the repository's path in it. */
  label: ReactNode
  /** A longer description for the tooltip, such as a path. */
  detail?: string | undefined
}

export interface RepositoryNameProps {
  repository: { readonly path: string, readonly name: string }
  /** The workspace directory the path is relative to. */
  cwd: string | null | undefined
}

/** A repository's title: its path in the workspace, whose directory gives up its width before the name does. */
export function RepositoryName({ repository, cwd }: RepositoryNameProps) {
  const { dir, base } = repositoryTitle(cwd, repository)
  if (dir === '') return base
  return (
    <span className="vcs-repo-path">
      <span className="vcs-repo-path-dir">{dir}</span>
      <span className="vcs-repo-path-base">{base}</span>
    </span>
  )
}

/** The names of the columns folded to the left of one header: plain text, never a control. */
function FoldedContext({ folded }: { folded: readonly FoldedColumn[] }) {
  if (folded.length === 0) return null
  return (
    <span className="vcs-column-context">
      {folded.map(column => (
        <Tooltip key={column.id} label={column.detail} side="bottom" delayMs={300} maxWidth={360}>
          <span className="vcs-column-context-name" data-column={column.id}>{column.label}</span>
        </Tooltip>
      ))}
    </span>
  )
}

/** The actions in a header's tools row. */
export interface ColumnTools {
  /** The frequent actions, from the row's start. */
  start?: ReactNode
  /** The rare actions, at the row's end. */
  end?: ReactNode
}

export interface ColumnHeaderProps {
  column: ColumnId
  /** Extra classes for the header element. */
  className?: string
  /** Columns folded to the left of this one, named before the subject. */
  folded?: readonly FoldedColumn[]
  /** The column's subject; it shrinks after the folded context when the row runs out of room. */
  subject: ReactNode
  /** The panel's layout control, at the title row's end; only the rightmost shown header carries it. */
  layout?: ReactNode
  /** The actions on the subject. The row shows even when empty, so the headers keep one height. */
  tools?: ColumnTools
}

/** Render one column's two-row header. */
export function ColumnHeader({ column, className, folded = [], subject, layout = null, tools = {} }: ColumnHeaderProps) {
  return (
    <div className={className === undefined ? 'vcs-column-head' : `vcs-column-head ${className}`} data-column={column}>
      <div className="vcs-column-title-row">
        <FoldedContext folded={folded} />
        <div className="vcs-column-subject">{subject}</div>
        {layout}
      </div>
      <div className="vcs-column-tools">
        <div className="vcs-column-tools-start">{tools.start}</div>
        <div className="vcs-column-tools-end">{tools.end}</div>
      </div>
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

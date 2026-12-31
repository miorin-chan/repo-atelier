/** The windowed rows every timeline draws: each row, the open one with its step below it, and the lanes beside them. */

import type { CSSProperties, ReactNode } from 'react'
import type { StepStat } from '../detail/DetailPane.jsx'
import { formatPlural } from '../format.js'
import { Tooltip } from '../primitives.js'
import type { Translate } from '../translate.js'
import { LineStat } from '../ui.jsx'
import { Graph } from './Graph.jsx'
import type { GraphLayout } from './layout.js'
import { rowTop } from './rows.js'
import type { useTimelineNavigation } from './useTimelineNavigation.js'

/** The step a timeline shows below its open row. */
export interface OpenStep {
  /** The open row, or -1 while that row is not loaded. */
  row: number
  content: ReactNode
  /** How much it changed, which the open row says after its title. */
  stat: StepStat | null
  onClose: () => void
}

/** A row's first line: what it is called, and then how much it changed, as a file's row has it. */
export function RowTitle({ stat, children }: { stat?: ReactNode; children: ReactNode }) {
  return <span className="vcs-timeline-line">{children}{stat}</span>
}

/** The lines an open revision changed; its files are listed right below. */
export function RevisionStat({ stat, t, locale }: { stat: StepStat | null; t: Translate; locale?: string | undefined }) {
  if (stat === null || stat.added + stat.deleted === 0) return null
  return (
    <Tooltip label={formatPlural(t, 'detail.fileCount', stat.count, locale)} side="top" delayMs={350}>
      <span className="vcs-timeline-stat"><LineStat added={stat.added} deleted={stat.deleted} locale={locale} /></span>
    </Tooltip>
  )
}

interface TimelineRowsProps {
  navigation: ReturnType<typeof useTimelineNavigation>
  /** What each row is, in order. */
  keys: readonly string[]
  /** One row's own line. */
  renderRow: (index: number) => ReactNode
  step?: OpenStep | null
  /** The lanes, or null for a log that branches nowhere. */
  layout: GraphLayout | null
  gutter: number
  selectedRow: number
  highlightStash?: boolean
}

export function TimelineRows({ navigation, keys, renderRow, step = null, layout, gutter, selectedRow, highlightStash }: TimelineRowsProps) {
  const { rowsRef, stepRef, openRow, gap, first, last, indices } = navigation
  // The step's height is a property of the list, so a step that grows moves the rows below it in the same frame.
  const place = (index: number) => {
    const top = `${rowTop(index, null)}px`
    return openRow >= 0 && index > openRow ? `calc(${top} + var(--vcs-step-height))` : top
  }
  const style: CSSProperties & { '--vcs-step-height': string; '--vcs-graph-width': string } = {
    '--vcs-step-height': `${gap?.height ?? 0}px`,
    '--vcs-graph-width': `${gutter}px`,
    height: place(keys.length),
  }
  return (
    <div ref={rowsRef} className="vcs-timeline-rows" style={style}>
      {indices.map(index => (
        <div key={keys[index]} className="vcs-timeline-entry" data-open={index === openRow ? '' : undefined} style={{ top: place(index) }}>
          <div className="vcs-timeline-head">{renderRow(index)}</div>
        </div>
      ))}
      {/* The step keeps its own place in the list: rows come and go around it while the history reloads. */}
      {step === null || openRow < 0 ? null : (
        <div className="vcs-timeline-step" style={{ top: place(openRow) }}>
          <div ref={stepRef} className="vcs-timeline-step-body" data-zone="step">{step.content}</div>
        </div>
      )}
      {layout === null ? null : (
        <Graph layout={layout} first={first} last={last} gap={gap} width={gutter} selectedIndex={selectedRow} highlightStash={highlightStash} />
      )}
    </div>
  )
}

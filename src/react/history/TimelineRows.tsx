/** The windowed rows every timeline draws: each row, the open one with its step below it, and the lanes beside them. */

import type { CSSProperties, ReactNode } from 'react'
import type { StepFacts } from '../detail/DetailPane.jsx'
import { formatDateTime, formatExactTime, formatPlural, formatRowTime } from '../format.js'
import { Tooltip } from '../primitives.js'
import type { Translate } from '../translate.js'
import { LineStat } from '../ui.jsx'
import { Graph } from './Graph.jsx'
import { TWO_LINE_ROW_HEIGHT } from './layout.js'
import type { GraphLayout } from './layout.js'
import { rowTop } from './rows.js'
import type { useTimelineNavigation } from './useTimelineNavigation.js'

/** The step a timeline shows below its open row. */
export interface OpenStep {
  /** The open row, or -1 while that row is not loaded. */
  row: number
  content: ReactNode
  /** What it adds to its row; null until it is read. */
  facts: StepFacts | null
  onClose: () => void
}

/**
 * A row's first line: what it is called, and then how much it changed, as a
 * file's row has it. A closed row has no other line, so `aside` ends this one.
 */
export function RowLine({ stat, aside, children }: { stat?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <span className="vcs-timeline-line">
      {children}
      {stat}
      {aside === undefined ? null : <span className="vcs-timeline-meta vcs-timeline-aside">{aside}</span>}
    </span>
  )
}

/** The lines an open revision changed; its files are listed right below. */
export function RevisionStat({ facts, t, locale }: { facts: StepFacts | null; t: Translate; locale?: string | undefined }) {
  const stat = facts?.stat ?? null
  if (stat === null || stat.added + stat.deleted === 0) return null
  return (
    <Tooltip label={formatPlural(t, 'detail.fileCount', stat.count, locale)} side="top" delayMs={350}>
      <span className="vcs-timeline-stat"><LineStat added={stat.added} deleted={stat.deleted} locale={locale} /></span>
    </Tooltip>
  )
}

/** When a row's revision was made: roughly on a closed row, exactly on the open one. */
export function RowTime({ ms, now, exact = false, locale }: { ms: number; now: number; exact?: boolean; locale?: string | undefined }) {
  return (
    <Tooltip label={formatDateTime(ms, locale)} side="top" delayMs={350}>
      <span className="vcs-timeline-time">{exact ? formatExactTime(ms, now, locale) : formatRowTime(ms, now, locale)}</span>
    </Tooltip>
  )
}

/** What a step found out about its revision, at the end of the open row's second line. */
export function StepNotes({ facts }: { facts: StepFacts | null }) {
  return facts?.notes.map(note => <span key={note} className="vcs-timeline-fact">{note}</span>)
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
  const { rowsRef, stepRef, rowHeight, openRow, gap, first, last, indices } = navigation
  // The step's height is a property of the list, so a step that grows moves the rows below it in the same frame.
  const place = (index: number) => {
    const top = `${rowTop(index, null, rowHeight)}px`
    return openRow >= 0 && index > openRow ? `calc(${top} + var(--vcs-open-room))` : top
  }
  const style: CSSProperties & Record<`--vcs-${string}`, string> = {
    '--vcs-timeline-row': `${rowHeight}px`,
    '--vcs-timeline-open-row': `${TWO_LINE_ROW_HEIGHT}px`,
    '--vcs-open-room': `${gap?.height ?? 0}px`,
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
        <Graph layout={layout} first={first} last={last} gap={gap} width={gutter} rowHeight={rowHeight}
          selectedIndex={selectedRow} highlightStash={highlightStash} />
      )}
    </div>
  )
}

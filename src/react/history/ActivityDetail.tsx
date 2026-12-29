/** The usual detail pane, with reading state private to the activity row and no writes. */

import { useCallback, useMemo, useRef, useState } from 'react'
import type { ActivityEntry } from '../../core/activity.js'
import { DetailPane } from '../detail/DetailPane.jsx'
import type { DetailPaneProps, FileLayer } from '../detail/DetailPane.jsx'
import type { OpenFile } from '../detail/FilePane.jsx'
import type { ReadingLines } from '../detail/reading-line.js'
import type { ReadingAnchor } from '../state.js'
import { withContext } from '../diff/context.js'
import type { LineRange } from '../diff/context.js'
import { IconButton, OpenRepositoryIcon } from '../ui.jsx'
import { ActivityRepositoryName } from './ActivityTimeline.jsx'
import type { ActivityRepository } from './ActivityTimeline.jsx'
import { activityNode } from './activity-model.js'
import type { ActivityStop } from './activity-model.js'

interface Reading {
  collapsed: Record<string, boolean>
  folds: Record<string, boolean>
  context: Record<string, LineRange[]>
  /** The open directories of the file tree. */
  treeDirs: string[]
  anchor: ReadingAnchor | null
}

export type ActivityReading = Map<string, Reading>

type ActivityDetailProps = Pick<DetailPaneProps,
  'api' | 'split' | 'wrap' | 'onToggleSplit' | 'onToggleWrap' | 'diffStyle' | 'onSetDiffStyle' | 'wholeFile' | 'onToggleWholeFile' | 'folded' | 'layout' | 'onLeaveNav'
  | 'cursorInView' | 'onToggleCursorInView'
  | 'onSelectCommit' | 'isLoaded' | 'onSettled' | 'revision' | 'cache' | 'detailCache' | 'control' | 't' | 'locale'> & {
  row: ActivityStop
  repository: ActivityRepository
  memory: ActivityReading
  onReveal: (entry: ActivityEntry, keyboard: boolean) => void
}

const EMPTY = Object.freeze({})

export function ActivityDetail({ row, repository, memory, onReveal, ...props }: ActivityDetailProps) {
  const [reading, setReading] = useState<Reading>(() => memory.get(row.key) ?? { collapsed: {}, folds: {}, context: {}, treeDirs: [], anchor: null })
  const live = useRef(reading)
  const initialAnchor = useRef(reading.anchor)
  const remember = useCallback((patch: Partial<Reading>) => {
    const next = { ...live.current, ...patch }
    live.current = next
    memory.set(row.key, next)
    if (patch.anchor === undefined) setReading(next)
  }, [memory, row.key])
  const onReading = useCallback((anchor: ReadingAnchor | null) => { remember({ anchor }) }, [remember])
  // Activity rows belong to different repositories, so an open file stays with its row.
  const [open, setOpen] = useState<OpenFile | null>(null)
  const [lines] = useState<ReadingLines>(() => new Map())
  const search = useRef('')
  const files = useMemo<FileLayer>(() => ({
    open, onOpen: setOpen, node: row.key, dirs: reading.treeDirs, onDirs: treeDirs => { remember({ treeDirs }) }, lines, search,
    access: { kind: 'read' },
  }), [lines, open, reading.treeDirs, remember, row.key])
  const { entry } = row
  const title = props.t('all.open', { repo: repository.name })
  return (
    <DetailPane
      {...props}
      repo={entry.repo}
      node={activityNode(entry)}
      summary={entry.kind === 'commit' ? entry.commit : null}
      stashEntry={entry.kind === 'stash' ? entry.stash : null}
      capabilities={repository.capabilities}
      status={null}
      statusState="idle"
      statusError={null}
      dirChildren={EMPTY}
      loadingDirs={EMPTY}
      dirs={EMPTY}
      collapsed={reading.collapsed}
      onToggleDir={directory => { remember({ collapsed: { ...live.current.collapsed, [directory.key]: directory.expanded } }) }}
      folds={reading.folds}
      onToggleFold={(key, folded) => { remember({ folds: { ...live.current.folds, [key]: folded } }) }}
      onSetFolds={folds => { remember({ folds }) }}
      context={reading.context}
      onSetContext={(key, ranges) => { remember({ context: withContext(live.current.context, key, ranges) }) }}
      files={files}
      initialAnchor={initialAnchor.current}
      onReading={onReading}
      backgroundDiffRevision={undefined}
      stageDisabled
      subjectStart={<ActivityRepositoryName repo={repository} />}
      toolsStart={(
        <IconButton className="vcs-diff-tool vcs-activity-open" label={title} onClick={() => { onReveal(entry, false) }}>
          <OpenRepositoryIcon />
        </IconButton>
      )}
    />
  )
}

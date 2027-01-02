/** The usual step, with reading state private to the activity row and no writes. */

import { useCallback, useMemo, useRef, useState } from 'react'
import type { ActivityEntry } from '../../core/activity.js'
import type { CreateEditor } from '../editor/editor.js'
import { DetailPane } from '../detail/DetailPane.jsx'
import type { DetailPaneProps, FileLayer } from '../detail/DetailPane.jsx'
import type { OpenFile } from '../detail/FilePane.jsx'
import type { ReadingLines } from '../detail/reading-line.js'
import { withContext } from '@miorin/workbench-ui/diff'
import type { LineRange } from '@miorin/workbench-ui/diff'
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
}

export type ActivityReading = Map<string, Reading>

type ActivityDetailProps = Pick<DetailPaneProps,
  'api' | 'display' | 'onToggleWrap' | 'onSplitFits' | 'onFacts' | 'folded' | 'layout' | 'onLeaveNav' | 'frame' | 'onSettled' | 'revision' | 'cache' | 'detailCache' | 'control' | 't' | 'locale'> & {
  row: ActivityStop
  repository: ActivityRepository
  memory: ActivityReading
  loadEditor?: (() => Promise<CreateEditor>) | undefined
  onReveal: (entry: ActivityEntry, keyboard: boolean) => void
}

const EMPTY = Object.freeze({})
const ignoreReading = () => {}

export function ActivityDetail({ row, repository, memory, loadEditor, onReveal, ...props }: ActivityDetailProps) {
  const [reading, setReading] = useState<Reading>(() => memory.get(row.key) ?? { collapsed: {}, folds: {}, context: {}, treeDirs: [] })
  const live = useRef(reading)
  const remember = useCallback((patch: Partial<Reading>) => {
    const next = { ...live.current, ...patch }
    live.current = next
    memory.set(row.key, next)
    setReading(next)
  }, [memory, row.key])
  // Activity rows belong to different repositories, so an open file stays with its row.
  const [open, setOpen] = useState<OpenFile | null>(null)
  const [lines] = useState<ReadingLines>(() => new Map())
  const search = useRef('')
  const files = useMemo<FileLayer>(() => ({
    open, onOpen: setOpen, node: row.key, dirs: reading.treeDirs, onDirs: treeDirs => { remember({ treeDirs }) }, lines, search,
    access: { kind: 'read' },
    loadEditor,
  }), [lines, loadEditor, open, reading.treeDirs, remember, row.key])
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
      // A row opens where it was pressed, so its step starts at the top.
      initialAnchor={null}
      onReading={ignoreReading}
      backgroundDiffRevision={undefined}
      stageDisabled
      repository={<ActivityRepositoryName repo={repository} />}
      toolsStart={(
        <IconButton className="vcs-diff-tool vcs-activity-open" label={title} onClick={() => { onReveal(entry, false) }}>
          <OpenRepositoryIcon />
        </IconButton>
      )}
    />
  )
}

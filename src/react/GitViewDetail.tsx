/** A temporary checkout keeps reading positions, never the answers from a previous visit. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import { GIT_VIEW_CAPABILITIES } from '../core/capabilities.js'
import { WORKING_TREE_NODE } from '../core/nodes.js'
import { failureOf } from './api.js'
import type { Api, ApiFailure, StatusData } from './api.js'
import type { CodeFrameSlot } from './detail/CodeFrame.jsx'
import { DetailPane } from './detail/DetailPane.jsx'
import type { DetailPaneControl, FileLayer } from './detail/DetailPane.jsx'
import type { DiffFetchResult } from './detail/ChangeTree.jsx'
import { CONCURRENCY } from '../core/concurrency.js'
import { buildRows, dirKey } from './detail/tree.js'
import type { UntrackedChild } from './detail/tree.js'
import { withContext } from './diff/context.js'
import { errorMessage, formatPlural } from './format.js'
import { TreeSkeleton } from './skeleton.jsx'
import type { PanelState, ReadingAnchor } from './state.js'
import type { Translate } from './translate.js'

type Reading = Pick<PanelState, 'collapsed' | 'dirs' | 'folds' | 'context' | 'treeDirs' | 'anchor'>
  & Pick<FileLayer, 'open' | 'search' | 'lines'>
  & { reviewPath?: string }
type Display = Pick<PanelState, 'split' | 'wrap' | 'diffStyle' | 'cursorInView' | 'wholeFile'>

export interface GitDetailMemory {
  readings: Map<string, Reading>
  display?: Display
  showStaged: number
}

export function createGitDetailMemory(): GitDetailMemory {
  return { readings: new Map(), showStaged: 0 }
}

interface Props {
  api: Api
  root: string
  node: string
  status: StatusData | null
  loading: boolean
  error: ApiFailure | null
  revision: number
  historyRevision: number
  t: Translate
  locale?: string
  onSelect: (sha: string) => void
  onBack: () => void
  onMissing: () => void
  onSettled: (hasRows: boolean) => void
  control: MutableRefObject<DetailPaneControl | null>
  frame: CodeFrameSlot
  memory: GitDetailMemory
  initial: PanelState
  showStaged: number
}

interface Listings {
  revision: number
  children: Record<string, readonly UntrackedChild[]>
  notices: Record<string, { error: ApiFailure } | { count: number }>
}

/** Only re-open a nested folder after its parent confirms it still exists. */
function useUntracked(api: Api, root: string, status: StatusData | null, revision: number, reading: Reading) {
  const { dirs, collapsed } = reading
  const empty = useMemo<Listings>(() => ({ revision, children: {}, notices: {} }), [revision])
  const [loaded, setLoaded] = useState(empty)
  const current = loaded.revision === revision ? loaded : empty
  const requests = useRef(new Map<string, AbortController>())
  useEffect(() => {
    const pending = requests.current
    return () => {
      for (const request of pending.values()) request.abort()
      pending.clear()
    }
  }, [api, root, revision])
  useEffect(() => {
    const entries = status?.groups.untracked
    if (!entries?.length || !Object.values(dirs).some(Boolean)) return
    const rows = buildRows('untracked', entries, { dirs, collapsed, dirChildren: current.children }, { header: true })
    for (const row of rows) {
      if (requests.current.size >= CONCURRENCY.diff) break
      if (row.kind !== 'dir' || !row.loadable || !row.expanded || current.children[row.key] !== undefined) continue
      const { key, path } = row
      if (requests.current.has(key)) continue
      const controller = new AbortController()
      requests.current.set(key, controller)
      const finish = (children: readonly UntrackedChild[], notice?: Listings['notices'][string]) => {
        if (controller.signal.aborted) return
        requests.current.delete(key)
        setLoaded(previous => {
          const base = previous.revision === revision ? previous : empty
          const notices = notice ? { ...base.notices, [key]: notice } : base.notices
          return { revision, children: { ...base.children, [key]: children }, notices }
        })
      }
      api.untracked(root, path, controller.signal).then(answer => {
        finish(answer.entries, answer.truncated ? { count: answer.entries.length } : undefined)
      }, error => { finish([], { error: failureOf(error) }) })
    }
  }, [api, collapsed, current.children, dirs, empty, revision, root, status])
  function retry(key: string) {
    if (!current.notices[key] || !('error' in current.notices[key])) return
    setLoaded(previous => {
      const { [key]: failed, ...children } = previous.children
      const { [key]: error, ...notices } = previous.notices
      return { revision, children, notices }
    })
  }
  return { ...current, retry }
}

function startReading({ memory, node, showStaged, status }: Props): Reading {
  const saved: Reading = memory.readings.get(node) ?? {
    collapsed: {}, dirs: {}, folds: {}, context: {}, treeDirs: [], anchor: null,
    open: null, lines: new Map(), search: { current: '' },
  }
  if (node !== WORKING_TREE_NODE || !showStaged || memory.showStaged === showStaged) return saved
  const staged = buildRows('staged', status?.groups.staged ?? []).filter(row => row.kind === 'file')
  const anchor = saved.anchor?.key
  const previous = saved.open?.path ?? saved.reviewPath ?? anchor?.slice(anchor.indexOf('|') + 1)
  const target = staged.find(row => row.path === previous) ?? staged[0]
  if (!target) return saved
  const collapsed = { ...saved.collapsed }
  const path = target.path.split('/')
  for (let i = 0; i < path.length; i++) delete collapsed[dirKey('staged', path.slice(0, i).join('/'))]
  return {
    ...saved, open: null, collapsed, reviewPath: target.path,
    anchor: saved.anchor?.key === target.key ? saved.anchor : { key: target === staged[0] ? dirKey('staged', '') : target.key, offset: 0 },
    folds: { ...saved.folds, [target.key]: false },
  }
}

/** Keep the two comparisons in the same refresh, with a separate reader for each fixed commit. */
function GitNode(props: Props) {
  const { api, root, node, loading, error, historyRevision, t, locale, onSelect, onBack, onSettled, control, frame, memory, initial, showStaged } = props
  const working = node === WORKING_TREE_NODE
  const revision = working ? props.revision : historyRevision
  const status = working ? props.status : null
  const cache = useMemo(() => new Map<string, DiffFetchResult>(), [revision])
  const missing = useRef(props.onMissing)
  missing.current = props.onMissing
  const onMissing = useCallback(() => { missing.current() }, [])
  const [reading, setReading] = useState(() => startReading(props))
  const live = useRef(reading)
  const initialAnchor = useRef(reading.anchor)
  const remember = useCallback((patch: Partial<Reading>) => {
    live.current = { ...live.current, ...patch }
    memory.readings.set(node, live.current)
    if (patch.anchor === undefined) setReading(live.current)
  }, [memory, node])
  useLayoutEffect(() => {
    memory.readings.set(node, live.current)
    if (working) {
      if (showStaged && memory.showStaged !== showStaged) control.current?.focusNav()
      memory.showStaged = showStaged
    }
  }, [control, memory, node, showStaged, working])
  const onReading = useCallback((anchor: ReadingAnchor | null) => { remember({ anchor }) }, [remember])
  const { treeDirs, lines, search } = reading
  // If the path leaves the index comparison, return to changes without opening its disk counterpart.
  const retired = reading.open?.index && !status?.groups.staged?.some(entry => entry.path === reading.open?.path && entry.status !== 'D')
  const open = retired ? null : reading.open
  useLayoutEffect(() => {
    if (retired) remember({ open: null })
  }, [retired, remember])
  const files = useMemo<FileLayer>(() => ({
    node, open, dirs: treeDirs, lines, search, access: { kind: 'read' },
    onOpen: next => { remember({ open: next, reviewPath: next?.path ?? live.current.reviewPath }) },
    onDirs: next => { remember({ treeDirs: next }) },
  }), [lines, node, open, remember, search, treeDirs])
  const [display, setDisplay] = useState<Display>(() => {
    const { split, wrap, diffStyle, cursorInView, wholeFile } = initial
    return memory.display ?? { split, wrap, diffStyle, cursorInView, wholeFile }
  })
  const change = (patch: Partial<Display>) => {
    memory.display = { ...display, ...patch }
    setDisplay(memory.display)
  }
  const { children, notices, retry } = useUntracked(api, root, status, revision, reading)
  const notes = Object.entries(notices).map(([key, notice]) => reading.dirs[key] && (
    <p key={key} className="vcs-note" role="alert">
      <code>{key.slice('untracked|'.length)}/</code>{' '}
      {'error' in notice ? errorMessage(t, notice.error) : formatPlural(t, 'changes.untrackedTruncated', notice.count, locale)}
    </p>
  ))
  return (
    <DetailPane
      {...display} api={api} repo={root} node={node} stashEntry={null} t={t} locale={locale}
      worktree={working ? { path: root, label: t('timeline.worktree') } : null}
      status={status} statusError={error} statusState={loading ? 'loading' : status ? 'ready' : error ? 'error' : 'idle'}
      capabilities={GIT_VIEW_CAPABILITIES} stageDisabled mergeStaging={false}
      files={files} frame={frame} notes={notes} onSettled={onSettled} control={control} revision={revision} backgroundDiffRevision={undefined} cache={cache}
      onLeaveNav={onBack} onSelectCommit={onSelect} isLoaded={() => true} onMissing={onMissing}
      initialAnchor={initialAnchor.current} onReading={onReading}
      dirChildren={children} loadingDirs={reading.dirs} dirs={reading.dirs} collapsed={reading.collapsed}
      onToggleDir={row => {
        if (row.kind === 'dir' && row.loadable) {
          if (!row.expanded) retry(row.key)
          remember({ dirs: { ...live.current.dirs, [row.key]: !row.expanded } })
        } else remember({ collapsed: { ...live.current.collapsed, [row.key]: row.expanded } })
      }}
      folds={reading.folds} onSetFolds={folds => { remember({ folds }) }}
      onToggleFold={(key, folded) => {
        const reviewPath = working && !folded ? key.slice(key.indexOf('|') + 1) : live.current.reviewPath
        remember({ folds: { ...live.current.folds, [key]: folded }, reviewPath })
      }}
      context={reading.context} onSetContext={(key, ranges) => { remember({ context: withContext(live.current.context, key, ranges) }) }}
      onToggleSplit={split => { change({ split }) }} onToggleWrap={wrap => { change({ wrap }) }}
      onSetDiffStyle={diffStyle => { change({ diffStyle }) }} onToggleCursorInView={cursorInView => { change({ cursorInView }) }}
      onToggleWholeFile={wholeFile => { change({ wholeFile }) }}
    />
  )
}

export function GitViewDetail(props: Props) {
  const working = props.node === WORKING_TREE_NODE
  // A restored file or search must wait for this visit's index and disk versions.
  const revealing = props.showStaged !== props.memory.showStaged && props.loading && !props.status?.groups.staged?.length
  if (working && (!props.status || revealing)) {
    return props.error && !props.loading ? null : <TreeSkeleton label={props.t('changes.loading')} />
  }
  const key = working ? `${props.node}:${props.showStaged}` : props.node
  return <GitNode key={key} {...props} />
}

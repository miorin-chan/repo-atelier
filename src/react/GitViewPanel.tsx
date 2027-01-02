/** A temporary reader. Only reading positions survive a return to Jujutsu. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { GitUpdate } from '../core/capabilities.js'
import { WORKING_TREE_NODE } from '../core/nodes.js'
import { createGitViewApi, failureOf, type ApiFailure, type GitViewStatus } from './api.js'
import type { CreateEditor } from './editor/editor.js'
import { CodeFrame, createCodeFrame } from './detail/CodeFrame.jsx'
import type { DetailPaneControl } from './detail/DetailPane.jsx'
import { errorMessage } from './format.js'
import { GIT_VIEW_CAPABILITIES } from '../core/capabilities.js'
import { createGitDetailMemory, GitViewDetail } from './GitViewDetail.jsx'
import type { StepFacts } from './detail/DetailPane.jsx'
import { DiffRenderMenu } from './detail/DiffRenderMenu.jsx'
import type { DiffDisplay, DiffRenderMenuProps } from './detail/DiffRenderMenu.jsx'
import { createGitHistoryMemory, GitViewHistory } from './GitViewHistory.jsx'
import type { TimelineProps } from './history/Timeline.jsx'
import type { TimelineControl } from './history/useTimelineNavigation.js'
import { Tooltip } from './primitives.js'
import type { PanelState } from './state.js'
import type { Translate } from './translate.js'
import { Button, LockIcon, RefreshIcon, Turning } from './ui.jsx'
import type { PanelRefresh } from './useVcsWatch.js'

const hints: Record<GitUpdate, string> = {
  ready: 'gitView.ready', staged: 'gitView.staged', conflict: 'gitView.conflict', locked: 'gitView.locked',
  operation: 'gitView.operation', blocked: 'gitView.blocked', unknown: 'gitView.unknown', unavailable: 'gitView.unavailable',
}

function createMemory() {
  return { node: String(WORKING_TREE_NODE), checked: false, expanded: true,
    history: createGitHistoryMemory(), detail: createGitDetailMemory() }
}

interface Selection {
  key: string
  target: { anchor: string; root: string; viewKey: string }
  memory: ReturnType<typeof createMemory>
}

/** A marker alone doesn't establish that the Git and Jujutsu stores belong together. */
export function useGitSelection(scopeId: string, anchor: string | null, root: string | null, key: string, active: boolean, revision: number) {
  const [selection, setSelection] = useState<Selection | null>(null)
  useEffect(() => {
    if (!anchor || !root) {
      setSelection(null)
      return
    }
    if (!active) return
    const controller = new AbortController()
    const probe = createGitViewApi(scopeId, { anchor, root })
    void probe.probe(controller.signal).then(({ viewKey }) => {
      if (!controller.signal.aborted) setSelection(previous => previous?.key === key && previous.target.viewKey === viewKey
        ? previous : { key, target: { anchor, root, viewKey }, memory: createMemory() })
    }, () => { if (!controller.signal.aborted) setSelection(null) })
    return () => controller.abort()
  }, [scopeId, anchor, root, key, active, revision])
  return selection?.key === key && anchor && root ? selection : null
}

interface Props {
  selection: Selection
  scopeId: string
  name: string
  initial: PanelState
  visible: boolean
  refresh: number
  hostRefresh?: PanelRefresh | null
  snapshotHead: string | null
  confirming: boolean
  reviewStaged: boolean
  /** The authors' pictures and the repository they are looked up in, or null while they are off. */
  pictures: TimelineProps['pictures']
  /** The choice of pictures, where the host can look them up. */
  picturesChoice: DiffRenderMenuProps['pictures']
  loadEditor?: (() => Promise<CreateEditor>) | undefined
  t: Translate
  locale?: string
  onBack: () => void
  onGone: () => void
  onInvalidate: () => void
  onUpdate: (head: string) => void
}

export function GitViewPanel(props: Props) {
  const { selection: { target, memory }, scopeId, name, initial, visible, refresh, hostRefresh,
    snapshotHead, confirming, reviewStaged, pictures, picturesChoice, t, locale, onBack, onUpdate } = props
  const { root } = target
  const latest = useRef(props)
  latest.current = props
  const [node, setNode] = useState(memory.node)
  const [expanded, setExpanded] = useState(memory.expanded)
  const [staged, setStaged] = useState(memory.detail.showStaged)
  const [missing, setMissing] = useState(false)
  const [manual, setManual] = useState(false)
  const [status, setStatus] = useState<GitViewStatus | null>(null)
  const [error, setError] = useState<ApiFailure | null>(null)
  const [loading, setLoading] = useState(memory.checked)
  const [revision, setRevision] = useState(0)
  const [historyRevision, setHistoryRevision] = useState(0)
  const back = useRef<HTMLButtonElement>(null)
  const timeline = useRef<TimelineControl | null>(null)
  const detail = useRef<DetailPaneControl | null>(null)
  const [frame] = useState(createCodeFrame)
  const [splitFits, setSplitFits] = useState(true)
  const [facts, setFacts] = useState<StepFacts | null>(null)
  // This visit starts from the panel's preferences and leaves them as they are.
  const [display, setDisplay] = useState<DiffDisplay>(() => {
    const { split, wrap, diffStyle, cursorInView, wholeFile } = initial
    return memory.detail.display ?? { split, wrap, diffStyle, cursorInView, wholeFile }
  })
  const changeDisplay = (patch: Partial<DiffDisplay>) => {
    memory.detail.display = { ...display, ...patch }
    setDisplay(memory.detail.display)
  }
  /** Set while the keyboard waits for the step it opened to load. */
  const entering = useRef(false)
  const failures = useRef<(code: string) => void>(() => {})
  const request = useRef<(explicit: boolean) => void>(() => {})
  const onFailure = useCallback((code: string) => failures.current(code), [])
  const api = useMemo(() => createGitViewApi(scopeId, target, { onFailure, onManual: fallback => {
    setManual(fallback)
    if (fallback && latest.current.confirming) latest.current.onInvalidate()
  } }), [scopeId, target, onFailure])
  const workingApi = useMemo(() => status ? createGitViewApi(scopeId, target, { status, onFailure }) : api,
    [api, scopeId, target, status, onFailure])
  const expand = useCallback((open: boolean) => {
    memory.expanded = open
    setExpanded(open)
  }, [memory])
  const show = useCallback((sha: string) => {
    entering.current = false
    setMissing(false)
    memory.node = sha
    setNode(sha)
  }, [memory])
  /** Read a node's step, wherever it was named. */
  const select = useCallback((sha: string) => {
    show(sha)
    expand(true)
  }, [expand, show])
  const choose = useCallback((sha: string, how: 'press' | 'locate' | 'move') => {
    // Pressing the open row again closes it.
    if (how === 'press' && sha === memory.node && memory.expanded) expand(false)
    else if (how === 'move') show(sha)
    else select(sha)
  }, [expand, memory, select, show])
  /** Put the keyboard in the open step, or wait while it loads. */
  const enterStep = useCallback(() => { entering.current = detail.current?.focusNav() !== true }, [])
  const openStep = useCallback(() => {
    if (memory.expanded) enterStep()
    else {
      entering.current = true
      expand(true)
    }
  }, [enterStep, expand, memory])
  const onSettled = useCallback((hasRows: boolean) => {
    if (entering.current && hasRows) detail.current?.focusNav()
    entering.current = false
  }, [])
  const leaveStep = useCallback(() => { timeline.current?.restoreFocus() }, [])
  const onMissing = useCallback(() => {
    show(WORKING_TREE_NODE)
    setMissing(true)
    leaveStep()
  }, [leaveStep, show])
  const showStaged = useCallback(() => {
    select(WORKING_TREE_NODE)
    setStaged(value => value + 1)
  }, [select])
  useLayoutEffect(() => {
    if (!confirming) back.current?.focus({ preventScroll: true })
  }, [confirming])

  // The subscription outlives the columns when a Jujutsu confirmation replaces them.
  // A change during that interval retires the confirmation without opening any Git files.
  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let busy = false
    let pendingHistory = false
    let pendingWorking = false
    let retries = 0
    async function read() {
      if (signal.aborted || busy || latest.current.confirming) return
      if (pendingHistory) setHistoryRevision(value => value + 1)
      pendingHistory = false
      if (!pendingWorking || !memory.checked) return
      pendingWorking = false
      busy = true
      try {
        const answer = await api.status(root, signal)
        if (signal.aborted || pendingWorking || latest.current.confirming) return
        setStatus(answer)
        setError(null)
        setRevision(value => value + 1)
      } catch (cause) {
        if (!signal.aborted && !pendingWorking && !latest.current.confirming) {
          setError(failureOf(cause))
          setStatus(null)
        }
      } finally {
        busy = false
        if (!signal.aborted) {
          if (pendingWorking || pendingHistory) schedule()
          if (!pendingWorking) setLoading(false)
        }
      }
    }
    function schedule() {
      clearTimeout(timer)
      timer = setTimeout(() => { void read() }, 160)
    }
    function queue(history: boolean, working: boolean) {
      if (signal.aborted) return
      if (latest.current.confirming) {
        latest.current.onInvalidate()
        return
      }
      pendingHistory ||= history
      pendingWorking ||= working && memory.checked
      if (pendingWorking) setLoading(true)
      if (!busy && (pendingHistory || pendingWorking)) schedule()
    }
    failures.current = code => {
      if (signal.aborted) return
      if (code !== 'stale-diff' && code !== 'ref-stale') {
        latest.current.onGone()
        return
      }
      // Pagination handles its own bounded recovery, starting from the new tips.
      if (code === 'ref-stale' || pendingWorking) return
      if (++retries <= 2) queue(false, true)
      else {
        setStatus(null)
        setError({ code })
      }
    }
    request.current = explicit => {
      if (signal.aborted || latest.current.confirming || busy && explicit) return
      retries = 0
      if (explicit) memory.checked = true
      pendingHistory = true
      pendingWorking = memory.checked
      if (pendingWorking) setLoading(true)
      clearTimeout(timer)
      void read()
    }
    const catchUp = () => queue(true, true)
    const close = api.watch(root, [], () => { if (!latest.current.confirming) catchUp() }, domains => {
      const history = domains.includes('history') || domains.includes('repositories')
      if (history || domains.includes('working')) {
        retries = 0
        queue(history, true)
      }
    }, catchUp)
    if (memory.checked && !latest.current.confirming) request.current(false)
    if (latest.current.hostRefresh === undefined) window.addEventListener('focus', catchUp)
    return () => {
      controller.abort()
      clearTimeout(timer)
      close()
      window.removeEventListener('focus', catchUp)
    }
  }, [api, memory, root, visible])
  const previousRefresh = useRef(refresh)
  const previousHost = useRef(hostRefresh?.revision)
  useEffect(() => {
    if (!visible || confirming) return
    const explicit = previousRefresh.current !== refresh
    const catchUp = hostRefresh && previousHost.current !== hostRefresh.revision && hostRefresh.reason !== 'manual'
    previousRefresh.current = refresh
    previousHost.current = hostRefresh?.revision
    if (explicit || catchUp) request.current(explicit)
  }, [refresh, hostRefresh, visible, confirming])
  useEffect(() => {
    if (reviewStaged && !confirming) {
      showStaged()
      request.current(true)
    }
  }, [reviewStaged, confirming, showStaged])

  if (confirming) return null
  const working = node === WORKING_TREE_NODE
  const pending = working && !memory.checked
  const refreshLabel = t(pending ? 'gitView.inspect' : 'top.refresh')
  const canUpdate = status?.gitUpdate === 'ready' && snapshotHead && snapshotHead === status.updateHead
  const hint = status?.gitUpdate === 'ready' && !canUpdate ? 'unavailable' : status?.gitUpdate
  const inspect = () => {
    // The first read shows what it found, even below a row that was closed.
    if (pending) expand(true)
    request.current(true)
  }
  const step = !expanded ? null : pending ? (
    <div className="vcs-worktree-mask">
      <p>{t('gitView.pending')}</p>
      <Button size="sm" variant="outline" data-git-view-inspect="" onClick={() => {
        timeline.current?.restoreFocus()
        inspect()
      }}>{t('gitView.inspect')}</Button>
    </div>
  ) : (
    <GitViewDetail api={working ? workingApi : api} root={root} node={node} status={status} loading={loading}
      error={error} revision={revision} historyRevision={historyRevision} t={t} locale={locale}
      onBack={leaveStep} onMissing={onMissing} onSettled={onSettled} control={detail} frame={frame}
      loadEditor={props.loadEditor}
      memory={memory.detail} showStaged={staged}
      display={display} onToggleWrap={wrap => { changeDisplay({ wrap }) }} onSplitFits={setSplitFits} onFacts={setFacts} />
  )
  return (
    <div className="vcs-git-view" data-git-view="">
      <div className="vcs-git-bar">
        <Button size="sm" variant="outline" ref={back} data-git-view-back="" onClick={onBack}>{t('gitView.back')}</Button>
        <strong><LockIcon />{t('gitView.title')}</strong>
        <div className="vcs-git-checkout">
          <Tooltip label={root} side="bottom" delayMs={350} maxWidth={400}><span>{name}</span></Tooltip>
          <Tooltip label={refreshLabel} side="bottom" delayMs={350}>
            <button type="button" className="vcs-icon-button" data-git-view-refresh="" aria-label={refreshLabel}
              aria-disabled={loading || undefined} onClick={inspect}><Turning turning={loading}><RefreshIcon /></Turning></button>
          </Tooltip>
        </div>
      </div>
      {(loading || error || hint || manual || missing) && <div className="vcs-note vcs-snapshot-note" role="status">
        {loading ? t('gitView.checking') : error ? <>
          {error.code === 'stale-diff' ? t('gitView.stale') : errorMessage(t, error)}
          <Button size="sm" onClick={inspect}>{t('gitView.retry')}</Button>
        </> : hint ? <>
          {t(hints[hint])}
          {!!status?.groups.staged?.length && <Button size="sm" variant="outline" data-git-view-staged="" onClick={showStaged}>{t('gitView.showStaged')}</Button>}
          {canUpdate && <Button size="sm" variant="outline" data-git-view-update="" onClick={() => {
            setStatus(null)
            setLoading(true)
            onUpdate(snapshotHead)
          }}>{t('gitView.update')}</Button>}
        </> : null}
        {manual && <span>{t('gitView.manual')}</span>}
        {missing && <span>{t('gitView.missing')}</span>}
      </div>}
      <section className="vcs-column vcs-sidebar" data-column="history" data-flex="">
        <CodeFrame slot={frame}>
          <GitViewHistory api={api} root={root} name={name} node={node} status={status} revision={historyRevision}
            loading={loading} t={t} locale={locale} onSelect={choose} onOpen={openStep} onClose={() => { expand(false) }}
            step={step} facts={facts} pictures={pictures} control={timeline} memory={memory.history}
            render={<DiffRenderMenu display={display} onDisplay={changeDisplay} canWhole={GIT_VIEW_CAPABILITIES.contentRead}
              splitFits={splitFits} step={detail} pictures={picturesChoice} t={t} />} />
        </CodeFrame>
      </section>
    </div>
  )
}

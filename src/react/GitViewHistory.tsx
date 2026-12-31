/** A single checkout's local timeline. Only reading positions survive leaving the view. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { GIT_VIEW_CAPABILITIES } from '../core/capabilities.js'
import { WORKING_TREE_NODE } from '../core/nodes.js'
import type { GitViewApi, StatusData } from './api.js'
import { Dialog } from './Dialog.jsx'
import { errorMessage, shortSha } from './format.js'
import { readGitViewLog, type GitViewLog } from './git-view-log.js'
import type { StepFacts } from './detail/DetailPane.jsx'
import { buildGraph } from './history/layout.js'
import { Timeline } from './history/Timeline.jsx'
import type { TimelineProps } from './history/Timeline.jsx'
import { graphInput, nodeAt, timelineRows } from './history/timeline-model.js'
import type { TimelineControl } from './history/useTimelineNavigation.js'
import { Input, SearchIcon, SegmentedControl, Tooltip } from './primitives.js'
import { moveInList } from './RefBrowser.jsx'
import type { Translate } from './translate.js'
import { BranchIcon, Button, CheckIcon, CopyIcon, IconButton, RemoveIcon } from './ui.jsx'
import { useRead, useRefPages } from './useRefReads.js'
import { worktreeRefLabel } from './worktrees.js'

export interface GitHistoryMemory {
  range: string
  depth: number
  scrollTop: number
  reveal?: string
  kind: 'branch' | 'tag'
  search: string
}

export function createGitHistoryMemory(): GitHistoryMemory {
  return { range: GIT_VIEW_CAPABILITIES.defaultRange, depth: 0, scrollTop: 0, kind: 'branch', search: '' }
}

interface Props {
  api: GitViewApi
  root: string
  name: string
  node: string
  status: StatusData | null
  revision: number
  loading: boolean
  t: Translate
  locale?: string
  /** Choose a node: a click, a branch, or the keyboard, which leaves its step as it is. */
  onSelect: (sha: string, how: 'press' | 'locate' | 'move') => void
  /** Read the selected node's step. */
  onOpen: () => void
  onClose: () => void
  /** The selected node's step while it is open. */
  step: ReactNode
  /** What the open step adds to its row. */
  facts: StepFacts | null
  /** The authors' pictures and the repository they are looked up in, or null while they are off. */
  pictures: TimelineProps['pictures']
  /** The Render menu, at the end of the tools. */
  render: ReactNode
  control: { current: TimelineControl | null }
  memory: GitHistoryMemory
}

/** Worktree-only invalidations leave the current history and outstanding page request alone. */
function useHistory({ api, root, revision, memory }: Props, range: string) {
  const scope = useMemo(() => ({ api, root, range, revision }), [api, root, range, revision])
  const [cursor, setCursor] = useState<{ scope: typeof scope; log: GitViewLog }>()
  const previous = cursor?.scope === scope ? cursor.log : undefined
  const read = useMemo(() => (signal: AbortSignal) => readGitViewLog(
    scope.api, scope.root, scope.range, memory.depth, previous, signal,
  ), [scope, memory, previous])
  const result = useRead(read)
  const ready = result.status === 'ready' ? result.data : undefined
  const last = useRef<{ scope: typeof scope; log: GitViewLog }>(undefined)
  const saved = last.current
  const log = ready ?? (saved?.scope.api === api && saved.scope.root === root && saved.scope.range === range ? saved.log : undefined)
  useEffect(() => {
    if (!ready) return
    memory.depth = ready.commits.length
    last.current = { scope, log: ready }
  }, [memory, scope, ready])
  return {
    log, ready, loading: !previous && result.status === 'loading', loadingMore: !!previous && result.status === 'loading',
    error: result.status === 'error' ? result.error : null, retry: result.retry,
    more: () => { if (ready && ready.next !== null) setCursor({ scope, log: ready }) },
  }
}

type RefProps = Pick<Props, 'api' | 'root' | 'revision' | 'memory' | 't'> & {
  onLocate: (sha: string) => void
  close: () => void
}

function LocalRefs({ api, root, revision, memory, t, onLocate, close }: RefProps) {
  const list = useRef<HTMLDivElement>(null)
  const [kind, setKind] = useState(memory.kind)
  const [search, setSearch] = useState(memory.search)
  const [copied, setCopied] = useState<string | null>()
  const query = useMemo(() => ({ kind, search }), [kind, search, revision])
  const { page, result, more } = useRefPages(api, root, query)
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(value)
    } catch { setCopied(null) }
  }
  return (
    <Dialog titleId="vcs-git-view-refs" className="vcs-ref-browser" busy={false} onCancel={close} onSubmit={() => {}}>
      <div className="vcs-ref-heading">
        <h2 className="vcs-dialog-title" id="vcs-git-view-refs">{t('gitView.refs')}</h2>
        <IconButton label={t('editor.close')} onClick={close}><RemoveIcon /></IconButton>
      </div>
      <div className="vcs-ref-search">
        <Input className="vcs-dialog-input-wrap" icon={<SearchIcon />} type="text" data-autofocus=""
          spellCheck={false} autoComplete="off" autoCapitalize="off" value={search} maxLength={255}
          aria-label={t('refs.search')} placeholder={t('refs.search')}
          onChange={event => { memory.search = event.currentTarget.value; setSearch(memory.search) }}
          onKeyDown={event => moveInList(event, list.current, true)} />
      </div>
      <SegmentedControl<GitHistoryMemory['kind']>
        id="vcs-git-view-kind" className="vcs-ref-tabs" label={t('gitView.refs')} value={kind}
        options={[{ value: 'branch', label: t('top.branches') }, { value: 'tag', label: t('refs.tags') }]}
        onChange={next => { memory.kind = next; setKind(next) }} />
      {copied === null && <p className="vcs-dialog-error" role="alert">{t('refs.copyError')}</p>}
      <div className="vcs-ref-list" ref={list} role="tabpanel" tabIndex={-1} id={`vcs-git-view-kind-${kind}-panel`}
        aria-labelledby={`vcs-git-view-kind-${kind}`} onKeyDown={event => moveInList(event, list.current)}>
        {page?.entries.map(entry => {
          const { sha, name } = entry
          if (entry.kind !== kind || !sha) return null
          return (
            <div className="vcs-ref-row" key={entry.ref}>
              <Tooltip label={`${name}\n${sha}`} side="top" maxWidth={380}>
                <button type="button" className="vcs-menu-item vcs-ref-name" aria-label={name}
                  aria-current={entry.kind === 'branch' && entry.current || undefined} aria-description={t('tile.openTimeline')}
                  onClick={() => onLocate(sha)}><span className="vcs-ref-row-name">{name}</span></button>
              </Tooltip>
              <Tooltip label={t('commit.copySha')}>
                <Button size="sm" aria-label={t('commit.copySha')} onClick={() => { void copy(sha) }}>
                  <code>{copied === sha ? t('status.copied') : shortSha(sha)}</code>
                </Button>
              </Tooltip>
              <IconButton className="vcs-ref-more" label={t(copied === name ? 'status.copied' : kind === 'branch' ? 'refs.copyBranch' : 'refs.copyTag')}
                onClick={() => { void copy(name) }}>{copied === name ? <CheckIcon /> : <CopyIcon />}</IconButton>
            </div>
          )
        })}
        {result.status === 'loading' ? <p className="vcs-dialog-busy" role="status">{t('history.loadingMore')}</p>
          : result.status === 'error' ? <div className="vcs-ref-retry">
            <span className="vcs-dialog-error" role="alert">{errorMessage(t, result.error)}</span>
            <Button onClick={() => { list.current?.focus(); result.retry() }}>{t('error.retry')}</Button>
          </div> : page?.more ? <Button onClick={() => { list.current?.focus(); more() }}>{t('history.loadMore')}</Button>
            : !page?.entries.length && <p className="vcs-dialog-text" role="status">{t('refs.noMatches')}</p>}
      </div>
    </Dialog>
  )
}

export function GitViewHistory(props: Props) {
  const { api, root, name, node, status, revision, loading, t, locale, memory, onSelect, onOpen, onClose, step, facts, pictures, render, control } = props
  const [range, setRange] = useState(memory.range)
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const pendingFocus = useRef(false)
  const history = useHistory(props, range)
  const { log } = history
  const current = log?.commits.find(commit => commit.refs.some(ref => ref.current || ref.kind === 'head'))
  const head = log?.head !== undefined ? log.head : current?.sha ?? status?.branch?.oid ?? null
  const checkout = head === status?.branch?.oid ? status.branch : undefined
  const branch = current?.refs.find(ref => ref.current)?.name ?? checkout?.name
  const refLabel = log?.head === null || checkout?.unborn ? t('top.unborn')
    : current || checkout ? worktreeRefLabel({ branch, head }, t) : null
  const id = WORKING_TREE_NODE
  const rows = useMemo(() => timelineRows(log?.commits ?? [], [{ id, head }], []), [log, id, head])
  const layout = useMemo(() => buildGraph(graphInput(rows)), [rows])
  const selectedRow = rows.findIndex(row => row.node === node)
  // Follow a branch or tag even when it points beyond the first page. A new selection cancels the jump.
  useEffect(() => {
    if (!memory.reveal) return
    if (memory.reveal !== node) { delete memory.reveal; return }
    if (!history.ready) return
    if (selectedRow < 0 && history.ready.next !== null) { history.more(); return }
    delete memory.reveal
    control.current?.revealSelection()
    control.current?.restoreFocus()
  }, [history, memory, node, selectedRow])
  useLayoutEffect(() => {
    if (!pendingFocus.current) return
    pendingFocus.current = false
    control.current?.restoreFocus()
  }, [node])
  const changeRange = (next: string) => {
    if (next === range) return
    memory.range = next
    memory.depth = 0
    memory.scrollTop = 0
    delete memory.reveal
    setRange(next)
  }
  const move = (delta: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, Math.max(0, selectedRow) + delta))
    const target = nodeAt(rows, next)
    if (target === null || target === node) return
    pendingFocus.current = true
    onSelect(target, 'move')
  }
  return (
    <>
      <div className="vcs-column-tools">
        <div className="vcs-picker-range" role="radiogroup" aria-label={t('history.refLabel')}>
          {GIT_VIEW_CAPABILITIES.ranges.map(option => (
            <Tooltip key={option.value} label={t(option.title)} maxWidth={300}>
              <button type="button" className="vcs-range-option" role="radio" aria-checked={range === option.value}
                tabIndex={range === option.value ? 0 : -1} onClick={() => changeRange(option.value)}
                onKeyDown={event => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                  event.preventDefault()
                  event.stopPropagation()
                  const other = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="false"]')
                  other?.focus()
                  other?.click()
                }}>{t(option.label)}</button>
            </Tooltip>
          ))}
        </div>
        <div className="vcs-column-tools-end">
          <IconButton label={t('gitView.refs')} onClick={event => setTrigger(event.currentTarget)}><BranchIcon /></IconButton>
          {render}
        </div>
      </div>
      <Timeline key={range} rows={rows} layout={layout} selectedRow={selectedRow} selection={node} control={control} pictures={pictures} t={t} locale={locale}
        worktrees={[{
          id, path: root, name, head, label: t('timeline.worktreeNamed', { name }), status,
          refLabel,
          statusState: status ? 'ready' : loading ? 'loading' : 'idle', pendingLabel: !loading ? t('gitView.pendingRow') : undefined,
        }]}
        onSelectRow={index => { const target = nodeAt(rows, index); if (target !== null) onSelect(target, 'press') }}
        onMove={move} onOpen={onOpen} step={step === null ? null : { row: selectedRow, content: step, facts, onClose }}
        loading={history.loading} loadingMore={history.loadingMore} error={history.error}
        hasMore={log?.next != null} canLoadMore={!history.loading && !history.error}
        truncated={log?.truncated ?? false} stashesTruncated={false} onLoadMore={history.more} onRetry={history.retry}
        initialScrollTop={memory.scrollTop} onScrollOffset={top => { memory.scrollTop = top }} />
      {trigger && <LocalRefs api={api} root={root} revision={revision} memory={memory} t={t}
        close={() => { setTrigger(null); trigger.focus({ preventScroll: true }) }}
        onLocate={sha => { setTrigger(null); changeRange('all'); memory.reveal = sha; onSelect(sha, 'locate') }} />}
    </>
  )
}

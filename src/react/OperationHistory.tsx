import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { OperationEntry, OperationPage } from '../core/operations.js'
import type { Api } from './api.js'
import { ColumnHeader } from './ColumnHeader.jsx'
import { layoutWidth } from './columns.js'
import { formatCommitTime, formatDateTime, shortSha } from './format.js'
import { Graph, graphWidth } from './history/Graph.jsx'
import { buildGraph, DEFAULT_ROW_HEIGHT } from './history/layout.js'
import { useTimelineNavigation, type TimelineControl } from './history/useTimelineNavigation.js'
import { anchorMenuPoint, BACK, isContextMenuKey, isEditableTarget, movement, unmodified } from './keys.js'
import { isRootOperation, OperationActions, viewsFor, type OperationFocus } from './OperationActions.jsx'
import { OperationDetailPane } from './OperationDetailPane.jsx'
import { OperationPageEnd, PAGE_SIZE, useOperationPages } from './OperationPages.jsx'
import { PointMenu, type MenuPoint } from './PointMenu.jsx'
import { Input, SearchIcon, Tooltip } from './primitives.js'
import { RecoveryDialog, type RecoveryRequest } from './RecoveryDialog.jsx'
import type { Translate } from './translate.js'
import { Button, ChangeActionsButton, CheckIcon, Chevron, FilterIcon, IconButton, RefreshIcon, Turning } from './ui.jsx'
import { useElementWidth } from './useElementWidth.js'

interface Props {
  api: Api
  repo: string
  kind: 'git' | 'jj'
  writable: boolean
  initialSearch: string
  refreshKey: number
  onClose: () => void
  onLocate: (sha: string) => void
  onChanged: (refused: boolean) => void
  t: Translate
  locale?: string
}

type Overlay = { anchor: HTMLElement } & (
  | { type: 'filters'; point: MenuPoint }
  | { type: 'actions'; point: MenuPoint; focus: OperationFocus }
  | { type: 'recovery'; request: RecoveryRequest }
)

function initialFocus(entry: OperationEntry): OperationFocus {
  return { entry, view: viewsFor(entry)[0] }
}

/** Keep the operation cursor, pages and pinned confirmations local to this repository. */
export function OperationHistory(props: Props) {
  return <History key={JSON.stringify([props.repo, props.kind, props.initialSearch])} {...props} />
}

function History({ api, repo, kind, writable, initialSearch, refreshKey, onClose, onChanged, onLocate, t, locale }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const timeline = useRef<TimelineControl | null>(null)
  const width = useElementWidth(root)
  const narrow = width > 0 && width < layoutWidth('history')
  const [text, setText] = useState(initialSearch)
  const [query, setQuery] = useState({ filter: kind === 'git' && !initialSearch ? 'HEAD' : '*', search: initialSearch })
  const [cursor, setCursor] = useState(0)
  const [focus, setFocus] = useState<OperationFocus | null>(null)
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  const [notice, setNotice] = useState<{ message: string; error: boolean } | null>(null)
  const copySequence = useRef(0)
  const [writing, setWriting] = useState(false)
  const [seenRefresh, setSeenRefresh] = useState(refreshKey)
  const latestRefresh = useRef(refreshKey)
  useLayoutEffect(() => { latestRefresh.current = refreshKey }, [refreshKey])

  const read = useCallback(async (previous: OperationPage | null, signal: AbortSignal) => {
    const page = await api.operations(repo, {
      filter: query.filter, search: query.search || undefined, skip: previous?.next ?? 0,
      limit: PAGE_SIZE, anchor: previous?.anchor,
    }, signal)
    return previous ? { ...page, entries: [...previous.entries, ...page.entries] } : page
  }, [api, repo, query])
  const pages = useOperationPages(read)
  const page = pages.page
  const entries = page?.entries ?? []
  const layout = useMemo(() => {
    if (kind !== 'jj' || !page) return null
    // A filtered-out parent must not leave an open lane across unrelated matches.
    const ids = new Set(page.entries.map(entry => entry.id))
    return buildGraph(page.entries.map(entry => ({
      sha: entry.id, refs: [], workingCopy: entry.kind === 'jj' && entry.current,
      parents: entry.kind === 'jj' ? entry.parents.filter(parent => ids.has(parent)) : [],
    })))
  }, [page, kind])
  const gutter = layout ? graphWidth(layout) + 6 : 12

  const reset = useCallback((next: typeof query) => {
    copySequence.current++
    setFocus(null)
    setOverlay(null)
    setCursor(0)
    setNotice(null)
    setQuery(next)
  }, [])

  useEffect(() => {
    if (overlay?.type === 'recovery') return
    if (seenRefresh !== refreshKey) {
      setSeenRefresh(refreshKey)
      reset({ ...query, search: text })
      return
    }
    if (text === query.search) return
    const timer = setTimeout(() => reset({ ...query, search: text }), 200)
    return () => clearTimeout(timer)
  }, [query, text, reset, overlay?.type, seenRefresh, refreshKey])

  const focusDetail = () => root.current?.querySelector<HTMLElement>('.vcs-operation-detail')?.focus({ preventScroll: true })
  const open = (next: OperationFocus) => {
    setOverlay(null)
    setFocus(next)
    setCursor(entries.indexOf(next.entry))
  }
  const back = () => {
    setFocus(null)
    requestAnimationFrame(() => timeline.current?.restoreFocus())
  }
  const actions = (target: OperationFocus, point: { clientX: number; clientY: number }, anchor: HTMLElement) => {
    setOverlay({ type: 'actions', focus: target, point: { x: point.clientX, y: point.clientY }, anchor })
  }
  const dismiss = (restore: boolean) => {
    setOverlay(null)
    if (restore) overlay?.anchor.focus({ preventScroll: true })
  }
  const recover = (request: RecoveryRequest, anchor: HTMLElement) => {
    if (!writable || writing) return
    copySequence.current++
    setNotice(previous => previous?.error ? previous : null)
    setOverlay({ type: 'recovery', request, anchor })
  }
  const copy = async (value: string) => {
    const sequence = ++copySequence.current
    try {
      await navigator.clipboard.writeText(value)
      if (copySequence.current === sequence) setNotice({ message: t('status.copied'), error: false })
    } catch {
      if (copySequence.current === sequence) setNotice({ message: t('refs.copyError'), error: true })
    }
  }
  useEffect(() => {
    if (!notice || notice.error) return
    const timer = setTimeout(() => setNotice(null), 3200)
    return () => clearTimeout(timer)
  }, [notice])

  const focusRow = entries.length ? cursor : -1
  const { scrollRef, first, last, indices, onScroll, onKeyDown } = useTimelineNavigation({
    rowCount: entries.length, focusRow, selectedRow: focusRow, control: timeline, readyToRestore: !!page,
    initialScrollTop: 0,
    onMove: delta => {
      const next = Math.max(0, Math.min(entries.length - 1, cursor + delta))
      setCursor(next)
      if (next !== cursor && !narrow && focus && entries[next]) setFocus(initialFocus(entries[next]))
    },
    onOpen: () => {
      const entry = entries[cursor]
      if (!entry) return
      if (focus?.entry !== entry) open(initialFocus(entry))
      requestAnimationFrame(focusDetail)
    },
  })
  useLayoutEffect(() => { root.current?.focus() }, [])
  useLayoutEffect(() => {
    const active = root.current?.ownerDocument.activeElement
    if (active === root.current || active === scrollRef.current || (active && scrollRef.current?.contains(active) && active.hasAttribute('data-timeline-index'))) {
      timeline.current?.restoreFocus()
    }
  }, [cursor, page, scrollRef])
  useLayoutEffect(() => {
    const doc = root.current?.ownerDocument
    if (!focus || !doc) return
    const listHidden = narrow && root.current?.querySelector('.vcs-operation-history')?.contains(doc.activeElement)
    if (listHidden || doc.activeElement === doc.body) focusDetail()
  }, [focus, narrow])

  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (event.defaultPrevented || overlay || event.nativeEvent.isComposing || !unmodified(event)) return
    const editable = isEditableTarget(event.target)
    if (event.key === 'Escape' || (!editable && movement(event) === BACK)) {
      event.preventDefault()
      if (editable && text) setText('')
      else if (focus?.view === 'compareAfter' || focus?.view === 'compareBefore') {
        setFocus({ ...focus, view: focus.view === 'compareBefore' ? 'before' : 'after' })
      } else if (focus && focus.view !== 'diff' && viewsFor(focus.entry).includes('diff')) {
        setFocus({ ...focus, view: 'diff' })
      } else if (focus) back()
      else onClose()
    } else if (!editable && event.key === '/') {
      event.preventDefault()
      if (narrow) setFocus(null)
      requestAnimationFrame(() => input.current?.focus())
    }
  }

  const filterLabel = kind === 'git' ? t('operations.ref') : t('operations.workspace')
  const filterName = (filter: string) => filter !== '*' ? filter
    : kind === 'git' ? t('operations.allRefs') : t('operations.allWorkspaces')
  const shortRef = (ref: string) => kind === 'git' ? ref.replace(/^refs\/heads\//u, '').replace(/^refs\/remotes\//u, '↗ ') : ref
  const filters = new Set([...(kind === 'git' ? ['HEAD'] : []), '*', ...(page?.filters ?? []), query.filter])
  const selected = focus ? entries.indexOf(focus.entry) : -1
  const row = (index: number) => {
    const entry = entries[index]
    const { id, description, user, time } = entry
    const rootOperation = isRootOperation(entry)
    const title = rootOperation ? t('operations.root') : description || entry.selector || id.slice(0, 12)
    const target = focus?.entry === entry ? focus : initialFocus(entry)
    const openMenu = (point: { clientX: number; clientY: number }, element: HTMLButtonElement) => actions(target, point, element)
    return (
      <div className="vcs-change-row" key={id}>
        <button type="button" className="vcs-timeline-row vcs-operation-row" data-id={id} data-timeline-index={index}
          aria-current={index === selected || undefined} tabIndex={cursor === index ? 0 : -1}
          style={{ top: index * DEFAULT_ROW_HEIGHT, height: DEFAULT_ROW_HEIGHT, paddingLeft: gutter }}
          onClick={() => open(target)}
          onContextMenu={event => { event.preventDefault(); openMenu(event, event.currentTarget) }}
          onKeyDown={event => {
            if (!isContextMenuKey(event)) return
            event.preventDefault()
            openMenu(anchorMenuPoint(event.currentTarget), event.currentTarget)
          }}>
          <Tooltip label={title} onlyWhenClipped maxWidth={420}>
            <span className="vcs-timeline-title">{title}</span>
          </Tooltip>
          <span className="vcs-timeline-meta">
            {entry.kind === 'git' ? <>
              <Tooltip label={entry.selector} maxWidth={420}>
                <span className="vcs-ref vcs-ref-branch vcs-operation-selector">
                  <bdi>{shortRef(entry.ref)}</bdi>{entry.selector.slice(entry.ref.length)}
                </span>
              </Tooltip>
              <Tooltip label={`${entry.before ?? t('operations.unknown')} → ${entry.after}`} maxWidth={420}>
                <span className="vcs-timeline-sha">
                  {entry.before && <span className="vcs-operation-before">{shortSha(entry.before)} </span>}
                  → {shortSha(entry.after)}
                </span>
              </Tooltip>
            </> : <>
              <span className="vcs-timeline-sha">{id.slice(0, 12)}</span>
              {entry.current && <span className="vcs-ref vcs-ref-head">{t('operations.current')}</span>}
              {entry.snapshot && <span>{t('operations.snapshot')}</span>}
              {entry.workspace && <span className="vcs-ref vcs-ref-bookmark">{entry.workspace}</span>}
            </>}
            {!rootOperation && <>
              <Tooltip label={user} maxWidth={420}>
                <span className="vcs-timeline-author">{entry.kind === 'git' ? user.replace(/ <[^<>]*>$/u, '') || user : user}</span>
              </Tooltip>
              <Tooltip label={formatDateTime(time * 1000, locale)}>
                <span className="vcs-timeline-time">{formatCommitTime(time * 1000, Date.now(), locale)}</span>
              </Tooltip>
            </>}
          </span>
        </button>
        <div className="vcs-change-row-end" style={{ top: index * DEFAULT_ROW_HEIGHT, height: DEFAULT_ROW_HEIGHT }}>
          <ChangeActionsButton label={t('operations.actions')} tabIndex={index === cursor ? 0 : -1} open={openMenu} />
        </div>
      </div>
    )
  }
  return (
    <div ref={root} tabIndex={-1} className="vcs-operations" data-kind={kind} onKeyDown={handleKey}>
      {notice && <div role={notice.error ? 'alert' : 'status'} className="vcs-operation-notice">{notice.message}</div>}
      <div className="vcs-operation-columns">
        <section className="vcs-column vcs-operation-history" hidden={narrow && !!focus} aria-label={t('operations.title')}>
          <ColumnHeader column="history" subject={<>
            <span className="vcs-column-title">{t('operations.title')}</span>
            <Tooltip label={repo}><span className="vcs-column-meta">{repo.split(/[/\\]/u).at(-1)}</span></Tooltip>
          </>} layout={<Button variant="ghost" className="vcs-operation-close" onClick={onClose}>
            <Chevron />{t('operations.commits')}
          </Button>} tools={{
            start: <>
              <Tooltip label={`${filterLabel} · ${filterName(query.filter)}`}>
                <Button className="vcs-operation-filter" aria-haspopup="menu" aria-expanded={overlay?.type === 'filters'}
                  aria-label={`${filterLabel} · ${filterName(query.filter)}`} icon={<FilterIcon />}
                  onClick={event => {
                    const anchor = event.currentTarget
                    const { clientX: x, clientY: y } = anchorMenuPoint(anchor)
                    setOverlay({ type: 'filters', point: { x, y }, anchor })
                  }}><span>{shortRef(filterName(query.filter))}</span></Button>
              </Tooltip>
              <Input ref={input} className="vcs-operation-search" type="search" maxLength={200} value={text}
                aria-label={t('operations.search')} placeholder={t('operations.search')} icon={<SearchIcon />}
                onChange={event => setText(event.currentTarget.value)} onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.key !== 'Enter') return
                  event.preventDefault()
                  if (text !== query.search) reset({ ...query, search: text })
                  else timeline.current?.restoreFocus()
                }} />
            </>,
            end: <IconButton className="vcs-operation-refresh" label={t('top.refresh')} busy={pages.loading}
              onClick={() => reset({ ...query, search: text })}><Turning turning={pages.loading}><RefreshIcon /></Turning></IconButton>,
          }} />
          <p className="vcs-note">{kind === 'git' ? t('operations.gitHint')
            : writable ? t('operations.jjRecoveryHint') : t('operations.jjHint')}</p>
          <div className="vcs-operation-list" ref={scrollRef} tabIndex={-1} onScroll={onScroll}
            onKeyDown={event => { if (!event.defaultPrevented) onKeyDown(event) }}>
            <div className="vcs-timeline-rows" style={{ height: entries.length * DEFAULT_ROW_HEIGHT }}>
              {indices.map(row)}
              {layout && <Graph layout={layout} first={first} last={last} width={gutter} selectedIndex={selected} />}
            </div>
            {page && !entries.length && !page.next && <p className="vcs-note">{t('operations.empty')}</p>}
            <OperationPageEnd {...pages} t={t} loadMore={pages.error?.code === 'ref-stale'
              ? () => reset({ ...query, search: text }) : pages.loadMore} />
          </div>
        </section>
        {!narrow && <div className="vcs-divider" />}
        {focus ? <OperationDetailPane focus={focus} api={api} repo={repo} writable={writable} t={t} locale={locale}
          onView={setFocus} onBack={back} onCopy={copy} onLocate={onLocate} onRecover={recover}
          onActions={(point, anchor) => actions(focus, point, anchor)} />
          : !narrow && <div className="vcs-operation-placeholder">{t('operations.select')}</div>}
      </div>
      {overlay?.type === 'filters' && <PointMenu kind="operation-filter" point={overlay.point} label={filterLabel}
        estimate={{ width: 252, height: 300 }} onClose={dismiss}>
        <div className="vcs-ref-ops-title">{filterLabel}</div>
        {Array.from(filters, filter => (
          <button type="button" key={filter} role="menuitemradio" className="vcs-menu-item" tabIndex={-1}
            data-ops-item="" data-filter={filter} aria-checked={filter === query.filter}
            onClick={() => { dismiss(true); reset({ filter, search: text }) }}>
            <span className="vcs-menu-item-name">{filterName(filter)}</span>{filter === query.filter && <CheckIcon />}
          </button>
        ))}
      </PointMenu>}
      {overlay?.type === 'actions' && <OperationActions focus={overlay.focus} point={overlay.point} writable={writable}
        onClose={dismiss} onView={open} onCopy={copy} onRecover={request => recover(request, overlay.anchor)} t={t} />}
      {overlay?.type === 'recovery' && <RecoveryDialog api={api} repo={repo} request={overlay.request} t={t} blocked={!writable}
        onBusy={setWriting} onReadback={() => onChanged(true)} onCancel={() => dismiss(true)} onFinish={(result, error) => {
          // The completion callback may predate a host refresh requested during the write.
          // This read covers both requests and keeps even an uncertain outcome on screen.
          setSeenRefresh(latestRefresh.current)
          reset({ ...query, search: text })
          setNotice(result ? { message: t('recovery.done', {
            name: `${t(`recovery.${result.action}`)} · ${result.name}`, target: shortSha(result.to),
          }), error: false }
            : { message: error ?? t('recovery.unknown'), error: true })
          root.current?.focus()
          onChanged(!result)
        }} />}
    </div>
  )
}

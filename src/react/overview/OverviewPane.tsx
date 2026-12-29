/**
 * The overview column switches repositories as soon as discovery lists them,
 * then fills in their pointers as they arrive. Selecting a pointer also moves
 * the timeline to its node, and the timeline's selection marks the pointer here.
 * Each repository row carries the sync of the branch checked out at its entry,
 * so any repository can sync without becoming the current one; the sync of all
 * of them is the column header's.
 */

import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, Ref } from 'react'
import type { Translate } from '../translate.js'

import type { ApiFailure, RepositoryCapabilities, RepositoryInfo } from '../api.js'
import { errorMessage, formatCommitTime, formatCount, formatPlural } from '../format.js'
import { SearchIcon, Tooltip } from '../primitives.js'
import { Bar, Skeleton } from '../skeleton.jsx'
import { AllRepositoriesIcon, BranchIcon, Chevron, IconButton, SyncButton } from '../ui.jsx'
import { RepositoryName } from '../RepositoryName.jsx'
import { findAncestor, hasClass, isContextMenuKey } from '../keys.js'
import type { MenuPoint, Notice, RepoWrite, SyncMenuOpenRequest } from '../useRepoActions.js'
import type { OverviewData } from './useOverview.js'
import type { ListFilters, OverviewRepository, PointerView, RepositoryView } from './model.js'
import { repositorySync, ruledRepositories, writeReason } from './directActions.js'
import {
  byAttention, checkoutLabel, elementWithData, filterCounts, gauge, headline, matchesFilter,
  matchesSearch, NO_LIST_FILTERS, relativeTo, TURN_LIST_FILTERS,
} from './model.js'
import { RULE_CHIPS, ruleSentence, STATE_KEYS, UNLISTED_HINT_KEYS } from './labels.js'
import type { DiscoveryTruncation } from '../../core/repository-config-limits.js'
import type { TurnRepository } from '../../core/protocol.js'
import { repositoryRects } from './motion.js'
import { StateChips } from './StateChips.jsx'
import type { ReposOrder } from '../state.js'

/** Calls the panel makes into the column. */
export interface OverviewControl {
  /** Focus the last cursor position, falling back to the default row. */
  focus(): boolean
  /** Focus the current repository row, or the search box when there are no rows. */
  focusCurrent(): void
  /** Focus the search box. */
  focusSearch(): void
  /** Each visible repository row's box; collapsed quiet repositories share the summary's box. */
  repositoryRects(): Map<string, DOMRect>
}

export interface OverviewPaneProps {
  data: OverviewData
  /** The column's order, within each section of the list. */
  order: ReposOrder
  repositories: readonly RepositoryInfo[]
  /** The bound that stopped discovery, so some repositories are not in `repositories`. */
  unlisted: DiscoveryTruncation | null
  /** Unconfigured depth-1 folders detected by the lightweight depth-2 probe. */
  unlistedHint?: readonly string[]
  views: readonly RepositoryView[]
  cwd: string | null
  currentRepo: string | null
  turnGraphs?: readonly TurnRepository[]
  turnRevision?: number
  /** The search and chips narrowing the list. */
  filters: ListFilters
  onFilters: (filters: ListFilters) => void
  initialScrollTop?: number
  scrollRequest?: number
  onScrollOffset?: (top: number) => void
  allRepositories: { active: boolean; count: number } | null
  onSelectAll: (keyboard: boolean) => void
  /** The pointer the timeline's selection names. */
  selected: string | null
  /** Select a repository; `keyboard` hands focus to the timeline. */
  onSelectRepository: (path: string, keyboard: boolean) => void
  onBrowseRefs?: (path: string, element: HTMLElement) => void
  /** Move the timeline to a pointer; `keyboard` hands focus to the timeline. */
  onSelectPointer: (pointer: PointerView, keyboard: boolean) => void
  onPointerActions: (pointer: PointerView, point: { clientX: number, clientY: number }, element: HTMLElement | null) => void
  onManageRepositories: (restoreFocus: () => void) => void
  /** Focus the column's management entry, for a list with no row to focus. */
  onFocusManage: () => void
  /** Each repository's write in flight. */
  writes: ReadonlyMap<string, RepoWrite>
  /** Each repository's last result; a sync or fetch outcome shows under its row. */
  notices: ReadonlyMap<string | null, Notice>
  fetchUpdates: ReadonlyMap<string, number>
  /** Sync the branch checked out at one repository's entry. */
  onSync: (path: string) => void
  onSyncMenu: (target: Extract<SyncMenuOpenRequest, { scope: 'repository' }>, point: MenuPoint, restore: () => void) => void
  control: Ref<OverviewControl | null>
  t: Translate
  locale?: string
}

/** The fetch note of one repository. */
export function fetchNote(view: RepositoryView, t: Translate, locale?: string): { text: string, stale: boolean } {
  if (view.remotes.length === 0) return { text: t('overview.noRemote'), stale: false }
  if (view.fetchedAt === null) return { text: t('overview.neverFetched'), stale: true }
  const ms = view.fetchedAt * 1000
  return { text: t('overview.fetched', { time: formatCommitTime(ms, Date.now(), locale) }), stale: Date.now() - ms > 2 * 86_400_000 }
}

/** The headline of one pointer, localized. */
export function headlineText(pointer: PointerView, t: Translate, locale?: string): string {
  const line = headline(pointer)
  return line.count === undefined
    ? t(line.key)
    : formatPlural(t, line.key, line.count, locale, line.behind === undefined ? undefined : { behind: String(line.behind) })
}

/** The second line of one pointer row. */
export function pointerFacts(pointer: PointerView, view: RepositoryView, cwd: string | null, t: Translate, locale?: string): string[] {
  const facts: string[] = []
  if (pointer.occupant !== null) {
    const label = pointer.occupant.primary ? t('overview.mainCheckout') : checkoutLabel(pointer.occupant.path, view.path, cwd)
    facts.push(`${pointer.nested ? '⊂' : '⌂'} ${label}`)
  }
  if (pointer.kind === 'branch') {
    const distance = arrows(pointer.track?.ahead ?? 0, pointer.track?.behind ?? 0)
    if (typeof pointer.upstream !== 'string') {
      if (pointer.levelRemotes.length === 0) facts.push(t('overview.unpublished'))
    } else if (pointer.track?.gone === true) facts.push(`${pointer.upstream} · ${t('overview.upstreamGone')}`)
    else if (distance !== '' || pointer.levelRemotes.length === 0) facts.push(`${pointer.upstream} ${distance}`.trim())
    if (pointer.levelRemotes.length > 0) facts.push(`≡ ${pointer.levelRemotes.join(', ')}`)
  }
  if (pointer.kind === 'detached') facts.push(pointer.unique > 0 ? t('overview.detached') : t('overview.detachedClean'))
  if (pointer.kind === 'stash') facts.push(pointer.subject || t('stash.untitled'))
  if (pointer.base !== null && !pointer.baseIsUpstream && !pointer.isBase && pointer.kind !== 'stash') {
    facts.push(`${t('overview.versus', { base: pointer.base })} ${arrows(pointer.ahead ?? 0, pointer.behind ?? 0)}`.trim())
  }
  if (pointer.time !== null) facts.push(formatCommitTime(pointer.time * 1000, Date.now(), locale))
  return facts
}

/** Ahead and behind as arrows; a zero side is left out. */
export function arrows(ahead: number, behind: number): string {
  return [ahead > 0 ? `↑${ahead}` : '', behind > 0 ? `↓${behind}` : ''].filter(Boolean).join(' ')
}

/** The glyph of a pointer kind: filled branch, hollow detached head, stash diamond, thin remote ring. */
export function KindGlyph({ kind }: { kind: PointerView['kind'] }) {
  return <span className="vcs-pointer-glyph" data-kind={kind} aria-hidden="true" />
}

/** The gauge around a pointer's base. */
function Gauge({ pointer }: { pointer: PointerView }) {
  const widths = gauge(pointer)
  return (
    <span className="vcs-gauge" aria-hidden="true">
      {widths.behind > 0 ? <span className="vcs-gauge-behind" data-merged={pointer.state === 'merged' || undefined} style={{ width: `${widths.behind}px` }} /> : null}
      {widths.published > 0 ? <span className="vcs-gauge-published" style={{ width: `${widths.published}px` }} /> : null}
      {widths.unique > 0 ? <span className="vcs-gauge-unique" style={{ left: `calc(50% + ${widths.published}px)`, width: `${widths.unique}px` }} /> : null}
    </span>
  )
}

type RepositorySummary =
  | { status: 'ready'; view: RepositoryView }
  | { status: 'pending' }
  | { status: 'failed'; error: ApiFailure }

type NavigationRow =
  | { key: string; path: string; expandable: boolean }
  | { key: string; pointer: PointerView }
  | { key: 'all'; all: true }

const ALL_ROW: NavigationRow = { key: 'all', all: true }

/** The key of the row an element sits in. */
const rowKeyOf = (element: unknown) => findAncestor(element, null, node => node.dataset?.overviewKey !== undefined)?.dataset?.overviewKey

/** Whether an element is, or sits in, a row's sync control. */
const onRepoControl = (element: unknown, row: unknown) => findAncestor(element, row, node => (
  hasClass(node, 'vcs-sync') || hasClass(node, 'vcs-open-refs')
)) !== null

const repoKey = (path: string) => `repo:${path}`

/**
 * Whether the in-sync group is open. A fold the user chose remembers the
 * repository that was current then, which would otherwise reopen the group.
 */
type QuietGroup = { open: true } | { open: false; foldedFor: string | null }

/**
 * Repositories whose sync/fetch, or the overview read it starts, is running. That
 * read belongs to the operation, so a row's icon keeps turning until the line it
 * showed is replaced and the counts it settled are back. A failed or skipped fetch
 * triggers no reread, so its spinner stops right when the write finishes.
 */
export function useSyncing(
  writes: ReadonlyMap<string, RepoWrite>,
  data: OverviewData,
  fetchUpdates: ReadonlyMap<string, number>,
): ReadonlySet<string> {
  const [settling, setSettling] = useState<ReadonlyMap<string, OverviewRepository | ApiFailure | undefined>>(() => new Map())
  const runningRef = useRef<Map<string, { domain: 'sync' | 'fetch'; fetchRevision: number }>>(new Map())
  const running = [...writes].filter(([, write]) => write.domain === 'sync' || write.domain === 'fetch')
  const runningKey = running.map(([path, write]) => `${path}:${write.domain}`).join('\u0000')
  const shown = (path: string) => data.repositories.get(path) ?? data.failures.get(path)
  // Layout effects keep the icon turning through the commit that ends the write.
  useLayoutEffect(() => {
    const activePaths = new Set(running.map(([path]) => path))
    const ended: string[] = []
    for (const [path, started] of runningRef.current) {
      if (activePaths.has(path)) continue
      if (started.domain === 'sync' || (fetchUpdates.get(path) ?? 0) !== started.fetchRevision) {
        ended.push(path)
      }
    }
    const nextRunning = new Map<string, { domain: 'sync' | 'fetch'; fetchRevision: number }>()
    for (const [path, write] of running) {
      nextRunning.set(path, runningRef.current.get(path) ?? {
        domain: write.domain === 'fetch' ? 'fetch' : 'sync',
        fetchRevision: fetchUpdates.get(path) ?? 0,
      })
    }
    runningRef.current = nextRunning
    if (ended.length > 0) setSettling(previous => new Map([...previous, ...ended.map(path => [path, shown(path)] as const)]))
    // `running` changes identity every render; its key names the same set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningKey, fetchUpdates])
  useLayoutEffect(() => {
    setSettling(previous => {
      const kept = [...previous].filter(([path, line]) => data.status !== 'error' && shown(path) === line)
      return kept.length === previous.size ? previous : new Map(kept)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data])
  return new Set([...running.map(([path]) => path), ...settling.keys()])
}

function PendingPointers() {
  return (
    <Skeleton className="vcs-overview-pending">
      <div className="vcs-overview-pointer">
        <span className="vcs-skeleton-shape vcs-pointer-glyph" />
        <Bar width="68%" />
        <Bar width="34px" className="vcs-overview-placeholder-fact" />
      </div>
      <div className="vcs-overview-pointer">
        <span className="vcs-skeleton-shape vcs-pointer-glyph" />
        <Bar width="44%" />
      </div>
    </Skeleton>
  )
}

export function OverviewPane({
  data, order, repositories, unlisted, unlistedHint = [], views, cwd, currentRepo, selected, onSelectRepository, onSelectPointer, onPointerActions, onBrowseRefs,
  allRepositories, onSelectAll, onManageRepositories, onFocusManage, writes, notices, fetchUpdates, onSync, onSyncMenu,
  control, t, locale,
  turnGraphs = [], turnRevision, filters, onFilters,
  initialScrollTop = 0, scrollRequest, onScrollOffset,
}: OverviewPaneProps) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const { query } = filters
  const turnFilter = filters.kind === 'turn'
  // The active and clean filters narrow repositories, not pointers, so they keep the sections and the pointer rows.
  const { state: filter, rule } = filters.kind === 'repositories' ? filters : { state: null, rule: null }
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [quietGroup, setQuietGroup] = useState<QuietGroup>({ open: false, foldedFor: null })
  const [cursor, setCursor] = useState<string | null>(null)
  const [pointerInside, setPointerInside] = useState(false)
  const stableOrderRef = useRef<{ ranks: Map<string, number>; quiet: Map<string, boolean> }>({
    ranks: new Map(),
    quiet: new Map(),
  })
  useLayoutEffect(() => {
    if (turnFilter) setCursor(null)
  }, [turnFilter, turnRevision])
  const capabilities = useMemo(
    () => new Map<string, RepositoryCapabilities>(repositories.map(entry => [entry.path, entry.capabilities])),
    [repositories],
  )
  const discovered = useMemo(() => new Set(capabilities.keys()), [capabilities])
  const syncing = useSyncing(writes, data, fetchUpdates)
  const registered = useMemo(() => views.filter(view => view.registered && discovered.has(view.path)), [discovered, views])
  const counts = useMemo(() => filterCounts(registered), [registered])
  const ruled = useMemo(() => ruledRepositories(registered, capabilities, Date.now()), [capabilities, registered])
  const summarized = useMemo(() => new Set(registered.map(view => view.path)), [registered])
  const unread = repositories.filter(entry => !summarized.has(entry.path))
  const reading = data.status === 'idle' || data.status === 'loading'
  const pending = reading ? unread.filter(entry => !data.failures.has(entry.path)) : []
  const failed = unread.flatMap(entry => {
    const error = data.failures.get(entry.path) ?? (reading ? null : data.error ?? { code: 'internal' })
    return error === null ? [] : [{ entry, error }]
  })
  const pointerOn = (pointer: PointerView) => (filter === null || matchesFilter(pointer, filter)) && matchesSearch(pointer, query, cwd)
  const repositoryOn = (view: RepositoryView) => (rule === null || ruled[rule].has(view.path))
    && (filter === null || view.list.some(pointer => matchesFilter(pointer, filter)))
    && (query === '' || view.list.some(pointer => matchesSearch(pointer, query, cwd)) || view.relativePath.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  const narrowed = filter !== null || query !== ''
  const discoveryIndex = new Map(repositories.map((entry, index) => [entry.path, index]))
  const byDiscovery = (first: RepositoryView, second: RepositoryView) =>
    (discoveryIndex.get(first.path) ?? 0) - (discoveryIndex.get(second.path) ?? 0)
  const holdOrder = order === 'attention' && pointerInside && data.status === 'loading' && stableOrderRef.current.ranks.size > 0
  const byStable = (first: RepositoryView, second: RepositoryView) => {
    const ranks = stableOrderRef.current.ranks
    const left = ranks.get(first.path)
    const right = ranks.get(second.path)
    if (left !== undefined && right !== undefined) return left - right
    if (left !== undefined) return -1
    if (right !== undefined) return 1
    return byAttention(first, second)
  }
  const listed = registered.filter(repositoryOn).sort(order === 'attention' ? (holdOrder ? byStable : byAttention) : byDiscovery)
  const isQuiet = (view: RepositoryView) => (holdOrder ? stableOrderRef.current.quiet.get(view.path) ?? view.quiet : view.quiet)
  const loud = listed.filter(view => !isQuiet(view) || narrowed)
  const quiet = listed.filter(view => isQuiet(view) && !narrowed)
  if (!holdOrder && order === 'attention') {
    stableOrderRef.current = {
      ranks: new Map(listed.map((view, index) => [view.path, index])),
      quiet: new Map(registered.map(view => [view.path, view.quiet])),
    }
  }
  const currentKey = allRepositories?.active ? ALL_ROW.key : currentRepo === null ? null : repoKey(currentRepo)
  // Moving a keyed element to another section can detach it in the DOM. Capture
  // only actual list focus, so an inactive cursor never steals focus on a read.
  const focused = listRef.current?.ownerDocument.activeElement as HTMLElement | null | undefined
  const inList = focused != null && listRef.current?.contains(focused) === true
  const focusedKey = inList ? focused.dataset.overviewKey : undefined
  const focusedTop = focusedKey === undefined ? null : focused?.offsetTop
  // Follow the sync control when its row moves to another section.
  const focusedControl = inList && hasClass(focused, 'vcs-sync') ? '.vcs-sync' : undefined
  const focusedControlKey = focusedControl === undefined ? undefined : rowKeyOf(focused)
  const foldedFor = quietGroup.open ? null : quietGroup.foldedFor
  const quietExpanded = quietGroup.open || quiet.some(view => {
    const key = repoKey(view.path)
    return (key === currentKey && key !== foldedFor) || key === cursor || key === focusedKey
  })
  useLayoutEffect(() => {
    if (quietExpanded && !quietGroup.open) setQuietGroup({ open: true })
  }, [quietExpanded, quietGroup.open])
  // Another current repository may reopen the group as usual.
  useLayoutEffect(() => {
    setQuietGroup(group => group.open || group.foldedFor === null ? group : { open: false, foldedFor: null })
  }, [currentKey])
  const foldQuiet = () => {
    // Clear a cursor on a folded row first: it would open the group again.
    setCursor(key => quiet.some(view => repoKey(view.path) === key) ? null : key)
    setQuietGroup({ open: false, foldedFor: currentKey })
  }

  const shownPointers = (view: RepositoryView) => collapsed.has(view.path) ? [] : view.list.filter(pointer => !narrowed || pointerOn(pointer))
  const repositoryStop = (path: string, expandable = false): NavigationRow => ({ key: repoKey(path), path, expandable })
  const stopsWithPointers = (view: RepositoryView): NavigationRow[] => [
    repositoryStop(view.path, true),
    ...shownPointers(view).map(pointer => ({ key: pointer.id, pointer })),
  ]
  const turnCounts = new Map(turnGraphs.map(graph => [graph.path, graph.files]))
  const turnRows = turnFilter ? turnGraphs.flatMap(graph => {
    const entry = repositories.find(item => item.path === graph.path)
    if (entry === undefined || (query !== '' && !relativeTo(entry.path, cwd).toLocaleLowerCase().includes(query.toLocaleLowerCase())
      && !entry.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))) return []
    const view = registered.find(item => item.path === graph.path)
    const error = failed.find(item => item.entry.path === graph.path)?.error
    const summary: RepositorySummary = view !== undefined ? { status: 'ready', view }
      : error !== undefined ? { status: 'failed', error } : { status: 'pending' }
    return [{ entry, summary }]
  }) : []
  const rows = turnFilter ? turnRows.map(({ entry }) => repositoryStop(entry.path)) : [
    ...(allRepositories === null ? [] : [ALL_ROW]),
    ...loud.flatMap(stopsWithPointers),
    ...failed.map(({ entry }) => repositoryStop(entry.path)),
    ...pending.map(entry => repositoryStop(entry.path)),
    ...(quietExpanded ? quiet.map(view => repositoryStop(view.path)) : []),
  ]
  const hasRow = (key: string | null) => rows.some(row => row.key === key)
  const defaultKey = turnFilter ? rows[0]?.key ?? null
    : hasRow(currentKey) ? currentKey : hasRow(selected) ? selected : rows[0]?.key ?? null
  const activeKey = hasRow(cursor) ? cursor : defaultKey

  const focusRow = (key: string | null) => {
    if (key === null) return false
    const element = elementWithData(listRef.current, 'data-overview-key', key)
    if (element === null) return false
    setCursor(key)
    element.focus({ preventScroll: true })
    element.scrollIntoView?.({ block: 'nearest' })
    return true
  }

  const focusDefault = () => {
    if (!focusRow(defaultKey)) onFocusManage()
  }

  useImperativeHandle(control, () => ({
    focus: () => focusRow(activeKey),
    // A filter that hides the current repository stays, and the default row takes focus.
    focusCurrent: () => { if (!focusRow(currentKey)) focusDefault() },
    focusSearch: () => { searchRef.current?.focus() },
    repositoryRects: () => {
      const list = listRef.current
      const rects = repositoryRects(list, '[data-repository]')
      const summary = list?.querySelector('.vcs-overview-quiet')?.getBoundingClientRect()
      if (summary !== undefined) for (const view of quiet) rects.set(view.path, summary)
      return rects
    },
  }))

  useLayoutEffect(() => {
    if (focusedKey !== undefined) {
      const doc = listRef.current?.ownerDocument
      const active = doc?.activeElement
      if (active === focused || active === doc?.body || active === doc?.documentElement) {
        const row = elementWithData(listRef.current, 'data-overview-key', focusedKey)
        if (row !== null && row !== active) focusRow(focusedKey)
        else if (row !== null && row.offsetTop !== focusedTop) row.scrollIntoView?.({ block: 'nearest' })
      }
    } else if (focusedControlKey !== undefined && focusedControl !== undefined) {
      const doc = listRef.current?.ownerDocument
      const active = doc?.activeElement
      if (active === doc?.body || active === doc?.documentElement) {
        const control = elementWithData(listRef.current, 'data-overview-key', focusedControlKey)?.querySelector<HTMLElement>(focusedControl)
        if (control == null) focusRow(focusedControlKey)
        else control.focus({ preventScroll: true })
      }
    }
  })

  const restored = useRef<number | undefined>(undefined)
  const lastSelection = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (data.status !== 'ready' || listRef.current === null || restored.current === (scrollRequest ?? 0)) return
    listRef.current.scrollTop = initialScrollTop
    if (initialScrollTop > 0) lastSelection.current = selected
    restored.current = scrollRequest ?? 0
  }, [data.status, initialScrollTop, scrollRequest, selected])

  // Follow new timeline selections without displacing a restored position.
  useEffect(() => {
    if (lastSelection.current === selected) return
    lastSelection.current = selected
    if (selected === null || listRef.current?.contains(listRef.current.ownerDocument.activeElement)) return
    elementWithData(listRef.current, 'data-pointer-id', selected)?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])

  const toggleRepository = (path: string) => {
    setCollapsed(previous => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    // A repository action moves through the rows like its row; it keeps its own activation.
    const onControl = onRepoControl(target, null)
    const key = onControl ? rowKeyOf(target) : target.dataset.overviewKey
    if (key === undefined || event.altKey || event.ctrlKey || event.metaKey) return
    const index = rows.findIndex(row => row.key === key)
    const row = onControl ? undefined : rows[index]
    let next: number | null = null
    if (event.key === 'ArrowDown' || event.key === 'j') next = Math.min(rows.length - 1, index + 1)
    else if (event.key === 'ArrowUp' || event.key === 'k') next = Math.max(0, index - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = rows.length - 1
    else if ((event.key === 'Enter' || event.key === 'ArrowRight' || event.key === 'l') && row !== undefined) {
      event.preventDefault()
      event.stopPropagation()
      setCursor(row.key)
      if ('pointer' in row) onSelectPointer(row.pointer, true)
      else if ('path' in row) onSelectRepository(row.path, true)
      else onSelectAll(true)
      return
    } else if ((event.key === 'ArrowLeft' || event.key === 'h') && row !== undefined && 'path' in row && row.expandable) {
      event.preventDefault()
      event.stopPropagation()
      toggleRepository(row.path)
      return
    } else if (isContextMenuKey(event)) {
      const element = event.target as HTMLElement
      if (row !== undefined && 'pointer' in row) {
        event.preventDefault()
        event.stopPropagation()
        const box = element.getBoundingClientRect()
        onPointerActions(row.pointer, { clientX: box.left + 24, clientY: box.bottom }, element)
      }
      return
    }
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    focusRow(rows[next]?.key ?? null)
  }

  const currentTag = (current: boolean) => current
    ? <span className="vcs-overview-tag" data-current="">{t('overview.current')}</span>
    : null

  const turnTag = (path: string) => {
    const count = turnCounts.get(path)
    return count === undefined ? null : (
      <Tooltip label={t('turn.graphFilter')} side="top" delayMs={300}>
        <span className="vcs-overview-tag">
          {formatPlural(t, 'turn.filesChanged', count, locale)}
        </span>
      </Tooltip>
    )
  }

  const chooseRepository = (path: string) => {
    focusRow(repoKey(path))
    onSelectRepository(path, false)
  }
  /** Select the row unless the click landed on an independent repository action. */
  const onRowClick = (path: string) => (event: ReactMouseEvent<HTMLElement>) => {
    if (onRepoControl(event.target, event.currentTarget)) return
    chooseRepository(path)
  }

  const refsControl = (view: RepositoryView) => {
    if (!onBrowseRefs || !view.supported || !capabilities.get(view.path)?.branchOps) return null
    const key = repoKey(view.path)
    return (
      <IconButton className="vcs-open-refs" label={t('refs.title')} tabIndex={activeKey === key ? 0 : -1}
        onClick={event => { event.stopPropagation(); setCursor(key); onBrowseRefs(view.path, event.currentTarget) }}>
        <BranchIcon />
      </IconButton>
    )
  }

  /** The row's sync control, for a repository whose entry has a branch the backend can sync. */
  const syncControl = (view: RepositoryView) => {
    const sync = repositorySync(view, capabilities.get(view.path), writes.get(view.path))
    if (sync === null) return null
    const key = repoKey(view.path)
    const active = writes.get(view.path)
    const busyLabel = active !== undefined && (active.domain === 'sync' || active.domain === 'fetch')
      ? t(writeReason(active))
      : undefined
    return (
      <SyncButton
        className="vcs-overview-sync"
        tabIndex={activeKey === key ? 0 : -1}
        upstream={sync.upstream}
        ahead={sync.ahead}
        behind={sync.behind}
        syncing={syncing.has(view.path)}
        busyLabel={busyLabel}
        blocked={sync.blockedReason === undefined ? undefined : t(sync.blockedReason)}
        onSync={() => {
          // The row stays the cursor, so it stays open if the sync makes it quiet.
          setCursor(key)
          onSync(view.path)
        }}
        onMenu={point => {
          setCursor(key)
          onSyncMenu({
            scope: 'repository',
            repo: view.path,
            name: view.name,
            detail: sync.upstream ?? sync.branch,
            upstream: sync.upstream,
            hasRemotes: view.remotes.length > 0,
          }, point, () => {
            const row = elementWithData(listRef.current, 'data-overview-key', key)
            const button = row?.querySelector<HTMLElement>('.vcs-sync')
            if (button != null) button.focus({ preventScroll: true })
            else if (!focusRow(key)) focusDefault()
          })
        }}
        t={t}
        locale={locale}
      />
    )
  }

  /** The result under its row; the header already announces the current repository's. */
  const repoNote = (path: string) => {
    const notice = notices.get(path)
    if (notice?.domain !== 'sync' && notice?.domain !== 'fetch') return null
    const announce = path !== currentRepo
    return (
      <Tooltip label={notice.text} side="top" delayMs={350} onlyWhenClipped maxWidth={360}>
        <span
          className="vcs-overview-sync-note"
          data-tone={notice.tone}
          role={announce ? notice.tone === 'info' ? 'status' : 'alert' : undefined}
        >
          {notice.text}
        </span>
      </Tooltip>
    )
  }

  const allRow = allRepositories === null ? null : (
    <Tooltip key={ALL_ROW.key} label={t('all.hint')} side="right" delayMs={400} maxWidth={320}>
      <div
        className="vcs-overview-repo vcs-overview-all"
        role="treeitem" aria-level={1} aria-current={allRepositories.active || undefined}
        data-overview-key={ALL_ROW.key} data-all-repositories="" tabIndex={activeKey === ALL_ROW.key ? 0 : -1}
        onClick={event => {
          if (onRepoControl(event.target, event.currentTarget)) return
          focusRow(ALL_ROW.key)
          onSelectAll(false)
        }}
      >
        <AllRepositoriesIcon />
        <span className="vcs-overview-repo-name">{t('all.title')}</span>
        <span className="vcs-overview-repo-meta">
          {formatPlural(t, 'all.count', allRepositories.count, locale)}
          {currentTag(allRepositories.active)}
        </span>
      </div>
    </Tooltip>
  )

  const repositoryRow = ({ path, name }: Pick<RepositoryInfo, 'path' | 'name'>, summary: RepositorySummary) => {
    const view = summary.status === 'ready' ? summary.view : null
    const relativePath = view?.relativePath ?? relativeTo(path, cwd)
    const open = !turnFilter && view !== null && !collapsed.has(path)
    const fetch = view === null ? null : fetchNote(view, t, locale)
    const error = summary.status === 'failed' ? errorMessage(t, summary.error) : null
    const key = repoKey(path)
    return (
      <div
        key={key}
        className="vcs-overview-repo"
        role="treeitem"
        aria-expanded={turnFilter || summary.status === 'failed' ? undefined : open}
        aria-level={1}
        aria-current={path === currentRepo || undefined}
        tabIndex={activeKey === key ? 0 : -1}
        data-overview-key={key}
        data-repository={path}
        data-turn-choice={turnFilter || undefined}
        data-pending={summary.status === 'pending' || undefined}
        data-failed={summary.status === 'failed' || undefined}
        onClick={onRowClick(path)}
      >
        {turnFilter ? null : (
          <Tooltip label={t(open ? 'overview.collapse' : 'overview.expand')} side="right" delayMs={300}>
            <button
              type="button"
              className="vcs-overview-twist"
              tabIndex={-1}
              disabled={view === null}
              aria-label={t(open ? 'overview.collapse' : 'overview.expand')}
              onClick={event => {
                event.stopPropagation()
                if (view !== null) toggleRepository(path)
              }}
            >
              <Chevron open={open} />
            </button>
          </Tooltip>
        )}
        <Tooltip label={relativePath} side="right" delayMs={400} onlyWhenClipped={relativePath === '.' || !relativePath.includes('/')} maxWidth={360}>
          <span className="vcs-overview-repo-name">
            <RepositoryName repository={{ path, name }} cwd={cwd} />
          </span>
        </Tooltip>
        <span className="vcs-overview-repo-meta">
          {currentTag(path === currentRepo)}
          {turnTag(path)}
          {!turnFilter && view !== null && fetch !== null ? (
            <>
              {view.remotes.length > 1 ? <span className="vcs-overview-tag">{formatPlural(t, 'overview.remotes', view.remotes.length, locale)}</span> : null}
              {view.checkouts.length > 1 ? (
                <Tooltip label={formatPlural(t, 'overview.checkouts', view.checkouts.length, locale)} side="top" delayMs={300}>
                  <span className="vcs-overview-tag">⌂{view.checkouts.length}</span>
                </Tooltip>
              ) : null}
              <span data-stale={fetch.stale || undefined}>{fetch.text}</span>
              {refsControl(view)}
              {syncControl(view)}
            </>
          ) : error !== null ? (
            <Tooltip label={error} side="top" delayMs={300} onlyWhenClipped maxWidth={360}>
              <span className="vcs-overview-error">{error}</span>
            </Tooltip>
          ) : turnFilter ? null : <span className="vcs-skeleton" aria-hidden="true"><Bar width="50px" /></span>}
        </span>
        {!turnFilter && view !== null && view.drift.length > 0 ? (
          <span className="vcs-overview-drift">
            {view.drift.map(line => (
              <span key={line.name}>{t('overview.drift', { name: view.baselines[0]?.name ?? '', base: line.name, ahead: String(line.ahead), behind: String(line.behind) })}</span>
            ))}
          </span>
        ) : null}
        {!turnFilter && view !== null && !view.supported ? <span className="vcs-overview-drift">{t('overview.unsupported')}</span> : null}
        {turnFilter ? null : repoNote(path)}
      </div>
    )
  }

  const pointerRow = (view: RepositoryView, pointer: PointerView) => {
    const facts = pointerFacts(pointer, view, cwd, t, locale)
    return (
      <Tooltip key={pointer.id} label={`${pointer.display} · ${t(STATE_KEYS[pointer.state])}`} side="right" delayMs={400} maxWidth={360}>
        <div
          className="vcs-overview-pointer"
          role="treeitem"
          aria-level={2}
          aria-current={pointer.id === selected || undefined}
          tabIndex={activeKey === pointer.id ? 0 : -1}
          data-overview-key={pointer.id}
          data-pointer-id={pointer.id}
          data-state={pointer.state}
          data-kind={pointer.kind}
          data-faded={narrowed && !pointerOn(pointer) ? '' : undefined}
          onClick={() => {
            setCursor(pointer.id)
            onSelectPointer(pointer, false)
          }}
          onContextMenu={event => {
            event.preventDefault()
            setCursor(pointer.id)
            onPointerActions(pointer, event, event.currentTarget)
          }}
        >
          <KindGlyph kind={pointer.kind} />
          <span className="vcs-overview-pointer-name">{pointer.display}</span>
          <Gauge pointer={pointer} />
          <span className="vcs-overview-metric" data-quiet={['synced', 'foreign', 'merged', 'shadow'].includes(pointer.state) || undefined}>
            {headlineText(pointer, t, locale)}
          </span>
          <span className="vcs-overview-facts">{facts.join(' · ')}</span>
        </div>
      </Tooltip>
    )
  }

  const rowsWithPointers = (view: RepositoryView) => [
    repositoryRow(view, { status: 'ready', view }),
    ...shownPointers(view).map(pointer => pointerRow(view, pointer)),
  ]
  const quietRow = (view: RepositoryView) => {
    const key = repoKey(view.path)
    const main = view.checkouts.find(tree => tree.primary)
    return (
      <div
        key={key}
        className="vcs-overview-quiet-row"
        role="treeitem"
        aria-level={1}
        aria-current={view.path === currentRepo || undefined}
        tabIndex={activeKey === key ? 0 : -1}
        data-overview-key={key}
        data-repository={view.path}
        onClick={onRowClick(view.path)}
      >
        <span className="vcs-overview-quiet-name">
          <Tooltip
            label={view.relativePath}
            side="right"
            delayMs={400}
            onlyWhenClipped={view.relativePath === '.' || !view.relativePath.includes('/')}
            maxWidth={360}
          >
            <span className="vcs-overview-repo-name"><RepositoryName repository={view} cwd={cwd} directory={false} /></span>
          </Tooltip>
          {currentTag(view.path === currentRepo)}
          {turnTag(view.path)}
        </span>
        <span className="vcs-overview-facts">{view.remotes.length === 0 ? t('overview.noRemote') : `${main?.branch ?? main?.head?.slice(0, 7) ?? ''} ≡ ${view.remotes[0]}`}</span>
        <span className="vcs-overview-repo-meta">{refsControl(view)}{syncControl(view)}</span>
        {repoNote(view.path)}
      </div>
    )
  }
  const heading = (key: string, count: number, live = false) => (
    <div key={key} className="vcs-overview-section" role={live ? 'status' : undefined}>
      {formatPlural(t, key, count, locale)}
    </div>
  )

  return (
    <div
      className="vcs-overview"
      onMouseDown={event => { event.stopPropagation() }}
      onClick={(event: ReactMouseEvent) => { event.stopPropagation() }}
    >
      <div className="vcs-overview-head">
        <label className="vcs-overview-search">
          <SearchIcon size={14} className="vcs-overview-search-icon" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder={t(turnFilter ? 'turn.graphSearch' : 'overview.search')}
            aria-label={t(turnFilter ? 'turn.graphSearch' : 'overview.searchLabel')}
            autoComplete="off"
            onChange={event => { onFilters({ ...filters, query: event.target.value.trim() }) }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                onFilters({ ...filters, query: '' })
                focusRow(activeKey)
              } else if (event.key === 'ArrowDown') {
                event.preventDefault()
                event.stopPropagation()
                focusRow(rows[0]?.key ?? null)
              }
            }}
          />
          <kbd aria-hidden="true">/</kbd>
        </label>
        <StateChips
          counts={counts}
          active={filter}
          mode={{
            kind: 'filter',
            onToggle: id => { onFilters({ kind: 'repositories', query, rule, state: filter === id ? null : id }) },
          }}
          leading={(
            <>
              {RULE_CHIPS.map(({ id, label }) => ruled[id].size === 0 && rule !== id ? null : (
                <Tooltip key={id} label={ruleSentence(id, t, locale)} side="bottom" delayMs={350} maxWidth={320}>
                  <button type="button" className="vcs-state-chip" data-state={id} aria-pressed={rule === id}
                    onClick={() => { onFilters({ kind: 'repositories', query, rule: rule === id ? null : id, state: filter }) }}>
                    {t(label)} <b>{formatCount(ruled[id].size, locale)}</b>
                  </button>
                </Tooltip>
              ))}
              {turnGraphs.length === 0 ? null : (
                <Tooltip label={t('turn.graphFilter')} side="bottom" delayMs={350}>
                  <button type="button" className="vcs-state-chip" data-state="turn" aria-pressed={turnFilter}
                    onClick={() => { onFilters(turnFilter ? NO_LIST_FILTERS : TURN_LIST_FILTERS) }}>
                    {t('turn.graphFilter')} <b>{turnGraphs.length}</b>
                  </button>
                </Tooltip>
              )}
            </>
          )}
          t={t}
          locale={locale}
        />
      </div>
      <div
        className="vcs-overview-list"
        role="tree"
        aria-label={t('overview.list')}
        ref={listRef}
        onScroll={event => { onScrollOffset?.(event.currentTarget.scrollTop) }}
        onPointerEnter={() => { setPointerInside(true) }}
        onPointerLeave={() => { setPointerInside(false) }}
        onKeyDown={onKeyDown}
        onFocus={event => {
          const key = (event.target as HTMLElement).dataset.overviewKey
          if (key !== undefined) setCursor(key)
        }}
      >
        {/* Keep repository keys at the same level as they move between sections. */}
        {turnFilter ? (
          turnRows.length === 0 ? <p className="vcs-note">{t('repositoryConfig.noMatches')}</p>
            : turnRows.map(({ entry, summary }) => repositoryRow(entry, summary))
        ) : [
          allRow,
          data.error === null ? null : <p key="read-error" className="vcs-note" role="alert">{errorMessage(t, data.error)}</p>,
          loud.length + failed.length > 0 ? heading('overview.attention', loud.length + failed.length) : null,
          ...loud.flatMap(rowsWithPointers),
          ...failed.map(({ entry, error }) => repositoryRow(entry, { status: 'failed', error })),
          pending.length > 0 ? heading('overview.loading', pending.length, true) : null,
          ...pending.flatMap(entry => [
            repositoryRow(entry, { status: 'pending' }),
            <PendingPointers key={`pending:${entry.path}`} />,
          ]),
          // One button folds and unfolds the group, so focus stays on it either way.
          ...(quiet.length === 0 ? [] : [
            <button key="quiet-toggle" type="button" aria-expanded={quietExpanded}
              className={quietExpanded ? 'vcs-overview-section vcs-overview-quiet-heading' : 'vcs-overview-quiet'}
              onClick={() => { if (quietExpanded) foldQuiet(); else setQuietGroup({ open: true }) }}>
              {quietExpanded ? (
                <>{formatPlural(t, 'overview.quietTitle', quiet.length, locale)}<Chevron open /></>
              ) : (
                <>
                  <b>{formatPlural(t, 'overview.quiet', quiet.length, locale)}</b>
                  <span>{quiet.map(view => view.relativePath.split('/').at(-1)).join(' · ')}</span>
                </>
              )}
            </button>,
            ...(quietExpanded ? quiet.map(quietRow) : []),
          ]),
          data.status === 'ready' && rows.length === 0 && narrowed ? <p key="empty" className="vcs-note">{t('overview.empty')}</p> : null,
        ]}
        {/* The list ends where discovery stopped; the way out is the discovery rules. */}
        {unlisted !== null ? (
          <button
            type="button"
            className="vcs-overview-unlisted"
            onClick={event => {
              const button = event.currentTarget
              onManageRepositories(() => { button.focus({ preventScroll: true }) })
            }}
          >
            <b>{t('overview.unlisted')}</b>
            <span>{t(UNLISTED_HINT_KEYS[unlisted])}</span>
          </button>
        ) : unlistedHint.length > 0 ? (
          <button
            type="button"
            className="vcs-overview-unlisted"
            data-unlisted-hint=""
            onClick={event => {
              const button = event.currentTarget
              onManageRepositories(() => { button.focus({ preventScroll: true }) })
            }}
          >
            <b>{t('overview.unlistedNested')}</b>
            <span>{t('overview.unlistedNestedHint', { dirs: `${unlistedHint.slice(0, 3).join(', ')}${unlistedHint.length > 3 ? '…' : ''}` })}</span>
          </button>
        ) : null}
      </div>
    </div>
  )
}

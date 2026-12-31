/** A virtual timeline of local activity across the session's repositories. */

import { useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Translate } from '../translate.js'
import type { ActivityEntry, ActivityFailure } from '../../core/activity.js'
import type { RepositoryInfo } from '../api.js'
import { errorMessage, formatCount, formatDateTime, formatPlural, sessionRelativePath } from '../format.js'
import { findAncestor } from '../keys.js'
import { usePreviewMenu } from '../usePreviewMenu.jsx'
import { Tooltip } from '../primitives.js'
import { TimelineSkeleton } from '../skeleton.jsx'
import { Button, Chevron, CopyIdButton, RefBadge, RefBadgeList } from '../ui.jsx'
import { ACTIVITY_GUTTER, activityLayout } from './activity-layout.js'
import { localActivityDay } from './activity-model.js'
import type { ActivityModel, ActivityStop } from './activity-model.js'
import { AuthorAvatar, AuthorName } from './AuthorAvatar.jsx'
import type { AuthoredCommit, AuthorPictures } from './author-pictures.js'
import { authorChanges } from './commits.js'
import { DEFAULT_ROW_HEIGHT as ROW_HEIGHT, resolveColor } from './layout.js'
import { RevisionStat, RowLine, RowTime, StepNotes, TimelineRows } from './TimelineRows.jsx'
import type { OpenStep } from './TimelineRows.jsx'
import { useTimelineNavigation } from './useTimelineNavigation.js'
import type { TimelineControl, TimelineKeyEvent } from './useTimelineNavigation.js'

const TOP_INSET = 24
const ROW_REFS = 2

export interface ActivityRepository extends RepositoryInfo {
  color: number
  relativePath: string
}

export function activityRepositories(repositories: readonly RepositoryInfo[], cwd?: string | null): Map<string, ActivityRepository> {
  return new Map(repositories.map((repo, color) => [repo.path, { ...repo, color, relativePath: sessionRelativePath(cwd, repo.path) }]))
}

export function ActivityRepositoryName({ repo }: { repo: ActivityRepository }) {
  return (
    <Tooltip label={repo.relativePath} side="top" delayMs={350} maxWidth={380}>
      <span className="vcs-activity-repo"
        style={{ '--vcs-activity-color': resolveColor(repo.color) } as CSSProperties}>
        <span className="vcs-activity-repo-dot" aria-hidden="true" />
        <span className="vcs-activity-repo-name">{repo.name}</span>
      </span>
    </Tooltip>
  )
}

interface ActivityTimelineProps {
  model: ActivityModel
  entries: readonly ActivityEntry[]
  repositories: ReadonlyMap<string, ActivityRepository>
  selectedRow: number
  /** A click on a row, or on the open row's line again. */
  onSelect: (row: ActivityStop) => void
  /** The keyboard moved to a row. */
  onMove: (row: ActivityStop) => void
  /** Read a row's step. */
  onOpen: (row: ActivityStop) => void
  step: OpenStep | null
  onReveal: (entry: ActivityEntry, keyboard: boolean) => void
  onCopy: (text: string) => void
  /** The authors' pictures, or null while they are off. */
  pictures: AuthorPictures | null
  onToggle: (eventKey: string, returnToEvent: boolean) => void
  control: { current: TimelineControl | null }
  t: Translate
  locale?: string
  loading: boolean
  loadingMore: boolean
  error: { code?: string; message?: string } | null
  failures: readonly ActivityFailure[]
  hasMore: boolean
  capped: boolean
  onLoadMore: () => void
  onRetry: () => void
  initialScrollTop: number
  onScrollOffset: (top: number) => void
  scrollRequest: number
}

function clockText(format: Intl.DateTimeFormat, time: number): string {
  const date = new Date(time * 1000)
  return Number.isFinite(date.getTime()) ? format.format(date) : ''
}

function dateTitle(date: string, today: Date, t: Translate, locale?: string): string {
  const day = new Date(`${date}T12:00:00`)
  if (!Number.isFinite(day.getTime())) return date
  const label = new Intl.DateTimeFormat(locale, {
    month: 'long', day: 'numeric', weekday: 'short',
    ...(day.getFullYear() !== today.getFullYear() && { year: 'numeric' }),
  }).format(day)
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  return date === localActivityDay(today.getTime() / 1000) ? `${t('all.today')} · ${label}`
    : date === localActivityDay(yesterday.getTime() / 1000) ? `${t('all.yesterday')} · ${label}` : label
}

function rowLabel(row: ActivityStop, repo: string, subject: string, t: Translate, locale?: string): string {
  if (row.kind === 'burst') return formatPlural(t, 'all.burstLabel', row.earlier, locale, { repo, subject })
  if (row.kind === 'batch') return formatPlural(t, 'all.batchLabel', row.repos.length, locale, { subject })
  if (row.entry.kind === 'stash') subject = t('stash.rowLabel', { selector: row.entry.stash.selector, message: subject })
  return t('all.rowLabel', { repo, subject })
}

export function ActivityTimeline({
  onCopy, pictures,
  model, entries, repositories, selectedRow, onSelect, onMove, onOpen, step, onReveal, onToggle, control, t, locale,
  loading, loadingMore, error, failures, hasMore, capped, onLoadMore, onRetry, initialScrollTop, onScrollOffset, scrollRequest,
}: ActivityTimelineProps) {
  const { rows, rowIndex, selectable } = model
  const actions = usePreviewMenu(t, onCopy)
  const layout = useMemo(() => activityLayout(rows, [...repositories.keys()]), [repositories, rows])
  const newAuthors = useMemo(() => authorChanges(rows.map(row => row.kind !== 'day' && row.entry.kind === 'commit' ? row.entry.commit.author : null)), [rows])
  const clock = useMemo(() => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }), [locale])
  const today = new Date()
  const todayKey = localActivityDay(today.getTime() / 1000)
  const dates = useMemo(() => {
    let title = ''
    return rows.map(row => {
      if (row.kind === 'day') title = dateTitle(row.date, today, t, locale)
      return title
    })
    // Only the local calendar day (not the current clock time) affects the titles.
  }, [rows, todayKey, t, locale])
  const selectedKey = rows[selectedRow]?.key
  // Clicking a disclosure moves the cursor but leaves the selected detail alone.
  const [cursor, setCursor] = useState<{ key: string; selection: string | undefined } | null>(null)
  const cursorIndex = cursor !== null && cursor.selection === selectedKey ? rowIndex.get(cursor.key) : undefined
  const focusRow = cursorIndex ?? (selectedRow >= 0 ? selectedRow : selectable[0] ?? -1)
  const focused = rows[focusRow]
  const openFocused = () => {
    if (focused === undefined || focused.kind === 'day') return
    setCursor(null)
    onOpen(focused)
  }
  const onKey = (event: TimelineKeyEvent): boolean => {
    if (focused === undefined || focused.kind === 'day') return false
    if (findAncestor(event.target, null, node => node.dataset?.zone === 'timeline') === null) return false
    if (event.key === 'o') {
      event.preventDefault()
      onReveal(focused.entry, true)
      return true
    }
    if (event.key !== ' ') return false
    event.preventDefault()
    if (focused.kind === 'single') onSelect(focused)
    else {
      const child = focused.kind === 'child' || focused.kind === 'member'
      setCursor(child ? null : { key: focused.key, selection: selectedKey })
      onToggle(focused.event, child)
    }
    return true
  }
  const keys = useMemo(() => rows.map(row => row.key), [rows])
  const navigation = useTimelineNavigation({
    control, keys, focusRow, selectedRow, selection: selectedKey, openRow: step?.row,
    readyToRestore: rows.length > 0, initialScrollTop, onScrollOffset, scrollRequest, topInset: TOP_INSET,
    unshifted: true, onKey, onOpen: openFocused, onClose: step?.onClose,
    onMove(delta) {
      if (selectable.length === 0) return
      const position = Math.max(0, selectable.indexOf(focusRow))
      const target = rows[selectable[Math.max(0, Math.min(selectable.length - 1, position + delta))]]
      if (target.kind === 'day') return
      setCursor(null)
      onMove(target)
    },
  })

  const repositoryName = (repo: string) => repositories.get(repo)?.name ?? repo
  const separator = t('all.listSeparator')
  const makeRow = (index: number) => {
    const row = rows[index]
    if (row.kind === 'day') return (
      <div className="vcs-activity-day" role="presentation">
        <span className="vcs-activity-day-title">{dates[index]}</span>
        <span className="vcs-activity-day-meta">
          {formatPlural(t, 'all.dayCommits', row.commits, locale)} · {formatPlural(t, 'all.count', row.repos, locale)}
        </span>
      </div>
    )
    const { entry } = row
    const repo = repositories.get(entry.repo)
    const name = repositoryName(entry.repo)
    const subject = entry.kind === 'stash' ? entry.stash.message || t('stash.untitled') : entry.commit.subject || t('commit.noDescription')
    const repoLabel = repo === undefined ? name : <ActivityRepositoryName repo={repo} />
    const expandable = row.kind === 'burst' || row.kind === 'batch' ? row : null
    const toggleLabel = expandable === null ? undefined : (
      expandable.kind === 'burst'
        ? formatPlural(t, expandable.expanded ? 'all.hideEarlier' : 'all.showEarlier', expandable.earlier, locale)
        : formatPlural(t, expandable.expanded ? 'all.hideRepositories' : 'all.showRepositories', expandable.repos.length, locale)
    )
    const toggle = expandable === null ? null : (
      <Tooltip label={toggleLabel} side="top" delayMs={250}>
        <button
          type="button" className="vcs-activity-toggle" tabIndex={-1}
          aria-expanded={expandable.expanded}
          aria-label={toggleLabel}
          onMouseDown={event => { if (event.button === 0) event.preventDefault() }}
          onClick={event => {
            event.stopPropagation()
            setCursor({ key: row.key, selection: selectedKey })
            findAncestor(event.currentTarget, navigation.scrollRef.current, node => node.dataset?.timelineIndex !== undefined)
              ?.focus?.({ preventScroll: true })
            onToggle(expandable.event, false)
          }}
          onDoubleClick={event => { event.stopPropagation() }}
        >
          <Chevron open={expandable.expanded} />
          {expandable.kind === 'burst' ? formatCount(expandable.earlier, locale) : formatPlural(t, 'all.count', expandable.repos.length, locale)}
        </button>
      </Tooltip>
    )
    const from = clockText(clock, row.kind === 'burst' ? row.from : entry.time)
    const to = clockText(clock, entry.time)
    const authored = (sha: string): AuthoredCommit | null => pictures && { pictures, repo: entry.repo, sha }
    const open = index === navigation.openRow
    const refs = row.kind === 'batch' && !open ? null : entry.kind === 'stash'
      ? <RefBadge reference={{ kind: 'stash', name: entry.stash.selector }} />
      : <RefBadgeList refs={entry.commit.refs} limit={ROW_REFS} separator={separator} t={t} />
    /** Which repositories the row is about. */
    const place = (
      <>
        {row.kind === 'single' || row.kind === 'burst' ? repoLabel : null}
        {toggle}
        {row.kind === 'batch' ? (
          <Tooltip label={row.repos.map(repositoryName).join(separator)} side="top" delayMs={350} onlyWhenClipped maxWidth={360}>
            <span className="vcs-activity-names">{row.repos.map(repositoryName).join(separator)}</span>
          </Tooltip>
        ) : null}
      </>
    )
    return (
      <div
        className="vcs-timeline-row vcs-activity-row" data-kind={row.kind} role="button"
        data-timeline-index={index} tabIndex={index === focusRow ? 0 : -1}
        aria-current={index === selectedRow || undefined} aria-expanded={expandable?.expanded}
        aria-label={rowLabel(row, name, subject, t, locale)}
        {...(entry.kind === 'commit' && row.kind !== 'batch' && actions.handlers(entry.commit, () => onReveal(entry, true)))}
        onClick={event => {
          event.currentTarget.focus({ preventScroll: true })
          // The second click of a double click reveals the repository.
          if (event.detail > 1) return
          setCursor(null)
          onSelect(row)
        }}
        onDoubleClick={() => { onReveal(entry, false) }}
      >
        <RowLine stat={open ? <RevisionStat facts={step!.facts} t={t} locale={locale} /> : null} aside={open ? undefined : (
          <>
            {refs}
            {place}
            {entry.kind === 'commit' && newAuthors.has(index) ? <AuthorAvatar name={entry.commit.author} commit={authored(entry.commit.sha)} /> : null}
            {row.kind === 'batch' ? null : (
              <Tooltip label={formatDateTime(entry.time * 1_000, locale)} side="top" delayMs={350}>
                <span className="vcs-timeline-time">{from === to ? to : `${from}–${to}`}</span>
              </Tooltip>
            )}
          </>
        )}>
          <Tooltip label={row.kind === 'member' ? undefined : subject} side="right" delayMs={450} onlyWhenClipped maxWidth={380}>
            <span className="vcs-timeline-title">
              {row.kind === 'member' ? repoLabel : subject}
            </span>
          </Tooltip>
        </RowLine>
        {open ? (
          <span className="vcs-timeline-meta">
            {place}
            {refs}
            {entry.kind === 'commit' ? (
              <>
                {/* Like the toggle, it stays out of the tab order; the row's menu copies the id from the keyboard. */}
                <CopyIdButton kind="commit" id={entry.commit.sha} tabIndex={-1} t={t} />
                <AuthorName name={entry.commit.author} commit={authored(entry.commit.sha)} />
              </>
            ) : <span className="vcs-timeline-author">{entry.stash.branch ?? t('stash.detached')}</span>}
            <RowTime exact ms={entry.kind === 'commit' ? entry.commit.authorTime : entry.stash.time * 1_000} now={today.getTime()} locale={locale} />
            <StepNotes facts={step!.facts} />
          </span>
        ) : null}
      </div>
    )
  }

  const first = navigation.visibleFirst
  // The open row takes the top of the view while its step is read.
  const sticky = rows[first] !== undefined && rows[first].kind !== 'day' && first !== navigation.openRow ? dates[first] : null
  const failedNames = failures.slice(0, 5).map(({ repo }) => repositoryName(repo)).join(separator)
  const moreFailures = failures.length > 5 ? ` ${formatPlural(t, 'all.more', failures.length - 5, locale)}` : ''

  return (
    <div className="vcs-timeline" data-scope="all">
      {actions.menu}
      {failures.length === 0 ? null : (
        <div className="vcs-timeline-note vcs-activity-failures" role="status">
          <span>{formatPlural(t, 'all.failed', failures.length, locale, { names: failedNames + moreFailures })}</span>
          <Button onClick={onRetry}>{t('error.retry')}</Button>
        </div>
      )}
      <div className="vcs-timeline-viewport">
        <div
          className="vcs-timeline-scroll" ref={navigation.scrollRef} role="region" aria-label={t('all.title')}
          tabIndex={-1} data-zone="timeline" onScroll={navigation.onScroll} onKeyDown={navigation.onKeyDown}
        >
          <TimelineRows navigation={navigation} keys={keys} renderRow={makeRow} step={step}
            layout={layout} gutter={ACTIVITY_GUTTER} selectedRow={selectedRow} highlightStash />
          {loading && rows.length === 0 ? (
            <TimelineSkeleton rows={Math.max(1, Math.ceil(navigation.viewport / ROW_HEIGHT))}
              rowHeight={ROW_HEIGHT} gutter={ACTIVITY_GUTTER} label={t('all.loading')} />
          ) : null}
          {loadingMore ? <TimelineSkeleton rows={3} rowHeight={ROW_HEIGHT} gutter={ACTIVITY_GUTTER} /> : null}
          {hasMore || capped ? (
            <div className="vcs-timeline-end" style={{ paddingLeft: ACTIVITY_GUTTER + 8 }}>
              {capped ? <span className="vcs-note">{formatPlural(t, 'all.capped', entries.length, locale)}</span>
                : !hasMore ? null : (
                  <button type="button" className="vcs-load-more" aria-disabled={loadingMore || loading || undefined}
                    onClick={() => { if (!loadingMore && !loading) onLoadMore() }}>
                    {loadingMore ? t('history.loadingMore') : t('history.loadMore')}
                  </button>
                )}
            </div>
          ) : null}
          {!loading && error !== null ? (
            <div className="vcs-timeline-note">
              <span>{t('history.error')} {errorMessage(t, error)}</span>
              <Button onClick={onRetry}>{t('error.retry')}</Button>
            </div>
          ) : null}
          {!loading && error === null && rows.length === 0 ? <div className="vcs-timeline-note">{t('all.empty')}</div> : null}
        </div>
        {sticky === null ? null : (
          <div className="vcs-activity-day-sticky" aria-hidden="true" style={{ paddingLeft: ACTIVITY_GUTTER + 8 }}>{sticky}</div>
        )}
      </div>
    </div>
  )
}

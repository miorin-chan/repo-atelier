/**
 * The timeline: checked worktree rows, loaded commits, and the lane
 * graph overlaid.
 *
 * A backend with separate working trees contributes virtual rows; a backend whose
 * working copy is a commit contributes only its commits, one of which is `@`.
 * The graph and the rows share one scrollport and one row height, so lanes
 * never drift from their rows. The selected row opens its step in place, and
 * the lanes run on beside it. Only the visible window is rendered; the graph
 * receives the same window bounds. Rows are two lines: the title gets the full
 * width, and refs, id, author, and time share the second line. The open row is
 * its revision's heading: its refs open their menus, and its id copies itself.
 */

import { useMemo } from 'react'
import type { ButtonHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { Translate } from '../translate.js'
import type { StashEntry } from '../../core/stash-types.js'
import { graphWidth } from './Graph.jsx'
import type { GraphLayout } from './layout.js'
import { DEFAULT_ROW_HEIGHT } from './layout.js'
import { hasSeveralAuthors } from './commits.js'
import { worktreeSummary } from './timeline-model.js'
import type { TimelineRow, WorktreeStatus } from './timeline-model.js'
import { errorMessage, formatCommitTime, formatCount, formatDateTime, formatPlural, shortChangeId, shortSha } from '../format.js'
import { Tooltip } from '../primitives.js'
import { anchorMenuPoint, findAncestor, hasClass, isContextMenuKey } from '../keys.js'
import type { ElementLike } from '../keys.js'
import { ChangeActionsButton, CopyIdButton, LineStat, RefBadge, RefBadgeList, UntrackedStat, WorkingCopyBadge } from '../ui.jsx'
import type { RefActivation, RefBadgeProps, RefView } from '../ui.jsx'
import { Bar, TimelineSkeleton } from '../skeleton.jsx'
import { RevisionStat, RowTitle, TimelineRows } from './TimelineRows.jsx'
import type { OpenStep } from './TimelineRows.jsx'
import { useTimelineNavigation } from './useTimelineNavigation.js'
import type { TimelineControl } from './useTimelineNavigation.js'

/** Fixed row height in CSS pixels. */
export const ROW_HEIGHT = DEFAULT_ROW_HEIGHT
/** Ref badges shown on a row before the rest are left to the detail. */
const ROW_REFS = 3

/** The status fields a working-copy row reads. */
export interface TimelineStatus extends WorktreeStatus {
  workingCopy?: {
    commitId?: string
    summary?: { changed: number; added: number; deleted: number }
  }
}

/** One checked working tree shown as a timeline row. */
export interface TimelineWorktree {
  id: string
  path: string
  name?: string
  head: string | null
  label: string
  refLabel: string | null
  status: TimelineStatus | null
  statusState: string
  /** The checkout is visible before the first explicit status read. */
  pendingLabel?: string
}

/** One working copy attached to a commit row. */
export interface TimelineWorkingCopy {
  path: string
  label: string
  statusState: string
  status?: TimelineStatus | null
}

/** The commit fields the timeline rows read. */
export interface TimelineCommit {
  sha: string
  changeId?: string | null
  subject: string
  author: string
  authorTime: number
  refs: readonly RefView[]
  workingCopies?: readonly TimelineWorkingCopy[]
}

/** One pointer position a menu opens at. */
export interface ActionPoint {
  clientX: number
  clientY: number
}

/** Open the ref actions menu for one ref badge. */
export type RefActionsHandler = (reference: RefView & { sha: string }, event: RefActivation, anchor: ElementLike | null) => void

/** Open the commit actions menu for one commit row. */
export type CommitActionsHandler = (commit: TimelineCommit, point: ActionPoint, anchor: Element | null) => void
export type StashActionsHandler = (stash: StashEntry, point: ActionPoint, anchor: Element | null) => void

/** One row's mouse and keyboard routes into the same context menu. */
function rowActions(open: (point: ActionPoint, anchor: HTMLButtonElement) => void) {
  return {
    onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      open(event, event.currentTarget)
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (!isContextMenuKey(event)) return
      event.preventDefault()
      open(anchorMenuPoint(event.currentTarget), event.currentTarget)
    },
  }
}

/**
 * The open row's second line, beside the row's button instead of inside it, so
 * that its badges and its id can be buttons themselves. The rest of the line
 * still acts as the row.
 */
function OpenRowMeta({ onPress, onMenu, children }: {
  onPress: (event: ReactMouseEvent, row: HTMLButtonElement | null) => void
  onMenu?: ((point: ActionPoint, row: HTMLButtonElement) => void) | undefined
  children: ReactNode
}) {
  const rowOf = (event: ReactMouseEvent) => event.currentTarget.previousElementSibling as HTMLButtonElement
  return (
    <div
      className="vcs-timeline-meta vcs-timeline-meta-open"
      onClick={event => {
        if (findAncestor(event.target, event.currentTarget, node => node.tagName === 'BUTTON') === null) onPress(event, rowOf(event))
      }}
      onContextMenu={onMenu === undefined ? undefined : event => {
        if (event.defaultPrevented) return
        event.preventDefault()
        onMenu(event, rowOf(event))
      }}
    >
      {children}
    </div>
  )
}

/** The badge context menu event; `RefActivation` omits the element it came from. */
interface RefMenuEvent extends RefActivation {
  currentTarget: Element | null
}

/** The timeline's props. */
export interface TimelineProps {
  rows: readonly TimelineRow<TimelineCommit>[]
  layout: GraphLayout
  worktrees?: readonly TimelineWorktree[]
  selectedRow: number
  /** The selected node; the view follows it when it changes. */
  selection: string | null
  onSelectRow: (index: number) => void
  onMove: (delta: number) => void
  /** Read the selected row's step. */
  onOpen: () => void
  step?: OpenStep | null
  onRefActions?: RefActionsHandler | undefined
  onCommitActions?: CommitActionsHandler | undefined
  onChangeActions?: CommitActionsHandler | undefined
  onStashActions?: StashActionsHandler | undefined
  /** Whether remote Jujutsu bookmarks have a menu. */
  remoteBookmarks?: boolean
  control?: { current: TimelineControl | null } | undefined
  t: Translate
  locale?: string
  loading: boolean
  loadingMore: boolean
  error: { code?: string; message?: string } | null
  hasMore: boolean
  canLoadMore?: boolean
  truncated: boolean
  stashesTruncated: boolean
  onLoadMore: () => void
  onRetry: () => void
  initialScrollTop?: number
  onScrollOffset?: (top: number) => void
}

/** The lines a working tree changed. */
function WorktreeStat({ status, t, locale }: { status: TimelineStatus | null; t: Translate; locale?: string }) {
  if (status === null) return null
  const summary = worktreeSummary(status)
  if (summary.changed === 0) return null
  return (
    <span className="vcs-timeline-stat">
      <UntrackedStat added={summary.untrackedAdded} t={t} locale={locale} />
      <LineStat added={summary.added} deleted={summary.deleted} locale={locale} />
    </span>
  )
}

/** The working-tree row's second line. */
function WorktreeMeta({ status, statusState, t, locale }: { status: TimelineStatus | null; statusState: string; t: Translate; locale?: string }) {
  if (status === null) {
    if (statusState === 'error') return <span className="vcs-timeline-error">{t('changes.error')}</span>
    return (
      <span className="vcs-skeleton vcs-timeline-meta-skeleton" role="status" aria-busy="true">
        <span className="vcs-sr-only">{t('changes.loading')}</span>
        <Bar width="96px" />
      </span>
    )
  }
  const summary = worktreeSummary(status)
  if (summary.changed === 0) return <span>{t('changes.clean')}</span>
  return <span className="vcs-worktree-change-count">{formatPlural(t, 'timeline.changes', summary.changed, locale)}</span>
}

/** Render the timeline. */
export function Timeline({
  rows: timelineRows, layout, worktrees = [], selectedRow, selection, onSelectRow, onMove, onOpen, step = null,
  onRefActions, onCommitActions, onChangeActions, onStashActions, remoteBookmarks = false, control, t, locale,
  loading, loadingMore, error, hasMore, truncated, stashesTruncated, onLoadMore, onRetry,
  initialScrollTop = 0, onScrollOffset, canLoadMore = true,
}: TimelineProps) {
  const commits = useMemo(() => timelineRows.flatMap(row => row.kind === 'commit' ? [row.commit] : []), [timelineRows])
  const rowCount = timelineRows.length
  const gutter = graphWidth(layout)
  const showAuthor = useMemo(() => hasSeveralAuthors(commits), [commits])
  const focusRow = rowCount === 0 ? -1 : Math.min(rowCount - 1, selectedRow >= 0 ? selectedRow : 0)
  const keys = useMemo(() => timelineRows.map(row => row.node), [timelineRows])
  const navigation = useTimelineNavigation({
    keys, focusRow, selectedRow, selection, openRow: step?.row, readyToRestore: commits.length > 0, initialScrollTop, onScrollOffset,
    onMove, onOpen, onClose: step?.onClose, control,
  })
  const { scrollRef, viewport, onScroll, onKeyDown } = navigation
  const now = Date.now()

  const renderRow = (index: number) => {
    const row = timelineRows[index]
    const open = index === navigation.openRow
    const press = (event: ReactMouseEvent, element: HTMLButtonElement | null) => {
      element?.focus?.({ preventScroll: true })
      // A double click opens a row; it does not close it again.
      if (event.detail > 1) return
      onSelectRow(index)
    }
    /** The second line: inside the row's button, or beside it while the row is open. */
    const placeMeta = (content: ReactNode, onMenu?: (point: ActionPoint, element: HTMLButtonElement) => void) => (open
      ? { inside: null, beside: <OpenRowMeta onPress={press} onMenu={onMenu}>{content}</OpenRowMeta> }
      : { inside: <span className="vcs-timeline-meta">{content}</span>, beside: null })
    const common: ButtonHTMLAttributes<HTMLButtonElement> & { 'data-timeline-index': number } = {
      type: 'button',
      'data-timeline-index': index,
      'aria-current': index === selectedRow ? 'true' : undefined,
      'aria-expanded': open,
      tabIndex: index === focusRow ? 0 : -1,
      onClick: event => { press(event, event.currentTarget) },
    }
    if (row.kind === 'worktree') {
      const worktree = worktrees[index]
      const { status: treeStatus, statusState } = worktree
      const clean = treeStatus !== null && (treeStatus.total ?? 0) === 0
      return (
        <Tooltip label={worktree.path} side="right" delayMs={450} maxWidth={400}>
          <button className="vcs-timeline-row vcs-worktree-row" data-clean={clean ? 'true' : undefined} {...common}>
            <RowTitle stat={<WorktreeStat status={treeStatus} t={t} locale={locale} />}>
              <span className="vcs-timeline-title">{worktree.label}</span>
            </RowTitle>
            <span className="vcs-timeline-meta">
              {worktree.refLabel === null ? null : <span className="vcs-worktree-ref">{worktree.refLabel}</span>}
              {treeStatus === null && worktree.pendingLabel !== undefined ? <span>{worktree.pendingLabel}</span>
                : <WorktreeMeta status={treeStatus} statusState={statusState} t={t} locale={locale} />}
            </span>
          </button>
        </Tooltip>
      )
    }
    if (row.kind === 'stash') {
      const { stash } = row
      const message = stash.message || t('stash.untitled')
      const openMenu = onStashActions === undefined
        ? undefined : (point: ActionPoint, anchor: HTMLElement) => { onStashActions(stash, point, anchor) }
      const meta = placeMeta(
        <>
          <RefBadge reference={{ kind: 'stash', name: stash.selector }} onRefActivate={!open || openMenu === undefined
            ? undefined
            : (_, event, element) => {
              event.preventDefault()
              openMenu(event, element)
            }} />
          <span className="vcs-timeline-author">{stash.branch ?? t('stash.detached')}</span>
          <Tooltip label={formatDateTime(stash.time * 1_000, locale)} side="top" delayMs={350}>
            <span className="vcs-timeline-time">{formatCommitTime(stash.time * 1_000, now, locale)}</span>
          </Tooltip>
        </>,
        openMenu,
      )
      return (
        <>
          <button
            className="vcs-timeline-row vcs-stash-row"
            aria-label={t('stash.rowLabel', { selector: stash.selector, message })}
            aria-haspopup={openMenu === undefined ? undefined : 'menu'}
            {...common}
            {...(openMenu === undefined ? {} : rowActions(openMenu))}
          >
            <RowTitle stat={open ? <RevisionStat stat={step!.stat} t={t} locale={locale} /> : null}>
              <Tooltip label={message} side="right" delayMs={450} onlyWhenClipped maxWidth={380}>
                <span className="vcs-timeline-title">{message}</span>
              </Tooltip>
            </RowTitle>
            {meta.inside}
          </button>
          {meta.beside}
        </>
      )
    }
    const commit = row.commit
    const copies = commit.workingCopies ?? []
    const copyLabels = copies.map(copy => copy.label)
    const observed = copies.find(copy => copy.statusState !== 'error' && copy.status?.workingCopy?.commitId === commit.sha)
    const workingSummary = observed?.status?.workingCopy?.summary
    const id = commit.changeId ? { kind: 'change' as const, id: commit.changeId } : { kind: 'commit' as const, id: commit.sha }
    const shortId = id.kind === 'change' ? shortChangeId(id.id) : shortSha(id.id)
    const subject = commit.subject === '' ? t('commit.noDescription') : commit.subject
    const changeActions = commit.changeId ? onChangeActions : undefined
    const openActions = changeActions ?? onCommitActions
    const openMenu = openActions === undefined
      ? undefined : (point: ActionPoint, anchor: HTMLElement) => { openActions(commit, point, anchor) }
    const refMenu: Pick<RefBadgeProps, 'onRefActivate' | 'onRefContextMenu'> = onRefActions === undefined ? {} : open
      ? { onRefActivate: (target, event, element) => { onRefActions({ ...target, sha: commit.sha }, event, element) } }
      : {
          onRefContextMenu: (target, event) => {
            // The badge hands back the cancellation face of the React
            // event; the menu anchor still needs the element it fired on.
            const menuEvent = event as RefMenuEvent
            onRefActions(
              { ...target, sha: commit.sha },
              event,
              findAncestor(menuEvent.currentTarget, scrollRef.current, (node: unknown) => hasClass(node, 'vcs-timeline-row'))
                ?? menuEvent.currentTarget,
            )
          },
        }
    const meta = placeMeta(
      <>
        <WorkingCopyBadge labels={copyLabels} title={t('timeline.workingCopy')} />
        <RefBadgeList refs={commit.refs} limit={ROW_REFS} remoteBookmarks={remoteBookmarks} t={t} {...refMenu} />
        {open ? <CopyIdButton {...id} t={t} /> : (
          <Tooltip label={commit.sha} side="top" delayMs={300}>
            <code className="vcs-timeline-sha">{shortId}</code>
          </Tooltip>
        )}
        {workingSummary !== undefined && workingSummary.changed > 0 ? (
          <span>{formatPlural(t, 'timeline.changes', workingSummary.changed, locale)}</span>
        ) : null}
        {copies.some(copy => copy.statusState === 'error') ? <span className="vcs-timeline-error">{t('changes.error')}</span> : null}
        {showAuthor ? <span className="vcs-timeline-author">{commit.author}</span> : null}
        <Tooltip label={formatDateTime(commit.authorTime, locale)} side="top" delayMs={350}>
          <span className="vcs-timeline-time">{formatCommitTime(commit.authorTime, now, locale)}</span>
        </Tooltip>
      </>,
      openMenu,
    )
    return (
      <>
        <Tooltip
          label={[copyLabels.join(', '), commit.changeId ?? shortSha(commit.sha), subject].filter(Boolean).join('  ')}
          side="right"
          delayMs={450}
          maxWidth={400}
        >
          <button
            className={`vcs-timeline-row${copies.length > 0 ? ' vcs-working-copy-row' : ''}`}
            {...common}
            {...(openMenu === undefined ? {} : rowActions(openMenu))}
          >
            <RowTitle stat={open && step!.stat !== null ? <RevisionStat stat={step!.stat} t={t} locale={locale} />
              : workingSummary === undefined ? null : (
                <span className="vcs-timeline-stat">
                  <LineStat added={workingSummary.added} deleted={workingSummary.deleted} locale={locale} />
                </span>
              )}
            >
              <span className="vcs-timeline-title">{subject}</span>
            </RowTitle>
            {meta.inside}
          </button>
        </Tooltip>
        {meta.beside}
        {changeActions === undefined ? null : (
          <div className="vcs-timeline-row-end">
            <ChangeActionsButton label={t('change.actions', { id: shortId })} tabIndex={index === focusRow ? 0 : -1}
              open={(point, element) => changeActions(commit, point, element)} />
          </div>
        )}
      </>
    )
  }

  return (
    <div className="vcs-timeline">
      <div className="vcs-timeline-viewport">
        <div
          ref={scrollRef}
          className="vcs-timeline-scroll"
          role="region"
          aria-label={t('timeline.label')}
          tabIndex={-1}
          data-zone="timeline"
          onKeyDown={onKeyDown}
          onScroll={onScroll}
        >
          <TimelineRows navigation={navigation} keys={keys} renderRow={renderRow} step={step}
            layout={layout} gutter={gutter} selectedRow={selectedRow} />
          {loading && commits.length === 0 ? (
            <TimelineSkeleton
              rows={Math.max(1, Math.ceil(viewport / ROW_HEIGHT) - rowCount)}
              rowHeight={ROW_HEIGHT}
              gutter={gutter}
              label={t('history.loading')}
            />
          ) : null}
          {loadingMore ? <TimelineSkeleton rows={3} rowHeight={ROW_HEIGHT} gutter={gutter} /> : null}
          {/* The list ends with its own count and the way to read further. */}
          {commits.length === 0 && !stashesTruncated ? null : (
            <div className="vcs-timeline-end" style={{ paddingLeft: `${gutter + 8}px` }}>
              <span className="vcs-timeline-count">
                {t('history.count', { count: `${formatCount(commits.length, locale)}${hasMore ? '+' : ''}` })}
              </span>
              {truncated ? <span className="vcs-note">{formatPlural(t, 'history.truncated', commits.length, locale)}</span> : null}
              {stashesTruncated ? <span className="vcs-note">{t('stash.listTruncated')}</span> : null}
              {hasMore ? (
                <button
                  type="button"
                  className="vcs-load-more"
                  aria-disabled={loadingMore || !canLoadMore ? 'true' : undefined}
                  onClick={() => { if (!loadingMore && canLoadMore) onLoadMore() }}
                >
                  {loadingMore ? t('history.loadingMore') : t('history.loadMore')}
                </button>
              ) : null}
            </div>
          )}
          {!loading && error !== null ? (
            <div className="vcs-timeline-note">
              <span>{t('history.error')} {errorMessage(t, error)}</span>
              <button type="button" className="vcs-button" onClick={onRetry}>{t('error.retry')}</button>
            </div>
          ) : null}
          {!loading && error === null && commits.length === 0 ? (
            <div className="vcs-timeline-note"><span>{t('history.empty')}</span></div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

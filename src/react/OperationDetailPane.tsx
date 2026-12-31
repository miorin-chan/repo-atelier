import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type { OperationCommit, OperationDetail } from '../core/operations.js'
import { ApiError, type Api } from './api.js'
import { ColumnHeader } from './ColumnHeader.jsx'
import { formatDateTime, shortChangeId, shortSha } from './format.js'
import { Graph, graphWidth } from './history/Graph.jsx'
import { buildGraph, TWO_LINE_ROW_HEIGHT } from './history/layout.js'
import { isRootOperation, selectionOf, viewLabel, viewsFor, type OperationFocus } from './OperationActions.jsx'
import { OperationPageEnd, PAGE_SIZE, useOperationPages } from './OperationPages.jsx'
import { Tooltip } from './primitives.js'
import type { RecoveryRequest } from './RecoveryDialog.jsx'
import type { Translate } from './translate.js'
import { usePreviewMenu } from './usePreviewMenu.jsx'
import { Button, ChangeActionsButton, Chevron, IconButton, LockIcon, OpenRepositoryIcon, PlusIcon } from './ui.jsx'

interface Props {
  api: Api
  repo: string
  focus: OperationFocus
  writable: boolean
  t: Translate
  locale?: string
  onView: (focus: OperationFocus) => void
  onActions: (point: { clientX: number; clientY: number }, element: HTMLButtonElement) => void
  onBack: () => void
  onLocate: (sha: string) => void
  onCopy: (text: string) => void
  onRecover: (request: RecoveryRequest, element: HTMLElement) => void
}

/** Keep the graph separate from mixed before/after revisions returned alongside a diff. */
function CommitRows({ commits, focus, onCopy, onLocate, onRecover, writable, t }: Props & { commits: OperationCommit[] }) {
  const { entry, view } = focus
  const preview = view === 'before' || view === 'after'
  const layout = useMemo(() => preview ? buildGraph(commits.map(commit => ({ ...commit, refs: [] }))) : null, [preview, commits])
  const width = layout ? graphWidth(layout) : 0
  const actions = usePreviewMenu(t, onCopy)
  return (
    <div className="vcs-operation-commits">
      {actions.menu}
      {layout && <Graph layout={layout} first={0} last={commits.length} width={width} rowHeight={TWO_LINE_ROW_HEIGHT} />}
      {commits.map(commit => {
        const { sha, subject, changeId, names, workingCopy, conflict } = commit
        const canBookmark = writable && entry.kind === 'jj' && preview && !/^0+$/u.test(sha)
        return (
          <div key={sha} className="vcs-operation-commit" data-sha={sha}
            tabIndex={-1} {...actions.handlers(commit, () => onLocate(sha))}
            style={{ height: TWO_LINE_ROW_HEIGHT, paddingLeft: width + 8 }}>
            <div className="vcs-operation-summary">
              <Tooltip label={subject} onlyWhenClipped maxWidth={420}>
                <span className="vcs-timeline-title">{subject || shortSha(sha)}</span>
              </Tooltip>
              <span className="vcs-timeline-meta">
                {workingCopy && <span className="vcs-working-badge">@</span>}
                {conflict && <span className="vcs-timeline-error">{t('status.conflict')}</span>}
                <Tooltip label={`${t('commit.copySha')} · ${sha}`} maxWidth={380}>
                  <button type="button" className="vcs-timeline-sha" aria-label={`${t('commit.copySha')} ${sha}`}
                    onClick={() => onCopy(sha)}>{shortSha(sha)}</button>
                </Tooltip>
                {changeId && <span className="vcs-timeline-sha">{shortChangeId(changeId)}</span>}
                {names?.length ? <Tooltip label={names.join(' · ')} onlyWhenClipped>
                  <span>{names.join(' · ')}</span>
                </Tooltip> : null}
              </span>
            </div>
            {canBookmark && <Tooltip label={t('recovery.bookmark')}>
              <button type="button" className="vcs-icon-button" data-recovery="bookmark" data-side={view}
                aria-label={`${t('recovery.bookmark')} · ${shortSha(sha)}`}
                onClick={event => onRecover({
                  description: entry.description,
                  query: { ...selectionOf(focus), action: 'bookmark', sha, side: view, name: '' },
                }, event.currentTarget)}><PlusIcon /></button>
            </Tooltip>}
            <IconButton className="vcs-operation-locate" label={`${t('operations.locate')} · ${shortSha(sha)}`}
              onClick={() => onLocate(sha)}><OpenRepositoryIcon /></IconButton>
          </div>
        )
      })}
    </div>
  )
}

function Contents(props: Props) {
  const { api, repo, focus, t, onCopy } = props
  const { entry, view } = focus
  const read = useCallback(async (previous: OperationDetail | null, signal: AbortSignal) => {
    const page = await api.operationDetail(repo, {
      ...selectionOf(focus), view, skip: previous?.next ?? 0, limit: PAGE_SIZE,
    }, signal)
    // The current operation can advance between two pages of a comparison.
    if (previous && (page.from !== previous.from || page.to !== previous.to)) {
      throw new ApiError('ref-stale', 'The comparison changed while loading the next page.', 409)
    }
    return previous ? { ...page, commits: [...previous.commits, ...page.commits] } : page
  }, [api, repo, focus, view])
  const pages = useOperationPages(read)
  const { page } = pages
  const preview = view === 'before' || view === 'after'
  const unknown = view === 'diff' && entry.kind === 'git' && !entry.before
  const identity = (id: string) => {
    const label = entry.kind === 'git' ? t('commit.copySha') : t('operations.copyId')
    return (
      <Tooltip label={`${label} · ${id}`} maxWidth={420}>
        <button type="button" className="vcs-timeline-sha" aria-label={`${label} ${id}`}
          onClick={() => onCopy(id)}>{id.slice(0, entry.kind === 'git' ? 7 : 12)}</button>
      </Tooltip>
    )
  }
  return (
    <>
      {page && <>
        <div className="vcs-operation-range">
          {preview && <><LockIcon />{t('operations.preview')}</>}
          {page.from && <>{identity(page.from)} →</>}
          {identity(page.to)}
        </div>
        {page.commits.length > 0 && <CommitRows {...props} commits={page.commits} />}
        {preview && !page.commits.length && <p className="vcs-note">{t('history.empty')}</p>}
        {page.diff ? <pre className="vcs-operation-diff" tabIndex={0}>{page.diff}</pre>
          : !preview && <p className="vcs-note">{unknown ? t('operations.unknown') : t('diff.unchanged')}</p>}
      </>}
      <OperationPageEnd {...pages} t={t} />
    </>
  )
}

export function OperationDetailPane(props: Props) {
  const { focus, t, locale, onView, onBack, onActions } = props
  const { entry, view, parent } = focus
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0
  }, [entry, view, parent])
  const merge = entry.kind === 'jj' && entry.parents.length > 1
  const requiresParent = merge && !parent && view !== 'after' && view !== 'compareAfter'
  const before = view === 'before' || view === 'compareBefore'
  const compare = before ? 'compareBefore' : 'compareAfter'
  const side = before ? 'before' : 'after'
  return (
    <section className="vcs-column vcs-operation-detail" data-flex="" data-view={view} tabIndex={-1}
      aria-label={viewLabel(view, t)}>
      <ColumnHeader column="operation" subject={<>
        <IconButton className="vcs-operation-back" label={t('operations.back')} onClick={onBack}><Chevron /></IconButton>
        <span className="vcs-column-title">{entry.selector ?? entry.id.slice(0, 12)}</span>
      </>} layout={<ChangeActionsButton label={t('operations.actions')} open={onActions} />}
      tools={{ start: viewsFor(entry).map(option => (
        <Button key={option} variant="ghost" data-view={option} aria-pressed={option === view || (view === compare && option === side)}
          onClick={() => onView({ ...focus, view: option })}>{viewLabel(option, t)}</Button>
      )) }} />
      <div className="vcs-operation-body" ref={body}>
        <div className="vcs-operation-description">
          {isRootOperation(entry) ? <bdi>{t('operations.root')}</bdi> : <>
            <bdi>{entry.description}</bdi>
            <div className="vcs-dim">{[entry.user, formatDateTime(entry.time * 1000, locale),
              entry.kind === 'git' ? entry.ref : entry.workspace, entry.kind === 'jj' && entry.snapshot && t('operations.snapshot')]
              .filter(Boolean).join(' · ')}</div>
          </>}
          {merge && <div className="vcs-operation-parents">
            {t('operations.parent')}
            {entry.parents.map(id => (
              <Tooltip key={id} label={id} maxWidth={420}>
                <Button data-parent={id} aria-pressed={parent === id} onClick={() => onView({ ...focus, parent: id })}>
                  {id.slice(0, 12)}
                </Button>
              </Tooltip>
            ))}
          </div>}
          {view !== 'diff' && !requiresParent && (
            <Button className="vcs-operation-compare" data-view={compare} aria-pressed={view === compare}
              onClick={() => onView({ ...focus, view: view === compare ? side : compare })}>{viewLabel(compare, t)}</Button>
          )}
        </div>
        {!requiresParent && <Contents {...props} />}
      </div>
    </section>
  )
}

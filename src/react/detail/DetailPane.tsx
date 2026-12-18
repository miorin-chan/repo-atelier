/**
 * The detail of one timeline node, the same for the working tree and commits:
 * a toolbar and the change tree.
 *
 * The node decides only the toolbar metadata, the header block, and where the
 * files come from — the working-tree status, or the commit's changed files from
 * `vcs.commit`. Both become file groups (`detail.js`), and the change tree
 * turns those groups plus the expansion state into rows.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject, ReactNode } from 'react'
import type { Translate } from '../translate.js'
import type {
  Api, ApiFailure, CommitDetail, CommitNode, RepositoryCapabilities, StageHistoryEntry, StatusData,
} from '../api.js'
import type { StashDetail, StashEntry } from '../../core/stash-types.js'
import { stashSaveReason, stashSha } from '../stash.js'
import { useElementWidth } from '../useElementWidth.js'
import { sharedRefs } from '../worktrees.js'
import { errorMessage, formatCommitTime, formatCount, formatDateTime, formatPlural, shortChangeId, shortSha } from '../format.js'
import { messageBody } from '../history/commits.js'
import { worktreeSummary } from '../history/timeline-model.js'
import {
  BranchIcon, Button, CheckIcon, CompareSplitIcon, CopyIcon, CursorInViewIcon, FoldIcon, IconButton,
  LineStat, NowrapIcon, RefBadge, StagingLayoutIcon, StashIcon, UntrackedStat, WholeFileIcon, WorkingCopyBadge, WrapIcon,
} from '../ui.jsx'
import type { RefActivation, RefView } from '../ui.jsx'
import { MetaSkeleton, TreeSkeleton } from '../skeleton.jsx'
import { isEditableTarget, unmodified } from '../keys.js'
import { hasHostTooltip, SegmentedControl, Tooltip } from '../primitives.js'
import { buildNodeRows, summarizeEntries } from './tree.js'
import type { DirRow, GroupRow, NavRow, UntrackedChild } from './tree.js'
import {
  SPLIT_MIN_WIDTH, allFileFolds, budgetFolds, commitSummary, comparisonBase, diffTargets,
  expandedFileFolds, hasUnfoldedFile, mergedWorktreeGroups, rememberLru, revisionGroups, streamSections, worktreeGroups,
} from './detail.js'
import { ChangeTree } from './ChangeTree.jsx'
import { FileView } from './FileView.jsx'
import type { FileViewControl } from './FileView.jsx'
import { parentDir, revealPath } from './browse.js'
import type { BrowseAnchor, BrowseState, FileVersion } from './browse.js'
import type { FileEntry } from './tree.js'
import { DisplayMenu } from './DisplayMenu.jsx'
import { Crumbs } from '../ColumnHeader.jsx'
import type { Crumb } from '../ColumnHeader.jsx'
import type { BulkFoldMode, ChangeStage, ChangeTreeControl, DiffFetchResult, RowExpansion } from './ChangeTree.js'
import type { DetailView, ReadingAnchor } from '../state.js'
import type { LineRange } from '../diff/context.js'

/* The arrow turns back on itself: a U-turn, not a corner with a stub. */
const STAGE_HISTORY_PATHS: Readonly<Record<'undo' | 'redo', string>> = {
  undo: 'M6.17 2.5 2.5 6.17l3.67 3.66M2.5 6.17h7.33a3.67 3.67 0 0 1 0 7.33H7',
  redo: 'M9.83 2.5 13.5 6.17l-3.67 3.66M13.5 6.17H6.17a3.67 3.67 0 0 0 0 7.33H9',
}

/** The two directions the staging history toolbar offers, in display order. */
const STAGE_HISTORY_ACTIONS: readonly ('undo' | 'redo')[] = ['undo', 'redo']

/** Props of one staging-history control. */
interface StageHistoryButtonProps {
  action: 'undo' | 'redo'
  entry: StageHistoryEntry | null | undefined
  busy: boolean
  onAction: (action: string, id: string) => Promise<boolean>
  t: Translate
  locale?: string
}

function StageHistoryButton({ action, entry, busy, onAction, t, locale }: StageHistoryButtonProps) {
  const undo = action === 'undo'
  const label = t(undo ? 'stage.undo' : 'stage.redo')
  const available = typeof entry?.id === 'string' && typeof entry.path === 'string'
  let title = t(undo ? 'stage.noUndo' : 'stage.noRedo')
  if (available) {
    const unstaged = entry.scope === 'staged'
    let operation = t(unstaged ? 'stage.unstageFile' : 'stage.stageFile')
    if (entry.lineCount === 1) operation = t(unstaged ? 'stage.unstageLine' : 'stage.stageLine')
    else if (Number.isSafeInteger(entry.lineCount)) {
      operation = t(unstaged ? 'stage.unstageSelected' : 'stage.stageSelected', { count: formatCount(entry.lineCount!, locale) })
    } else if (Number.isSafeInteger(entry.fileCount)) {
      operation = formatPlural(t, unstaged ? 'stage.unstageFiles' : 'stage.stageFiles', entry.fileCount!, locale)
    }
    const path = entry.path === '' ? t('stage.repositoryRoot') : entry.path
    const target = t(undo ? 'stage.undoTarget' : 'stage.redoTarget', { operation, path })
    title = busy ? `${t('stage.historyBusy')} ${target}` : target
  }
  return (
    <span className="vcs-stage-history-control">
      <Tooltip label={title} side="bottom" align="end" delayMs={250} maxWidth={340}>
        <button
          type="button"
          className="vcs-icon-button vcs-stage-history-button"
          data-stage-history={action}
          aria-label={label}
          aria-description={title}
          aria-disabled={busy || !available ? true : undefined}
          onClick={busy || !available ? undefined : event => {
            event.stopPropagation()
            event.currentTarget.focus({ preventScroll: true })
            void onAction(action, entry.id)
          }}
        >
          <svg className="vcs-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d={STAGE_HISTORY_PATHS[action]}
              stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"
            />
          </svg>
        </button>
      </Tooltip>
      {hasHostTooltip() ? null : <span className="vcs-stage-history-preview" aria-hidden="true">{title}</span>}
    </span>
  )
}

/** Props of the commit-id copy control. */
interface ShaButtonProps {
  sha: string
  t: Translate
}

/** Commit id with a copy action. */
function ShaButton({ sha, t }: ShaButtonProps) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return undefined
    const timer = setTimeout(() => { setCopied(false) }, 1600)
    return () => { clearTimeout(timer) }
  }, [copied])
  const copy = () => {
    if (navigator.clipboard?.writeText === undefined) return
    navigator.clipboard.writeText(sha).then(() => { setCopied(true) }).catch(() => { setCopied(false) })
  }
  return (
    <Tooltip label={t(copied ? 'status.copied' : 'commit.copySha')} side="bottom" delayMs={250}>
      <Button variant="ghost" className="vcs-sha-button" onClick={copy} aria-label={t('commit.copySha')}>
        <code>{shortSha(sha)}</code>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </Tooltip>
  )
}

type RevisionDetail = { kind: 'commit'; commit: CommitDetail } | { kind: 'stash'; stash: StashDetail }

/** The immutable files and metadata of one commit or stash. */
export interface RevisionState {
  status: 'idle' | 'loading' | 'refreshing' | 'ready' | 'error'
  detail: RevisionDetail | null
  truncated: boolean
  error: ApiFailure | null
}

/** Props of the commit header block. */
interface CommitHeaderProps {
  reading: RevisionState
  summary: CommitNode | null | undefined
  copyLabels: readonly string[]
  onSelectCommit: (sha: string) => void
  isLoaded: (sha: string) => boolean
  onRetry: () => void
  t: Translate
  locale?: string
}

function ParentLink({ sha, isLoaded, onSelectCommit, t }: Pick<CommitHeaderProps, 'isLoaded' | 'onSelectCommit' | 't'> & { sha: string }) {
  return isLoaded(sha) ? (
    <Tooltip label={t('commit.showParent', { sha: shortSha(sha) })} side="top" delayMs={250}>
      <button type="button" className="vcs-parent vcs-parent-link" onClick={() => { onSelectCommit(sha) }}>
        <code>{shortSha(sha)}</code>
      </button>
    </Tooltip>
  ) : (
    <Tooltip label={sha} side="top" delayMs={300}>
      <code className="vcs-parent">{shortSha(sha)}</code>
    </Tooltip>
  )
}

/** The commit header block: subject, people, parents, and message body. */
function CommitHeader({ reading, summary, copyLabels, onSelectCommit, isLoaded, onRetry, t, locale }: CommitHeaderProps) {
  const detail = reading.detail?.kind === 'commit' ? reading.detail.commit : null
  const subject = detail?.subject ?? summary?.subject ?? ''
  const body = messageBody(detail?.message)
  const changeId = detail?.changeId ?? summary?.changeId
  const parents = Array.isArray(detail?.parents) ? detail.parents : []
  const files = Array.isArray(detail?.files) ? detail.files : []
  return (
    <header className="vcs-node-header">
      <div className="vcs-node-heading">
        <WorkingCopyBadge labels={copyLabels} title={t('timeline.workingCopy')} />
        <h2 className="vcs-node-title">{subject === '' ? t('commit.noDescription') : subject}</h2>
      </div>
      {reading.status === 'error' ? (
        <div className="vcs-node-status">
          <span>{t('commit.error')} {errorMessage(t, reading.error)}</span>
          <Button onClick={onRetry}>{t('error.retry')}</Button>
        </div>
      ) : detail === null || detail === undefined ? (
        <MetaSkeleton label={t('commit.loading')} />
      ) : (
        <>
          <dl className="vcs-commit-meta">
            {changeId === undefined ? null : (
              <>
                <dt>{t('commit.changeId')}</dt>
                <dd><code>{changeId}</code></dd>
              </>
            )}
            <dt>{t('commit.author')}</dt>
            <dd>{detail.author} <span className="vcs-dim">{formatDateTime(detail.authorTime, locale)}</span></dd>
            {detail.committer !== undefined
              && (detail.committer !== detail.author || detail.committerTime !== detail.authorTime) ? (
                <>
                  <dt>{t('commit.committer')}</dt>
                  <dd>{detail.committer} <span className="vcs-dim">{formatDateTime(detail.committerTime, locale)}</span></dd>
                </>
              ) : null}
            <dt>{t('commit.parents')}</dt>
            <dd>
              {parents.length === 0
                ? <span className="vcs-dim">{t('commit.root')}</span>
                : parents.map(parent => <ParentLink key={parent} sha={parent} isLoaded={isLoaded} onSelectCommit={onSelectCommit} t={t} />)}
            </dd>
          </dl>
          {body === '' ? null : <pre className="vcs-commit-message">{body}</pre>}
          {files.length === 0 ? <p className="vcs-note">{t('commit.noFiles')}</p> : null}
          {reading.truncated ? <p className="vcs-note">{formatPlural(t, 'commit.filesTruncated', files.length, locale)}</p> : null}
        </>
      )}
    </header>
  )
}

/** The stash's base and what it can restore, above its read-only file tree. */
function StashHeader({ reading, entry, onSelectCommit, isLoaded, onRetry, t, locale }:
  Omit<CommitHeaderProps, 'summary' | 'copyLabels'> & { entry: StashEntry | null }) {
  const detail = reading.detail?.kind === 'stash' ? reading.detail.stash : null
  const stash = detail ?? entry
  const untracked = detail?.files.filter(file => file.untracked === true).length ?? 0
  const extras = [
    detail !== null && detail.staged > 0 ? formatPlural(t, 'stash.staged', detail.staged, locale) : '',
    untracked > 0 ? formatPlural(t, 'stash.untrackedCount', untracked, locale) : '',
  ].filter(Boolean)
  return (
    <header className="vcs-node-header">
      <h2 className="vcs-node-title">{stash?.message || t('stash.untitled')}</h2>
      {stash === null ? null : (
        <p className="vcs-stash-meta">
          <span>{t('stash.madeOn', { branch: stash.branch ?? t('stash.detached') })}</span>
          <Tooltip label={formatDateTime(stash.time * 1_000, locale)} side="top" delayMs={350}>
            <time dateTime={new Date(stash.time * 1_000).toISOString()}>
              {formatDateTime(stash.time * 1_000, locale)} · {formatCommitTime(stash.time * 1_000, Date.now(), locale)}
            </time>
          </Tooltip>
          <span>{t('stash.baseLink')} <ParentLink sha={stash.base} isLoaded={isLoaded} onSelectCommit={onSelectCommit} t={t} /></span>
        </p>
      )}
      {extras.length > 0 ? <p className="vcs-stash-meta">{extras.join(' · ')}</p> : null}
      {reading.status === 'error' ? (
        <div className="vcs-node-status">
          <span>{t('stash.detailError')} {errorMessage(t, reading.error)}</span>
          <Button onClick={onRetry}>{t('error.retry')}</Button>
        </div>
      ) : null}
      {detail?.files.length === 0 ? <p className="vcs-note">{t('commit.noFiles')}</p> : null}
      {reading.truncated && detail !== null
        ? <p className="vcs-note">{formatPlural(t, 'commit.filesTruncated', detail.files.length, locale)}</p> : null}
    </header>
  )
}

/** Props of the working-tree header block. */
interface WorktreeHeaderProps {
  status: StatusData | null
  statusState: DetailStatusState
  statusError: ApiFailure | null
  t: Translate
}

/** The working-tree header block: only states that replace the change tree. */
function WorktreeHeader({ status, statusState, statusError, t }: WorktreeHeaderProps) {
  if (status === null) {
    if (statusState === 'error') {
      return <header className="vcs-node-header"><p className="vcs-node-status">{t('changes.error')} {errorMessage(t, statusError)}</p></header>
    }
    // The groups and files are on their way: draw tree rows where they will land.
    return <TreeSkeleton label={t('changes.loading')} />
  }
  if ((status.total ?? 0) > 0) return null
  return (
    <header className="vcs-node-header vcs-node-empty">
      <p className="vcs-empty-title">{t('changes.clean')}</p>
      <p className="vcs-note">{t('changes.cleanHint')}</p>
    </header>
  )
}

/** Maximum commit and stash details kept across node switches. */
const DETAIL_CACHE_LIMIT = 200

export function detailCacheKey(repo: string, node: string, revision: number): string {
  return `${repo}|${node}|${revision}`
}

/** The status read state the working-tree header distinguishes. */
export type DetailStatusState = 'idle' | 'loading' | 'ready' | 'error'

/** One working-copy marker the header names. */
export interface WorkingCopyLabel {
  label: string
}

/** The checkout the worktree header names. */
export interface DetailWorktree {
  path: string
  label: string
}

/** What the detail pane can drive in the change tree from outside it. */
export interface DetailPaneControl {
  focusNav(): boolean
  restoreFocus(): boolean
  handleKeyDown(event: ReactKeyboardEvent<HTMLElement>): boolean
  isSettled(): boolean
}

/** Props of the detail pane of one node. */
export interface DetailPaneProps {
  api: Api
  repo: string
  node: string
  summary?: CommitNode | null
  stashEntry: StashEntry | null
  status: StatusData | null
  statusState: DetailStatusState
  statusError: ApiFailure | null
  dirChildren: Record<string, readonly UntrackedChild[]>
  loadingDirs: Record<string, boolean>
  dirs: Record<string, boolean>
  collapsed: Record<string, boolean>
  onToggleDir: (row: DirRow | GroupRow) => void
  folds: Record<string, boolean>
  onToggleFold: (key: string, folded: boolean) => void
  onSetFolds: (folds: Record<string, boolean>) => void
  /** Unchanged lines each file expanded, by row key. */
  context: Record<string, LineRange[]>
  onSetContext: (key: string, ranges: LineRange[]) => void
  /** Whether open files show their whole text by default. */
  wholeFile?: boolean
  /** Change that default; absent where the panel offers no whole-file reading. */
  onToggleWholeFile?: ((wholeFile: boolean) => void) | undefined
  /** Files whose own choice overrides {@link wholeFile}, by row key. */
  wholeFiles?: Record<string, boolean>
  onSetFileWhole?: (key: string, whole: boolean) => void
  split: boolean
  wrap: boolean
  onToggleSplit: (split: boolean) => void
  onToggleWrap: (wrap: boolean) => void
  /** Whether a scroll moves the cursor when it would leave the view. */
  cursorInView: boolean
  onToggleCursorInView: (cursorInView: boolean) => void
  /** Which reading the detail shows; absent where the panel offers only changes. */
  detailView?: DetailView
  /** Switch readings, with where the change view should open. */
  onSetDetailView?: (view: DetailView, changes?: { anchor: ReadingAnchor | null, folds?: Record<string, boolean> }) => void
  /** The file view's open paths and reading position. */
  browse?: BrowseState
  onBrowse?: (next: BrowseState) => void
  /** Record the file view's reading line as the scroll moves it. */
  onBrowseAnchor?: (anchor: BrowseAnchor | null) => void
  mergeStaging?: boolean
  onToggleStageLayout?: (mergeStaging: boolean, anchor: ReadingAnchor | null, folds: Record<string, boolean>) => void
  /** The crumbs of the columns folded to the left of this one. */
  crumbs?: readonly Crumb[]
  /** The host's trailing control while this is the rightmost column on show. */
  trailing?: ReactNode
  onLeaveNav: () => void
  onSelectCommit: (sha: string) => void
  isLoaded: (sha: string) => boolean
  onMissing?: () => void
  onSettled?: (hasRows: boolean) => void
  revision: number
  backgroundDiffRevision: number | undefined
  cache: Map<string, DiffFetchResult>
  detailCache?: Map<string, RevisionState> | null
  initialAnchor: ReadingAnchor | null
  onReading: (anchor: ReadingAnchor | null) => void
  control: MutableRefObject<DetailPaneControl | null>
  capabilities: RepositoryCapabilities | null
  onRefActions?: (reference: RefView, point: RefActivation, target: HTMLElement) => void
  onStashActions?: (stash: StashEntry, point: RefActivation, target: HTMLElement) => void
  onSaveStash?: (target: HTMLElement) => void
  onStage?: ChangeStage
  stageDisabled: boolean
  onStageHistory?: (action: string, id: string) => Promise<boolean>
  onInteractionChange?: (interacting: boolean) => void
  worktree?: DetailWorktree | null
  workingCopies?: readonly WorkingCopyLabel[]
  snapshotError?: ApiFailure | null
  showCurrentHead?: boolean
  toolbarStart?: ReactNode
  t: Translate
  locale?: string
}

/**
 * Render the detail of one node. The parent keys this component by node, so
 * every node starts with fresh local state.
 */
/** The anchor sink where the panel keeps no file-view position. */
const NO_ANCHOR = (): void => {}

export function DetailPane({
  api, repo, node, summary, stashEntry, status, statusState, statusError,
  dirChildren, loadingDirs, dirs, collapsed, onToggleDir,
  folds, onToggleFold, onSetFolds, context, onSetContext, split, wrap, onToggleSplit, onToggleWrap,
  cursorInView, onToggleCursorInView,
  wholeFile = false, onToggleWholeFile, wholeFiles, onSetFileWhole, mergeStaging = true, onToggleStageLayout,
  detailView = 'changes', onSetDetailView, browse, onBrowse, onBrowseAnchor,
  crumbs = [], trailing = null, onLeaveNav, onSelectCommit, isLoaded, onMissing, onSettled,
  revision, backgroundDiffRevision, cache, detailCache, initialAnchor, onReading, control, capabilities, onRefActions,
  onStashActions, onSaveStash, onStage, stageDisabled, t, locale,
  onStageHistory, onInteractionChange, worktree = null, workingCopies = [], snapshotError = null, showCurrentHead = true,
  toolbarStart,
}: DetailPaneProps) {
  const isWorktree = worktree !== null
  const selectedStash = capabilities?.stashOps === true ? stashSha(node) : null
  const canMergeStaging = isWorktree && capabilities?.staging === true
  const merged = canMergeStaging && mergeStaging
  const stageHistory = isWorktree && onStageHistory !== undefined ? status?.stageHistory : undefined
  const saveStashReason = stashSaveReason(status, stageDisabled)
  const copyLabels = workingCopies.map(copy => copy.label)
  const cacheKey = detailCacheKey(repo, node, revision)
  const [reading, setReading] = useState<RevisionState>(() => {
    if (!isWorktree && detailCache != null) {
      const cached = detailCache.get(cacheKey)
      if (cached !== undefined) return cached
    }
    return { status: 'idle', detail: null, truncated: false, error: null }
  })
  const [attempt, setAttempt] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const width = useElementWidth(rootRef)
  const treeControl = useRef<ChangeTreeControl | null>(null)
  const fileControl = useRef<FileViewControl | null>(null)
  const [revealLine, setRevealLine] = useState<{ key: string, line: number } | null>(null)

  useEffect(() => {
    if (isWorktree) return undefined
    if (attempt === 0 && detailCache != null) {
      const cached = detailCache.get(cacheKey)
      if (cached !== undefined) {
        setReading(cached)
        return undefined
      }
    }
    const controller = new AbortController()
    setReading(previous => ({ ...previous, status: previous.detail === null ? 'loading' : 'refreshing', error: null }))
    const request = selectedStash !== null
      ? api.stash(repo, selectedStash, controller.signal).then(({ stash, truncated }) => ({ detail: { kind: 'stash', stash } as const, truncated }))
      : api.commit(repo, node, controller.signal).then(({ commit, truncated }) => ({ detail: { kind: 'commit', commit } as const, truncated }))
    request.then(({ detail, truncated }) => {
      if (controller.signal.aborted) return
      const value = detail.kind === 'commit' ? detail.commit : detail.stash
      if (value === null || typeof value !== 'object') {
        setReading({ status: 'error', detail: null, truncated: false, error: null })
        return
      }
      const next: RevisionState = { status: 'ready', detail, truncated: truncated === true, error: null }
      rememberLru(detailCache, cacheKey, next, DETAIL_CACHE_LIMIT)
      setReading(next)
    }).catch((error: ApiFailure) => {
      if (error?.name === 'AbortError' || controller.signal.aborted) return
      if (error?.code === (selectedStash === null ? 'not-found' : 'stash-missing')) onMissing?.()
      setReading({ status: 'error', detail: null, truncated: false, error })
    })
    return () => { controller.abort() }
  }, [api, attempt, cacheKey, detailCache, isWorktree, node, onMissing, repo, selectedStash])

  const commit = reading.detail?.kind === 'commit' ? reading.detail.commit : null
  const stash = reading.detail?.kind === 'stash' ? reading.detail.stash : null
  const sourceGroups = useMemo(() => isWorktree ? worktreeGroups(status)
    : stash !== null ? revisionGroups('stash', stash.files) : revisionGroups('commit', commit?.files ?? []),
  [commit, isWorktree, stash, status])
  const mergedGroups = useMemo(() => canMergeStaging ? mergedWorktreeGroups(sourceGroups) : [], [canMergeStaging, sourceGroups])
  const groups = merged ? mergedGroups : sourceGroups
  // A running Host may still serve the previous status shape during a Client reload.
  const partiallyStaged = useMemo(() => {
    const staged = new Set(sourceGroups.find(group => group.id === 'staged')?.entries.map(entry => entry.path))
    const unstaged = sourceGroups.find(group => group.id === 'unstaged')?.entries ?? []
    return new Set(unstaged.filter(entry => staged.has(entry.path)).map(entry => entry.path))
  }, [sourceGroups])
  // Use the id of the files we are showing even if a snapshot is in flight.
  const rev = isWorktree ? null : (selectedStash ?? commit?.sha ?? node)
  // The expand action follows the fully expanded order, so collapsing a
  // directory never changes which other files stay folded.
  const allSections = useMemo(() => streamSections(groups, dirChildren, rev), [dirChildren, groups, rev])
  const budget = useMemo(() => budgetFolds(allSections), [allSections])
  const rowExpansion = useMemo<RowExpansion>(() => ({ collapsed, dirs }), [collapsed, dirs])
  const rows = useMemo(
    () => buildNodeRows(groups, { ...rowExpansion, dirChildren, loadingDirs }),
    [dirChildren, groups, loadingDirs, rowExpansion],
  )
  const someUnfolded = useMemo(
    () => hasUnfoldedFile(allSections, folds),
    [allSections, folds],
  )
  const splitFits = width === 0 || width >= SPLIT_MIN_WIDTH
  const showSplit = split && splitFits
  const canWhole = capabilities?.contentRead === true && onToggleWholeFile !== undefined
  // The width that turns comparisons into one column also gathers the display
  // options into one menu, where the split option says what holds it back.
  const compactTools = !splitFits
  const constrainedSplit = `${t(split ? 'diff.splitNarrowOff' : 'diff.splitNarrowOn')} ${t('diff.splitNarrow')}`
  // Both readings keep the cursor in view the same way, so both toolbars offer the switch.
  const cursorButton = (
    <IconButton
      label={t('diff.cursorInViewAria')}
      pressed={cursorInView}
      title={t(cursorInView ? 'diff.cursorInViewOff' : 'diff.cursorInViewOn')}
      onClick={() => { onToggleCursorInView(!cursorInView) }}
      className="vcs-diff-tool"
      tooltipSide="bottom"
      tooltipAlign="end"
    >
      <CursorInViewIcon inView={cursorInView} />
    </IconButton>
  )

  /** Collapse or expand one row: file folds, group and directory expansion. */
  const toggleRow = useCallback((row: NavRow, nextExpanded: boolean) => {
    if (row.kind === 'file') {
      onToggleFold(row.key, !nextExpanded)
      return
    }
    onToggleDir(row)
  }, [onToggleDir, onToggleFold])

  /** Collapse every file of the node, or expand every file the budget allows. */
  const bulkFold = useCallback((mode: BulkFoldMode) => {
    onSetFolds(mode === 'collapse' ? allFileFolds(allSections) : expandedFileFolds(allSections, budget))
  }, [allSections, budget, onSetFolds])

  const toggleAll = () => {
    const mode = someUnfolded ? 'collapse' : 'expand'
    if (treeControl.current !== null) treeControl.current.bulkFold(mode)
    else bulkFold(mode)
  }

  /** Change the whole-file default, keeping the line being read in place. */
  const toggleWholeFile = () => {
    const toggle = () => { onToggleWholeFile?.(!wholeFile) }
    if (treeControl.current !== null) treeControl.current.preserveLine(toggle)
    else toggle()
  }

  const toggleStageLayout = () => {
    const anchor = treeControl.current?.readingAnchor() ?? null
    const nextSections = streamSections(merged ? sourceGroups : mergedGroups, dirChildren, rev)
    const open = new Set(allSections.filter(section => folds[section.key] === false).map(section => section.entry.path))
    const nextFolds = { ...folds }
    for (const section of nextSections) {
      if (open.has(section.entry.path)) nextFolds[section.key] = false
    }
    let nextAnchor: ReadingAnchor | null = null
    if (anchor !== null) {
      const path = anchor.key.slice(anchor.key.indexOf('|') + 1)
      const matches = nextSections.filter(section => section.entry.path === path)
      const target = matches.find(section => section.group === 'unstaged') ?? matches[0]
      if (target !== undefined) nextAnchor = { key: target.key, offset: 0 }
      else if (path !== '') {
        const group = merged ? 'unstaged' : 'merged-dir'
        const key = anchor.key.startsWith('unstaged|') && dirs[anchor.key] === true ? anchor.key : `${group}|${path}`
        nextAnchor = { key, offset: 0 }
      }
    }
    onToggleStageLayout?.(!merged, nextAnchor, nextFolds)
  }

  // The file view reads the version the node is: the checkout on disk, a
  // stash's saved tree, or a commit's tree; its marks come from the node's changes.
  const canBrowse = capabilities?.browse === true && onSetDetailView !== undefined && browse !== undefined && onBrowse !== undefined
  const view: DetailView = canBrowse ? detailView : 'changes'
  const browseNode = isWorktree ? node : (commit?.sha ?? node)
  const version = useMemo<FileVersion>(() => (isWorktree ? { scope: 'worktree', rev: null }
    : selectedStash !== null ? { scope: 'stash', rev: selectedStash } : { scope: 'commit', rev: browseNode }), [browseNode, isWorktree, selectedStash])
  const browseChanges = useMemo<readonly FileEntry[]>(
    () => (isWorktree ? (mergedGroups[0]?.entries ?? sourceGroups.flatMap(group => group.entries)) : (sourceGroups[0]?.entries ?? [])),
    [isWorktree, mergedGroups, sourceGroups],
  )
  const browseTargets = useCallback(
    (entry: FileEntry) => (isWorktree ? diffTargets('merged', entry, null) : diffTargets(sourceGroups[0]?.id ?? 'commit', entry, rev)),
    [isWorktree, rev, sourceGroups],
  )

  const changeSource = useMemo(
    () => ({ cache, revision, worktreeRevision: isWorktree ? backgroundDiffRevision : undefined }),
    [backgroundDiffRevision, cache, isWorktree, revision],
  )

  /** Open the file view at the path and line the change view was reading. */
  const toFiles = (reading: { path: string, line: number | null } | null) => {
    if (!canBrowse) return
    let next = browse
    if (reading !== null && reading.path !== '') {
      // A file this node deleted is not in its version: the cursor lands on its directory.
      const deleted = browseChanges.find(entry => entry.path === reading.path)?.status === 'D'
      const path = deleted ? parentDir(reading.path) : reading.path
      if (path !== '') next = revealPath(browse, path, !path.endsWith('/'))
      if (!deleted && !path.endsWith('/') && reading.line !== null) {
        next = { ...next, anchor: { path, line: reading.line, version: { ...version, root: repo } } }
      }
    }
    onBrowse(next)
    onSetDetailView('files')
  }

  /** Open the change view at the file and line the file view was reading. */
  const toChanges = (reading: { path: string, line: number | null } | null) => {
    if (!canBrowse) return
    const matches = reading === null ? [] : allSections.filter(section => section.entry.path === reading.path)
    const section = matches.find(section => section.group !== 'staged') ?? matches[0]
    if (reading === null) {
      setRevealLine(null)
      onSetDetailView('changes')
    } else if (section !== undefined) {
      setRevealLine(reading.line === null ? null : { key: section.key, line: reading.line })
      onSetDetailView('changes', { anchor: { key: section.key, offset: 0 }, folds: { ...folds, [section.key]: false } })
    } else {
      // An unchanged file is not in the change view; its nearest directory there is.
      const dir = rows.filter(row => row.kind === 'dir' && reading.path.startsWith(row.path)).at(-1)
      setRevealLine(null)
      onSetDetailView('changes', { anchor: dir === undefined ? null : { key: dir.key, offset: 0 } })
    }
  }

  /** Switch readings, keeping the path and line under the cursor. */
  const switchView = () => {
    if (view === 'changes') toFiles(treeControl.current?.readingLine() ?? null)
    else toChanges(fileControl.current?.readingLine() ?? null)
  }
  // A switch by key keeps the keyboard in the detail: the new view's cursor row takes focus.
  const focusAfterSwitch = useRef(false)
  useLayoutEffect(() => {
    if (!focusAfterSwitch.current) return
    focusAfterSwitch.current = false
    if (view === 'files') fileControl.current?.focusReading()
    else treeControl.current?.focusReading()
  }, [view])

  const switchRef = useRef(switchView)
  switchRef.current = switchView
  const viewRef = useRef(view)
  viewRef.current = view
  const canBrowseRef = useRef(canBrowse)
  canBrowseRef.current = canBrowse

  /** The view key: `f`, outside text input. */
  const isViewKey = (event: ReactKeyboardEvent<HTMLElement>) => (
    canBrowseRef.current && event.key === 'f' && unmodified(event) && !event.shiftKey && !event.defaultPrevented && !isEditableTarget(event.target)
  )

  const settled = isWorktree
    ? status !== null || statusState === 'error'
    : reading.detail !== null || reading.status === 'error'

  useLayoutEffect(() => {
    control.current = {
      focusNav() {
        return viewRef.current === 'files' ? fileControl.current?.focusReading() === true : treeControl.current?.focusReading() === true
      },
      restoreFocus() {
        return viewRef.current === 'files' ? fileControl.current?.restoreFocus() === true : treeControl.current?.restoreFocus() === true
      },
      handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
        if (isViewKey(event)) {
          event.preventDefault()
          switchRef.current()
          return true
        }
        return viewRef.current === 'files'
          ? fileControl.current?.handleKeyDown(event) === true
          : treeControl.current?.handleKeyDown(event) === true
      },
      isSettled() {
        return settled
      },
    }
    return () => { control.current = null }
  }, [control, settled])

  useEffect(() => {
    if (!settled) return
    onSettled?.(rows.length > 0)
  }, [onSettled, rows.length, settled])

  const header = isWorktree
    ? <WorktreeHeader status={status} statusState={statusState} statusError={statusError} t={t} />
    : selectedStash !== null ? (
      <StashHeader reading={reading} entry={stashEntry} onSelectCommit={onSelectCommit} isLoaded={isLoaded}
        onRetry={() => { setAttempt(value => value + 1) }} t={t} locale={locale} />
    ) : (
      <CommitHeader
        reading={reading}
        summary={summary}
        copyLabels={copyLabels}
        onSelectCommit={onSelectCommit}
        isLoaded={isLoaded}
        onRetry={() => { setAttempt(value => value + 1) }}
        t={t}
        locale={locale}
      />
    )

  const before = (
    <>
      {snapshotError === null ? null : (
        <p className="vcs-note" role="alert">{t('changes.error')} {errorMessage(t, snapshotError)}</p>
      )}
      {header}
      {isWorktree && status?.truncated === true ? <p className="vcs-note">{t('changes.truncatedMany')}</p> : null}
      {isWorktree && status?.untrackedAdded === null ? <p className="vcs-note">{t('changes.untrackedLinesUnavailable')}</p> : null}
      {/* The commit's files arrive with its facts; the facts' shape already speaks for both. */}
      {!isWorktree && reading.detail === null && reading.status !== 'error' ? <TreeSkeleton /> : null}
    </>
  )

  const refs = summary?.refs ?? commit?.refs ?? []
  const displayedRefs = showCurrentHead ? refs : sharedRefs(refs)
  const mergedCounts = merged ? summarizeEntries(mergedGroups[0]?.entries ?? []) : null
  const worktreeCounts = isWorktree ? worktreeSummary(status) : null
  const summaryCounts = mergedCounts === null || worktreeCounts === null
    ? worktreeCounts
    : {
        ...worktreeCounts,
        added: mergedCounts.added,
        deleted: mergedCounts.deleted,
        changed: mergedCounts.count + (worktreeCounts.untracked - mergedCounts.untracked),
      }
  const worktreeStat = summaryCounts !== null && summaryCounts.changed > 0 ? (
    <>
      <span className="vcs-dim">{formatPlural(t, 'detail.fileCount', summaryCounts.changed, locale)}</span>
      <UntrackedStat added={summaryCounts.untrackedAdded} t={t} locale={locale} />
      <LineStat added={summaryCounts.added} deleted={summaryCounts.deleted} locale={locale} />
    </>
  ) : null
  const files = stash?.files ?? commit?.files
  const counts = files === undefined ? null : commitSummary(files)
  const revisionStat = counts === null ? null : (
    <span className="vcs-detail-stat">
      <span className="vcs-dim">{formatPlural(t, 'detail.fileCount', counts.count, locale)}</span>
      <LineStat added={counts.added} deleted={counts.deleted} locale={locale} />
    </span>
  )
  const stashSource = stashEntry ?? stash
  const commitSource = commit ?? summary ?? null
  const base = isWorktree || commitSource === null ? null : comparisonBase(commitSource, capabilities)
  const baseText = base === null
    ? null
    : base.kind === 'root'
      ? t('commit.baseRoot')
      : base.kind === 'autoMerge'
        ? t('commit.baseAutoMerge')
        : base.kind === 'merge'
          ? t('commit.baseMerge', { sha: shortSha(base.parent!) })
          : t('commit.baseParent', { sha: shortSha(base.parent!) })

  return (
    <div
      className="vcs-detail"
      ref={rootRef}
      onKeyDown={event => {
        if (!isViewKey(event)) return
        event.preventDefault()
        focusAfterSwitch.current = true
        switchView()
      }}
    >
      <div className="vcs-detail-toolbar vcs-column-head" data-column="step" data-stage-tools={stageHistory !== undefined ? '' : undefined}>
        <Crumbs crumbs={crumbs} t={t} />
        {toolbarStart}
        {isWorktree ? (
          <>
            <Tooltip label={worktree?.path} side="bottom" delayMs={350} maxWidth={400}>
              <strong className="vcs-detail-title">{worktree?.label}</strong>
            </Tooltip>
            {status?.branch?.name ? <span className="vcs-detail-branch vcs-dim"><BranchIcon /><span className="vcs-detail-branch-name">{status.branch.name}</span></span> : null}
            {worktreeStat === null ? null : <span className="vcs-detail-stat">{worktreeStat}</span>}
          </>
        ) : selectedStash !== null ? (
          <>
            {stashSource === null ? null : (
              <RefBadge reference={{ kind: 'stash', name: stashSource.selector }}
                tooltipSide="bottom"
                onRefActivate={onStashActions === undefined ? undefined : (_, event, target) => {
                  event.preventDefault()
                  event.stopPropagation()
                  onStashActions(stashSource, event, target)
                }}
              />
            )}
            {revisionStat}
            {stashSource === null ? null : <span className="vcs-detail-base vcs-dim">{t('stash.base', { sha: shortSha(stashSource.base) })}</span>}
          </>
        ) : (
          <>
            <WorkingCopyBadge labels={copyLabels} title={t('timeline.workingCopy')} tooltipSide="bottom" />
            <ShaButton sha={commit?.sha ?? summary?.sha ?? node} t={t} />
            {typeof commit?.changeId === 'string' && commit.changeId !== '' ? (
              <Tooltip label={t('commit.changeId')} side="bottom" delayMs={300}>
                <code className="vcs-detail-change">{shortChangeId(commit.changeId)}</code>
              </Tooltip>
            ) : null}
            {displayedRefs.length === 0 ? null : (
              <span className="vcs-detail-refs">
                {displayedRefs.map(reference => (
                  <RefBadge
                    key={`${reference.kind}:${reference.name}`}
                    reference={reference}
                    onRefActivate={onRefActions}
                    tooltipSide="bottom"
                  />
                ))}
              </span>
            )}
            {revisionStat}
            {baseText === null ? null : <span className="vcs-detail-base vcs-dim">{baseText}</span>}
          </>
        )}
        <span className="vcs-detail-spacer" />
        {stageHistory !== undefined ? (
          <span className="vcs-diff-tools">
            {onSaveStash === undefined ? null : (
              <IconButton
                className="vcs-diff-tool vcs-stash-save"
                label={t('stash.save')}
                title={t(saveStashReason ?? 'stash.saveHint')}
                description={saveStashReason === undefined ? undefined : t(saveStashReason)}
                ariaDisabled={saveStashReason !== undefined}
                onClick={event => { onSaveStash(event.currentTarget) }}
                tooltipSide="bottom"
                tooltipAlign="end"
                tooltipMaxWidth={320}
              >
                <StashIcon />
              </IconButton>
            )}
            {STAGE_HISTORY_ACTIONS.map(action => (
              <StageHistoryButton
                key={action}
                action={action}
                entry={stageHistory[action]}
                busy={stageDisabled}
                onAction={onStageHistory!}
                t={t}
                locale={locale}
              />
            ))}
          </span>
        ) : null}
        {canBrowse ? (
          <Tooltip label={t('detail.viewHint')} side="bottom" delayMs={250}>
            <span className="vcs-detail-view">
              <SegmentedControl<DetailView>
                id="vcs-detail-view"
                value={view}
                label={t('detail.view')}
                options={[
                  { value: 'changes', label: t('detail.viewChanges') },
                  { value: 'files', label: t('detail.viewFiles') },
                ]}
                onChange={next => { if (next !== view) switchView() }}
              />
            </span>
          </Tooltip>
        ) : null}
        {view === 'files' ? (
          <span className="vcs-diff-tools">
            <IconButton
              label={t('tree.collapseAll')}
              title={t(browse!.files.length === 0 ? 'browse.collapseNone' : 'browse.collapseHint')}
              ariaDisabled={browse!.files.length === 0}
              onClick={() => { if (browse!.files.length > 0) fileControl.current?.collapseFiles() }}
              className="vcs-diff-tool"
              tooltipSide="bottom"
              tooltipAlign="end"
            >
              <FoldIcon expanded />
            </IconButton>
            <IconButton
              label={t('diff.wrapAria')}
              pressed={wrap}
              title={wrap ? t('diff.unwrap') : t('diff.wrap')}
              onClick={() => { onToggleWrap(!wrap) }}
              className="vcs-diff-tool"
              tooltipSide="bottom"
              tooltipAlign="end"
            >
              {wrap ? <WrapIcon /> : <NowrapIcon />}
            </IconButton>
            {cursorButton}
          </span>
        ) : (
        <span className="vcs-diff-tools">
          {canMergeStaging && onToggleStageLayout !== undefined && !compactTools ? (
            <IconButton
              label={t('changes.mergeStaging')}
              title={t(merged ? 'changes.showSeparateStaging' : 'changes.showMergedStaging')}
              pressed={merged}
              onClick={toggleStageLayout}
              className="vcs-diff-tool vcs-stage-layout"
              tooltipSide="bottom"
              tooltipAlign="end"
            >
              <StagingLayoutIcon merged={merged} />
            </IconButton>
          ) : null}
          <IconButton
            label={someUnfolded ? t('tree.collapseAll') : t('tree.expandAll')}
            title={someUnfolded ? t('tree.collapseAllHint') : t('tree.expandAllHint')}
            onClick={toggleAll}
            className="vcs-diff-tool"
            tooltipSide="bottom"
            tooltipAlign="end"
          >
            <FoldIcon expanded={someUnfolded} />
          </IconButton>
          {compactTools ? (
            <DisplayMenu
              t={t}
              options={[
                ...canMergeStaging && onToggleStageLayout !== undefined
                  ? [{ id: 'staging', label: t('changes.mergeStaging'), checked: merged, onToggle: toggleStageLayout }]
                  : [],
                ...canWhole
                  ? [{ id: 'whole', label: t('diff.wholeAria'), checked: wholeFile, onToggle: toggleWholeFile }]
                  : [],
                {
                  id: 'split', label: t('diff.splitAria'), checked: split,
                  description: constrainedSplit,
                  onToggle: () => { onToggleSplit(!split) },
                },
                { id: 'wrap', label: t('diff.wrapAria'), checked: wrap, onToggle: () => { onToggleWrap(!wrap) } },
                {
                  id: 'cursor', label: t('diff.cursorInViewAria'), checked: cursorInView,
                  onToggle: () => { onToggleCursorInView(!cursorInView) },
                },
              ]}
            />
          ) : (
            <>
              {canWhole ? (
                <IconButton
                  label={t('diff.wholeAria')}
                  pressed={wholeFile}
                  title={t(wholeFile ? 'diff.wholeOff' : 'diff.wholeOn')}
                  onClick={toggleWholeFile}
                  className="vcs-diff-tool vcs-diff-whole"
                  tooltipSide="bottom"
                  tooltipAlign="end"
                >
                  <WholeFileIcon whole={wholeFile} />
                </IconButton>
              ) : null}
              <IconButton
                label={t('diff.splitAria')}
                pressed={split}
                title={t(split ? 'diff.unified' : 'diff.split')}
                onClick={() => { onToggleSplit(!split) }}
                className="vcs-diff-tool vcs-diff-split"
                tooltipSide="bottom"
                tooltipAlign="end"
              >
                <CompareSplitIcon split={showSplit} />
              </IconButton>
              <IconButton
                label={t('diff.wrapAria')}
                pressed={wrap}
                title={wrap ? t('diff.unwrap') : t('diff.wrap')}
                onClick={() => { onToggleWrap(!wrap) }}
                className="vcs-diff-tool"
                tooltipSide="bottom"
                tooltipAlign="end"
              >
                {wrap ? <WrapIcon /> : <NowrapIcon />}
              </IconButton>
              {cursorButton}
            </>
          )}
        </span>
        )}
        {trailing}
      </div>
      {stageHistory !== undefined && (summaryCounts?.untracked ?? 0) > 0 ? (
        <div className="vcs-detail-stat vcs-detail-stat-narrow">{worktreeStat}</div>
      ) : null}
      {view === 'files' ? (
        <div className="vcs-detail-view-panel" role="tabpanel" id="vcs-detail-view-files-panel" aria-labelledby="vcs-detail-view-files">
          <FileView
            api={api}
            repo={repo}
            version={version}
            changeSource={changeSource}
            changes={browseChanges}
            diffTargets={browseTargets}
            browse={browse!}
            onBrowse={onBrowse!}
            onAnchor={onBrowseAnchor ?? NO_ANCHOR}
            wrap={wrap}
            cursorInView={cursorInView}
            before={before}
            control={fileControl}
            onLeave={onLeaveNav}
            onShowChange={(path, line) => { toChanges({ path, line }) }}
            t={t}
            locale={locale}
          />
        </div>
      ) : (
      <div className="vcs-detail-view-panel" role={canBrowse ? 'tabpanel' : undefined} id={canBrowse ? 'vcs-detail-view-changes-panel' : undefined} aria-labelledby={canBrowse ? 'vcs-detail-view-changes' : undefined}>
      <ChangeTree
        key={merged ? 'merged' : 'separate'}
        api={api}
        repo={repo}
        rev={rev}
        rows={rows}
        rowExpansion={rowExpansion}
        budget={budget}
        folds={folds}
        context={context}
        onSetContext={onSetContext}
        canReadContent={capabilities?.contentRead === true}
        wholeFile={canWhole && wholeFile}
        wholeFiles={wholeFiles}
        onSetFileWhole={canWhole ? onSetFileWhole : undefined}
        split={showSplit}
        wrap={wrap}
        cursorInView={cursorInView}
        revision={revision}
        backgroundDiffRevision={backgroundDiffRevision}
        cache={cache}
        initialAnchor={initialAnchor}
        onReading={onReading}
        onToggleRow={toggleRow}
        onBulkFold={bulkFold}
        onLeave={onLeaveNav}
        control={treeControl}
        partiallyStaged={partiallyStaged}
        onStage={isWorktree ? onStage : undefined}
        stageDisabled={stageDisabled}
        onInteractionChange={onInteractionChange}
        before={before}
        revealLine={revealLine}
        t={t}
        locale={locale}
      />
      </div>
      )}
    </div>
  )
}

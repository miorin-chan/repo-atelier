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
  BranchIcon, Button, CheckIcon, CopyIcon, FoldIcon, IconButton, LineStat, RefBadge, StashIcon, UntrackedStat, WorkingCopyBadge,
} from '../ui.jsx'
import type { RefActivation, RefView } from '../ui.jsx'
import { MetaSkeleton, TreeSkeleton } from '../skeleton.jsx'
import { isEditableTarget, unmodified } from '../keys.js'
import { hasHostTooltip, Tooltip } from '../primitives.js'
import { buildNodeRows, neededListings, sectionKey, summarizeEntries, UNCHANGED_GROUP } from './tree.js'
import type { DirRow, FileRow, FollowedPath, GroupRow, ListedTree, NavRow, UntrackedChild } from './tree.js'
import {
  SPLIT_MIN_WIDTH, allFileFolds, budgetFolds, commitSummary, comparisonBase, diffTargets,
  expandedFileFolds, hasUnfoldedFile, isFolded, mergedWorktreeGroups, rememberLru, revisionGroups, streamSections, worktreeGroups,
} from './detail.js'
import { ChangeTree } from './ChangeTree.jsx'
import { ancestorDirs, BROWSE_DIRS_MAX, BROWSE_FILES_MAX, revealPath, withPaths } from './browse.js'
import { compareBase, followKey, mapLine, sameVersion } from './follow.js'
import type { FollowAnchor, FollowState, FollowVersion } from './follow.js'
import { FollowChip } from './FollowChip.jsx'
import type { BrowseState, FileVersion } from './browse.js'
import { useListings } from './listings.js'
import { JumpField } from './JumpField.jsx'
import type { TreeEntry } from '../../core/tree.js'
import type { FileEntry } from './tree.js'
import { DisplayMenu } from './DisplayMenu.jsx'
import { TreeScope } from './TreeScope.jsx'
import { Crumbs, TitleJumpButton } from '../ColumnHeader.jsx'
import type { Crumb, TitleJump } from '../ColumnHeader.jsx'
import type { BulkFoldMode, ChangeStage, ChangeTreeControl, DiffFetchResult, RowExpansion, TreeSource } from './ChangeTree.js'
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

/** Props of the commit-id control. */
interface ShaButtonProps {
  sha: string
  /** Cross-view jump attached to the SHA text when Step is the leftmost shown column. */
  titleJump?: TitleJump | undefined
  t: Translate
}

/** Commit id with a copy action; when carrying a title jump, copy splits into its own icon button. */
function ShaButton({ sha, titleJump, t }: ShaButtonProps) {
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
  const copyLabel = t(copied ? 'status.copied' : 'commit.copySha')
  if (titleJump !== undefined) {
    return (
      <>
        <TitleJumpButton jump={titleJump} className="vcs-sha-jump">
          <code>{shortSha(sha)}</code>
        </TitleJumpButton>
        <Tooltip label={copyLabel} side="bottom" delayMs={250}>
          <button type="button" className="vcs-icon-button vcs-sha-copy" onClick={copy} aria-label={t('commit.copySha')}>
            {copied ? <CheckIcon /> : <CopyIcon />}
          </button>
        </Tooltip>
      </>
    )
  }
  return (
    <Tooltip label={copyLabel} side="bottom" delayMs={250}>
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
  /**
   * Where the followed file is being read on this node, to carry to the next
   * one; null when the reader is elsewhere or the file has not arrived yet.
   */
  followAnchor?(): FollowAnchor | null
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
  /** The tree's scope: the files the step changed, or all files of its version; absent where only changes are offered. */
  detailView?: DetailView
  onSetDetailView?: (view: DetailView) => void
  /** The unchanged paths "All files" has open, by path. */
  browse?: BrowseState
  onBrowse?: (next: BrowseState) => void
  /** The file followed along the timeline; absent where the panel offers no following. */
  follow?: FollowState | null
  onFollow?: (follow: FollowState | null) => void
  /** Only a move along the timeline asks the tree to align the followed card. */
  arriving?: boolean
  onArrived?: () => void
  onRememberLine?: (follow: FollowState, anchor: FollowAnchor) => void
  mergeStaging?: boolean
  onToggleStageLayout?: (mergeStaging: boolean, anchor: ReadingAnchor | null, folds: Record<string, boolean>) => void
  /** The crumbs of the columns folded to the left of this one. */
  crumbs?: readonly Crumb[]
  /** Cross-view jump attached to this node's title when Step is the leftmost shown column. */
  titleJump?: TitleJump | undefined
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
const NO_PATHS: ReadonlySet<string> = new Set()

export function DetailPane({
  api, repo, node, summary, stashEntry, status, statusState, statusError,
  dirChildren, loadingDirs, dirs, collapsed, onToggleDir,
  folds, onToggleFold, onSetFolds, context, onSetContext, split, wrap, onToggleSplit, onToggleWrap,
  cursorInView, onToggleCursorInView,
  wholeFile = false, onToggleWholeFile, wholeFiles, onSetFileWhole, mergeStaging = true, onToggleStageLayout,
  detailView = 'changes', onSetDetailView, browse, onBrowse, follow = null, onFollow, arriving = false, onArrived, onRememberLine,
  crumbs = [], titleJump, onLeaveNav, onSelectCommit, isLoaded, onMissing, onSettled,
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
  // A source reads the version the node is: the checkout on disk, a stash's
  // saved tree, or a commit's tree; its marks come from the node's changes.
  const canBrowse = capabilities?.browse === true && onSetDetailView !== undefined && browse !== undefined && onBrowse !== undefined
  const view: DetailView = canBrowse ? detailView : 'changes'
  const browseNode = isWorktree ? node : (commit?.sha ?? node)
  const version = useMemo<FileVersion>(() => (isWorktree ? { scope: 'worktree', rev: null }
    : selectedStash !== null ? { scope: 'stash', rev: selectedStash } : { scope: 'commit', rev: browseNode }), [browseNode, isWorktree, selectedStash])

  // "All files" lists the version's unchanged paths into the working tree's
  // own group, or the revision's, as their directories open.
  const allFiles = view === 'files'
  const listedGroup = isWorktree ? (merged ? 'merged' : 'unstaged') : (sourceGroups[0]?.id ?? 'commit')
  const freshness = version.scope === 'worktree' ? JSON.stringify([revision, backgroundDiffRevision]) : ''
  const { listings, request: requestListings } = useListings(api, repo, version, freshness)
  const openFiles = useMemo(() => new Set(browse?.files ?? []), [browse?.files])
  // A followed file is open on every node; where the node left it alone it joins the tree as an
  // unchanged row, which reads the version's source, so following needs a repository that reads sources.
  const canFollow = canBrowse && onFollow !== undefined
  const followPath = canFollow ? follow?.path ?? null : null
  // Unpinning an unchanged card in Changed keeps it here until the reader
  // closes it or leaves this node, without switching the whole tree's scope.
  const [keptPath, setKeptPath] = useState<string | null>(null)
  const extraPath = followPath ?? keptPath
  // A path can be deeper than the stored directory list. Keep its overflow
  // open locally so revealing it never evicts an ancestor it still needs.
  const ancestors = useMemo(() => extraPath === null ? [] : ancestorDirs(extraPath), [extraPath])
  const openDirs = useMemo(() => new Set([...(browse?.dirs ?? []), ...ancestors.slice(0, -BROWSE_DIRS_MAX)]), [ancestors, browse?.dirs])
  const filesKnown = isWorktree ? status !== null : reading.detail !== null
  const followed = useMemo<FollowedPath | undefined>(() => (
    extraPath === null || !filesKnown || allSections.some(section => section.entry.path === extraPath)
      ? undefined
      : { group: listedGroup, path: extraPath, open: openDirs }
  ), [allSections, filesKnown, extraPath, listedGroup, openDirs])
  const listed = useMemo<ListedTree | undefined>(() => {
    if (!allFiles) return undefined
    // A staged-only path already has its card in the other group.
    const staged = new Set(groups.find(group => group.id === 'staged')?.entries.map(entry => entry.path))
    const ready = new Map<string, readonly TreeEntry[]>()
    for (const [path, state] of listings) {
      // A directory that could not be read draws empty rather than loading forever.
      if (state.status === 'loading') continue
      const entries = state.status === 'ready' && state.listing.kind === 'dir' ? state.listing.entries : []
      ready.set(path, staged.size === 0 ? entries : entries.filter(entry => !staged.has(entry.path)))
    }
    return { group: listedGroup, listings: ready, open: openDirs }
  }, [allFiles, groups, listedGroup, listings, openDirs])
  const rows = useMemo(
    () => buildNodeRows(groups, { ...rowExpansion, dirChildren, loadingDirs, listed, followed }),
    [dirChildren, followed, groups, listed, loadingDirs, rowExpansion],
  )
  const followedCards = useMemo(
    () => (followPath === null ? [] : rows.filter((row): row is FileRow => row.kind === 'file' && row.path === followPath)),
    [followPath, rows],
  )
  const listingsNeeded = allFiles ? JSON.stringify(neededListings(rows, listedGroup)) : '[]'
  useEffect(() => { requestListings(JSON.parse(listingsNeeded) as string[]) }, [listingsNeeded, requestListings])
  // An unchanged file is open by path, a changed one by the node's folds, and the followed file on every node.
  const treeFolds = useMemo(() => {
    const unchanged = allFiles ? [...openFiles] : keptPath === null ? [] : [keptPath]
    if (unchanged.length === 0 && followedCards.length === 0) return folds
    const next = { ...folds }
    for (const path of unchanged) next[sectionKey(UNCHANGED_GROUP, path)] = false
    for (const card of followedCards) next[card.key] = false
    return next
  }, [allFiles, folds, followedCards, keptPath, openFiles])
  const someUnfolded = useMemo(
    () => hasUnfoldedFile(allSections, folds) || followedCards.length > 0 || keptPath !== null
      || (allFiles && rows.some(row => row.kind === 'file' && row.entry.unchanged === true && openFiles.has(row.path))),
    [allFiles, allSections, folds, followedCards, keptPath, openFiles, rows],
  )
  const splitFits = width === 0 || width >= SPLIT_MIN_WIDTH
  const showSplit = split && splitFits
  const canWhole = capabilities?.contentRead === true && onToggleWholeFile !== undefined
  // Too narrow for a side-by-side comparison, the split option says what holds it back.
  const constrainedSplit = splitFits ? undefined
    : `${t(split ? 'diff.splitNarrowOff' : 'diff.splitNarrowOn')} ${t('diff.splitNarrow')}`

  /** Collapse or expand one row: file folds, group and directory expansion. */
  const toggleRow = useCallback((row: NavRow, nextExpanded: boolean) => {
    // Collapsing the followed file stops following it: a followed file is always open.
    if (!nextExpanded && row.kind === 'file' && row.path === followPath) onFollow?.(null)
    if (!nextExpanded && row.kind === 'file' && row.path === keptPath) setKeptPath(null)
    if (browse !== undefined && onBrowse !== undefined
      && ((row.kind === 'file' && row.entry.unchanged === true) || (row.kind === 'dir' && row.unchanged === true))) {
      const dir = row.kind === 'dir'
      const paths = dir ? browse.dirs : browse.files
      const next = nextExpanded ? withPaths(paths, [row.path], dir ? BROWSE_DIRS_MAX : BROWSE_FILES_MAX) : paths.filter(path => path !== row.path)
      onBrowse(dir ? { ...browse, dirs: next } : { ...browse, files: next })
      return
    }
    if (row.kind === 'file') {
      onToggleFold(row.key, !nextExpanded)
      return
    }
    onToggleDir(row)
  }, [browse, followPath, keptPath, onBrowse, onFollow, onToggleDir, onToggleFold])

  /** Collapse every file of the node, or expand every file the budget allows. */
  const bulkFold = useCallback((mode: BulkFoldMode) => {
    onSetFolds(mode === 'collapse' ? allFileFolds(allSections) : expandedFileFolds(allSections, budget))
    // Collapsing closes the unchanged files and the followed one too; expanding opens only changes.
    if (mode === 'collapse' && browse !== undefined && browse.files.length > 0) onBrowse?.({ ...browse, files: [] })
    if (mode === 'collapse' && followPath !== null) onFollow?.(null)
    if (mode === 'collapse') setKeptPath(null)
  }, [allSections, browse, budget, followPath, onBrowse, onFollow, onSetFolds])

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

  const browseTargets = useCallback(
    (entry: FileEntry) => (isWorktree ? diffTargets('merged', entry, null) : diffTargets(sourceGroups[0]?.id ?? 'commit', entry, rev)),
    [isWorktree, rev, sourceGroups],
  )

  const changeSource = useMemo(
    () => ({ cache, revision, worktreeRevision: isWorktree ? backgroundDiffRevision : undefined }),
    [backgroundDiffRevision, cache, isWorktree, revision],
  )

  // The changed files read as source, for the node they were chosen on.
  const canSource = capabilities?.browse === true
  const sourceNode = JSON.stringify([repo, version.scope, version.rev])
  const [sourceChoice, setSourceChoice] = useState<{ node: string, paths: ReadonlySet<string> }>({ node: '', paths: NO_PATHS })
  const sourcePaths = sourceChoice.node === sourceNode ? sourceChoice.paths : NO_PATHS
  const setNodeSource = useCallback((path: string, on: boolean) => {
    setSourceChoice(previous => {
      const paths = new Set(previous.node === sourceNode ? previous.paths : NO_PATHS)
      if (on) paths.add(path)
      else paths.delete(path)
      return { node: sourceNode, paths }
    })
  }, [sourceNode])
  // The followed file reads the way the follow remembers; choosing its reading changes the follow.
  const followReading = followPath === null ? null : follow?.reading ?? 'diff'
  const readPaths = useMemo(() => {
    if (followPath === null) return sourcePaths
    const paths = new Set(sourcePaths)
    if (followReading === 'source') paths.add(followPath)
    else paths.delete(followPath)
    return paths
  }, [followPath, followReading, sourcePaths])
  const treeSource = useMemo<TreeSource | undefined>(() => (canSource ? {
    version,
    freshness: version.scope === 'worktree' ? JSON.stringify([changeSource.revision, changeSource.worktreeRevision]) : '',
    targets: browseTargets,
    changes: changeSource,
    paths: readPaths,
    onSet: (path, on) => {
      if (path === followPath && follow !== null) onFollow?.({ ...follow, reading: on ? 'source' : 'diff' })
      else setNodeSource(path, on)
    },
  } : undefined), [browseTargets, canSource, changeSource, follow, followPath, onFollow, readPaths, setNodeSource, version])

  /**
   * Follow a file along the timeline, or stop following it. Stopping leaves
   * its cards open, and reading as they did, on this node.
   */
  const toggleFollow = (row: FileRow) => {
    if (!canFollow || row.entry.directory === true) return
    if (followPath !== null) setNodeSource(followPath, followReading === 'source')
    if (row.path !== followPath) {
      setKeptPath(null)
      const asSource = row.entry.unchanged === true || (row.entry.status !== 'D' && sourcePaths.has(row.path))
      onFollow({ path: row.path, reading: asSource ? 'source' : 'diff', anchor: null })
      return
    }
    const changed = followedCards.filter(card => card.entry.unchanged !== true)
    if (changed.some(card => isFolded(card.key, folds))) {
      onSetFolds({ ...folds, ...Object.fromEntries(changed.map(card => [card.key, false])) })
    }
    if (followedCards.some(card => card.entry.unchanged === true)) {
      if (allFiles) onBrowse({ ...browse, files: withPaths(browse.files, [row.path], BROWSE_FILES_MAX) })
      else setKeptPath(row.path)
    }
    onFollow(null)
  }
  /** `p` follows the file under the cursor, or stops following it. */
  const followFromKey = useRef<() => boolean>(() => false)
  followFromKey.current = () => {
    const row = treeControl.current?.cursorFile() ?? null
    if (!canFollow || row === null) return false
    toggleFollow(row)
    return true
  }
  const isFollowKey = (event: ReactKeyboardEvent<HTMLElement>) => (
    event.key === 'p' && unmodified(event) && !event.shiftKey && !event.defaultPrevented && !isEditableTarget(event.target)
  )

  const canSourceRef = useRef(canSource)
  canSourceRef.current = canSource
  /** The reading key: `f`, outside text input. */
  const isViewKey = (event: ReactKeyboardEvent<HTMLElement>) => (
    canSourceRef.current && event.key === 'f' && unmodified(event) && !event.shiftKey
      && !event.defaultPrevented && !isEditableTarget(event.target)
  )
  /** `f` reads the cursor's changed file as its diff or its source. */
  const readingKey = (): boolean => treeControl.current?.toggleReading() === true
  // `/` outside text input goes to jump to file.
  const jumpRef = useRef<HTMLInputElement | null>(null)
  const isJumpKey = (event: ReactKeyboardEvent<HTMLElement>) => (
    jumpRef.current !== null && event.key === '/' && unmodified(event) && !event.defaultPrevented && !isEditableTarget(event.target)
  )

  /** Change the tree's scope, keeping the cursor row where it is on screen. */
  const setScope = (next: DetailView) => {
    if (!canBrowse || next === view) return
    const change = () => {
      if (keptPath !== null) {
        onBrowse(revealPath(browse, keptPath, true))
        setKeptPath(null)
      }
      onSetDetailView(next)
    }
    if (treeControl.current === null) change()
    else treeControl.current.preserveRow(change)
  }

  /** Open the changed directories above a path that are collapsed now. */
  const openChangedAncestors = (path: string) => {
    for (const row of rows) {
      if (row.kind === 'dir' && !row.expanded && !row.unchanged && path.startsWith(row.path)) onToggleDir(row)
    }
  }

  /** Open a found path in the tree: a change where it is, an unchanged file in "All files". */
  const jumpTo = (path: string) => {
    const matches = allSections.filter(section => section.entry.path === path)
    const section = matches.find(entry => entry.group !== 'staged') ?? matches[0]
    openChangedAncestors(path)
    if (section !== undefined) {
      if (isFolded(section.key, folds)) onToggleFold(section.key, false)
      treeControl.current?.focusRow(section.key)
      return
    }
    if (!canBrowse) return
    onBrowse(revealPath(browse, path, true))
    if (view !== 'files') onSetDetailView('files')
    treeControl.current?.focusRow(sectionKey(UNCHANGED_GROUP, path))
  }

  // Directory listings can reveal another parent, or an unstaged copy of a
  // staged file. Resolve the key from the final visible rows, not a guess.
  const [jump, setJump] = useState<string | null>(null)
  const jumping = jump !== null && jump === followPath
  const cardKey = followPath === null ? null : followKey(followedCards, followPath)
  const triedDirs = useRef(new Set<string>())
  useLayoutEffect(() => {
    if ((!arriving && !jumping) || followPath === null || !filesKnown || browse === undefined) {
      triedDirs.current.clear()
      return
    }
    if (ancestors.some(dir => !openDirs.has(dir))) {
      onBrowse?.(revealPath(browse, followPath, false))
    }
    // Open one layer at a time. A failed lazy directory read must not retry forever.
    const parent = rows.find((row): row is DirRow | GroupRow => {
      if (row.kind === 'dir') return !row.unchanged && !row.expanded && followPath.startsWith(row.path)
      if (row.kind !== 'group' || row.expanded) return false
      return row.group === followed?.group || row.entries.some(entry => entry.path === followPath
        || (entry.directory && followPath.startsWith(entry.path)))
    })
    if (parent !== undefined && !triedDirs.current.has(parent.key)) {
      triedDirs.current.add(parent.key)
      onToggleDir(parent)
    } else if (jumping && cardKey !== null) {
      setJump(null)
      treeControl.current?.focusRow(cardKey)
    }
  }, [ancestors, arriving, browse, cardKey, filesKnown, followed, followPath, jumping, onBrowse, onToggleDir, openDirs, rows])

  const stopFollowing = () => {
    // The close button is about to disappear. Keep the keyboard at the
    // current reading position without scrolling back to the followed card.
    treeControl.current?.restoreFocus()
    const card = followedCards[0]
    if (card !== undefined) toggleFollow(card)
    else onFollow?.(null)
  }

  // Compare independently of directory and card loading. While a comparison
  // is pending the last *read* version remains the base for a faster next move.
  const current = useMemo<FollowVersion>(() => ({ ...version, root: repo }), [repo, version])
  const anchor = follow?.anchor ?? null
  const base = arriving && anchor !== null ? compareBase(anchor.version, current) : null
  const [mapped, setMapped] = useState<number>()
  useEffect(() => {
    if (followPath === null || !filesKnown || base === null || anchor === null) return undefined
    const controller = new AbortController()
    api.compare(repo, { path: followPath, base, version: current }, controller.signal).then(answer => {
      if (!controller.signal.aborted) setMapped(answer.kind === 'text' ? mapLine(answer.hunks, anchor.line, true) : anchor.line)
    }).catch(() => {
      if (!controller.signal.aborted) setMapped(anchor.line)
    })
    return () => { controller.abort() }
  }, [anchor, api, base, current, filesKnown, followPath, repo])

  const targetLine = base === null ? anchor?.line ?? null : mapped
  const followTarget = useMemo(() => arriving && cardKey !== null ? { key: cardKey, line: targetLine } : null,
    [arriving, cardKey, targetLine])
  const restoredLine = !arriving && anchor?.version != null && sameVersion(anchor.version, current) ? anchor.line : null
  const capture = useCallback((): FollowAnchor | null => {
    if (arriving || followPath === null || !filesKnown) return null
    const line = treeControl.current?.followLine(followPath) ?? null
    return line === null ? null : { line, version: current }
  }, [arriving, current, filesKnown, followPath])
  const departure = useRef({ follow, capture })
  departure.current = { follow, capture }
  useLayoutEffect(() => () => {
    const leaving = departure.current
    const line = leaving.capture()
    if (leaving.follow !== null && line !== null) onRememberLine?.(leaving.follow, line)
  }, [onRememberLine])

  const settled = isWorktree
    ? status !== null || statusState === 'error'
    : reading.detail !== null || reading.status === 'error'

  useLayoutEffect(() => {
    control.current = {
      focusNav() {
        return treeControl.current?.focusReading() === true
      },
      restoreFocus() {
        return treeControl.current?.restoreFocus() === true
      },
      handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
        if (isViewKey(event) && readingKey()) {
          event.preventDefault()
          return true
        }
        if (isFollowKey(event) && followFromKey.current()) {
          event.preventDefault()
          return true
        }
        if (isJumpKey(event)) {
          event.preventDefault()
          jumpRef.current?.focus()
          return true
        }
        return treeControl.current?.handleKeyDown(event) === true
      },
      isSettled() {
        return settled
      },
      followAnchor: capture,
    }
    return () => { control.current = null }
  }, [capture, control, settled])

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
  const comparison = isWorktree || commitSource === null ? null : comparisonBase(commitSource, capabilities)
  const baseText = comparison === null
    ? null
    : comparison.kind === 'root'
      ? t('commit.baseRoot')
      : comparison.kind === 'autoMerge'
        ? t('commit.baseAutoMerge')
        : comparison.kind === 'merge'
          ? t('commit.baseMerge', { sha: shortSha(comparison.parent!) })
          : t('commit.baseParent', { sha: shortSha(comparison.parent!) })

  // Measure the scope with the tree's existing scroll and resize reports, so
  // the one chip also returns to its row after a handoff or a layout change.
  const [scopeAway, setScopeAway] = useState(false)
  const scopeRef = useRef<HTMLDivElement | null>(null)
  const reportFollowReading = useCallback((position: ReadingAnchor | null) => {
    const row = scopeRef.current
    const tree = row?.parentElement
    if (row !== null && tree != null) {
      const top = row.offsetTop - tree.scrollTop
      const visible = Math.min(top + row.offsetHeight, tree.clientHeight) - Math.max(top, 0)
      setScopeAway(visible < row.offsetHeight * 0.75)
    }
    onReading(position)
  }, [onReading])
  const chip = followPath === null ? null : (
    <FollowChip path={followPath} onJump={() => { setJump(followPath) }} onStop={stopFollowing} t={t} />
  )
  const scopeRow = canBrowse ? (
    <TreeScope
      scope={view}
      changed={summaryCounts?.changed ?? counts?.count ?? 0}
      onScope={setScope}
      t={t}
      locale={locale}
    >
      {scopeAway ? null : chip}
      <JumpField
        api={api}
        repo={repo}
        version={version}
        onChoose={jumpTo}
        onLeave={() => { treeControl.current?.focusReading() }}
        inputRef={jumpRef}
        t={t}
        locale={locale}
      />
    </TreeScope>
  ) : null

  return (
    <div
      className="vcs-detail"
      ref={rootRef}
      onPointerDownCapture={arriving ? onArrived : undefined}
      onKeyDownCapture={arriving ? onArrived : undefined}
      onWheelCapture={arriving ? onArrived : undefined}
      onKeyDown={event => {
        if (isViewKey(event) && readingKey()) event.preventDefault()
        else if (isFollowKey(event) && followFromKey.current()) event.preventDefault()
        else if (isJumpKey(event)) {
          event.preventDefault()
          jumpRef.current?.focus()
        }
      }}
    >
      <div className="vcs-detail-toolbar vcs-column-head" data-column="step" data-stage-tools={stageHistory !== undefined ? '' : undefined}
        data-following={followPath === null ? undefined : ''}>
        <Crumbs crumbs={crumbs} t={t} />
        {toolbarStart}
        {isWorktree ? (
          <>
            {titleJump !== undefined ? (
              <TitleJumpButton jump={titleJump} detail={worktree?.path} className="vcs-detail-title">
                {worktree?.label}
              </TitleJumpButton>
            ) : (
              <Tooltip label={worktree?.path} side="bottom" delayMs={350} maxWidth={400}>
                <strong className="vcs-detail-title">{worktree?.label}</strong>
              </Tooltip>
            )}
            {status?.branch?.name ? <span className="vcs-detail-branch vcs-dim"><BranchIcon /><span className="vcs-detail-branch-name">{status.branch.name}</span></span> : null}
            {worktreeStat === null ? null : <span className="vcs-detail-stat">{worktreeStat}</span>}
          </>
        ) : selectedStash !== null ? (
          <>
            {titleJump !== undefined ? (
              <TitleJumpButton jump={titleJump} className="vcs-detail-title">
                {t('overview.state.stash')}
              </TitleJumpButton>
            ) : null}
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
            <ShaButton sha={commit?.sha ?? summary?.sha ?? node} titleJump={titleJump} t={t} />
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
        {scopeAway ? chip : null}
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
        {/* Only collapse-all stands alone; every display preference is in the one View menu. */}
        <span className="vcs-diff-tools">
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
        </span>
      </div>
      {stageHistory !== undefined && (summaryCounts?.untracked ?? 0) > 0 ? (
        <div className="vcs-detail-stat vcs-detail-stat-narrow">{worktreeStat}</div>
      ) : null}
      <ChangeTree
        key={merged ? 'merged' : 'separate'}
        api={api}
        repo={repo}
        rev={rev}
        rows={rows}
        rowExpansion={rowExpansion}
        budget={budget}
        folds={treeFolds}
        context={context}
        onSetContext={onSetContext}
        canReadContent={capabilities?.contentRead === true}
        wholeFile={canWhole && wholeFile}
        wholeFiles={wholeFiles}
        onSetFileWhole={canWhole ? onSetFileWhole : undefined}
        source={treeSource}
        followed={followPath}
        followTarget={followTarget}
        restoredLine={restoredLine}
        onArrived={onArrived}
        onFollow={canFollow ? toggleFollow : undefined}
        split={showSplit}
        wrap={wrap}
        cursorInView={cursorInView}
        revision={revision}
        backgroundDiffRevision={backgroundDiffRevision}
        cache={cache}
        initialAnchor={initialAnchor}
        onReading={followPath === null ? onReading : reportFollowReading}
        onToggleRow={toggleRow}
        onBulkFold={bulkFold}
        onLeave={onLeaveNav}
        control={treeControl}
        partiallyStaged={partiallyStaged}
        onStage={isWorktree ? onStage : undefined}
        stageDisabled={stageDisabled}
        onInteractionChange={onInteractionChange}
        before={scopeRow === null ? before : <>
          {before}
          <div ref={scopeRef} className="vcs-tree-scope-row" data-following={followPath === null ? undefined : ''}>{scopeRow}</div>
        </>}
        t={t}
        locale={locale}
      />
    </div>
  )
}

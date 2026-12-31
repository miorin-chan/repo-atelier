/**
 * The detail of one timeline node, the same for the working tree and commits:
 * a toolbar and the change tree.
 *
 * The node decides only the toolbar metadata, the header block, and where the
 * files come from — the working-tree status, or the commit's changed files from
 * `vcs.commit`. Both become file groups (`detail.js`), and the change tree
 * turns those groups plus the expansion state into rows.
 *
 * The change tree is the base of the pane and always lists what the step
 * changed. Opening a file lays the file layer (`FilePane.tsx`) over it; the
 * tree stays mounted underneath, so closing the layer finds it untouched.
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
import { Tooltip } from '../primitives.js'
import { buildNodeRows, summarizeEntries } from './tree.js'
import type { DirRow, FileEntry, GroupRow, NavRow, UntrackedChild } from './tree.js'
import {
  SPLIT_MIN_WIDTH, allFileFolds, budgetFolds, commitSummary, comparisonBase, diffTargets,
  expandedFileFolds, hasUnfoldedFile, isFolded, mergedWorktreeGroups, rememberLru, revisionGroups, streamSections, worktreeGroups,
} from './detail.js'
import { ChangeTree } from './ChangeTree.jsx'
import type { FileVersion } from './browse.js'
import { DraftDot } from './FileTree.jsx'
import { FilePane } from './FilePane.jsx'
import type { FileAccess, FilePaneControl, IgnoredFiles, OpenFile } from './FilePane.jsx'
import { readingLineKey } from './reading-line.js'
import type { ReadingLines, TextVersion } from './reading-line.js'
import { useDraftPaths } from '../drafts.js'
import { RenderMenu } from './RenderMenu.jsx'
import { ColumnHeader } from '../ColumnHeader.jsx'
import type { FoldedColumn } from '../ColumnHeader.jsx'
import type { BulkFoldMode, ChangeStage, ChangeTreeControl, DiffFetchResult, OpenTarget, RowExpansion } from './ChangeTree.js'
import type { ReadingAnchor } from '../state.js'
import type { LineRange } from '../diff/context.js'
import type { DiffStyle } from '../diff/inline.js'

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
  )
}

/** Props of the commit-id control. */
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
  const copyLabel = t(copied ? 'status.copied' : 'commit.copySha')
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
  onOpenConflict?: ((path: string | null, trigger: HTMLButtonElement) => void) | undefined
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

/** An automatic merge can contain conflicts even when the step changed no files. */
function CommitConflicts({ paths, onOpenConflict, t, locale }: Pick<CommitHeaderProps, 'onOpenConflict' | 't' | 'locale'> & {
  paths: readonly string[] | undefined
}) {
  const known = paths !== undefined && paths.length > 0
  const label = known ? formatPlural(t, 'change.conflictFiles', paths.length, locale) : t('change.hasConflicts')
  return (
    <section className="vcs-commit-conflicts" aria-label={label}>
      <strong>{label}</strong>
      {known ? (
        <ul>
          {paths.map(path => (
            <li key={path}>
              {onOpenConflict === undefined ? <bdi>{path}</bdi> : (
                <button type="button" className="vcs-conflict-path" onClick={event => onOpenConflict(path, event.currentTarget)}>
                  <bdi>{path}</bdi>
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : onOpenConflict && (
        <Button size="sm" data-conflict-tree="" onClick={event => onOpenConflict(null, event.currentTarget)}>{t('change.viewTree')}</Button>
      )}
    </section>
  )
}

/** The commit header block: subject, people, parents, and message body. */
function CommitHeader({ reading, summary, copyLabels, onOpenConflict, onSelectCommit, isLoaded, onRetry, t, locale }: CommitHeaderProps) {
  const detail = reading.detail?.kind === 'commit' ? reading.detail.commit : null
  const subject = detail?.subject ?? summary?.subject ?? ''
  const body = messageBody(detail?.message)
  const changeId = detail?.changeId ?? summary?.changeId
  const parents = Array.isArray(detail?.parents) ? detail.parents : []
  const files = Array.isArray(detail?.files) ? detail.files : []
  const emptyMessage = detail?.conflict && parents.length > 1 ? 'change.noExtraChanges' : 'commit.noFiles'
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
          {detail.conflict && <CommitConflicts paths={detail.conflictFiles} onOpenConflict={onOpenConflict} t={t} locale={locale} />}
          {body === '' ? null : <pre className="vcs-commit-message">{body}</pre>}
          {files.length === 0 ? <p className="vcs-note">{t(emptyMessage)}</p> : null}
          {reading.truncated ? <p className="vcs-note">{formatPlural(t, 'commit.filesTruncated', files.length, locale)}</p> : null}
        </>
      )}
      {!detail && summary?.conflict && <CommitConflicts paths={undefined} onOpenConflict={onOpenConflict} t={t} locale={locale} />}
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

/** The file layer over the pane, whose state lives above the node so that it stays open while the timeline moves. */
export interface FileLayer {
  /** The open file, or null while the changes show. */
  open: OpenFile | null
  onOpen: (file: OpenFile | null) => void
  /** The timeline node this pane shows, which outlives a Jujutsu working copy's changing commit. */
  node: string
  /** The open directories of the file tree. */
  dirs: readonly string[]
  onDirs: (dirs: string[]) => void
  /** Where each file was being read. */
  lines: ReadingLines
  /** What the finder looks for, kept while the timeline moves. */
  search: MutableRefObject<string>
  access: FileAccess
  /** Absent where nobody can tell which files are ignored. */
  ignored?: IgnoredFiles | undefined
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
  /** Whether open files show their whole text. */
  wholeFile?: boolean
  /** Change that; absent where the panel offers no whole-file reading. */
  onToggleWholeFile?: ((wholeFile: boolean) => void) | undefined
  split: boolean
  wrap: boolean
  onToggleSplit: (split: boolean) => void
  onToggleWrap: (wrap: boolean) => void
  /** How a one-column diff draws rewritten lines. */
  diffStyle: DiffStyle
  onSetDiffStyle: (diffStyle: DiffStyle) => void
  /** Whether a scroll moves the cursor when it would leave the view. */
  cursorInView: boolean
  onToggleCursorInView: (cursorInView: boolean) => void
  /** The file layer; absent where the panel opens no files. */
  files?: FileLayer | undefined
  mergeStaging?: boolean
  onToggleStageLayout?: (mergeStaging: boolean, anchor: ReadingAnchor | null, folds: Record<string, boolean>) => void
  /** The columns folded to the left of this one, named before the node. */
  folded?: readonly FoldedColumn[]
  /** The panel's layout control, at the end of the title row. */
  layout?: ReactNode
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
  onRefActions?: (reference: RefView & { sha: string }, point: RefActivation, target: HTMLElement) => void
  onStashActions?: (stash: StashEntry, point: RefActivation, target: HTMLElement) => void
  onSaveStash?: (target: HTMLElement) => void
  onStage?: ChangeStage
  stageDisabled: boolean
  onStageHistory?: (action: string, id: string) => Promise<boolean>
  onInteractionChange?: (interacting: boolean) => void
  worktree?: DetailWorktree | null
  workingCopies?: readonly WorkingCopyLabel[]
  worktreePrompt?: ReactNode
  snapshotError?: ApiFailure | null
  showCurrentHead?: boolean
  /** Plain context before the node's name in the title row, such as the repository an activity row belongs to. */
  subjectStart?: ReactNode
  /** The first actions in the tools row, before the reading's own. */
  toolsStart?: ReactNode
  t: Translate
  locale?: string
}

/** Where the cursor goes as the file layer closes: a line of a file's change, the file's card, or where it was. */
interface Return {
  path: string | null
  line: number | null
  index?: true
}

/**
 * Render the detail of one node. The parent keys this component by node, so
 * every node starts with fresh local state.
 */
export function DetailPane({
  api, repo, node, summary, stashEntry, status, statusState, statusError,
  dirChildren, loadingDirs, dirs, collapsed, onToggleDir,
  folds, onToggleFold, onSetFolds, context, onSetContext, split, wrap, onToggleSplit, onToggleWrap, diffStyle, onSetDiffStyle,
  cursorInView, onToggleCursorInView,
  wholeFile = false, onToggleWholeFile, mergeStaging = true, onToggleStageLayout, files,
  folded = [], layout, onLeaveNav, onSelectCommit, isLoaded, onMissing, onSettled,
  revision, backgroundDiffRevision, cache, detailCache, initialAnchor, onReading, control, capabilities, onRefActions,
  onStashActions, onSaveStash, onStage, stageDisabled, t, locale,
  onStageHistory, onInteractionChange, worktree = null, workingCopies = [], snapshotError = null, showCurrentHead = true,
  subjectStart, toolsStart, worktreePrompt,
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
  const sourceGroups = useMemo(() => isWorktree ? worktreeGroups(status, api.gitView)
    : stash !== null ? revisionGroups('stash', stash.files) : revisionGroups('commit', commit?.files ?? []),
  [api.gitView, commit, isWorktree, stash, status])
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
  const someUnfolded = useMemo(() => hasUnfoldedFile(allSections, folds), [allSections, folds])
  const splitFits = width === 0 || width >= SPLIT_MIN_WIDTH
  const showSplit = split && splitFits
  const canWhole = capabilities?.contentRead === true && onToggleWholeFile !== undefined
  // Too narrow for a side-by-side comparison, the split option says what holds it back.
  const constrainedSplit = splitFits ? undefined
    : `${t(split ? 'diff.splitNarrowOff' : 'diff.splitNarrowOn')} ${t('diff.splitNarrow')}`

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

  /** Change the whole-file reading, keeping the line being read in place. */
  const toggleWholeFile = () => {
    const toggle = () => { onToggleWholeFile?.(!wholeFile) }
    if (treeControl.current !== null) treeControl.current.preserveLine(toggle)
    else toggle()
  }

  /** Change how rewritten lines are drawn, keeping the line being read in place. */
  const chooseDiffStyle = (style: DiffStyle) => {
    if (style === diffStyle) return
    const choose = () => { onSetDiffStyle(style) }
    if (treeControl.current !== null) treeControl.current.preserveLine(choose)
    else choose()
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

  /** Whether the node's files are the ones on disk that the panel writes. */
  const writable = files?.access.kind === 'write'
  // The file layer reads the version the node is: the checkout on disk, a stash's
  // saved tree, or a commit's tree; its marks come from the node's changes.
  const canOpenFiles = files !== undefined && capabilities?.browse === true && capabilities.contentRead === true
  const openFile = canOpenFiles ? files.open : null
  const prompt = useRef<HTMLDivElement>(null)
  const masked = openFile === null && !!worktreePrompt
  const covered = openFile !== null || masked
  const index = openFile?.index === true
  // A result can open the file before this working copy's new commit has loaded.
  // Never use the previous commit's paths or permissions for the new version.
  const currentCommit = commit?.sha === node ? commit : null
  const conflict = currentCommit?.conflict ?? (summary?.sha === node ? summary.conflict : undefined)
  const conflictFiles = useMemo(() => conflict ? new Set(currentCommit?.conflictFiles) : undefined, [conflict, currentCommit])
  const inspectOnly = (capabilities?.workingCopy === 'commit' && !currentCommit && conflict !== false)
    || (conflictFiles !== undefined && (conflictFiles.size === 0 || (openFile?.path != null && conflictFiles.has(openFile.path))))
  const commitRev = capabilities?.workingCopy === 'commit' ? node : commit?.sha ?? node
  const version = useMemo<TextVersion>(() => {
    if (index) return { scope: 'index', root: repo, rev: null }
    const at: FileVersion = isWorktree ? { scope: 'worktree', rev: null }
      : selectedStash !== null ? { scope: 'stash', rev: selectedStash } : { scope: 'commit', rev: commitRev }
    return { ...at, root: repo }
  }, [commitRev, index, isWorktree, repo, selectedStash])
  const targetsOf = useCallback(
    (entry: FileEntry) => (isWorktree ? diffTargets(index ? 'staged' : 'merged', entry, null) : diffTargets(sourceGroups[0]?.id ?? 'commit', entry, rev)),
    [index, isWorktree, rev, sourceGroups],
  )
  const changeSource = useMemo(
    () => ({ cache, revision, worktreeRevision: isWorktree ? backgroundDiffRevision : undefined }),
    [backgroundDiffRevision, cache, isWorktree, revision],
  )
  // Files on disk are read again as the working tree changes; other versions never change.
  const freshness = isWorktree || writable ? JSON.stringify([revision, backgroundDiffRevision]) : ''
  const changeOf = useMemo(() => {
    const entries = index ? sourceGroups.find(group => group.id === 'staged')?.entries ?? []
      : (canMergeStaging ? mergedGroups : sourceGroups).flatMap(group => group.entries)
    const changes = new Map(entries.filter(entry => entry.directory !== true).map(entry => [entry.path, entry]))
    const added = entries.filter(entry => entry.directory === true)
    return (path: string): FileEntry | undefined => {
      const entry = changes.get(path)
      if (entry !== undefined) return entry
      // An untracked directory stands for every file in it.
      const parent = added.find(directory => path.startsWith(directory.path))
      return parent === undefined ? undefined : { ...parent, path, directory: false }
    }
  }, [canMergeStaging, index, mergedGroups, sourceGroups])
  const drafts = useDraftPaths(repo)
  const paneControl = useRef<FilePaneControl | null>(null)
  const conflictTrigger = useRef<HTMLButtonElement | null>(null)
  const focusConflict = useCallback(() => {
    const button = rootRef.current?.querySelector<HTMLButtonElement>('.vcs-commit-conflicts button')
    button?.focus()
    return !!button
  }, [])

  /** Open one file at a line, putting the keyboard in its text. */
  const openAt = useCallback(({ path, line, index }: OpenTarget) => {
    if (files === undefined) return
    files.search.current = ''
    const at: TextVersion = index ? { scope: 'index', root: repo, rev: null } : version
    if (line !== null) files.lines.set(readingLineKey(repo, path, at), { line, version: at })
    files.onOpen({ path, node: files.node, focus: 'text', index })
  }, [files, repo, version])
  /** Look for a file, with the one under the cursor open beside the search. */
  const openFinder = () => {
    if (files === undefined) return
    const underCursor = treeControl.current?.openTarget() ?? null
    const target = underCursor?.index ? null : underCursor
    files.search.current = ''
    if (target !== null && target.line !== null) files.lines.set(readingLineKey(repo, target.path), { line: target.line, version })
    files.onOpen({ path: target?.path ?? null, node: files.node, focus: 'search' })
  }

  const [returning, setReturning] = useState<Return | null>(null)
  /** Close the layer. A node chosen meanwhile shows the file's card; otherwise the cursor is where it was. */
  const leaveFile = useCallback(() => {
    if (files === undefined || files.open === null) return
    setReturning({ path: files.open.node === files.node ? null : files.open.path, line: null })
    files.onOpen(null)
  }, [files])
  const showChange = useCallback((path: string, line: number) => {
    setReturning({ path, line, index: files?.open?.index })
    files?.onOpen(null)
  }, [files])
  const triedDirs = useRef(new Set<string>())
  const filesKnown = isWorktree ? status !== null : reading.detail !== null
  useLayoutEffect(() => {
    if (returning === null || covered) return
    const { path, line } = returning
    if (path !== null && !filesKnown) return
    const matches = path === null ? [] : allSections.filter(section => section.entry.path === path)
    const section = returning.index ? matches.find(match => match.group === 'staged')
      : matches.find(match => match.group !== 'staged') ?? matches[0]
    if (path !== null) {
      // Open one level of rows at a time, as an untracked directory lists its files only once it is open.
      const parent = rows.find((row): row is DirRow | GroupRow => (row.kind === 'dir' || row.kind === 'group') && !row.expanded
        && (section === undefined || row.group === section.group)
        && (row.kind === 'dir' ? path.startsWith(row.path) : section !== undefined))
      if (parent !== undefined && !triedDirs.current.has(parent.key)) {
        triedDirs.current.add(parent.key)
        onToggleDir(parent)
        return
      }
      if (section === undefined && rows.some(row => row.kind === 'loading')) return
    }
    triedDirs.current.clear()
    setReturning(null)
    const trigger = conflictTrigger.current
    conflictTrigger.current = null
    if (path === null && trigger?.isConnected) {
      trigger.focus({ preventScroll: true })
      return
    }
    if (section === undefined) {
      if (!treeControl.current?.restoreFocus()) focusConflict()
      return
    }
    if (line !== null && isFolded(section.key, folds)) onToggleFold(section.key, false)
    treeControl.current?.reveal(section.key, line)
  }, [allSections, covered, filesKnown, focusConflict, folds, onToggleDir, onToggleFold, returning, rows])

  /** `f` opens the file under the cursor, and `/` looks for one; false leaves the key alone. */
  const runOpenKey = useRef((_event: ReactKeyboardEvent<HTMLElement>): boolean => false)
  runOpenKey.current = event => {
    if (!canOpenFiles || covered || event.defaultPrevented || !unmodified(event) || isEditableTarget(event.target)) return false
    if (event.key === '/') openFinder()
    else if (event.key === 'f' && !event.shiftKey) {
      const target = treeControl.current?.openTarget() ?? null
      if (target === null) return false
      openAt(target)
    } else return false
    event.preventDefault()
    return true
  }

  const settled = isWorktree
    ? status !== null || statusState === 'error'
    : reading.detail !== null || reading.status === 'error'

  useLayoutEffect(() => {
    control.current = {
      focusNav() {
        if (prompt.current) return focusPrompt()
        if (paneControl.current === null) return treeControl.current?.focusReading() || focusConflict()
        paneControl.current.focus()
        return true
      },
      restoreFocus() {
        if (prompt.current) return focusPrompt()
        return paneControl.current?.restoreFocus() ?? (treeControl.current?.restoreFocus() || focusConflict())
      },
      handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
        if (prompt.current) return false
        if (paneControl.current !== null) return paneControl.current.handleKeyDown(event)
        return runOpenKey.current(event) || treeControl.current?.handleKeyDown(event) === true
      },
      isSettled() {
        return settled || covered
      },
    }
    function focusPrompt() {
      prompt.current?.querySelector('button')?.focus({ preventScroll: true })
      return true
    }
    return () => { control.current = null }
  }, [control, covered, focusConflict, settled])

  useEffect(() => {
    if (!settled && !covered) return
    onSettled?.(rows.length > 0 || covered || (canOpenFiles && conflict === true))
  }, [canOpenFiles, conflict, covered, onSettled, rows.length, settled])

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
        onOpenConflict={canOpenFiles && commit === currentCommit ? (path, trigger) => {
          conflictTrigger.current = trigger
          if (path !== null) openAt({ path, line: null })
          else {
            files.search.current = ''
            files.onOpen({ path: null, node: files.node, focus: 'search' })
          }
        } : undefined}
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
  const changedFiles = stash?.files ?? commit?.files
  const counts = changedFiles === undefined ? null : commitSummary(changedFiles)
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
  const versionLabel = index ? t('changes.staged') : isWorktree ? worktree.label
    : writable ? t('timeline.worktree')
      : selectedStash !== null ? stashSource?.selector ?? shortSha(selectedStash) : shortSha(commitRev)

  return (
    <div
      className="vcs-detail"
      ref={rootRef}
      data-stage-tools={stageHistory !== undefined ? '' : undefined}
      onKeyDown={event => { runOpenKey.current(event) }}
    >
      <div className="vcs-detail-changes" inert={covered}>
      <ColumnHeader
        column="step"
        className="vcs-detail-toolbar"
        folded={folded}
        layout={covered ? null : layout}
        subject={(
          <>
            {subjectStart}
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
                        remoteBookmarks={capabilities?.workingCopy === 'commit' && capabilities.naming === true}
                        onRefActivate={onRefActions === undefined ? undefined : (ref, event, element) => {
                          onRefActions({ ...ref, sha: commit?.sha ?? summary?.sha ?? node }, event, element)
                        }}
                        tooltipSide="bottom"
                      />
                    ))}
                  </span>
                )}
                {revisionStat}
                {baseText === null ? null : <span className="vcs-detail-base vcs-dim">{baseText}</span>}
              </>
            )}
          </>
        )}
        tools={{
          start: (
            <>
              {toolsStart}
              {stageHistory !== undefined ? (
                <span className="vcs-diff-tools">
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
              <IconButton
                label={someUnfolded ? t('tree.collapseAll') : t('tree.expandAll')}
                title={someUnfolded ? t('tree.collapseAllHint') : t('tree.expandAllHint')}
                onClick={toggleAll}
                className="vcs-diff-tool"
                tooltipSide="bottom"
              >
                <FoldIcon expanded={someUnfolded} />
              </IconButton>
            </>
          ),
          end: (
            <>
              {canOpenFiles ? (
                <Tooltip label={t('file.layerHint')} side="bottom" align="end" delayMs={250} maxWidth={320}>
                  <Button variant="ghost" className="vcs-files-button" aria-keyshortcuts="/" onClick={openFinder}>
                    {t('file.layer')}
                    <kbd className="vcs-key" aria-hidden="true">/</kbd>
                    {!api.gitView && drafts.size > 0 ? <DraftDot t={t} /> : null}
                  </Button>
                </Tooltip>
              ) : null}
              {stageHistory === undefined || onSaveStash === undefined ? null : (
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
              {/* Every rendering preference is in the one Render menu. */}
              <RenderMenu
                t={t}
                options={[
                  ...canMergeStaging && onToggleStageLayout !== undefined
                    ? [{ id: 'staging' as const, label: t('changes.mergeStaging'), checked: merged, onToggle: toggleStageLayout }]
                    : [],
                  ...canWhole
                    ? [{ id: 'whole' as const, label: t('diff.wholeAria'), checked: wholeFile, onToggle: toggleWholeFile }]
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
                rewritten={{ diffStyle, sideBySide: showSplit, onDiffStyle: chooseDiffStyle }}
              />
            </>
          ),
        }}
      />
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
        folds={folds}
        context={context}
        onSetContext={onSetContext}
        canReadContent={capabilities?.contentRead === true}
        wholeFile={canWhole && wholeFile}
        onOpenFile={canOpenFiles ? openAt : undefined}
        drafts={writable ? drafts : undefined}
        split={showSplit}
        wrap={wrap}
        diffStyle={diffStyle}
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
        t={t}
        locale={locale}
      />
      </div>
      {masked && <div className="vcs-worktree-layer">
        <ColumnHeader column="step" folded={folded} layout={layout} subject={null} />
        <div ref={prompt} className="vcs-worktree-mask">{worktreePrompt}</div>
      </div>}
      {openFile === null || files === undefined ? null : (
        <FilePane
          api={api}
          repo={repo}
          version={version}
          versionLabel={inspectOnly ? shortSha(commitRev) : versionLabel}
          checkingIndex={index && statusState === 'loading'}
          access={inspectOnly || index ? { kind: 'read' } : files.access}
          conflictFiles={conflictFiles}
          freshness={freshness}
          file={openFile}
          onFile={files.onOpen}
          dirs={files.dirs}
          onDirs={files.onDirs}
          changeOf={changeOf}
          targetsOf={targetsOf}
          changeSource={changeSource}
          wrap={wrap}
          onToggleWrap={onToggleWrap}
          ignored={isWorktree || writable ? files.ignored : undefined}
          lines={files.lines}
          search={files.search}
          onShowChange={showChange}
          onLeave={leaveFile}
          width={width}
          folded={folded}
          layout={layout}
          control={paneControl}
          t={t}
          locale={locale}
        />
      )}
    </div>
  )
}

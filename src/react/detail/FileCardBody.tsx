/**
 * Memoized body of one file card in the change tree.
 */

import { memo } from 'react'
import type { DiffTarget } from '../api.js'
import { FileDiff } from '../diff/FileDiff.js'
import type {
  DiffSide, HunkHandler, LineCommands, LineRangeEvent, StageLines, StageSource,
} from '../diff/FileDiff.js'
import type { DiffStyle, LineRange } from '@miorin/workbench-ui/diff'
import { formatPlural } from '../format.js'
import type { Translate } from '../translate.js'
import { changedLines, estimateHeight } from './detail.js'
import type { FoldReason } from './detail.js'
import { canFillGaps } from './content.js'
import type { ContentFetch } from './content.js'
import { useRowMark } from './marks.js'
import type { RowMark } from './marks.js'
import type { FileEntry } from './tree.js'
import { useFileComparison } from './useFileComparison.js'
import type { DiffAnswerResult, DiffFetch, FileStage } from './useFileComparison.js'

/** The localized reason a folded file gives when the folding budget kept it closed. */
function foldedText(reason: FoldReason, entry: FileEntry, t: Translate, locale: string | undefined): string {
  if (reason === 'large') return formatPlural(t, 'stream.foldedLarge', changedLines(entry), locale)
  return t('stream.foldedBudget')
}

/** Props of one file's comparison body. */
export interface FileBodyProps {
  fileKey: string
  group: string
  entry: FileEntry
  repo: string
  rev: string | null
  nearFiles: RowMark
  folded: boolean
  foldReason: FoldReason | undefined
  request: DiffFetch
  revision: number
  backgroundDiffRevision: number | undefined
  split: boolean
  wrap: boolean
  diffStyle: DiffStyle
  onStage: FileStage | undefined
  stageDisabled: boolean
  onRegisterHunks: ((fileKey: string, handlers: (HunkHandler | null)[]) => void) | undefined
  onRegisterSelectionClear: ((fileKey: string, clear: (() => boolean) | null) => void) | undefined
  /** Report the line commands of the file's comparisons, in source order. */
  onRegisterLines: ((fileKey: string, commands: LineCommands[]) => void) | undefined
  onLineRange: ((fileKey: string, event: LineRangeEvent) => void) | undefined
  onInteractionChange: ((fileKey: string, interacting: boolean) => void) | undefined
  interacting: boolean
  /** Read the full texts that fill gaps; absent when the repository cannot. */
  requestContent: ContentFetch | undefined
  /** The unchanged lines this file expanded. */
  contextRanges: readonly LineRange[] | undefined
  onSetContext: ((fileKey: string, ranges: LineRange[]) => void) | undefined
  /** Whether this file shows every gap its line cap allows. */
  whole: boolean
  /** Whether the file asked to be read whole but the node's line budget kept it to its changes. */
  wholeLimited: boolean
  /** Report the context lines a whole-file reading adds, or null when this file cannot be read whole. */
  onReportWhole: ((fileKey: string, lines: number | null) => void) | undefined
  onRendered?: () => void
  t: Translate
  locale: string | undefined
}

/**
 * One file's comparison, or the reason it is folded.
 *
 * The comparison is requested when the file is both unfolded and near the
 * viewport. A placeholder holds the estimated height until then, so rows below
 * do not jump when the answer arrives.
 */
export const FileBody = memo(function FileBody({
  fileKey, group, entry, repo, rev, nearFiles, folded, foldReason, request, revision, backgroundDiffRevision,
  split, wrap, diffStyle, onStage, stageDisabled, onRegisterHunks, onRegisterSelectionClear, onRegisterLines, onLineRange, onInteractionChange,
  interacting, requestContent, contextRanges, onSetContext, whole, wholeLimited, onReportWhole, onRendered, t, locale,
}: FileBodyProps) {
  const near = useRowMark(nearFiles, fileKey)
  const {
    answer,
    results,
    combined,
    targetChanged,
    backgroundUpdate,
    selectionScope,
    diffContext,
    separateContext,
    retry,
    registerSourceHunks,
    registerSourceClear,
    registerSourceLines,
    reportLineRange,
    reportSourceInteraction,
  } = useFileComparison({
    fileKey, group, entry, repo, rev, near, folded, request, revision, backgroundDiffRevision, interacting,
    onRegisterHunks, onRegisterSelectionClear, onRegisterLines, onLineRange, onInteractionChange,
    requestContent, contextRanges, onSetContext, whole, wholeLimited, onReportWhole, onRendered,
  })

  if (folded) {
    if (foldReason === undefined) return null
    return <p className="vcs-tree-folded">{foldedText(foldReason, entry, t, locale)}</p>
  }
  if (answer === null) {
    // A card far from the viewport waits for nothing yet, and its outline would keep pulsing out of sight.
    return (
      <div className="vcs-tree-placeholder" style={{ height: `${estimateHeight(entry)}px` }}>
        {near
          ? <FileDiff state="loading" split={split} wrap={wrap} diffStyle={diffStyle} retry={() => undefined} t={t} locale={locale} />
          : null}
      </div>
    )
  }
  const busy = stageDisabled || answer.request.load !== request || answer.request.revision !== revision
    || (targetChanged && !backgroundUpdate)
  const isStagingTarget = (target: DiffTarget): target is DiffTarget & { scope: 'staged' | 'unstaged' | 'untracked' } => (
    target.scope === 'staged' || target.scope === 'unstaged' || target.scope === 'untracked'
  )
  const stageLines = (target: DiffTarget): StageLines | undefined => onStage === undefined || !isStagingTarget(target)
    ? undefined
    : (fingerprint, lines, meta) => onStage(fileKey, { ...target, fingerprint, lines }, meta)
  if (combined !== null) {
    const stageSources: Partial<Record<DiffSide, StageSource>> = Object.fromEntries(results.map(({ source, diff }) => [source.scope, {
      fingerprint: diff!.lineStaging === true ? diff!.fingerprint : undefined,
      onStageLines: stageLines(source),
    }]))
    return (
      <FileDiff state={combined} split={split} wrap={wrap} diffStyle={diffStyle} retry={retry} stageSources={stageSources}
        stageDisabled={busy} showStageState={true} selectionScope={selectionScope} context={diffContext}
        onRegisterHunks={registerSourceHunks(0)} onRegisterSelectionClear={registerSourceClear(0)}
        onRegisterLines={registerSourceLines(0)} onLineRange={reportLineRange}
        onInteractionChange={reportSourceInteraction(0)} t={t} locale={locale} />
    )
  }
  const renderDiff = ({ status, diff, source }: DiffAnswerResult, sourceIndex: number) => (
    <FileDiff
      state={status === 'ready' ? diff : status}
      split={split}
      wrap={wrap}
      diffStyle={diffStyle}
      retry={retry}
      onStageLines={stageLines(source)}
      // Read-only scopes reach here too; FileDiff only reads the scope as a
      // staging side when line staging is enabled.
      stageScope={source.scope as DiffSide}
      stageDisabled={busy}
      showStageState={group === 'merged'}
      selectionScope={selectionScope}
      onRegisterHunks={registerSourceHunks(sourceIndex)}
      onRegisterSelectionClear={registerSourceClear(sourceIndex)}
      onRegisterLines={registerSourceLines(sourceIndex)}
      onLineRange={reportLineRange}
      onInteractionChange={reportSourceInteraction(sourceIndex)}
      context={results.length === 1 ? diffContext : canFillGaps(diff) ? separateContext : undefined}
      t={t}
      locale={locale}
    />
  )
  if (results.length === 1) return renderDiff(results[0], 0)
  return results.map((result, sourceIndex) => (
    <div className="vcs-diff-source" key={result.source.scope}>
      <div className="vcs-diff-source-label">{t(result.source.scope === 'staged' ? 'changes.staged' : 'changes.unstaged')}</div>
      {renderDiff(result, sourceIndex)}
    </div>
  ))
})

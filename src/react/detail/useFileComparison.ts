/**
 * Comparison loading, merged-diff composition, full-text gap fill, single
 * OID-mismatch reread, and whole-file budget reporting for one file card.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DiffTarget, StageRequest } from '../api.js'
import { MAX_RENDERED_LINES } from '../diff/FileDiff.js'
import type {
  ContextBlock, DiffContext, HunkHandler, InteractionChange, LineCommands, LineRangeChange, LineRangeEvent,
  RegisterHunks, RegisterLines, RegisterSelectionClear, StageMeta,
} from '../diff/FileDiff.js'
import { diffGaps, expandRange, knownLineCount, lastHunkLine, rangeLines, sameContent, textLines, wholeFileRanges } from '@miorin/workbench-ui/diff'
import type { Gap, LineRange } from '@miorin/workbench-ui/diff'
import { mergeDiffs } from '../diff/merge.js'
import { diffTargets } from './detail.js'
import { adoptComparison } from './comparison.js'
import type { ComparisonAnswer } from './comparison.js'
import { canFillGaps, contentKey, contentTarget } from './content.js'
import type { ContentFetch, ContentFetchResult } from './content.js'
import type { FileEntry } from './tree.js'
import type { ReadyDiff } from './ChangeTree.jsx'
import { getOrCreate } from './useTreeScrollAnchor.js'

/** One answer the queue gives for one comparison target. */
export type DiffFetchResult =
  | { status: 'ready'; diff: ReadyDiff }
  | { status: 'missing' | 'error'; diff: null }

/**
 * Ask for one target's comparison; the returned canceller drops it from the
 * queue. `fresh` skips the cached answer and replaces it.
 */
export type DiffFetch = (
  target: DiffTarget,
  answerRevision: number,
  worktreeRevision: number | undefined,
  onAnswer: (result: DiffFetchResult) => void,
  fresh?: boolean,
) => (() => void) | undefined

/** The identity of one comparison request; adopted into the next answer. */
export interface DiffComparison {
  load: DiffFetch
  repo: string
  revision: number
  worktreeRevision: number | undefined
  targetsKey: string
  attempt: number
}

/** One source's settled comparison, with the target it was asked for. */
export type DiffAnswerResult =
  | { target: string; source: DiffTarget; status: 'ready'; diff: ReadyDiff }
  | { target: string; source: DiffTarget; status: 'missing' | 'error'; diff: null }

/** One complete answer for every source of a file. */
export type DiffAnswer = ComparisonAnswer<DiffComparison, DiffAnswerResult>

/** Run one staging write from a file's comparison. */
export type FileStage = (fileKey: string, target: StageRequest, meta?: StageMeta) => Promise<boolean>

/** One file's full text as one answer gave it. */
interface ContentAnswer {
  key: string
  result: ContentFetchResult
}

/** Ranges of a file that expanded nothing. */
const NO_CONTEXT: readonly LineRange[] = Object.freeze([])

/** The identity of one comparison request. */
function targetKey(target: DiffTarget): string {
  return JSON.stringify([target.scope, target.path, target.oldPath, target.rev])
}

/** Why one full-text answer cannot fill a comparison's gaps, or undefined when it can. */
function contentBlock(result: ContentFetchResult, diff: { newOid: string; hunks: Parameters<typeof lastHunkLine>[0] }): ContextBlock | undefined {
  if (result.status === 'error') return 'error'
  const { content } = result
  if (content.kind === 'binary') return 'binary'
  if (content.kind === 'oversized') return 'oversized'
  if (content.kind !== 'text') return 'changed'
  if (content.conflict === true) return 'conflict'
  if (!sameContent(diff.newOid, content.oid) || content.lines < lastHunkLine(diff.hunks)) return 'changed'
  return undefined
}

export interface UseFileComparisonParams {
  fileKey: string
  group: string
  entry: FileEntry
  repo: string
  rev: string | null
  near: boolean
  folded: boolean
  request: DiffFetch
  revision: number
  backgroundDiffRevision: number | undefined
  interacting: boolean
  onRegisterHunks: ((fileKey: string, handlers: (HunkHandler | null)[]) => void) | undefined
  onRegisterSelectionClear: ((fileKey: string, clear: (() => boolean) | null) => void) | undefined
  onRegisterLines: ((fileKey: string, commands: LineCommands[]) => void) | undefined
  onLineRange: ((fileKey: string, event: LineRangeEvent) => void) | undefined
  onInteractionChange: ((fileKey: string, interacting: boolean) => void) | undefined
  requestContent: ContentFetch | undefined
  contextRanges: readonly LineRange[] | undefined
  onSetContext: ((fileKey: string, ranges: LineRange[]) => void) | undefined
  whole: boolean
  wholeLimited: boolean
  onReportWhole: ((fileKey: string, lines: number | null) => void) | undefined
  onRendered?: () => void
}

/** Load, merge, fill gaps, and report callbacks for one file card's comparison. */
export function useFileComparison({
  fileKey, group, entry, repo, rev, near, folded, request, revision, backgroundDiffRevision, interacting,
  onRegisterHunks, onRegisterSelectionClear, onRegisterLines, onLineRange, onInteractionChange,
  requestContent, contextRanges = NO_CONTEXT, onSetContext, whole, wholeLimited, onReportWhole, onRendered,
}: UseFileComparisonParams) {
  const [shown, setShown] = useState<DiffAnswer | null>(null)
  const [content, setContent] = useState<ContentAnswer | null>(null)
  const [contentAttempt, setContentAttempt] = useState(0)
  // The diff attempt that re-reads the comparison after its full text disagreed with it.
  const [reread, setReread] = useState<number | null>(null)
  const [loaded, setLoaded] = useState<DiffAnswer | null>(null)
  const [attempt, setAttempt] = useState(0)
  const targets = diffTargets(group, entry, rev)
  const targetsKey = targets.map(targetKey).join('\0')
  // A Jujutsu working copy uses commit targets. New snapshots have new SHAs,
  // so these cache entries can be shared with the immutable commit details.
  const worktreeRevision = rev === null ? backgroundDiffRevision : undefined
  const comparison = useMemo(() => ({ load: request, repo, revision, worktreeRevision, targetsKey, attempt }),
    [request, repo, revision, worktreeRevision, targetsKey, attempt])
  const answer = shown?.request.repo === repo ? shown : null
  const targetChanged = answer !== null && answer.request.targetsKey !== targetsKey
  const backgroundUpdate = answer !== null && answer.request.load === request && answer.request.revision === revision && (
    answer.request.worktreeRevision !== worktreeRevision
    || (rev !== null && backgroundDiffRevision !== undefined && targetChanged)
  )
  const selectionTargets = backgroundUpdate ? answer.request.targetsKey : targetsKey
  const selectionScope = useMemo(() => ({ request, revision, selectionTargets }), [request, revision, selectionTargets])
  const hunksBySourceRef = useRef(new Map<number, (HunkHandler | null)[]>())
  const clearBySourceRef = useRef(new Map<number, () => boolean>())
  const linesBySourceRef = useRef(new Map<number, LineCommands>())

  const publishHunks = useCallback(() => {
    if (onRegisterHunks === undefined) return
    const combinedList: (HunkHandler | null)[] = []
    const keys = [...hunksBySourceRef.current.keys()].sort((a, b) => a - b)
    for (const key of keys) combinedList.push(...(hunksBySourceRef.current.get(key) ?? []))
    onRegisterHunks(fileKey, combinedList)
  }, [fileKey, onRegisterHunks])

  const registerSourceHunks = useMemo(() => {
    const cache = new Map<number, RegisterHunks>()
    return (sourceIndex: number): RegisterHunks => getOrCreate(cache, sourceIndex, () => handlers => {
      if (handlers.length === 0) hunksBySourceRef.current.delete(sourceIndex)
      else hunksBySourceRef.current.set(sourceIndex, handlers)
      publishHunks()
    })
  }, [publishHunks])

  const registerSourceClear = useMemo(() => {
    const cache = new Map<number, RegisterSelectionClear>()
    return (sourceIndex: number): RegisterSelectionClear => getOrCreate(cache, sourceIndex, () => clearer => {
      if (clearer === null) clearBySourceRef.current.delete(sourceIndex)
      else clearBySourceRef.current.set(sourceIndex, clearer)
      if (onRegisterSelectionClear === undefined) return
      if (clearBySourceRef.current.size === 0) {
        onRegisterSelectionClear(fileKey, null)
      } else {
        onRegisterSelectionClear(fileKey, () => {
          let cleared = false
          for (const clear of clearBySourceRef.current.values()) {
            if (clear()) cleared = true
          }
          return cleared
        })
      }
    })
  }, [fileKey, onRegisterSelectionClear])

  const registerSourceLines = useMemo(() => {
    const cache = new Map<number, RegisterLines>()
    return (sourceIndex: number): RegisterLines => getOrCreate(cache, sourceIndex, () => commands => {
      if (commands === null) linesBySourceRef.current.delete(sourceIndex)
      else linesBySourceRef.current.set(sourceIndex, commands)
      const ordered = [...linesBySourceRef.current].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry)
      onRegisterLines?.(fileKey, ordered)
    })
  }, [fileKey, onRegisterLines])

  const reportLineRange = useMemo<LineRangeChange | undefined>(
    () => (onLineRange === undefined ? undefined : event => { onLineRange(fileKey, event) }),
    [fileKey, onLineRange],
  )

  const reportSourceInteraction = useMemo<(sourceIndex: number) => InteractionChange | undefined>(() => {
    if (onInteractionChange === undefined) return () => undefined
    const active = new Set<number>()
    const callbacks = new Map<number, InteractionChange>()
    return (sourceIndex: number): InteractionChange => getOrCreate(callbacks, sourceIndex, () => isInteracting => {
      if (isInteracting) active.add(sourceIndex)
      else active.delete(sourceIndex)
      onInteractionChange(fileKey, active.size > 0)
    })
  }, [fileKey, onInteractionChange])

  useLayoutEffect(() => {
    if (!folded) return undefined
    hunksBySourceRef.current.clear()
    clearBySourceRef.current.clear()
    linesBySourceRef.current.clear()
    onRegisterHunks?.(fileKey, [])
    onRegisterSelectionClear?.(fileKey, null)
    onRegisterLines?.(fileKey, [])
    return undefined
  }, [fileKey, folded, onRegisterHunks, onRegisterLines, onRegisterSelectionClear])

  useLayoutEffect(() => () => {
    hunksBySourceRef.current.clear()
    clearBySourceRef.current.clear()
    linesBySourceRef.current.clear()
    onRegisterHunks?.(fileKey, [])
    onRegisterSelectionClear?.(fileKey, null)
    onRegisterLines?.(fileKey, [])
  }, [fileKey, onRegisterHunks, onRegisterLines, onRegisterSelectionClear])

  useEffect(() => {
    if (folded || !near || loaded?.request === comparison) return undefined
    // Settle both sources together so a merged file cannot mix revisions.
    const results = new Map<string, DiffAnswerResult>()
    const fresh = reread === attempt
    const cancel = targets.map(target => request(target, revision, worktreeRevision, result => {
      results.set(target.scope, { ...result, target: targetKey(target), source: target })
      if (results.size === targets.length) {
        setLoaded({ results: targets.map(source => results.get(source.scope)!), request: comparison })
      }
    }, fresh))
    return () => { for (const stop of cancel) stop?.() }
    // `comparison` keys both `targets` and `loaded`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folded, near, comparison])

  useLayoutEffect(() => {
    const next = adoptComparison(shown, loaded, comparison, backgroundUpdate && interacting)
    if (next !== shown) setShown(next)
  }, [shown, loaded, comparison, backgroundUpdate, interacting])

  const results = answer?.results ?? []
  const combined = useMemo(() => {
    const [staged, unstaged] = results
    if (group !== 'merged' || staged?.diff?.kind !== 'text' || unstaged?.diff?.kind !== 'text'
      || staged.diff.indexOid === undefined || staged.diff.indexOid !== unstaged.diff.indexOid
      || staged.diff.hunks.length === 0 || unstaged.diff.hunks.length === 0 || staged.diff.coarse || unstaged.diff.coarse) return null
    // The combined comparison ends at the working tree, as the unstaged one does.
    const diff = { ...mergeDiffs(staged.diff, unstaged.diff), newOid: unstaged.diff.newOid }
    const length = diff.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
    return length <= MAX_RENDERED_LINES ? diff : null
  }, [results, group])

  const single = combined === null && results.length === 1 && results[0].status === 'ready' ? results[0] : null
  const fillable = combined ?? single?.diff ?? null
  const fillSource = combined !== null ? results[1]?.source : single?.source
  const fillTarget = requestContent === undefined || fillSource === undefined || !canFillGaps(fillable)
    ? null
    : contentTarget(fillSource)
  const conflicted = entry.conflict === true || (entry.status === 'U' && entry.untracked !== true)
  const fillOid = canFillGaps(fillable) ? fillable.newOid : ''
  const known = canFillGaps(fillable) ? knownLineCount(fillable.hunks) : undefined
  const hasGaps = canFillGaps(fillable) && (known === undefined || diffGaps(fillable.hunks, known).length > 0)
  const readable = fillTarget !== null
  const fillKey = fillTarget === null || conflicted || !hasGaps ? null : contentKey(repo, fillTarget, fillOid)
  const currentContent = content !== null && content.key === fillKey ? content : null

  useEffect(() => {
    if (folded || !near || fillKey === null || fillTarget === null || requestContent === undefined) return undefined
    if (content?.key === fillKey && content.result.status === 'ready' && contentAttempt === 0) return undefined
    return requestContent(fillTarget, fillOid, result => { setContent({ key: fillKey, result }) })
    // `fillKey` names the target and the object id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folded, near, fillKey, contentAttempt, requestContent])

  // A full text that disagrees with its comparison means the file changed
  // between the two reads. Read the comparison once more, bypassing its cache;
  // only a second disagreement says the file changed.
  const block = currentContent !== null && canFillGaps(fillable) ? contentBlock(currentContent.result, fillable) : undefined
  const mismatch = block === 'changed'
  const matched = currentContent !== null && block === undefined
  const rereading = reread !== null && (answer?.request.attempt ?? attempt) < reread
  useEffect(() => {
    if (matched && reread !== null) setReread(null)
    if (!mismatch || reread !== null) return
    const next = attempt + 1
    setReread(next)
    setAttempt(next)
    setContentAttempt(value => value + 1)
  }, [attempt, matched, mismatch, reread])

  const fullLines = useMemo(() => {
    if (currentContent === null || block !== undefined) return null
    const { result } = currentContent
    return result.status === 'ready' && result.content.kind === 'text' ? textLines(result.content.text) : null
  }, [block, currentContent])

  const diffContext = useMemo((): DiffContext | undefined => {
    if (!canFillGaps(fillable) || !hasGaps || !readable || onSetContext === undefined) return undefined
    const onExpand = (range: LineRange, gaps: readonly Gap[]) => {
      onSetContext(fileKey, expandRange(contextRanges, gaps, range))
    }
    const shared = { ranges: contextRanges, onExpand, whole, limited: wholeLimited ? 'stream' as const : undefined }
    if (conflicted) return { ...shared, lines: null, total: undefined, blocked: 'conflict' }
    if (currentContent === null || rereading) return { ...shared, lines: null, total: undefined }
    if (fullLines === null) {
      return {
        ...shared, lines: null, total: undefined, blocked: contentBlock(currentContent.result, fillable) ?? 'error',
        onRetry: () => { setContentAttempt(value => value + 1) },
      }
    }
    return { ...shared, lines: fullLines, total: fullLines.length }
  }, [conflicted, contextRanges, currentContent, fileKey, fillable, fullLines, hasGaps, onSetContext, readable, rereading,
    whole, wholeLimited])

  const wholeLines = useMemo(() => {
    if (diffContext === undefined || diffContext.blocked !== undefined || !canFillGaps(fillable)) return null
    const hunkLines = fillable.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
    if (hunkLines >= MAX_RENDERED_LINES) return null
    const gaps = diffGaps(fillable.hunks, fullLines?.length ?? known)
    return rangeLines(wholeFileRanges(gaps, contextRanges, MAX_RENDERED_LINES - hunkLines).ranges)
  }, [contextRanges, diffContext, fillable, fullLines, known])
  useEffect(() => { onReportWhole?.(fileKey, folded ? null : wholeLines) }, [fileKey, folded, onReportWhole, wholeLines])
  useEffect(() => () => { onReportWhole?.(fileKey, null) }, [fileKey, onReportWhole])

  const drawn = !folded && answer !== null && (diffContext === undefined || diffContext.lines !== null || diffContext.blocked !== undefined)
  useLayoutEffect(() => { if (drawn) onRendered?.() }, [drawn, onRendered])

  const separateContext = useMemo((): DiffContext | undefined => (
    combined !== null || requestContent === undefined || onSetContext === undefined || results.length < 2
      ? undefined
      : { lines: null, total: undefined, ranges: NO_CONTEXT, blocked: 'separate', onExpand: () => undefined }
  ), [combined, onSetContext, requestContent, results.length])

  const retry = () => { setAttempt(value => value + 1) }

  return {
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
  }
}

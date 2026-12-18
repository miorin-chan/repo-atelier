/**
 * One file's full text at one version, as a source card in the change tree shows it.
 *
 * The card reads the text itself and, for a file the node changed, the node's
 * comparison of it, from which it marks the lines the node added or rewrote
 * and where it deleted lines. A text renders 5,000 lines at a time; the rest
 * follow on request up to the read limit. Texts of a commit or a stash never
 * change, so they are kept for the page; a working tree's are read again when
 * the working tree changes.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Translate } from '../translate.js'
import type { Api, ContentTarget, DiffTarget, FileContent } from '../api.js'
import { formatCount, formatPlural, shortSha } from '../format.js'
import { Button, hasHostTooltip, languageForPath, useCodeHighlighter, useDelegatedTooltip } from '../primitives.js'
import type { HighlightSpan } from '../primitives.js'
import { mergeDiffs } from '../diff/merge.js'
import { isValidDiff } from '../diff/FileDiff.js'
import type { VcsTextDiff } from '../diff/FileDiff.js'
import type { DiffFetchResult } from './ChangeTree.jsx'
import { DIFF_CACHE_LIMIT, diffCacheKey, rememberLru } from './detail.js'
import { changeMarks, TEXT_SEGMENT } from './browse.js'
import type { FileVersion } from './browse.js'

/** Texts of immutable versions kept for the page. */
const TEXT_CACHE_MAX = 200
const textCache = new Map<string, FileContent>()

/** Read one file of a version. A stash keeps untracked files in a second commit. */
export async function readVersionFile(api: Api, repo: string, version: FileVersion, path: string, signal: AbortSignal): Promise<FileContent> {
  const key = JSON.stringify([repo, version.scope, version.rev, path])
  const kept = version.scope === 'worktree' ? undefined : textCache.get(key)
  if (kept !== undefined) return kept
  const target: ContentTarget = version.scope === 'worktree' ? { scope: 'worktree', path } : { scope: version.scope, path, rev: version.rev }
  let content = await api.file(repo, target, signal)
  if (content.kind === 'missing' && version.scope === 'stash') {
    content = await api.file(repo, { scope: 'stash-untracked', path, rev: version.rev }, signal)
  }
  if (version.scope !== 'worktree') rememberLru(textCache, key, content, TEXT_CACHE_MAX)
  return content
}

/** Where a comparison answer can come from: the change view's cache, at the revisions it reads. */
export interface ChangeSource {
  cache?: Map<string, DiffFetchResult> | undefined
  revision: number
  worktreeRevision: number | undefined
}

/**
 * The comparison the node made of one file, merged when it has two parts.
 * Answers come from and go to the change view's cache, so a file read in one
 * view is not read again in the other.
 */
export async function readFileChange(
  api: Api, repo: string, targets: readonly DiffTarget[], signal: AbortSignal, source?: ChangeSource,
): Promise<VcsTextDiff | null> {
  const diffs = await Promise.all(targets.map(async target => {
    const key = source === undefined ? null : diffCacheKey(repo, target, source.revision, source.worktreeRevision)
    const cached = key === null ? undefined : source?.cache?.get(key)
    if (cached !== undefined) return cached.diff
    const diff = await api.diff(repo, target, signal)
    if (!isValidDiff(diff)) return null
    if (key !== null) rememberLru(source?.cache, key, { status: 'ready', diff } as DiffFetchResult, DIFF_CACHE_LIMIT)
    return diff
  }))
  const texts = diffs.filter((diff): diff is VcsTextDiff => diff?.kind === 'text')
  if (texts.length !== diffs.length || texts.length === 0) return null
  return texts.length === 2 ? mergeDiffs(texts[0], texts[1]) : texts[0]
}

/** Split a text into lines the way a diff numbers them. */
function textLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  return text.endsWith('\n') ? lines.slice(0, -1) : lines
}

/** One read's answer, as the card shows it. */
type TextState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready', content: FileContent }

export interface FileTextProps {
  api: Api
  repo: string
  version: FileVersion
  path: string
  /** Changes when a working tree changes, so its text is read again; constant for other versions. */
  freshness: string
  /** The node added the file: every line is new, with no comparison to read. */
  allChanged?: boolean
  diffTargets?: readonly DiffTarget[] | undefined
  changeSource?: ChangeSource | undefined
  wrap: boolean
  /** A navigation request can land beyond the first segment. */
  targetLine?: number | null
  fileKey?: string
  /** Report the text so the card head can copy it; null while there is none. */
  onText?: (key: string, text: string | null) => void
  /** Empty and unavailable versions also finish a pending cursor move. */
  onRendered?: () => void
  /** Show a changed line in the change view. */
  onShowChange?: (path: string, line: number) => void
  /** Make each line a keyboard stop of the change tree, numbered by its new-side line. */
  stops?: boolean
  t: Translate
  locale?: string
}

/** Render one file's full text with line numbers, highlighting, and change marks. */
export function FileText({
  api, repo, version, path, freshness, allChanged = false, diffTargets, changeSource, wrap, fileKey = path, targetLine,
  onText, onRendered, onShowChange, stops = false,
  t, locale,
}: FileTextProps) {
  const [state, setState] = useState<TextState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [segments, setSegments] = useState(1)
  const [diff, setDiff] = useState<VcsTextDiff | null>(null)
  const targetsKey = JSON.stringify(diffTargets ?? [])

  useEffect(() => {
    const controller = new AbortController()
    setState(previous => (previous.status === 'ready' ? previous : { status: 'loading' }))
    readVersionFile(api, repo, version, path, controller.signal).then(content => {
      if (!controller.signal.aborted) setState({ status: 'ready', content })
    }).catch(() => {
      if (!controller.signal.aborted) setState({ status: 'error' })
    })
    return () => { controller.abort() }
  }, [api, attempt, freshness, path, repo, version.rev, version.scope]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const targets = JSON.parse(targetsKey) as DiffTarget[]
    if (targets.length === 0) {
      setDiff(null)
      return undefined
    }
    const controller = new AbortController()
    readFileChange(api, repo, targets, controller.signal, changeSource).then(answer => {
      if (!controller.signal.aborted) setDiff(answer)
    }).catch(() => {
      if (!controller.signal.aborted) setDiff(null)
    })
    return () => { controller.abort() }
  }, [api, freshness, repo, targetsKey])

  const content = state.status === 'ready' ? state.content : null
  const text = content?.kind === 'text' ? content.text : null
  useEffect(() => {
    onText?.(fileKey, text)
    return () => { onText?.(fileKey, null) }
  }, [onText, fileKey, text])

  const lines = useMemo(() => (text === null ? [] : textLines(text)), [text])
  const shown = Math.min(lines.length, segments * TEXT_SEGMENT)
  const highlight = useCodeHighlighter(languageForPath(path))
  const spans = useMemo<HighlightSpan[][] | undefined>(
    () => (shown === 0 ? undefined : highlight(lines.slice(0, shown).join('\n'))),
    [highlight, lines, shown],
  )
  const marks = useMemo(() => changeMarks(diff?.hunks ?? []), [diff])

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const readyText = state.status === 'ready' && state.content.kind === 'text' && lines.length > 0
  useDelegatedTooltip(bodyRef, 'data-vcs-tip', 250, readyText)
  const hostTooltip = hasHostTooltip()

  useEffect(() => {
    if (state.status === 'loading') return
    const needed = Math.min(lines.length, targetLine ?? 0)
    if (needed > shown) setSegments(Math.ceil(needed / TEXT_SEGMENT))
    else onRendered?.()
  }, [lines.length, onRendered, shown, state.status, targetLine])

  if (state.status === 'loading') {
    return <p className="vcs-file-status vcs-skeleton" aria-busy="true">{t('browse.loadingFile')}</p>
  }
  if (state.status === 'error') {
    return (
      <p className="vcs-file-status">
        {t('browse.fileError')}
        <Button onClick={() => { setAttempt(value => value + 1) }}>{t('error.retry')}</Button>
      </p>
    )
  }
  const answer = state.content
  if (answer.kind !== 'text') {
    let message: string
    switch (answer.kind) {
      case 'binary': message = t('browse.binary'); break
      case 'oversized': message = t('browse.oversized'); break
      case 'symlink': message = answer.target === undefined ? t('browse.symlink') : t('browse.symlinkTo', { target: answer.target }); break
      case 'submodule': message = answer.commit === null ? t('browse.submodule') : t('browse.submoduleAt', { commit: shortSha(answer.commit) }); break
      default: message = t('browse.missing')
    }
    return <p className="vcs-file-status">{message}</p>
  }
  if (lines.length === 0) return <p className="vcs-file-status">{t('browse.empty')}</p>

  const rows = []
  for (let at = 0; at < shown; at += 1) {
    const line = at + 1
    const changed = allChanged || marks.changed.has(line)
    const deleted = marks.deletedBefore.has(line)
    const lineSpans = spans?.[at]
    const markLabel = changed || deleted ? t(changed ? 'browse.showChange' : 'browse.showDeletion') : undefined
    rows.push(
      <div
        key={line}
        className="vcs-file-line"
        tabIndex={-1}
        data-file-line={line}
        data-diff-stop={stops ? 'line' : undefined}
        data-diff-line={stops ? 'source' : undefined}
        data-diff-new={stops ? line : undefined}
        data-file-changed={changed ? '' : undefined}
        data-file-deleted={deleted ? '' : undefined}
      >
        <span className="vcs-diff-number">{line}</span>
        {changed || deleted ? (
          <button
            type="button"
            className="vcs-file-mark"
            tabIndex={-1}
            aria-label={markLabel}
            title={hostTooltip ? undefined : markLabel}
            data-vcs-tip={hostTooltip ? markLabel : undefined}
            onClick={onShowChange === undefined ? undefined : () => { onShowChange(path, line) }}
          />
        ) : <span className="vcs-file-mark" aria-hidden="true" />}
        <span className="vcs-diff-text" data-diff-code={lineSpans === undefined ? undefined : ''}>
          {lineSpans === undefined ? lines[at] : lineSpans.map((span, index) => <span key={index} style={span.style}>{span.text}</span>)}
        </span>
      </div>,
    )
  }
  // A deletion after the last line sits under it.
  const deletedAtEnd = marks.deletedBefore.has(lines.length + 1) && shown === lines.length
  return (
    <div className="vcs-diff-root">
      <div ref={bodyRef} className="vcs-diff-body vcs-file-body" data-review-view="unified" data-review-wrap={wrap || undefined}>
        {rows}
        {deletedAtEnd ? <div className="vcs-file-line" data-file-deleted="" data-file-line-end=""><span className="vcs-diff-number" /><span className="vcs-file-mark" /></div> : null}
        {shown < lines.length ? (
          <p className="vcs-file-more">
            <Button onClick={() => { setSegments(value => value + 1) }}>
              {formatPlural(t, 'browse.showMore', Math.min(TEXT_SEGMENT, lines.length - shown), locale)}
            </Button>
            <span className="vcs-dim">{t('browse.linesShown', { shown: formatCount(shown, locale), total: formatCount(lines.length, locale) })}</span>
          </p>
        ) : null}
      </div>
    </div>
  )
}

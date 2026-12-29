/**
 * The finding half of the file layer: one search field above the version's
 * file tree. A query looks in the names and in the text of the files, and its
 * results take the tree's place. Opening a file by its name shows the tree
 * again, open at that file; opening a line keeps the results for the next one.
 */

import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, Ref } from 'react'
import { CONTENT_QUERY_MIN, matchRanges } from '../../core/content-search.js'
import type { ContentSearchAnswer } from '../../core/content-search.js'
import type { TreeSearchAnswer } from '../../core/tree.js'
import type { Api } from '../api.js'
import { formatPlural } from '../format.js'
import { Input, SearchIcon } from '../primitives.js'
import { IconButton, NewFileIcon, NewFolderIcon } from '../ui.jsx'
import { parentDir } from './browse.js'
import type { FileVersion } from './browse.js'
import { FileTree } from './FileTree.jsx'
import type { FileTreeControl, FileTreeProps } from './FileTree.jsx'
import { baseName } from './organize.js'

/** What the layer asks of the finder. */
export interface FileFinderControl {
  focusSearch(): void
  focusTree(): void
}

/** How long typing settles before a search runs. Reading every file costs more than reading their names. */
const NAME_DELAY_MS = 150
const CONTENT_DELAY_MS = 300

/** Name matches listed before the lines, so both groups are in view. */
const NAMES_FIRST = 8

/** One half of a search, with the query its answer belongs to. */
type SearchState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready', query: string, answer: T }

/** One result the arrow keys stop at. */
type SearchOption =
  | { kind: 'name', path: string }
  | { kind: 'more' }
  | { kind: 'line', path: string, line: number, text: string }

/** Run one search as the query settles. An older answer stays until the new one is there. */
function useSearch<T>(
  query: string, delay: number, read: (query: string, signal: AbortSignal) => Promise<T>, onAnswer?: () => void,
): SearchState<T> {
  const [state, setState] = useState<SearchState<T>>({ status: 'idle' })
  const answered = useRef(onAnswer)
  answered.current = onAnswer
  useEffect(() => {
    if (query === '') {
      setState({ status: 'idle' })
      return undefined
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setState(previous => (previous.status === 'ready' ? previous : { status: 'loading' }))
      read(query, controller.signal).then(answer => {
        if (controller.signal.aborted) return
        answered.current?.()
        setState({ status: 'ready', query, answer })
      }).catch(() => {
        if (!controller.signal.aborted) setState({ status: 'error' })
      })
    }, delay)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [delay, query, read])
  return state
}

export interface FileFinderProps extends Omit<FileTreeProps, 'hidden' | 'control'> {
  version: FileVersion
  query: string
  onQuery: (query: string) => void
  /** Open a file at one of its lines. */
  onOpenLine: (path: string, line: number, focusText: boolean) => void
  control: Ref<FileFinderControl>
}

/** Render the search field and, below it, the results or the tree. */
export function FileFinder({ query, onQuery, onOpenLine, control, ...tree }: FileFinderProps) {
  const { api, repo, version, path, onOpen, organizer, t, locale } = tree
  const text = query.trim()
  const searching = text !== ''
  const [active, setActive] = useState(0)
  const [allNames, setAllNames] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const treeRef = useRef<FileTreeControl | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const readers = useSearchReaders(api, repo, version)
  const names = useSearch(text, NAME_DELAY_MS, readers.names, () => {
    setActive(0)
    setAllNames(false)
  })
  const content = useSearch(text.length < CONTENT_QUERY_MIN ? '' : text, CONTENT_DELAY_MS, readers.content)

  const matches = names.status === 'ready' ? names.answer.matches : []
  const files = content.status === 'ready' ? content.answer.files : []
  const listed = allNames || files.length === 0 || matches.length <= NAMES_FIRST ? matches : matches.slice(0, NAMES_FIRST)
  const nameOptions: SearchOption[] = [
    ...listed.map(match => ({ kind: 'name' as const, path: match })), ...listed.length < matches.length ? [{ kind: 'more' as const }] : [],
  ]
  const options: SearchOption[] = [...nameOptions, ...files.flatMap(file => file.hits.map(hit => ({ kind: 'line' as const, path: file.path, ...hit })))]
  const at = Math.min(active, options.length - 1)

  useImperativeHandle(control, () => ({
    focusSearch() {
      inputRef.current?.focus({ preventScroll: true })
      inputRef.current?.select()
    },
    focusTree() {
      if (searching) inputRef.current?.focus({ preventScroll: true })
      else treeRef.current?.focus()
    },
  }))

  const choose = (index: number, focusText: boolean) => {
    const option = options[index]
    if (option === undefined) return
    setActive(index)
    if (option.kind === 'more') setAllNames(true)
    else if (option.kind === 'line') onOpenLine(option.path, option.line, focusText)
    else {
      onQuery('')
      // Choosing the opened file again shows it in the tree as well.
      treeRef.current?.reveal(option.path)
      onOpen(option.path, focusText)
    }
  }
  const step = (by: number) => {
    if (options.length === 0) return
    const next = (at + by + options.length) % options.length
    setActive(next)
    listRef.current?.querySelector(`[data-option="${next}"]`)?.scrollIntoView({ block: 'nearest' })
  }
  const onSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent?.isComposing === true) return
    if (event.key === 'Escape' && query !== '') onQuery('')
    else if (event.key === 'ArrowDown' && !searching) treeRef.current?.focus()
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') step(event.key === 'ArrowDown' ? 1 : -1)
    else if (event.key === 'Enter') {
      if (searching) choose(at, true)
      else if (path !== null) onOpen(path, true)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  const create = (folder: boolean) => {
    onQuery('')
    treeRef.current?.startCreate(folder)
  }

  /** One result row; a press on it leaves the keyboard in the search field. */
  const optionProps = (index: number) => ({
    id: `vcs-finder-option-${index}`,
    role: 'option',
    'aria-selected': index === at,
    'data-option': index,
    'data-active': index === at ? '' : undefined,
    onMouseDown: (event: { preventDefault(): void }) => { event.preventDefault() },
    onClick: () => { choose(index, false) },
  })
  let lineAt = nameOptions.length
  const pending = names.status === 'loading' || content.status === 'loading'
  const settled = names.status === 'ready' && (content.status === 'ready' || text.length < CONTENT_QUERY_MIN)
  const label = t('file.search')
  return (
    <div className="vcs-finder">
      <div className="vcs-finder-search" role="search">
        <Input
          ref={inputRef}
          icon={<SearchIcon />}
          type="search"
          value={query}
          placeholder={label}
          aria-label={label}
          aria-controls="vcs-finder-results"
          aria-activedescendant={options.length > 0 ? `vcs-finder-option-${at}` : undefined}
          onChange={event => { onQuery(event.currentTarget.value) }}
          onKeyDown={onSearchKey}
        />
        {organizer === null ? null : (
          <>
            <IconButton className="vcs-finder-create" label={t('file.newFile')} onClick={() => { create(false) }}><NewFileIcon /></IconButton>
            <IconButton className="vcs-finder-create" label={t('file.newFolder')} tooltipAlign="end" onClick={() => { create(true) }}><NewFolderIcon /></IconButton>
          </>
        )}
      </div>
      {!searching ? null : (
        <div ref={listRef} className="vcs-finder-list" id="vcs-finder-results" role="listbox" aria-label={t('browse.results')}>
          {nameOptions.length === 0 && names.status !== 'error' ? null : (
            <div role="group" aria-label={t('browse.names')}>
              <p className="vcs-finder-heading" aria-hidden="true">{t('browse.names')}</p>
              {names.status === 'error' ? <p className="vcs-note">{t('browse.searchError')}</p> : null}
              {nameOptions.map((option, index) => (option.kind === 'name' ? (
                <div key={option.path} className="vcs-finder-row vcs-finder-match" data-match={option.path} {...optionProps(index)}>
                  <span className="vcs-finder-name">{baseName(option.path)}</span>
                  <span className="vcs-finder-dir vcs-dim">{parentDir(option.path)}</span>
                </div>
              ) : (
                <div key="more" className="vcs-finder-row vcs-finder-match vcs-dim" data-more="" {...optionProps(index)}>
                  {formatPlural(t, 'browse.moreNames', matches.length - listed.length, locale)}
                </div>
              )))}
              {names.status === 'ready' && names.answer.truncated
                ? <p className="vcs-note">{formatPlural(t, 'browse.searchTruncated', names.answer.scanned, locale)}</p> : null}
            </div>
          )}
          {files.length === 0 && content.status !== 'error' ? null : (
            <div role="group" aria-label={t('browse.content')}>
              <p className="vcs-finder-heading" aria-hidden="true">{t('browse.content')}</p>
              {content.status === 'error' ? <p className="vcs-note">{t('browse.searchError')}</p> : null}
              {files.map(file => (
                <div key={file.path} role="presentation">
                  <p className="vcs-finder-file">
                    <span className="vcs-finder-name">{baseName(file.path)}</span>
                    <span className="vcs-finder-dir vcs-dim">{parentDir(file.path)}</span>
                  </p>
                  {file.hits.map(hit => (
                    <div key={hit.line} className="vcs-finder-row vcs-finder-line" data-line={`${file.path}:${hit.line}`} {...optionProps(lineAt++)}>
                      <span className="vcs-finder-number vcs-dim">{hit.line}</span>
                      <Highlighted text={hit.text} query={content.status === 'ready' ? content.query : ''} />
                    </div>
                  ))}
                </div>
              ))}
              {content.status === 'ready' && content.answer.truncated
                ? <p className="vcs-note">{formatPlural(t, 'browse.linesTruncated', options.length - nameOptions.length, locale)}</p> : null}
            </div>
          )}
          {pending ? <p className="vcs-note" role="status">{t('browse.searching')}</p>
            : settled && options.length === 0 ? <p className="vcs-note">{t('browse.noMatches')}</p> : null}
        </div>
      )}
      <FileTree {...tree} hidden={searching} control={treeRef} />
    </div>
  )
}

/** The two reads of a search over one version, each the same function while the version stays. */
function useSearchReaders(api: Api, repo: string, version: FileVersion): {
  names: (query: string, signal: AbortSignal) => Promise<TreeSearchAnswer>,
  content: (query: string, signal: AbortSignal) => Promise<ContentSearchAnswer>,
} {
  const { scope, rev } = version
  return useMemo(() => ({
    names: (query, signal) => api.treeSearch(repo, { scope, rev }, query, signal),
    content: (query, signal) => api.contentSearch(repo, { scope, rev }, query, signal),
  }), [api, repo, rev, scope])
}

/** A line with every match of the query marked. */
function Highlighted({ text, query }: { text: string, query: string }) {
  const ranges = matchRanges(text, query)
  return (
    <span className="vcs-finder-text">
      {ranges.map(({ from, to }, index) => [text.slice(ranges[index - 1]?.to ?? 0, from), <mark key={from}>{text.slice(from, to)}</mark>])}
      {text.slice(ranges.at(-1)?.to ?? 0)}
    </span>
  )
}

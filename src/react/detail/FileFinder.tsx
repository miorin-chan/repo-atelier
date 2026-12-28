/**
 * The finding half of the file layer: a file-name search above the version's
 * file tree. A query replaces the tree with its matches; opening one shows the
 * tree again, open at that file. A click opens a file and leaves the keyboard
 * in the tree, for the next one; Enter moves on into the text.
 */

import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, Ref } from 'react'
import type { Api } from '../api.js'
import { formatPlural, statusKey } from '../format.js'
import { BACK, DOWN, FORWARD, movement, pageStep, UP } from '../keys.js'
import { Input, SearchIcon, Tooltip } from '../primitives.js'
import type { Translate } from '../translate.js'
import { Chevron } from '../ui.jsx'
import { ancestorDirs, openTreeDirs, parentDir } from './browse.js'
import type { FileVersion } from './browse.js'
import { fileTreeRows, isTreeStop } from './file-tree.js'
import type { FileTreeStop } from './file-tree.js'
import { useListings } from './listings.js'
import type { FileEntry } from './tree.js'

/** What the layer asks of the finder. */
export interface FileFinderControl {
  focusSearch(): void
  focusTree(): void
}

/** How long typing settles before a search runs. */
const SEARCH_DELAY_MS = 150

/** Height of one tree row, in CSS pixels. */
const ROW_HEIGHT = 26

type SearchState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready', matches: string[], truncated: boolean, scanned: number }

export interface FileFinderProps {
  api: Api
  repo: string
  version: FileVersion
  /** Changes when a working tree changes, so its directories are listed again. */
  freshness: string
  /** The opened file. */
  path: string | null
  /** Open directories, each with its trailing slash. */
  dirs: readonly string[]
  onDirs: (dirs: string[]) => void
  /** What the step did to a file, if it changed it. */
  changeOf: (path: string) => FileEntry | undefined
  /** The files with unsaved edits. */
  drafts: ReadonlySet<string>
  onOpen: (path: string, focusText: boolean) => void
  control: Ref<FileFinderControl>
  t: Translate
  locale?: string | undefined
}

/** Render the search field and, below it, the matches or the tree. */
export function FileFinder({ api, repo, version, freshness, path, dirs, onDirs, changeOf, drafts, onOpen, control, t, locale }: FileFinderProps) {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<SearchState>({ status: 'idle' })
  const [match, setMatch] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const searching = query.trim() !== ''

  useEffect(() => {
    const text = query.trim()
    if (text === '') {
      setFound({ status: 'idle' })
      return undefined
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setFound(previous => (previous.status === 'ready' ? previous : { status: 'loading' }))
      api.treeSearch(repo, { scope: version.scope, rev: version.rev }, text, controller.signal).then(answer => {
        if (controller.signal.aborted) return
        setMatch(0)
        setFound({ status: 'ready', matches: answer.matches, truncated: answer.truncated, scanned: answer.scanned })
      }).catch(() => {
        if (!controller.signal.aborted) setFound({ status: 'error' })
      })
    }, SEARCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, query, repo, version.rev, version.scope])

  const { listings, request } = useListings(api, repo, version, freshness)
  const { rows, needed } = useMemo(() => fileTreeRows(listings, new Set(dirs)), [dirs, listings])
  const neededKey = JSON.stringify(needed)
  useEffect(() => { request(JSON.parse(neededKey) as string[]) }, [neededKey, request])

  const reveal = (file: string) => {
    const closed = ancestorDirs(file).filter(dir => !dirs.includes(dir))
    if (closed.length > 0) onDirs(openTreeDirs(dirs, closed))
  }
  const revealRef = useRef(reveal)
  revealRef.current = reveal
  // The tree shows the opened file, and the cursor stands on it until the reader moves it.
  const [cursor, setCursor] = useState(path)
  useLayoutEffect(() => {
    if (path === null) return
    setCursor(path)
    revealRef.current(path)
  }, [path])
  const stops = useMemo(() => rows.filter(isTreeStop), [rows])
  const at = Math.max(0, stops.findIndex(stop => stop.path === cursor))
  const rowElement = (stop: FileTreeStop) => (
    [...treeRef.current?.querySelectorAll<HTMLElement>('[data-tree-path]') ?? []].find(row => row.dataset.treePath === stop.path))
  const moveTo = (index: number) => {
    const stop = stops[Math.max(0, Math.min(index, stops.length - 1))]
    if (stop === undefined) return
    setCursor(stop.path)
    const row = rowElement(stop)
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
  }

  // Bring the opened file's row into view once its directory is listed.
  const revealed = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (searching || path === null || revealed.current === path) return
    const stop = stops.find(candidate => candidate.path === path)
    if (stop === undefined) return
    revealed.current = path
    const row = rowElement(stop)
    row?.scrollIntoView({ block: 'nearest' })
    // The keyboard waited on the tree for this row.
    const tree = treeRef.current
    if (tree !== null && tree.ownerDocument.activeElement === tree) row?.focus({ preventScroll: true })
  }, [path, searching, stops])

  const focusTree = () => {
    const listing = rows.some(row => row.kind === 'loading') && !stops.some(stop => stop.path === cursor)
    if (listing) treeRef.current?.focus({ preventScroll: true })
    else moveTo(at)
  }
  useImperativeHandle(control, () => ({
    focusSearch() {
      inputRef.current?.focus({ preventScroll: true })
      inputRef.current?.select()
    },
    focusTree() {
      if (searching) inputRef.current?.focus({ preventScroll: true })
      else focusTree()
    },
  }))

  const setExpanded = (dir: string, expanded: boolean) => {
    onDirs(expanded ? openTreeDirs(dirs, [dir]) : dirs.filter(open => open !== dir))
  }
  const choose = (chosen: string, focusText: boolean) => {
    setQuery('')
    // Choosing the opened file again shows it in the tree as well.
    reveal(chosen)
    onOpen(chosen, focusText)
  }

  const matches = found.status === 'ready' ? found.matches : []
  const onSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent?.isComposing === true) return
    if (event.key === 'Escape' && query !== '') {
      setQuery('')
    } else if (event.key === 'ArrowDown' && !searching) {
      focusTree()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (matches.length > 0) setMatch(value => (value + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
    } else if (event.key === 'Enter') {
      const chosen = searching ? matches[match] : path
      if (chosen !== undefined && chosen !== null) choose(chosen, true)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  const onTreeKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const stop = stops[at]
    if (stop === undefined) return
    const page = pageStep(event)
    const direction = movement(event)
    if (page !== 0) {
      moveTo(at + page * Math.max(1, Math.floor((treeRef.current?.clientHeight ?? 0) / ROW_HEIGHT) - 2))
    } else if (direction === UP || direction === DOWN) {
      moveTo(at + (direction === DOWN ? 1 : -1))
    } else if (direction === FORWARD) {
      if (stop.kind === 'dir' && !stop.expanded) setExpanded(stop.path, true)
      else if (stop.kind === 'dir' && (stops[at + 1]?.depth ?? 0) > stop.depth) moveTo(at + 1)
    } else if (direction === BACK) {
      if (stop.kind === 'dir' && stop.expanded) setExpanded(stop.path, false)
      else {
        const parent = stops.slice(0, at).map(candidate => candidate.depth < stop.depth).lastIndexOf(true)
        if (parent >= 0) moveTo(parent)
      }
    } else if (event.key === 'Home' || event.key === 'End') {
      moveTo(event.key === 'Home' ? 0 : stops.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (stop.kind === 'dir') setExpanded(stop.path, !stop.expanded)
      else choose(stop.path, event.key === 'Enter')
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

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
          aria-activedescendant={matches.length > 0 ? `vcs-finder-match-${match}` : undefined}
          onChange={event => { setQuery(event.currentTarget.value) }}
          onKeyDown={onSearchKey}
        />
      </div>
      {searching ? (
        <div className="vcs-finder-list" id="vcs-finder-results" role="listbox" aria-label={t('browse.results')}>
          {found.status === 'loading' ? <p className="vcs-note">{t('browse.searching')}</p> : null}
          {found.status === 'error' ? <p className="vcs-note">{t('browse.searchError')}</p> : null}
          {found.status === 'ready' && matches.length === 0 ? <p className="vcs-note">{t('browse.noMatches')}</p> : null}
          {matches.map((candidate, index) => (
            <div
              key={candidate}
              id={`vcs-finder-match-${index}`}
              role="option"
              aria-selected={index === match}
              className="vcs-finder-row vcs-finder-match"
              data-active={index === match ? '' : undefined}
              data-match={candidate}
              onMouseDown={event => { event.preventDefault() }}
              onClick={() => { choose(candidate, false) }}
            >
              <span className="vcs-finder-name">{candidate.slice(candidate.lastIndexOf('/') + 1)}</span>
              <span className="vcs-finder-dir vcs-dim">{parentDir(candidate)}</span>
            </div>
          ))}
          {found.status === 'ready' && found.truncated
            ? <p className="vcs-note">{formatPlural(t, 'browse.searchTruncated', found.scanned, locale)}</p> : null}
        </div>
      ) : (
        <div className="vcs-finder-list" ref={treeRef} role="tree" tabIndex={-1} aria-label={t('file.tree')} onKeyDown={onTreeKey}>
          {rows.map(row => {
            const style = { '--vcs-level': row.depth } as CSSProperties
            if (!isTreeStop(row)) {
              return (
                <p key={`${row.kind}:${row.path}`} className="vcs-finder-note vcs-dim" style={style} aria-busy={row.kind === 'loading' || undefined}>
                  {row.kind === 'more' ? formatPlural(t, 'file.more', row.count, locale)
                    : t(row.kind === 'loading' ? 'changes.loadingDirectory' : 'file.listError')}
                </p>
              )
            }
            const entry = row.kind === 'file' ? changeOf(row.path) : undefined
            const untracked = entry?.untracked === true
            return (
              <div
                key={row.path}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-expanded={row.kind === 'dir' ? row.expanded : undefined}
                aria-selected={row.path === path}
                className="vcs-finder-row"
                data-tree-path={row.path}
                data-active={row.path === path ? '' : undefined}
                tabIndex={row === stops[at] ? 0 : -1}
                style={style}
                onClick={() => {
                  setCursor(row.path)
                  if (row.kind === 'dir') setExpanded(row.path, !row.expanded)
                  else choose(row.path, false)
                }}
              >
                <span className="vcs-finder-slot">
                  {row.kind === 'dir' ? <Chevron open={row.expanded} /> : entry === undefined ? null : (
                    <>
                      <span className={`vcs-status ${untracked ? 'vcs-status-untracked' : `vcs-status-${entry.status}`}`} aria-hidden="true">
                        {entry.status}
                      </span>
                      <span className="vcs-sr-only">{t(statusKey(entry.status, untracked))}</span>
                    </>
                  )}
                </span>
                <span className="vcs-finder-name">{row.name}</span>
                {row.kind === 'file' && drafts.has(row.path) ? <DraftDot t={t} /> : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** The mark of a file with unsaved edits. */
export function DraftDot({ t }: { t: Translate }) {
  return (
    <Tooltip label={t('file.draft')} side="bottom" delayMs={250}>
      <span className="vcs-draft-dot">
        <span aria-hidden="true">●</span>
        <span className="vcs-sr-only">{t('file.draft')}</span>
      </span>
    </Tooltip>
  )
}

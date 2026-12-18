/**
 * The file view: one version of the repository as a tree, read one directory
 * at a time, with each open file's full text in a card below its row.
 *
 * It shares the change tree's rows, cards, sticky heads, and keys, but keeps
 * its state by path (`browse.ts`), so moving along the timeline swaps the
 * contents of the open files instead of closing them. A search box above the
 * tree finds any path of the version; choosing one opens the directories
 * above it. The view is read-only: it has no staging column and writes
 * nothing.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MutableRefObject, ReactNode } from 'react'
import type { Translate } from '../translate.js'
import type { Api, DiffTarget, TreeListing } from '../api.js'
import { formatCount, formatPlural, shortSha, statusKey } from '../format.js'
import { BACK, DOWN, FORWARD, UP, changeStep, findAncestor, hasAttr, isEditableTarget, movement, pageStep, rowStep, unmodified } from '../keys.js'
import { Input, SearchIcon, Tooltip } from '../primitives.js'
import { Chevron, CheckIcon, CopyIcon, IconButton, LineStat } from '../ui.jsx'
import {
  BROWSE_DIRS_MAX, BROWSE_FILES_MAX, ancestorDirs, browseKey, browseRows, changedDirCounts, compareBase, mapLine, parentDir,
  revealPath, sameVersion, withPaths,
} from './browse.js'
import type {
  BrowseAnchor, BrowseNavRow, BrowseRow, BrowseState, BrowseVersion, FileVersion, ListingState,
} from './browse.js'
import { rememberLru } from './detail.js'
import { FileText } from './FileText.jsx'
import type { ChangeSource } from './FileText.jsx'
import type { FileEntry } from './tree.js'

/** Listings of immutable versions kept for the page, by repository, version, and directory. */
const LISTING_CACHE_MAX = 200
const listingCache = new Map<string, TreeListing>()

/** Listing requests in flight at once. */
const LISTING_CONCURRENCY = 4

/** How long typing settles before a search runs. */
const SEARCH_DELAY_MS = 150

/** Height the sticky search box takes above the tree's rows. */
const SEARCH_HEIGHT = 40

/** The height of the sticky heads: the search box and one file head. */
const STICKY_HEIGHT = SEARCH_HEIGHT + 28

/** The height of one text line when layout does not report it. */
const LINE_HEIGHT = 28

/** Forget every kept listing; tests start from an empty cache. */
export function clearListingCache(): void {
  listingCache.clear()
}

/** What the detail pane drives in the file view from outside it. */
export interface FileViewControl {
  focusReading(): boolean
  restoreFocus(): boolean
  handleKeyDown(event: ReactKeyboardEvent<HTMLElement>): boolean
  /** Close every open file, keeping the directories. */
  collapseFiles(): void
  /** The path and line being read, for the change view to show. */
  readingLine(): { path: string, line: number | null } | null
}

/** One search's state as the box shows it. */
type SearchState =
  | { status: 'idle' }
  | { status: 'loading', query: string }
  | { status: 'error', query: string }
  | { status: 'ready', query: string, matches: string[], truncated: boolean, scanned: number }

export interface FileViewProps {
  api: Api
  repo: string
  version: FileVersion
  /** The change view's answers and the revisions they were read at; a working tree reads again when they move. */
  changeSource: ChangeSource
  changes: readonly FileEntry[]
  diffTargets: (entry: FileEntry) => DiffTarget[]
  browse: BrowseState
  onBrowse: (next: BrowseState) => void
  /** Record the reading line as the scroll moves it, without a state change. */
  onAnchor: (anchor: BrowseAnchor | null) => void
  wrap: boolean
  /** Whether a scroll moves the focused stop when it would leave the view; otherwise it stays put. */
  cursorInView?: boolean
  before?: ReactNode
  control: MutableRefObject<FileViewControl | null>
  onLeave: () => void
  /** Open the change view at a file and line this node changed. */
  onShowChange: (path: string, line: number | null) => void
  /** What leads the sticky search row, such as the tree's scope. */
  searchLead?: ReactNode
  t: Translate
  locale?: string
}

/** The key one directory listing is kept under. */
function listingKey(repo: string, version: FileVersion, path: string): string {
  return JSON.stringify([repo, version.scope, version.rev, path])
}

/** One vertical stop of the view: a row, or a line of an open file, with the file it belongs to. */
interface ViewStop {
  path: string
  element: HTMLElement
}

/** The first stop a test holds for, in stops ordered so that it fails and then holds; the length when none does. */
function firstStop(stops: readonly ViewStop[], holds: (stop: ViewStop) => boolean): number {
  let low = 0
  let high = stops.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (holds(stops[middle])) high = middle
    else low = middle + 1
  }
  return low
}

/** Render the file view of one version. */
export function FileView({
  api, repo, version, changeSource, changes, diffTargets, browse, onBrowse, onAnchor, wrap, cursorInView = true, before = null, control,
  onLeave, onShowChange, searchLead = null, t, locale,
}: FileViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const rowEls = useRef(new Map<string, HTMLElement>())
  const bodyEls = useRef(new Map<string, HTMLElement>())
  const texts = useRef(new Map<string, string>())
  const browseRef = useRef(browse)
  browseRef.current = browse
  // The reading line lives here between scrolls; the state hears of it through `onAnchor`.
  const anchorRef = useRef(browse.anchor)
  const lastAnchorProp = useRef(browse.anchor)
  if (lastAnchorProp.current !== browse.anchor) {
    lastAnchorProp.current = browse.anchor
    anchorRef.current = browse.anchor
  }
  /** Change the open paths, carrying the live reading line along. */
  const commitBrowse = useCallback((next: BrowseState) => {
    onBrowse(next.anchor === browseRef.current.anchor ? { ...next, anchor: anchorRef.current } : next)
  }, [onBrowse])
  // The version read here, named with its checkout so a reading line can be compared from another.
  const current = useMemo<BrowseVersion>(() => ({ scope: version.scope, rev: version.rev, root: repo }), [version.scope, version.rev, repo])
  const setAnchor = useCallback((anchor: BrowseAnchor) => {
    anchorRef.current = anchor
    onAnchor(anchor)
  }, [onAnchor])
  const [listings, setListings] = useState<Map<string, ListingState>>(() => new Map())
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState<SearchState>({ status: 'idle' })
  const [activeMatch, setActiveMatch] = useState(0)
  const [copied, setCopied] = useState<string | null>(null)
  const [anchorLine, setAnchorLine] = useState<{ path: string, line: number } | null>(null)
  const pendingFocus = useRef<string | null>(null)
  const restored = useRef(false)
  const freshness = version.scope === 'worktree' ? JSON.stringify([changeSource.revision, changeSource.worktreeRevision]) : ''
  const versionKey = JSON.stringify([repo, version.scope, version.rev, freshness])

  // Listing reads in flight and waiting, for the version on screen. A new
  // version or a changed working tree drops them and reads its listings again.
  const inflight = useRef(new Map<string, AbortController>())
  const waiting = useRef<string[]>([])
  useLayoutEffect(() => {
    setListings(new Map())
    return () => {
      for (const controller of inflight.current.values()) controller.abort()
      inflight.current.clear()
      waiting.current = []
    }
  }, [versionKey])

  const changeMap = useMemo(() => new Map(changes.map(entry => [entry.path, entry])), [changes])
  const counts = useMemo(() => changedDirCounts(changes), [changes])
  const dirs = useMemo(() => new Set(browse.dirs), [browse.dirs])
  const files = useMemo(() => new Set(browse.files), [browse.files])
  const kept = useMemo(
    () => [...new Set([...browse.files, ...browse.cursor === null ? [] : [browse.cursor]])],
    [browse.cursor, browse.files],
  )
  const { rows, needed } = useMemo(
    () => browseRows({ listings, dirs, files, kept, changes: changeMap, counts }),
    [changeMap, counts, dirs, files, kept, listings],
  )
  const navRows = useMemo(() => rows.filter((row): row is BrowseNavRow => row.kind === 'dir' || row.kind === 'file'), [rows])
  const cursorKey = browse.cursor === null ? navRows[0]?.key : browseKey(browse.cursor)
  const neededKey = JSON.stringify(needed)

  /** Start waiting reads while fewer than the limit are in flight. */
  const readerRef = useRef({ api, repo, version })
  readerRef.current = { api, repo, version }
  const pump = useCallback(() => {
    while (inflight.current.size < LISTING_CONCURRENCY && waiting.current.length > 0) {
      const path = waiting.current.shift()!
      const { api: reader, repo: root, version: at } = readerRef.current
      const controller = new AbortController()
      inflight.current.set(path, controller)
      reader.tree(root, { scope: at.scope, rev: at.rev, path }, controller.signal).then(
        (listing): ListingState => {
          if (at.scope !== 'worktree') {
            rememberLru(listingCache, listingKey(root, at, path), listing, LISTING_CACHE_MAX)
          }
          return { status: 'ready', listing }
        },
        (): ListingState => ({ status: 'error' }),
      ).then(state => {
        if (controller.signal.aborted) return
        inflight.current.delete(path)
        setListings(previous => new Map(previous).set(path, state))
        pump()
      })
    }
  }, [])

  // Read the open directories still missing: kept ones at once, the rest a few at a time.
  useEffect(() => {
    if (needed.length === 0) return
    const { repo: root, version: at } = readerRef.current
    const cached = (path: string) => (at.scope === 'worktree' ? undefined : listingCache.get(listingKey(root, at, path)))
    setListings(previous => {
      const next = new Map(previous)
      for (const path of needed) {
        const listing = cached(path)
        next.set(path, listing === undefined ? { status: 'loading' } : { status: 'ready', listing })
      }
      return next
    })
    waiting.current.push(...needed.filter(path => cached(path) === undefined
      && !inflight.current.has(path) && !waiting.current.includes(path)))
    pump()
  }, [neededKey, pump, versionKey]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Move the cursor, and focus its row when asked. */
  const setCursor = useCallback((path: string, focus: boolean) => {
    if (focus) pendingFocus.current = browseKey(path)
    if (browseRef.current.cursor !== path) commitBrowse({ ...browseRef.current, cursor: path })
    else if (focus) rowEls.current.get(browseKey(path))?.focus({ preventScroll: false })
  }, [commitBrowse])

  useLayoutEffect(() => {
    const key = pendingFocus.current
    if (key === null) return
    const element = rowEls.current.get(key)
    if (element === undefined) return
    pendingFocus.current = null
    element.focus({ preventScroll: true })
    element.scrollIntoView?.({ block: 'nearest' })
  })

  /** Open or close one row. */
  const toggle = useCallback((row: BrowseNavRow, open: boolean) => {
    const current = browseRef.current
    if (row.kind === 'dir') {
      // A folded chain stands for every directory it passes through.
      const base = row.path.slice(0, row.path.length - row.name.length - 1)
      const chain = [...ancestorDirs(row.path).filter(dir => dir.length > base.length), row.path]
      const next = open ? withPaths(current.dirs, chain, BROWSE_DIRS_MAX) : current.dirs.filter(dir => !chain.includes(dir))
      commitBrowse({ ...current, dirs: next, cursor: row.path })
      return
    }
    if (row.entry !== null && row.entry.type !== 'file') {
      commitBrowse({ ...current, cursor: row.path })
      return
    }
    const nextFiles = open ? withPaths(current.files, [row.path], BROWSE_FILES_MAX) : current.files.filter(path => path !== row.path)
    commitBrowse({ ...current, files: nextFiles, cursor: row.path })
  }, [commitBrowse])

  // The reading position follows the scroll: the first line on screen in an open file.
  const frame = useRef(0)
  const reportReading = useCallback(() => {
    const root = scrollRef.current
    if (root === null || !restored.current) return
    const reading = root.getBoundingClientRect().top + STICKY_HEIGHT
    for (const [path, body] of bodyEls.current) {
      const box = body.getBoundingClientRect()
      if (box.bottom <= reading || box.top > reading) continue
      const line = [...body.querySelectorAll<HTMLElement>('[data-file-line]')].find(row => row.getBoundingClientRect().bottom > reading)
      const number = Number(line?.getAttribute('data-file-line'))
      if (!Number.isSafeInteger(number) || number < 1) return
      const anchor = anchorRef.current
      if (anchor?.path === path && anchor.line === number && anchor.version !== null && sameVersion(anchor.version, current)) return
      setAnchor({ path, line: number, version: current })
      return
    }
  }, [current, setAnchor])
  const onScroll = () => {
    if (frame.current !== 0) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      reportReading()
      if (lastInput.current === 'scroll') keepCursorInView()
    })
  }
  useEffect(() => () => { cancelAnimationFrame(frame.current) }, [])

  // Wheel and trackpad scrolling is the reader's; a key scrolls only to show where it moved.
  const lastInput = useRef<'scroll' | 'keyboard'>('scroll')
  useEffect(() => {
    const root = scrollRef.current
    if (root === null) return undefined
    const markScrolled = () => { lastInput.current = 'scroll' }
    root.addEventListener('wheel', markScrolled, { passive: true })
    root.addEventListener('touchmove', markScrolled, { passive: true })
    return () => {
      root.removeEventListener('wheel', markScrolled)
      root.removeEventListener('touchmove', markScrolled)
    }
  }, [])

  // Carry the reading line from the version it was read at, through one
  // comparison of the file between the two versions however far apart they
  // are; without a comparison it stays the same number.
  useEffect(() => {
    const anchor = anchorRef.current
    if (anchor === null || !browseRef.current.files.includes(anchor.path)) {
      restored.current = true
      return undefined
    }
    const base = compareBase(anchor.version, current)
    if (base === null) {
      setAnchorLine({ path: anchor.path, line: anchor.line })
      return undefined
    }
    const controller = new AbortController()
    api.compare(repo, { path: anchor.path, base, version: current }, controller.signal).then(answer => {
      if (controller.signal.aborted) return
      setAnchorLine({ path: anchor.path, line: answer.kind === 'text' ? mapLine(answer.hunks, anchor.line, true) : anchor.line })
    }).catch(() => {
      if (!controller.signal.aborted) setAnchorLine({ path: anchor.path, line: anchor.line })
    })
    return () => { controller.abort() }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  /** Scroll so a line of an open file sits just below the sticky heads, clamped to the file; the line it reached. */
  const scrollToLine = useCallback((path: string, line: number): HTMLElement | null => {
    const root = scrollRef.current
    const body = bodyEls.current.get(path)
    if (root === null || body === undefined) return null
    const lines = body.querySelectorAll<HTMLElement>('[data-file-line]')
    if (lines.length === 0) return null
    const target = lines[Math.min(line, lines.length) - 1]
    root.scrollTop += target.getBoundingClientRect().top - root.getBoundingClientRect().top - STICKY_HEIGHT
    return target
  }, [])

  const onRendered = useCallback((path: string) => {
    const pending = anchorLine
    if (pending === null || pending.path !== path || restored.current) return
    const target = scrollToLine(path, pending.line)
    if (target === null) return
    restored.current = true
    setAnchor({ path, line: pending.line, version: current })
    // A cursor waiting on the file's row moves onto the line it came to read.
    if (target.ownerDocument.activeElement === rowEls.current.get(browseKey(path))) target.focus({ preventScroll: true })
  }, [anchorLine, current, scrollToLine, setAnchor])

  useLayoutEffect(() => {
    if (anchorLine === null || restored.current) return
    onRendered(anchorLine.path)
  })

  const onText = useCallback((path: string, text: string | null) => {
    if (text === null) texts.current.delete(path)
    else texts.current.set(path, text)
  }, [])

  const copyText = (path: string) => {
    const text = texts.current.get(path)
    if (text === undefined || navigator.clipboard?.writeText === undefined) return
    navigator.clipboard.writeText(text).then(() => {
      setCopied(path)
      setTimeout(() => { setCopied(value => (value === path ? null : value)) }, 1600)
    }).catch(() => { setCopied(null) })
  }

  // Search: a settled query asks the Host; the box lists the matches below it.
  useEffect(() => {
    const text = query.trim()
    if (text === '') {
      setSearch({ status: 'idle' })
      return undefined
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setSearch({ status: 'loading', query: text })
      api.treeSearch(repo, { scope: version.scope, rev: version.rev }, text, controller.signal).then(answer => {
        if (controller.signal.aborted) return
        setActiveMatch(0)
        setSearch({ status: 'ready', query: text, matches: answer.matches, truncated: answer.truncated, scanned: answer.scanned })
      }).catch(() => {
        if (!controller.signal.aborted) setSearch({ status: 'error', query: text })
      })
    }, SEARCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, query, repo, versionKey]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Open a found path and put the cursor on it. */
  const choose = (path: string) => {
    pendingFocus.current = browseKey(path)
    commitBrowse(revealPath(browseRef.current, path, true))
    setQuery('')
  }

  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const matches = search.status === 'ready' ? search.matches : []
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (matches.length === 0) return
      setActiveMatch(value => (value + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const path = matches[activeMatch]
      if (path !== undefined) choose(path)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (query !== '') setQuery('')
      else focusCursor()
    }
  }

  /** Focus the cursor row, or as soon as its listing draws it. */
  const focusCursor = () => {
    const key = cursorKey
    if (key === undefined) return false
    const element = rowEls.current.get(key)
    if (element === undefined) pendingFocus.current = key
    else element.focus({ preventScroll: false })
    return true
  }

  /** The lines of one open file, top to bottom. */
  const fileLines = (path: string): HTMLElement[] => [...(bodyEls.current.get(path)?.querySelectorAll<HTMLElement>('[data-file-line]') ?? [])]

  /** Every vertical stop in reading order: the rows, and the lines of open files under their rows. */
  const viewStops = (): ViewStop[] => navRows.flatMap(row => {
    const element = rowEls.current.get(row.key)
    const lines = row.kind === 'file' && row.expanded ? fileLines(row.path) : []
    return [...(element === undefined ? [] : [element]), ...lines].map(stop => ({ path: row.path, element: stop }))
  })

  /** The text line an element is or sits in, with its file and place among that file's lines. */
  const lineAt = (target: unknown): { path: string, at: number, lines: HTMLElement[] } | null => {
    const line = findAncestor(target, scrollRef.current, element => hasAttr(element, 'data-file-line'))
    if (line === null) return null
    const path = [...bodyEls.current].find(([, body]) => body.contains(line as Node))?.[0]
    if (path === undefined) return null
    const lines = fileLines(path)
    return { path, at: lines.indexOf(line as HTMLElement), lines }
  }

  /**
   * Put the cursor on one text line. `reveal` scrolls only when the line
   * leaves the view; `align` puts it right below the sticky heads.
   */
  const focusLine = (path: string, element: HTMLElement, placement: 'reveal' | 'align') => {
    if (browseRef.current.cursor !== path) commitBrowse({ ...browseRef.current, cursor: path })
    element.focus({ preventScroll: true })
    const root = scrollRef.current
    if (root === null) return
    const top = element.getBoundingClientRect().top - root.getBoundingClientRect().top
    const bottom = top + (element.offsetHeight || LINE_HEIGHT)
    if (placement === 'align' || top < STICKY_HEIGHT) root.scrollTop += top - STICKY_HEIGHT
    else if (bottom > root.clientHeight) root.scrollTop += Math.min(top - STICKY_HEIGHT, bottom - root.clientHeight)
  }

  /**
   * `]` / `[`: jump to the next or previous start of a change run, a changed
   * line after an unchanged one or a deletion mark, across open files.
   */
  const moveChange = (direction: number, rowIndex: number, from: number) => {
    const starts = navRows.flatMap((row, index) => {
      if (row.kind !== 'file' || !row.expanded) return []
      const lines = fileLines(row.path)
      return lines.flatMap((element, at) => (
        hasAttr(element, 'data-file-deleted') || (hasAttr(element, 'data-file-changed') && !hasAttr(lines[at - 1], 'data-file-changed'))
          ? [{ path: row.path, index, at, element }] : []
      ))
    })
    const after = (start: { index: number, at: number }) => start.index > rowIndex || (start.index === rowIndex && start.at > from)
    const before = (start: { index: number, at: number }) => start.index < rowIndex || (start.index === rowIndex && start.at < from)
    const target = direction > 0 ? starts.find(after) : starts.filter(before).at(-1)
    if (target !== undefined) focusLine(target.path, target.element, 'align')
  }

  /**
   * `J` / `K` and the paging keys: scroll almost a page and move the cursor as
   * far, keeping its place on screen; at either end of the view it goes the
   * rest of the way. Rows and the lines of open files are one list.
   */
  const movePage = (direction: number, from: HTMLElement | undefined) => {
    const root = scrollRef.current
    if (root === null || root.clientHeight <= 0) return
    const distance = Math.max(LINE_HEIGHT, root.clientHeight - LINE_HEIGHT * 2) * direction
    const viewTop = () => root.getBoundingClientRect().top
    const at = from === undefined ? undefined : from.getBoundingClientRect().top - viewTop()
    const shown = at !== undefined && at >= STICKY_HEIGHT && at < root.clientHeight
    const before = root.scrollTop
    const maxTop = typeof root.scrollHeight === 'number' ? Math.max(0, root.scrollHeight - root.clientHeight) : Number.POSITIVE_INFINITY
    root.scrollTop = Math.max(0, Math.min(maxTop, before + distance))
    const goal = (shown ? at : STICKY_HEIGHT) + distance - (root.scrollTop - before)
    const stops = viewStops()
    if (stops.length === 0) return
    const top = (stop: ViewStop) => stop.element.getBoundingClientRect().top - viewTop()
    // Going down, the lowest stop at or above the goal; going up, the first at
    // or below it, so `K` lands where `J` started.
    let low = Math.max(0, firstStop(stops, stop => top(stop) > goal) - 1)
    if (direction < 0 && low + 1 < stops.length && top(stops[low]) < goal) low += 1
    const current = stops.findIndex(stop => stop.element === from)
    // A page that holds no other stop still moves one.
    const target = stops[low === current ? Math.max(0, Math.min(stops.length - 1, current + direction)) : low]
    if (hasAttr(target.element, 'data-file-line')) focusLine(target.path, target.element, 'reveal')
    else setCursor(target.path, true)
  }

  /**
   * After a scroll the reader made, move the focused stop only when the scroll
   * would take it out of view: to the first stop below the sticky heads, or to
   * the last one above the bottom edge. The cursor here is the focus, so a view
   * without focus keeps it; with the setting off nothing moves.
   */
  const keepCursorInView = () => {
    const root = scrollRef.current
    const active = root?.ownerDocument.activeElement
    if (root === null || !cursorInView || active === null || active === undefined || !root.contains(active)) return
    const focused = active as HTMLElement
    if (!hasAttr(focused, 'data-file-line') && !hasAttr(focused, 'data-row-key')) return
    const viewTop = root.getBoundingClientRect().top
    const top = (element: HTMLElement) => element.getBoundingClientRect().top - viewTop
    // A wrapped line counts as shown while its first row is.
    const at = top(focused)
    if (at >= STICKY_HEIGHT && at + Math.min(LINE_HEIGHT, focused.offsetHeight || LINE_HEIGHT) <= root.clientHeight) return
    const stops = viewStops()
    const index = at < STICKY_HEIGHT
      ? firstStop(stops, stop => top(stop.element) >= STICKY_HEIGHT)
      : firstStop(stops, stop => top(stop.element) + LINE_HEIGHT > root.clientHeight) - 1
    const target = stops[index]
    if (target === undefined || target.element === focused) return
    if (browseRef.current.cursor !== target.path) commitBrowse({ ...browseRef.current, cursor: target.path })
    target.element.focus({ preventScroll: true })
  }

  /** Keys on a text line: `j` / `k` walk the lines, `[` / `]` the changes; Enter, Space and `h` fold the file. */
  const handleLineKey = (event: ReactKeyboardEvent<HTMLElement>, line: { path: string, at: number, lines: HTMLElement[] }): boolean => {
    const rowIndex = navRows.findIndex(row => row.kind === 'file' && row.path === line.path)
    const row = navRows[rowIndex]
    if (row === undefined) return false
    const change = changeStep(event)
    if (change !== 0) {
      event.preventDefault()
      moveChange(change, rowIndex, line.at)
      return true
    }
    const page = pageStep(event)
    if (page !== 0) {
      event.preventDefault()
      movePage(page, line.lines[line.at])
      return true
    }
    const rowMove = rowStep(event)
    if (rowMove !== 0) {
      event.preventDefault()
      const next = navRows[Math.max(0, Math.min(navRows.length - 1, rowIndex + rowMove))]
      if (next !== undefined) setCursor(next.path, true)
      return true
    }
    const direction = movement(event)
    if (direction === DOWN || direction === UP) {
      event.preventDefault()
      const next = line.lines[line.at + (direction === DOWN ? 1 : -1)]
      if (next !== undefined) focusLine(line.path, next, 'reveal')
      else if (direction === UP) setCursor(line.path, true)
      else if (navRows[rowIndex + 1] !== undefined) setCursor(navRows[rowIndex + 1].path, true)
      return true
    }
    if (direction === BACK || ((event.key === 'Enter' || event.key === ' ') && unmodified(event))) {
      event.preventDefault()
      toggle(row, false)
      pendingFocus.current = row.key
      return true
    }
    if (direction === FORWARD) {
      event.preventDefault()
      return true
    }
    return false
  }

  /** The tree's own keys: rows, lines, opening, closing, and the search box. */
  const handleKey = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
    if (event.defaultPrevented || isEditableTarget(event.target)) return false
    lastInput.current = 'keyboard'
    if (event.key === '/' && unmodified(event)) {
      event.preventDefault()
      searchRef.current?.focus()
      return true
    }
    const line = lineAt(event.target)
    if (line !== null && line.at >= 0 && handleLineKey(event, line)) return true
    // Keys act on the row they come from, else on the cursor.
    const from = findAncestor(event.target, scrollRef.current, element => hasAttr(element, 'data-row-key'))
    const fromKey = from === null ? undefined : (from as HTMLElement).getAttribute('data-row-key') ?? undefined
    const index = navRows.findIndex(row => row.key === (fromKey ?? cursorKey))
    const row = navRows[index]
    const change = changeStep(event)
    if (change !== 0) {
      event.preventDefault()
      moveChange(change, index, -1)
      return true
    }
    const page = pageStep(event)
    if (page !== 0) {
      event.preventDefault()
      movePage(page, row === undefined ? undefined : rowEls.current.get(row.key))
      return true
    }
    const rowMove = rowStep(event)
    const direction = movement(event)
    if (rowMove !== 0) {
      event.preventDefault()
      const next = navRows[Math.max(0, Math.min(navRows.length - 1, index + rowMove))]
      if (next !== undefined) setCursor(next.path, true)
      return true
    }
    if (direction === UP || direction === DOWN) {
      event.preventDefault()
      // An open file's lines sit between its row and the next one.
      const inside = direction === DOWN ? (row?.kind === 'file' && row.expanded ? row : undefined) : navRows[index - 1]
      const lines = inside?.kind === 'file' && inside.expanded ? fileLines(inside.path) : []
      if (inside !== undefined && lines.length > 0) {
        focusLine(inside.path, direction === DOWN ? lines[0] : lines[lines.length - 1], 'reveal')
        return true
      }
      const next = navRows[Math.max(0, Math.min(navRows.length - 1, index + (direction === DOWN ? 1 : -1)))]
      if (next !== undefined) setCursor(next.path, true)
      return true
    }
    if (unmodified(event) && (event.key === 'Home' || event.key === 'End')) {
      event.preventDefault()
      const next = event.key === 'Home' ? navRows[0] : navRows[navRows.length - 1]
      if (next !== undefined) setCursor(next.path, true)
      return true
    }
    if (row === undefined) return false
    if (direction === FORWARD) {
      event.preventDefault()
      if (!row.expanded && !row.missing) toggle(row, true)
      else if (navRows[index + 1] !== undefined) setCursor(navRows[index + 1].path, true)
      return true
    }
    if (direction === BACK) {
      event.preventDefault()
      if (row.expanded && !row.missing) toggle(row, false)
      else {
        const up = navRows.slice(0, index).reverse().find(candidate => candidate.kind === 'dir' && candidate.depth < row.depth)
        if (up !== undefined) setCursor(up.path, true)
        else onLeave()
      }
      return true
    }
    if ((event.key === 'Enter' || event.key === ' ') && unmodified(event)) {
      event.preventDefault()
      if (!row.missing) toggle(row, !row.expanded)
      return true
    }
    return false
  }

  useLayoutEffect(() => {
    control.current = {
      focusReading: focusCursor,
      restoreFocus: focusCursor,
      handleKeyDown(event) {
        if (handleKey(event)) {
          return true
        }
        return false
      },
      collapseFiles() {
        commitBrowse({ ...browseRef.current, files: [] })
      },
      readingLine() {
        // A cursor on a text line names its line exactly.
        const focused = lineAt(scrollRef.current?.ownerDocument.activeElement)
        const number = Number(focused === null ? undefined : focused.lines[focused.at]?.getAttribute('data-file-line'))
        if (focused !== null && Number.isSafeInteger(number) && number > 0) return { path: focused.path, line: number }
        const anchor = anchorRef.current
        const cursor = browseRef.current.cursor
        if (anchor?.version != null && sameVersion(anchor.version, current) && (cursor === null || cursor === anchor.path)) {
          return { path: anchor.path, line: anchor.line }
        }
        return cursor === null ? null : { path: cursor, line: null }
      },
    }
    return () => { control.current = null }
  })

  const levelStyle = (depth: number) => ({ '--vcs-level': depth }) as CSSProperties
  const bindRow = (key: string) => (element: HTMLElement | null) => {
    if (element === null) rowEls.current.delete(key)
    else rowEls.current.set(key, element)
  }
  const bindBody = (path: string) => (element: HTMLElement | null) => {
    if (element === null) bodyEls.current.delete(path)
    else bodyEls.current.set(path, element)
  }
  const rowProps = (row: BrowseNavRow) => ({
    'data-row-key': row.key,
    'data-browse-path': row.path,
    tabIndex: row.key === cursorKey ? 0 : -1,
    ref: bindRow(row.key),
    'aria-current': row.key === cursorKey ? 'location' as const : undefined,
    onFocus: () => { if (browseRef.current.cursor !== row.path) commitBrowse({ ...browseRef.current, cursor: row.path }) },
  })

  const renderRow = (row: BrowseRow): ReactNode => {
    switch (row.kind) {
      case 'loading':
        return (
          <div key={row.key} className="vcs-tree-row vcs-tree-loading vcs-skeleton" role="status" aria-busy="true" style={levelStyle(row.depth)}>
            <span className="vcs-sr-only">{t('changes.loadingDirectory')}</span>
            <span className="vcs-skeleton-shape vcs-skeleton-glyph" />
            <span className="vcs-skeleton-shape vcs-skeleton-bar" style={{ width: '40%' }} />
          </div>
        )
      case 'error':
        return (
          <div key={row.key} className="vcs-tree-row vcs-browse-note" role="alert" style={levelStyle(row.depth)}>
            <span>{t('browse.dirError')}</span>
            <button type="button" className="vcs-link-button" onClick={() => {
              setListings(previous => {
                const next = new Map(previous)
                next.delete(row.path)
                return next
              })
            }}>{t('error.retry')}</button>
          </div>
        )
      case 'more':
        return (
          <div key={row.key} className="vcs-tree-row vcs-browse-note vcs-dim" style={levelStyle(row.depth)}>
            {formatPlural(t, 'browse.moreEntries', row.hidden, locale)}
          </div>
        )
      case 'dir':
        return (
          <div key={row.key} className="vcs-tree-dir" style={levelStyle(row.depth)} data-browse-missing={row.missing ? '' : undefined}>
            <div className="vcs-tree-head">
              <Tooltip
                label={row.missing ? t('browse.notInVersion') : row.path}
                side="top"
                delayMs={450}
                onlyWhenClipped={!row.missing && row.path === row.name}
                maxWidth={400}
              >
                <button
                  type="button"
                  className="vcs-tree-row vcs-tree-dir-head"
                  aria-expanded={row.expanded}
                  {...rowProps(row)}
                  onClick={() => { if (!row.missing) toggle(row, !row.expanded) }}
                >
                  <Chevron open={row.expanded} />
                  <span className="vcs-tree-dir-name">{row.name}</span>
                  <span className="vcs-tree-spacer" />
                  {row.missing ? <span className="vcs-tree-stat vcs-dim">{t('browse.notInVersion')}</span> : null}
                  {row.changed > 0 ? (
                    <Tooltip label={formatPlural(t, 'browse.changedBelow', row.changed, locale)} side="top" delayMs={300}>
                      <span className="vcs-tree-stat vcs-browse-count">
                        • {formatCount(row.changed, locale)}
                      </span>
                    </Tooltip>
                  ) : null}
                </button>
              </Tooltip>
            </div>
          </div>
        )
      case 'file': {
        const change = row.change
        const statusClass = change === undefined ? '' : change.untracked === true ? 'vcs-status-untracked' : `vcs-status-${change.status}`
        const letter = change === undefined ? '' : change.untracked === true ? 'U' : change.status
        const special = row.entry !== null && row.entry.type !== 'file'
        return (
          <section
            key={row.key}
            className="vcs-tree-file"
            data-file-key={row.key}
            data-open={row.expanded ? 'true' : undefined}
            data-browse-missing={row.missing ? '' : undefined}
            style={levelStyle(row.depth)}
          >
            <div className="vcs-tree-head vcs-tree-file-head-wrap" data-open={row.expanded ? 'true' : undefined}>
              <div className="vcs-card-head">
                <Tooltip
                  label={row.missing ? t('browse.notInVersion') : row.path}
                  side="top"
                  delayMs={450}
                  onlyWhenClipped={!row.missing && row.path === row.name}
                  maxWidth={400}
                >
                  <button
                    type="button"
                    className="vcs-tree-row vcs-tree-file-head"
                    aria-expanded={special || row.missing ? undefined : row.expanded}
                    {...rowProps(row)}
                    onClick={() => { if (!row.missing) toggle(row, !row.expanded) }}
                  >
                    <span className={`vcs-status ${statusClass}`} aria-hidden="true">{letter}</span>
                    {change === undefined ? null : <span className="vcs-sr-only">{t(statusKey(change.status, change.untracked === true))}</span>}
                    <span className="vcs-tree-file-name">
                      <strong>{row.name}</strong>
                      {row.entry?.type === 'symlink' ? <span className="vcs-dim"> {t('browse.linkMark')}</span> : null}
                      {row.entry?.type === 'submodule' ? (
                        <span className="vcs-dim"> {row.entry.commit === undefined ? t('browse.submodule') : t('browse.submoduleAt', { commit: shortSha(row.entry.commit) })}</span>
                      ) : null}
                      {row.entry?.conflict === true ? <span className="vcs-browse-conflict"> {t('browse.conflict')}</span> : null}
                    </span>
                    <span className="vcs-tree-spacer" />
                    {row.missing ? <span className="vcs-tree-stat vcs-dim">{t('browse.notInVersion')}</span> : null}
                    {change !== undefined && change.untracked !== true && change.binary !== true ? (
                      <span className="vcs-tree-stat"><LineStat added={change.added ?? 0} deleted={change.deleted ?? 0} locale={locale} /></span>
                    ) : null}
                  </button>
                </Tooltip>
                {row.expanded ? (
                  <IconButton
                    className="vcs-card-tool"
                    label={t('browse.copy')}
                    title={t(copied === row.path ? 'status.copied' : 'browse.copy')}
                    tooltipSide="top"
                    tooltipAlign="end"
                    onClick={() => { copyText(row.path) }}
                  >
                    {copied === row.path ? <CheckIcon /> : <CopyIcon />}
                  </IconButton>
                ) : null}
              </div>
            </div>
            <div className={row.expanded ? 'vcs-tree-file-body vcs-card-body' : 'vcs-tree-file-body'} ref={bindBody(row.path)}>
              {row.expanded ? (
                <FileText
                  api={api}
                  repo={repo}
                  version={version}
                  path={row.path}
                  freshness={freshness}
                  allChanged={change !== undefined && (change.untracked === true || change.status === 'A')}
                  diffTargets={change === undefined || change.untracked === true || change.status === 'A' ? undefined : diffTargets(change)}
                  changeSource={changeSource}
                  wrap={wrap}
                  onText={onText}
                  onRendered={onRendered}
                  onShowChange={(path, line) => { onShowChange(path, line) }}
                  t={t}
                  locale={locale}
                />
              ) : null}
            </div>
          </section>
        )
      }
      default:
        return null
    }
  }

  const matches = search.status === 'ready' ? search.matches : []
  return (
    <div
      ref={scrollRef}
      className="vcs-tree vcs-browse"
      role="region"
      tabIndex={-1}
      aria-label={t('browse.label')}
      data-zone="tree"
      onKeyDown={event => { handleKey(event) }}
      onScroll={onScroll}
    >
      {before}
      <div className="vcs-browse-search">
        {searchLead}
        <div className="vcs-browse-search-field" role="search">
        <Input
          ref={searchRef}
          icon={<SearchIcon />}
          type="search"
          value={query}
          placeholder={t('browse.jump')}
          aria-label={t('browse.jump')}
          aria-controls="vcs-browse-results"
          aria-activedescendant={matches.length > 0 ? `vcs-browse-match-${activeMatch}` : undefined}
          onChange={event => { setQuery(event.currentTarget.value) }}
          onKeyDown={onSearchKeyDown}
        />
        {search.status === 'idle' ? null : (
          <div className="vcs-browse-results" id="vcs-browse-results" role="listbox" aria-label={t('browse.results')}>
            {search.status === 'loading' ? <p className="vcs-note">{t('browse.searching')}</p> : null}
            {search.status === 'error' ? <p className="vcs-note">{t('browse.searchError')}</p> : null}
            {search.status === 'ready' && matches.length === 0 ? <p className="vcs-note">{t('browse.noMatches')}</p> : null}
            {matches.map((path, at) => (
              <div
                key={path}
                id={`vcs-browse-match-${at}`}
                role="option"
                aria-selected={at === activeMatch}
                data-active={at === activeMatch ? '' : undefined}
                className="vcs-browse-match"
                data-browse-match={path}
                onMouseDown={event => { event.preventDefault() }}
                onClick={() => { choose(path) }}
              >
                <strong>{path.slice(path.lastIndexOf('/') + 1)}</strong>
                <span className="vcs-dim">{parentDir(path)}</span>
              </div>
            ))}
            {search.status === 'ready' && search.truncated
              ? <p className="vcs-note">{formatPlural(t, 'browse.searchTruncated', search.scanned, locale)}</p> : null}
          </div>
        )}
        </div>
      </div>
      {rows.map(renderRow)}
    </div>
  )
}

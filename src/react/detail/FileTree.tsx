/**
 * The file layer's tree: one version's directories, each listed as it opens.
 *
 * It is one Tab stop with a cursor. A click opens a file and leaves the
 * keyboard here, for the next one; Enter moves on into the text. Over the
 * files of the working tree it also organizes them: new entries and names are
 * typed in place, rows are dragged onto directories, and a line below says
 * what was done and takes it back.
 */

import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, Ref } from 'react'
import { isDirPath, plainPath, topmostPaths } from '../../core/files.js'
import type { FileMove } from '../../core/files.js'
import type { Api } from '../api.js'
import { errorMessage, formatPlural, statusKey } from '../format.js'
import { checkoutFailure } from '../writeProtection.js'
import { anchorMenuPoint, BACK, commandKeys, DOWN, FORWARD, isApple, isContextMenuKey, movement, pageStep, unmodified, UP } from '../keys.js'
import { PointMenu } from '../PointMenu.jsx'
import type { MenuPoint } from '../PointMenu.jsx'
import { Tooltip } from '../primitives.js'
import type { Translate } from '../translate.js'
import { Button, Chevron } from '../ui.jsx'
import { ancestorDirs, openTreeDirs, parentDir } from './browse.js'
import type { FileVersion } from './browse.js'
import { fileTreeRows, isTreeStop, stopIndex } from './file-tree.js'
import type { FileTreeRow, FileTreeStop } from './file-tree.js'
import { useListings } from './listings.js'
import { baseName, createdPath, directoryAt, dropMoves, nameRange, neighborOf, renamedPath } from './organize.js'
import type { FileStepSummary } from './organize.js'
import type { FileEntry } from './tree.js'
import type { FileOrganizer, OrganizeNotice } from './useFileOrganizer.js'

/** What the finder asks of the tree. */
export interface FileTreeControl {
  /** Put the keyboard on the cursor's row. */
  focus(): void
  /** Open the directories above a file. */
  reveal(path: string): void
  /** Type the name of a new file or folder where the cursor is. */
  startCreate(folder: boolean): void
}

/** Height of one tree row, in CSS pixels. */
const ROW_HEIGHT = 26

/** How long a drag rests on a closed directory before it opens. */
const DRAG_OPEN_MS = 600

/** Marks a drag as this tree's own. */
const DRAG_TYPE = 'application/x-repo-atelier-files'

/** The name being typed: of a new entry in a directory, or of a row. */
type Naming =
  | { kind: 'create', dir: string, folder: boolean }
  | { kind: 'rename', path: string }

/** The open menu: where, and the row it is for, or null for the empty space below the rows. */
interface TreeMenu extends MenuPoint {
  path: string | null
}

type MenuAction = 'newFile' | 'newFolder' | 'rename' | 'delete'

const NO_ROWS: ReadonlySet<string> = new Set()

export interface FileTreeProps {
  api: Api
  repo: string
  version: FileVersion
  /** Changes when a working tree changes, so its directories are listed again. */
  freshness: string
  /** List the entries the backend ignores as well. */
  ignored: boolean
  /** The tree gave its place to search results. */
  hidden: boolean
  /** The opened file. */
  path: string | null
  /** Open directories, each with its trailing slash. */
  dirs: readonly string[]
  onDirs: (dirs: string[]) => void
  /** What the step did to a file, if it changed it. */
  changeOf: (path: string) => FileEntry | undefined
  conflictFiles?: ReadonlySet<string> | undefined
  /** The files with unsaved edits. */
  drafts: ReadonlySet<string>
  onOpen: (path: string, focusText: boolean) => void
  /** The commands over files on disk; null for a version nobody writes. */
  organizer: FileOrganizer | null
  control: Ref<FileTreeControl>
  t: Translate
  locale?: string | undefined
}

/** Render the tree and the line that reports on it. */
export function FileTree({
  api, repo, version, freshness, ignored, hidden, path, dirs, onDirs, changeOf, conflictFiles, drafts, onOpen, organizer, control, t, locale,
}: FileTreeProps) {
  const treeRef = useRef<HTMLDivElement | null>(null)
  const { listings, request } = useListings(api, repo, version, ignored, freshness)
  const { rows, needed } = useMemo(() => fileTreeRows(listings, new Set(dirs)), [dirs, listings])
  const neededKey = JSON.stringify(needed)
  useEffect(() => { request(JSON.parse(neededKey) as string[]) }, [neededKey, request])

  const reveal = (file: string) => {
    const closed = ancestorDirs(file).filter(dir => !dirs.includes(dir))
    if (closed.length > 0) onDirs(openTreeDirs(dirs, closed))
  }
  const revealRef = useRef(reveal)
  revealRef.current = reveal
  // The cursor stands on the opened file until the reader moves it.
  const [cursor, setCursor] = useState(path)
  /** A row to bring into view once its directory is listed. */
  const awaited = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (path === null) return
    setCursor(path)
    awaited.current = path
    revealRef.current(path)
  }, [path])
  const stops = useMemo(() => rows.filter(isTreeStop), [rows])
  const at = stopIndex(stops, cursor)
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
  useLayoutEffect(() => {
    if (hidden || awaited.current === null) return
    const stop = stops.find(candidate => candidate.path === awaited.current)
    if (stop === undefined) return
    awaited.current = null
    const row = rowElement(stop)
    row?.scrollIntoView({ block: 'nearest' })
    // The keyboard waited on the tree for this row.
    const tree = treeRef.current
    if (tree !== null && tree.ownerDocument.activeElement === tree) row?.focus({ preventScroll: true })
  }, [cursor, hidden, stops])

  // A row can go while it has the keyboard; the cursor's next place takes over.
  const focusedRow = useRef<string | null>(null)
  useLayoutEffect(() => {
    const tree = treeRef.current
    if (tree === null || focusedRow.current === null || stops.some(stop => stop.path === focusedRow.current)) return
    focusedRow.current = null
    const { activeElement, body } = tree.ownerDocument
    if (activeElement === null || activeElement === body) (stops[at] === undefined ? tree : rowElement(stops[at]))?.focus({ preventScroll: true })
  }, [at, stops])

  const focus = () => {
    const listing = rows.some(row => row.kind === 'loading') && !stops.some(stop => stop.path === cursor)
    if (listing || stops.length === 0) treeRef.current?.focus({ preventScroll: true })
    else moveTo(at)
  }
  /** Put the cursor and the keyboard on a row, now or once it is listed. */
  const settleOn = (row: string) => {
    setCursor(row)
    const stop = stops.find(candidate => candidate.path === row)
    if (stop !== undefined) {
      moveTo(stops.indexOf(stop))
      return
    }
    awaited.current = row
    treeRef.current?.focus({ preventScroll: true })
  }

  const setExpanded = (dir: string, expanded: boolean) => {
    onDirs(expanded ? openTreeDirs(dirs, [dir]) : dirs.filter(open => open !== dir))
  }

  // Rows chosen with a modifier key; a plain click or a move of the cursor lets them go.
  const [picked, setPicked] = useState(NO_ROWS)
  const chosen = useMemo(() => stops.map(stop => stop.path).filter(row => picked.has(row)), [picked, stops])
  const pivot = useRef<string | null>(null)
  /** The rows a command on one row acts on. */
  const targetsOf = (row: string): readonly string[] => (chosen.includes(row) ? chosen : [row])

  const [naming, setNaming] = useState<Naming | null>(null)
  const [menu, setMenu] = useState<TreeMenu | null>(null)
  const startCreate = (folder: boolean, row: string | null = stops[at]?.path ?? null) => {
    const dir = directoryAt(row)
    if (dir !== '' && !dirs.includes(dir)) onDirs(openTreeDirs(dirs, [dir]))
    organizer?.onNotice(null)
    setNaming({ kind: 'create', dir, folder })
  }
  const startRename = (row: string) => {
    organizer?.onNotice(null)
    setNaming({ kind: 'rename', path: row })
  }
  /** Carry out the typed name; false keeps the field open for another. */
  const commitName = async (typed: string): Promise<boolean> => {
    if (organizer === null || naming === null) return true
    const target = naming.kind === 'create' ? createdPath(naming.dir, typed, naming.folder) : renamedPath(naming.path, typed)
    if (typed.trim() === '' || (naming.kind === 'rename' && target === naming.path)) {
      setNaming(null)
      focus()
      return true
    }
    if (target === null) {
      organizer.onNotice({ kind: 'name' })
      return false
    }
    const row = naming.kind === 'create' ? await organizer.create(target) : await organizer.move([{ from: naming.path, to: target }])
    if (row === null) return false
    setNaming(null)
    // A new file takes the keyboard into its text.
    if (naming.kind === 'rename' || isDirPath(row)) settleOn(row)
    return true
  }
  const remove = async (paths: readonly string[]) => {
    if (organizer === null || paths.length === 0) return
    const next = neighborOf(stops, paths)
    if (!await organizer.remove(paths)) {
      focus()
      return
    }
    setPicked(NO_ROWS)
    if (next === null) treeRef.current?.focus({ preventScroll: true })
    else settleOn(next)
  }
  const undo = async () => {
    const row = await organizer?.undo() ?? null
    if (row === null) {
      focus()
      return
    }
    setPicked(NO_ROWS)
    // A row that was already listed is a creation taken back, so the keyboard goes to the row after it.
    const next = stops.some(stop => stop.path === row) ? neighborOf(stops, [row]) : row
    if (next === null) treeRef.current?.focus({ preventScroll: true })
    else settleOn(next)
  }
  const move = async (moves: readonly FileMove[]) => {
    const row = await organizer?.move(moves) ?? null
    setPicked(NO_ROWS)
    if (row !== null) settleOn(row)
  }

  useImperativeHandle(control, () => ({ focus, reveal, startCreate }))

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const stop = stops[at]
    const page = pageStep(event)
    const direction = movement(event)
    if (organizer !== null && runOrganizeKey(event, stop, organizer)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (stop === undefined) return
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
    } else if ((event.key === 'Enter' || event.key === ' ') && unmodified(event)) {
      if (stop.kind === 'dir') setExpanded(stop.path, !stop.expanded)
      else onOpen(stop.path, event.key === 'Enter')
    } else return
    setPicked(NO_ROWS)
    event.preventDefault()
    event.stopPropagation()
  }
  /** The keys that organize files; false leaves the key alone. */
  const runOrganizeKey = (event: ReactKeyboardEvent<HTMLDivElement>, stop: FileTreeStop | undefined, commands: FileOrganizer): boolean => {
    const command = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
    if (command && event.key.toLowerCase() === 'z') {
      if (commands.canUndo) void undo()
      return true
    }
    if (event.key === 'Escape' && chosen.length > 0) {
      setPicked(NO_ROWS)
      return true
    }
    if (stop === undefined) return false
    if (isContextMenuKey(event)) {
      const row = rowElement(stop)
      const point = row === undefined ? null : anchorMenuPoint(row)
      if (point !== null) setMenu({ x: point.clientX, y: point.clientY, path: stop.path })
      return true
    }
    if (event.key === 'F2' && unmodified(event)) startRename(stop.path)
    else if ((event.key === 'Delete' && unmodified(event)) || (event.key === 'Backspace' && event.metaKey && isApple())) {
      void remove(chosen.length > 0 ? chosen : [stop.path])
    } else return false
    return true
  }

  const onRowClick = (event: ReactMouseEvent<HTMLDivElement>, row: FileTreeStop) => {
    if (organizer !== null && (event.shiftKey || event.metaKey || event.ctrlKey)) {
      const cursorRow = stops[at]?.path
      if (event.shiftKey) {
        const [from, to] = [stopIndex(stops, pivot.current ?? cursorRow ?? null), stops.indexOf(row)].sort((a, b) => a - b)
        setPicked(new Set(stops.slice(from, to! + 1).map(stop => stop.path)))
      } else {
        // The row the reader was on belongs to the choice, as the first of two clicked rows does elsewhere.
        const next = new Set(chosen.length > 0 || cursorRow === undefined ? chosen : [cursorRow])
        if (next.has(row.path) && (chosen.length > 0 || cursorRow !== row.path)) next.delete(row.path)
        else next.add(row.path)
        setPicked(next)
        pivot.current = row.path
      }
      setCursor(row.path)
      rowElement(row)?.focus({ preventScroll: true })
      return
    }
    setPicked(NO_ROWS)
    pivot.current = row.path
    setCursor(row.path)
    if (row.kind === 'dir') setExpanded(row.path, !row.expanded)
    else onOpen(row.path, false)
  }
  const openMenu = (event: ReactMouseEvent<HTMLElement>, row: string | null) => {
    if (organizer === null) return
    event.preventDefault()
    event.stopPropagation()
    if (row !== null) setCursor(row)
    if (row === null || !chosen.includes(row)) setPicked(NO_ROWS)
    setMenu({ x: event.clientX, y: event.clientY, path: row })
  }
  const chooseMenuAction = (action: MenuAction, row: string | null) => {
    setMenu(null)
    if (action === 'newFile' || action === 'newFolder') startCreate(action === 'newFolder', row)
    else if (row === null) return
    else if (action === 'rename') startRename(row)
    else {
      focus()
      void remove(targetsOf(row))
    }
  }

  // The rows being dragged, and the directory they would go into.
  const dragged = useRef<readonly string[]>([])
  const [dropDir, setDropDir] = useState<string | null>(null)
  const openDirRef = useRef(setExpanded)
  openDirRef.current = setExpanded
  const opensOnHold = dropDir !== null && dropDir !== '' && !dirs.includes(dropDir) ? dropDir : null
  useEffect(() => {
    if (opensOnHold === null) return undefined
    const timer = setTimeout(() => { openDirRef.current(opensOnHold, true) }, DRAG_OPEN_MS)
    return () => { clearTimeout(timer) }
  }, [opensOnHold])
  const onDragOver = (event: ReactDragEvent<HTMLElement>, dir: string) => {
    if (organizer === null || !event.dataTransfer.types.includes(DRAG_TYPE)) return
    event.stopPropagation()
    const accepts = dropMoves(dragged.current, dir).length > 0
    setDropDir(accepts ? dir : null)
    if (!accepts) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
  }
  const onDrop = (event: ReactDragEvent<HTMLElement>, dir: string) => {
    if (organizer === null || !event.dataTransfer.types.includes(DRAG_TYPE)) return
    event.preventDefault()
    event.stopPropagation()
    const moves = dropMoves(dragged.current, dir)
    dragged.current = []
    setDropDir(null)
    if (moves.length > 0) void move(moves)
  }

  const cancelNaming = (restoreFocus: boolean) => {
    setNaming(null)
    // The rename field blurs before the user can activate View Draft.
    if (restoreFocus || organizer?.notice?.kind !== 'move-draft') organizer?.onNotice(null)
    if (restoreFocus) focus()
  }
  const drawRow = (row: FileTreeRow) => {
    const style = levelStyle(row.depth)
    if (!isTreeStop(row)) {
      return (
        <p key={`${row.kind}:${row.path}`} className="vcs-finder-note vcs-dim" style={style} aria-busy={row.kind === 'loading' || undefined}>
          {row.kind === 'more' ? formatPlural(t, 'file.more', row.count, locale)
            : t(row.kind === 'loading' ? 'changes.loadingDirectory' : 'file.listError')}
        </p>
      )
    }
    if (naming?.kind === 'rename' && naming.path === row.path) {
      return (
        <NameField
          key={`rename:${row.path}`} label={t('file.rename')} initial={plainPath(row.path)} select={nameRange(row.path)} depth={row.depth}
          onCommit={commitName} onCancel={cancelNaming} readOnly={organizer?.notice?.kind === 'retired'}
        />
      )
    }
    const entry = row.kind === 'file' ? changeOf(row.path) : undefined
    const conflicted = row.kind === 'file' && (row.conflict || conflictFiles?.has(row.path))
    const status = conflicted ? 'U' : entry?.status
    const untracked = !conflicted && entry?.untracked === true
    const dir = directoryAt(row.path)
    return (
      <div
        key={row.path}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-expanded={row.kind === 'dir' ? row.expanded : undefined}
        aria-selected={chosen.length > 0 ? picked.has(row.path) : row.path === path}
        aria-description={row.ignored ? t('file.ignored') : undefined}
        className="vcs-finder-row"
        data-tree-path={row.path}
        data-conflict={conflicted ? '' : undefined}
        data-active={row.path === path ? '' : undefined}
        data-picked={picked.has(row.path) ? '' : undefined}
        data-ignored={row.ignored ? '' : undefined}
        data-drop={row.kind === 'dir' && row.path === dropDir ? '' : undefined}
        tabIndex={row === stops[at] ? 0 : -1}
        style={style}
        draggable={organizer === null ? undefined : true}
        onClick={event => { onRowClick(event, row) }}
        onContextMenu={event => { openMenu(event, row.path) }}
        onDragStart={event => {
          dragged.current = targetsOf(row.path)
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData(DRAG_TYPE, '')
        }}
        onDragEnd={() => {
          dragged.current = []
          setDropDir(null)
        }}
        onDragOver={event => { onDragOver(event, dir) }}
        onDrop={event => { onDrop(event, dir) }}
      >
        <span className="vcs-finder-slot">
          {row.kind === 'dir' ? <Chevron open={row.expanded} /> : status === undefined ? null : (
            <>
              <span className={`vcs-status ${untracked ? 'vcs-status-untracked' : `vcs-status-${status}`}`} aria-hidden="true">
                {status}
              </span>
              <span className="vcs-sr-only">{t(statusKey(status, untracked))}</span>
            </>
          )}
        </span>
        <span className="vcs-finder-name">{row.name}</span>
        {row.kind === 'file' && drafts.has(row.path) ? <DraftDot t={t} /> : null}
      </div>
    )
  }
  const creating = naming?.kind === 'create' ? naming : null
  const parentAt = creating === null || creating.dir === '' ? -1 : rows.findIndex(row => row.kind === 'dir' && row.path === creating.dir)
  const parentRow = rows[parentAt]
  const field = creating === null ? null : (
    <NameField
      key="create" label={t(creating.folder ? 'file.newFolder' : 'file.newFile')} initial="" depth={parentRow === undefined ? 0 : parentRow.depth + 1}
      onCommit={commitName} onCancel={cancelNaming} readOnly={organizer?.notice?.kind === 'retired'}
    />
  )
  return (
    <>
      <div
        className="vcs-finder-list"
        ref={treeRef}
        role="tree"
        hidden={hidden}
        tabIndex={-1}
        aria-label={t('file.tree')}
        aria-multiselectable={organizer === null ? undefined : true}
        data-drop={dropDir === '' ? '' : undefined}
        onKeyDown={onKeyDown}
        onFocus={event => {
          const row = event.target.dataset.treePath ?? null
          focusedRow.current = row
          // A screen reader moves the focus on its own; a key must act on that row, not on the last one.
          if (row !== null) setCursor(row)
        }}
        onBlur={() => { focusedRow.current = null }}
        onContextMenu={event => { openMenu(event, null) }}
        onDragOver={event => { onDragOver(event, '') }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropDir(null)
        }}
        onDrop={event => { onDrop(event, '') }}
      >
        {rows.slice(0, parentAt + 1).map(drawRow)}
        {field}
        {rows.slice(parentAt + 1).map(drawRow)}
      </div>
      {organizer === null || hidden ? null : (
        <StepLine
          notice={organizer.notice} canUndo={organizer.canUndo} onUndo={() => { void undo() }}
          drafts={drafts} onViewDraft={target => {
            setNaming(null)
            if (organizer.notice?.kind === 'move-draft') organizer.onNotice(null)
            onOpen(target, true)
          }}
          t={t} locale={locale}
        />
      )}
      {menu === null ? null : (
        <TreeActionsMenu
          menu={menu}
          targets={menu.path === null ? [] : targetsOf(menu.path)}
          onChoose={action => { chooseMenuAction(action, menu.path) }}
          onClose={restoreFocus => {
            setMenu(null)
            if (restoreFocus) focus()
          }}
          t={t}
          locale={locale}
        />
      )}
    </>
  )
}

function levelStyle(depth: number): CSSProperties {
  return { '--vcs-level': depth } as CSSProperties
}

interface NameFieldProps {
  label: string
  initial: string
  readOnly: boolean
  /** The part of the text that typing replaces. */
  select?: { from: number, to: number }
  depth: number
  /** Resolves to false when the name was refused. */
  onCommit: (typed: string) => Promise<boolean>
  onCancel: (restoreFocus: boolean) => void
}

/** A name typed in the place of its row. */
function NameField({ label, initial, select, depth, readOnly, onCommit, onCancel }: NameFieldProps) {
  const [text, setText] = useState(initial)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const committing = useRef(false)
  const range = useRef(select)
  useLayoutEffect(() => {
    const input = inputRef.current
    input?.focus({ preventScroll: true })
    if (range.current !== undefined) input?.setSelectionRange(range.current.from, range.current.to)
    input?.scrollIntoView({ block: 'nearest' })
  }, [])
  const commit = async () => {
    if (committing.current || readOnly) return
    committing.current = true
    const done = await onCommit(text)
    committing.current = false
    if (!done) inputRef.current?.focus({ preventScroll: true })
  }
  return (
    <div className="vcs-finder-row vcs-finder-naming" style={levelStyle(depth)}>
      <span className="vcs-finder-slot" />
      <input
        ref={inputRef}
        type="text"
        className="vcs-finder-input"
        aria-label={label}
        value={text}
        readOnly={readOnly}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        onChange={event => { setText(event.currentTarget.value) }}
        onKeyDown={event => {
          // The keys of the tree around it are letters here.
          event.stopPropagation()
          if (event.nativeEvent?.isComposing === true) return
          if (event.key === 'Enter') void commit()
          else if (event.key === 'Escape') onCancel(true)
          else return
          event.preventDefault()
        }}
        onBlur={event => {
          // A window that loses the focus keeps the field as its active element, and the text with it.
          if (committing.current || event.currentTarget.ownerDocument.activeElement === event.currentTarget) return
          onCancel(false)
        }}
      />
    </div>
  )
}

/** What a finished step did, in words. */
function stepText(summary: FileStepSummary, t: Translate, locale?: string): string {
  switch (summary.kind) {
    case 'created': return t('file.did.created', { name: baseName(summary.path) })
    case 'renamed': {
      // A name typed together with a new directory is shown with it.
      const to = parentDir(summary.from) === parentDir(summary.to) ? baseName(summary.to) : plainPath(summary.to)
      return t('file.did.renamed', { from: baseName(summary.from), to })
    }
    case 'moved': {
      const dir = plainPath(parentDir(summary.to))
      const root = dir === ''
      return summary.count === 1 ? t(root ? 'file.did.movedRoot' : 'file.did.moved', { name: baseName(summary.from), dir })
        : formatPlural(t, root ? 'file.did.movedManyRoot' : 'file.did.movedMany', summary.count, locale, { dir })
    }
    case 'deleted':
      return summary.count === 1 ? t('file.did.deleted', { name: baseName(summary.path) }) : formatPlural(t, 'file.did.deletedMany', summary.count, locale)
  }
}

function noticeText(notice: OrganizeNotice, t: Translate, locale?: string): string {
  switch (notice.kind) {
    case 'done': return stepText(notice.step.summary, t, locale)
    case 'undone': return t('file.undone')
    case 'failed': return errorMessage(t, notice.error)
    case 'retired': return checkoutFailure(t, notice.error)
    case 'name': return t('file.nameInvalid')
    case 'draft': return t('file.undoDraft', { path: notice.path })
    case 'move-draft': return t('file.moveDraft', { path: notice.path })
    case 'drafts-kept': return t('file.moveDraftKept', { path: notice.path })
  }
}

/** The line under the tree: what was done, with a way back, or why nothing was. */
function StepLine({ notice, canUndo, onUndo, drafts, onViewDraft, t, locale }: {
  notice: OrganizeNotice | null, canUndo: boolean, onUndo: () => void, t: Translate, locale?: string | undefined,
  drafts: ReadonlySet<string>, onViewDraft: (path: string) => void,
}) {
  if (notice === null) return null
  if (notice.kind === 'move-draft' && !drafts.has(notice.path)) return null
  const refused = notice.kind !== 'done' && notice.kind !== 'undone' && notice.kind !== 'drafts-kept'
  return (
    <div className="vcs-finder-step" role={refused ? 'alert' : 'status'} data-refused={refused ? '' : undefined}>
      <span>
        {noticeText(notice, t, locale)}
        {notice.kind === 'move-draft' || (notice.kind === 'drafts-kept' && drafts.has(notice.path)) ? (
          <Button variant="ghost" size="sm" onClick={() => { onViewDraft(notice.path) }}>{t('file.viewDraft')}</Button>
        ) : null}
      </span>
      {refused || !canUndo ? null : (
        <Button variant="ghost" size="sm" className="vcs-finder-undo" onClick={onUndo}>
          {t('file.undo')}<kbd className="vcs-key" aria-hidden="true">{commandKeys('Z').join('')}</kbd>
        </Button>
      )}
    </div>
  )
}

const MENU_SIZE = { width: 252, height: 160 }

/** The actions of a row, or of the rows chosen with it. */
function TreeActionsMenu({ menu, targets, onChoose, onClose, t, locale }: {
  menu: TreeMenu, targets: readonly string[], onChoose: (action: MenuAction) => void, onClose: (restoreFocus: boolean) => void,
  t: Translate, locale?: string | undefined,
}) {
  const entries = topmostPaths(targets)
  const name = entries.length === 0 ? t('file.root') : entries.length === 1 ? baseName(entries[0]!) : formatPlural(t, 'file.items', entries.length, locale)
  const item = (action: MenuAction, label: string, keys?: string) => (
    <button
      type="button"
      role="menuitem"
      className={`vcs-menu-item vcs-ref-ops-item${action === 'delete' ? ' vcs-ref-ops-danger' : ''}`}
      data-ops-item=""
      data-file-action={action}
      onClick={() => { onChoose(action) }}
    >
      <span className="vcs-menu-item-name">{label}</span>
      {keys === undefined ? null : <span className="vcs-menu-item-keys" aria-hidden="true"><kbd>{keys}</kbd></span>}
    </button>
  )
  return (
    <PointMenu point={menu} estimate={MENU_SIZE} label={t('file.actions', { name })} kind="file" onClose={onClose}>
      <p className="vcs-ref-ops-title"><span className="vcs-ref-ops-name">{name}</span></p>
      {item('newFile', t('file.newFile'))}
      {item('newFolder', t('file.newFolder'))}
      {entries.length === 0 ? null : (
        <>
          <div className="vcs-ref-ops-sep" role="separator" />
          {entries.length > 1 ? null : item('rename', t('file.rename'), 'F2')}
          {item('delete', t('file.delete'), isApple() ? '⌘⌫' : 'Delete')}
        </>
      )}
    </PointMenu>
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

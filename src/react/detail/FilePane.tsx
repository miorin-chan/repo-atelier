/**
 * The file layer: one version's files, over the changes of the step.
 *
 * The change tree stays mounted underneath, so leaving the layer finds its
 * folds, scroll offset, and cursor as they were. The finder and the text sit
 * side by side; a column too narrow for both shows one at a time, the text
 * first. What is open and where it was read live above the timeline node, so
 * the layer stays on the file while the timeline moves.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject, ReactNode } from 'react'
import { ColumnHeader } from '../ColumnHeader.jsx'
import type { FoldedColumn } from '../ColumnHeader.jsx'
import { useElementWidth } from '../useElementWidth.js'
import type { Api, DiffTarget } from '../api.js'
import { useDraftPaths } from '../drafts.js'
import { splitPath } from '../format.js'
import { BACK, commandKeys, isEditableTarget, movement, unmodified } from '../keys.js'
import { Tooltip } from '../primitives.js'
import type { Translate } from '../translate.js'
import { Button, CheckIcon, Chevron, CopyIcon, IconButton } from '../ui.jsx'
import type { FileAction } from '../../core/files.js'
import { DeleteFilesDialog } from './DeleteFilesDialog.jsx'
import { FileFinder } from './FileFinder.jsx'
import type { FileFinderControl } from './FileFinder.jsx'
import { DraftDot } from './FileTree.jsx'
import type { CreateEditor } from '../editor/editor.js'
import { FileView } from './FileView.jsx'
import type { FileFacts, FileViewControl, FileViewProps } from './FileView.jsx'
import type { FileSteps, OrganizeOutcome } from './organize.js'
import { readingLineKey } from './reading-line.js'
import type { ReadingLines, TextVersion } from './reading-line.js'
import { RenderMenu } from './RenderMenu.jsx'
import type { FileEntry } from './tree.js'
import { useFileOrganizer } from './useFileOrganizer.js'
import type { ChangeSource, EditRefusal } from './version-file.js'

/** The open file layer. */
export interface OpenFile {
  /** The opened file; null while the reader is still looking for one. */
  path: string | null
  /** A staged card in the temporary Git view reads a single index entry. */
  index?: true
  /** The timeline node the layer was opened on. */
  node: string
  /** Where the keyboard goes next: into the text or the search. The layer takes the request and clears it. */
  focus: 'text' | 'search' | null
}

/** Whether the files on show can be written. */
export type FileAccess =
  | {
    kind: 'write'
    onSave: FileViewProps['onSave']
    /** Create, move, delete, or put back files. */
    onOrganize: (action: FileAction) => Promise<OrganizeOutcome>
    /** What the reader did so far, for undo. */
    steps: FileSteps
  }
  /** Files on disk in a checkout the panel only previews, which the layer says. */
  | { kind: 'other-worktree' }
  | { kind: 'read' }

/** Whether the tree of a working tree lists ignored files, and the switch for it. */
export interface IgnoredFiles {
  shown: boolean
  onToggle: (shown: boolean) => void
}

/** The width below which the finder and the text take turns, in CSS pixels. */
export const FILE_PANE_SPLIT = 640

/** Why a file that could take edits does not. */
const WHY_READ_ONLY: Readonly<Record<EditRefusal, string>> = {
  conflict: 'file.why.conflict',
  worktree: 'file.why.worktree',
  format: 'file.why.format',
  size: 'file.why.size',
  outside: 'file.why.outside',
}

/** What the detail pane drives in the layer. */
export interface FilePaneControl {
  /** Put the keyboard in the text, or in the finder while no text shows. */
  focus(): void
  /** Take the keyboard back unless one of the layer's parts has it. */
  restoreFocus(): boolean
  focusSearch(): void
  handleKeyDown(event: ReactKeyboardEvent<HTMLElement>): boolean
}

export interface FilePaneProps {
  api: Api
  repo: string
  version: TextVersion
  /** The version's name, such as `895ed63`. */
  versionLabel: string
  /** Retire the old text and cancel its read while the index is rechecked. */
  checkingIndex?: boolean
  access: FileAccess
  loadEditor?: (() => Promise<CreateEditor>) | undefined
  /** Conflicts in the recorded tree, including files absent from the diff. */
  conflictFiles?: ReadonlySet<string> | undefined
  freshness: string
  file: OpenFile
  onFile: (file: OpenFile) => void
  dirs: readonly string[]
  onDirs: (dirs: string[]) => void
  /** What the step did to a file, if it changed it. */
  changeOf: (path: string) => FileEntry | undefined
  targetsOf: (entry: FileEntry) => readonly DiffTarget[]
  changeSource: ChangeSource
  wrap: boolean
  onToggleWrap: (wrap: boolean) => void
  ignored: IgnoredFiles | undefined
  lines: ReadingLines
  search: MutableRefObject<string>
  /** Show the change at one line of a file in the change tree. */
  onShowChange: (path: string, line: number) => void
  onLeave: () => void
  folded: readonly FoldedColumn[]
  layout: ReactNode
  control: MutableRefObject<FilePaneControl | null>
  t: Translate
  locale?: string | undefined
}

const NO_TARGETS: readonly DiffTarget[] = []
const NO_DRAFTS: ReadonlySet<string> = new Set()

/** Render the layer over the step's column. */
export function FilePane({
  api, repo, version, versionLabel, access, loadEditor, freshness, file, onFile, dirs, onDirs, changeOf, targetsOf, changeSource, wrap, onToggleWrap, ignored, lines, search,
  onShowChange, onLeave, folded, layout, control, conflictFiles, checkingIndex, t, locale,
}: FilePaneProps) {
  const { path } = file
  const rootRef = useRef<HTMLDivElement | null>(null)
  const finder = useRef<FileFinderControl | null>(null)
  const view = useRef<FileViewControl | null>(null)
  // A draft is an edit of the file on disk; the versions in history have none.
  const stored = useDraftPaths(repo)
  const drafts = access.kind === 'write' ? stored : NO_DRAFTS
  const [facts, setFacts] = useState<FileFacts | null>(null)
  const shown = !checkingIndex && facts?.path === path ? facts : null
  const index = version.scope === 'index'
  const width = useElementWidth(rootRef)
  const narrow = !index && width > 0 && width < FILE_PANE_SPLIT
  // With room for one side only: the text, or the finder until a file is chosen.
  const [finding, setFinding] = useState(file.focus === 'search' || path === null)
  const finderShown = !index && (!narrow || finding || path === null)
  const viewShown = !narrow || !finderShown

  const entry = path === null ? undefined : changeOf(path)
  const conflicted = (path !== null && conflictFiles?.has(path)) || entry?.conflict === true
    || (entry?.status === 'U' && entry.untracked !== true)
  const added = entry !== undefined && (entry.untracked === true || entry.status === 'A')
  const targets = useMemo(() => (entry === undefined || added ? NO_TARGETS : targetsOf(entry)), [added, entry, targetsOf])
  const onSave = access.kind === 'write' && !index && !conflicted ? access.onSave : undefined
  const dirty = path !== null && drafts.has(path)

  const focusSearch = useCallback(() => {
    if (index) return
    if (finder.current !== null) {
      finder.current.focusSearch()
      return
    }
    // A narrow column draws the finder first.
    setFinding(true)
    requestAnimationFrame(() => { finder.current?.focusSearch() })
  }, [index])
  const textShown = viewShown && path !== null
  const focus = useCallback(() => {
    if (!textShown) {
      if (path === null) focusSearch()
      else finder.current?.focusTree()
      return
    }
    // The pane holds the keyboard until the text is there to take it.
    rootRef.current?.focus({ preventScroll: true })
    view.current?.focus()
  }, [focusSearch, path, textShown])
  const open = (chosen: string, focusText: boolean) => {
    setFinding(false)
    if (chosen === path) {
      if (focusText) requestAnimationFrame(() => { view.current?.focus() })
    } else onFile({ path: chosen, node: file.node, focus: focusText ? 'text' : null })
  }

  const openLine = (chosen: string, line: number, focusText: boolean) => {
    if (chosen === path) view.current?.showLine(line)
    else lines.set(readingLineKey(repo, chosen), { line, version })
    open(chosen, focusText)
  }
  const [query, setQuery] = useState(search.current)
  const { organizer, asked, revision } = useFileOrganizer(access.kind !== 'write' || index ? null : {
    repo, version, onOrganize: access.onOrganize, steps: access.steps, file, onFile, onCreated: created => { open(created, true) },
    dirs, onDirs, lines, place: () => view.current?.place() ?? null,
  })

  // Take the keyboard where the opening asked for it, once.
  useLayoutEffect(() => {
    if (checkingIndex || file.focus === null) return
    if (file.focus === 'search') focusSearch()
    else focus()
    onFile({ ...file, focus: null })
  }, [checkingIndex, file, focus, focusSearch, onFile])

  const save = (leave: boolean) => { view.current?.save(leave) }
  /** The keys of the layer, whichever of its parts has the keyboard; false leaves the key alone. */
  const runKey = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
    if (event.defaultPrevented || event.nativeEvent?.isComposing === true) return false
    const command = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
    if (command && (event.key === 's' || event.key === 'Enter')) save(event.key === 'Enter')
    else if (event.key === 'Escape' && unmodified(event)) {
      if (view.current?.closeSearch() !== true) onLeave()
    } else if (isEditableTarget(event.target)) return false
    else if (!index && event.key === '/' && unmodified(event)) focusSearch()
    // Nothing lies further back than the layer; Esc is the way out.
    else if (movement(event) !== BACK) return false
    event.preventDefault()
    return true
  }
  const runKeyRef = useRef(runKey)
  runKeyRef.current = runKey
  useLayoutEffect(() => {
    control.current = {
      focus,
      focusSearch,
      restoreFocus() {
        const root = rootRef.current
        const active = root?.ownerDocument.activeElement ?? null
        if (root === null || active === root || !root.contains(active)) focus()
        return true
      },
      handleKeyDown: event => runKeyRef.current(event),
    }
    return () => { control.current = null }
  }, [control, focus, focusSearch])

  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return undefined
    const timer = setTimeout(() => { setCopied(false) }, 1600)
    return () => { clearTimeout(timer) }
  }, [copied])
  const copy = () => {
    const text = view.current?.text() ?? null
    if (text === null || navigator.clipboard?.writeText === undefined) return
    navigator.clipboard.writeText(text).then(() => { setCopied(true) }).catch(() => { setCopied(false) })
  }

  const refusal = access.kind === 'other-worktree' ? 'worktree' : conflicted ? 'conflict' : null
  const parts = path === null ? null : splitPath(path)
  const editable = shown?.editable ?? null
  const reason = editable === false ? shown?.refusal ?? null : null
  const name = parts === null
    ? <strong className="vcs-detail-title">{t('file.layer')}</strong>
    : narrow ? (
      <Tooltip label={t(finderShown ? 'file.showText' : 'file.showTree')} side="bottom" delayMs={350}>
        <button
          type="button"
          className="vcs-file-switch vcs-detail-title"
          aria-expanded={finderShown}
          onClick={() => {
            if (finderShown) {
              setFinding(false)
              requestAnimationFrame(() => { view.current?.focus() })
            } else {
              setFinding(true)
              requestAnimationFrame(() => { finder.current?.focusTree() })
            }
          }}
        >
          <span className="vcs-finder-name">{parts.base}</span>
          <Chevron open={finderShown} />
        </button>
      </Tooltip>
    ) : (
      <Tooltip label={path ?? undefined} side="bottom" delayMs={350} onlyWhenClipped maxWidth={420}>
        <strong className="vcs-detail-title">{parts.base}</strong>
      </Tooltip>
    )

  return (
    <div
      ref={rootRef}
      className="vcs-file-pane"
      role="region"
      aria-label={path ?? t('file.layer')}
      tabIndex={-1}
      data-zone="tree"
      data-narrow={narrow ? '' : undefined}
      onKeyDown={event => { runKey(event) }}
    >
      <ColumnHeader
        column="history"
        folded={folded}
        layout={layout}
        subject={(
          <>
            {name}
            {dirty ? <DraftDot t={t} /> : null}
            {parts === null || parts.dir === '' ? null : <span className="vcs-file-dir vcs-dim">{parts.dir}</span>}
            <Tooltip label={reason === null ? undefined : t(WHY_READ_ONLY[reason])} side="bottom" delayMs={250} maxWidth={320}>
              <span className="vcs-file-access vcs-dim" aria-description={reason === null ? undefined : t(WHY_READ_ONLY[reason])}>
                {editable === null ? versionLabel : `${versionLabel} · ${t(editable ? 'file.editable' : 'file.readOnly')}`}
              </span>
            </Tooltip>
          </>
        )}
        tools={{
          start: (
            <Button variant="ghost" size="sm" className="vcs-file-back" onClick={onLeave} aria-keyshortcuts="Escape">
              {t('file.back')}<kbd className="vcs-key" aria-hidden="true">Esc</kbd>
            </Button>
          ),
          end: (
            <>
              {shown?.hasText !== true ? null : (
                <IconButton
                  className="vcs-diff-tool"
                  label={t('browse.copy')}
                  title={t(copied ? 'status.copied' : 'browse.copy')}
                  tooltipAlign="end"
                  onClick={copy}
                >
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </IconButton>
              )}
              {shown?.canRevert === true ? (
                <Tooltip label={t('file.revertHint')} side="bottom" align="end" delayMs={250} maxWidth={320}>
                  <Button variant="ghost" size="sm" className="vcs-file-revert" onClick={() => { view.current?.revert() }}>{t('file.revert')}</Button>
                </Tooltip>
              ) : null}
              {editable !== true ? null : (
                <Button
                  variant="primary"
                  size="sm"
                  className="vcs-file-save"
                  aria-disabled={shown?.canSave === true ? undefined : true}
                  aria-busy={shown?.saving === true || undefined}
                  onClick={() => { save(false) }}
                >
                  {t(shown?.saving === true ? 'file.saving' : 'file.save')}
                  <kbd className="vcs-key" aria-hidden="true">{commandKeys('S').join('')}</kbd>
                </Button>
              )}
              {/* Last, as in the timeline's header, so it stays put when a file opens or gains its buttons. */}
              <RenderMenu
                t={t}
                options={[
                  { id: 'wrap', label: t('diff.wrapAria'), checked: wrap, onToggle: () => { onToggleWrap(!wrap) } },
                  ...ignored === undefined ? []
                    : [{ id: 'ignored' as const, label: t('file.showIgnored'), checked: ignored.shown, onToggle: () => { ignored.onToggle(!ignored.shown) } }],
                ]}
              />
            </>
          ),
        }}
      />
      <div className="vcs-file-columns">
        {finderShown ? (
          <FileFinder
            api={api}
            repo={repo}
            version={version}
            // Its own steps can leave the list of changes as it was: a new folder is none.
            freshness={`${freshness}|${revision}`}
            ignored={ignored?.shown === true}
            path={path}
            dirs={dirs}
            onDirs={onDirs}
            changeOf={changeOf}
            conflictFiles={conflictFiles}
            drafts={drafts}
            onOpen={open}
            onOpenLine={openLine}
            query={query}
            onQuery={next => {
              search.current = next
              setQuery(next)
            }}
            organizer={organizer}
            control={finder}
            t={t}
            locale={locale}
          />
        ) : null}
        {checkingIndex ? <p role="status" className="vcs-file-status">{t('gitView.checking')}</p>
          : path === null ? (viewShown ? <p className="vcs-file-status vcs-file-pick">{t('file.pick')}</p> : null) : (
          // The text keeps its cursor and undo steps while the finder takes its place.
          <div className="vcs-file-text" data-hidden={viewShown ? undefined : ''}>
            <FileView
              key={`${index ? 'index' : onSave === undefined ? 'read' : 'write'}:${api.gitView ? freshness : ''}:${path}`}
              api={api}
              focusHolder={api.gitView ? rootRef : undefined}
              repo={repo}
              version={version}
              path={path}
              freshness={freshness}
              refusal={refusal}
              allChanged={added}
              diffTargets={targets}
              changeSource={changeSource}
              wrap={wrap}
              lines={lines}
              onSave={onSave}
              loadEditor={loadEditor}
              onShowChange={line => { onShowChange(path, line) }}
              onLeave={onLeave}
              onFacts={setFacts}
              control={view}
              t={t}
            />
          </div>
        )}
      </div>
      {asked === null ? null : <DeleteFilesDialog asked={asked} t={t} locale={locale} />}
    </div>
  )
}

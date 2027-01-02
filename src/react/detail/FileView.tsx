/**
 * The text of one opened file, and the edits of it.
 *
 * A file of the entry checkout is edited in place: what the reader types is a
 * draft (`drafts.ts`) until they save it. The file on disk can change at any
 * time. A text nobody edited follows it; an edited one keeps both sides and
 * asks the reader which to use, and nothing is saved before they answer. Any
 * other text is the same view without input.
 *
 * The layer around it draws the header, so the view reports the facts the
 * header shows and takes its commands. The caller keys the view by path.
 */

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Ref, RefObject } from 'react'
import { toLineFeeds, withLineEnding } from '../../core/edit.js'
import type { EditableFile } from '../../core/edit.js'
import type { Api, ApiFailure, DiffTarget } from '../api.js'
import { diskChange, isDraftStored, readDraft, subscribeDrafts, useDraftPaths, writeDraft } from '../drafts.js'
import type { CreateEditor, TextEditor } from '../editor/editor.js'
import { errorMessage, shortSha } from '../format.js'
import { ApiError } from '../transport.js'
import { checkoutFailure, retiredWrite } from '../writeProtection.js'
import { useCodeHighlighter, useLanguageForPath } from '../primitives.js'
import type { Translate } from '../translate.js'
import { Button } from '../ui.jsx'
import { changeMarks } from './browse.js'
import type { LineMarks } from './browse.js'
import { compareBase, mapLine, readingLineKey } from './reading-line.js'
import type { ReadingLines, TextVersion } from './reading-line.js'
import { openVersionFile, readFileChange } from './version-file.js'
import type { ChangeSource, EditRefusal, OpenedFile } from './version-file.js'
import type { VcsTextDiff } from '../diff/FileDiff.js'

/** The answer to one save. */
export type SaveOutcome =
  | { status: 'saved', version: string }
  | { status: 'failed', error: ApiFailure }
  /** Another write runs in the repository. */
  | { status: 'busy' }

/** What the header shows of the opened file. */
export interface FileFacts {
  path: string
  /** Whether the text takes edits; null while the file is being read. */
  editable: boolean | null
  /** Why a file that could take edits does not. */
  refusal: EditRefusal | null
  /** Whether there is a text to copy. */
  hasText: boolean
  /** Reverting requires a disk version. A missing file only offers explicit discard. */
  canRevert: boolean
  /** Whether a save can run now: there is a draft, and the disk still holds what it started from. */
  canSave: boolean
  saving: boolean
}

/** The commands the header and the keyboard give the view. */
export interface FileViewControl {
  text(): string | null
  save(leave: boolean): void
  revert(): void
  /** Put the keyboard in the text, now or once it is there. */
  focus(): void
  /** Where the text is being read, or null before it shows. */
  place(): { line: number, top?: number | undefined } | null
  /** Show one line, now or once the text is there. */
  showLine(line: number): void
  /** Close the find bar; false when it was not open. */
  closeSearch(): boolean
}

export interface FileViewProps {
  api: Api
  /** A stable keyboard stop while a read-only version is being replaced. */
  focusHolder?: RefObject<HTMLElement | null> | undefined
  repo: string
  version: TextVersion
  path: string
  /** Changes when a working tree changes, so its text is read again; constant for other versions. */
  freshness: string
  /** Why a file of a working tree is not writable here, when that is known without reading it. */
  refusal: EditRefusal | null
  /** The node added the file: every line is new, with no comparison to read. */
  allChanged: boolean
  diffTargets: readonly DiffTarget[]
  changeSource: ChangeSource
  wrap: boolean
  /** Where each file was being read, and at which version. */
  lines: ReadingLines
  /** Write the file on disk; absent where this node's file takes no edits. */
  onSave: ((file: EditableFile) => Promise<SaveOutcome>) | undefined
  /** Lazy loader for the text editor factory (for example, `@miorin/repo-atelier/react/editor`). */
  loadEditor?: (() => Promise<CreateEditor>) | undefined
  /** Show the change at one line in the change tree. */
  onShowChange: (line: number) => void
  onLeave: () => void
  onFacts: (facts: FileFacts) => void
  control: Ref<FileViewControl>
  t: Translate
}

/** What stands between an edit and the disk: the disk holds another text, or no such file. */
type Conflict = { kind: 'changed', disk: EditableFile } | { kind: 'gone' }

/** A place to show once the text is there, or none; `waiting` for the comparison that finds it. */
type Place = { line: number, top?: number | undefined } | 'none' | 'waiting'

const NO_CHANGE: readonly VcsTextDiff['hunks'][number][] = []

const NO_EDITOR_ERROR = new ApiError('internal', 'No text editor is configured.', 500)

function testEditor(): CreateEditor | null {
  const candidate = (globalThis as { __TEST_EDITOR__?: unknown }).__TEST_EDITOR__
  return typeof candidate === 'function' ? candidate as CreateEditor : null
}

const editorLoaders = new WeakMap<() => Promise<CreateEditor>, CreateEditor>()

interface EditorLoadState {
  loader: () => Promise<CreateEditor>
  create: CreateEditor | null
  error: ApiError | null
}

/** The editor's own strings, by the phrase it asks for. */
function editorPhrases(t: Translate): Record<string, string> {
  return {
    'Find': t('editor.find'),
    'Replace': t('editor.replace'),
    'next': t('editor.next'),
    'previous': t('editor.previous'),
    'all': t('editor.all'),
    'match case': t('editor.matchCase'),
    'regexp': t('editor.regexp'),
    'by word': t('editor.byWord'),
    'replace': t('editor.replaceOne'),
    'replace all': t('editor.replaceAll'),
    'close': t('editor.close'),
    'current match': t('editor.currentMatch'),
    'on line': t('editor.onLine'),
    'replaced match on line $': t('editor.replacedOnLine'),
    'replaced $ matches': t('editor.replacedCount'),
    'Selection deleted': t('editor.selectionDeleted'),
    'Show this change': t('browse.showChange'),
    'Show the deleted lines': t('browse.showDeletion'),
    'Keep mine': t('file.useMine'),
    'Use the disk version': t('file.useDisk'),
  }
}

/** Render the opened file's text, or what stands in its place. */
export function FileView({
  api, repo, version, path, freshness, refusal, allChanged, diffTargets, changeSource, wrap, lines,
  onSave, loadEditor, onShowChange, onLeave, onFacts, control, focusHolder, t,
}: FileViewProps) {
  const writable = onSave !== undefined && version.scope !== 'index'
  const [opened, setOpened] = useState<OpenedFile | null>(null)
  const [readError, setReadError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [comparing, setComparing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<ApiFailure | null>(null)
  const dirty = useDraftPaths(repo).has(path) && writable
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<TextEditor | null>(null)
  /** The file on disk the text is an edit of. */
  const baseRef = useRef<EditableFile | null>(null)
  const fallbackEditor = loadEditor === undefined ? testEditor() : null
  const [editorState, setEditorState] = useState<EditorLoadState | null>(() => {
    if (loadEditor === undefined) return null
    return { loader: loadEditor, create: editorLoaders.get(loadEditor) ?? null, error: null }
  })
  const createEditorFn = loadEditor === undefined
    ? fallbackEditor
    : editorState?.loader === loadEditor ? editorState.create : (editorLoaders.get(loadEditor) ?? null)
  const editorError = loadEditor === undefined
    ? (fallbackEditor === null ? NO_EDITOR_ERROR : null)
    : editorState?.loader === loadEditor ? editorState.error : null

  useEffect(() => {
    if (loadEditor === undefined) return undefined
    const cached = editorLoaders.get(loadEditor)
    if (cached !== undefined) {
      setEditorState(prev => (prev?.loader === loadEditor && prev.create === cached && prev.error === null
        ? prev
        : { loader: loadEditor, create: cached, error: null }))
      return undefined
    }
    let active = true
    setEditorState(prev => (prev?.loader === loadEditor && prev.create === null && prev.error === null
      ? prev
      : { loader: loadEditor, create: null, error: null }))
    loadEditor().then(factory => {
      if (typeof factory !== 'function') throw new TypeError('Editor loader did not return a function.')
      editorLoaders.set(loadEditor, factory)
      if (active) setEditorState({ loader: loadEditor, create: factory, error: null })
    }).catch(reason => {
      const error = reason instanceof ApiError
        ? reason
        : new ApiError('internal', 'The text editor could not be loaded.', 500)
      if (active) setEditorState({ loader: loadEditor, create: null, error })
    })
    return () => { active = false }
  }, [attempt, loadEditor])

  useEffect(() => {
    const controller = new AbortController()
    openVersionFile(api, repo, version, path, writable, controller.signal).then(answer => {
      if (controller.signal.aborted) return
      setReadError(false)
      const draft = writable ? readDraft(repo, path) : undefined
      if (answer.kind === 'read' && draft !== undefined) {
        // The edits outlive their file until the reader drops them.
        setOpened(previous => (previous?.kind === 'edit' ? previous : { kind: 'edit', file: draft.file }))
        setConflict({ kind: 'gone' })
        return
      }
      setConflict(previous => (previous?.kind === 'gone' ? null : previous))
      setOpened(answer)
    }).catch(() => {
      // A text already on screen stays there when reading it again fails.
      if (!controller.signal.aborted) setReadError(true)
    })
    return () => { controller.abort() }
  }, [api, attempt, freshness, path, repo, version, writable])

  // What the node changed in the file, for the marks beside its lines.
  const [hunks, setHunks] = useState(NO_CHANGE)
  const targetsKey = JSON.stringify(diffTargets)
  useEffect(() => {
    const targets = JSON.parse(targetsKey) as DiffTarget[]
    if (targets.length === 0) {
      setHunks(NO_CHANGE)
      return undefined
    }
    const controller = new AbortController()
    readFileChange(api, repo, targets, controller.signal, changeSource).then(answer => {
      if (!controller.signal.aborted) setHunks(answer?.hunks ?? NO_CHANGE)
    }).catch(() => {
      if (!controller.signal.aborted) setHunks(NO_CHANGE)
    })
    return () => { controller.abort() }
  }, [api, changeSource, freshness, repo, targetsKey])

  const diskText = opened === null ? null
    : opened.kind === 'edit' ? opened.file.text
      : opened.content.kind === 'text' ? toLineFeeds(opened.content.text) : null
  const mode = diskText === null ? null : opened!.kind
  const marks = useMemo<LineMarks>(() => {
    if (!allChanged || diskText === null || diskText === '') return changeMarks(hunks)
    const count = diskText.split('\n').length - (diskText.endsWith('\n') ? 1 : 0)
    return { changed: new Set(Array.from({ length: count }, (_, at) => at + 1)), deletedBefore: new Set() }
  }, [allChanged, diskText, hunks])
  const languageOf = useLanguageForPath()
  const highlight = useCodeHighlighter(languageOf(path))

  // The line to open at: the one the file was last read at, carried to this version.
  const lineKey = readingLineKey(repo, path, version)
  const [place] = useState<{ current: Place }>(() => {
    const read = lines.get(lineKey)
    if (read === undefined) return { current: 'none' }
    return { current: compareBase(read.version, version) === null ? { line: read.line, top: read.top } : 'waiting' }
  })
  const placed = useRef(false)
  const showPlace = useCallback(() => {
    if (editorRef.current === null || place.current === 'waiting' || placed.current) return
    placed.current = true
    if (place.current !== 'none') editorRef.current.showLine(place.current.line, place.current.top)
  }, [place])
  useEffect(() => {
    // A working tree's version can change under the text; what is on screen moves with the text itself.
    if (placed.current || version.scope === 'index') return undefined
    const read = lines.get(lineKey)
    const base = read === undefined ? null : compareBase(read.version, version)
    if (read === undefined || base === null) return undefined
    const controller = new AbortController()
    const show = (line: number) => {
      if (controller.signal.aborted || placed.current) return
      place.current = { line, top: read.top }
      showPlace()
    }
    api.compare(repo, { path, base, version }, controller.signal).then(answer => {
      show(answer.kind === 'text' ? mapLine(answer.hunks, read.line, true) : read.line)
    }).catch(() => { show(read.line) })
    return () => { controller.abort() }
  }, [api, lineKey, lines, path, place, repo, showPlace, version])

  /** Set while the view changes the text itself, which is not an edit. */
  const quiet = useRef(false)
  /** Take one text as what the disk holds, and `text` as the edit of it. */
  const settle = (disk: EditableFile, text: string, undoable = false) => {
    const editor = editorRef.current
    if (editor === null) return
    baseRef.current = disk
    quiet.current = true
    editor.compare(null)
    editor.setDisk(disk.text)
    if (editor.text() !== text) editor.replace(text, { undoable })
    quiet.current = false
    setComparing(false)
    setConflict(null)
    setSaveError(null)
    writeDraft(repo, path, text === disk.text ? null : { file: disk, text })
  }

  /** Meet a new reading of the disk. */
  const meetDisk = (disk: EditableFile) => {
    // A restored draft may be the only copy. Its base is not a fresh disk reading.
    if (conflict?.kind === 'gone') return
    const editor = editorRef.current
    const base = baseRef.current
    if (editor === null || base === null) return
    const text = editor.text()
    const change = diskChange(base, text, disk)
    if (change === 'adopt') settle(disk, text === base.text ? disk.text : text)
    else if (change === 'same') {
      if (comparing) editor.compare(null)
      setComparing(false)
      setConflict(null)
    } else {
      setConflict({ kind: 'changed', disk })
      if (comparing) editor.compare(disk.text)
    }
  }

  // The editor calls back into the latest render.
  const events = useRef({ change: () => {}, save: (_leave: boolean) => {}, showChange: (_line: number) => {}, compared: () => {} })
  events.current = {
    change() {
      const editor = editorRef.current
      const base = baseRef.current
      if (quiet.current || editor === null || base === null) return
      const text = editor.text()
      writeDraft(repo, path, text === base.text ? null : { file: base, text })
    },
    save: leave => { void save(leave) },
    showChange: onShowChange,
    compared() {
      if (conflict?.kind === 'changed' && editorRef.current !== null) settle(conflict.disk, editorRef.current.text())
    },
  }

  const wantsFocus = useRef(false)
  const latest = useRef({ opened, version, marks, highlight, wrap, meetDisk })
  latest.current = { opened, version, marks, highlight, wrap, meetDisk }

  // One editor for as long as the text stays of one kind; a new reading updates it in place.
  useLayoutEffect(() => {
    if (mode === null || createEditorFn === null) return undefined
    const { opened: current, ...settings } = latest.current
    if (hostRef.current === null || current === null) return undefined
    const draft = current.kind === 'edit' ? readDraft(repo, path) : undefined
    const base = current.kind === 'edit' ? draft?.file ?? current.file : null
    const text = base?.text ?? (current.kind === 'read' && current.content.kind === 'text' ? toLineFeeds(current.content.text) : '')
    baseRef.current = base
    const editor = createEditorFn({
      parent: hostRef.current,
      text,
      readOnly: base === null,
      label: path,
      phrases: editorPhrases(t),
      wrap: settings.wrap,
      marks: settings.marks,
      highlight: settings.highlight,
      onChange: () => { events.current.change() },
      onSave: leave => { events.current.save(leave) },
      onShowChange: line => { events.current.showChange(line) },
      // Settling here would change the editor inside its own update.
      onCompared: () => { queueMicrotask(() => { if (editorRef.current === editor) events.current.compared() }) },
    })
    editorRef.current = editor
    if (draft !== undefined) {
      // An edit on top of the text on disk, so undoing it leads back there.
      quiet.current = true
      editor.replace(draft.text, { undoable: true })
      quiet.current = false
    }
    showPlace()
    if (current.kind === 'edit') settings.meetDisk(current.file)
    const host = hostRef.current
    if (focusHolder ? focusHolder.current === host.ownerDocument.activeElement : wantsFocus.current) editor.focus()
    wantsFocus.current = false
    return () => {
      // Hold focus through the loading state. A later click or Tab moves it away and cancels restoration.
      if (host.contains(host.ownerDocument.activeElement)) focusHolder?.current?.focus({ preventScroll: true })
      if (placed.current) {
        place.current = editor.position()
        lines.set(lineKey, { ...place.current, version: latest.current.version })
      }
      placed.current = false
      editorRef.current = null
      baseRef.current = null
      editor.destroy()
    }
  }, [createEditorFn, focusHolder, lineKey, lines, mode, path, place, repo, showPlace, t])

  useLayoutEffect(() => { editorRef.current?.configure({ marks }) }, [marks])
  useLayoutEffect(() => { editorRef.current?.configure({ highlight }) }, [highlight])
  useLayoutEffect(() => { editorRef.current?.configure({ wrap }) }, [wrap])
  useLayoutEffect(() => {
    const editor = editorRef.current
    if (editor === null || opened === null) return
    if (opened.kind === 'edit') {
      latest.current.meetDisk(opened.file)
    } else if (diskText !== null) {
      editor.setDisk(diskText)
      if (editor.text() !== diskText) editor.replace(diskText, { undoable: false })
    }
  }, [opened]) // eslint-disable-line react-hooks/exhaustive-deps

  // Another view of the window can edit the same file.
  useEffect(() => subscribeDrafts(() => {
    const editor = editorRef.current
    const base = baseRef.current
    if (quiet.current || editor === null || base === null) return
    const draft = readDraft(repo, path)
    const text = draft?.text ?? base.text
    if (draft !== undefined) baseRef.current = draft.file
    if (editor.text() === text) return
    quiet.current = true
    editor.replace(text, { undoable: false })
    quiet.current = false
  }), [path, repo])

  /** Write the draft to the file it started from. */
  const save = async (leave: boolean): Promise<void> => {
    const draft = readDraft(repo, path)
    if (draft === undefined || onSave === undefined) {
      if (leave) onLeave()
      return
    }
    if (conflict !== null || saving || saveBlocked) return
    setSaving(true)
    setSaveError(null)
    const outcome = await onSave({ ...draft.file, text: draft.text })
    setSaving(false)
    if (outcome.status !== 'saved') {
      const error: ApiFailure = outcome.status === 'busy' ? { code: 'busy' } : outcome.error
      if (error.code === 'file-changed' || error.code === 'not-found') setAttempt(value => value + 1)
      else setSaveError(error)
      return
    }
    // What was typed while the write ran is an edit of the saved text.
    const file = { ...draft.file, text: draft.text, version: outcome.version }
    const text = readDraft(repo, path)?.text ?? draft.text
    if (editorRef.current !== null) settle(file, text)
    else writeDraft(repo, path, text === file.text ? null : { file, text })
    // The reader may have gone to another file while the write ran.
    if (leave && editorRef.current !== null) onLeave()
  }

  const revert = () => {
    const base = baseRef.current
    if (base === null) return
    if (conflict?.kind === 'gone') {
      writeDraft(repo, path, null)
      setConflict(null)
      setOpened(null)
      setAttempt(value => value + 1)
    } else {
      const disk = conflict?.kind === 'changed' ? conflict.disk : base
      settle(disk, disk.text, true)
    }
    editorRef.current?.focus()
  }

  const canRevert = dirty && mode === 'edit' && conflict?.kind !== 'gone'
  const saveBlocked = version.scope === 'commit' && retiredWrite(saveError)
  const canSave = dirty && conflict === null && !saving && !saveBlocked && mode === 'edit'
  const hasText = mode !== null
  const readRefusal = opened?.kind === 'read' && opened.content.kind === 'text' ? opened.refusal : null
  const editable = opened === null ? null : mode === 'edit'
  useLayoutEffect(() => {
    onFacts({ path, editable, refusal: refusal ?? readRefusal, hasText, canRevert, canSave, saving })
  }, [canRevert, canSave, editable, hasText, onFacts, path, readRefusal, refusal, saving])

  useImperativeHandle(control, () => ({
    text() {
      const text = editorRef.current?.text()
      if (opened?.kind === 'read') return opened.content.kind === 'text' ? opened.content.text : null
      return text === undefined ? null : withLineEnding(text, baseRef.current?.lineEnding ?? 'lf')
    },
    save(leave) { void save(leave) },
    revert,
    focus() {
      wantsFocus.current = editorRef.current === null
      editorRef.current?.focus()
    },
    place: () => (placed.current ? editorRef.current?.position() ?? null : null),
    showLine(line) {
      place.current = { line }
      placed.current = false
      showPlace()
    },
    closeSearch: () => editorRef.current?.closeSearch() === true,
  }))

  const retry = useCallback(() => {
    setReadError(false)
    setAttempt(value => value + 1)
  }, [])

  if (readError && opened === null) {
    return (
      <p className="vcs-file-status" role="alert">
        {t('browse.fileError')}
        <Button onClick={retry}>{t('error.retry')}</Button>
      </p>
    )
  }
  if (opened === null) return <p className="vcs-file-status vcs-skeleton" aria-busy="true">{t('browse.loadingFile')}</p>
  if (opened.kind === 'read' && opened.content.kind !== 'text') {
    const { content } = opened
    let message: string
    switch (content.kind) {
      case 'binary': message = t('browse.binary'); break
      case 'oversized': message = t('browse.oversized'); break
      case 'symlink': message = content.target === undefined ? t('browse.symlink') : t('browse.symlinkTo', { target: content.target }); break
      case 'submodule': message = content.commit === null ? t('browse.submodule') : t('browse.submoduleAt', { commit: shortSha(content.commit) }); break
      case 'missing': message = t('browse.missing')
    }
    return <p className="vcs-file-status">{message}</p>
  }
  if (editorError !== null) {
    return (
      <p className="vcs-file-status" role="alert">
        {t('browse.fileError')}
        {loadEditor === undefined ? null : <Button onClick={retry}>{t('error.retry')}</Button>}
      </p>
    )
  }
  if (createEditorFn === null) return <p className="vcs-file-status vcs-skeleton" aria-busy="true">{t('browse.loadingFile')}</p>
  return (
    <div className="vcs-file-view">
      {conflict === null ? null : (
        <div className="vcs-file-notice" role="alert">
          <span>{t(conflict.kind === 'gone' ? 'file.gone' : comparing ? 'file.comparing' : 'file.changed')}</span>
          <span className="vcs-file-choices">
            {conflict.kind === 'gone' ? (
              <Button variant="outline" size="sm" onClick={revert}>{t('file.discard')}</Button>
            ) : comparing ? (
              <Button variant="outline" size="sm" onClick={() => { events.current.compared() }}>{t('file.compareDone')}</Button>
            ) : (
              <>
                <Button variant="outline" size="sm" onClick={() => {
                  setComparing(true)
                  editorRef.current?.compare(conflict.disk.text)
                }}>{t('file.compare')}</Button>
                <Button variant="outline" size="sm" onClick={() => { events.current.compared() }}>{t('file.keepMine')}</Button>
                <Button variant="outline" size="sm" onClick={revert}>{t('file.loadDisk')}</Button>
              </>
            )}
          </span>
        </div>
      )}
      {saveError === null ? null : <p className="vcs-file-notice" role="alert">
        {saveBlocked ? checkoutFailure(t, saveError) : errorMessage(t, saveError)}
      </p>}
      {dirty && !isDraftStored(repo, path) ? <p className="vcs-file-notice" role="status">{t('file.draftMemory')}</p> : null}
      {diskText === '' && mode === 'read' ? <p className="vcs-file-status">{t('browse.empty')}</p> : null}
      <div className="vcs-editor" ref={hostRef} />
    </div>
  )
}

/**
 * A quick edit of one working-tree file: its whole text in a plain field.
 *
 * The dialog reads the file from disk itself, so it never starts from a text
 * the panel read earlier. A file that changed meanwhile keeps the draft and
 * offers to load the new content; leaving with unsaved changes asks first.
 */

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { EditableFile } from '../core/edit.js'
import type { Api, ApiFailure } from './api.js'
import { failureOf } from './api.js'
import { Dialog } from './Dialog.jsx'
import { StateDot, Tooltip } from './primitives.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'
import type { EditDialogRequest } from './useRepoActions.js'

export interface FileEditDialogProps {
  api: Api
  request: EditDialogRequest
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onConfirm: (file: EditableFile) => void
  onClearError: () => void
  t: Translate
}

/** Put the cursor at the start of one line and scroll it a third down the field. */
function showLine(area: HTMLTextAreaElement, text: string, line: number): void {
  const lines = text.split('\n')
  const at = Math.min(Math.max(line, 1), lines.length) - 1
  const offset = lines.slice(0, at).reduce((sum, entry) => sum + entry.length + 1, 0)
  area.focus({ preventScroll: true })
  area.setSelectionRange(offset, offset)
  // Lines never wrap here, so they all have the same height.
  area.scrollTop = Math.max(0, area.scrollHeight * at / lines.length - area.clientHeight / 3)
}

/** Render the open edit; the caller keys it by repository and path. */
export function FileEditDialog({ api, request, error, busy, blocked, onCancel, onConfirm, onClearError, t }: FileEditDialogProps) {
  const { repo, path, line } = request
  const [file, setFile] = useState<EditableFile | null>(null)
  const [readError, setReadError] = useState<ApiFailure | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [text, setText] = useState('')
  const [leaving, setLeaving] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setFile(null)
    setReadError(null)
    api.editableFile(repo, path, controller.signal).then(answer => {
      if (controller.signal.aborted) return
      setFile(answer)
      setText(answer.text)
    }).catch(failure => {
      if (!controller.signal.aborted) setReadError(failureOf(failure))
    })
    return () => { controller.abort() }
  }, [api, attempt, path, repo])

  useEffect(() => {
    if (file !== null && areaRef.current !== null) showLine(areaRef.current, file.text, line ?? 1)
  }, [file, line])

  const dirty = file !== null && text !== file.text
  const changed = error?.code === 'file-changed'
  const canSubmit = dirty && !busy && !blocked && !changed
  const submit = () => {
    if (canSubmit) onConfirm({ ...file, text })
  }
  // With a draft, leaving takes a second, explicit choice; cancelling that choice returns to the draft.
  const cancel = () => {
    if (dirty) setLeaving(value => !value)
    else onCancel()
  }
  const reload = () => {
    onClearError()
    setAttempt(value => value + 1)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Escape and Enter belong to the input method while it composes.
    if (event.nativeEvent?.isComposing === true) {
      event.stopPropagation()
      return
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === 's' || event.key === 'Enter')) {
      event.preventDefault()
      event.stopPropagation()
      submit()
    }
  }

  return (
    <Dialog
      titleId="vcs-edit-dialog-title"
      title={t('edit.title')}
      busy={busy}
      blocked={blocked}
      error={readError ?? error}
      busyLabel={t('edit.saving')}
      t={t}
      extraAction={leaving
        ? <Button variant="outline" size="sm" className="vcs-button-danger" disabled={busy} onClick={onCancel}>{t('edit.discard')}</Button>
        : changed ? <Button variant="outline" size="sm" disabled={busy} onClick={reload}>{t('edit.reload')}</Button> : null}
      canSubmit={canSubmit}
      confirmLabel={t('edit.save')}
      onCancel={cancel}
      onSubmit={submit}
      className="vcs-edit-dialog"
    >
      <Tooltip label={path} side="top" delayMs={350} onlyWhenClipped maxWidth={420}>
        <p className="vcs-dialog-commit"><span>{path}</span></p>
      </Tooltip>
      {file !== null ? (
        <textarea
          ref={areaRef}
          className="vcs-edit-text"
          aria-label={path}
          value={text}
          wrap="off"
          readOnly={busy}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          onChange={event => {
            setText(event.currentTarget.value)
            setLeaving(false)
          }}
          onKeyDown={onKeyDown}
        />
      ) : readError === null ? (
        <p className="vcs-dialog-busy" role="status"><StateDot state="ongoing" size={12} />{t('browse.loadingFile')}</p>
      ) : null}
      {leaving ? <p className="vcs-dialog-warning" role="alert">{t('edit.unsaved')}</p> : null}
    </Dialog>
  )
}

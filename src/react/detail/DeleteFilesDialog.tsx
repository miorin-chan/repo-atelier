/**
 * The question before a deletion that takes content nobody else holds: files
 * the backend has not recorded, or edits that were never saved. Everything
 * else is deleted without asking, because undo brings it back.
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Dialog } from '../Dialog.jsx'
import { formatPlural } from '../format.js'
import type { Translate } from '../translate.js'
import { baseName } from './organize.js'
import type { AskedDelete } from './useFileOrganizer.js'

/** Render the question over the layer. */
export function DeleteFilesDialog({ asked, t, locale }: { asked: AskedDelete, t: Translate, locale?: string | undefined }) {
  const { paths, unrecorded, drafts, answer } = asked
  const rest = unrecorded.total - unrecorded.paths.length
  return (
    // The dialog's keys are its own, not the layer's.
    <div className="vcs-file-dialog" onKeyDown={(event: ReactKeyboardEvent) => { event.stopPropagation() }}>
      <Dialog
        titleId="vcs-delete-files-title"
        title={paths.length === 1 ? t('file.deleteTitle', { name: baseName(paths[0]!) }) : formatPlural(t, 'file.deleteTitleMany', paths.length, locale)}
        busy={false}
        t={t}
        cancelAutofocus
        canSubmit
        danger
        confirmLabel={t('file.delete')}
        onCancel={() => { answer(false) }}
        onSubmit={() => { answer(true) }}
      >
        {unrecorded.total === 0 ? null : (
          <>
            <p className="vcs-dialog-text">{t('file.deleteUnrecorded')}</p>
            <ul className="vcs-file-dialog-list">
              {unrecorded.paths.map(path => <li key={path}>{path}</li>)}
              {unrecorded.more ? <li className="vcs-dim">{t('file.deleteMore')}</li>
                : rest > 0 ? <li className="vcs-dim">{formatPlural(t, 'file.more', rest, locale)}</li> : null}
            </ul>
          </>
        )}
        {drafts === 0 ? null : <p className="vcs-dialog-text">{formatPlural(t, 'file.deleteDrafts', drafts, locale)}</p>}
        <p className="vcs-dialog-text">{t('file.deleteUndo')}</p>
      </Dialog>
    </div>
  )
}

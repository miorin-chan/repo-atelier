/**
 * The modal shell shared by action dialogs, wrapping
 * `@miorin/workbench-ui/dialog`'s focus-trapped, IME-safe `ModalDialog`.
 */

import { ModalDialog } from '@miorin/workbench-ui/dialog'
import { forwardRef } from 'react'
import type { InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes } from 'react'
import type { ApiFailure } from './api.js'
import { errorMessage, shortChangeId, shortSha } from './format.js'
import { Input, StateDot, Tooltip } from './primitives.js'
import type { Translate } from './translate.js'
import { Button, Chevron } from './ui.jsx'

/** Show the same source commit wherever a history action opens. */
export function DialogCommit({ id, subject }: { id: string; subject: string }) {
  return (
    <Tooltip label={subject} side="top" delayMs={350} onlyWhenClipped maxWidth={420}>
      <p className="vcs-dialog-commit"><code>{id}</code><span>{subject}</span></p>
    </Tooltip>
  )
}

/** Expandable revision summary showing short change id, SHA, optional conflict marker, and subject. */
export function DialogRevision({
  label, id, sha, subject, conflict,
}: {
  label: string
  id: string
  sha: string
  subject?: string | undefined
  conflict?: string | undefined
}) {
  return (
    <details className="vcs-dialog-text">
      <summary tabIndex={0}>
        {label}{' '}<code>{shortChangeId(id)} · {shortSha(sha)}</code>
        {conflict ? ` · ${conflict}` : null}
        {subject !== undefined ? <bdi className="vcs-change-subject">{subject}</bdi> : null}
      </summary>
      <code>{id}</code><br /><code>{sha}</code>
    </details>
  )
}

/** Collapsible list of commit SHAs used inside Jujutsu preflight dialogs. */
export function DialogCommitList({ label, commits }: { label: string; commits: readonly string[] }) {
  return (
    <div className="vcs-dialog-text">
      {label}
      <ul className="vcs-name-commits">
        {commits.map(sha => (
          <li key={sha}>
            <details>
              <summary tabIndex={0}><code>{shortSha(sha)}</code></summary>
              <code>{sha}</code>
            </details>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** One modal dialog: its identity, dismissal, and submit handlers. */
export interface DialogProps {
  titleId: string
  title?: string
  /** The checkout being confirmed, including actions from another repository's row. */
  repo?: string | undefined
  busy: boolean
  blocked?: boolean
  error?: ApiFailure | null
  busyLabel?: string
  t?: Translate
  extraAction?: ReactNode
  cancelRef?: Ref<HTMLButtonElement>
  cancelAutofocus?: boolean
  cancelAriaDisabled?: boolean
  canSubmit?: boolean
  danger?: boolean
  confirmLabel?: string
  onCancel: () => void
  onSubmit: () => void
  children: ReactNode
  className?: string
}

/** Render one modal dialog backed by `ModalDialog`. */
export function Dialog({
  titleId, title, repo, busy, blocked = false, error, busyLabel, t, extraAction,
  cancelRef, cancelAutofocus = false, cancelAriaDisabled = false, canSubmit = false, danger = false, confirmLabel,
  onCancel, onSubmit, children, className = '',
}: DialogProps) {
  return (
    <ModalDialog
      titleId={titleId}
      busy={busy}
      layerClassName="vcs-dialog-layer"
      dialogClassName="vcs-dialog"
      className={className}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      {title !== undefined ? <h2 className="vcs-dialog-title" id={titleId}>{title}</h2> : null}
      {repo !== undefined ? <p className="vcs-dialog-text"><code>{repo}</code></p> : null}
      {children}
      {confirmLabel !== undefined && t !== undefined ? (
        <>
          {error !== null && error !== undefined ? (
            <p className="vcs-dialog-error" role="alert">{errorMessage(t, error)}</p>
          ) : null}
          {busy && busyLabel !== undefined ? (
            <p className="vcs-dialog-busy" role="status">
              <StateDot state="ongoing" size={12} />
              {busyLabel}
            </p>
          ) : null}
          {!busy && blocked ? <p className="vcs-dialog-busy" role="status">{t('error.busy')}</p> : null}
          <div className="vcs-dialog-actions">
            {extraAction}
            <Button
              ref={cancelRef}
              variant="outline"
              size="sm"
              data-autofocus={cancelAutofocus ? '' : undefined}
              disabled={cancelAriaDisabled ? undefined : busy}
              aria-disabled={cancelAriaDisabled && busy ? true : undefined}
              onClick={cancelAriaDisabled ? () => { if (!busy) onCancel() } : onCancel}
            >
              {t('branch.cancel')}
            </Button>
            <Button
              type="submit"
              variant={danger ? 'outline' : 'primary'}
              size="sm"
              className={danger ? 'vcs-button-danger' : undefined}
              aria-disabled={!canSubmit || undefined}
              aria-busy={busy || undefined}
            >
              {confirmLabel}
            </Button>
          </div>
        </>
      ) : null}
    </ModalDialog>
  )
}

/** Styled select control with its trailing chevron inside a dialog. */
export function DialogSelect({
  selectRef, className = '', title, children, ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { selectRef?: Ref<HTMLSelectElement> }) {
  return (
    <span className="vcs-dialog-select">
      <Tooltip label={title} side="top" delayMs={350} maxWidth={360}>
        <select ref={selectRef} className={className ? `vcs-dialog-input ${className}` : 'vcs-dialog-input'} {...props}>{children}</select>
      </Tooltip>
      <span className="vcs-dialog-select-caret" aria-hidden="true"><Chevron open /></span>
    </span>
  )
}

/** Styled single-line identifier input inside a dialog, backed by DSH's `Input` primitive. */
export const DialogTextInput = forwardRef<
  HTMLInputElement,
  InputHTMLAttributes<HTMLInputElement> & { autoFocusTarget?: boolean }
>(function DialogTextInput({ autoFocusTarget = false, className = '', ...props }, ref) {
  return (
    <Input
      ref={ref}
      className={className ? `vcs-dialog-input-wrap ${className}` : 'vcs-dialog-input-wrap'}
      type="text"
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="off"
      data-autofocus={autoFocusTarget ? '' : undefined}
      {...props}
    />
  )
})

/** Inspect a pinned operation, then confirm exactly the effects that were shown. */
import { useLayoutEffect, useRef, useState } from 'react'
import type { RecoveryImpact, RecoveryQuery, RecoveryResult } from '../core/operations.js'
import { failureOf, type Api, type ApiFailure } from './api.js'
import { validNewBranchName } from './branch.js'
import { Dialog, DialogTextInput } from './Dialog.jsx'
import { errorMessage } from './format.js'
import { StateDot } from './primitives.js'
import type { Translate } from './translate.js'
import { checkoutFailure, refusedInspection, withSnapshot } from './writeProtection.js'

/** Git resolves the branch and target again from the pinned reflog record. */
export type RecoveryRequest = { description: string } & (
  | { query: Extract<RecoveryQuery, { action: 'branch' }>; target: string; branch?: never }
  | { query: Extract<RecoveryQuery, { action: 'moveBranch' }>; target: string; branch: string }
  | { query: Exclude<RecoveryQuery, { action: 'branch' | 'moveBranch' }>; target?: never; branch?: never }
)

interface Props {
  api: Api
  repo: string
  request: RecoveryRequest
  blocked?: boolean
  t: Translate
  onCancel: () => void
  onBusy?: (busy: boolean) => void
  onReadback: () => void
  /** Close and refresh, including ambiguous outcomes. Never replay a write. */
  onFinish: (result: RecoveryResult | null, error?: string) => void
}

type Step =
  | { kind: 'edit'; error?: ApiFailure }
  | { kind: 'checking' }
  | { kind: 'refused'; message: string }
  | { kind: 'confirm' | 'writing'; query: RecoveryQuery; impact: RecoveryImpact }

function matches(request: RecoveryRequest, query: RecoveryQuery, impact: RecoveryImpact) {
  if (impact.action !== query.action || !impact.fingerprint || !impact.name || !impact.to) return false
  switch (query.action) {
    case 'bookmark': return impact.from === null && impact.name === query.name && impact.to === query.sha
    case 'branch': return impact.from === null && impact.name === query.name && impact.to === request.target
    case 'moveBranch': return !!impact.from && impact.name === request.branch && impact.to === request.target
    case 'undo': case 'redo': case 'revert': case 'restore': return !!impact.from
  }
}

function risk(t: Translate, action: RecoveryQuery['action']) {
  switch (action) {
    case 'bookmark': case 'branch': return t('recovery.newRisk')
    case 'moveBranch': return t('recovery.moveRisk')
    case 'undo': return t('recovery.undoRisk')
    case 'redo': return t('recovery.redoRisk')
    case 'revert': return t('recovery.revertRisk')
    case 'restore': return t('recovery.restoreRisk')
  }
}

function expired({ code }: ApiFailure) {
  return code === 'ref-stale' || code === 'worktree-stale' || code === 'diverged'
}

function previewFailure(t: Translate, action: RecoveryQuery['action'], error: ApiFailure) {
  if (error.code === 'worktree-dirty' && action !== 'branch' && action !== 'moveBranch') return checkoutFailure(t, error)
  if (error.affectedWorkspaces?.length) return t('revision.blocked.shared', { names: error.affectedWorkspaces.join(' · ') })
  if (error.code === 'worktree-failed') return action === 'redo' ? t('recovery.noRedo') : t('recovery.unavailable')
  if (error.code === 'worktree-exists' && action === 'bookmark') return t('name.duplicate')
  if (error.code === 'bad-request' && action === 'bookmark') return t('name.invalid')
  if (error.code === 'bad-request' && action === 'moveBranch') return t('recovery.sameBranch')
  return errorMessage(t, error)
}

function writeFailure(t: Translate, error: ApiFailure) {
  if (expired(error)) return t('recovery.stale')
  switch (error.code) {
    case 'busy': case 'branch-in-use': case 'branch-exists': case 'worktree-exists':
    case 'worktree-protected': case 'worktree-dirty': case 'worktree-unsupported': return errorMessage(t, error)
    default: return t('recovery.unknown')
  }
}

export function RecoveryDialog({ api, repo, request, blocked, t, onCancel, onBusy, onFinish, onReadback }: Props) {
  const { query, description, branch } = request
  const { action } = query
  const naming = action === 'branch' || action === 'bookmark'
  const jj = action !== 'branch' && action !== 'moveBranch'
  const label = action === 'bookmark' ? t('name.bookmarkName')
    : action === 'branch' || action === 'moveBranch' ? t('branch.localName') : t('operations.workspace')
  const [name, setName] = useState(naming ? query.name : '')
  const [step, setStep] = useState<Step>({ kind: 'edit' })
  // Lock synchronously, including two submissions before React commits the busy state.
  const pending = useRef<AbortController | null>(null)
  const invalidate = () => {
    pending.current?.abort()
    pending.current = null
  }
  useLayoutEffect(() => {
    setName('name' in request.query ? request.query.name : '')
    setStep({ kind: 'edit' })
    return invalidate
  }, [api, repo, request])

  const impact = 'impact' in step ? step.impact : undefined
  const target = impact?.to ?? (action === 'bookmark' ? query.sha : request.target)
  const invalid = action === 'branch' && name !== '' && !validNewBranchName(name)
  const canSubmit = !blocked && (step.kind === 'confirm' || (step.kind === 'edit' && !invalid && (!naming || !!name.trim())))
  const title = t(`recovery.${action}`)

  const stop = (message: string) => {
    if (action !== 'bookmark') return onFinish(null, message)
    pending.current = null
    setStep({ kind: 'refused', message })
    onReadback()
  }

  const preview = async (candidate: RecoveryQuery, signal: AbortSignal) => {
    setStep({ kind: 'checking' })
    let answer: RecoveryImpact
    try {
      answer = await api.previewRecovery(repo, candidate, signal)
    } catch (cause) {
      if (signal.aborted) return
      const error = failureOf(cause)
      if (expired(error)) return stop(t(error.code === 'diverged' ? 'snapshot.diverged' : 'recovery.stale'))
      pending.current = null
      if (jj && refusedInspection(error)) onReadback()
      setStep({ kind: 'edit', error })
      return
    }
    if (signal.aborted) return
    if (!matches(request, candidate, answer)) return stop(t('recovery.stale'))
    pending.current = null
    setStep({ kind: 'confirm', query: candidate, impact: answer })
  }

  const write = async (candidate: RecoveryQuery, checked: RecoveryImpact, signal: AbortSignal) => {
    setStep({ kind: 'writing', query: candidate, impact: checked })
    onBusy?.(true)
    let result: RecoveryResult
    try {
      result = await api.recover(repo, { ...candidate, fingerprint: checked.fingerprint })
    } catch (cause) {
      if (signal.aborted) return
      const error = failureOf(cause)
      const message = jj && error.code === 'worktree-dirty' ? checkoutFailure(t, error)
        : withSnapshot(t, error, writeFailure(t, error))
      return stop(message)
    } finally {
      onBusy?.(false)
    }
    if (signal.aborted) return
    if (result.action !== checked.action || result.name !== checked.name || result.to !== checked.to) {
      return stop(t('recovery.unknown'))
    }
    onFinish(result)
  }

  const submit = () => {
    if (!canSubmit || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    if (step.kind === 'confirm') void write(step.query, step.impact, controller.signal)
    else void preview(naming ? { ...query, name } : query, controller.signal)
  }

  const cancel = () => {
    if (impact && pending.current) return
    invalidate()
    onCancel()
  }

  return (
    <Dialog key={impact ? 'confirm' : 'preview'} className="vcs-change-dialog vcs-recovery-dialog"
      titleId="vcs-recovery-title" title={title} repo={repo} t={t} blocked={blocked}
      busy={step.kind === 'writing'} busyLabel={t('recovery.writing')} canSubmit={canSubmit}
      cancelAutofocus={!!impact || !naming} danger={!!impact && !naming}
      confirmLabel={impact ? title : t('recovery.preview')}
      onSubmit={submit} onCancel={cancel}>
      <p className="vcs-dialog-text"><code>{query.selector ?? query.id.slice(0, 12)}</code> · <bdi>{description}</bdi></p>
      {query.parent && <p className="vcs-dialog-text">{t('operations.parentLabel')} <code>{query.parent.slice(0, 12)}</code></p>}
      {naming && !impact && <>
        <label className="vcs-dialog-label" htmlFor="vcs-recovery-name">{label}</label>
        <DialogTextInput id="vcs-recovery-name" autoFocusTarget value={name} aria-invalid={invalid || undefined} readOnly={step.kind === 'refused'}
          onChange={event => {
            invalidate()
            setName(event.currentTarget.value)
            setStep({ kind: 'edit' })
          }} onKeyDown={event => {
            if (event.key === 'Escape' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.stopPropagation()
          }} />
        {invalid && <p className="vcs-dialog-error" role="alert">{t('error.branchInvalid')}</p>}
      </>}
      {(impact || branch) && <p className="vcs-dialog-text">{label} <code><bdi>{impact?.name ?? branch}</bdi></code></p>}
      {impact?.from && <p className="vcs-dialog-text">{t('recovery.from')} <code>{impact.from}</code></p>}
      {impact && impact.from === impact.to ? <p className="vcs-dialog-text">{t('name.stays')}</p>
        : target && <p className="vcs-dialog-text">{t('recovery.to')}
        {'side' in query && <> · {t(query.side === 'before' ? 'operations.view.before' : 'operations.view.after')}</>}
        {' '}<code>{target}</code></p>}
      {impact?.diff && <pre className="vcs-recovery-diff" tabIndex={0}>{impact.diff}</pre>}
      {impact && <p className={naming ? 'vcs-dialog-text' : 'vcs-dialog-warning'}>{risk(t, action)}</p>}
      {step.kind === 'refused' && <p className="vcs-dialog-error" role="alert">{step.message} {t('change.draft')}</p>}
      {step.kind === 'edit' && step.error && <p className="vcs-dialog-error" role="alert">
        {previewFailure(t, action, step.error)}
      </p>}
      {step.kind === 'checking' && <p className="vcs-dialog-busy" role="status">
        <StateDot state="ongoing" size={12} />{t('recovery.checking')}
      </p>}
    </Dialog>
  )
}

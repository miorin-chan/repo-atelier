/** A selected revision stays pinned while the user reviews it or edits its description. */
import { useEffect, useState } from 'react'
import { CHANGE_DESCRIPTION_BYTES, recordedDescription } from '../core/change.js'
import type { ChangeTargetImpact } from '../core/protocol.js'
import { failureOf, type Api, type ApiFailure, type ChangeCommand } from './api.js'
import { Dialog } from './Dialog.jsx'
import { formatCount, shortChangeId, shortSha } from './format.js'
import type { Translate } from './translate.js'
import type { ChangeTargetRequest } from './useRepoActions.js'

interface Props {
  request: ChangeTargetRequest
  api: Api
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onConfirm: (impact: ChangeTargetImpact, command: ChangeCommand) => void
  t: Translate
  locale?: string
}

function failureText(error: ApiFailure, submitted: boolean, t: Translate, locale?: string) {
  if (error.affectedWorkspaces?.length) {
    return t('change.snapshotRisk', { names: new Intl.ListFormat(locale).format(error.affectedWorkspaces) })
  }
  if (error.code === 'worktree-stale') return t('change.expired')
  if (error.code === 'worktree-protected') return t('change.unsafe')
  if (error.code === 'busy') return t('error.busy')
  if (error.code === 'worktree-partial' || (submitted && ['network', 'internal', 'timeout'].includes(error.code ?? ''))) {
    return t('change.unknown')
  }
  return t('change.error')
}

function ChangeRevision({ label, id, sha, subject }: { label: string; id: string; sha: string; subject?: string }) {
  return (
    <details className="vcs-dialog-text">
      <summary tabIndex={0}>{label}{' '}<code>{shortChangeId(id)} · {shortSha(sha)}</code>
        {subject && <bdi className="vcs-change-subject">{subject}</bdi>}
      </summary>
      <code>{id}</code><br /><code>{sha}</code>
    </details>
  )
}

export function ChangeTargetDialog({ request, api, error, busy, blocked, onCancel, onConfirm, t, locale }: Props) {
  const [impact, setImpact] = useState<ChangeTargetImpact | null>(null)
  const [failure, setFailure] = useState<ApiFailure | null>(null)
  const [draft, setDraft] = useState('')
  const { repo, head, target, kind } = request
  const describe = kind === 'describe'
  useEffect(() => {
    const controller = new AbortController()
    void api.changeTargetImpact(repo, head, target, controller.signal).then(answer => {
      if (controller.signal.aborted) return
      setDraft(answer.description)
      setImpact(answer)
    }, reason => {
      if (!controller.signal.aborted) setFailure(failureOf(reason))
    })
    return () => { controller.abort() }
  }, [api, repo, head, target])

  const changed = impact !== null && describe && recordedDescription(draft) !== recordedDescription(impact.description)
  const tooLong = changed && new TextEncoder().encode(draft).byteLength > CHANGE_DESCRIPTION_BYTES
  const names = (items: string[]) => new Intl.ListFormat(locale).format(items)
  const reason = error ? failureText(error, true, t, locale) : failure ? failureText(failure, false, t, locale)
    : impact?.affectedWorkspaces.length ? t('change.snapshotRisk', { names: names(impact.affectedWorkspaces) })
    : describe && impact?.rewriteWorkspaces.length ? t('change.rewrite', { names: names(impact.rewriteWorkspaces) })
    : describe && impact?.targetImmutable ? t('change.immutable') : null
  const canSubmit = impact !== null && !busy && !blocked && !reason && !tooLong && (!describe || changed)
  const onSubmit = () => {
    if (!impact || !canSubmit) return
    onConfirm(impact, describe ? { action: 'describe', description: draft } : { action: 'new' })
  }
  return (
    <Dialog key={impact ? 'ready' : 'loading'} className="vcs-change-dialog" titleId="vcs-change-title"
      title={t(describe ? 'change.describe' : 'change.fromHere')} busy={busy} blocked={blocked} t={t}
      cancelAutofocus={!describe || !!reason} canSubmit={canSubmit} confirmLabel={t(describe ? 'change.save' : 'change.start')}
      busyLabel={t(describe ? 'change.saving' : 'change.working')} onCancel={onCancel} onSubmit={onSubmit}>
      {!impact ? !reason && <p className="vcs-dialog-busy" role="status">{t('change.inspect')}</p> : (
        <>
          <ChangeRevision label={t('change.current', { workspace: impact.workspace })} id={impact.changeId} sha={head} />
          <ChangeRevision label={t(describe ? 'change.target' : 'change.parent')} id={impact.targetChangeId} sha={target}
            {...(!describe && { subject: impact.description.split('\n', 1)[0].trim() || t('commit.noDescription') })} />
          {describe ? (
            <>
              <label className="vcs-dialog-label" htmlFor="vcs-change-description">{t('change.description')}</label>
              <textarea id="vcs-change-description" className="vcs-dialog-input" rows={5} data-autofocus={reason ? undefined : ''}
                value={draft} onChange={event => setDraft(event.currentTarget.value)} readOnly={busy || !!reason}
                onKeyDown={event => {
                  const { isComposing, keyCode } = event.nativeEvent
                  if (event.key === 'Escape' && (isComposing || keyCode === 229)) event.stopPropagation()
                }}
                aria-invalid={tooLong || undefined} />
              <p className="vcs-dialog-text">{t('change.descendants', { number: formatCount(impact.descendants, locale) })}</p>
              {tooLong && <p className="vcs-dialog-error" role="alert">{t('change.tooLong')}</p>}
            </>
          ) : (
            <>
              <p className="vcs-dialog-text">{t('change.leave')}</p>
              {impact.mayAbandon && <p className="vcs-dialog-text">{t('change.abandon')}</p>}
              {impact.targetConflict && <p className="vcs-dialog-text">{t('change.inherit')}</p>}
            </>
          )}
        </>
      )}
      {reason && <p className="vcs-dialog-error" role="alert">{reason}{changed && ` ${t('change.draft')}`}</p>}
    </Dialog>
  )
}

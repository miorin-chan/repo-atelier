/** Keep both the working copy and the selected revision pinned through confirmation. */
import { useEffect, useState } from 'react'
import { CHANGE_DESCRIPTION_BYTES, recordedDescription } from '../core/change.js'
import type { ChangeTargetImpact } from '../core/protocol.js'
import { failureOf, type Api, type ApiFailure, type ChangeCommand } from './api.js'
import { Dialog } from './Dialog.jsx'
import { formatCount, shortChangeId, shortSha } from './format.js'
import type { Translate } from './translate.js'
import type { ChangeTargetRequest } from './useRepoActions.js'
import { uncertainWrite, withSnapshot } from './writeProtection.js'

interface Props {
  request: ChangeTargetRequest
  api: Api
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onRefusal: (error: ApiFailure) => void
  onConfirm: (impact: ChangeTargetImpact, command: ChangeCommand) => void
  t: Translate
  locale?: string
}

function failureText(error: ApiFailure, submitted: boolean, t: Translate, locale?: string) {
  if (error.affectedWorkspaces?.length) {
    return t('change.snapshotRisk', { names: new Intl.ListFormat(locale).format(error.affectedWorkspaces) })
  }
  if (error.code === 'worktree-stale') return t('change.expired')
  if (error.code === 'worktree-dirty') return t('revision.blocked.gitIndex')
  if (error.code === 'diverged') return t('snapshot.diverged')
  if (error.code === 'worktree-protected') return t('change.unsafe')
  if (error.code === 'busy') return t('error.busy')
  if (error.code === 'worktree-partial' || (submitted && uncertainWrite(error))) {
    return t('change.unknown')
  }
  return t('change.error')
}

function ChangeRevision({ label, id, sha, subject, conflict }: {
  label: string; id: string; sha: string; subject?: string; conflict?: string
}) {
  return (
    <details className="vcs-dialog-text">
      <summary tabIndex={0}>{label}{' '}<code>{shortChangeId(id)} · {shortSha(sha)}</code>
        {conflict && ` · ${conflict}`}
        {subject && <bdi className="vcs-change-subject">{subject}</bdi>}
      </summary>
      <code>{id}</code><br /><code>{sha}</code>
    </details>
  )
}

const labels = {
  from: ['change.fromHere', 'change.start', 'change.working'],
  describe: ['change.describe', 'change.save', 'change.saving'],
  edit: ['change.edit', 'change.edit', 'change.editing'],
  merge: ['change.merge', 'change.merge', 'change.merging'],
} satisfies Record<ChangeTargetRequest['kind'], [string, string, string]>

function commandFor({ kind, reference }: ChangeTargetRequest, draft: string): ChangeCommand {
  switch (kind) {
    case 'from': return { action: 'new' }
    case 'describe': return { action: 'describe', description: draft }
    case 'edit': return { action: 'edit' }
    case 'merge': return reference ? { action: 'merge', reference } : { action: 'merge' }
  }
}

function blockedReason(kind: ChangeTargetRequest['kind'], impact: ChangeTargetImpact, t: Translate, locale?: string) {
  const { head, target, affectedWorkspaces, rewriteWorkspaces, targetImmutable } = impact
  const names = (items: string[]) => new Intl.ListFormat(locale).format(items)
  if (affectedWorkspaces.length) return t('change.snapshotRisk', { names: names(affectedWorkspaces) })
  if (kind === 'edit' || kind === 'describe') {
    if (rewriteWorkspaces.length) {
      return t(kind === 'edit' ? 'change.editShared' : 'change.rewrite', { names: names(rewriteWorkspaces) })
    }
    if (targetImmutable) return t(kind === 'edit' ? 'change.editImmutable' : 'change.immutable')
  }
  if ((kind === 'edit' || kind === 'merge') && (head === target || target === '0'.repeat(40))) return t('change.expired')
  if (kind === 'merge' && head === '0'.repeat(40)) return t('change.expired')
  if ((kind === 'edit' || kind === 'merge') && impact.uncertainWorkspaces?.length) {
    return `${t('change.unsafe')} (${names(impact.uncertainWorkspaces)})`
  }
  return null
}

function MergeEffects({ impact, t }: { impact: ChangeTargetImpact; t: Translate }) {
  return (
    <>
      {impact.headEmpty && <p className="vcs-dialog-text">{t('change.mergeEmpty')}</p>}
      {impact.relation === 'ancestor' && <p className="vcs-dialog-text">{t('change.mergeAncestor')}</p>}
      {impact.relation === 'descendant' && <p className="vcs-dialog-text">{t('change.mergeDescendant')}</p>}
      <p className="vcs-dialog-text">{t('change.mergeConflict')}</p>
    </>
  )
}

export function ChangeTargetDialog({ request, api, error, busy, blocked, onCancel, onConfirm, onRefusal, t, locale }: Props) {
  const [impact, setImpact] = useState<ChangeTargetImpact | null>(null)
  const [failure, setFailure] = useState<ApiFailure | null>(null)
  const [draft, setDraft] = useState('')
  const { repo, head, target, kind, reference } = request
  const describe = kind === 'describe'
  const merge = kind === 'merge'
  const [title, confirm, working] = labels[kind]
  useEffect(() => {
    const controller = new AbortController()
    void api.changeTargetImpact(repo, head, target, controller.signal, describe ? 'describe' : undefined).then(answer => {
      if (controller.signal.aborted) return
      setDraft(answer.description)
      setImpact(answer)
    }, reason => {
      if (controller.signal.aborted) return
      const failure = failureOf(reason)
      setFailure(failure)
      onRefusal(failure)
    })
    return () => { controller.abort() }
  }, [api, repo, head, target, describe, onRefusal])

  const changed = impact !== null && describe && recordedDescription(draft) !== recordedDescription(impact.description)
  const tooLong = changed && new TextEncoder().encode(draft).byteLength > CHANGE_DESCRIPTION_BYTES
  const reason = error ? failureText(error, true, t, locale) : failure ? failureText(failure, false, t, locale)
    : impact ? blockedReason(kind, impact, t, locale) : null
  const canSubmit = impact !== null && !busy && !blocked && !reason && !tooLong && (!describe || changed)
  const onSubmit = () => {
    if (!impact || !canSubmit) return
    onConfirm(impact, commandFor(request, draft))
  }
  return (
    <Dialog key={impact ? 'ready' : 'loading'} className="vcs-change-dialog" titleId="vcs-change-title"
      title={t(title)} repo={repo} busy={busy} blocked={blocked} t={t}
      cancelAutofocus={!describe || !!reason} canSubmit={canSubmit} confirmLabel={t(confirm)}
      busyLabel={t(working)} onCancel={onCancel} onSubmit={onSubmit}>
      {!impact ? !reason && <p className="vcs-dialog-busy" role="status">{t('change.inspect')}</p> : (
        <>
          <ChangeRevision label={t(merge ? 'change.firstParent' : 'change.current', { workspace: impact.workspace })}
            id={impact.changeId} sha={head} subject={impact.headSubject || t('commit.noDescription')}
            conflict={impact.conflict ? t('status.conflict') : undefined} />
          <ChangeRevision label={t(merge ? 'change.secondParent' : kind === 'from' ? 'change.parent' : 'change.target')}
            id={impact.targetChangeId} sha={target} conflict={impact.targetConflict ? t('status.conflict') : undefined}
            subject={describe ? undefined : impact.description.split('\n', 1)[0].trim() || t('commit.noDescription')} />
          {merge && reference && <p className="vcs-dialog-text"><bdi>
            {t(reference.kind === 'bookmark' ? 'change.bookmarkParent' : 'change.tagParent', { name: reference.name })}
          </bdi></p>}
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
          ) : merge ? <MergeEffects impact={impact} t={t} /> : (
            <>
              <p className="vcs-dialog-text">{kind === 'edit'
                ? t('change.editRisk', { number: formatCount(impact.descendants, locale) }) : t('change.leave')}</p>
              {impact.mayAbandon && <p className="vcs-dialog-text">{t(impact.headMerge ? 'change.abandonMerge' : 'change.abandon')}</p>}
              {kind === 'from' && impact.targetConflict && <p className="vcs-dialog-text">{t('change.inherit')}</p>}
            </>
          )}
        </>
      )}
      {reason && <p className="vcs-dialog-error" role="alert">{withSnapshot(t, error, reason)}{changed && ` ${t('change.draft')}`}</p>}
    </Dialog>
  )
}

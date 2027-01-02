/** Explicit recording after the opening snapshot still requires confirmation. */
import { useCallback } from 'react'
import type { SnapshotImpact } from '../core/protocol.js'
import type { Api, ApiFailure } from './api.js'
import { Dialog } from './Dialog.jsx'
import { errorMessage, shortChangeId, shortSha } from './format.js'
import type { Translate } from './translate.js'
import { usePreflightInspection } from './usePreflightInspection.js'
import { Button } from './ui.jsx'
import type { SnapshotRequest } from './useRepoActions.js'
import { sharedWorkspaceRefusal, withSnapshot } from './writeProtection.js'

interface Props {
  request: SnapshotRequest
  api: Api
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onConfirm: (impact: SnapshotImpact) => void
  invalidated?: boolean
  onReviewGit?: () => void
  t: Translate
  locale?: string
}

export function snapshotFailure(error: ApiFailure, submitted: boolean, t: Translate, locale?: string) {
  switch (error.code) {
    case 'worktree-dirty': return t('snapshot.dirty')
    case 'worktree-stale': return t('snapshot.stale')
    case 'worktree-partial': return t(submitted && error.snapshotRecorded === true ? 'change.checkoutUnknown' : 'change.unknown')
    case 'worktree-protected': return error.affectedWorkspaces?.length
      ? sharedWorkspaceRefusal(t, 'change.snapshotRisk', error.affectedWorkspaces, locale) : t('snapshot.protected')
    case 'diverged': return t('snapshot.diverged')
    case 'busy': return t('error.busy')
    case 'worktree-failed': return t('change.error')
    default: return submitted ? t('change.unknown') : errorMessage(t, error)
  }
}

export function SnapshotDialog({ request, api, error, busy, blocked, onCancel, onConfirm, invalidated, onReviewGit, t, locale }: Props) {
  const inspect = useCallback((req: SnapshotRequest, signal: AbortSignal) => api.snapshotImpact(req.repo, req.head, signal), [api])
  const { current } = usePreflightInspection({ scopeKey: request, query: request, inspect })
  const impact = current?.status === 'ready' ? current.data : null
  const failure = error ?? (current?.status === 'error' ? current.error : invalidated && !busy ? { code: 'worktree-stale' } : null)
  const canSubmit = !!impact && !failure && !busy && !blocked
  return (
    <Dialog className="vcs-snapshot-dialog" titleId="vcs-snapshot-title" title={t('snapshot.title')} repo={request.repo}
      t={t} busy={busy} blocked={blocked}
      cancelAutofocus confirmLabel={t('snapshot.confirm')} busyLabel={t('snapshot.working')} canSubmit={canSubmit}
      onCancel={onCancel} onSubmit={() => { if (canSubmit) onConfirm(impact) }}>
      {impact && <p className="vcs-dialog-text">{t('change.current', { workspace: impact.workspace })}{' '}
        <code>{shortChangeId(impact.changeId)} · {shortSha(impact.head)}</code></p>}
      <p className="vcs-dialog-text">{t('snapshot.effect')}</p>
      {failure ? <p className="vcs-dialog-error" role="alert">{invalidated && !error && current?.status !== 'error'
        ? t('gitView.stale') : withSnapshot(t, error, snapshotFailure(failure, !!error, t, locale))}</p>
        : current === undefined ? <p className="vcs-dialog-busy" role="status">{t('change.inspect')}</p> : null}
      {onReviewGit && failure?.code && !busy && ['worktree-stale', 'worktree-protected', 'worktree-dirty'].includes(failure.code) && (
        <Button size="sm" variant="outline" data-git-view-staged="" onClick={onReviewGit}>{t('gitView.showStaged')}</Button>
      )}
    </Dialog>
  )
}

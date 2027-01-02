/** Confirm the destination and new upstream before a branch's first push. */
import { useCallback } from 'react'
import type { PublishTarget } from '../core/protocol.js'
import { ApiError } from './api.js'
import type { Api, ApiFailure } from './api.js'
import { Dialog } from './Dialog.jsx'
import type { Translate } from './translate.js'
import { usePreflightInspection } from './usePreflightInspection.js'

interface PublishDialogProps {
  api: Api
  repo: string
  busy: boolean
  blocked: boolean
  error: ApiFailure | null
  t: Translate
  onCancel: () => void
  onConfirm: (target: PublishTarget) => void
}

export function PublishDialog({ api, repo, busy, blocked, error, t, onCancel, onConfirm }: PublishDialogProps) {
  const inspect = useCallback(async (targetRepo: string, signal: AbortSignal) => {
    const result = await api.previewPublish(targetRepo, signal)
    if (typeof result?.remote !== 'string' || !result.remote || typeof result.branch !== 'string' || !result.branch) {
      throw new ApiError('publish-stale', 'Stale publish target.', 409)
    }
    return result
  }, [api])
  const { current } = usePreflightInspection({ scopeKey: repo, query: repo, inspect })
  const target = current?.status === 'ready' ? current.data : null
  const previewError = current?.status === 'error' ? current.error : error
  const canSubmit = target !== null && !busy && !blocked && error === null
  return (
    <Dialog
      titleId="vcs-publish-title"
      title={t('sync.publishTitle')}
      repo={repo}
      busy={busy}
      blocked={blocked}
      error={previewError}
      busyLabel={t('sync.pushing')}
      t={t}
      cancelAutofocus
      canSubmit={canSubmit}
      confirmLabel={t('sync.menuPush')}
      onCancel={onCancel}
      onSubmit={() => { if (canSubmit) onConfirm(target) }}
    >
      {current === undefined ? <p className="vcs-dialog-busy" role="status">{t('tag.remotesLoading')}</p> : null}
      {target !== null ? (
        <p className="vcs-dialog-text" role="status">{t('sync.publishText', {
          remote: target.remote, ref: `refs/heads/${target.branch}`, upstream: `${target.remote}/${target.branch}`,
        })}</p>
      ) : null}
    </Dialog>
  )
}

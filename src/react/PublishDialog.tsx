/** Confirm the destination and new upstream before a branch's first push. */
import { useEffect, useState } from 'react'
import type { PublishTarget } from '../core/protocol.js'
import { failureOf, type Api, type ApiFailure } from './api.js'
import { Dialog } from './Dialog.jsx'
import type { Translate } from './translate.js'

type Preview = { target: PublishTarget } | { error: ApiFailure }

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
  const [preview, setPreview] = useState<Preview | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    api.previewPublish(repo, controller.signal).then(target => {
      if (controller.signal.aborted) return
      if (typeof target?.remote !== 'string' || !target.remote || typeof target.branch !== 'string' || !target.branch) {
        setPreview({ error: { code: 'publish-stale' } })
      } else setPreview({ target })
    }).catch(reason => {
      if (!controller.signal.aborted) setPreview({ error: failureOf(reason) })
    })
    return () => controller.abort()
  }, [api, repo])

  const target = preview && 'target' in preview ? preview.target : null
  const canSubmit = target !== null && !busy && !blocked && error === null
  return (
    <Dialog
      titleId="vcs-publish-title"
      title={t('sync.publishTitle')}
      busy={busy}
      blocked={blocked}
      error={preview && 'error' in preview ? preview.error : error}
      busyLabel={t('sync.pushing')}
      t={t}
      cancelAutofocus
      canSubmit={canSubmit}
      confirmLabel={t('sync.menuPush')}
      onCancel={onCancel}
      onSubmit={() => { if (canSubmit) onConfirm(target) }}
    >
      <p className="vcs-dialog-text vcs-worktree-path"><code>{repo}</code></p>
      {preview === null ? <p className="vcs-dialog-busy" role="status">{t('tag.remotesLoading')}</p> : null}
      {target !== null ? (
        <p className="vcs-dialog-text vcs-worktree-path" role="status">{t('sync.publishText', {
          remote: target.remote, ref: `refs/heads/${target.branch}`, upstream: `${target.remote}/${target.branch}`,
        })}</p>
      ) : null}
    </Dialog>
  )
}

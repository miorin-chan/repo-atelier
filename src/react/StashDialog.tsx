/** One modal for saving, applying, recovering, or discarding a Git stash. */

import { useCallback, useEffect, useState } from 'react'
import type { Translate } from './translate.js'
import type { StashDetail, StashRequest } from '../core/stash-types.js'
import { STASH_MESSAGE_MAX } from '../core/stash-types.js'
import type { Api, ApiFailure } from './api.js'
import { failureOf } from './api.js'
import { validNewBranchName } from './branch.js'
import { Dialog, DialogTextInput } from './Dialog.jsx'
import { formatPlural, shortSha } from './format.js'
import { Checkbox, Tooltip } from './primitives.js'
import { STASH_BLOCK_COPY, stashCheckView } from './stash.js'
import { Button, CheckIcon, LineStat, RefBadge } from './ui.jsx'
import { usePreflightInspection } from './usePreflightInspection.js'
import type { StashDialogRequest } from './useRepoActions.js'

const COPY = {
  push: { title: 'stash.saveTitle', confirm: 'stash.saveConfirm' },
  apply: { title: 'stash.applyTitle', confirm: 'stash.applyConfirm' },
  branch: { title: 'stash.branchTitle', confirm: 'stash.branchConfirm' },
  drop: { title: 'stash.dropTitle', confirm: 'stash.dropConfirm' },
} as const

const VISIBLE_PATHS = 5

function CheckResult({ view, t, locale }: { view: ReturnType<typeof stashCheckView>; t: Translate; locale?: string }) {
  const { block, state } = view
  return (
    <div className="vcs-stash-check" data-state={state} role="status" aria-busy={state === 'checking' || undefined}>
      <div className="vcs-stash-check-message">
        {state === 'ok' ? <CheckIcon /> : block !== null ? <span className="vcs-stash-check-diamond" aria-hidden="true" /> : null}
        <span>{t(block !== null ? STASH_BLOCK_COPY[block.reason] : state === 'ok' ? 'stash.checkOk' : 'stash.checking')}</span>
      </div>
      {block !== null && block.paths.length > 0 ? (
        <ul className="vcs-stash-paths">
          {block.paths.slice(0, VISIBLE_PATHS).map(path => (
            <Tooltip key={path} label={path} side="top" delayMs={350} onlyWhenClipped maxWidth={420}>
              <li>{path}</li>
            </Tooltip>
          ))}
          {block.paths.length > VISIBLE_PATHS ? (
            <li className="vcs-stash-more-paths">
              {formatPlural(t, 'stash.morePaths', block.paths.length - VISIBLE_PATHS, locale)}
              {block.pathsTruncated ? '…' : null}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  )
}

interface StashDialogProps {
  api: Api
  request: StashDialogRequest
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onConfirm: (request: StashRequest) => void
  onBranch: () => void
  onClearError: () => void
  onMissing: (repo: string) => void
  t: Translate
  locale?: string
}

/** The caller keys the dialog by action and stash id so a branch shortcut gets a fresh input. */
export function StashDialog({
  api, request, error, busy, blocked, onCancel, onConfirm, onBranch, onClearError, onMissing, t, locale,
}: StashDialogProps) {
  const { kind, repo, current } = request
  const target = kind === 'push' ? null : request.stash
  const cachedDetail = kind === 'push' ? undefined : request.detail
  const [detail, setDetail] = useState<StashDetail | undefined>(cachedDetail)
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(true)
  const [restoreIndex, setRestoreIndex] = useState(true)
  const [dropAfter, setDropAfter] = useState(true)
  const [name, setName] = useState('')
  const [detailError, setDetailError] = useState<ApiFailure | null>(null)
  const sha = target?.sha
  const canRestoreIndex = kind === 'apply' && (detail?.staged ?? 0) > 0
  const index = canRestoreIndex && restoreIndex
  const mode = kind === 'branch' || (kind === 'apply' && detail !== undefined) ? kind : null

  useEffect(() => {
    if (kind !== 'apply' || sha === undefined || cachedDetail !== undefined) return undefined
    const controller = new AbortController()
    api.stash(repo, sha, controller.signal).then(({ stash }) => {
      if (!controller.signal.aborted) setDetail(stash)
    }).catch(err => {
      if (controller.signal.aborted) return
      const failure = failureOf(err)
      setDetailError(failure)
      if (failure.code === 'stash-missing') onMissing(repo)
    })
    return () => { controller.abort() }
  }, [api, cachedDetail, kind, onMissing, repo, sha])

  const checkKey = mode !== null && sha !== undefined ? `${mode}:${sha}:${index}` : null
  const inspectCheck = useCallback((_key: string, signal: AbortSignal) => (
    api.stashCheck(repo, sha!, mode!, index, signal)
  ), [api, index, mode, repo, sha])
  const onCheckError = useCallback((failure: ApiFailure) => {
    if (failure.code === 'stash-missing') onMissing(repo)
  }, [onMissing, repo])
  const { current: checkOutcome } = usePreflightInspection({
    scopeKey: `${repo}:${sha ?? ''}`,
    query: checkKey,
    inspect: inspectCheck,
    onError: onCheckError,
  })
  const preview = checkOutcome?.status === 'ready' ? checkOutcome.data : null
  const previewError = detailError ?? (checkOutcome?.status === 'error' ? checkOutcome.error : null)

  const view = stashCheckView(preview, error?.stashBlock)
  const failure = previewError ?? (error?.stashBlock === undefined ? error : null)
  const toSave = kind === 'push' ? request.summary.changed - (includeUntracked ? 0 : request.summary.untracked) : 0
  const added = kind === 'push' ? request.summary.added + (includeUntracked ? request.summary.untrackedAdded ?? 0 : 0) : 0
  const detached = current ?? t('top.detached')
  const validName = validNewBranchName(name.trim())
  const canConfirm = !busy && !blocked && (kind === 'drop'
    || (kind === 'push' && toSave > 0)
    || ((kind === 'apply' || kind === 'branch') && previewError === null && view.canConfirm && (kind !== 'branch' || validName)))
  const submit = () => {
    if (!canConfirm) return
    if (kind === 'push') onConfirm({ action: 'push', message: message.trim() || undefined, untracked: includeUntracked })
    else if (kind === 'apply') onConfirm({ action: 'apply', sha: request.stash.sha, index, drop: dropAfter })
    else if (kind === 'branch') onConfirm({ action: 'branch', sha: request.stash.sha, name: name.trim() })
    else onConfirm({ action: 'drop', sha: request.stash.sha })
  }

  return (
    <Dialog
      titleId="vcs-stash-dialog-title"
      title={t(COPY[kind].title)}
      busy={busy}
      blocked={blocked}
      error={failure}
      busyLabel={t('stash.working')}
      t={t}
      extraAction={kind === 'apply' && view.offerBranch
        ? <Button variant="outline" size="sm" disabled={busy} onClick={onBranch}>{t('stash.branch')}</Button>
        : null}
      cancelAutofocus={kind === 'apply' || kind === 'drop'}
      canSubmit={canConfirm}
      danger={kind === 'drop'}
      confirmLabel={t(COPY[kind].confirm)}
      onCancel={onCancel}
      onSubmit={submit}
      className="vcs-stash-dialog"
    >
      {kind === 'push' ? (
        <>
          <p className="vcs-dialog-commit">
            <Tooltip label={detached} side="top" delayMs={350} onlyWhenClipped maxWidth={360}>
              <span>{detached}</span>
            </Tooltip>
            <span>{formatPlural(t, 'detail.fileCount', toSave, locale)}</span>
            <LineStat added={added} deleted={request.summary.deleted} locale={locale} />
          </p>
          <label className="vcs-dialog-label" htmlFor="vcs-stash-message">{t('stash.message')}</label>
          <DialogTextInput id="vcs-stash-message" value={message} maxLength={STASH_MESSAGE_MAX}
            placeholder={t('stash.messagePlaceholder')} autoFocusTarget disabled={busy}
            onChange={event => { setMessage(event.currentTarget.value) }} />
          {request.summary.untracked > 0 ? (
            <Checkbox
              className="vcs-dialog-check"
              checked={includeUntracked}
              disabled={busy}
              label={formatPlural(t, 'stash.includeUntracked', request.summary.untracked, locale)}
              onChange={setIncludeUntracked}
            />
          ) : null}
          <p className="vcs-dialog-text">{t('stash.saveBody')}</p>
          {error?.stashBlock === undefined ? null : <CheckResult view={view} t={t} locale={locale} />}
        </>
      ) : (
        <>
          <Tooltip label={request.stash.message || undefined} side="top" delayMs={350} onlyWhenClipped maxWidth={420}>
            <p className="vcs-dialog-commit">
              <RefBadge reference={{ kind: 'stash', name: request.stash.selector }} />
              <span>{request.stash.message || t('stash.untitled')}</span>
              {kind === 'drop' && detail !== undefined
                ? <span>{formatPlural(t, 'detail.fileCount', detail.files.length, locale)}</span> : null}
            </p>
          </Tooltip>
          {kind === 'apply' ? (
            <>
              <p className="vcs-dialog-text">{t('stash.applyTarget', { branch: detached })}</p>
              {preview !== null && !preview.baseIsHead ? (
                <p className="vcs-dialog-text">{t('stash.applyMerge', {
                  base: shortSha(request.stash.base), head: preview.head === null ? t('top.unborn') : shortSha(preview.head),
                })}</p>
              ) : null}
            </>
          ) : null}
          {kind === 'branch' ? (
            <>
              <label className="vcs-dialog-label" htmlFor="vcs-stash-branch">{t('stash.branchName')}</label>
              <DialogTextInput id="vcs-stash-branch" value={name} autoFocusTarget disabled={busy}
                aria-invalid={name.trim() !== '' && !validName || undefined}
                onChange={event => { setName(event.currentTarget.value) }} />
              <p className="vcs-dialog-text">{t('stash.branchBody', { base: shortSha(request.stash.base) })}</p>
            </>
          ) : null}
          {kind === 'drop' ? <p className="vcs-dialog-text">{t('stash.dropBody')}</p> : null}
          {(kind === 'apply' || kind === 'branch') && previewError === null ? <CheckResult view={view} t={t} locale={locale} /> : null}
          {kind === 'apply' ? (
            <>
              {canRestoreIndex ? (
                <Checkbox
                  className="vcs-dialog-check"
                  checked={restoreIndex}
                  disabled={busy}
                  label={t('stash.restoreIndex')}
                  onChange={next => {
                    onClearError()
                    setRestoreIndex(next)
                  }}
                />
              ) : null}
              <Checkbox
                className="vcs-dialog-check"
                checked={dropAfter}
                disabled={busy}
                label={t('stash.dropAfter')}
                onChange={setDropAfter}
              />
            </>
          ) : null}
        </>
      )}
    </Dialog>
  )
}

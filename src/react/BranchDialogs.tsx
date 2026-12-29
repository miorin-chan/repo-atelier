/**
 * Rename, rebase, remote checkout, remote deletion and pull.
 *
 * The dialog sits over the panel, names the branch it acts on, and states what
 * the action does before it runs. Remote checkout asks for the local branch name and offers to
 * fast-forward an existing local branch when requested; remote delete removes
 * the branch for every fetcher. Escape cancels unless the write is already running; focus stays
 * inside the dialog while it is open.
 */

import { useEffect, useState } from 'react'
import type { Translate } from './translate.js'

import type { Api, ApiFailure, BranchesAnswer } from './api.js'
import { remoteDeletionExpired } from './branch.js'
import type { BranchDialogRequest, DialogConfirmValues } from './useRepoActions.js'
import { Dialog, DialogTextInput } from './Dialog.jsx'
import { shortSha } from './format.js'

/** The copy and confirmation label for each branch dialog kind. */
const DIALOG_COPY: Record<BranchDialogRequest['kind'], { title: string; action: string }> = {
  rename: { title: 'branch.renameTitle', action: 'branch.renameAction' },
  rebase: { title: 'branch.rebaseTitle', action: 'branch.rebaseAction' },
  'checkout-remote': { title: 'branch.checkoutRemoteTitle', action: 'branch.checkoutRemoteAction' },
  'delete-remote': { title: 'branch.deleteRemoteTitle', action: 'branch.deleteAction' },
  'pull-remote': { title: 'branch.pullTitle', action: 'branch.pullAction' },
}

/** Dialog state and action callbacks for one branch action. */
export interface BranchDialogProps {
  api: Api
  request: BranchDialogRequest | null
  error: ApiFailure | null
  busy: boolean
  blocked?: boolean
  branches?: readonly BranchesAnswer['branches'][number][]
  loadBranches?: () => void
  onClearError?: () => void
  onCancel: () => void
  onConfirm: (values: DialogConfirmValues) => void
  t: Translate
}

/**
 * Render the open branch dialog.
 * The request action id is one of the operations the menu confirms here; `push`
 * runs directly from the menu and never reaches this dialog.
 */
export function BranchDialog({
  request, api, error, busy, blocked = false, branches, loadBranches, onClearError, onCancel, onConfirm, t,
}: BranchDialogProps) {
  const [name, setName] = useState(
    request?.kind === 'checkout-remote' ? request.local ?? '' : request?.branch ?? '',
  )
  type Local = BranchesAnswer['branches'][number]
  const [confirmed, setConfirmed] = useState<Local>()
  const [exact, setExact] = useState<Local>()
  const [submittedLocal, setSubmittedLocal] = useState<string | null>(null)
  const [knownExisting, setKnownExisting] = useState<string | null>(null)
  const checkoutRemote = request?.kind === 'checkout-remote'
  const trimmed = name.trim()
  const existingBranch = checkoutRemote && trimmed !== ''
    ? branches?.find(entry => entry.name === trimmed) ?? (exact?.name === trimmed ? exact : undefined)
    : undefined
  const errorBranchExists = checkoutRemote && error?.code === 'branch-exists' && trimmed !== ''
    && (submittedLocal === null ? trimmed === (request?.local ?? '').trim() : submittedLocal === trimmed)
  const localExists = existingBranch !== undefined || errorBranchExists || knownExisting === trimmed
  const occupiedElsewhere = existingBranch?.occupied === true && !existingBranch.current
  const isCurrentLocal = existingBranch?.current === true
  const canFastForward = existingBranch?.sha !== undefined && !occupiedElsewhere
  const fastForward = canFastForward && confirmed?.name === trimmed && confirmed.sha === existingBranch.sha
    && confirmed.current === existingBranch.current

  useEffect(() => {
    if (checkoutRemote) loadBranches?.()
  }, [checkoutRemote, loadBranches])

  const conflict = errorBranchExists ? trimmed : undefined
  useEffect(() => {
    if (conflict) setKnownExisting(conflict)
    if (checkoutRemote && (conflict || error?.code === 'branch-in-use')) loadBranches?.()
  }, [checkoutRemote, conflict, error?.code, loadBranches])

  useEffect(() => {
    if (!checkoutRemote || existingBranch || !errorBranchExists || !request.repo) return
    // The quick picker is capped. Resolve an omitted receiver before offering to move it.
    const controller = new AbortController()
    void api.refs(request.repo, { kind: 'branch', name: trimmed }, controller.signal).then(({ entries }) => {
      const found = entries.find(entry => entry.kind === 'branch' && entry.name === trimmed)
      if (!controller.signal.aborted && found?.kind === 'branch') setExact({ ...found, occupied: !!found.checkout })
    }).catch(() => { /* The existing branch refusal remains visible. */ })
    return () => controller.abort()
  }, [api, checkoutRemote, errorBranchExists, existingBranch, request?.repo, trimmed])

  if (request === null) return null

  const copy = DIALOG_COPY[request.kind]
  const naming = request.kind === 'rename' || checkoutRemote
  const destructive = request.kind === 'delete-remote'
  const current = request.expected === undefined ? request.current ?? '' : `${request.current} (${shortSha(request.expected.head)})`
  const remoteRef = request.kind === 'delete-remote' && request.remote && request.branch.startsWith(`${request.remote}/`)
    && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(request.expectedTip ?? '')
    ? `refs/heads/${request.branch.slice(request.remote.length + 1)}` : null
  const stale = error?.code === 'ref-stale' || error?.code === 'checkout-stale' || remoteDeletionExpired(request.kind, error?.code)
  const canSubmit = !busy && !blocked && !stale && (!destructive || remoteRef !== null)
    && (!naming || (trimmed !== '' && (checkoutRemote ? !localExists || fastForward : trimmed !== request.branch)))
  const confirmLabel = fastForward
    ? t(isCurrentLocal ? 'branch.fastForwardAction' : 'branch.fastForwardCheckoutAction')
    : t(copy.action)
  const confirmLocal = (branch?: Local) => {
    setConfirmed(branch)
    if (error && !stale) onClearError?.()
  }

  const submit = () => {
    if (!canSubmit) return
    if (request.kind === 'rename') onConfirm({ name: trimmed })
    else if (request.kind === 'checkout-remote') {
      setSubmittedLocal(trimmed)
      onConfirm(fastForward && confirmed ? { local: trimmed, fastForward: true, localTip: confirmed.sha, localCurrent: confirmed.current }
        : { local: trimmed })
    } else onConfirm({})
  }

  return (
    <Dialog
      titleId="vcs-branch-dialog-title"
      title={t(copy.title)}
      repo={request.repo}
      busy={busy}
      blocked={blocked}
      error={error}
      busyLabel={t('branch.working')}
      t={t}
      cancelAutofocus={!naming}
      canSubmit={canSubmit}
      danger={destructive}
      confirmLabel={confirmLabel}
      onCancel={onCancel}
      onSubmit={submit}
    >
      {naming && (
        <>
          <p className="vcs-dialog-text">
            {!checkoutRemote ? t('branch.renameText', { branch: request.branch }) : t(
              !localExists ? 'branch.checkoutRemoteText'
                : occupiedElsewhere ? 'branch.checkoutRemoteOccupiedHint'
                : fastForward ? (isCurrentLocal ? 'branch.checkoutRemoteFastForwardCurrentHint' : 'branch.checkoutRemoteFastForwardHint')
                : 'branch.checkoutRemoteExistsHint',
              !localExists
                ? { branch: request.branch, remote: request.remote }
                : occupiedElsewhere
                  ? { local: trimmed }
                  : { branch: request.branch, local: trimmed },
            )}
          </p>
          <label className="vcs-dialog-label" htmlFor="vcs-branch-name">{t(checkoutRemote ? 'branch.localName' : 'branch.newName')}</label>
          <DialogTextInput
            id="vcs-branch-name"
            value={name}
            disabled={busy}
            autoFocusTarget
            onChange={event => {
              setName(event.currentTarget.value)
              if (checkoutRemote) confirmLocal()
            }}
          />
          {existingBranch?.sha && <p className="vcs-dialog-text"><code>refs/heads/{trimmed} · {existingBranch.sha}</code></p>}
          {occupiedElsewhere && existingBranch.checkout && <p className="vcs-dialog-text">{existingBranch.checkout}</p>}
          {canFastForward ? (
            <label className="vcs-dialog-check" htmlFor="vcs-branch-fast-forward">
              <input
                id="vcs-branch-fast-forward"
                type="checkbox"
                checked={fastForward}
                disabled={busy}
                onChange={event => confirmLocal(event.currentTarget.checked ? existingBranch : undefined)}
              />
              <span>
                {t(
                  isCurrentLocal ? 'branch.checkoutRemoteFastForwardCurrent' : 'branch.checkoutRemoteFastForward',
                  { local: trimmed, branch: request.branch },
                )}
              </span>
            </label>
          ) : null}
        </>
      )}
      {destructive ? (
        <>
          <p className="vcs-dialog-text">{t('branch.deleteRemoteText', { branch: request.branch })}</p>
          {remoteRef === null ? <p className="vcs-dialog-error" role="alert">{t('error.remoteBranchStale')}</p> : (
            <p className="vcs-dialog-text">
              <code>{request.remote} · {remoteRef}</code><br /><code>{request.expectedTip}</code>
            </p>
          )}
        </>
      ) : null}
      {request.kind !== 'delete-remote' && request.expectedTip ? (
        <p className="vcs-dialog-text"><code>{request.branch} · {shortSha(request.expectedTip)}</code></p>
      ) : null}
      {request.kind === 'rebase' ? (
        <p className="vcs-dialog-text">{t('branch.rebaseText', { branch: request.branch, current })}</p>
      ) : null}
      {request.kind === 'pull-remote' ? (
        <p className="vcs-dialog-text">{t('branch.pullText', { branch: request.branch, current })}</p>
      ) : null}
    </Dialog>
  )
}

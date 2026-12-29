/** One confirmation for a local Jujutsu name, pinned to a recorded commit. */
import { useEffect, useState } from 'react'
import type { NameImpact } from '../core/protocol.js'
import { failureOf, type Api, type ApiFailure } from './api.js'
import { Dialog, DialogSelect, DialogTextInput } from './Dialog.jsx'
import { formatCount, shortChangeId, shortSha } from './format.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'
import type { NameRequest } from './useRepoActions.js'
import { refusedInspection, withSnapshot } from './writeProtection.js'

interface Props {
  request: NameRequest
  api: Api
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onRefusal: (error: ApiFailure) => void
  onDraft: (value: string) => void
  onClearError: () => void
  onConfirm: (impact: NameImpact, name: string) => void
  t: Translate
  locale?: string
}

interface Draft {
  name: string
  /** The bookmark's position when it was chosen. */
  commit?: string
}

type Inspection = { api: Api; request: NameRequest; draft: Draft } & (
  | { impact: NameImpact; failure?: never }
  | { impact?: never; failure: ApiFailure }
)

function useInspection(api: Api, request: NameRequest, draft: Draft) {
  const [inspection, setInspection] = useState<Inspection>()
  useEffect(() => {
    const { repo, selected, target, kind } = request
    const controller = new AbortController()
    const inspect = () => {
      void api.nameImpact(repo, selected, target, kind, draft.name, controller.signal).then(impact => {
        if (!controller.signal.aborted) setInspection({ api, request, draft, impact })
      }, cause => {
        if (!controller.signal.aborted) setInspection({ api, request, draft, failure: failureOf(cause) })
      })
    }
    const timer = kind !== 'advance' && draft.name ? setTimeout(inspect, 200) : undefined
    if (timer === undefined) inspect()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, request, draft])

  // Keep the pinned revision and picker stable while typing. Even A → B → A needs a fresh check.
  const last = inspection?.api === api && inspection.request === request ? inspection : undefined
  return { revision: last?.impact, current: last?.draft === draft ? last : undefined }
}

function Revision({ label, id, sha, subject }: { label: string; id: string; sha: string; subject?: string }) {
  return (
    <details className="vcs-dialog-text">
      <summary tabIndex={0}>{label}{' '}<code>{shortChangeId(id)} · {shortSha(sha)}</code>
        {subject && <bdi className="vcs-change-subject">{subject}</bdi>}
      </summary>
      <code>{id}</code><br /><code>{sha}</code>
    </details>
  )
}

function CommitList({ label, commits }: { label: string; commits: string[] }) {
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

function sharedRisk(names: string[], t: Translate, locale?: string) {
  return names.length ? t('name.shared', { names: new Intl.ListFormat(locale).format(names) }) : t('change.unsafe')
}

function blockReason(impact: NameImpact, t: Translate, locale?: string) {
  switch (impact.blocked) {
    case 'duplicate': return t('name.duplicate')
    case 'invalid': return t('name.invalid')
    case 'ineligible': return t('name.ineligible')
    case 'single': return t('name.single', { workspace: impact.workspace })
    case 'shared': case 'unknown': return sharedRisk(impact.affectedWorkspaces, t, locale)
    case 'missing': case null: return null
  }
}

function failureText(error: ApiFailure, t: Translate, locale?: string) {
  if (error.code === 'worktree-dirty') return t('revision.blocked.gitIndex')
  if (error.code === 'diverged') return t('snapshot.diverged')
  if (error.code === 'worktree-protected') return sharedRisk(error.affectedWorkspaces ?? [], t, locale)
  if (error.code === 'busy') return t('error.busy')
  return t('change.error')
}

function Effects({ impact, t, locale }: { impact: NameImpact; t: Translate; locale?: string }) {
  const { protectedCommits, targetConflict, movesHead, conflict, workspace } = impact
  if (impact.blocked && ['missing', 'duplicate', 'invalid', 'ineligible'].includes(impact.blocked)) return null
  return (
    <>
      {targetConflict && <p className="vcs-dialog-text">{t('name.conflict')}</p>}
      {protectedCommits.length > 0 && <CommitList commits={protectedCommits}
        label={t('name.protected', { number: formatCount(protectedCommits.length, locale) })} />}
      {movesHead ? <p className="vcs-dialog-text">{t('name.moves', { workspace })}
        {(conflict || targetConflict) && ` ${t('name.inherit')}`}</p>
        : impact.blocked === null && <p className="vcs-dialog-text">{t('name.stays')}</p>}
    </>
  )
}

export function NameDialog({ request, api, error, busy, blocked, onCancel, onDraft, onClearError, onConfirm, onRefusal, t, locale }: Props) {
  const { repo, kind, fixedName, fixedCommit, targetWorkspaces } = request
  const [draft, setDraft] = useState<Draft>({ name: fixedName ?? request.draft ?? '', commit: fixedCommit })
  const { name } = draft
  const { revision, current } = useInspection(api, request, draft)
  useEffect(() => {
    if (current?.failure) onRefusal(current.failure)
  }, [current, onRefusal])
  const impact = current?.impact
  const advance = kind === 'advance'
  const title = t(advance ? 'name.advance' : kind === 'tag' ? 'name.tag' : 'name.bookmark')
  const candidates = revision?.candidates ?? []
  const source = candidates.find(candidate => candidate.name === name)
  const changed = impact && ((draft.commit !== undefined && draft.commit !== source?.commit)
    || (fixedName !== undefined && impact.target !== impact.head))
  const unknown = !!error && !refusedInspection(error) && error.code !== 'worktree-failed' && error.code !== 'busy'
  const failure = error ?? current?.failure
  const stale = changed || failure?.code === 'worktree-stale'
  const expiredShortcut = stale && fixedName !== undefined
  const reason = unknown ? t('change.unknown')
    : expiredShortcut ? t('name.shortcutStale', { name })
    : stale && advance && name ? t('name.advanceStale', { name })
    : stale ? t('name.stale')
    : failure ? failureText(failure, t, locale) : impact ? blockReason(impact, t, locale) : null
  const canSubmit = !!impact && !busy && !blocked && !reason && impact.blocked === null && !!name
  const update = (next: string) => {
    if (busy || unknown) return
    if (error) onClearError()
    if (request.draft && next !== name) onDraft('')
    const commit = next === name ? fixedCommit : candidates.find(candidate => candidate.name === next)?.commit
    setDraft({ name: next, commit })
  }
  const cancel = () => {
    if (impact?.blocked === 'single') onDraft(name)
    onCancel()
  }
  const check = !unknown && !busy && !expiredShortcut && (failure || changed || impact?.blocked === 'unknown')
  const copies = revision && revision.target === revision.head ? [revision.workspace] : targetWorkspaces
  return (
    <Dialog className="vcs-change-dialog vcs-name-dialog" titleId="vcs-name-title" title={title} repo={repo}
      busy={busy} blocked={blocked} t={t} cancelAutofocus={!!fixedName} canSubmit={canSubmit} confirmLabel={title}
      busyLabel={t('name.writing')} onCancel={cancel} onSubmit={() => { if (canSubmit) onConfirm(impact, name) }}
      extraAction={check && <Button type="button" onClick={() => update(name)}>{t('name.check')}</Button>}>
      {fixedName ? <p className="vcs-dialog-text"><code>{fixedName}</code></p> : (
        <>
          <label className="vcs-dialog-label" htmlFor="vcs-name">{t(kind === 'tag' ? 'commit.tagName' : 'name.bookmarkName')}</label>
          {advance ? (
            <DialogSelect id="vcs-name" data-autofocus="" value={name} disabled={busy || unknown}
              onChange={event => update(event.currentTarget.value)}>
              <option value="">{t('name.choose')}</option>
              {name && !source && <option disabled value={name}>{name}</option>}
              {candidates.map(candidate => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
            </DialogSelect>
          ) : (
            <DialogTextInput id="vcs-name" autoFocusTarget value={name} readOnly={busy || unknown}
              onChange={event => update(event.currentTarget.value)} aria-invalid={!!reason || undefined}
              onKeyDown={event => {
                const { isComposing, keyCode } = event.nativeEvent
                if (event.key === 'Escape' && (isComposing || keyCode === 229)) event.stopPropagation()
              }} />
          )}
        </>
      )}
      {revision && (
        <>
          {source && <Revision label={t('name.from')} id={source.changeId} sha={source.commit}
            subject={source.subject || t('commit.noDescription')} />}
          <Revision label={t(advance ? 'name.to' : 'name.target')} id={revision.targetChangeId} sha={revision.target}
            subject={revision.subject || t('commit.noDescription')} />
          {revision.targetEmpty && <p className="vcs-dialog-text">{t('name.empty', {
            id: copies.length ? new Intl.ListFormat(locale).format(copies.map(item => `${item}@`)) : shortChangeId(revision.targetChangeId),
          })}</p>}
        </>
      )}
      {!current && <p className="vcs-dialog-busy" role="status">{t('change.inspect')}</p>}
      {impact && (
        <>
          {advance && !name && !candidates.length && <p className="vcs-dialog-text" role="status">{t('name.none')}</p>}
          {impact.existing.length > 0 && !source && <CommitList label={t('name.existing')} commits={impact.existing} />}
          <Revision label={t('change.current', { workspace: impact.workspace })} id={impact.changeId} sha={impact.head} />
          {!error && !changed && <Effects impact={impact} t={t} locale={locale} />}
        </>
      )}
      {reason && <p className="vcs-dialog-error" role="alert">{withSnapshot(t, error, reason)}{failure && name && !advance && ` ${t('change.draft')}`}</p>}
    </Dialog>
  )
}

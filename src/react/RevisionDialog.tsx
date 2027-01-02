/** One confirmation for a pinned revision and its freshly inspected rewrite options. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CHANGE_DESCRIPTION_BYTES } from '../core/change.js'
import type { RevisionImpact, RevisionPoint, RevisionQuery, RevisionWrite } from '../core/revision.js'
import type { Api, ApiFailure, CommitNode } from './api.js'
import { Dialog, DialogRevision, DialogTextInput } from './Dialog.jsx'
import { formatCount, shortChangeId, shortSha } from './format.js'
import { Checkbox, Tooltip } from './primitives.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'
import { usePreflightInspection } from './usePreflightInspection.js'
import type { RevisionRequest } from './useRepoActions.js'
import { commonJujutsuFailure, formatWorkspaceList, sharedWorkspaceRefusal, withSnapshot } from './writeProtection.js'

interface Props {
  request: RevisionRequest
  api: Api
  commits: readonly CommitNode[]
  error: ApiFailure | null
  busy: boolean
  blocked: boolean
  onCancel: () => void
  onRefusal?: (error: ApiFailure) => void
  onConfirm: (write: RevisionWrite, impact: RevisionImpact) => void
  t: Translate
  locale?: string
}

function Revision({ label, point, t }: { label: string; point: RevisionPoint; t: Translate }) {
  return (
    <DialogRevision
      label={label}
      id={point.changeId}
      sha={point.sha}
      conflict={point.conflict ? t('status.conflict') : undefined}
      subject={point.description.split('\n', 1)[0].trim() || t('commit.noDescription')}
    />
  )
}

const PAGE_SIZE = 30

function Destination({ commits, query, source, value, onChange, disabled, t }: {
  commits: readonly CommitNode[]; query: RevisionQuery; source: RevisionPoint | undefined
  value: string; onChange: (next: string) => void; disabled: boolean; t: Translate
}) {
  const input = useRef<HTMLInputElement>(null)
  const [limit, setLimit] = useState(PAGE_SIZE)
  const { head, target, destination } = query
  const candidates = useMemo(() => {
    const history = new Map(commits.map(commit => [commit.sha, commit]))
    const parents = source?.parents ?? history.get(target)?.parents ?? []
    const ids = new Set([...parents, head, ...history.keys()])
    ids.delete(target)
    return Array.from(ids, sha => {
      const commit = history.get(sha)
      const bookmarks = commit?.refs.filter(ref => ref.kind === 'bookmark').map(ref => ref.name) ?? []
      const context = [sha === head && '@', parents.includes(sha) && t('worktree.parent'), ...bookmarks].filter(Boolean).join(' · ')
      const search = [sha, commit?.changeId, context, commit?.subject].join(' ').toLowerCase()
      return { sha, commit, context, search }
    })
  }, [commits, head, source, target, t])
  const text = value.trim().toLowerCase()
  const matches = candidates.filter(candidate => candidate.search.includes(text))
  return (
    <>
      <label className="vcs-dialog-label" htmlFor="vcs-revision-destination">{t('revision.destination')}</label>
      <DialogTextInput id="vcs-revision-destination" ref={input} autoFocusTarget value={value} readOnly={disabled}
        placeholder={t('revision.search')}
        onChange={event => { setLimit(PAGE_SIZE); onChange(event.currentTarget.value) }} />
      {!destination && (matches.length ? (
        <ul className="vcs-revision-candidates" aria-label={t('revision.destination')}>
          {matches.slice(0, limit).map(({ sha, commit, context }) => (
            <li key={sha}>
              <Tooltip label={sha} side="top" delayMs={350}>
                <button type="button" className="vcs-menu-item" data-revision-destination={sha} disabled={disabled}
                  onClick={() => { input.current?.focus(); onChange(sha) }}>
                  <span><code>{commit?.changeId && `${shortChangeId(commit.changeId)} · `}{shortSha(sha)}</code>
                    {context && <> · <bdi>{context}</bdi></>}{commit?.conflict && ` · ${t('status.conflict')}`}</span>
                  {commit && <bdi className="vcs-change-subject">{commit.subject || t('commit.noDescription')}</bdi>}
                </button>
              </Tooltip>
            </li>
          ))}
          {matches.length > limit && <li><Button type="button" size="sm" disabled={disabled}
            onClick={() => setLimit(count => count + PAGE_SIZE)}>{t('revision.more')}</Button></li>}
        </ul>
      ) : <p className="vcs-dialog-text">{t('revision.noMatches')}</p>)}
    </>
  )
}

function Effects({ query, impact, t, locale }: { query: RevisionQuery; impact: RevisionImpact; t: Translate; locale?: string }) {
  const { source, destination, affected, mayAbandon } = impact
  const { action, retainBookmarks } = query
  const sourceNote = impact.blocked && impact.blocked !== 'destination' ? 'revision.bookmarks'
    : action === 'abandon' ? (retainBookmarks ? 'revision.moveBookmarks' : 'revision.deleteBookmarks')
    : action === 'squash' ? 'revision.squashBookmarks' : action === 'split' ? 'revision.splitBookmarks' : 'revision.bookmarks'
  const others = new Set([...impact.bookmarks, ...(destination?.bookmarks ?? [])])
  for (const name of source.bookmarks) others.delete(name)
  return (
    <>
      {mayAbandon && <p className="vcs-dialog-text">{t('change.abandon')}</p>}
      {query.target === query.head && (action === 'abandon' || action === 'squash') &&
        <p className="vcs-dialog-text">{t('revision.replaceHead')}</p>}
      {query.target === query.head && action === 'split' && <p className="vcs-dialog-text">{t('revision.splitHead')}</p>}
      {source.bookmarks.length > 0 && <p className="vcs-dialog-text">{t(sourceNote, { names: formatWorkspaceList(source.bookmarks, locale) })}</p>}
      {others.size > 0 && <p className="vcs-dialog-text">{t('revision.bookmarks', { names: formatWorkspaceList(others, locale) })}</p>}
      <p className="vcs-dialog-text">{t('revision.affected', { number: formatCount(affected, locale) })}
        {affected > 0 && ` ${t('revision.tags')}`} {t('revision.conflicts')}</p>
    </>
  )
}

function failureText(error: ApiFailure, submitted: boolean, t: Translate, locale?: string) {
  if (error.code === 'worktree-stale') return t('revision.expired')
  const shared = commonJujutsuFailure(t, error, 'revision.blocked.shared', locale)
  if (shared !== null) return shared
  if (submitted && error.code !== 'worktree-failed') return t('change.unknown')
  return t('change.error')
}

function blockReason(query: RevisionQuery, impact: RevisionImpact, t: Translate, locale?: string) {
  const { blocked, source, affectedWorkspaces } = impact
  if (blocked === 'unknown') return t('change.unsafe')
  if (blocked === 'shared' || affectedWorkspaces.length) return sharedWorkspaceRefusal(t, 'revision.blocked.shared', affectedWorkspaces, locale)
  if (blocked === 'conflict' && source.bookmarks.length && source.parents.length > 1
    && (query.action === 'squash' || query.retainBookmarks)) return t('revision.multipleParents')
  if (blocked) return t(`revision.blocked.${blocked}`)
  if ((query.action === 'squash' || query.action === 'rebase') && (!impact.destination || query.destination === query.target)) {
    return t('revision.blocked.destination')
  }
  if (query.action === 'split' && impact.files.length < 2) return t('revision.blocked.files')
  return null
}

function revisionWrite(query: RevisionQuery, impact: RevisionImpact, files: string[], description: string): RevisionWrite | null {
  const { action, head, target, destination } = query
  const { fingerprint, workspace } = impact
  const common = { head, target, fingerprint, workspace }
  switch (action) {
    case 'rebase': return destination ? { ...common, action, destination, ...(query.descendants && { descendants: true }) } : null
    case 'squash': return destination ? { ...common, action, destination, description } : null
    case 'split': return { ...common, action, files, description }
    case 'abandon': return { ...common, action, ...(query.retainBookmarks && { retainBookmarks: true }) }
    default: return { ...common, action }
  }
}

export function RevisionDialog({ request, api, commits, error, busy, blocked, onCancel, onConfirm, onRefusal, t, locale }: Props) {
  const { kind: action, head, target, repo } = request
  const [search, setSearch] = useState('')
  const [descendants, setDescendants] = useState(false)
  const [retainBookmarks, setRetainBookmarks] = useState(false)
  const [selected, setSelected] = useState(new Set<string>())
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const pickDestination = action === 'squash' || action === 'rebase'
  const destination = pickDestination && /^[a-f0-9]{40}$/iu.test(search.trim()) ? search.trim().toLowerCase() : undefined
  const query = useMemo(() => ({ action, head, target, ...(destination && { destination }),
    ...(descendants && { descendants }), ...(retainBookmarks && { retainBookmarks }),
  }), [action, head, target, destination, descendants, retainBookmarks])
  const inspect = useCallback((next: RevisionQuery, signal: AbortSignal) => api.revisionImpact(repo, next, signal), [api, repo])
  const { current, previous } = usePreflightInspection({ scopeKey: repo, query, inspect })
  const impact = current?.status === 'ready' ? current.data : undefined
  const inspectFailure = current?.status === 'error' ? current.error : undefined
  useEffect(() => {
    if (inspectFailure) onRefusal?.(inspectFailure)
    else if (impact?.blocked === 'gitIndex') onRefusal?.({ code: 'worktree-dirty' })
    else if (impact?.blocked === 'unknown') onRefusal?.({ code: 'worktree-protected' })
  }, [impact, inspectFailure, onRefusal])
  const failure = error ?? inspectFailure
  const locked = busy || !!error || failure?.code === 'worktree-stale'
  const reason = failure ? failureText(failure, !!error, t, locale) : impact ? blockReason(query, impact, t, locale) : null
  const choosing = !failure && impact?.blocked === 'destination' && !destination && pickDestination
  const split = action === 'split'
  const files = impact?.files.filter(file => selected.has(file)) ?? []
  const invalidSubset = split && (!files.length || files.length === impact?.files.length)
  const draftKey = destination ?? target
  const description = drafts[draftKey] ?? (action === 'squash' && impact?.destination
    ? [impact.destination.description.trimEnd(), impact.source.description.trimEnd()].filter(Boolean).join('\n\n') : '')
  const tooLong = new TextEncoder().encode(description).length > CHANGE_DESCRIPTION_BYTES
  const write = impact && !locked && !blocked && !reason && !invalidSubset && !tooLong
    ? revisionWrite(query, impact, files, description) : null
  const title = t(`revision.${action}`)
  const onSubmit = () => {
    if (write && impact) onConfirm(write, impact)
  }
  return (
    <Dialog className="vcs-change-dialog vcs-revision-dialog" titleId="vcs-revision-title" title={title} repo={repo}
      busy={busy} blocked={blocked} t={t} cancelAutofocus={!pickDestination} canSubmit={!!write} danger={action === 'abandon'}
      confirmLabel={title} busyLabel={t('revision.working')} onCancel={onCancel} onSubmit={onSubmit}>
      {previous && <>
        <details className="vcs-dialog-text">
          <summary tabIndex={0}>{t('change.current', { workspace: previous.workspace })} <code>{shortSha(head)}</code></summary>
          <code>{head}</code>
        </details>
        <Revision label={t('revision.source')} point={previous.source} t={t} />
      </>}
      <p className={action === 'abandon' ? 'vcs-dialog-error' : 'vcs-dialog-text'}>{t(`revision.hint.${action}`)}</p>
      {pickDestination && <Destination commits={commits} query={query} source={previous?.source} value={search}
        onChange={setSearch} disabled={locked} t={t} />}
      {impact?.destination && <Revision label={t('revision.destination')} point={impact.destination} t={t} />}
      {action === 'rebase' && <div className="vcs-revision-option">
        <Checkbox checked={descendants} onChange={setDescendants} label={t('revision.descendants')} disabled={locked} />
      </div>}
      {action === 'abandon' && !!previous?.source.bookmarks.length && <div className="vcs-revision-option">
        <Checkbox checked={retainBookmarks} onChange={setRetainBookmarks} label={t('revision.retainBookmarks')} disabled={locked} />
      </div>}
      {split && impact && impact.files.length > 1 && <>
        <ul className="vcs-revision-files" aria-label={t('revision.hint.split')}>
          {impact.files.map(path => (
            <li key={path}><Checkbox checked={selected.has(path)} disabled={locked} label={path} onChange={checked => {
              const next = new Set(selected)
              if (checked) next.add(path)
              else next.delete(path)
              setSelected(next)
            }} /></li>
          ))}
        </ul>
        <p className="vcs-dialog-text">{t('revision.splitRemainder')}</p>
      </>}
      {((split && impact && impact.files.length > 1) || (action === 'squash' && impact?.destination)) && <>
        <label className="vcs-dialog-label" htmlFor="vcs-revision-description">
          {t(split ? 'revision.splitDescription' : 'revision.combinedDescription')}
        </label>
        <textarea className="vcs-dialog-input" id="vcs-revision-description" rows={split ? 3 : 5} readOnly={locked}
          value={description} aria-invalid={tooLong || undefined}
          onChange={event => setDrafts({ ...drafts, [draftKey]: event.currentTarget.value })} />
      </>}
      {!current && <p className="vcs-dialog-busy" role="status">{t('change.inspect')}</p>}
      {impact && <Effects query={query} impact={impact} t={t} locale={locale} />}
      {choosing ? <p className="vcs-dialog-text" role="status">{reason}</p>
        : reason ? <p className="vcs-dialog-error" role="alert">{withSnapshot(t, error, reason)}{failure && drafts[draftKey] !== undefined && ` ${t('change.draft')}`}</p>
        : tooLong ? <p className="vcs-dialog-error" role="alert">{t('change.tooLong')}</p>
        : impact && invalidSubset && <p className="vcs-dialog-text" role="status">{t('revision.subset')}</p>}
    </Dialog>
  )
}

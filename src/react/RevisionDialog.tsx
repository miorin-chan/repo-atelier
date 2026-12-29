/** One confirmation for a pinned revision and its freshly inspected rewrite options. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { CHANGE_DESCRIPTION_BYTES } from '../core/change.js'
import type { RevisionImpact, RevisionPoint, RevisionQuery, RevisionWrite } from '../core/revision.js'
import { failureOf, type Api, type ApiFailure, type CommitNode } from './api.js'
import { Dialog, DialogTextInput } from './Dialog.jsx'
import { formatCount, shortChangeId, shortSha } from './format.js'
import { Checkbox, Tooltip } from './primitives.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'
import type { RevisionRequest } from './useRepoActions.js'
import { withSnapshot } from './writeProtection.js'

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

function keepComposition(event: KeyboardEvent) {
  if (event.key === 'Escape' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.stopPropagation()
}

/** Keep the source visible as options change, but never submit a previous answer, even after toggling back. */
function useInspection(api: Api, repo: string, query: RevisionQuery) {
  const [answer, setAnswer] = useState<{ query: RevisionQuery; impact?: RevisionImpact; failure?: ApiFailure }>()
  useEffect(() => {
    const controller = new AbortController()
    void api.revisionImpact(repo, query, controller.signal).then(impact => {
      if (!controller.signal.aborted) setAnswer({ query, impact })
    }, reason => {
      if (!controller.signal.aborted) setAnswer({ query, failure: failureOf(reason) })
    })
    return () => controller.abort()
  }, [api, repo, query])
  return { previous: answer?.impact, current: answer?.query === query ? answer : undefined }
}

function Revision({ label, point, t }: { label: string; point: RevisionPoint; t: Translate }) {
  return (
    <details className="vcs-dialog-text">
      <summary tabIndex={0}>{label}{' '}<code>{shortChangeId(point.changeId)} · {shortSha(point.sha)}</code>
        {point.conflict && ` · ${t('status.conflict')}`}
        <bdi className="vcs-change-subject">{point.description.split('\n', 1)[0].trim() || t('commit.noDescription')}</bdi>
      </summary>
      <code>{point.changeId}</code><br /><code>{point.sha}</code>
    </details>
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
        placeholder={t('revision.search')} onKeyDown={keepComposition}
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
  const names = new Intl.ListFormat(locale)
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
      {source.bookmarks.length > 0 && <p className="vcs-dialog-text">{t(sourceNote, { names: names.format(source.bookmarks) })}</p>}
      {others.size > 0 && <p className="vcs-dialog-text">{t('revision.bookmarks', { names: names.format(others) })}</p>}
      <p className="vcs-dialog-text">{t('revision.affected', { number: formatCount(affected, locale) })}
        {affected > 0 && ` ${t('revision.tags')}`} {t('revision.conflicts')}</p>
    </>
  )
}

function failureText(error: ApiFailure, submitted: boolean, t: Translate, locale?: string) {
  if (error.code === 'diverged') return t('snapshot.diverged')
  if (error.code === 'worktree-dirty') return t('revision.blocked.gitIndex')
  if (error.code === 'worktree-stale') return t('revision.expired')
  if (error.code === 'worktree-protected') return error.affectedWorkspaces?.length
    ? t('revision.blocked.shared', { names: new Intl.ListFormat(locale).format(error.affectedWorkspaces) }) : t('change.unsafe')
  if (error.code === 'busy') return t('error.busy')
  if (submitted && error.code !== 'worktree-failed') return t('change.unknown')
  return t('change.error')
}

function blockReason(query: RevisionQuery, impact: RevisionImpact, t: Translate, locale?: string) {
  const { blocked, source, affectedWorkspaces } = impact
  if (blocked === 'unknown') return t('change.unsafe')
  if (blocked === 'shared' || affectedWorkspaces.length) return affectedWorkspaces.length
    ? t('revision.blocked.shared', { names: new Intl.ListFormat(locale).format(affectedWorkspaces) }) : t('change.unsafe')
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
  const { current, previous } = useInspection(api, repo, query)
  useEffect(() => {
    if (current?.failure) onRefusal?.(current.failure)
    else if (current?.impact?.blocked === 'gitIndex') onRefusal?.({ code: 'worktree-dirty' })
    else if (current?.impact?.blocked === 'unknown') onRefusal?.({ code: 'worktree-protected' })
  }, [current, onRefusal])
  const impact = current?.impact
  const failure = error ?? current?.failure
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
          value={description} aria-invalid={tooLong || undefined} onKeyDown={keepComposition}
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

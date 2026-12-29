/** Confirm a single reference operation. The owner serializes writes and retains partial successes. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { MergeStrategy, RefListing, RefQuery, TagType } from '../core/refs.js'
import { failureOf, type ApiFailure } from './api.js'
import { validNewBranchName } from './branch.js'
import { Dialog, DialogSelect, DialogTextInput } from './Dialog.jsx'
import { errorMessage, shortSha } from './format.js'
import { Checkbox, StateDot } from './primitives.js'
import type { RefCommand, RefOperationProps, RefTarget } from './ref-management.js'
import { Button } from './ui.jsx'

type Target<K extends RefTarget['kind']> = Extract<RefTarget, { kind: K }>
type Fields<K extends RefTarget['kind']> = { form: RefOperationProps; target: Target<K> }
type Branch = Target<'branch' | 'remote'>

/** HEAD is reserved as a new branch name, but refs/tags/HEAD is a valid tag. */
function validTagName(name: string): boolean {
  return name === 'HEAD' || validNewBranchName(name)
}

function fullId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value) && !/^0+$/u.test(value)
}

/** Editing another field cannot renew the identity confirmed in the original menu. */
function expired(error: ApiFailure | null): boolean {
  return error?.code === 'ref-stale' || error?.code === 'checkout-stale' || error?.code === 'tag-missing'
}

function useField<T>(form: RefOperationProps, initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState(initial)
  return [value, next => {
    if (form.error && !expired(form.error)) form.onClearError()
    setValue(next)
  }]
}

interface ConfirmationProps {
  form: RefOperationProps
  title: string
  confirm: string
  command: RefCommand | null
  danger?: boolean
  focusCancel?: boolean
  busyLabel?: string
  onConfirm?: RefOperationProps['onConfirm']
  children: ReactNode
}

function Confirmation({
  form, title, confirm, command, danger, focusCancel = true, busyLabel, onConfirm = form.onConfirm, children,
}: ConfirmationProps) {
  const { repo, busy, blocked, error, t, onCancel } = form
  const cancel = useRef<HTMLButtonElement>(null)
  const canSubmit = command !== null && !busy && !blocked && !expired(error)
  const showsWorktree = (form.action === 'merge' || form.action === 'merge-remote') && form.expected?.worktree === repo
  useEffect(() => {
    if (error?.code === 'branch-unmerged' && !busy) cancel.current?.focus({ preventScroll: true })
  }, [error, busy])

  return (
    <Dialog
      className="vcs-ref-operation" titleId="vcs-ref-operation-title" title={title} repo={showsWorktree ? undefined : repo} t={t}
      busy={busy} blocked={blocked} error={error} busyLabel={busyLabel ?? t('branch.working')}
      cancelRef={cancel} cancelAutofocus={focusCancel} canSubmit={canSubmit} danger={danger}
      confirmLabel={confirm} onCancel={onCancel} onSubmit={() => { if (canSubmit) onConfirm(command) }}
    >
      {children}
    </Dialog>
  )
}

function Value({ label, value, oid }: { label: string; value: string; oid?: string }) {
  return (
    <p className="vcs-dialog-text vcs-ref-value">
      <span>{label}</span><code>{value}</code>{oid && <code>{oid}</code>}
    </p>
  )
}

/** A new query immediately invalidates the old result, even when its transport ignores abort. */
function useRefs({ api, repo }: RefOperationProps, query: Omit<RefQuery, 'offset'> | null) {
  const scope = useMemo(() => ({ api, repo, query }), [api, repo, query?.kind, query?.search, query?.name, query?.base])
  const [page, setPage] = useState<{ scope: typeof scope; previous?: RefListing }>()
  const previous = page?.scope === scope ? page.previous : undefined
  type Answer = { result: RefListing; error?: never } | { result?: never; error: ApiFailure }
  const [answer, setAnswer] = useState<Answer & { scope: typeof scope; page: typeof page }>()
  const current = answer?.scope === scope && answer.page === page ? answer : undefined

  useEffect(() => {
    if (!scope.query) return
    const controller = new AbortController()
    const next = previous ? { ...scope.query, offset: previous.entries.length } : scope.query
    scope.api.refs(scope.repo, next, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setAnswer({ scope, page, result: previous ? { ...result, entries: [...previous.entries, ...result.entries] } : result })
    }).catch(reason => {
      if (!controller.signal.aborted) setAnswer({ scope, page, error: failureOf(reason) })
    })
    return () => controller.abort()
  }, [scope, page, previous])

  const data = current?.result ?? previous
  return {
    data, loading: query !== null && !current, error: current?.error,
    load: () => setPage({ scope, previous: data }),
  }
}

function ReadStatus({ form: { busy, t }, read, loading, group }: {
  form: RefOperationProps; read: ReturnType<typeof useRefs>; loading: string; group?: string
}) {
  if (read.loading) return <p className="vcs-dialog-busy" role="status"><StateDot state="ongoing" size={12} />{loading}</p>
  if (!read.error && !read.data?.more) return null
  return (
    <div className="vcs-ref-read">
      {group && <span className="vcs-dialog-label">{group}</span>}
      {read.error && <p className="vcs-dialog-error" role="alert">{errorMessage(t, read.error)}</p>}
      <Button type="button" disabled={busy} onClick={event => {
        // The load button disappears immediately. Keep Escape and Tab inside the dialog.
        const dialog = event?.currentTarget?.closest?.('form')
        dialog?.querySelector<HTMLElement>('#vcs-ref-branch:not(:disabled), input:not(:disabled), .vcs-dialog-actions button')?.focus()
        read.load()
      }}>{read.error ? t('error.retry') : t('history.loadMore')}</Button>
    </div>
  )
}

/** Reading configured remote names is local. Only the browser's explicit check contacts a remote. */
function useRemote(form: RefOperationProps, enabled = true) {
  const { t, busy } = form
  const read = useRefs(form, enabled ? { kind: 'remote' } : null)
  const remotes = read.data?.remotes
  const [choice, select] = useField(form, '')
  const remote = remotes?.includes(choice) ? choice : remotes?.length === 1 ? remotes[0] : ''
  const selectRef = useRef<HTMLSelectElement>(null)
  const focus = form.action === 'push-tag'
  useEffect(() => {
    if (focus && remotes?.length) selectRef.current?.focus()
  }, [focus, remotes])
  const field = enabled && (
    <>
      <label className="vcs-dialog-label" htmlFor="vcs-ref-remote">{t('tag.remote')}</label>
      <DialogSelect
        id="vcs-ref-remote" selectRef={selectRef} disabled={busy || !remotes?.length} value={remote}
        title={remote} onChange={event => select(event.currentTarget.value)}
      >
        <option value="" disabled>{t('refs.chooseRemote')}</option>
        {remotes?.map(name => <option key={name} value={name}>{name}</option>)}
      </DialogSelect>
      {!remotes && <ReadStatus form={form} read={read} loading={t('tag.remotesLoading')} />}
      {remotes?.length === 0 && <p className="vcs-dialog-warning" role="alert">{t('tag.noRemotes')}</p>}
    </>
  )
  return { remote, field }
}

/** Offer full identities for mainlines, only remote-tracking branches for upstreams, and only free locals for fast-forward. */
function BranchPicker({ form, label, value, onChoose }: {
  form: RefOperationProps; label: string; value: Branch | undefined; onChoose: (branch: Branch | undefined) => void
}) {
  const { action, target, busy, t } = form
  const [search, setSearch] = useState('')
  const filter = search ? { search } : {}
  const local = useRefs(form, action === 'set-upstream' ? null : { kind: 'branch', ...filter })
  const remote = useRefs(form, action === 'fast-forward' ? null : { kind: 'remote', ...filter })
  const entries = [...(local.data?.entries ?? []), ...(remote.data?.entries ?? [])]
    .filter((entry): entry is Branch => entry.kind !== 'tag' && !(target.kind === 'branch' && entry.ref === target.ref))
  const loading = local.loading || remote.loading
  const empty = entries.length === 0 && !loading && !local.error && !remote.error && !local.data?.more && !remote.data?.more
  const allOccupied = action === 'fast-forward' && local.data && !local.data.more && entries.length > 0
    && entries.every(entry => entry.kind === 'branch' && (entry.current || entry.checkout !== null))
  return (
    <>
      <label className="vcs-dialog-label" htmlFor="vcs-ref-branch">{label}</label>
      <DialogTextInput
        aria-label={t('refForm.filterBranches')} placeholder={t('refForm.filterBranches')} value={search} disabled={busy} maxLength={255}
        onChange={event => { onChoose(undefined); setSearch(event.currentTarget.value) }}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }}
      />
      <DialogSelect
        id="vcs-ref-branch" value={value?.ref ?? ''} title={value?.ref} disabled={busy || !entries.length}
        onChange={event => onChoose(entries.find(entry => entry.ref === event.currentTarget.value))}
      >
        <option value="" disabled>{t('worktree.chooseBranch')}</option>
        {entries.map(entry => {
          const occupied = action === 'fast-forward' && entry.kind === 'branch' && (entry.current || entry.checkout !== null)
          return (
            <option key={entry.ref} value={entry.ref} disabled={occupied}>
              {action === 'delete' ? entry.ref : entry.name}
              {occupied && entry.kind === 'branch' ? ` · ${t('refForm.occupied', { path: entry.checkout ?? form.repo })}` : ''}
            </option>
          )
        })}
      </DialogSelect>
      {empty && <p className="vcs-dialog-text" role="status">
        {action === 'set-upstream' && !search ? t('refs.noTracking') : t('refForm.noBranches')}
      </p>}
      {!search && allOccupied && <p className="vcs-dialog-text" role="status">{t('worktree.noFreeBranches')}</p>}
      <ReadStatus form={form} read={local} loading={t('switch.loading')} group={t('top.branches')} />
      {!(local.loading && remote.loading) && (
        <ReadStatus form={form} read={remote} loading={t('switch.loading')} group={t('refs.remoteBranches')} />
      )}
    </>
  )
}

function PushBranch({ form, target }: Fields<'branch'>) {
  const { t, busy } = form
  const { field, remote } = useRemote(form)
  const [name, setName] = useField(form, target.name)
  const [track, setTrack] = useField(form, false)
  const destination = name.trim()
  const valid = validNewBranchName(destination)
  const upstream = track ? remote && valid ? `${remote}/${destination}` : '—' : target.upstream
  return (
    <Confirmation form={form} title={t('refForm.pushTo')} confirm={t('branch.push')} busyLabel={t('branch.pushing')}
      focusCancel={false} command={remote && valid ? { domain: 'branch', request: {
        action: 'push-to', branch: target.name, expectedTip: target.oid, expectedUpstream: target.upstream,
        remote, destination, setUpstream: track,
      } } : null}>
      <Value label={t('refForm.source')} value={target.ref} oid={target.oid} />
      {field}
      <label className="vcs-dialog-label" htmlFor="vcs-ref-destination">{t('refForm.destination')}</label>
      <DialogTextInput id="vcs-ref-destination" disabled={busy} autoFocusTarget value={name}
        onChange={event => setName(event.currentTarget.value)} />
      {destination && !valid && <p className="vcs-dialog-warning" role="alert">{t('error.branchInvalid')}</p>}
      {remote && valid && <Value label={remote} value={`refs/heads/${destination}`} />}
      <Checkbox checked={track} onChange={setTrack} disabled={busy} label={t('refForm.trackAfterPush')} />
      <Value label={t('refForm.nextUpstream')} value={upstream ?? t('refs.noUpstream')} />
    </Confirmation>
  )
}

function SetUpstream({ form, target }: Fields<'branch'>) {
  const { t, busy } = form
  const [choice, choose] = useField<Branch | null | undefined>(form, undefined)
  const remove = choice === null
  const upstream = remove ? null : choice?.kind === 'remote' ? choice.name : undefined
  return (
    <Confirmation form={form} title={t('refForm.setUpstream')} confirm={remove ? t('refForm.unsetUpstream') : t('refForm.setUpstream')}
      command={upstream !== undefined && upstream !== target.upstream ? { domain: 'branch', request: {
        action: 'set-upstream', branch: target.name, expectedTip: target.oid, expectedUpstream: target.upstream, upstream,
      } } : null}>
      <Value label={t('refForm.source')} value={target.ref} oid={target.oid} />
      <Value label={t('refForm.currentUpstream')} value={target.upstream ?? t('refs.noUpstream')} />
      {target.upstream !== null && <Checkbox checked={remove} onChange={next => choose(next ? null : undefined)}
        disabled={busy} label={t('refForm.unsetUpstream')} />}
      {!remove && <BranchPicker form={form} value={choice} onChoose={choose} label={t('refs.remoteBranches')} />}
      {upstream !== undefined && <Value label={t('refForm.nextUpstream')} value={upstream ?? t('refs.noUpstream')} />}
      <p className="vcs-dialog-text">{t('refForm.upstreamHint')}</p>
    </Confirmation>
  )
}

function CreateLocal({ form, target }: Fields<'remote'>) {
  const { busy, t } = form
  const [name, setName] = useField(form, target.branch)
  const [track, setTrack] = useField(form, true)
  const [checkout, setCheckout] = useField(form, false)
  const local = name.trim()
  const valid = validNewBranchName(local)
  return (
    <Confirmation form={form} title={t('commit.createBranchTitle')} confirm={t('commit.createBranchAction')}
      focusCancel={false} busyLabel={t('commit.creatingBranch')} command={valid ? { domain: 'branch', request: {
        action: 'create-local', branch: target.name, expectedTip: target.oid, local, track, checkout,
      } } : null}>
      <Value label={t('refForm.source')} value={target.ref} oid={target.oid} />
      <label className="vcs-dialog-label" htmlFor="vcs-ref-local">{t('branch.localName')}</label>
      <DialogTextInput id="vcs-ref-local" value={name} autoFocusTarget disabled={busy}
        onChange={event => setName(event.currentTarget.value)} />
      {local && !valid && <p className="vcs-dialog-warning" role="alert">{t('error.branchInvalid')}</p>}
      <Checkbox label={t('refForm.track', { branch: target.name })} disabled={busy} checked={track} onChange={setTrack} />
      <Checkbox label={t('commit.checkoutNewBranch')} disabled={busy} checked={checkout} onChange={setCheckout} />
    </Confirmation>
  )
}

function FastForward({ form, target }: Fields<'remote'>) {
  const { t } = form
  const [choice, choose] = useField<Branch | undefined>(form, undefined)
  const free = choice?.kind === 'branch' && !choice.current && choice.checkout === null
  return (
    <Confirmation form={form} title={t('refForm.fastForward')} confirm={t('branch.fastForwardAction')}
      command={free ? { domain: 'branch', request: {
        action: 'fast-forward', branch: target.name, expectedTip: target.oid, local: choice.name, localTip: choice.oid,
      } } : null}>
      <Value label={t('refForm.source')} value={target.ref} oid={target.oid} />
      <BranchPicker form={form} value={choice} onChoose={choose} label={t('worktree.existingBranch')} />
      {choice && <Value label={t('refForm.receiver')} value={choice.ref} oid={choice.oid} />}
      <p className="vcs-dialog-text">{t('refForm.fastForwardHint')}</p>
    </Confirmation>
  )
}

function DeleteBranch({ form, target }: Fields<'branch'>) {
  const { t } = form
  const [base, choose] = useField<Branch | undefined>(form, undefined)
  const read = useRefs(form, base ? { kind: 'branch', name: target.name, base: base.ref } : null)
  const current = read.data?.entries.find(entry => entry.kind === 'branch' && entry.ref === target.ref)
  const comparison = read.data?.comparison
  const matches = current?.kind === 'branch' && current.oid === target.oid && comparison !== undefined
    && comparison.ref === base?.ref && comparison.oid === base.oid && Number.isSafeInteger(comparison.unique)
    && comparison.unique >= 0
  const occupied = current?.kind === 'branch' ? current.checkout ?? (current.current ? form.repo : null) : null
  // A refusal can authorize another attempt only for the exact pair that was just checked.
  const [submitted, setSubmitted] = useState<typeof comparison>()
  const force = form.error?.code === 'branch-unmerged' && comparison !== undefined && submitted === comparison
  return (
    <Confirmation form={form} onConfirm={command => { setSubmitted(comparison); form.onConfirm(command) }}
      title={t('branch.deleteTitle')} confirm={force ? t('branch.deleteAnyway') : t('branch.deleteAction')}
      busyLabel={t('branch.deleting')} danger command={matches && !occupied ? { domain: 'branch', request: {
        action: 'delete', branch: target.name, expectedTip: target.oid, base: { ref: comparison.ref, oid: comparison.oid }, force,
      } } : null}>
      <p className="vcs-dialog-text">{t('branch.deleteText', { branch: target.name })}</p>
      <Value label={t('refForm.source')} value={target.ref} oid={target.oid} />
      <BranchPicker form={form} value={base} onChoose={choose} label={t('refForm.base')} />
      <ReadStatus form={form} read={read} loading={t('diff.loading')} />
      {read.data && !matches && <p className="vcs-dialog-warning" role="alert">{t('refForm.changed')}</p>}
      {occupied && <p className="vcs-dialog-warning" role="alert">{t('refForm.occupied', { path: occupied })}</p>}
      {matches && <>
        <Value label={t('refForm.base')} value={comparison.ref} oid={comparison.oid} />
        <p className={comparison.unique ? 'vcs-dialog-warning' : 'vcs-dialog-text'} role="status">
          {t('refForm.unmerged')} · <strong>{comparison.unique}</strong>
        </p>
      </>}
    </Confirmation>
  )
}

function MergeBranch({ form, target }: Fields<'branch' | 'remote'>) {
  const { t, busy, expected, action } = form
  const [strategy, select] = useField<MergeStrategy>(form, 'default')
  const strategies: Record<MergeStrategy, string> = {
    default: t('refForm.defaultMerge'), 'ff-only': t('refForm.ffOnly'), 'no-ff': t('refForm.noFf'), squash: t('refForm.squash'),
  }
  return (
    <Confirmation form={form} title={t('branch.mergeTitle')} busyLabel={t('branch.merging')}
      confirm={strategy === 'squash' ? t('refForm.squash') : t('branch.mergeAction')}
      command={expected && (action === 'merge' || action === 'merge-remote') ? { domain: 'branch', request: {
        action, branch: target.name, expectedTip: target.oid, strategy, expected,
      } } : null}>
      <Value label={t('refForm.source')} value={target.ref} oid={target.oid} />
      {expected ? <>
        <Value label={t('refForm.receiver')} value={expected.ref} oid={expected.head} />
        <Value label={t('timeline.worktree')} value={expected.worktree} />
      </> : <p className="vcs-dialog-error" role="alert">{t('error.checkoutStale')}</p>}
      <label className="vcs-dialog-label" htmlFor="vcs-ref-strategy">{t('refForm.strategy')}</label>
      <DialogSelect id="vcs-ref-strategy" value={strategy} disabled={busy}
        onChange={event => select(event.currentTarget.value as MergeStrategy)}>
        {Object.entries(strategies).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </DialogSelect>
      {strategy === 'default' && expected && <p className="vcs-dialog-text">
        {t('branch.mergeText', { branch: target.name, current: expected.ref.slice('refs/heads/'.length) })}
      </p>}
      {strategy === 'squash' && <p className="vcs-dialog-text" role="status">{t('refForm.squashHint')}</p>}
    </Confirmation>
  )
}

function CreateTag({ form, target }: Fields<'commit' | 'branch' | 'remote' | 'tag'>) {
  const { t, busy } = form
  const [input, setInput] = useField(form, '')
  const [tagType, setType] = useField<TagType>(form, 'lightweight')
  const [message, setMessage] = useField(form, '')
  const [publish, setPublish] = useField(form, false)
  const { remote, field } = useRemote(form, publish)
  const name = input.trim()
  const valid = validTagName(name)
  const { sha } = target
  return (
    <Confirmation form={form} title={t('commit.addTagTitle')} focusCancel={false} busyLabel={t('commit.tagging')}
      confirm={publish ? t('refForm.createAndPush') : t('commit.addTagAction')}
      command={sha && valid && (!publish || remote) ? { domain: 'commit', request: {
        action: 'tag', sha, name, tagType,
        ...(tagType === 'lightweight' ? {} : { message }),
        ...(target.kind === 'commit' ? {} : { source: { ref: target.ref, oid: target.oid } }),
      }, ...(publish ? { publishTo: remote } : {}) } : null}>
      {target.kind === 'commit' ? (
        <p className="vcs-dialog-commit"><code>{shortSha(target.sha)}</code><span>{target.name}</span></p>
      ) : <Value label={t('refForm.source')} value={target.ref} oid={target.oid} />}
      {!sha && <p className="vcs-dialog-error" role="alert">{t('refs.nonCommit')}</p>}
      {sha && (target.kind === 'commit' || sha !== target.oid) && <p className="vcs-dialog-text">{t('commit.addTagText', { sha })}</p>}
      <label className="vcs-dialog-label" htmlFor="vcs-tag-name">{t('commit.tagName')}</label>
      <DialogTextInput id="vcs-tag-name" value={input} disabled={busy} autoFocusTarget
        onChange={event => setInput(event.currentTarget.value)} />
      {name && !valid && <p className="vcs-dialog-warning" role="alert">{t('error.tagInvalid')}</p>}
      <label className="vcs-dialog-label" htmlFor="vcs-tag-type">{t('refs.tagType')}</label>
      <DialogSelect id="vcs-tag-type" value={tagType} disabled={busy} onChange={event => setType(event.currentTarget.value as TagType)}>
        <option value="lightweight">{t('refs.lightweight')}</option>
        <option value="annotated">{t('refs.annotated')}</option>
        <option value="signed">{t('refs.signed')}</option>
      </DialogSelect>
      {tagType !== 'lightweight' && <>
        <label className="vcs-dialog-label" htmlFor="vcs-tag-message">{t('commit.tagMessage')}</label>
        <textarea id="vcs-tag-message" className="vcs-dialog-input" value={message} disabled={busy} rows={3} maxLength={4000}
          onChange={event => setMessage(event.currentTarget.value)} />
      </>}
      {tagType === 'signed' && <p className="vcs-dialog-text">{t('refForm.signHint')}</p>}
      <Checkbox label={t('refForm.publish')} disabled={busy} checked={publish} onChange={setPublish} />
      {field}
    </Confirmation>
  )
}

function TagIdentity({ form: { t }, name, oid }: { form: RefOperationProps; name: string; oid: string }) {
  return <>
    <Value label={t('commit.tagName')} value={`refs/tags/${name}`} />
    <Value label={t('refs.tagObject')} value={oid} />
  </>
}

function EditTag({ form, target }: Fields<'tag'>) {
  const { action, t, busy } = form
  const rename = action === 'rename-tag'
  const [input, setInput] = useField(form, rename ? target.name : '')
  const [resign, setResign] = useField(form, false)
  const read = useRefs(form, target.detail ? null : { kind: 'tag', name: target.name })
  const entry = read.data?.entries.find(row => row.ref === target.ref && row.oid === target.oid)
  const detail = target.detail ?? (entry?.kind === 'tag' ? entry.detail : undefined)
  const signed = detail?.type === 'signed'
  const value = input.trim()
  const valid = rename ? validTagName(value) : fullId(value)
  const changed = rename ? value !== target.name : value.toLowerCase() !== detail?.target
  const tag = { tag: target.name, expectedTip: target.oid, ...(signed ? { resign: true } : {}) }
  return (
    <Confirmation form={form} title={rename ? t('refForm.renameTag') : t('refForm.moveTag')} focusCancel={false}
      confirm={rename ? t('branch.renameAction') : t('refForm.moveTag')} danger={!rename}
      command={valid && changed && detail && (!signed || resign) ? { domain: 'tag', request: rename
        ? { ...tag, action: 'rename', name: value } : { ...tag, action: 'move', sha: value.toLowerCase() } } : null}>
      <TagIdentity form={form} name={target.name} oid={target.oid} />
      <ReadStatus form={form} read={read} loading={t('history.loadingMore')} />
      {read.data && !detail && <p className="vcs-dialog-error" role="alert">{t('refForm.changed')}</p>}
      {detail && <Value label={t('refs.tagTarget', { type: detail.targetType })} value={detail.target} />}
      <label className="vcs-dialog-label" htmlFor="vcs-ref-tag-new">{rename ? t('refForm.newTagName') : t('refForm.newTarget')}</label>
      <DialogTextInput id="vcs-ref-tag-new" value={input} autoFocusTarget disabled={busy} aria-invalid={!!value && !valid}
        onChange={event => setInput(event.currentTarget.value)} />
      {rename && value && !valid && <p className="vcs-dialog-warning" role="alert">{t('error.tagInvalid')}</p>}
      {detail && detail.type !== 'lightweight' && <p className="vcs-dialog-warning">{t('refForm.rebuild')}</p>}
      {signed && <Checkbox label={t('refForm.resign')} checked={resign} onChange={setResign} disabled={busy} />}
    </Confirmation>
  )
}

function LocalTag({ form, target }: Fields<'tag'>) {
  const { t } = form
  const pushing = form.action === 'push-tag'
  const { remote, field } = useRemote(form, pushing)
  const tag = { tag: target.name, expectedTip: target.oid }
  return (
    <Confirmation form={form} title={pushing ? t('tag.pushTitle') : t('tag.deleteTitle')} danger={!pushing}
      confirm={pushing ? t('tag.pushAction') : t('branch.deleteAction')} busyLabel={pushing ? t('tag.pushing') : t('tag.deleting')}
      command={pushing && !remote ? null : { domain: 'tag', request: pushing
        ? { ...tag, action: 'push', remote } : { ...tag, action: 'delete' } }}>
      <TagIdentity form={form} name={target.name} oid={target.oid} />
      <p className="vcs-dialog-text">{t(pushing ? 'tag.pushText' : 'tag.deleteText', { tag: target.name })}</p>
      {field}
    </Confirmation>
  )
}

function RemoteTag({ form, target }: Fields<'remote-tag'>) {
  const { t, busy } = form
  const { remote, oid, name } = target
  const deleting = form.action === 'delete-remote-tag'
  const [confirmed, setConfirmed] = useField(form, false)
  const label = deleting ? t('refForm.deleteRemoteTag') : t('refForm.fetchTag')
  return (
    <Confirmation form={form} title={label} confirm={label} danger={deleting}
      command={deleting && !confirmed ? null : { domain: 'tag', request: {
        action: deleting ? 'delete-remote' : 'fetch', tag: name, expectedTip: oid, remote,
      } }}>
      <Value label={t('tag.remote')} value={remote} />
      <TagIdentity form={form} name={name} oid={oid} />
      <p className={deleting ? 'vcs-dialog-warning' : 'vcs-dialog-text'}>
        {t(deleting ? 'refForm.deleteRemoteHint' : 'refForm.fetchHint', { remote })}
      </p>
      {deleting && <Checkbox label={t('refForm.confirmRemoteDelete', { ref: `refs/tags/${name}`, remote })}
        disabled={busy} checked={confirmed} onChange={setConfirmed} />}
    </Confirmation>
  )
}

function RetryPush({ form, created }: { form: RefOperationProps; created: NonNullable<RefOperationProps['created']> }) {
  const { name, remote, oid } = created
  const { t } = form
  return (
    <Confirmation form={form} title={t('tag.pushTitle')} confirm={t('refForm.retryPush')} busyLabel={t('tag.pushing')}
      command={{ domain: 'tag', request: { action: 'push', tag: name, expectedTip: oid, remote } }}>
      <TagIdentity form={form} name={name} oid={oid} />
      <Value label={t('tag.remote')} value={remote} />
      {!form.busy && <p className="vcs-dialog-text" role="status">{t('refForm.created', { remote })}</p>}
    </Confirmation>
  )
}

/** Remount private fields, including dangerous acknowledgements, when the confirmed object changes. */
export function RefOperationDialog(form: RefOperationProps) {
  const { action, target, created, t } = form
  const key = JSON.stringify([form.repo, action, target.kind, target.name,
    target.kind === 'commit' ? target.sha : target.oid, 'remote' in target && target.remote, form.expected])
  switch (action) {
    case 'push-to':
      if (target.kind === 'branch') return <PushBranch key={key} form={form} target={target} />
      break
    case 'set-upstream':
      if (target.kind === 'branch') return <SetUpstream key={key} form={form} target={target} />
      break
    case 'create-local':
      if (target.kind === 'remote') return <CreateLocal key={key} form={form} target={target} />
      break
    case 'fast-forward':
      if (target.kind === 'remote') return <FastForward key={key} form={form} target={target} />
      break
    case 'delete':
      if (target.kind === 'branch') return <DeleteBranch key={key} form={form} target={target} />
      break
    case 'merge': case 'merge-remote':
      if ((action === 'merge' && target.kind === 'branch') || (action === 'merge-remote' && target.kind === 'remote')) {
        return <MergeBranch key={key} form={form} target={target} />
      }
      break
    case 'create-tag':
      if (created) return <RetryPush key={key} form={form} created={created} />
      if (target.kind !== 'remote-tag') return <CreateTag key={key} form={form} target={target} />
      break
    case 'rename-tag': case 'move-tag':
      if (target.kind === 'tag') return <EditTag key={key} form={form} target={target} />
      break
    case 'delete-tag': case 'push-tag':
      if (target.kind === 'tag') return <LocalTag key={key} form={form} target={target} />
      break
    case 'fetch-tag': case 'delete-remote-tag':
      if (target.kind === 'remote-tag' && target.remote && fullId(target.oid)) return <RemoteTag key={key} form={form} target={target} />
      break
    default: action satisfies never
  }
  return (
    <Confirmation form={form} title={t('refs.title')} confirm={t('file.save')} command={null}>
      <p className="vcs-dialog-error" role="alert">{t('refForm.changed')}</p>
    </Confirmation>
  )
}

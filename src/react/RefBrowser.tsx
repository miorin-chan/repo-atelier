/** Repository-wide ref lookup. Only an explicit remote check contacts a server. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { RefEntry, RefKind, RefListing, TagDetail } from '../core/refs.js'
import type { Api, ApiFailure } from './api.js'
import { ApiError, failureOf } from './api.js'
import { Dialog, DialogSelect } from './Dialog.jsx'
import { errorMessage, formatDateTime, shortSha } from './format.js'
import { anchorMenuPoint, isContextMenuKey, unmodified } from './keys.js'
import { PointMenu } from './PointMenu.jsx'
import type { MenuPoint } from './PointMenu.jsx'
import { Input, SearchIcon, SegmentedControl, StateDot, Tooltip } from './primitives.js'
import type { RefBrowserProps, RefChoice, RefTarget } from './ref-management.js'
import type { Translate } from './translate.js'
import { Button, CheckIcon, CopyIcon, IconButton, MoreIcon, PlusIcon, RemoveIcon } from './ui.jsx'

type RemoteTag = Extract<RefTarget, { kind: 'remote-tag' }>
type LocalTag = Extract<RefEntry, { kind: 'tag' }>
type DetailedTag = LocalTag & { detail: TagDetail }
type Row = RefEntry | RemoteTag
type Snapshot = ReadonlyMap<string, RemoteTag>
type Overlay = { anchor: HTMLElement } & (
  | { kind: 'menu'; point: MenuPoint; row: Row; remote?: RemoteTag }
  | { kind: 'details'; tag: DetailedTag }
)

type ReadResult<T> = { status: 'loading' } | { status: 'error'; error: ApiFailure } | { status: 'ready'; data: T }

/** Hide old data during render, including the interval before the previous effect is cleaned up. */
function useRead<T>(read: ((signal: AbortSignal) => Promise<T>) | null) {
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{ read: typeof read; attempt: number; result: ReadResult<T> }>()
  useEffect(() => {
    if (read === null) return
    const controller = new AbortController()
    const finish = (result: ReadResult<T>) => {
      if (!controller.signal.aborted) setAnswer({ read, attempt, result })
    }
    read(controller.signal).then(data => finish({ status: 'ready', data }), error => finish({ status: 'error', error: failureOf(error) }))
    return () => { controller.abort() }
  }, [read, attempt])
  const result = answer?.read === read && answer.attempt === attempt ? answer.result : { status: 'loading' as const }
  return { ...result, retry: () => { setAttempt(n => n + 1) } }
}

interface Filter {
  kind: RefKind
  search: string
  /** A direct entry point or a folded group of tags, before the user starts searching. */
  names?: ReadonlyMap<string, string | null | undefined>
}

// Each exact name asks Git for a separate annotation, so bound both tile and remote lookups.
const EXACT_BATCH = 8

interface Page extends RefListing {
  offset: number
  changed?: boolean
}

async function readPage(api: Api, repo: string, filter: Filter, previous: Page | null, signal: AbortSignal): Promise<Page> {
  const { kind, names, search } = filter
  const offset = previous?.offset ?? 0
  const before = previous?.entries ?? []
  if (names?.size) {
    const batch = [...names.keys()].slice(offset, offset + EXACT_BATCH)
    const results = await Promise.all(batch.map(name => api.refs(repo, { kind, name }, signal)))
    const found = results.flatMap((page, i) => page.entries.filter(entry => {
      const sha = names.get(batch[i])
      return entry.kind === kind && entry.name === batch[i] && (sha === undefined || entry.sha === sha)
    }))
    const next = offset + batch.length
    return { ...results[0], entries: [...before, ...found], offset: next, more: next < names.size,
      changed: previous?.changed || found.length !== batch.length }
  }
  const page = await api.refs(repo, { kind, search: search.trim(), offset }, signal)
  const entries = new Map([...before, ...page.entries].map(entry => [entry.ref, entry]))
  return { ...page, entries: [...entries.values()], offset: offset + page.entries.length }
}

function useListing(api: Api, repo: string, filter: Filter) {
  const [cursor, setCursor] = useState<{ filter: Filter; page: Page }>()
  const previous = cursor?.filter === filter ? cursor.page : null
  const read = useCallback((signal: AbortSignal) => readPage(api, repo, filter, previous, signal), [api, repo, filter, previous])
  const result = useRead(read)
  const page = result.status === 'ready' ? result.data : previous
  return { page, result, more: () => { if (page?.more) setCursor({ filter, page }) } }
}

/** Keep focus inside the dialog when a retry or next-page button is replaced by a spinner. */
function useReadFocus(status: ReadResult<unknown>['status']) {
  const root = useRef<HTMLDivElement>(null)
  const before = useRef<Set<HTMLElement> | null>(null)
  useEffect(() => {
    const previous = before.current
    if (status === 'loading' || !previous) return
    before.current = null
    const container = root.current
    if (!container || document.activeElement !== container) return
    const next = Array.from(container.querySelectorAll<HTMLElement>('.vcs-ref-name')).find(name => !previous.has(name))
    const retry = Array.from(container.querySelectorAll<HTMLElement>('.vcs-button')).at(-1)
    const target = status === 'error' ? retry : next ?? retry
    target?.focus()
  }, [status])
  const hold = () => {
    const container = root.current
    if (!container) return
    before.current = new Set(container.querySelectorAll<HTMLElement>('.vcs-ref-name'))
    container.focus({ preventScroll: true })
  }
  return { root, hold }
}

function Loading({ t }: { t: Translate }) {
  return <p className="vcs-dialog-busy" role="status"><StateDot state="ongoing" size={12} />{t('history.loadingMore')}</p>
}

function Retry({ t, error, retry }: { t: Translate; error: ApiFailure; retry: () => void }) {
  return (
    <div className="vcs-ref-retry">
      <span className="vcs-dialog-error" role="alert">{errorMessage(t, error)}</span>
      <Button onClick={retry}>{t('error.retry')}</Button>
    </div>
  )
}

function menuLabel(t: Translate, row: Row) {
  return row.kind === 'tag' || row.kind === 'remote-tag'
    ? t('tag.menuLabel', { tag: row.name }) : t('branch.menuLabel', { branch: row.name })
}

function atAnchor(anchor: HTMLElement): MenuPoint {
  const { clientX, clientY } = anchorMenuPoint(anchor)
  return { x: clientX, y: clientY }
}

interface RowProps {
  t: Translate
  snapshot?: Snapshot
  onLocate: RefBrowserProps['onLocate']
  open: (row: Row, anchor: HTMLElement, point?: MenuPoint) => void
}

function RefRow({ row, t, snapshot, onLocate, open }: RowProps & { row: Row }) {
  const current = row.kind === 'branch' && row.current
  const remote = snapshot?.get(row.name)
  const status = row.kind === 'remote-tag' ? t('refs.remoteOnly')
    : row.kind !== 'tag' || !snapshot ? null
    : !remote ? t('refs.localOnly') : row.oid === remote.oid ? t('refs.same') : t('refs.different')
  const label = menuLabel(t, row)
  const sha = row.kind === 'remote-tag' ? null : row.sha
  const upstream = row.kind === 'branch' ? row.upstream ?? t('refs.noUpstream') : null
  const checkout = row.kind === 'branch' && !current && row.checkout ? t('refs.checkedOut', { path: row.checkout }) : null
  const description = [current && t('branch.current'), upstream, checkout, status, sha ? t('tile.openTimeline') : label]
    .filter(Boolean).join(' · ')
  return (
    <div
      className="vcs-ref-row"
      onContextMenu={event => {
        event.preventDefault()
        event.stopPropagation()
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.vcs-ref-name, .vcs-ref-more'))
        const anchor = controls.find(control => control.contains(event.target as Node)) ?? controls[0]
        if (anchor) open(row, anchor, { x: event.clientX, y: event.clientY })
      }}
      onKeyDown={event => {
        if (!isContextMenuKey(event)) return
        event.preventDefault()
        event.stopPropagation()
        open(row, event.target as HTMLElement)
      }}
    >
      <Tooltip label={`${row.name}\n${row.oid}`} side="top" maxWidth={380}>
        <button
          type="button" className="vcs-menu-item vcs-ref-name" aria-label={row.name}
          aria-current={current || undefined} aria-description={description} aria-keyshortcuts="Shift+F10"
          onClick={event => { if (sha) onLocate(sha); else open(row, event.currentTarget) }}
        >
          {current ? <CheckIcon /> : null}
          <span className="vcs-ref-row-name">{row.kind === 'remote' ? row.branch : row.name}</span>
          <span className="vcs-ref-row-info">
            {upstream ? <span>{upstream}</span> : <code>{shortSha(sha ?? row.oid)}</code>}
            {checkout && <span>{checkout}</span>}
            {status && <span data-different={(row.kind === 'tag' && remote && remote.oid !== row.oid) || undefined}>{status}</span>}
          </span>
        </button>
      </Tooltip>
      <Tooltip label={label} side="top">
        <button
          type="button" className="vcs-icon-button vcs-ref-more" aria-label={label} aria-haspopup="menu"
          onClick={event => { open(row, event.currentTarget) }}
        ><MoreIcon /></button>
      </Tooltip>
    </div>
  )
}

/** A name missing from this local page may still exist on a later page. */
function RemoteMatch({ api, repo, remote, ...props }: RowProps & { api: Api; repo: string; remote: RemoteTag }) {
  const read = useCallback(async (signal: AbortSignal) => {
    const listing = await api.refs(repo, { kind: 'tag', name: remote.name }, signal)
    if (!listing.entries.length && !listing.more) return remote
    const local = listing.entries.find(entry => entry.kind === 'tag' && entry.name === remote.name)
    if (!local) throw new ApiError('ref-stale', 'Inconsistent tag lookup.', 409)
    return local
  }, [api, repo, remote])
  const result = useRead(read)
  const { root, hold } = useReadFocus(result.status)
  return (
    <div ref={root} tabIndex={-1}>
      {result.status === 'ready' ? <RefRow {...props} row={result.data} /> : (
        <div className="vcs-ref-pending">
          <code>{remote.name}</code>
          {result.status === 'loading' ? <Loading t={props.t} /> : (
            <Retry t={props.t} error={result.error} retry={() => { hold(); result.retry() }} />
          )}
        </div>
      )}
    </div>
  )
}

function LocalRows({ entries, ...props }: RowProps & { entries: RefEntry[] }) {
  const groups = new Map<string, RefEntry[]>()
  for (const entry of entries) {
    const key = entry.kind === 'remote' ? entry.remote : ''
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }
  return [...groups].map(([name, rows]) => (
    <div key={name}>
      {name && <h3 className="vcs-dialog-label">{name}</h3>}
      {rows.map(row => <RefRow key={row.ref} {...props} row={row} />)}
    </div>
  ))
}

function moveInList(event: KeyboardEvent<HTMLElement>, list: HTMLElement | null, fromSearch = false) {
  if (!list || !unmodified(event) || event.shiftKey || event.nativeEvent?.isComposing) return
  const { key } = event
  if (fromSearch && key !== 'ArrowUp' && key !== 'ArrowDown') return
  const names = Array.from(list.querySelectorAll<HTMLElement>('.vcs-ref-name'))
  const index = names.findIndex(name => name.parentElement?.contains(event.target as Node))
  if (!fromSearch && index < 0) return
  const position = key === 'Home' ? 0 : key === 'End' ? names.length - 1
    : key === 'ArrowDown' ? Math.min(index + 1, names.length - 1)
    : key === 'ArrowUp' ? fromSearch ? names.length - 1 : Math.max(0, index - 1)
    : key === 'ArrowLeft' || key === 'ArrowRight' ? index : -1
  const name = names[position]
  if (!name) return
  event.preventDefault()
  event.stopPropagation()
  const toMenu = key === 'ArrowRight' || (key !== 'ArrowLeft' && !fromSearch && event.target !== names[index])
  const target = toMenu ? name.parentElement?.querySelector<HTMLElement>('.vcs-ref-more') : name
  target?.focus()
}

function TagDetails({ tag, t, repo, close }: { tag: DetailedTag; t: Translate; repo: string; close: () => void }) {
  const [copy, setCopy] = useState<'idle' | 'object' | 'target' | 'failed'>('idle')
  const { type, tagger, time, message, targetType, target } = tag.detail
  const copyId = async (field: 'object' | 'target') => {
    try {
      await navigator.clipboard.writeText(field === 'object' ? tag.oid : target)
      setCopy(field)
    } catch { setCopy('failed') }
  }
  const copyButton = (field: 'object' | 'target') => (
    <IconButton label={copy === field ? t('status.copied') : t(field === 'object' ? 'refs.copyObject' : 'refs.copyTarget')}
      onClick={() => { void copyId(field) }}>
      {copy === field ? <CheckIcon /> : <CopyIcon />}
    </IconButton>
  )
  return (
    <Dialog titleId="vcs-tag-details" title={t('refs.tagDetails')} repo={repo} busy={false} onCancel={close} onSubmit={close}>
      <code className="vcs-dialog-text">{tag.ref}</code>
      <dl className="vcs-tag-details" tabIndex={0}>
        <dt>{t('refs.tagType')}</dt>
        <dd>{type === 'signed' ? t('refs.signed') : type === 'annotated' ? t('refs.annotated') : t('refs.lightweight')}</dd>
        <dt>{t('refs.tagObject')}</dt>
        <dd><code>{tag.oid}</code>{copyButton('object')}</dd>
        <dt>{t('refs.tagTarget', { type: targetType })}</dt>
        <dd><code>{target}</code>{copyButton('target')}</dd>
        {tagger && <><dt>{t('refs.tagger')}</dt><dd>{tagger}</dd></>}
        {time !== null && <><dt>{t('refs.tagTime')}</dt><dd>{formatDateTime(time)}</dd></>}
        {message && <><dt>{t('refs.tagMessage')}</dt><dd>{message}</dd></>}
      </dl>
      {type === 'signed' && <p className="vcs-dialog-text">{t('refs.unverified')}</p>}
      {copy === 'failed' && <p role="alert" className="vcs-dialog-error">{t('refs.copyFailed')}</p>}
      <div className="vcs-dialog-actions"><Button data-autofocus="" onClick={close}>{t('editor.close')}</Button></div>
    </Dialog>
  )
}

interface MenuProps extends Pick<RefBrowserProps, 'api' | 'repo' | 't' | 'choices' | 'busy' | 'onChoose' | 'readOnly'> {
  menu: Extract<Overlay, { kind: 'menu' }>
  close: (restore: boolean) => void
  refresh: () => void
  details: (tag: DetailedTag) => void
}

function Actions({ menu, close, refresh, details, api, repo, t, choices, busy, onChoose, readOnly }: MenuProps) {
  const { row, remote, point } = menu
  const root = useRef<HTMLDivElement>(null)
  const read = useMemo(() => row.kind !== 'tag' || row.detail ? null : async (signal: AbortSignal) => {
    const response = await api.refs(repo, { kind: 'tag', name: row.name }, signal)
    return response.entries.find(entry => entry.kind === 'tag' && entry.name === row.name)
  }, [api, repo, row])
  const result = useRead(read)
  const target = read === null ? row : result.status === 'ready' ? result.data : undefined
  const stale = !target || target.oid !== row.oid || (target.kind === 'tag' && !target.detail)
  const local = !stale && target.kind === 'tag' && target.detail ? { ...target, detail: target.detail } : null
  const actions = stale ? [] : choices(target)
  const remoteActions = remote && local ? choices(remote).filter(choice => choice.id === 'delete-remote-tag') : []
  const action = (choice: RefChoice, source: Row) => {
    const blocked = readOnly ? t('refs.readOnly') : busy ? t('error.busy') : undefined
    const disabled = choice.disabled ?? (choice.id === 'copy-name' || choice.id === 'copy-id' ? undefined : blocked)
    return (
      <Tooltip key={choice.id} label={disabled ?? choice.label} side="right" onlyWhenClipped={!disabled} maxWidth={320}>
        <button
          type="button" role="menuitem" data-ops-item="" aria-disabled={disabled ? true : undefined} aria-description={disabled}
          className={`vcs-menu-item vcs-ref-ops-item${choice.danger ? ' vcs-ref-ops-danger' : ''}`}
          onClick={() => {
            if (disabled) return
            close(true)
            onChoose(choice.id, source)
          }}
        ><span className="vcs-menu-item-name">{choice.label}</span></button>
      </Tooltip>
    )
  }
  const status = read === null ? 'ready' : result.status
  return (
    <div className="vcs-ref-browser-menu" ref={root} onKeyDown={event => {
      if (event.key !== 'Tab') return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }}>
      <PointMenu
        key={status} kind={row.kind} label={menuLabel(t, row)} point={point}
        onClose={restore => { close(restore || !!root.current?.contains(document.activeElement)) }}
        estimate={{ width: 252, height: 84 + 28 * (actions.length + remoteActions.length) }}
      >
        <p className="vcs-ref-ops-title"><span>{row.name}</span></p>
        {row.kind === 'remote-tag' && <p className="vcs-ref-ops-title">{row.remote} · {shortSha(row.oid)}</p>}
        {status === 'loading' ? (
          <button type="button" data-ops-item="" role="menuitem" aria-disabled="true" className="vcs-menu-item">{t('history.loadingMore')}</button>
        ) : stale ? (
          <>
            <p className="vcs-dialog-error" role="alert">{errorMessage(t, result.status === 'error' ? result.error : { code: 'ref-stale' })}</p>
            <button type="button" data-ops-item="" role="menuitem" className="vcs-menu-item" onClick={result.status === 'error' ? result.retry : refresh}>
              {t('error.retry')}
            </button>
          </>
        ) : (
          <>
            {local && <button type="button" role="menuitem" data-ops-item="" className="vcs-menu-item" onClick={() => { details(local) }}>
              {t('refs.tagDetails')}
            </button>}
            {target && actions.map(choice => action(choice, target))}
            {remote && remoteActions.length > 0 && (
              <>
                <div className="vcs-ref-ops-sep" role="separator" />
                <p className="vcs-ref-ops-title">{remote.remote} · {shortSha(remote.oid)}</p>
                {remoteActions.map(choice => action(choice, remote))}
              </>
            )}
          </>
        )}
      </PointMenu>
    </div>
  )
}

function emptyMessage(t: Translate, filter: Filter, page: Page) {
  if (filter.kind === 'remote' && !page.remotes.length) return t('error.noRemote')
  if (filter.names || filter.search.trim()) return t('refs.noMatches')
  if (filter.kind === 'remote') return t('refs.noTracking')
  if (!page.head) return t('history.empty')
  return filter.kind === 'tag' ? t('refs.noTags') : t('switch.empty')
}

interface RemoteSelection {
  name: string
  read: ((signal: AbortSignal) => Promise<Snapshot>) | null
}

const UNCHECKED: RemoteSelection = { name: '', read: null }

function Browser(props: RefBrowserProps) {
  const { api, repo, t, busy, onChoose, onCancel, onLocate, initialName, initialTags, initialSha, openMenu, readOnly } = props
  const [filter, setFilter] = useState<Filter>(() => ({
    kind: props.kind, search: initialName ?? '',
    names: initialName ? new Map([[initialName, initialSha]]) : initialTags?.length
      ? new Map(initialTags.map(tag => [tag.name, tag.sha])) : undefined,
  }))
  const [remote, setRemote] = useState(UNCHECKED)
  const [limit, setLimit] = useState(EXACT_BATCH)
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const resumeAt = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!props.suspended && resumeAt.current) {
      const target = resumeAt.current.isConnected ? resumeAt.current : input.current
      resumeAt.current = null
      target?.focus({ preventScroll: true })
    }
  }, [props.suspended])
  const entered = useRef(false)
  const { kind, search, names } = filter
  const { page, result, more } = useListing(api, repo, filter)
  const { root: list, hold } = useReadFocus(result.status)
  const head = page?.head
  const tags = kind === 'tag'
  const checked = useRead(remote.read)
  const snapshot = remote.read && checked.status === 'ready' && page?.remotes.includes(remote.name) ? checked.data : undefined
  const unmatched = useMemo(() => {
    if (!snapshot || !page) return []
    const shown = new Set(page.entries.map(entry => entry.name))
    const needle = search.trim().toLowerCase()
    return [...snapshot.values()].filter(({ name }) => !shown.has(name) && !names && name.toLowerCase().includes(needle))
  }, [snapshot, page, names, search])

  const reset = (next: Filter) => {
    if (next.kind !== kind) setRemote(UNCHECKED)
    setOverlay(null)
    setLimit(EXACT_BATCH)
    setFilter(next)
    if (list.current) list.current.scrollTop = 0
  }
  const close = (restore: boolean) => {
    setOverlay(null)
    if (restore) (overlay?.anchor.isConnected ? overlay.anchor : input.current)?.focus()
  }
  const open = (row: Row, anchor: HTMLElement, point = atAnchor(anchor)) => {
    setOverlay({ kind: 'menu', row, anchor, point, remote: snapshot?.get(row.name) })
  }
  const exact = initialName && names ? page?.entries.find(entry => entry.name === initialName) : undefined
  const changed = page?.changed
  useEffect(() => {
    if (entered.current || !exact || changed) return
    const anchor = list.current?.querySelector<HTMLElement>('.vcs-ref-more')
    if (!anchor) return
    entered.current = true
    if (openMenu) setOverlay({ kind: 'menu', row: exact, anchor, point: atAnchor(anchor) })
    else if (initialSha && exact.kind === 'tag' && exact.detail) {
      setOverlay({ kind: 'details', tag: { ...exact, detail: exact.detail }, anchor })
    }
  }, [exact, changed, initialSha, openMenu])

  const rowProps = { t, snapshot, onLocate, open }
  const create = tags ? t('refs.createTag') : t('refs.createBranch')
  const noResults = page && !page.entries.length && !page.more && !unmatched.length
  const remoteLoading = remote.read !== null && checked.status === 'loading'
  const remoteError = remote.read !== null && checked.status === 'error'
  const checkRemote = () => {
    const { name } = remote
    if (remoteLoading || !page?.remotes.includes(name)) return
    setLimit(EXACT_BATCH)
    // Keep the request bound to this click. Re-rendering with a new translation function must never contact Git.
    setRemote({ name, read: async signal => {
      const response = await api.remoteTags(repo, name, signal)
      if (response.remote !== name) throw new ApiError('ref-stale', 'The selected remote changed.', 409)
      return new Map(response.tags.map(tag => [tag.name, { kind: 'remote-tag', remote: name, ...tag }]))
    } })
  }
  return (
    <>
      <Dialog
        titleId="vcs-ref-browser-title" className="vcs-ref-browser" busy={false}
        onCancel={() => { if (overlay) close(true); else onCancel() }} onSubmit={() => {}}
      >
        <div className="vcs-ref-heading">
          <h2 className="vcs-dialog-title" id="vcs-ref-browser-title">{t('refs.title')}</h2>
          <IconButton label={create} ariaDisabled={readOnly || busy || !head}
            title={readOnly ? t('refs.readOnly') : busy ? t('error.busy') : !head ? t('history.empty') : create}
            onClick={event => {
              resumeAt.current = event?.currentTarget ?? input.current
              if (head && !busy && !readOnly) onChoose(tags ? 'create-tag' : 'create-branch', { kind: 'commit', name: 'HEAD', sha: head })
            }}
          ><PlusIcon /></IconButton>
          <IconButton label={t('editor.close')} onClick={onCancel}><RemoveIcon /></IconButton>
        </div>
        <p className="vcs-dialog-text"><code>{repo}</code></p>
        <div className="vcs-ref-search">
          <Input
            ref={input} className="vcs-dialog-input-wrap" icon={<SearchIcon />} type="text" data-autofocus=""
            spellCheck={false} autoComplete="off" autoCapitalize="off" value={search} maxLength={255}
            aria-label={t('refs.search')} placeholder={t('refs.search')}
            onChange={event => { reset({ kind, search: event.currentTarget.value }) }}
            onKeyDown={event => { moveInList(event, list.current, true) }}
          />
          {names && <Button onClick={() => { reset({ kind, search: '' }); input.current?.focus() }}>{t('refs.showAll')}</Button>}
        </div>
        <SegmentedControl<RefKind>
          id="vcs-ref-kind" className="vcs-ref-tabs" label={t('refs.title')} value={kind}
          options={[
            { value: 'branch', label: t('top.branches') },
            { value: 'remote', label: t('refs.remoteBranches') },
            { value: 'tag', label: t('refs.tags') },
          ]}
          onChange={next => { reset({ kind: next, search: names ? '' : search }) }}
        />
        {tags && page && (page.remotes.length ? (
          <>
            <div className="vcs-ref-check">
              <DialogSelect
                aria-label={t('tag.remote')} value={page.remotes.includes(remote.name) ? remote.name : ''} title={remote.name}
                onChange={event => { setRemote({ name: event.currentTarget.value, read: null }); setLimit(EXACT_BATCH) }}
              >
                <option value="">{t('refs.chooseRemote')}</option>
                {page.remotes.map(name => <option key={name} value={name}>{name}</option>)}
              </DialogSelect>
              <Button
                disabled={!page.remotes.includes(remote.name)} aria-busy={remoteLoading || undefined} aria-disabled={remoteLoading || undefined}
                onClick={checkRemote}
              >{remoteError ? t('error.retry') : t('refs.checkRemote')}</Button>
            </div>
            {remoteLoading ? <Loading t={t} /> : remoteError ? (
              <p className="vcs-dialog-error" role="alert">{t('refs.checkFailed')} · {errorMessage(t, checked.error)}</p>
            ) : !snapshot ? <p className="vcs-dialog-busy">{t('refs.unchecked')}</p> : null}
          </>
        ) : <p className="vcs-dialog-busy">{t('error.noRemote')}</p>)}
        {(readOnly || busy) && <p className="vcs-dialog-busy" role="status">{t(readOnly ? 'refs.readOnly' : 'error.busy')}</p>}
        <div
          className="vcs-ref-list" ref={list} role="tabpanel" tabIndex={-1} id={`vcs-ref-kind-${kind}-panel`}
          aria-labelledby={`vcs-ref-kind-${kind}`} onKeyDown={event => { moveInList(event, list.current) }}
        >
          {changed && <p role="alert" className="vcs-dialog-error">{errorMessage(t, { code: 'ref-stale' })}</p>}
          {noResults && !changed && page && !remoteLoading && <p className="vcs-dialog-text" role="status">{emptyMessage(t, filter, page)}</p>}
          {page && <LocalRows {...rowProps} entries={page.entries} />}
          {unmatched.slice(0, limit).map(tag => (
            <RemoteMatch {...rowProps} key={tag.name} api={api} repo={repo} remote={tag} />
          ))}
          {result.status === 'loading' ? <Loading t={t} /> : result.status === 'error' ? (
            <Retry t={t} error={result.error} retry={() => { hold(); result.retry() }} />
          ) : page?.more || unmatched.length > limit ? (
            <Button onClick={() => {
              if (page?.more) {
                hold()
                more()
              } else {
                const previous = Array.from(list.current?.querySelectorAll<HTMLElement>('.vcs-ref-name') ?? []).at(-1)
                const anchor = previous ?? input.current
                anchor?.focus()
                setLimit(limit + EXACT_BATCH)
              }
            }}>{t('history.loadMore')}</Button>
          ) : null}
        </div>
      </Dialog>
      {overlay?.kind === 'menu' && (
        <Actions
          {...props} menu={overlay} close={close}
          onChoose={(action, row) => { resumeAt.current = overlay.anchor; onChoose(action, row) }}
          refresh={() => { reset({ ...filter }); setRemote(UNCHECKED); input.current?.focus() }}
          details={tag => { setOverlay({ kind: 'details', tag, anchor: overlay.anchor }) }}
        />
      )}
      {overlay?.kind === 'details' && <TagDetails t={t} repo={repo} tag={overlay.tag} close={() => { close(true) }} />}
    </>
  )
}

/** A new repository or entry point starts with its own reads, search, menu and remote selection. */
export function RefBrowser(props: RefBrowserProps) {
  const { repo, kind, initialName, initialTags, initialSha, openMenu } = props
  return <Browser key={JSON.stringify([repo, kind, initialName, initialTags, initialSha, openMenu])} {...props} />
}

/** Browse Jujutsu names attached to the loaded history, keeping each conflicted target separate. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CommitNode } from './api.js'
import { BrowserRow, moveInList } from './BrowserList.jsx'
import { Dialog } from './Dialog.jsx'
import { shortSha } from './format.js'
import { Input, SearchIcon } from './primitives.js'
import type { Translate } from './translate.js'
import { Button, IconButton, RemoveIcon } from './ui.jsx'
import type { RepoActions } from './useRepoActions.js'

interface Props {
  repo: string
  commits: readonly CommitNode[]
  t: Translate
  onCancel: () => void
  suspended: boolean
  open: RepoActions['openChangeActions']
  onLocate: (sha: string) => void
  hasMore: boolean
  loading: boolean
  loadMore: () => void
}

const groups = [['bookmark', 'name.local'], ['remote', 'name.remote'], ['tag', 'refs.tags']] as const

export function NameBrowser({ repo, commits, t, onCancel, suspended, open, onLocate, hasMore, loading, loadMore }: Props) {
  const [search, setSearch] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const resume = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (suspended || !resume.current) return
    const anchor = resume.current
    resume.current = null
    if (list.current?.contains(document.activeElement) || document.activeElement === input.current) return
    if (anchor.isConnected) anchor.focus({ preventScroll: true })
    else input.current?.focus()
  }, [suspended])
  const rows = useMemo(() => commits.flatMap(({ sha, refs }) => refs.map(ref => ({ ...ref, sha })))
    .sort((a, b) => a.name.localeCompare(b.name)), [commits])
  const needle = search.trim().toLowerCase()
  const matches = rows.filter(row => row.name.toLowerCase().includes(needle))
  return (
    <Dialog titleId="vcs-name-browser-title" className="vcs-ref-browser" busy={false} onCancel={onCancel} onSubmit={() => {}}>
      <div className="vcs-ref-heading">
        <h2 className="vcs-dialog-title" id="vcs-name-browser-title">{t('name.refs')}</h2>
        <IconButton label={t('editor.close')} onClick={onCancel}><RemoveIcon /></IconButton>
      </div>
      <p className="vcs-dialog-text"><code>{repo}</code></p>
      <div className="vcs-ref-search">
        <Input ref={input} className="vcs-dialog-input-wrap" icon={<SearchIcon />} type="text" data-autofocus=""
          spellCheck={false} autoComplete="off" autoCapitalize="off" value={search}
          aria-label={t('name.search')} placeholder={t('name.search')}
          onChange={event => { setSearch(event.currentTarget.value); if (list.current) list.current.scrollTop = 0 }}
          onKeyDown={event => moveInList(event, list.current, true)} />
      </div>
      <p className="vcs-dialog-busy">{t('name.loaded')}</p>
      <div className="vcs-ref-list" ref={list} tabIndex={-1} onKeyDown={event => moveInList(event, list.current)}>
        {groups.map(([kind, label]) => {
          const entries = matches.filter(row => row.kind === kind)
          if (!entries.length) return null
          return (
            <div key={kind}>
              <h3 className="vcs-dialog-label">{t(label)}</h3>
              {entries.map(row => {
                const actionsLabel = t('change.actions', { id: row.name })
                return (
                  <BrowserRow
                    key={`${row.sha}:${row.name}`}
                    label={row.name}
                    tooltip={`${row.name}\n${row.sha}`}
                    description={row.sha}
                    menuLabel={actionsLabel}
                    onActivate={() => onLocate(row.sha)}
                    onOpenMenu={(anchor, point) => {
                      resume.current = anchor
                      open(row.sha, { clientX: point.x, clientY: point.y }, anchor, { ...row, kind })
                    }}
                  >
                    <span className="vcs-ref-row-name">{row.name}</span>
                    <span className="vcs-ref-row-info">
                      {row.conflict && <span data-different="true">{t('overview.operation.bookmarkConflict')}</span>}
                      <code>{shortSha(row.sha)}</code>
                    </span>
                  </BrowserRow>
                )
              })}
            </div>
          )
        })}
        {!matches.length && <p className="vcs-dialog-text" role="status">{t('refs.noMatches')}</p>}
        {hasMore && <Button aria-disabled={loading || undefined} onClick={() => {
          if (loading) return
          input.current?.focus()
          loadMore()
        }}>{t(loading ? 'history.loadingMore' : 'history.loadMore')}</Button>}
      </div>
    </Dialog>
  )
}

/**
 * Jump to file: a path search over every file of the step's version, behind a
 * magnifier in the Step tools row. The magnifier keeps one size at every width;
 * opening it, or `/` in the tree, lays the box over the tools row. A settled
 * query asks the Host, the matches list below the box, and choosing one opens
 * it in the tree, in whichever scope lists it. The box closes when focus leaves it.
 */

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, Ref } from 'react'
import type { Api } from '../api.js'
import type { Translate } from '../translate.js'
import { formatPlural } from '../format.js'
import { Input, SearchIcon } from '../primitives.js'
import { IconButton } from '../ui.jsx'
import { parentDir } from './browse.js'
import type { FileVersion } from './browse.js'

/** What the Step pane asks of the jump: `/` opens the box and focuses it. */
export interface JumpControl {
  open: () => void
}

/** How long typing settles before a search runs. */
const SEARCH_DELAY_MS = 150

/** One search's state as the box shows it. */
type SearchState =
  | { status: 'idle' }
  | { status: 'loading', query: string }
  | { status: 'error', query: string }
  | { status: 'ready', query: string, matches: string[], truncated: boolean, scanned: number }

export interface JumpFieldProps {
  api: Api
  repo: string
  version: FileVersion
  /** Open a found path in the tree, with the cursor on it. */
  onChoose: (path: string) => void
  /** Escape in an empty box: close it and return to the tree. */
  onLeave: () => void
  /** Opens the box, for `/` in the tree. */
  control?: Ref<JumpControl>
  t: Translate
  locale?: string
}

export function JumpField({ api, repo, version, onChoose, onLeave, control, t, locale }: JumpFieldProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState<SearchState>({ status: 'idle' })
  const [activeMatch, setActiveMatch] = useState(0)

  useEffect(() => {
    const text = query.trim()
    if (text === '') {
      setSearch({ status: 'idle' })
      return undefined
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setSearch({ status: 'loading', query: text })
      api.treeSearch(repo, { scope: version.scope, rev: version.rev }, text, controller.signal).then(answer => {
        if (controller.signal.aborted) return
        setActiveMatch(0)
        setSearch({ status: 'ready', query: text, matches: answer.matches, truncated: answer.truncated, scanned: answer.scanned })
      }).catch(() => {
        if (!controller.signal.aborted) setSearch({ status: 'error', query: text })
      })
    }, SEARCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, query, repo, version.rev, version.scope])

  const inputRef = useRef<HTMLInputElement | null>(null)
  useImperativeHandle(control, () => ({ open: () => { setOpen(true) } }), [])
  useLayoutEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true })
  }, [open])
  // Closing forgets the query, so the magnifier always opens an empty box.
  const close = () => {
    setOpen(false)
    setQuery('')
  }

  const choose = (path: string) => {
    close()
    onChoose(path)
  }

  const matches = search.status === 'ready' ? search.matches : []
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (matches.length === 0) return
      setActiveMatch(value => (value + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const path = matches[activeMatch]
      if (path !== undefined) choose(path)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (query !== '') setQuery('')
      else {
        close()
        onLeave()
      }
    }
  }

  const label = t('browse.jump')
  if (!open) {
    return (
      <IconButton
        className="vcs-diff-tool vcs-jump-open"
        label={label}
        shortcutKeys={['/']}
        onClick={() => { setOpen(true) }}
        tooltipSide="bottom"
      >
        <SearchIcon size={15} />
      </IconButton>
    )
  }
  return (
    <div
      className="vcs-jump"
      role="search"
      onBlur={event => {
        const next = event.relatedTarget
        if (next === null || next === undefined || event.currentTarget?.contains?.(next as Node) !== true) close()
      }}
    >
      <Input
        ref={inputRef}
        icon={<SearchIcon />}
        type="search"
        value={query}
        placeholder={label}
        aria-label={label}
        aria-controls="vcs-jump-results"
        aria-activedescendant={matches.length > 0 ? `vcs-jump-match-${activeMatch}` : undefined}
        onChange={event => { setQuery(event.currentTarget.value) }}
        onKeyDown={onKeyDown}
      />
      {search.status === 'idle' ? null : (
        <div className="vcs-jump-results" id="vcs-jump-results" role="listbox" aria-label={t('browse.results')}>
          {search.status === 'loading' ? <p className="vcs-note">{t('browse.searching')}</p> : null}
          {search.status === 'error' ? <p className="vcs-note">{t('browse.searchError')}</p> : null}
          {search.status === 'ready' && matches.length === 0 ? <p className="vcs-note">{t('browse.noMatches')}</p> : null}
          {matches.map((path, at) => (
            <div
              key={path}
              id={`vcs-jump-match-${at}`}
              role="option"
              aria-selected={at === activeMatch}
              data-active={at === activeMatch ? '' : undefined}
              className="vcs-jump-match"
              data-jump-match={path}
              onMouseDown={event => { event.preventDefault() }}
              onClick={() => { choose(path) }}
            >
              <strong>{path.slice(path.lastIndexOf('/') + 1)}</strong>
              <span className="vcs-dim">{parentDir(path)}</span>
            </div>
          ))}
          {search.status === 'ready' && search.truncated
            ? <p className="vcs-note">{formatPlural(t, 'browse.searchTruncated', search.scanned, locale)}</p> : null}
        </div>
      )}
    </div>
  )
}

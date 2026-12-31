/**
 * Watch one repository's Host invalidation stream and merge the announced
 * domains into one debounced trailing refresh.
 *
 * Reads and writes mark their own domains as in flight; an invalidation for a
 * busy domain waits in `queued` until that domain settles, then the trailing
 * timer runs every runnable domain in one callback.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import type { Api } from './api.js'

/** The invalidation domains the Host announces. */
const DOMAINS: WatchDomain[] = ['working', 'history', 'repositories', 'activity']

/** One invalidation domain. */
export type WatchDomain = 'working' | 'history' | 'repositories' | 'activity'

const DEBOUNCE_MS = 160

/** Invalidation domains queued for one API client and repository scope. */
interface WatchQueue {
  api: Api
  scope: string
  domains: WatchDomain[]
  /** Missing when a working signal applies to the whole selection. */
  worktrees?: string[]
}

/** The latest render's inputs, read by callbacks that outlive one render. */
interface WatchLatest {
  active: boolean
  api: Api
  onRefresh: VcsWatchOptions['onRefresh']
  queued: WatchQueue | null
  scope: string
}

/** Why a watch subscription asked to catch up. */
export type CatchUpReason = 'mount' | 'focus' | 'reconnect'

/** Explicit refresh and read-only catch-up have different effects on a Jujutsu checkout. */
export interface PanelRefresh {
  revision: number
  reason: 'manual' | 'focus' | 'visible' | 'reset' | 'activity'
}

/** The panel state and callbacks one watch subscription reads. */
export interface VcsWatchOptions {
  /** The Session-scoped API client. */
  api: Api
  /** The repository the panel shows, or null before one is selected. */
  repo: string | null
  /** The backend id of that repository, part of the stream's scope. */
  vcs: string | null
  /** The selected checkout paths, serialized; part of the stream's scope. */
  pathsKey: string
  /** Whether the panel is visible. */
  visible: boolean
  /** Hosts supplying a refresh revision already observe focus and visibility. */
  refresh?: PanelRefresh | null
  /** Whether a write or overlay must hold invalidations back. */
  blocked: boolean
  /** Whether a working-tree read is in flight. */
  working: boolean
  /** Whether a history read is in flight. */
  history: boolean
  /** Whether a repository read is in flight. */
  repositories: boolean
  /** Whether an aggregate history read is in flight. */
  activity?: boolean
  /** Choose which domains need catching up for a mount, focus, or reconnect event. */
  catchUpDomains?: (reason: CatchUpReason) => readonly WatchDomain[]
  /** Run the reads for the domains that settled. */
  onRefresh: (domains: WatchDomain[], worktrees?: string[]) => void
  /** A working change from the stream, before merging it with routine catch-up reads. */
  onWorkingChange?: (() => void) | undefined
  onReconnect?: () => void
}

/** Merge invalidations while reads or writes are in flight, with one trailing batch. */
export function useVcsWatch({
  api, repo, vcs, pathsKey, visible, blocked, working, history, repositories, activity = false, catchUpDomains, onRefresh, onReconnect,
  refresh, onWorkingChange,
}: VcsWatchOptions): void {
  const [documentVisible, setDocumentVisible] = useState(() => document.visibilityState === 'visible')
  const [queued, setQueued] = useState<WatchQueue | null>(null)
  const latest = useRef<(WatchLatest & { catchUpDomains?: VcsWatchOptions['catchUpDomains'] }) | null>(null)
  const managed = refresh !== undefined
  const active = visible && (managed || documentVisible)
  // A backend change reopens the stream so it observes the right metadata.
  const scope = JSON.stringify([repo, vcs, pathsKey])
  const queue = useCallback((domains: readonly unknown[], worktrees?: string[]) => {
    const current = latest.current
    if (current === null || current.api !== api || current.scope !== scope) return
    const affected = DOMAINS.filter(domain => domains.includes(domain))
    if (affected.length === 0) return
    setQueued(previous => {
      const pending = previous?.scope === scope && previous.api === api ? previous : null
      const combined = DOMAINS.filter(domain => pending?.domains.includes(domain) || affected.includes(domain))
      // Any unscoped working event (including reconnect) widens the whole batch.
      const paths = !pending?.domains.includes('working') ? worktrees : !affected.includes('working') ? pending.worktrees
        : pending.worktrees && worktrees ? [...new Set([...pending.worktrees, ...worktrees])] : undefined
      return { api, scope, domains: combined, worktrees: paths }
    })
  }, [api, scope])
  latest.current = { active, api, onRefresh, queued, scope, catchUpDomains }

  useEffect(() => {
    if (managed) return
    const onVisibility = () => { setDocumentVisible(document.visibilityState === 'visible') }
    document.addEventListener('visibilitychange', onVisibility)
    return () => { document.removeEventListener('visibilitychange', onVisibility) }
  }, [managed])

  const observedRevision = useRef(refresh?.revision)
  useEffect(() => {
    if (!active || !refresh || observedRevision.current === refresh.revision) return
    observedRevision.current = refresh.revision
    if (refresh.reason !== 'manual') queue(latest.current?.catchUpDomains?.('mount') ?? DOMAINS)
  }, [active, queue, refresh])

  useEffect(() => {
    if (!active) return undefined
    const catchUp = (reason: CatchUpReason) => {
      const chosen = latest.current?.catchUpDomains?.(reason)
      queue(chosen ?? (repo === null ? ['repositories'] : DOMAINS))
    }
    const onFocus = () => { catchUp('focus') }
    const handleReconnect = () => {
      catchUp('reconnect')
      onReconnect?.()
    }
    // The view serializes the selected checkout paths for the subscription scope.
    const paths = JSON.parse(pathsKey) as string[]
    const worktrees = paths.length === 1 && paths[0] === repo ? [] : paths
    const close = api.watch(repo, worktrees, () => { catchUp('mount') }, (domains, paths) => {
      if (domains.includes('working')) onWorkingChange?.()
      queue(domains, paths)
    }, handleReconnect)
    if (!managed) window.addEventListener('focus', onFocus)
    return () => {
      close()
      if (!managed) window.removeEventListener('focus', onFocus)
    }
  }, [active, api, managed, onReconnect, onWorkingChange, pathsKey, queue, repo, vcs])

  useEffect(() => {
    if (!active || blocked || queued?.api !== api || queued.scope !== scope) return undefined
    const busy: Record<WatchDomain, boolean> = { working, history, repositories, activity }
    const runnable = queued.domains.filter(domain => !busy[domain])
    if (runnable.length === 0) return undefined
    const timer = setTimeout(() => {
      const current = latest.current
      if (current === null || !current.active || document.visibilityState !== 'visible' || current.queued !== queued
        || current.api !== api || current.scope !== scope) return
      const remaining = queued.domains.filter(domain => busy[domain])
      setQueued(previous => previous !== queued ? previous : remaining.length === 0 ? null : { ...queued, domains: remaining })
      current.onRefresh(runnable, queued.worktrees)
    }, DEBOUNCE_MS)
    return () => { clearTimeout(timer) }
  }, [active, activity, api, blocked, history, queued, repositories, scope, working])
}

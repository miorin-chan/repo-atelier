/**
 * Shared abortable untracked-directory loading hooks for both the main panel
 * (`RepoAtelier`) and the read-only Git view (`GitViewDetail`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import { CONCURRENCY } from '../core/concurrency.js'
import { failureOf } from './api.js'
import type { Api, ApiFailure, StatusData } from './api.js'
import { buildRows, dirKey } from './detail/tree.js'
import type { DirRow, GroupRow, UntrackedChild } from './detail/tree.js'
import { errorMessage, formatPlural } from './format.js'
import type { PanelState } from './state.js'
import type { Translate } from './translate.js'
import type { Notice } from './useRepoActions.js'

/** Row-key prefix of the unstaged group, where untracked directories load. */
const UNSTAGED_PREFIX = 'unstaged|'

/** Copy a record without one key. */
function omit<TValue>(record: Readonly<Record<string, TValue>>, key: string): Record<string, TValue> {
  const next = { ...(record ?? {}) }
  delete next[key]
  return next
}

/** Own a map of in-flight abort controllers for untracked-directory fetches. */
function useUntrackedRequestPool() {
  const requestsRef = useRef(new Map<string, AbortController>())
  const abortAll = useCallback(() => {
    for (const controller of requestsRef.current.values()) controller.abort()
    requestsRef.current.clear()
  }, [])
  useEffect(() => abortAll, [abortAll])
  return { requestsRef, abortAll }
}

/** Fetch one untracked directory's entries and truncation flag. */
async function readUntrackedEntries(
  api: Api,
  root: string,
  path: string,
  signal: AbortSignal,
): Promise<{ entries: UntrackedChild[]; truncated: boolean }> {
  const answer = await api.untracked(root, path, signal)
  return {
    entries: Array.isArray(answer.entries) ? answer.entries : [],
    truncated: answer.truncated === true,
  }
}

export interface UseUntrackedDirectoriesParams {
  api: Api
  root: string | null
  repositoryReady: boolean
  active: boolean
  backgroundDiffRevision: number
  statusData: StatusData | null
  dirs: Record<string, boolean>
  stateRef: MutableRefObject<PanelState>
  update: (patch: Partial<PanelState>) => void
  setNotice: (notice: Notice | null) => void
  t: Translate
  locale?: string
}

/**
 * Imperative untracked-directory cache and background revalidation used by
 * `RepoAtelier`.
 */
export function useUntrackedDirectories({
  api, root, repositoryReady, active, backgroundDiffRevision, statusData, dirs,
  stateRef, update, setNotice, t, locale,
}: UseUntrackedDirectoriesParams) {
  const [dirChildren, setDirChildren] = useState<Record<string, readonly UntrackedChild[]>>({})
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({})
  const attemptedDirsRef = useRef(new Map<string, number>())
  const { requestsRef: directoryRequestsRef, abortAll: abortDirectoryRequests } = useUntrackedRequestPool()

  const resetDirectories = useCallback(() => {
    abortDirectoryRequests()
    setDirChildren({})
    setLoadingDirs({})
    attemptedDirsRef.current.clear()
  }, [abortDirectoryRequests])

  const expandUntracked = useCallback(async (key: string, path: string, silent = false) => {
    if (!repositoryReady || root === null || directoryRequestsRef.current.has(key)) return
    const controller = new AbortController()
    directoryRequestsRef.current.set(key, controller)
    attemptedDirsRef.current.set(key, backgroundDiffRevision)
    if (!silent) setLoadingDirs(previous => ({ ...previous, [key]: true }))
    try {
      const { entries, truncated } = await readUntrackedEntries(api, root, path, controller.signal)
      if (controller.signal.aborted) return
      setDirChildren(previous => ({ ...previous, [key]: entries }))
      if (!silent && truncated) {
        setNotice({ tone: 'error', text: formatPlural(t, 'changes.untrackedTruncated', entries.length, locale) })
      }
    } catch (error) {
      if (failureOf(error).name === 'AbortError' || controller.signal.aborted) return
      if (!silent) {
        update({ dirs: omit(stateRef.current.dirs, key) })
        setNotice({ tone: 'error', text: errorMessage(t, failureOf(error)) })
      }
    } finally {
      if (directoryRequestsRef.current.get(key) === controller) {
        directoryRequestsRef.current.delete(key)
        if (!silent) setLoadingDirs(previous => omit(previous, key))
      }
    }
  }, [api, backgroundDiffRevision, directoryRequestsRef, locale, repositoryReady, root, setNotice, stateRef, t, update])

  // Revalidate visible untracked folders, including descendants from previously
  // loaded listings. A cached collapsed folder is revalidated when expanded.
  useEffect(() => {
    if (!active || statusData === null) return
    const loadable = (statusData.groups?.untracked ?? [])
      .filter(entry => entry.directory === true).map(entry => dirKey('unstaged', entry.path))
    for (const key of Object.keys(dirs)) {
      if (!key.startsWith(UNSTAGED_PREFIX) || attemptedDirsRef.current.get(key) === backgroundDiffRevision) continue
      const ancestor = loadable.find(candidate => key === candidate || key.startsWith(`${candidate}/`))
      if (ancestor === undefined || dirs[ancestor] !== true) continue
      const cached = dirChildren[key] !== undefined
      const parent = key.slice(0, key.lastIndexOf('/'))
      if (!cached && key !== ancestor && !dirChildren[parent]?.some(entry => dirKey('unstaged', entry.path) === key)) continue
      const segments = key.slice(ancestor.length + 1).split('/').slice(0, -1)
      if (segments.some((_, index) => dirs[`${ancestor}/${segments.slice(0, index + 1).join('/')}`] !== true)) continue
      void expandUntracked(key, `${key.slice(UNSTAGED_PREFIX.length)}/`, cached)
    }
  }, [active, backgroundDiffRevision, dirChildren, dirs, expandUntracked, loadingDirs, statusData])

  /** Toggle a group or directory row; an untracked directory loads on open. */
  const toggleRow = useCallback((row: DirRow | GroupRow) => {
    const key = row.key
    if (row.kind === 'dir' && row.loadable === true) {
      if (row.expanded) {
        update({ dirs: omit(stateRef.current.dirs, key) })
        return
      }
      update({ dirs: { ...stateRef.current.dirs, [key]: true } })
      if (dirChildren[key] === undefined && loadingDirs[key] !== true) void expandUntracked(key, row.path)
      return
    }
    if (row.expanded) update({ collapsed: { ...stateRef.current.collapsed, [key]: true } })
    else update({ collapsed: omit(stateRef.current.collapsed, key) })
  }, [dirChildren, expandUntracked, loadingDirs, stateRef, update])

  return {
    dirChildren,
    loadingDirs,
    resetDirectories,
    abortDirectoryRequests,
    toggleRow,
  }
}

export interface UntrackedListings {
  revision: number
  children: Record<string, readonly UntrackedChild[]>
  notices: Record<string, { error: ApiFailure } | { count: number }>
}

/**
 * Revision-scoped untracked-directory loader used by `GitViewDetail`, where
 * only a folder confirmed by its parent is reopened and errors expose retry.
 */
export function useRevisionUntrackedDirectories(
  api: Api,
  root: string,
  status: StatusData | null,
  revision: number,
  dirs: Record<string, boolean>,
  collapsed: Record<string, boolean>,
) {
  const empty = useMemo<UntrackedListings>(() => ({ revision, children: {}, notices: {} }), [revision])
  const [loaded, setLoaded] = useState(empty)
  const current = loaded.revision === revision ? loaded : empty
  const { requestsRef, abortAll } = useUntrackedRequestPool()

  useEffect(() => abortAll, [abortAll, api, root, revision])

  useEffect(() => {
    const entries = status?.groups.untracked
    if (!entries?.length || !Object.values(dirs).some(Boolean)) return
    const rows = buildRows('untracked', entries, { dirs, collapsed, dirChildren: current.children }, { header: true })
    for (const row of rows) {
      if (requestsRef.current.size >= CONCURRENCY.diff) break
      if (row.kind !== 'dir' || !row.loadable || !row.expanded || current.children[row.key] !== undefined) continue
      const { key, path } = row
      if (requestsRef.current.has(key)) continue
      const controller = new AbortController()
      requestsRef.current.set(key, controller)
      const finish = (children: readonly UntrackedChild[], notice?: UntrackedListings['notices'][string]) => {
        if (controller.signal.aborted) return
        requestsRef.current.delete(key)
        setLoaded(previous => {
          const base = previous.revision === revision ? previous : empty
          const notices = notice ? { ...base.notices, [key]: notice } : base.notices
          return { revision, children: { ...base.children, [key]: children }, notices }
        })
      }
      readUntrackedEntries(api, root, path, controller.signal).then(({ entries: list, truncated }) => {
        finish(list, truncated ? { count: list.length } : undefined)
      }, error => {
        finish([], { error: failureOf(error) })
      })
    }
  }, [api, collapsed, current.children, dirs, empty, requestsRef, revision, root, status])

  const retry = useCallback((key: string) => {
    if (!current.notices[key] || !('error' in current.notices[key])) return
    setLoaded(previous => {
      const children = omit(previous.children, key)
      const notices = omit(previous.notices, key)
      return { revision, children, notices }
    })
  }, [current.notices, revision])

  return { ...current, retry }
}

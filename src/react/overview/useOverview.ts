/**
 * The overview's data: one streamed read of every repository while the
 * overview or the tiled layout is showing, merged line by line so the first
 * repositories draw before the slowest one answers. A refresh keeps the rows on
 * screen and replaces each one as its new line arrives; a background change in
 * the current repository rereads only that repository.
 */

import { useEffect, useRef, useState } from 'react'

import type { Api, ApiFailure, OverviewLine, StatusData } from '../api.js'
import { failureOf } from '../api.js'
import type { OverviewRepository } from './model.js'

type RepositoryLine = Extract<OverviewLine, { type: 'repository' | 'error' }>

/** The overview data and the read around it. */
export interface OverviewData {
  status: 'idle' | 'loading' | 'ready' | 'error'
  cwd: string | null
  repositories: ReadonlyMap<string, OverviewRepository>
  failures: ReadonlyMap<string, ApiFailure>
  error: ApiFailure | null
}

const EMPTY: OverviewData = Object.freeze({
  status: 'idle',
  cwd: null,
  repositories: new Map(),
  failures: new Map(),
  error: null,
})

/** What decides when the overview reads. */
export interface UseOverviewOptions {
  /** Whether anything on screen needs the overview. */
  active: boolean
  /** Changes when every repository should be read again. */
  reloadKey: string
  /** The current repository and a key that changes when only it should be read again. */
  repo: string | null
  repoKey: string
  /** Only checkout counts and operations change on an ordinary save. */
  workingKey: string
  checkoutStatuses: readonly StatusData[] | null
  /** A user-initiated sweep must not join an older in-flight read. */
  fresh: boolean
  /** Fetch and index updates by repository, including those outside the active timeline. */
  repoUpdates: ReadonlyMap<string, symbol>
  /** Cached ready snapshot for frame-0 hydration across mounts. */
  cached?: OverviewData | null
  /** Persist each completed full or single-repository overview update. */
  onCache?: (data: OverviewData, covered: Iterable<readonly [string, symbol]>) => void
}

function isAbort(error: unknown): boolean {
  return failureOf(error).name === 'AbortError'
}

/** Replace a repository's last summary or failure with the latest answer. */
function mergeRepository(data: OverviewData, line: RepositoryLine): OverviewData {
  const repositories = new Map(data.repositories)
  const failures = new Map(data.failures)
  if (line.type === 'repository') {
    repositories.set(line.repository.path, line.repository)
    failures.delete(line.repository.path)
  } else {
    failures.set(line.path, line.error)
    repositories.delete(line.path)
  }
  return { ...data, repositories, failures }
}

/** Only patch existing checkouts at the same HEAD. A switch needs fresh pointers. */
function updateCheckouts(row: OverviewRepository | undefined, statuses: readonly StatusData[]): OverviewRepository | null {
  if (!row?.supported || row.vcs !== 'git' || !statuses.length) return null
  const checkouts = [...row.checkouts]
  for (const { repo, branch, checkout, vcs } of statuses) {
    const index = checkouts.findIndex(tree => tree.path === repo.path)
    const tree = checkouts[index]
    if (!tree || !checkout || vcs !== row.vcs || !branch || tree.head !== branch.oid || tree.branch !== branch.name) return null
    checkouts[index] = { ...tree, dirty: checkout.dirty, operation: checkout.operation }
  }
  return { ...row, checkouts }
}

/** Read and keep the overview. */
export function useOverview(
  api: Api,
  { active, reloadKey, repo, repoKey, workingKey, checkoutStatuses, fresh, repoUpdates, cached = null, onCache }: UseOverviewOptions,
): OverviewData {
  const hydrated = cached?.status === 'ready' ? cached : null
  const [data, setData] = useState<OverviewData>(() => hydrated ?? EMPTY)
  // Track which `api` instance owns `data` and `loaded` so a scope swap ignores
  // the previous scope's snapshot cleanly without calling setState in render.
  const [ownerApi, setOwnerApi] = useState<Api>(api)
  // The full read that finished last, and the current repository's key when it started.
  const hydratedKeys = hydrated !== null ? { reloadKey, repoKey, workingKey } : null
  const [loaded, setLoaded] = useState(hydratedKeys)
  const effectiveData = ownerApi === api ? data : (hydrated ?? EMPTY)
  const effectiveLoaded = ownerApi === api ? loaded : hydratedKeys
  const loadedForApi = effectiveLoaded?.reloadKey === reloadKey
  const readInputs = useRef({ repoKey, workingKey, repoUpdates, onCache, fresh, data })
  readInputs.current = { repoKey, workingKey, repoUpdates, onCache, fresh, data }
  const readRepoUpdates = useRef<ReadonlyMap<string, symbol>>(new Map())

  useEffect(() => {
    if (ownerApi === api) return
    setOwnerApi(api)
    setData(hydrated ?? EMPTY)
    setLoaded(hydratedKeys)
    readRepoUpdates.current = new Map()
    // Reset only when the enclosing scope replaces `api`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api])

  useEffect(() => {
    if (!active || ownerApi !== api || loadedForApi) return undefined
    const controller = new AbortController()
    // A change that lands while this read runs is read again afterwards.
    const startedWith = readInputs.current
    const seen = new Set<string>()
    setData(previous => ({ ...previous, status: 'loading', error: null }))
    const apply = (line: OverviewLine) => {
      if (controller.signal.aborted) return
      if (line.type === 'repository' || line.type === 'error') {
        seen.add(line.type === 'repository' ? line.repository.path : line.path)
        setData(previous => mergeRepository(previous, line))
        return
      }
      setData(previous => {
        if (line.type === 'scope') return { ...previous, cwd: line.cwd }
        // Done: drop the rows this read no longer reported.
        const repositories = new Map([...previous.repositories].filter(([path]) => seen.has(path)))
        const failures = new Map([...previous.failures].filter(([path]) => seen.has(path)))
        const next: OverviewData = { ...previous, repositories, failures, status: 'ready' }
        readInputs.current.onCache?.(next, startedWith.repoUpdates)
        return next
      })
    }
    api.overview(apply, { signal: controller.signal, fresh: startedWith.fresh }).then(() => {
      if (controller.signal.aborted) return
      readRepoUpdates.current = startedWith.repoUpdates
      setLoaded({ reloadKey, repoKey: startedWith.repoKey, workingKey: startedWith.workingKey })
      setData(previous => {
        if (previous.status !== 'loading') return previous
        const next: OverviewData = { ...previous, status: 'ready' }
        readInputs.current.onCache?.(next, startedWith.repoUpdates)
        return next
      })
    }, error => {
      if (controller.signal.aborted || isAbort(error)) return
      setData(previous => ({ ...previous, status: 'error', error: failureOf(error) }))
    })
    return () => { controller.abort() }
    // `loaded` only gates the start; a finished read does not start another.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, api, reloadKey])

  // Detail progress must not restart a pending pointer or post-write read.
  const pendingWrite = repo !== null && repoUpdates.has(repo) && readRepoUpdates.current.get(repo) !== repoUpdates.get(repo)
  const handoff = loaded?.repoKey === repoKey && loaded.workingKey !== workingKey && !pendingWrite ? checkoutStatuses : null
  useEffect(() => {
    if (!active || ownerApi !== api || loaded === null || loaded.reloadKey !== reloadKey) return undefined
    const paths = new Set([...repoUpdates].filter(([path, revision]) => readRepoUpdates.current.get(path) !== revision).map(([path]) => path))
    if (repo !== null && loaded.repoKey !== repoKey) paths.add(repo)
    if (repo !== null && loaded.workingKey !== workingKey && !paths.has(repo)) {
      if (handoff === null) return undefined
      const { data } = readInputs.current
      const repository = updateCheckouts(data.repositories.get(repo), handoff)
      if (repository !== null) {
        const next = mergeRepository(data, { type: 'repository', repository })
        setData(next)
        readInputs.current.onCache?.(next, [])
        setLoaded({ ...loaded, workingKey })
        return undefined
      }
      paths.add(repo)
    }
    if (paths.size === 0) return undefined
    const controller = new AbortController()
    // Wait for a burst of changes to settle before rereading.
    const timer = setTimeout(() => {
      void Promise.all([...paths].map(path => api.overview(line => {
        if (controller.signal.aborted) return
        if ((line.type === 'repository' && line.repository.path === path) || (line.type === 'error' && line.path === path)) {
          setData(previous => {
            const next = mergeRepository(previous, line)
            const revision = repoUpdates.get(path)
            if (next.status === 'ready') readInputs.current.onCache?.(next, revision === undefined ? [] : [[path, revision]])
            return next
          })
        }
      }, { repo: path, signal: controller.signal }).catch(() => {}))).then(() => {
        if (controller.signal.aborted) return
        readRepoUpdates.current = repoUpdates
        if (loaded.repoKey !== repoKey || loaded.workingKey !== workingKey) setLoaded({ reloadKey, repoKey, workingKey })
      })
    }, 400)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [active, api, ownerApi, repoUpdates, loaded, reloadKey, repo, repoKey, workingKey, handoff])

  return effectiveData
}

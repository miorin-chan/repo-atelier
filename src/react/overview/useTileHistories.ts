/**
 * The loaded history each tiled column folds into its skeleton: the first page
 * of the repository's full history, read four repositories at a time in column
 * order while the layout is tiled.
 */

import { useEffect, useRef, useState } from 'react'

import type { Api, CommitNode } from '../api.js'
import { failureOf } from '../api.js'

/** One column's history read. */
export interface ColumnHistory {
  status: 'idle' | 'loading' | 'ready' | 'error'
  commits: readonly CommitNode[]
}

/** Commits per column, as one timeline page. */
const COLUMN_PAGE = 300
const CONCURRENCY = 4
const IDLE: ColumnHistory = Object.freeze({ status: 'idle', commits: [] })

export interface TileHistoryCacheOptions {
  /** Cached column histories for frame-0 hydration. */
  cached?: ReadonlyMap<string, ColumnHistory> | null
  /** Current repository whose own history revision invalidates only its column. */
  currentRepo?: string | null
  /** Revision key for the current repository alone. */
  repoKey?: string
  /** Persist updated ready columns back to the shared workspace cache. */
  onCache?: (histories: ReadonlyMap<string, ColumnHistory>) => void
}

/** Read the history of each listed repository while active. */
export function useTileHistories(
  api: Api,
  paths: readonly string[],
  active: boolean,
  reloadKey: string,
  paused: boolean,
  fetchUpdates: ReadonlyMap<string, number>,
  options: TileHistoryCacheOptions = {},
): ReadonlyMap<string, ColumnHistory> {
  const { cached = null, currentRepo = null, repoKey = '', onCache } = options
  const revisionOf = (path: string) => `${reloadKey}:${path === currentRepo ? repoKey : ''}:${fetchUpdates.get(path) ?? 0}`
  const [state, setState] = useState<{ api: Api; histories: ReadonlyMap<string, ColumnHistory> }>(() => ({
    api, histories: cached ?? new Map(),
  }))
  const loadedRef = useRef<{ api: Api; map: Map<string, string> }>(null)
  if (loadedRef.current === null || loadedRef.current.api !== api) {
    const map = new Map<string, string>()
    if (cached !== null) {
      for (const [path, entry] of cached) {
        if (entry.status === 'ready') map.set(path, revisionOf(path))
      }
    }
    loadedRef.current = { api, map }
  }
  const onCacheRef = useRef(onCache)
  onCacheRef.current = onCache
  const pathsKey = JSON.stringify(paths)
  const histories = state.api === api ? state.histories : (cached ?? EMPTY_MAP)

  useEffect(() => {
    if (!active || paused) return undefined
    const controller = new AbortController()
    const loaded = loadedRef.current!
    const revision = (path: string) => `${reloadKey}:${path === currentRepo ? repoKey : ''}:${fetchUpdates.get(path) ?? 0}`
    const wanted = paths.filter(path => loaded.map.get(path) !== revision(path))
    let next = 0
    const update = (path: string, value: ColumnHistory, persist: boolean) => {
      setState(previous => {
        const base = previous.api === api ? previous.histories : (cached ?? new Map())
        if (!persist && base.get(path)?.status === 'ready') return previous.api === api ? previous : { api, histories: base }
        const updated = new Map(base).set(path, value)
        if (persist) onCacheRef.current?.(updated)
        return { api, histories: updated }
      })
    }
    const worker = async () => {
      while (next < wanted.length && !controller.signal.aborted) {
        const path = wanted[next]
        next += 1
        // Keep a drawn skeleton (and keyboard focus) in place during rereads.
        update(path, { status: 'loading', commits: [] }, false)
        try {
          const answer = await api.log(path, { ref: 'all', limit: COLUMN_PAGE }, controller.signal)
          if (controller.signal.aborted) return
          loaded.map.set(path, revision(path))
          update(path, { status: 'ready', commits: answer.commits }, true)
        } catch (error) {
          if (controller.signal.aborted || failureOf(error).name === 'AbortError') return
          update(path, { status: 'error', commits: [] }, false)
        }
      }
    }
    void Promise.all(Array.from({ length: CONCURRENCY }, worker))
    return () => { controller.abort() }
    // pathsKey stands for paths.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, api, currentRepo, pathsKey, reloadKey, repoKey, paused, fetchUpdates])

  return active ? histories : EMPTY_MAP
}

const EMPTY_MAP: ReadonlyMap<string, ColumnHistory> = new Map()

/** A column's read, or idle before it starts. */
export function historyOf(histories: ReadonlyMap<string, ColumnHistory>, path: string): ColumnHistory {
  return histories.get(path) ?? IDLE
}

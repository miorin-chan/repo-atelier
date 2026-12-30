/**
 * Directory listings of one version, read as the tree opens directories.
 *
 * The file layer lists a version one directory at a time: the root first,
 * then each directory the reader opens. A directory that could not be read is
 * asked for again the next time the open directories change.
 * Listings of a commit or a stash never change, so they are kept for the
 * page; a working tree's are read again when the working tree changes.
 */

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { CONCURRENCY, TaskPool } from '../../core/concurrency.js'
import type { Api } from '../api.js'
import type { TreeListing } from '../../core/tree.js'
import { rememberLru } from './detail.js'
import type { FileVersion } from './browse.js'

/** Listings of immutable versions kept for the page, by repository, version, and directory. */
const LISTING_CACHE_MAX = 200
const listingCache = new Map<string, TreeListing>()

/** Forget every kept listing; tests start from an empty cache. */
export function clearListingCache(): void {
  listingCache.clear()
}

/** One directory's listing as the tree draws it. */
export type ListingState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready', listing: TreeListing }

/** The key one directory listing is kept under. */
function listingKey(repo: string, version: FileVersion, path: string): string {
  return JSON.stringify([repo, version.scope, version.rev, path])
}

/**
 * Read the listings the tree asks for, each directory once, a few at a time.
 * `freshness` names the working tree's state: when it moves, or `ignored`
 * entries come and go, every listing is read again.
 */
export function useListings(
  api: Api, repo: string, version: FileVersion, ignored: boolean, freshness: string,
): { listings: ReadonlyMap<string, ListingState>, request: (needed: readonly string[]) => void } {
  const [listings, setListings] = useState<Map<string, ListingState>>(() => new Map())
  const targetKey = JSON.stringify([repo, version.scope, version.rev])
  const versionKey = JSON.stringify([targetKey, ignored, freshness])
  // Each version owns its pending reads and the set of paths already requested.
  const reads = useRef<{ pool: TaskPool, signal: AbortSignal, requested: Set<string> } | null>(null)
  // Re-reading the same working tree keeps ready listings visible until fresh
  // ones replace them, while pruning closed directories on the first request.
  const refreshed = useRef(versionKey)
  useLayoutEffect(() => {
    setListings(new Map())
  }, [targetKey])
  useLayoutEffect(() => {
    const controller = new AbortController()
    reads.current = { pool: new TaskPool(CONCURRENCY.listings), signal: controller.signal, requested: new Set() }
    return () => controller.abort()
  }, [versionKey])

  const readerRef = useRef({ api, repo, version, ignored })
  readerRef.current = { api, repo, version, ignored }

  /** Ask for the listings of these directories; each is read once per version. */
  const request = useCallback((needed: readonly string[]) => {
    if (reads.current === null) return
    const { pool, signal, requested } = reads.current
    const refresh = refreshed.current !== versionKey
    if (refresh) refreshed.current = versionKey
    const missing: string[] = []
    for (const path of needed) {
      if (requested.has(path)) continue
      requested.add(path)
      missing.push(path)
    }
    if (missing.length === 0 && !refresh) return
    const { api: reader, repo: root, version: at, ignored: all } = readerRef.current
    const cached = (path: string) => (at.scope === 'worktree' || reader.gitView ? undefined : listingCache.get(listingKey(root, at, path)))
    const wanted = refresh ? new Set(needed) : null
    setListings(previous => {
      const base = wanted === null
        ? previous
        : new Map([...previous].filter(([path, state]) => state.status === 'ready' && wanted.has(path)))
      let next: Map<string, ListingState> | null = wanted !== null && base.size !== previous.size ? base : null
      for (const path of missing) {
        const listing = cached(path)
        const state: ListingState | undefined = listing !== undefined
          ? { status: 'ready', listing }
          : base.get(path)?.status === 'ready' ? undefined : { status: 'loading' }
        if (state === undefined) continue
        next ??= new Map(base)
        next.set(path, state)
      }
      return next ?? previous
    })
    for (const path of missing) {
      if (cached(path) !== undefined) continue
      void pool.run(() => reader.tree(root, { scope: at.scope, rev: at.rev, path, ignored: all }, signal), signal).then(listing => {
        if (signal.aborted) return
        if (at.scope !== 'worktree' && !reader.gitView) rememberLru(listingCache, listingKey(root, at, path), listing, LISTING_CACHE_MAX)
        setListings(previous => new Map(previous).set(path, { status: 'ready', listing }))
      }, () => {
        if (signal.aborted) return
        requested.delete(path)
        setListings(previous => new Map(previous).set(path, { status: 'error' }))
      })
    }
  }, [versionKey])

  return { listings, request }
}

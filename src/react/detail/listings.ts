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
import type { Api } from '../api.js'
import type { TreeListing } from '../../core/tree.js'
import { rememberLru } from './detail.js'
import type { FileVersion } from './browse.js'

/** Listings of immutable versions kept for the page, by repository, version, and directory. */
const LISTING_CACHE_MAX = 200
const listingCache = new Map<string, TreeListing>()

/** Listing requests in flight at once. */
const LISTING_CONCURRENCY = 4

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
  const inflight = useRef(new Map<string, AbortController>())
  const waiting = useRef<string[]>([])
  // The directories asked for at this version, so each is read once.
  const requested = useRef(new Set<string>())
  // Re-reading the same working tree keeps ready listings visible until fresh
  // ones replace them, while pruning closed directories on the first request.
  const refreshed = useRef(versionKey)
  useLayoutEffect(() => {
    setListings(new Map())
  }, [targetKey])
  useLayoutEffect(() => {
    requested.current = new Set()
    return () => {
      for (const controller of inflight.current.values()) controller.abort()
      inflight.current.clear()
      waiting.current = []
    }
  }, [versionKey])

  const readerRef = useRef({ api, repo, version, ignored })
  readerRef.current = { api, repo, version, ignored }
  const pump = useCallback(() => {
    while (inflight.current.size < LISTING_CONCURRENCY && waiting.current.length > 0) {
      const path = waiting.current.shift()!
      const { api: reader, repo: root, version: at, ignored: all } = readerRef.current
      const controller = new AbortController()
      inflight.current.set(path, controller)
      reader.tree(root, { scope: at.scope, rev: at.rev, path, ignored: all }, controller.signal).then(
        (listing): ListingState => {
          if (at.scope !== 'worktree' && !reader.gitView) rememberLru(listingCache, listingKey(root, at, path), listing, LISTING_CACHE_MAX)
          return { status: 'ready', listing }
        },
        (): ListingState => ({ status: 'error' }),
      ).then(state => {
        if (controller.signal.aborted) return
        inflight.current.delete(path)
        if (state.status === 'error') requested.current.delete(path)
        setListings(previous => new Map(previous).set(path, state))
        pump()
      })
    }
  }, [])

  /** Ask for the listings of these directories; each is read once per version. */
  const request = useCallback((needed: readonly string[]) => {
    const refresh = refreshed.current !== versionKey
    if (refresh) refreshed.current = versionKey
    const missing: string[] = []
    for (const path of needed) {
      if (requested.current.has(path)) continue
      requested.current.add(path)
      missing.push(path)
    }
    if (missing.length === 0 && !refresh) return
    const { api: reader, repo: root, version: at } = readerRef.current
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
    waiting.current.push(...missing.filter(path => cached(path) === undefined && !inflight.current.has(path)))
    pump()
  }, [pump, versionKey])

  return { listings, request }
}

/**
 * Directory listings of one version, read as the tree opens directories.
 *
 * "All files" adds the version's unchanged paths to the change tree one
 * directory at a time: the root first, then each directory the reader opens.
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
 * `freshness` names the working tree's state: when it moves, every listing
 * is read again.
 */
export function useListings(
  api: Api, repo: string, version: FileVersion, freshness: string,
): { listings: ReadonlyMap<string, ListingState>, request: (needed: readonly string[]) => void } {
  const [listings, setListings] = useState<Map<string, ListingState>>(() => new Map())
  const versionKey = JSON.stringify([repo, version.scope, version.rev, freshness])
  const inflight = useRef(new Map<string, AbortController>())
  const waiting = useRef<string[]>([])
  // The directories asked for at this version, so each is read once.
  const requested = useRef(new Set<string>())
  useLayoutEffect(() => {
    setListings(new Map())
    requested.current = new Set()
    return () => {
      for (const controller of inflight.current.values()) controller.abort()
      inflight.current.clear()
      waiting.current = []
    }
  }, [versionKey])

  const readerRef = useRef({ api, repo, version })
  readerRef.current = { api, repo, version }
  const pump = useCallback(() => {
    while (inflight.current.size < LISTING_CONCURRENCY && waiting.current.length > 0) {
      const path = waiting.current.shift()!
      const { api: reader, repo: root, version: at } = readerRef.current
      const controller = new AbortController()
      inflight.current.set(path, controller)
      reader.tree(root, { scope: at.scope, rev: at.rev, path }, controller.signal).then(
        (listing): ListingState => {
          if (at.scope !== 'worktree') rememberLru(listingCache, listingKey(root, at, path), listing, LISTING_CACHE_MAX)
          return { status: 'ready', listing }
        },
        (): ListingState => ({ status: 'error' }),
      ).then(state => {
        if (controller.signal.aborted) return
        inflight.current.delete(path)
        setListings(previous => new Map(previous).set(path, state))
        pump()
      })
    }
  }, [])

  /** Ask for the listings of these directories; each is read once per version. */
  const request = useCallback((needed: readonly string[]) => {
    const missing = needed.filter(path => !requested.current.has(path))
    if (missing.length === 0) return
    for (const path of missing) requested.current.add(path)
    const { repo: root, version: at } = readerRef.current
    const cached = (path: string) => (at.scope === 'worktree' ? undefined : listingCache.get(listingKey(root, at, path)))
    setListings(previous => {
      const next = new Map(previous)
      for (const path of missing) {
        const listing = cached(path)
        next.set(path, listing === undefined ? { status: 'loading' } : { status: 'ready', listing })
      }
      return next
    })
    waiting.current.push(...missing.filter(path => cached(path) === undefined && !inflight.current.has(path)))
    pump()
  }, [pump])

  return { listings, request }
}

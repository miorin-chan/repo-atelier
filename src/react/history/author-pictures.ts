/**
 * Author pictures from the web, for readers who asked for them.
 *
 * Looking an author up tells an outside service about them, so nothing is
 * looked up until the reader turns the pictures on. That choice is about the
 * reader and not about one session, so it holds for every panel of the browser.
 */

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { CONCURRENCY, TaskPool } from '../../core/concurrency.js'
import type { AvatarAnswer } from '../../core/protocol.js'

const CHOICE_KEY = 'repo-atelier.author-pictures'
const choiceListeners = new Set<() => void>()
/** The choice while this browser stores nothing. */
let unstored = false

/** Whether the reader turned the pictures on. */
export function picturesAllowed(): boolean {
  try {
    const stored: unknown = globalThis.localStorage.getItem(CHOICE_KEY)
    return stored === null ? unstored : stored === 'on'
  } catch {
    return unstored
  }
}

export function allowPictures(allowed: boolean): void {
  unstored = allowed
  try {
    if (allowed) globalThis.localStorage.setItem(CHOICE_KEY, 'on')
    else globalThis.localStorage.removeItem(CHOICE_KEY)
  } catch {
    // The choice then lasts until the window closes.
  }
  for (const listener of choiceListeners) listener()
}

/** {@link picturesAllowed}, followed across the panels of every window. */
export function usePicturesAllowed(): boolean {
  return useSyncExternalStore(subscribeChoice, picturesAllowed, picturesAllowed)
}

function subscribeChoice(listener: () => void): () => void {
  choiceListeners.add(listener)
  globalThis.addEventListener?.('storage', listener)
  return () => {
    choiceListeners.delete(listener)
    globalThis.removeEventListener?.('storage', listener)
  }
}

/** The pictures of one panel: one lookup for each author of a repository, by the first of their commits to show. */
export interface AuthorPictures {
  picture(repo: string, author: string): string | null
  want(repo: string, author: string, sha: string): void
  subscribe(listener: () => void): () => void
}

export function createAuthorPictures(load: (repo: string, sha: string) => Promise<AvatarAnswer>): AuthorPictures {
  const pictures = new Map<string, string>()
  const wanted = new Set<string>()
  const listeners = new Set<() => void>()
  // Lookups wait for the web; the few that run leave the browser's connections to the panel's own reads.
  const pool = new TaskPool(CONCURRENCY.avatars)
  const keyOf = (repo: string, author: string) => `${repo}\0${author}`
  return {
    picture: (repo, author) => pictures.get(keyOf(repo, author)) ?? null,
    want(repo, author, sha) {
      const key = keyOf(repo, author)
      if (wanted.has(key)) return
      wanted.add(key)
      // Without an answer the initials stay, until a panel opened later asks again.
      pool.run(() => load(repo, sha)).then(({ image }) => {
        if (typeof image !== 'string' || !image.startsWith('data:image/')) return
        pictures.set(key, image)
        for (const listener of listeners) listener()
      }, () => {})
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** One commit whose author can have a picture. */
export interface AuthoredCommit {
  repo: string
  sha: string
  pictures: AuthorPictures
}

const never = () => () => {}

/** The author's picture, or null until there is one; asks for it on the way. */
export function useAuthorPicture(author: string, commit: AuthoredCommit | null): string | null {
  const { pictures, repo, sha } = commit ?? {}
  const read = useCallback(() => (pictures === undefined || repo === undefined ? null : pictures.picture(repo, author)), [author, pictures, repo])
  useEffect(() => {
    if (pictures !== undefined && repo !== undefined && sha !== undefined) pictures.want(repo, author, sha)
  }, [author, pictures, repo, sha])
  return useSyncExternalStore(pictures?.subscribe ?? never, read, read)
}

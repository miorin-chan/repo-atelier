/**
 * Facts about single rows that change while the tree scrolls: whether a file is
 * near the viewport, and which row holds the cursor or is being read.
 *
 * Kept in the tree's React state, each change would render every row and every
 * open comparison. A mark lives outside that state instead, and each row's
 * component follows its own key, so a change renders only the rows it concerns.
 */

import { useLayoutEffect, useState } from 'react'

/** One fact that is true of some rows. */
export interface RowMark {
  has(key: string): boolean
  /** Call back whenever the answer for one row changes; returns the way to stop. */
  follow(key: string, onChange: () => void): () => void
}

/** A mark any number of rows carry. */
export interface RowSet extends RowMark {
  set(key: string, marked: boolean): void
}

/** A mark at most one row carries. */
export interface RowPointer extends RowMark {
  readonly current: string | null
  move(key: string | null): void
}

/** The mark of a tree where it is true of every row. */
export const EVERY_ROW: RowMark = { has: () => true, follow: () => () => undefined }

/** Create a mark that starts on the given rows. */
export function createRowSet(initial: Iterable<string> = []): RowSet {
  const marked = new Set(initial)
  const followers = new Map<string, Set<() => void>>()
  return {
    has: key => marked.has(key),
    set(key, next) {
      if (marked.has(key) === next) return
      if (next) marked.add(key)
      else marked.delete(key)
      for (const onChange of [...(followers.get(key) ?? [])]) onChange()
    },
    follow(key, onChange) {
      const own = followers.get(key) ?? new Set()
      own.add(onChange)
      followers.set(key, own)
      return () => {
        own.delete(onChange)
        if (own.size === 0 && followers.get(key) === own) followers.delete(key)
      }
    },
  }
}

/** Create a mark that starts on one row, or on none. */
export function createRowPointer(initial: string | null): RowPointer {
  const rows = createRowSet(initial === null ? [] : [initial])
  let current = initial
  return {
    has: rows.has,
    follow: rows.follow,
    get current() { return current },
    move(key) {
      const previous = current
      if (previous === key) return
      current = key
      if (previous !== null) rows.set(previous, false)
      if (key !== null) rows.set(key, true)
    },
  }
}

/**
 * Whether one row carries a mark.
 *
 * Following starts in a layout effect, before the tree's own layout effects
 * place the cursor and report the reading row. `useSyncExternalStore` follows
 * in a passive effect, so a new tree could first show both marks on the wrong row.
 */
export function useRowMark(mark: RowMark, key: string): boolean {
  const [marked, setMarked] = useState(() => mark.has(key))
  useLayoutEffect(() => {
    const update = () => { setMarked(mark.has(key)) }
    update()
    return mark.follow(key, update)
  }, [mark, key])
  return marked
}

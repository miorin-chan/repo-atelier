/** Cancellable reference reads shared by the browser and its confirmation forms. */
import { useEffect, useMemo, useState } from 'react'
import type { RefListing, RefQuery } from '../core/refs.js'
import { failureOf, type Api, type ApiFailure } from './api.js'

export type ReadResult<T> = { status: 'loading' } | { status: 'error'; error: ApiFailure } | { status: 'ready'; data: T }

/** Hide old data during render, including the interval before the previous effect is cleaned up. */
export function useRead<T>(read: ((signal: AbortSignal) => Promise<T>) | null) {
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{ read: typeof read; attempt: number; result: ReadResult<T> }>()
  useEffect(() => {
    if (read === null) return
    const controller = new AbortController()
    const finish = (result: ReadResult<T>) => {
      if (!controller.signal.aborted) setAnswer({ read, attempt, result })
    }
    read(controller.signal).then(data => finish({ status: 'ready', data }), error => finish({ status: 'error', error: failureOf(error) }))
    return () => controller.abort()
  }, [read, attempt])
  const result = answer?.read === read && answer.attempt === attempt ? answer.result : { status: 'loading' as const }
  return { ...result, retry: () => setAttempt(n => n + 1) }
}

// Each exact name asks Git for a separate annotation, so bound both tile and remote lookups.
export const EXACT_BATCH = 8
export type ExactNames = ReadonlyMap<string, string | null | undefined>
interface Page extends RefListing {
  offset: number
  changed?: boolean
}

async function readPage(
  api: Api, repo: string, query: RefQuery, names: ExactNames | undefined, previous: Page | undefined, signal: AbortSignal,
): Promise<Page> {
  const offset = previous?.offset ?? 0
  const before = previous?.entries ?? []
  if (names?.size) {
    const batch = [...names.keys()].slice(offset, offset + EXACT_BATCH)
    const results = await Promise.all(batch.map(name => api.refs(repo, { kind: query.kind, name }, signal)))
    const found = results.flatMap((page, i) => page.entries.filter(entry => {
      const sha = names.get(batch[i])
      return entry.kind === query.kind && entry.name === batch[i] && (sha === undefined || entry.sha === sha)
    }))
    const next = offset + batch.length
    return { ...results[0], entries: [...before, ...found], offset: next, more: next < names.size,
      changed: previous?.changed || found.length !== batch.length }
  }
  const page = await api.refs(repo, previous ? { ...query, offset } : query, signal)
  // When refs move between reads, count raw rows for the cursor but only show each name once.
  const entries = new Map([...before, ...page.entries].map(entry => [entry.ref, entry]))
  return { ...page, entries: [...entries.values()], offset: offset + page.entries.length }
}

/** A stable query identifies a page sequence. Retrying preserves only pages of that same query. */
export function useRefPages(api: Api, repo: string, query: RefQuery | null, names?: ExactNames) {
  const scope = useMemo(() => ({ api, repo, query, names }), [api, repo, query, names])
  const [cursor, setCursor] = useState<{ scope: typeof scope; page: Page }>()
  const previous = cursor?.scope === scope ? cursor.page : undefined
  const read = useMemo(() => query && ((signal: AbortSignal) => readPage(api, repo, query, names, previous, signal)),
    [api, repo, query, names, previous])
  const result = useRead(read)
  const page = result.status === 'ready' ? result.data : previous
  return { page, result, more: () => { if (page?.more) setCursor({ scope, page }) } }
}

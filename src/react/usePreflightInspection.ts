/**
 * Shared cancellable preflight inspection hook for modal action dialogs.
 *
 * Tracks both the last successful result for the current scope (keeping the
 * dialog layout stable while inputs change) and the settled result matching
 * the exact current query (preventing stale answers from ever submitting).
 */

import { useEffect, useState } from 'react'
import { failureOf } from './api.js'
import type { ApiFailure } from './api.js'

export type PreflightOutcome<T> =
  | { status: 'ready'; data: T }
  | { status: 'error'; error: ApiFailure }

export interface PreflightState<T> {
  /** Most recent successful result for the same `scopeKey`, if any. */
  previous: T | undefined
  /** Outcome matching the exact current `query`, or `undefined` while loading/idle. */
  current: PreflightOutcome<T> | undefined
}

export interface UsePreflightInspectionOptions<Q, T> {
  /** Logical scope identifier (e.g. repo + request); changing it drops `previous`. */
  scopeKey: unknown
  /** Query value compared by `Object.is`; `null` suspends inspection. */
  query: Q | null
  /** Execute the preflight read with an abort signal. */
  inspect: (query: Q, signal: AbortSignal) => Promise<T>
  /** Optional debounce delay in milliseconds before dispatching `inspect`. */
  delayMs?: number | undefined
  /** Optional callback fired when a non-aborted read fails. */
  onError?: ((error: ApiFailure) => void) | undefined
}

interface StoredAnswer<T> {
  scopeKey: unknown
  query: unknown
  outcome: PreflightOutcome<T>
}

export function usePreflightInspection<Q, T>({
  scopeKey,
  query,
  inspect,
  delayMs = 0,
  onError,
}: UsePreflightInspectionOptions<Q, T>): PreflightState<T> {
  const [answer, setAnswer] = useState<StoredAnswer<T> | undefined>()
  const [lastData, setLastData] = useState<{ scopeKey: unknown; data: T } | undefined>()

  useEffect(() => {
    if (query === null) return undefined
    const controller = new AbortController()
    const run = () => {
      void inspect(query, controller.signal).then(data => {
        if (controller.signal.aborted) return
        setLastData({ scopeKey, data })
        setAnswer({ scopeKey, query, outcome: { status: 'ready', data } })
      }, reason => {
        if (controller.signal.aborted) return
        const error = failureOf(reason)
        setAnswer({ scopeKey, query, outcome: { status: 'error', error } })
        onError?.(error)
      })
    }
    const timer = delayMs > 0 ? setTimeout(run, delayMs) : undefined
    if (timer === undefined) run()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [delayMs, inspect, onError, query, scopeKey])

  const previous = lastData !== undefined && Object.is(lastData.scopeKey, scopeKey) ? lastData.data : undefined
  const current = query !== null && answer !== undefined
    && Object.is(answer.scopeKey, scopeKey) && Object.is(answer.query, query)
    ? answer.outcome
    : undefined
  return { previous, current }
}

/**
 * Per-repository single-flight write lock matching the Host's locking model.
 */

import { useCallback, useRef, useState } from 'react'
import { failureOf } from '../api.js'
import type { RepoDialogRequest, RepoWrite, RepoWriteDomain, RepoWriteResult, RepoWriteSettled, RunRepoWrite } from './types.js'

export function useRepoWriteLock(selectedRepo: string | null, dialog: RepoDialogRequest | null) {
  const [inFlight, setInFlight] = useState<ReadonlyMap<string, RepoWrite>>(new Map())
  const inFlightRef = useRef<Map<string, RepoWrite>>(new Map())

  const activeWrite = selectedRepo === null ? null : (inFlight.get(selectedRepo) ?? null)
  const repoBusy = activeWrite !== null
  const dialogWrite = dialog?.domain === 'sync' ? inFlight.get(dialog.repo) : activeWrite
  const dialogWriting = dialogWrite != null && dialog !== null
    && (dialog.domain === 'refs' ? dialog.kind === 'form' && dialogWrite.action === `refs:${dialog.action}`
      : dialogWrite.domain === dialog.domain && dialogWrite.action === dialog.kind)

  const isRepoWriting = useCallback((repo: string) => inFlightRef.current.has(repo), [])

  const runRepoWrite = useCallback<RunRepoWrite>(async <T,>(
    repo: string | null,
    domain: RepoWriteDomain,
    action: string,
    fn: () => Promise<T>,
    onSettled?: (result: RepoWriteSettled<T>) => void,
  ): Promise<RepoWriteResult<T>> => {
    if (repo === null || inFlightRef.current.has(repo)) return { started: false }
    const entry: RepoWrite = { domain, action }
    inFlightRef.current.set(repo, entry)
    setInFlight(prev => new Map(prev).set(repo, entry))
    try {
      let result: RepoWriteSettled<T>
      try {
        const value = await fn()
        result = { started: true, ok: true, value }
      } catch (error) {
        result = { started: true, ok: false, error: failureOf(error) }
      }
      onSettled?.(result)
      return result
    } finally {
      inFlightRef.current.delete(repo)
      setInFlight(prev => {
        const next = new Map(prev)
        next.delete(repo)
        return next
      })
    }
  }, [])

  return { inFlight, inFlightRef, activeWrite, repoBusy, dialogWriting, isRepoWriting, runRepoWrite }
}

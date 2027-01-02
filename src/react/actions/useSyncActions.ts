/**
 * Single-repository and batched sync / fetch / publish actions.
 */

import { useCallback, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import type { PublishTarget } from '../../core/protocol.js'
import type { Api, ApiFailure, FetchAnswer, RepositoryCapabilities, SyncAnswer } from '../api.js'
import { errorMessage, formatPlural, syncMessage } from '../format.js'
import { runBatchFetch, runBatchSync, type BatchSyncResult } from '../overview/batchSync.js'
import { writeReason } from '../overview/directActions.js'
import type { PanelState } from '../state.js'
import { BATCH_RULE_KEYS, BATCH_SYNC_MODES, SYNC_BUSY_KEYS, SYNC_MENU_ACTIONS } from '../sync.js'
import type { BatchScope, BatchSyncAction, SyncMode } from '../sync.js'
import type { Translate } from '../translate.js'
import type {
  MenuPoint,
  MenuReturn,
  Notice,
  RefMenuTarget,
  RepoDialogRequest,
  RepoWrite,
  RepoWriteResult,
  RunRepoWrite,
  SyncMenuOpenRequest,
} from './types.js'

interface UseSyncActionsParams {
  api: Api
  scopeId: string
  stateRef: MutableRefObject<PanelState>
  sessionRef: MutableRefObject<string>
  writeRootRef: MutableRefObject<string | null>
  inFlightRef: MutableRefObject<Map<string, RepoWrite>>
  menuReturnRef: MutableRefObject<MenuReturn | null>
  capabilities: RepositoryCapabilities | null
  dialog: RepoDialogRequest | null
  dialogError: ApiFailure | null
  setDialog: (next: RepoDialogRequest | null) => void
  setDialogError: (error: ApiFailure | null) => void
  setMenu: (next: RefMenuTarget | null) => void
  setNotice: (notice: Notice | null, repo: string | null) => void
  refresh: (requester: string, repo: string | null, keepNotice?: boolean) => void
  onFetched: (repo: string) => void
  restoreFocus: (cancelled?: boolean) => void
  runRepoWrite: RunRepoWrite
  batchConcurrency?: number | undefined
  t: Translate
  locale?: string | undefined
}

export function useSyncActions({
  api,
  scopeId,
  stateRef,
  sessionRef,
  writeRootRef,
  inFlightRef,
  menuReturnRef,
  capabilities,
  dialog,
  dialogError,
  setDialog,
  setDialogError,
  setMenu,
  setNotice,
  refresh,
  onFetched,
  restoreFocus,
  runRepoWrite,
  batchConcurrency,
  t,
  locale,
}: UseSyncActionsParams) {
  const batchRunning = useRef(false)
  const batchActionRef = useRef<BatchSyncAction | null>(null)
  const [batch, setBatch] = useState<{
    scopeId: string
    action: BatchSyncAction
    range: BatchScope
    result: BatchSyncResult | null
  } | null>(null)

  const syncRepository = useCallback(async (
    repo: string,
    mode: SyncMode = 'sync',
    isBatch = false,
    publish?: PublishTarget,
  ): Promise<RepoWriteResult<SyncAnswer>> => {
    if (sessionRef.current !== scopeId || inFlightRef.current.has(repo)) return { started: false }
    setNotice(null, repo)
    return runRepoWrite(repo, 'sync', mode, () => api.sync(repo, mode, publish), run => {
      const outcome: Notice = run.ok
        ? { tone: 'info', text: syncMessage(t, run.value, locale, mode), domain: 'sync' }
        : { tone: 'error', text: run.error.code === 'diverged' ? t('error.diverged') : errorMessage(t, run.error), domain: 'sync' }
      if (sessionRef.current === scopeId) {
        if (!isBatch) refresh('sync', repo)
        if (publish === undefined || run.ok) setNotice(outcome, repo)
      }
    })
  }, [api, inFlightRef, locale, refresh, runRepoWrite, scopeId, sessionRef, setNotice, t])

  const confirmPublish = useCallback((target: PublishTarget): void => {
    if (dialog?.domain !== 'sync' || dialogError !== null) return
    const opener = menuReturnRef.current
    void syncRepository(dialog.repo, 'push', false, target).then(run => {
      if (!run.started || sessionRef.current !== scopeId || menuReturnRef.current !== opener) return
      if (!run.ok) {
        setDialogError(run.error)
        return
      }
      setDialog(null)
      restoreFocus()
    })
  }, [dialog, dialogError, menuReturnRef, restoreFocus, scopeId, sessionRef, setDialog, setDialogError, syncRepository])

  const runBatchAction = useCallback(async (
    action: BatchSyncAction,
    range: BatchScope,
    repos: readonly string[],
    execute: (targets: string[]) => Promise<BatchSyncResult>,
  ): Promise<void> => {
    if (sessionRef.current !== scopeId || batchRunning.current || repos.length === 0) return
    batchRunning.current = true
    batchActionRef.current = action
    setBatch({ scopeId, action, range, result: null })
    let result: BatchSyncResult | null = null
    try {
      result = await execute(repos.filter(repo => !inFlightRef.current.has(repo)))
    } finally {
      batchRunning.current = false
      batchActionRef.current = null
      setBatch(result === null ? null : { scopeId, action, range, result })
    }
  }, [inFlightRef, scopeId, sessionRef])

  const syncRepositories = useCallback(async (
    repos: readonly string[],
    total: number,
    mode: SyncMode = 'sync',
    range: BatchScope = 'all',
  ): Promise<void> => runBatchAction(mode, range, repos, async targets => {
    const result = await runBatchSync(targets, total, repo => syncRepository(repo, mode, true), batchConcurrency)
    if (sessionRef.current === scopeId && result.skipped < total) refresh('sync', stateRef.current.repo, true)
    return result
  }), [batchConcurrency, refresh, runBatchAction, scopeId, sessionRef, stateRef, syncRepository])

  const sync = useCallback(async (): Promise<void> => {
    const repo = writeRootRef.current
    if (capabilities?.sync !== true || repo === null) return
    await syncRepository(repo)
  }, [capabilities, syncRepository, writeRootRef])

  const fetchRepository = useCallback(async (repo: string): Promise<RepoWriteResult<FetchAnswer>> => {
    if (sessionRef.current !== scopeId || inFlightRef.current.has(repo)) return { started: false }
    setNotice(null, repo)
    return runRepoWrite(repo, 'fetch', 'fetch', () => api.fetch(repo, { mode: 'manual' }), run => {
      if (sessionRef.current !== scopeId) return
      if (!run.ok) {
        setNotice({ tone: 'error', domain: 'fetch', text: errorMessage(t, run.error) }, repo)
        return
      }
      if (run.value.outcome === 'fetched') {
        onFetched(repo)
        const remoteLabel = run.value.remotes && run.value.remotes.length > 1
          ? run.value.remotes.join(', ')
          : run.value.remote
        setNotice({ tone: 'info', domain: 'fetch', text: t('fetch.fetched', { remote: remoteLabel }) }, repo)
        return
      }
      setNotice({ tone: 'info', domain: 'fetch', text: t('fetch.skipped') }, repo)
    })
  }, [api, inFlightRef, onFetched, runRepoWrite, scopeId, sessionRef, setNotice, t])

  const fetchRepositories = useCallback(async (repos: readonly string[], total: number, range: BatchScope = 'all'): Promise<void> => (
    runBatchAction('fetch', range, repos, targets => runBatchFetch(targets, total, repo => fetchRepository(repo), batchConcurrency))
  ), [batchConcurrency, fetchRepository, runBatchAction])

  const openSyncActions = useCallback((
    target: SyncMenuOpenRequest,
    point: MenuPoint,
    options?: { element?: HTMLElement | null; restore?: () => void },
  ): void => {
    if (sessionRef.current !== scopeId) return
    const disabledActions: Record<string, string> = {}
    if (target.scope === 'repository') {
      const active = inFlightRef.current.get(target.repo)
      if (active !== undefined) {
        const reason = t(writeReason(active))
        for (const action of SYNC_MENU_ACTIONS) disabledActions[action] = reason
      } else {
        if (target.hasRemotes === false) {
          disabledActions.fetch = t('error.noRemote')
          disabledActions.push = t('error.noRemote')
        }
        if (target.upstream === null) {
          disabledActions.pull = t('top.syncNoUpstream')
          disabledActions['pull-rebase'] = t('top.syncNoUpstream')
        }
      }
      menuReturnRef.current = { element: options?.element ?? null, domain: 'sync', restore: options?.restore }
      setMenu({
        domain: 'sync',
        kind: 'sync',
        scope: 'repository',
        repo: target.repo,
        unpublished: target.upstream === null,
        name: target.name,
        detail: target.detail,
        actions: [...SYNC_MENU_ACTIONS],
        disabledActions,
        x: point.clientX,
        y: point.clientY,
      })
      return
    }
    if (batchRunning.current) {
      const action = batchActionRef.current
      disabledActions['pull-rebase'] = t(action !== null && SYNC_BUSY_KEYS[action] !== undefined ? SYNC_BUSY_KEYS[action] : 'top.syncing')
    } else if (target.pendingSync) disabledActions['pull-rebase'] = t('loading.repositories')
    else if (target.syncPaths.length === 0) {
      disabledActions['pull-rebase'] = t(target.range === 'all' ? 'all.syncUnavailable' : BATCH_RULE_KEYS[target.range].empty)
    }
    menuReturnRef.current = { element: options?.element ?? null, domain: 'sync', restore: options?.restore }
    setMenu({
      domain: 'sync',
      kind: 'sync',
      scope: 'all',
      repo: null,
      name: t('all.title'),
      detail: target.range === 'all' ? undefined : formatPlural(t, BATCH_RULE_KEYS[target.range].menu, target.total, locale),
      batch: { mode: target.mode, range: target.range, total: target.total, syncPaths: target.syncPaths },
      actions: [...BATCH_SYNC_MODES, 'pull-rebase'],
      disabledActions,
      x: point.clientX,
      y: point.clientY,
    })
  }, [inFlightRef, locale, menuReturnRef, scopeId, sessionRef, setMenu, t])

  return {
    syncRepository,
    confirmPublish,
    syncRepositories,
    sync,
    fetchRepository,
    fetchRepositories,
    openSyncActions,
    batchSyncing: batch !== null && batch.result === null,
    batchAction: batch?.scopeId === scopeId ? batch.action : null,
    batchRange: batch?.scopeId === scopeId ? batch.range : null,
    batchSyncResult: batch?.scopeId === scopeId ? batch.result : null,
  }
}

/**
 * The sync over every listed repository. It acts on the Repositories column's
 * subject, so it sits in that column's header with its last result beside the
 * repository count, in the list and the tiles alike.
 */

import { useMemo } from 'react'
import type { Translate } from '../translate.js'
import type { RepositoryCapabilities, RepositoryInfo } from '../api.js'
import { formatCount, formatPlural } from '../format.js'
import { Tooltip } from '../primitives.js'
import { SYNC_BUSY_KEYS, type BatchSyncAction } from '../sync.js'
import { SyncButton } from '../ui.jsx'
import type { MenuPoint, SyncMenuOpenRequest } from '../useRepoActions.js'
import type { BatchSyncResult } from './batchSync.js'
import { repositoryFetchTargets, repositorySyncTargets } from './directActions.js'
import type { RepositoryView } from './model.js'
import type { OverviewData } from './useOverview.js'

export interface BatchSyncProps {
  data: OverviewData
  repositories: readonly RepositoryInfo[]
  views: readonly RepositoryView[]
  syncing: boolean
  action: BatchSyncAction | null
  result: BatchSyncResult | null
  onSync: (paths: readonly string[], total: number) => void
  onMenu: (target: Extract<SyncMenuOpenRequest, { scope: 'all' }>, point: MenuPoint, restore: () => void) => void
  t: Translate
  locale?: string
}

const RESULT_KEYS: Record<BatchSyncAction, string> = {
  fetch: 'all.fetchResult',
  pull: 'all.pullResult',
  'pull-rebase': 'all.pullRebaseResult',
  push: 'all.pushResult',
  sync: 'all.syncResult',
}

function busyLabel(action: BatchSyncAction | null, t: Translate): string {
  return action !== null && SYNC_BUSY_KEYS[action] !== undefined ? t(SYNC_BUSY_KEYS[action]) : t('top.syncing')
}

/** The last batch's outcome: its counts, then the commits it moved. */
function outcome({ syncing, action, result, t, locale }: Pick<BatchSyncProps, 'syncing' | 'action' | 'result' | 't' | 'locale'>) {
  if (syncing) return { note: busyLabel(action, t), commits: null }
  if (result === null) return { note: null, commits: null }
  const note = t(RESULT_KEYS[action ?? 'sync'], {
    succeeded: formatCount(result.succeeded, locale),
    failed: formatCount(result.failed.length, locale),
    skipped: formatCount(result.skipped, locale),
  })
  const commits = result.succeeded === 0 || action === 'fetch' ? null
    : action === 'pull' || action === 'pull-rebase' ? formatPlural(t, 'all.pulledCommits', result.pulled, locale)
      : action === 'push' ? formatPlural(t, 'all.pushedCommits', result.pushed, locale)
        : t('all.syncCommits', { pushed: formatCount(result.pushed, locale), pulled: formatCount(result.pulled, locale) })
  return { note, commits }
}

/** The batch sync button, for the Repositories header's actions. */
export function BatchSyncButton({ data, repositories, views, syncing, action, onSync, onMenu, t, locale }: BatchSyncProps) {
  const capabilities = useMemo(
    () => new Map<string, RepositoryCapabilities>(repositories.map(entry => [entry.path, entry.capabilities])),
    [repositories],
  )
  const registered = useMemo(() => views.filter(view => view.registered && capabilities.has(view.path)), [capabilities, views])
  const targets = useMemo(() => repositorySyncTargets(registered, capabilities), [registered, capabilities])
  const fetchPaths = useMemo(() => repositoryFetchTargets(registered, capabilities), [registered, capabilities])
  // Repositories still being read may yet join the batch, so the batch waits for them.
  const summarized = new Set(registered.map(view => view.path))
  const reading = data.status === 'idle' || data.status === 'loading'
  const pending = reading ? repositories.filter(entry => !summarized.has(entry.path) && !data.failures.has(entry.path)) : []
  const blocked = pending.some(entry => entry.capabilities.sync) ? t('loading.repositories')
    : targets.paths.length === 0 ? t('all.syncUnavailable') : undefined
  return (
    <SyncButton
      all
      className="vcs-batch-sync"
      ahead={targets.ahead}
      behind={targets.behind}
      syncing={syncing}
      busyLabel={busyLabel(action, t)}
      blocked={blocked}
      onSync={() => { onSync(targets.paths, repositories.length) }}
      onMenu={(point, button) => {
        onMenu({
          scope: 'all',
          total: repositories.length,
          fetchPaths,
          syncPaths: targets.paths,
          pendingFetch: pending.some(entry => entry.vcs === 'git'),
          pendingSync: pending.some(entry => entry.capabilities.sync),
        }, point, () => { if (button.isConnected) button.focus({ preventScroll: true }) })
      }}
      tooltipAlign="end"
      t={t}
      locale={locale}
    />
  )
}

/** The batch's progress and last result, beside the repository count. */
export function BatchSyncNote(props: Pick<BatchSyncProps, 'syncing' | 'action' | 'result' | 't' | 'locale'>) {
  const { note, commits } = outcome(props)
  const failed = !props.syncing && (props.result?.failed.length ?? 0) > 0
  return (
    <Tooltip
      label={note === null ? undefined : [note, commits, ...(props.result?.failed ?? [])].filter(Boolean).join('\n')}
      side="bottom"
      delayMs={350}
      maxWidth={360}
    >
      <span className="vcs-column-meta vcs-batch-note" role="status" data-tone={failed ? 'error' : undefined}>
        {note === null ? null : commits === null ? note : `${note} · ${commits}`}
      </span>
    </Tooltip>
  )
}

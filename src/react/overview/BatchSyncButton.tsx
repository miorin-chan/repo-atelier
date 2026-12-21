/**
 * The sync over every listed repository, and the scope it reaches. They act on
 * the Repositories column's subject, so they sit in that column's header,
 * scope first, with the last result after the row's actions, in the list
 * and the tiles alike (DESIGN.md, 仓库行的同步与平铺列同步).
 */

import { useMemo, type ComponentType } from 'react'
import type { Translate } from '../translate.js'
import type { RepositoryCapabilities, RepositoryInfo } from '../api.js'
import { formatCount, formatPlural } from '../format.js'
import { Tooltip } from '../primitives.js'
import {
  BATCH_RULE_KEYS, batchModeCounts, nextBatchScope, SYNC_BUSY_KEYS, type BatchScope, type BatchSyncAction, type BatchSyncMode,
} from '../sync.js'
import { ActivityIcon, AllRepositoriesIcon, CheckIcon, OneWayIcon, SyncButton, WarningIcon } from '../ui.jsx'
import type { MenuPoint, SyncMenuOpenRequest } from '../useRepoActions.js'
import type { BatchSyncResult } from './batchSync.js'
import { repositoryFetchTargets, repositorySyncTargets } from './directActions.js'
import { ruleSentence } from './labels.js'
import type { RepositoryRule, RepositoryView } from './model.js'
import type { OverviewData } from './useOverview.js'

export interface BatchSyncProps {
  data: OverviewData
  repositories: readonly RepositoryInfo[]
  views: readonly RepositoryView[]
  scope: BatchScope
  mode: BatchSyncMode
  syncing: boolean
  action: BatchSyncAction | null
  /** The scope the running or last batch reached. */
  range: BatchScope | null
  result: BatchSyncResult | null
  onScope: (scope: BatchScope) => void
  onSync: (mode: BatchSyncMode, paths: readonly string[], total: number) => void
  onMenu: (target: Extract<SyncMenuOpenRequest, { scope: 'all' }>, point: MenuPoint, restore: () => void) => void
  t: Translate
  locale?: string
}

/** The listed repositories the batch reads: registered and discovered. */
export function batchRepositories(repositories: readonly RepositoryInfo[], views: readonly RepositoryView[]): RepositoryView[] {
  const discovered = new Set(repositories.map(entry => entry.path))
  return views.filter(view => view.registered && discovered.has(view.path))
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
function outcome({ syncing, action, range, result, t, locale }: Pick<BatchSyncProps, 'syncing' | 'action' | 'range' | 'result' | 't' | 'locale'>) {
  if (syncing) return { note: busyLabel(action, t), commits: null }
  if (result === null) return { note: null, commits: null }
  const counts = t(RESULT_KEYS[action ?? 'sync'], {
    succeeded: formatCount(result.succeeded, locale),
    failed: formatCount(result.failed.length, locale),
    skipped: formatCount(result.skipped, locale),
  })
  // A narrowed batch names its scope, so its skipped count reads as part of that scope.
  const reached = result.succeeded + result.failed.length + result.skipped
  const note = range === null || range === 'all' ? counts : formatPlural(t, BATCH_RULE_KEYS[range].result, reached, locale, { result: counts })
  const commits = result.succeeded === 0 || action === 'fetch' ? null
    : action === 'pull' || action === 'pull-rebase' ? formatPlural(t, 'all.pulledCommits', result.pulled, locale)
      : action === 'push' ? formatPlural(t, 'all.pushedCommits', result.pushed, locale)
        : t('all.syncCommits', { pushed: formatCount(result.pushed, locale), pulled: formatCount(result.pulled, locale) })
  return { note, commits }
}

/** The paths each repository rule keeps, as the header computes them once for the scope and the batch. */
export type RuledRepositories = Readonly<Record<RepositoryRule, ReadonlySet<string>>>

/** The paths, counts, and total one batch would reach in its scope. */
function useBatchTargets(
  repositories: readonly RepositoryInfo[],
  views: readonly RepositoryView[],
  scope: BatchScope,
  ruled: RuledRepositories,
) {
  return useMemo(() => {
    const capabilities = new Map<string, RepositoryCapabilities>(repositories.map(entry => [entry.path, entry.capabilities]))
    const listed = batchRepositories(repositories, views)
    const reached = scope === 'all' ? listed : listed.filter(view => ruled[scope].has(view.path))
    return {
      sync: repositorySyncTargets(reached, capabilities),
      fetch: repositoryFetchTargets(reached, capabilities),
      summarized: new Set(listed.map(view => view.path)),
      total: scope === 'all' ? repositories.length : reached.length,
    }
  }, [repositories, ruled, scope, views])
}

/** The batch sync button, for the Repositories header's actions. */
export function BatchSyncButton({
  data, repositories, views, scope, mode, ruled, syncing, action, onSync, onMenu, t, locale,
}: BatchSyncProps & { ruled: RuledRepositories }) {
  const targets = useBatchTargets(repositories, views, scope, ruled)
  // Repositories still being read may yet join the batch, so the batch waits for them.
  const reading = data.status === 'idle' || data.status === 'loading'
  const pending = reading ? repositories.filter(entry => !targets.summarized.has(entry.path) && !data.failures.has(entry.path)) : []
  const paths = mode === 'fetch' ? targets.fetch : targets.sync.paths
  const waiting = pending.some(entry => mode === 'fetch' ? entry.vcs === 'git' : entry.capabilities.sync)
  const blocked = waiting ? t('loading.repositories')
    : paths.length > 0 ? undefined
      : scope !== 'all' ? t(BATCH_RULE_KEYS[scope].empty)
        : t(mode === 'fetch' ? 'all.fetchUnavailable' : 'all.syncUnavailable')
  const counts = batchModeCounts(mode, targets.sync.ahead, targets.sync.behind)
  return (
    <SyncButton
      all
      mode={mode}
      className="vcs-batch-sync"
      ahead={counts.ahead}
      behind={counts.behind}
      syncing={syncing}
      busyLabel={busyLabel(action, t)}
      blocked={blocked}
      onSync={() => { onSync(mode, paths, targets.total) }}
      onMenu={(point, button) => {
        onMenu({
          scope: 'all',
          mode,
          range: scope,
          total: targets.total,
          fetchPaths: targets.fetch,
          syncPaths: targets.sync.paths,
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

const SCOPE_ICONS: Readonly<Record<BatchScope, ComponentType>> = { all: AllRepositoriesIcon, active: ActivityIcon, clean: OneWayIcon }

/**
 * The batch scope: all repositories, the active ones, or the clean ones. Each
 * click steps to the next scope in `BATCH_SCOPES` and then back to all. Its
 * icon and count show the current scope; its tooltip says what a click switches to.
 */
export function BatchScopeButton({
  repositories, views, scope, ruled, onScope, t, locale,
}: Pick<BatchSyncProps, 'repositories' | 'views' | 'scope' | 'onScope' | 't' | 'locale'> & { ruled: RuledRepositories }) {
  const listed = batchRepositories(repositories, views)
  const count = scope === 'all' ? repositories.length : listed.filter(view => ruled[scope].has(view.path)).length
  const current = scope === 'all'
    ? formatPlural(t, 'all.scopeAll', count, locale)
    : formatPlural(t, BATCH_RULE_KEYS[scope].scope, count, locale, { total: formatCount(repositories.length, locale) })
  const next = nextBatchScope(scope)
  // The tooltip explains the rule of this scope and of the next one.
  const rules = [scope, next].flatMap(item => item === 'all' ? [] : [ruleSentence(item, t, locale)])
  const tip = [current, ...rules, t(next === 'all' ? 'all.scopeToAll' : BATCH_RULE_KEYS[next].choose)]
  const Glyph = SCOPE_ICONS[scope]
  return (
    <Tooltip label={tip.join('\n')} side="bottom" delayMs={250} maxWidth={360}>
      <button
        type="button"
        className="vcs-sync vcs-batch-scope"
        data-scope={scope}
        aria-label={t('all.scopeLabel')}
        aria-description={current}
        onClick={() => { onScope(next) }}
      >
        <Glyph />
        <span className="vcs-batch-scope-count">{formatCount(count, locale)}</span>
      </button>
    </Tooltip>
  )
}

/**
 * The last batch's result, after the header's actions: a check with the
 * repositories that succeeded and a warning with those that failed. The
 * tooltip spells out the rest, and assistive technology reads the full
 * sentence. While a batch runs only its announcement is here; the sync button
 * shows the progress.
 */
export function BatchSyncNote(props: Pick<BatchSyncProps, 'syncing' | 'action' | 'range' | 'result' | 't' | 'locale'>) {
  const { note, commits } = outcome(props)
  const { syncing, result, locale } = props
  const tally = syncing || result === null ? null : { succeeded: result.succeeded, failed: result.failed.length }
  return (
    <Tooltip
      label={note === null ? undefined : [note, commits, ...(props.result?.failed ?? [])].filter(Boolean).join('\n')}
      side="bottom"
      delayMs={350}
      maxWidth={360}
    >
      <span className="vcs-batch-note" role="status">
        {note === null ? null : <span className="vcs-sr-only">{commits === null ? note : `${note} · ${commits}`}</span>}
        {tally !== null && (tally.succeeded > 0 || tally.failed === 0) ? (
          <span className="vcs-batch-tally" data-tone="success" aria-hidden="true"><CheckIcon />{formatCount(tally.succeeded, locale)}</span>
        ) : null}
        {tally !== null && tally.failed > 0 ? (
          <span className="vcs-batch-tally" data-tone="error" aria-hidden="true"><WarningIcon />{formatCount(tally.failed, locale)}</span>
        ) : null}
      </span>
    </Tooltip>
  )
}

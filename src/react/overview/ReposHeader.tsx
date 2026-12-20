/**
 * The Repositories column's header. Its title row names the scope the
 * repositories were discovered in (or holds the host's own scope control),
 * how many there are, and the last sync of all of them. Its tools row starts
 * with that sync's scope, the sync, and the column's order, and ends with
 * repository management.
 * Tiling and folding belong to the panel's layout menu.
 */

import type { ReactNode } from 'react'
import type { Translate } from '../translate.js'
import type { RepositoryInfo } from '../api.js'
import type { DiscoveryTruncation } from '../../core/repository-config-limits.js'
import { formatCommitTime, formatPlural } from '../format.js'
import { Tooltip } from '../primitives.js'
import { IconButton, SettingsIcon } from '../ui.jsx'
import { ColumnHeader } from '../ColumnHeader.jsx'
import type { ReposOrder } from '../state.js'
import { OrderMenu } from './OrderMenu.jsx'
import { BatchScopeButton, BatchSyncButton, BatchSyncNote, type BatchSyncProps } from './BatchSyncButton.jsx'
import { activeRepositories, type RepositoryView } from './model.js'

export interface ReposHeaderProps {
  /**
   * The host's scope control, such as a workspace switcher; it replaces the
   * scope name. `false` drops the scope name and makes the count the title.
   */
  leading?: ReactNode
  cwd: string | null
  repositories: readonly RepositoryInfo[]
  unlisted: DiscoveryTruncation | null
  views: readonly RepositoryView[]
  /** The panel's layout control, when this is the rightmost shown column. */
  layout?: ReactNode
  onManageRepositories: (restoreFocus: () => void) => void
  /** The sync of every listed repository, when there is more than one. */
  batchSync?: BatchSyncProps | null
  order: ReposOrder
  onOrder: (order: ReposOrder) => void
  t: Translate
  locale?: string
}

/** The last segment of the discovery scope. */
export function scopeName(cwd: string | null | undefined): string {
  return cwd == null ? '' : cwd.split('/').filter(Boolean).at(-1) ?? cwd
}

/** Render the Repositories column's header. */
export function ReposHeader({
  leading = null, cwd, repositories, unlisted, views, layout = null, onManageRepositories, batchSync = null, order, onOrder, t, locale,
}: ReposHeaderProps) {
  const discovered = new Set(repositories.map(entry => entry.path))
  const registered = views.filter(view => view.registered && discovered.has(view.path))
  const unfetched = registered.filter(view => view.remotes.length > 0 && view.fetchedAt === null).length
  const times = registered.filter(view => view.fetchedAt !== null).map(view => view.fetchedAt as number)
  const fetchText = unfetched > 0 ? formatPlural(t, 'overview.unfetched', unfetched, locale)
    : times.length > 0 ? t('overview.oldestFetch', { time: formatCommitTime(Math.min(...times) * 1000, Date.now(), locale) }) : undefined
  const count = formatPlural(t, unlisted === null ? 'all.count' : 'overview.countUnlisted', repositories.length, locale)
  const name = scopeName(cwd)
  const titleText = name === '' ? t('overview.title') : name
  const defaultTitle = leading === null || leading === undefined
  const subject = (
    <>
      {defaultTitle ? (
        <Tooltip label={cwd ?? undefined} side="bottom" delayMs={350} maxWidth={400}>
          <span className="vcs-column-title">{titleText}</span>
        </Tooltip>
      ) : leading}
      <Tooltip label={fetchText} side="bottom" delayMs={350} maxWidth={360}>
        <span className={leading === false ? 'vcs-column-title' : 'vcs-column-meta'}>{count}</span>
      </Tooltip>
      {batchSync === null ? null : <BatchSyncNote {...batchSync} />}
    </>
  )
  // One rule decides the active repositories for the scope and its count alike.
  const active = activeRepositories(registered, Date.now())
  const start = (
    <>
      {batchSync === null ? null : (
        <>
          <BatchScopeButton {...batchSync} active={active} />
          <BatchSyncButton {...batchSync} active={active} />
        </>
      )}
      <OrderMenu order={order} onOrder={onOrder} t={t} />
    </>
  )
  const end = (
    <IconButton
      className="vcs-overview-manage"
      label={t('repositoryConfig.manage')}
      tooltipSide="bottom"
      tooltipAlign="end"
      onClick={event => {
        const gear = event.currentTarget
        onManageRepositories(() => { gear.focus({ preventScroll: true }) })
      }}
    >
      <SettingsIcon />
    </IconButton>
  )
  return <ColumnHeader column="repos" subject={subject} layout={layout} tools={{ start, end }} />
}

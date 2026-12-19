/**
 * The Repositories column's header: the scope the repositories were
 * discovered in (or the host's own scope control), how many there are, and
 * the last sync of all of them; then that sync, the column's order, tiling,
 * repository management, and folding.
 *
 * Tiling folds History beside this column, so the same button tiles the
 * repositories and returns them to the list.
 */

import type { ReactNode } from 'react'
import type { Translate } from '../translate.js'
import type { RepositoryInfo } from '../api.js'
import type { DiscoveryTruncation } from '../../core/repository-config-limits.js'
import { formatCommitTime, formatPlural } from '../format.js'
import { Tooltip } from '../primitives.js'
import { IconButton, SettingsIcon, TileIcon } from '../ui.jsx'
import { ColumnHeader, FoldButton, TitleJumpButton } from '../ColumnHeader.jsx'
import type { TitleJump } from '../ColumnHeader.jsx'
import type { ReposOrder } from '../state.js'
import { OrderMenu } from './OrderMenu.jsx'
import { BatchSyncButton, BatchSyncNote, type BatchSyncProps } from './BatchSyncButton.jsx'
import type { RepositoryView } from './model.js'

export interface ReposHeaderProps {
  /** The host's scope control, such as a workspace switcher; it replaces the scope name. */
  leading?: ReactNode
  cwd: string | null
  repositories: readonly RepositoryInfo[]
  unlisted: DiscoveryTruncation | null
  views: readonly RepositoryView[]
  tiled: boolean
  onTile: () => void
  /** Fold Repositories into a crumb; omitted when this is the only shown column. */
  onFold?: (() => void) | undefined
  onManageRepositories: (restoreFocus: () => void) => void
  /** The sync of every listed repository, when there is more than one. */
  batchSync?: BatchSyncProps | null
  order: ReposOrder
  onOrder: (order: ReposOrder) => void
  /** Cross-view jump attached to this column's title when Repositories is the leftmost shown column. */
  titleJump?: TitleJump | undefined
  t: Translate
  locale?: string
}

/** The last segment of the discovery scope. */
export function scopeName(cwd: string | null | undefined): string {
  return cwd == null ? '' : cwd.split('/').filter(Boolean).at(-1) ?? cwd
}

/** Render the Repositories column's header. */
export function ReposHeader({
  leading = null, cwd, repositories, unlisted, views, tiled, onTile, onFold, onManageRepositories, batchSync = null,
  order, onOrder, titleJump, t, locale,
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
        titleJump !== undefined ? (
          <TitleJumpButton jump={titleJump} detail={cwd ?? undefined} className="vcs-column-title">
            {titleText}
          </TitleJumpButton>
        ) : (
          <Tooltip label={cwd ?? undefined} side="bottom" delayMs={350} maxWidth={400}>
            <span className="vcs-column-title">{titleText}</span>
          </Tooltip>
        )
      ) : leading}
      {leading === false && titleJump !== undefined ? (
        <TitleJumpButton jump={titleJump} detail={fetchText} className="vcs-column-title">
          {count}
        </TitleJumpButton>
      ) : (
        <Tooltip label={fetchText} side="bottom" delayMs={350} maxWidth={360}>
          <span className="vcs-column-meta">{count}</span>
        </Tooltip>
      )}
      {batchSync === null ? null : <BatchSyncNote {...batchSync} />}
    </>
  )
  const actions = (
    <>
      {batchSync === null ? null : <BatchSyncButton {...batchSync} />}
      <OrderMenu order={order} onOrder={onOrder} t={t} />
      <IconButton
        label={t('tile.toggle')}
        title={t(tiled ? 'tile.off' : 'tile.on')}
        pressed={tiled}
        onClick={onTile}
        className="vcs-tile-button"
        tooltipSide="bottom"
        tooltipAlign="end"
      >
        <TileIcon />
      </IconButton>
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
      {onFold === undefined ? null : <FoldButton column="repos" onFold={onFold} t={t} />}
    </>
  )
  return <ColumnHeader column="repos" subject={subject} actions={actions} t={t} />
}

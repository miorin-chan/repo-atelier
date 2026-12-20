/** Locale keys of the overview's states and filters, spelled out so every key stays a literal. */

import type { Translate } from '../translate.js'
import { formatCount } from '../format.js'
import { ACTIVE_DAYS, type FilterId, type PointerState, type RepositoryRule } from './model.js'
import type { OverviewOperation } from '../../core/protocol.js'
import type { DiscoveryTruncation } from '../../core/repository-config-limits.js'

export const BOOKMARK_CONFLICT_KEY = 'overview.operation.bookmarkConflict'

/** The label of each unfinished checkout operation. */
export const OPERATION_KEYS: Readonly<Record<OverviewOperation, string>> = Object.freeze({
  rebase: 'overview.operation.rebase',
  merge: 'overview.operation.merge',
  'cherry-pick': 'overview.operation.cherryPick',
  revert: 'overview.operation.revert',
  bisect: 'overview.operation.bisect',
  conflict: 'overview.operation.conflict',
})

/** The label of each pointer state. */
export const STATE_KEYS: Readonly<Record<PointerState, string>> = Object.freeze({
  op: 'overview.state.op',
  unsaved: 'overview.state.unsaved',
  unique: 'overview.state.unique',
  diverged: 'overview.state.diverged',
  stash: 'overview.state.stash',
  behind: 'overview.state.behind',
  merged: 'overview.state.merged',
  foreign: 'overview.state.foreign',
  synced: 'overview.state.synced',
  shadow: 'overview.state.shadow',
})

/** The label of each filter chip and state button. */
export const FILTER_KEYS: Readonly<Record<FilterId, string>> = Object.freeze({
  unsaved: 'overview.state.unsaved',
  unique: 'overview.state.unique',
  diverged: 'overview.state.diverged',
  behind: 'overview.state.behind',
  merged: 'overview.state.merged',
  stash: 'overview.state.stash',
  op: 'overview.state.op',
})

/** What the overview's list end advises for each bound that stopped discovery. */
export const UNLISTED_HINT_KEYS: Readonly<Record<DiscoveryTruncation, string>> = Object.freeze({
  'repository-limit': 'overview.unlistedRepositoryLimit',
  'directory-limit': 'overview.unlistedDirectoryLimit',
})

/** The repository rules in the filter row's order, each with its chip label. */
export const RULE_CHIPS: ReadonlyArray<{ readonly id: RepositoryRule, readonly label: string }> = Object.freeze([
  { id: 'active', label: 'overview.activeFilter' },
  { id: 'clean', label: 'overview.cleanFilter' },
])

/** The sentences that explain a rule: the active rule, then the clean rule that narrows it. */
export function ruleSentences(rule: RepositoryRule, t: Translate, locale?: string): string[] {
  const active = t('overview.activeRule', { days: formatCount(ACTIVE_DAYS, locale) })
  return rule === 'active' ? [active] : [active, t('overview.cleanRule')]
}

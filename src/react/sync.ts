/**
 * Sync and remote-transfer descriptors shared by every Sync button and its
 * context menu (header, overview rows, All repositories row, and tiled columns).
 */

import type { RepositoryRule } from './overview/model.js'

/** Operation modes accepted by `POST /api/vcs.sync`. */
export type SyncMode = 'sync' | 'pull' | 'pull-rebase' | 'push'

/** Actions offered inside the Sync button's context menu. */
export type SyncMenuAction = 'fetch' | 'pull' | 'pull-rebase' | 'push'

/** Any batch write started from the "All repositories" sync control. */
export type BatchSyncAction = 'sync' | SyncMenuAction

/**
 * The batch sync's remembered left-click action (DESIGN.md, 仓库行的同步与平铺列同步).
 * Rebase rewrites local commits, so it only ever runs once from the menu.
 */
export type BatchSyncMode = 'sync' | 'fetch' | 'pull' | 'push'

/** Which repositories a batch reaches: all of them, or those one repository rule keeps. */
export type BatchScope = 'all' | RepositoryRule

/** The scopes in the order the scope toggle steps through them, widest first. */
export const BATCH_SCOPES: readonly BatchScope[] = Object.freeze(['all', 'active', 'clean'])

/** Whether a stored value names a batch scope. */
export function isBatchScope(value: unknown): value is BatchScope {
  return (BATCH_SCOPES as readonly unknown[]).includes(value)
}

/** The scope one click on the toggle switches to: the next narrower one, then all again. */
export function nextBatchScope(scope: BatchScope): BatchScope {
  return BATCH_SCOPES[(BATCH_SCOPES.indexOf(scope) + 1) % BATCH_SCOPES.length]
}

/** Locale keys of one narrowed scope. */
export interface BatchRuleKeys {
  /** The toggle's current scope, plural with `count` and `total`. */
  readonly scope: string
  /** The tooltip's hint for a click that switches to this scope. */
  readonly choose: string
  /** The result prefix, plural with `count` and `result`. */
  readonly result: string
  /** The batch menu's detail, plural with `count`. */
  readonly menu: string
  /** Why the batch has nothing to act on in this scope. */
  readonly empty: string
}

/** The locale keys of each narrowed scope. */
export const BATCH_RULE_KEYS: Readonly<Record<RepositoryRule, BatchRuleKeys>> = Object.freeze({
  active: {
    scope: 'all.scopeActive', choose: 'all.scopeToActive', result: 'all.activeResult', menu: 'all.menuScopeActive', empty: 'all.noActiveTargets',
  },
  clean: {
    scope: 'all.scopeClean', choose: 'all.scopeToClean', result: 'all.cleanResult', menu: 'all.menuScopeClean', empty: 'all.noCleanTargets',
  },
})

/** The left-click actions in the batch menu's order. */
export const BATCH_SYNC_MODES: readonly BatchSyncMode[] = Object.freeze(['sync', 'fetch', 'pull', 'push'])

/** Whether a menu action is a left-click mode rather than a one-off command. */
export function isBatchSyncMode(action: string): action is BatchSyncMode {
  return (BATCH_SYNC_MODES as readonly string[]).includes(action)
}

/** Locale keys of one left-click mode: its menu item and its button's accessible name. */
export const BATCH_MODE_KEYS: Readonly<Record<BatchSyncMode, { readonly menu: string, readonly button: string }>> = Object.freeze({
  sync: { menu: 'all.modeSync', button: 'all.sync' },
  fetch: { menu: 'all.modeFetch', button: 'all.fetch' },
  pull: { menu: 'all.modePull', button: 'all.pull' },
  push: { menu: 'all.modePush', button: 'all.push' },
})

/** The counts a mode's button shows: what one click would move. */
export function batchModeCounts(mode: BatchSyncMode, ahead: number, behind: number): { ahead: number, behind: number } {
  return {
    ahead: mode === 'sync' || mode === 'push' ? ahead : 0,
    behind: mode === 'sync' || mode === 'pull' ? behind : 0,
  }
}

/** Visual group, destructiveness, and localized menu labels for one sync menu action. */
export interface SyncActionMeta {
  /** Menu group; actions in the same group stay together without a separator. */
  readonly group: number
  /** Whether the action is styled as destructive. */
  readonly destructive: boolean
  /** Locale key for a single repository's sync menu. */
  readonly labelKey: string
}

/** Display order of actions in every Sync context menu. */
export const SYNC_MENU_ACTIONS: readonly SyncMenuAction[] = Object.freeze([
  'fetch',
  'pull',
  'pull-rebase',
  'push',
])

/** Metadata per Sync menu action. */
export const SYNC_ACTION_META: Readonly<Record<SyncMenuAction, SyncActionMeta>> = Object.freeze({
  fetch: { group: 0, destructive: false, labelKey: 'sync.menuFetch' },
  pull: { group: 1, destructive: false, labelKey: 'sync.menuPull' },
  'pull-rebase': { group: 1, destructive: false, labelKey: 'sync.menuPullRebase' },
  push: { group: 2, destructive: false, labelKey: 'sync.menuPush' },
})

/** Busy tooltip / progress keys for sync and remote-transfer writes. */
export const SYNC_BUSY_KEYS: Readonly<Record<string, string>> = Object.freeze({
  sync: 'top.syncing',
  fetch: 'fetch.working',
  pull: 'sync.pulling',
  'pull-rebase': 'sync.rebasing',
  push: 'sync.pushing',
})

/** Look up descriptor metadata for one Sync context-menu action id. */
export function syncActionMeta(action: string): SyncActionMeta | undefined {
  return SYNC_ACTION_META[action as SyncMenuAction]
}

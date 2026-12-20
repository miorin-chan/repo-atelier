/**
 * Repo Atelier panel: the React view, its request client, stylesheet, theme
 * tokens, host primitives, and dictionaries.
 */

export { RepoAtelier } from './RepoAtelier.jsx'
export type { PanelPresentation, RepoAtelierProps } from './RepoAtelier.jsx'
export type { ViewJump, ViewJumpDirection } from './LayoutMenu.jsx'
export { ViewErrorBoundary } from './ViewErrorBoundary.jsx'
export type { ViewErrorBoundaryProps } from './ViewErrorBoundary.jsx'
export { createApi } from './api.js'
export type { Api, ApiOptions } from './api.js'
export { onPanelCommand, sendPanelCommand } from './commands.js'
export type { PanelCommand } from './commands.js'
export {
  applyReadingSnapshot,
  captureReadingSnapshot,
  extractReadingSnapshot,
  handoffReadingState,
  hasReadingContent,
  onReadingHandoff,
  pendingRevealNode,
  registerReadingReader,
} from './handoff.js'
export type { ReadingHandoff, ReadingHandoffOptions, ReadingSnapshot } from './handoff.js'
export { formatCount, formatPlural, shortChangeId } from './format.js'
export { DICTIONARIES } from './locales.js'
export type { LocaleDict } from './locales.js'
export { hasHostTooltip, provideAtelierPrimitives, Tooltip } from './primitives.js'
export type { AtelierPrimitives, HostIconName, PrimitiveTooltipProps, ShortcutHint, TooltipSide } from './primitives.js'
export { isRecord } from './state.js'
export { atelierStyles } from './stylesheet.jsx'
export { createTabTitleStore, fallbackTabTitleSnapshot, formatTabTitle } from './tab-title.js'
export type { TabTitleSnapshot, TabTitleStore, TabTitleView } from './tab-title.js'
export { ATELIER_TOKEN_PREFIX, provideAtelierTokenPrefix, tokenVar, withTokenPrefix } from './theme.js'
export type { Translate } from './translate.js'
export { createTurnSummaryStore, normalizeTurnHead, normalizeTurnSummary } from './turn-summary.js'
export type { TurnGraphTarget, TurnHead, TurnSummary, TurnSummaryStore } from './turn-summary.js'
export {
  createWorkspaceCache,
  SINGLE_REPO_FRESH_MS,
  WORKSPACE_ACTIVITY_ENTRIES_MAX,
  WORKSPACE_CACHE_MAX,
  WORKSPACE_LOG_COMMITS_MAX,
  WORKSPACE_REPO_CACHE_MAX,
  WORKSPACE_SWEEP_FRESH_MS,
} from './workspace-cache.js'
export type { WorkspaceCache, WorkspaceCacheEntry, WorkspaceCacheOptions } from './workspace-cache.js'

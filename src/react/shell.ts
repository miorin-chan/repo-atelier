/**
 * Lightweight startup/shell entry (`@miorin/repo-atelier/react/shell`).
 *
 * Exposes only theme/primitive providers and hooks, tab title and turn summary
 * stores, reading-state handoff, panel commands, workspace cache helpers, and
 * tiny startup formatters — with no API validator, panel component, CodeMirror,
 * stylesheet, or dictionary dependency.
 */

export { onPanelCommand, sendPanelCommand } from './commands.js'
export type { PanelCommand } from './commands.js'
export { formatCount, formatPlural, shortChangeId } from './format.js'
export {
  applyReadingSnapshot,
  captureReadingSnapshot,
  clearPendingPanelRequests,
  extractReadingSnapshot,
  handoffReadingState,
  hasReadingContent,
  onReadingHandoff,
  pendingRevealNode,
  registerReadingReader,
} from './handoff.js'
export type { ReadingHandoff, ReadingHandoffOptions, ReadingSnapshot } from './handoff.js'
export type { LocaleDict } from './locales/types.js'
export {
  hasHostTooltip,
  languageForPath,
  Tooltip,
  useAtelierPrimitives,
  useHasHostTooltip,
  useLanguageForPath,
} from './primitives.js'
export type {
  AtelierPrimitives,
  HostIconName,
  PrimitiveTooltipProps,
  ShortcutHint,
  TooltipSide,
} from './primitives.js'
export { AtelierProvider } from './provider.js'
export type { AtelierProviderProps } from './provider.js'
export { clearPanelState, isRecord } from './state.js'
export { createTabTitleStore, fallbackTabTitleSnapshot, formatTabTitle } from './tab-title.js'
export type { TabTitleSnapshot, TabTitleStore, TabTitleView } from './tab-title.js'
export {
  ATELIER_TOKEN_PREFIX,
  normalizeTokenPrefix,
  tokenVar,
  useAtelierTokenPrefix,
  useTokenVar,
  withTokenPrefix,
} from './theme.js'
export type { Translate } from './translate.js'
export { createTurnSummaryStore, normalizeTurnHead, normalizeTurnSummary } from './turn-summary.js'
export type { TurnGraphTarget, TurnHead, TurnSummary, TurnSummaryStore } from './turn-summary.js'
export { createWorkspaceCache } from './workspace-cache.js'
export type { WorkspaceCache, WorkspaceCacheOptions } from './workspace-cache.js'

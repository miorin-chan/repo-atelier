/**
 * Host-primitives context, shared primitive types, and hover-only `Tooltip`
 * wrapper re-exported from `@miorin/workbench-ui/tooltip` so startup shells
 * (`shell.ts`, `provider.ts`) stay free of form controls, icons, highlighter
 * hooks, and stylesheets.
 */

import {
  hasHostTooltip as baseHasHostTooltip,
  isComponent,
  PrimitivesContext,
  Tooltip,
  TOOLTIP_FOCUS_DELAY_NEVER_MS,
  useHasHostTooltip,
  usePrimitives,
} from '@miorin/workbench-ui/tooltip'
import type {
  CodeHighlighter,
  HighlightSpan,
  PrimitiveTooltipProps,
  ShortcutHint,
  TooltipSide,
  WorkbenchPrimitives,
} from '@miorin/workbench-ui/tooltip'

export {
  isComponent,
  PrimitivesContext,
  Tooltip,
  TOOLTIP_FOCUS_DELAY_NEVER_MS,
  useHasHostTooltip,
}
export type {
  CodeHighlighter,
  HighlightSpan,
  PrimitiveTooltipProps,
  ShortcutHint,
  TooltipSide,
}

/**
 * The DSH product icons the panel draws through the host, named as
 * `@deepseek-ai/dsh-client-ui-primitives` exports them.
 */
export type HostIconName =
  | 'IconSearchOutlineRegular'
  | 'IconLayersOutlineRegular'
  | 'IconCompareSplitOutlineRegular'
  | 'IconWrapLinesOutlineRegular'
  | 'IconEyeOutlineRegular'

/** The primitives a host may provide; each member is optional and checked before use. */
export interface AtelierPrimitives extends WorkbenchPrimitives, Partial<Record<HostIconName, unknown>> {
  languageForPath?: (path: string) => string | undefined
  useCodeHighlighter?: (language: string | undefined) => CodeHighlighter
}

/** Read the host's primitives from React Context, letting the test override take precedence. */
export function useAtelierPrimitives(): AtelierPrimitives | null {
  return usePrimitives() as AtelierPrimitives | null
}

/** Whether the given primitives object provides a styled `Tooltip` primitive. */
export function hasHostTooltip(primitives?: AtelierPrimitives | null): boolean {
  return baseHasHostTooltip(primitives)
}

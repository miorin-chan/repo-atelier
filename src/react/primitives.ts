/**
 * Host-provided UI primitives with VCS-scoped local fallbacks delegated to
 * `@miorin/workbench-ui/primitives`.
 *
 * Written without JSX so the panel harness can load it directly.
 */

import {
  createScopedPrimitives,
  HostIcon as BaseHostIcon,
  languageForPath as baseLanguageForPath,
  SearchIcon as BaseSearchIcon,
  useCodeHighlighter,
  useDelegatedTooltip as baseUseDelegatedTooltip,
  useLanguageForPath,
} from '@miorin/workbench-ui/primitives'
import type {
  ButtonVariant,
  PrimitiveButtonProps,
  PrimitiveCheckboxProps,
  PrimitiveInputProps,
  PrimitiveSegmentedControlProps,
  PrimitiveStateDotProps,
  SegmentedControlOption,
  StateDotState,
} from '@miorin/workbench-ui/primitives'
import { createElement as h } from 'react'
import type { ReactElement, RefObject } from 'react'
import {
  hasHostTooltip,
  PrimitivesContext,
  Tooltip,
  TOOLTIP_FOCUS_DELAY_NEVER_MS,
  useAtelierPrimitives,
  useHasHostTooltip,
} from './tooltip.js'
import type {
  AtelierPrimitives,
  CodeHighlighter,
  HighlightSpan,
  HostIconName,
  PrimitiveTooltipProps,
  ShortcutHint,
  TooltipSide,
} from './tooltip.js'

export {
  hasHostTooltip,
  PrimitivesContext,
  Tooltip,
  TOOLTIP_FOCUS_DELAY_NEVER_MS,
  useAtelierPrimitives,
  useCodeHighlighter,
  useHasHostTooltip,
  useLanguageForPath,
}
export type {
  AtelierPrimitives,
  ButtonVariant,
  CodeHighlighter,
  HighlightSpan,
  HostIconName,
  PrimitiveButtonProps,
  PrimitiveCheckboxProps,
  PrimitiveInputProps,
  PrimitiveSegmentedControlProps,
  PrimitiveStateDotProps,
  PrimitiveTooltipProps,
  SegmentedControlOption,
  ShortcutHint,
  StateDotState,
  TooltipSide,
}

const scoped = createScopedPrimitives('vcs')

export const Button = scoped.Button
export const Input = scoped.Input
export const SegmentedControl = scoped.SegmentedControl
export const Checkbox = scoped.Checkbox
export const StateDot = scoped.StateDot

/** Props of {@link HostIcon}. */
export interface HostIconProps {
  name: HostIconName
  size?: number | undefined
  className?: string | undefined
  fallback: ReactElement
}

/** The host's product icon `name`, or the local `fallback` when the host draws none. */
export function HostIcon(props: HostIconProps): ReactElement {
  return h(BaseHostIcon, props)
}

/** Host search glyph (`IconSearchOutlineRegular`) with a matching 14px SVG fallback. */
export function SearchIcon({ size = 14, className }: { size?: number; className?: string }) {
  return h(BaseSearchIcon, { size, className, fallbackClassName: 'vcs-icon' })
}

/**
 * Attach one delegated body-portaled tooltip to a high-cardinality container
 * (such as a multi-thousand-line diff) without allocating a React `Tooltip`
 * fiber per row.
 */
export function useDelegatedTooltip(
  containerRef: RefObject<HTMLElement | null>,
  attribute = 'data-vcs-tip',
  delayMs = 250,
  enabled = true,
): void {
  baseUseDelegatedTooltip(containerRef, attribute, delayMs, enabled, 'vcs-delegated-tooltip')
}

/** Map a filename to a primitives object's code-highlighting language id, or `undefined` in fallback mode. */
export function languageForPath(path: unknown, primitives?: AtelierPrimitives | null): string | undefined {
  return baseLanguageForPath(path, primitives)
}

/**
 * Host-primitives context, shared primitive types, and hover-only `Tooltip`
 * wrapper isolated from the full UI primitive set (`primitives.ts`) so startup
 * shells (`shell.ts`, `provider.ts`) do not pull form controls, icons, or
 * highlighter hooks into the entry chunk.
 *
 * Written without JSX so the panel harness can load it directly.
 */

import { cloneElement, createContext, createElement as h, useContext } from 'react'
import type { ComponentType, CSSProperties, ReactElement } from 'react'

/** One styled run of highlighted code. */
export interface HighlightSpan {
  text: string
  style: CSSProperties
}

/** Highlight one code text into styled lines, or undefined while the grammar loads. */
export type CodeHighlighter = (code: string) => HighlightSpan[][] | undefined

/** Preferred placement side for a tooltip bubble. */
export type TooltipSide = 'top' | 'bottom' | 'left' | 'right'

/**
 * A host application shortcut that runs one of the panel's commands, as the
 * host presents it, so the panel can name the key beside the control.
 */
export interface ShortcutHint {
  /** Keycap labels in display order, such as `['⌥', '⌘', 'R']` or `['Ctrl', '+', 'Alt', '+', 'R']`. */
  readonly keys: readonly string[]
  /** The `aria-keyshortcuts` value, such as `Alt+Meta+R`. */
  readonly aria?: string | undefined
}

/** Props of the host-backed `Tooltip` primitive. */
export interface PrimitiveTooltipProps {
  /** Tooltip text; omitting or passing an empty string suppresses the bubble unless `shortcutKeys` are given. */
  label?: string | undefined
  /** Optional shortcut keycap labels rendered alongside the text by a host tooltip. */
  shortcutKeys?: readonly string[] | undefined
  /** Preferred placement side (default `'bottom'`). */
  side?: TooltipSide | undefined
  /** Horizontal anchor-edge alignment for `'top'`/`'bottom'` bubbles. */
  align?: 'center' | 'end' | undefined
  /** Hover delay in milliseconds (default `250`); keyboard focus never raises the bubble. */
  delayMs?: number | undefined
  /** Anchor-to-bubble gap in pixels. */
  gap?: number | undefined
  /** Suppress the bubble (e.g. while an anchored menu is open) without remounting the anchor. */
  disabled?: boolean | undefined
  /** Render the bubble under `document.body` to escape clipping containers and stacking contexts (default `true`). */
  portal?: boolean | undefined
  /** Maximum bubble width in pixels. */
  maxWidth?: number | undefined
  /** Show only when the anchor or a descendant overflows horizontally. */
  onlyWhenClipped?: boolean | undefined
  /** Single DOM-ref-accepting anchor element (`forwardRef` primitive or intrinsic HTML element). */
  children?: ReactElement | undefined
}

/**
 * The DSH product icons the panel draws through the host, named as
 * `@deepseek-ai/dsh-client-ui-primitives` exports them. Each one references the
 * host's icon sprite, so a host theme restyles it; `HostIcon` draws a local
 * copy of the same artwork when the host provides none.
 */
export type HostIconName =
  | 'IconSearchOutlineRegular'
  | 'IconLayersOutlineRegular'
  | 'IconCompareSplitOutlineRegular'
  | 'IconWrapLinesOutlineRegular'
  | 'IconEyeOutlineRegular'

/** The primitives a host may provide; each member is optional and checked before use. */
export interface AtelierPrimitives extends Partial<Record<HostIconName, unknown>> {
  Button?: unknown
  Input?: unknown
  SegmentedControl?: unknown
  Checkbox?: unknown
  StateDot?: unknown
  Tooltip?: unknown
  languageForPath?: (path: string) => string | undefined
  useCodeHighlighter?: (language: string | undefined) => CodeHighlighter
}

interface GlobalWithTestPrimitives {
  __ATELIER_TEST_PRIMITIVES__?: AtelierPrimitives
}

/** Active host UI primitives for the enclosing React subtree. */
export const PrimitivesContext = createContext<AtelierPrimitives | null>(null)

/** Read the host's primitives from React Context, letting the test override take precedence. */
export function useAtelierPrimitives(): AtelierPrimitives | null {
  const fromContext = useContext(PrimitivesContext)
  const override = (globalThis as GlobalWithTestPrimitives).__ATELIER_TEST_PRIMITIVES__
  if (override !== undefined) return override
  return fromContext
}

/**
 * Whether a runtime export is a renderable React component.
 * React 18 represents `forwardRef` and `memo` wrappers as `{ $$typeof }` objects.
 */
export function isComponent(value: unknown): boolean {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
}

/** Whether the given primitives object provides a styled `Tooltip` primitive. */
export function hasHostTooltip(primitives?: AtelierPrimitives | null): boolean {
  return isComponent(primitives?.Tooltip)
}

/** Whether the active React subtree provides a styled `Tooltip` primitive. */
export function useHasHostTooltip(): boolean {
  return hasHostTooltip(useAtelierPrimitives())
}

interface HostTooltipProps {
  label: string
  shortcutKeys?: readonly string[] | undefined
  side?: TooltipSide | undefined
  align?: 'center' | 'end' | undefined
  delayMs?: number | undefined
  focusDelayMs?: number | undefined
  gap?: number | undefined
  disabled?: boolean | undefined
  portal?: boolean | undefined
  maxWidth?: number | undefined
  onlyWhenClipped?: boolean | undefined
  children?: ReactElement | undefined
}

/**
 * Focus delay handed to the host `Tooltip`, which arms a timer on every keyboard focus and offers
 * no hover-only switch. Panel tooltips follow the pointer alone, so stepping through rows and
 * toolbars with the keyboard stays quiet; focusable controls carry their names in `aria-label`.
 * Blur, click, pointer entry and unmount cancel the pending show, and this is the longest delay a
 * browser timer accepts without wrapping to an immediate one, so the focus timer never fires.
 */
export const TOOLTIP_FOCUS_DELAY_NEVER_MS = 2 ** 31 - 1

/**
 * Host `Tooltip` with a native HTML `title` fallback; either way the text appears only on hover.
 *
 * When the host provides a `Tooltip` component, the bubble renders via that
 * primitive with no native `title` attribute (preventing duplicate browser
 * tooltips) and keeps the element tree shape stable across `disabled` or
 * empty-label transitions so focus and CSS transitions are preserved. When no
 * host `Tooltip` is provided, the text falls back to a native `title` attribute
 * on `children`.
 */
export function Tooltip({
  label,
  shortcutKeys,
  side = 'bottom',
  align,
  delayMs = 250,
  gap,
  disabled = false,
  portal = true,
  maxWidth,
  onlyWhenClipped,
  children,
}: PrimitiveTooltipProps): ReactElement | null {
  if (children === undefined) return null
  const RuntimeTooltip = useAtelierPrimitives()?.Tooltip
  if (isComponent(RuntimeTooltip)) {
    const Component = RuntimeTooltip as ComponentType<HostTooltipProps>
    const hasContent = (label !== undefined && label !== '') || (shortcutKeys !== undefined && shortcutKeys.length > 0)
    return h(
      Component,
      {
        label: label ?? '',
        shortcutKeys,
        side,
        align,
        delayMs,
        focusDelayMs: TOOLTIP_FOCUS_DELAY_NEVER_MS,
        gap,
        disabled: disabled || !hasContent,
        portal,
        maxWidth,
        onlyWhenClipped,
      },
      children,
    )
  }
  if (!label) return children
  return cloneElement(children as ReactElement<Record<string, unknown>>, { title: label })
}

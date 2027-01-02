/**
 * Host-provided UI primitives with local fallbacks.
 *
 * A host passes its own component and highlighter module through
 * `<AtelierProvider primitives={...}>`, so the panel shares the host's controls,
 * icon sprite, and code highlighter. Every export falls back to a
 * token-styled local implementation when the host provides nothing or a
 * member is missing.
 *
 * Written without JSX so the panel harness can load it directly.
 */

import {
  cloneElement,
  createContext,
  createElement as h,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useRef,
} from 'react'
import type {
  ButtonHTMLAttributes,
  ChangeEvent,
  ComponentType,
  CSSProperties,
  ForwardRefExoticComponent,
  InputHTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  ReactNode,
  RefAttributes,
  RefObject,
} from 'react'

/** Visual family of one button. */
export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'

/** One styled run of highlighted code. */
export interface HighlightSpan {
  text: string
  style: CSSProperties
}

/** Highlight one code text into styled lines, or undefined while the grammar loads. */
export type CodeHighlighter = (code: string) => HighlightSpan[][] | undefined

/** One segment of a segmented control. */
export interface SegmentedControlOption<Value extends string> {
  /** The value the owner receives when this segment is chosen. */
  value: Value
  /** Localized segment text. */
  label: string
  /** Whether the segment refuses selection. */
  disabled?: boolean
  /** Localized hover text, typically why the segment is locked. */
  title?: string
}

/** What one state dot shows. */
export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'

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
 * host's icon sprite, so a host theme restyles it; {@link HostIcon} draws a
 * local copy of the same artwork when the host provides none.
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
function isComponent(value: unknown): boolean {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
}

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }

export interface PrimitiveButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, DataAttributes {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
  className?: string | undefined
  children?: ReactNode
}

/** Host `Button` with a token-styled native `<button>` fallback. */
export const Button = forwardRef<HTMLButtonElement, PrimitiveButtonProps>(function Button(
  { variant = 'ghost', size = 'md', icon, className, children, ...rest },
  ref,
) {
  const RuntimeButton = useAtelierPrimitives()?.Button
  if (isComponent(RuntimeButton)) {
    const Component = RuntimeButton as ForwardRefExoticComponent<PrimitiveButtonProps & RefAttributes<HTMLButtonElement>>
    return h(Component, { ref, variant, size, icon, className, ...rest }, children)
  }
  return h(
    'button',
    {
      ref,
      type: 'button',
      'data-vcs-fallback': '',
      'data-button-variant': variant,
      'data-button-size': size,
      className,
      ...rest,
    },
    icon != null ? h('span', { className: 'vcs-btn-icon' }, icon) : null,
    children,
  )
})

export interface PrimitiveInputProps extends InputHTMLAttributes<HTMLInputElement>, DataAttributes {
  icon?: ReactNode
  className?: string | undefined
}

/** Host `Input` with a token-styled native `<input>` wrapper fallback. */
export const Input = forwardRef<HTMLInputElement, PrimitiveInputProps>(function Input(
  { icon, className, ...rest },
  ref,
) {
  const RuntimeInput = useAtelierPrimitives()?.Input
  if (isComponent(RuntimeInput)) {
    const Component = RuntimeInput as ForwardRefExoticComponent<PrimitiveInputProps & RefAttributes<HTMLInputElement>>
    return h(Component, { ref, icon, className, ...rest })
  }
  return h(
    'span',
    {
      'data-vcs-fallback': '',
      className: className ? `vcs-input-fallback ${className}` : 'vcs-input-fallback',
    },
    icon != null ? h('span', { className: 'vcs-input-icon' }, icon) : null,
    h('input', { ref, ...rest }),
  )
})

export interface PrimitiveSegmentedControlProps<Value extends string> {
  id: string
  value: Value
  options: readonly SegmentedControlOption<Value>[]
  onChange: (next: Value) => void
  label: string
  disabled?: boolean
  className?: string | undefined
}

type WalkKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

function isWalkKey(key: string): key is WalkKey {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown'
    || key === 'Home' || key === 'End'
}

function walkOptions<Value extends string>(
  options: readonly SegmentedControlOption<Value>[],
  from: number,
  key: WalkKey,
): SegmentedControlOption<Value> | undefined {
  const enabled = options.filter(option => option.disabled !== true)
  if (key === 'Home') return enabled[0]
  if (key === 'End') return enabled[enabled.length - 1]
  const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
  const count = options.length
  for (let offset = 1; offset < count; offset += 1) {
    const candidate = options[((from + step * offset) % count + count) % count]
    if (candidate !== undefined && candidate.disabled !== true) return candidate
  }
  return undefined
}

function FallbackSegmentedControl<Value extends string>({
  id, value, options, onChange, label, disabled = false, className,
}: PrimitiveSegmentedControlProps<Value>) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const selected = options.findIndex(option => option.value === value)

  useEffect(() => {
    const root = listRef.current
    if (root === null || typeof document === 'undefined' || !root.contains(document.activeElement)) return
    root.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus()
  }, [value])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!isWalkKey(event.key)) return
    event.preventDefault()
    const target = walkOptions(options, selected, event.key)
    if (target !== undefined && target.value !== value) onChange(target.value)
  }

  return h(
    'div',
    {
      ref: listRef,
      role: 'tablist',
      'aria-label': label,
      'data-vcs-fallback': '',
      className: className ? `vcs-segmented-fallback ${className}` : 'vcs-segmented-fallback',
    },
    h('span', { 'aria-hidden': 'true', className: 'vcs-segmented-indicator' }),
    ...options.map(option => {
      const active = option.value === value
      return h(
        'button',
        {
          key: option.value,
          id: `${id}-${option.value}`,
          type: 'button',
          role: 'tab',
          'aria-selected': active,
          'data-selected': active ? 'true' : undefined,
          'aria-controls': `${id}-${option.value}-panel`,
          tabIndex: active ? 0 : -1,
          disabled: disabled || option.disabled === true,
          title: option.title,
          onClick: () => { if (!active) onChange(option.value) },
          onKeyDown,
        },
        option.label,
      )
    }),
  )
}

/** Host `SegmentedControl` with a WAI-ARIA tablist fallback. */
export function SegmentedControl<Value extends string>(props: PrimitiveSegmentedControlProps<Value>) {
  const RuntimeControl = useAtelierPrimitives()?.SegmentedControl
  if (isComponent(RuntimeControl)) {
    const Component = RuntimeControl as ComponentType<PrimitiveSegmentedControlProps<Value>>
    return h(Component, props)
  }
  return h(FallbackSegmentedControl<Value>, props)
}

export interface PrimitiveCheckboxProps {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  title?: string | undefined
  className?: string | undefined
  modalAutofocus?: boolean
}

/** Host `Checkbox` with a native labeled checkbox fallback. */
export function Checkbox({
  checked, onChange, label, disabled = false, title, className, modalAutofocus = false,
}: PrimitiveCheckboxProps) {
  const RuntimeCheckbox = useAtelierPrimitives()?.Checkbox
  if (isComponent(RuntimeCheckbox)) {
    const Component = RuntimeCheckbox as ComponentType<PrimitiveCheckboxProps>
    return h(Component, { checked, onChange, label, disabled, title, className, modalAutofocus })
  }
  return h(
    'label',
    {
      'data-vcs-fallback': '',
      className: className ? `vcs-dialog-check ${className}` : 'vcs-dialog-check',
      title,
    },
    h('input', {
      type: 'checkbox',
      checked,
      disabled,
      'data-modal-autofocus': modalAutofocus || undefined,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        onChange(Boolean((event.target ?? event.currentTarget)?.checked))
      },
    }),
    h('span', null, label),
  )
}

export interface PrimitiveStateDotProps {
  state: StateDotState
  size?: number | undefined
  className?: string | undefined
  appearance?: 'dot' | 'step'
}

/** Host `StateDot` with a lightweight inline indicator fallback. */
export function StateDot({ state, size, className, appearance = 'dot' }: PrimitiveStateDotProps) {
  const RuntimeDot = useAtelierPrimitives()?.StateDot
  if (isComponent(RuntimeDot)) {
    const Component = RuntimeDot as ComponentType<PrimitiveStateDotProps>
    return h(Component, { state, size, className, appearance })
  }
  const edge = size ?? (state === 'ongoing' ? 14 : 10)
  return h('span', {
    'data-vcs-fallback': '',
    'data-state': state,
    className: className ? `vcs-state-dot-fallback ${className}` : 'vcs-state-dot-fallback',
    style: { width: `${edge}px`, height: `${edge}px` },
    'aria-hidden': 'true',
  })
}

/** Props of {@link HostIcon}. */
export interface HostIconProps {
  name: HostIconName
  /** Rendered height in CSS px. */
  size?: number | undefined
  className?: string | undefined
  /** The local copy of the artwork, drawn when the host provides no such icon. */
  fallback: ReactElement
}

/** The host's product icon `name`, or the local `fallback` when the host draws none. */
export function HostIcon({ name, size = 16, className, fallback }: HostIconProps): ReactElement {
  const RuntimeIcon = useAtelierPrimitives()?.[name]
  if (!isComponent(RuntimeIcon)) return fallback
  return h(RuntimeIcon as ComponentType<{ size?: number; className?: string | undefined }>, { size, className })
}

/** Host search glyph (`IconSearchOutlineRegular`) with a matching 14px SVG fallback. */
export function SearchIcon({ size = 14, className }: { size?: number; className?: string }) {
  return h(HostIcon, {
    name: 'IconSearchOutlineRegular',
    size,
    className,
    fallback: h(
      'svg',
      {
        className: className ? `vcs-icon ${className}` : 'vcs-icon',
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
      },
      h('circle', { cx: '7', cy: '7', r: '4.5', stroke: 'currentColor', strokeWidth: '1.3' }),
      h('path', { d: 'm10.5 10.5 3.2 3.2', stroke: 'currentColor', strokeWidth: '1.3', strokeLinecap: 'round' }),
    ),
  })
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

const DELEGATED_MARGIN = 12
const DELEGATED_GAP = 8

/**
 * Attach one delegated body-portaled tooltip to a high-cardinality container
 * (such as a multi-thousand-line diff) without allocating a React `Tooltip`
 * fiber per row. Active only when the host provides a styled `Tooltip`; in
 * fallback mode elements retain their native `title` attribute instead.
 */
export function useDelegatedTooltip(
  containerRef: RefObject<HTMLElement | null>,
  attribute = 'data-vcs-tip',
  delayMs = 250,
  enabled = true,
): void {
  const active = enabled && useHasHostTooltip()
  useEffect(() => {
    if (!active || typeof document === 'undefined' || typeof window === 'undefined') return undefined
    const container = containerRef.current
    if (container === null || typeof container.addEventListener !== 'function') return undefined

    let anchor: HTMLElement | null = null
    let bubble: HTMLSpanElement | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const cancel = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }

    const hide = () => {
      cancel()
      anchor = null
      if (bubble !== null) {
        bubble.remove()
        bubble = null
      }
    }

    const position = (target: HTMLElement, el: HTMLSpanElement) => {
      const rect = target.getBoundingClientRect()
      const tipRect = el.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      let side: 'top' | 'bottom' = 'top'
      let top = rect.top - DELEGATED_GAP - tipRect.height
      if (top < DELEGATED_MARGIN) {
        side = 'bottom'
        top = rect.bottom + DELEGATED_GAP
      }
      top = Math.max(DELEGATED_MARGIN, Math.min(top, vh - DELEGATED_MARGIN - tipRect.height))
      const rawLeft = rect.left + rect.width / 2 - tipRect.width / 2
      const left = Math.max(DELEGATED_MARGIN, Math.min(rawLeft, vw - DELEGATED_MARGIN - tipRect.width))
      el.dataset.side = side
      el.style.left = `${Math.round(left)}px`
      el.style.top = `${Math.round(top)}px`
      el.style.visibility = 'visible'
    }

    const show = (target: HTMLElement, text: string) => {
      if (!target.isConnected) {
        hide()
        return
      }
      if (bubble === null) {
        bubble = document.createElement('span')
        bubble.className = 'vcs-delegated-tooltip'
        bubble.setAttribute('role', 'tooltip')
        document.body.appendChild(bubble)
      }
      bubble.style.visibility = 'hidden'
      bubble.textContent = text
      position(target, bubble)
    }

    const schedule = (target: HTMLElement, text: string, delay: number) => {
      cancel()
      anchor = target
      if (delay <= 0) {
        show(target, text)
        return
      }
      timer = setTimeout(() => {
        timer = null
        if (anchor === target) show(target, text)
      }, delay)
    }

    const findAnchor = (node: EventTarget | null): HTMLElement | null => {
      if (!(node instanceof Element)) return null
      const match = node.closest(`[${attribute}]`)
      return match instanceof HTMLElement && container.contains(match) ? match : null
    }

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      if (event.pointerType === 'mouse' && typeof window.matchMedia === 'function'
        && !window.matchMedia('(any-hover: hover)').matches) return
      const target = findAnchor(event.target)
      if (target === null) {
        if (anchor !== null) hide()
        return
      }
      if (target === anchor) return
      const text = target.getAttribute(attribute)
      if (!text) {
        hide()
        return
      }
      schedule(target, text, delayMs)
    }

    const onPointerOut = (event: PointerEvent) => {
      if (anchor === null) return
      const next = findAnchor(event.relatedTarget)
      if (next === anchor) return
      hide()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide()
    }

    const onScrollOrResize = () => {
      if (anchor !== null) hide()
    }

    container.addEventListener('pointerover', onPointerOver)
    container.addEventListener('pointerout', onPointerOut)
    container.addEventListener('pointerdown', hide)
    container.addEventListener('click', hide)
    container.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      hide()
      container.removeEventListener('pointerover', onPointerOver)
      container.removeEventListener('pointerout', onPointerOut)
      container.removeEventListener('pointerdown', hide)
      container.removeEventListener('click', hide)
      container.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [active, attribute, containerRef, delayMs])
}

/** Map a filename to a primitives object's code-highlighting language id, or `undefined` in fallback mode. */
export function languageForPath(path: unknown, primitives?: AtelierPrimitives | null): string | undefined {
  if (typeof path !== 'string') return undefined
  const fn = primitives?.languageForPath
  return typeof fn === 'function' ? fn(path) : undefined
}

/** Return a path-to-language mapper bound to the active subtree's primitives. */
export function useLanguageForPath(): (path: unknown) => string | undefined {
  const primitives = useAtelierPrimitives()
  return useCallback((path: unknown) => languageForPath(path, primitives), [primitives])
}

const NOOP_HIGHLIGHTER: CodeHighlighter = () => undefined

/**
 * Bind the host's lazy code highlighter to one language, or degrade cleanly
 * to plain monospace text when primitives are absent.
 */
export function useCodeHighlighter(language: string | undefined): CodeHighlighter {
  const hook = useAtelierPrimitives()?.useCodeHighlighter
  const fallback = useCallback<CodeHighlighter>(() => undefined, [])
  if (typeof hook === 'function') return hook(language)
  return fallback ?? NOOP_HIGHLIGHTER
}

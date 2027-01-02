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
  createElement as h,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
} from 'react'
import type {
  ButtonHTMLAttributes,
  ChangeEvent,
  ComponentType,
  ForwardRefExoticComponent,
  InputHTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  ReactNode,
  RefAttributes,
  RefObject,
} from 'react'
import {
  hasHostTooltip,
  isComponent,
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
  useHasHostTooltip,
}
export type {
  AtelierPrimitives,
  CodeHighlighter,
  HighlightSpan,
  HostIconName,
  PrimitiveTooltipProps,
  ShortcutHint,
  TooltipSide,
}

/** Visual family of one button. */
export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'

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

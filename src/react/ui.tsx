/**
 * Small controls owned by the version control panel.
 *
 * Shared UI atoms (`Button`, `Input`, `SegmentedControl`, `Checkbox`,
 * `StateDot`, `SearchIcon`) delegate to DSH's runtime
 * `@deepseek-ai/dsh-client-ui-primitives` via `./primitives.js` with
 * token-styled local fallbacks; DSH product icons such as `CompareSplitIcon`
 * draw the host's sprite through `HostIcon` the same way. Panel-specific
 * badges, sync controls, and domain icons live here.
 */

import { forwardRef, useEffect, useRef, useState } from 'react'
import type { MouseEventHandler, PointerEvent as ReactPointerEvent, ReactNode, SVGProps } from 'react'
import type { Translate } from './translate.js'
import type { VcsRef } from '../core/protocol.js'
import type { PanelLayout } from './columns.js'
import type { DiffStyle } from '@miorin/workbench-ui/diff'
import { BATCH_MODE_KEYS } from './sync.js'
import type { BatchSyncMode } from './sync.js'

import { formatCount, shortChangeId, shortSha } from './format.js'
import { joinRefs } from './refs.js'
import type { JoinedRef } from './refs.js'
import { anchorMenuPoint, isContextMenuKey } from './keys.js'
import {
  Button as PrimitiveButton,
  HostIcon,
  Tooltip,
  type HostIconName,
  type PrimitiveButtonProps,
  type TooltipSide,
} from './primitives.js'
import { motionAt, PERIOD, REDUCED_PERIOD, segmentEasing, slideFrames, startTurning, stopTurning } from './turning.js'
import type { Motion } from './turning.js'
import { useTokenVar } from './theme.js'

/** Added/deleted counts in the diff colors; zero sides are left out. */
export function LineStat({ added, deleted, locale }: { added: number; deleted: number; locale?: string }) {
  return (
    <>
      {added > 0 ? <span className="vcs-add">+{formatCount(added, locale)}</span> : null}
      {deleted > 0 ? <span className="vcs-del">−{formatCount(deleted, locale)}</span> : null}
    </>
  )
}

/** Shared 16x16 SVG wrapper for panel icons. */
function Icon({ children, className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg className={className ? `vcs-icon ${className}` : 'vcs-icon'} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      {children}
    </svg>
  )
}

/** The added lines in untracked text, shown muted beside the tracked diff totals. */
export function UntrackedStat({ added = 0, t, locale }: { added?: number | null; t: Translate; locale?: string }) {
  if (added === 0) return null
  const formatted = added === null ? '…' : formatCount(added, locale)
  const label = added === null
    ? t('changes.untrackedLinesUnavailable')
    : t('changes.untrackedLines', { count: formatted })
  return (
    <Tooltip label={label} side="top" delayMs={300}>
      <span className="vcs-dim vcs-untracked-stat">
        <span aria-hidden="true">+{formatted}</span>
        <span className="vcs-sr-only">{label}</span>
      </span>
    </Tooltip>
  )
}

/** A text button backed by DSH's `Button` primitive. */
export type ButtonProps = PrimitiveButtonProps

/** A square icon-only button. */
export interface IconButtonProps {
  /** The button's accessible name. */
  label: string
  children?: ReactNode
  onClick?: MouseEventHandler<HTMLButtonElement>
  disabled?: boolean
  tabIndex?: number
  /** Unavailable, but still focusable so its explanation can be read. */
  ariaDisabled?: boolean
  /** Ignore clicks while work runs, keeping focus and full contrast. */
  busy?: boolean
  title?: string
  /** Toggle state, announced as `aria-pressed`. */
  pressed?: boolean
  /** Extra explanation for assistive technology. */
  description?: string
  className?: string
  /** Preferred tooltip placement side (default `'bottom'`). */
  tooltipSide?: TooltipSide
  /** Horizontal alignment for top/bottom tooltips. */
  tooltipAlign?: 'center' | 'end'
  /** Hover delay override for the tooltip. */
  tooltipDelayMs?: number
  /** Suppress the tooltip (for example while a menu anchored to the button is open). */
  tooltipDisabled?: boolean
  /** Maximum tooltip bubble width in pixels. */
  tooltipMaxWidth?: number
  /** Optional shortcut keycap labels displayed alongside the tooltip text. */
  shortcutKeys?: readonly string[]
}

/** The turning state of one icon. */
export interface TurningProps {
  turning: boolean
  /** Angle spacing at rest; 180 for a symmetric pair of arrows. */
  restEvery?: number
  children?: ReactNode
}

/**
 * The reference kind a badge states. `head` is the detached-HEAD marker a log
 * row or the commit header shows beside the other refs.
 */
export type RefKind = VcsRef['kind'] | 'stash'

/** One reference as a badge renders it. */
export interface RefView {
  kind: RefKind
  name: string
  conflict?: boolean
  /** Whether the branch is the checked-out one. */
  current?: boolean
  /** The remote part of a split remote-branch reference. */
  remote?: string
  /** The branch part of a split remote-branch reference. */
  branch?: string
}

/** Pointer position and cancellation hooks handed to a reference action. */
export interface RefActivation {
  readonly clientX: number
  readonly clientY: number
  preventDefault(): void
  stopPropagation(): void
}

/** A badge that opens the shared ref menu instead of the browser's context menu. */
export interface RefBadgeProps {
  reference: RefView
  /** Remote Jujutsu bookmarks offer read-only actions without a split branch name. */
  remoteBookmarks?: boolean
  /** Open the menu from a context menu or keyboard event. */
  onRefContextMenu?: (reference: RefView, event: RefActivation) => void
  /** Open the menu from a click, handing the caller the pointer origin. */
  onRefActivate?: (reference: RefView, point: RefActivation, target: HTMLElement) => void
  /** Preferred tooltip placement side (default `'top'`). */
  tooltipSide?: TooltipSide
  /** What the badge says where the full name would repeat its neighbor. */
  label?: string
}

/** The cancellation hooks an action receives alongside the pointer origin. */
interface RefCancellation {
  preventDefault(): void
  stopPropagation(): void
}

/** The working-copy marker shared by every checked workspace. */
export interface WorkingCopyBadgeProps {
  labels: readonly string[]
  title: string
  /** Preferred tooltip placement side (default `'top'`). */
  tooltipSide?: TooltipSide
  /** Suppress the badge's own tooltip when an outer container already provides it. */
  tooltipDisabled?: boolean
}

/** A text button backed by DSH's `Button` primitive (`outline`/`sm` by default). */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { children, variant = 'outline', size = 'sm', icon, disabled = false, className = '', ...rest },
  ref,
) {
  return (
    <PrimitiveButton
      ref={ref}
      variant={variant}
      size={size}
      icon={icon}
      className={className ? `vcs-button ${className}` : 'vcs-button'}
      disabled={disabled}
      {...rest}
    >
      {children}
    </PrimitiveButton>
  )
})

/**
 * A square icon-only button; `label` is its accessible name. A toggle passes
 * `pressed` so assistive technology hears the choice that is on. A `busy`
 * button ignores clicks while its work runs but keeps focus and full contrast
 * (`aria-disabled` rather than `disabled`).
 */
export function IconButton({
  label,
  children,
  onClick,
  disabled = false,
  tabIndex,
  ariaDisabled = false,
  busy = false,
  title,
  pressed,
  description,
  className = '',
  tooltipSide = 'bottom',
  tooltipAlign,
  tooltipDelayMs,
  tooltipDisabled = false,
  tooltipMaxWidth,
  shortcutKeys,
}: IconButtonProps) {
  return (
    <Tooltip
      label={title ?? label}
      shortcutKeys={shortcutKeys}
      side={tooltipSide}
      align={tooltipAlign}
      delayMs={tooltipDelayMs}
      disabled={tooltipDisabled}
      maxWidth={tooltipMaxWidth}
    >
      <button
        type="button"
        className={`vcs-icon-button ${className}`.trim()}
        aria-label={label}
        tabIndex={tabIndex}
        aria-pressed={pressed}
        aria-description={description}
        aria-busy={busy ? 'true' : undefined}
        aria-disabled={busy || ariaDisabled ? 'true' : undefined}
        onClick={busy || ariaDisabled ? undefined : onClick}
        disabled={disabled}
      >
        {children}
      </button>
    </Tooltip>
  )
}

/** Whether the system asks for reduced motion. */
function reducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Milliseconds per turn, slower when the system asks for reduced motion. */
function turnPeriod(): number {
  return reducedMotion() ? REDUCED_PERIOD : PERIOD
}

/** One rotation keyframe. */
function rotation(angle: number): { transform: string } {
  return { transform: `rotate(${angle}deg)` }
}

/** Play a motion from `start` on the element's timeline. */
function playMotion(element: HTMLSpanElement, motion: Motion, start: number): Animation[] {
  const animations: Animation[] = []
  if (motion.kind === 'gliding') {
    const { glide } = motion
    animations.push(element.animate([rotation(glide.from), rotation(glide.to)], {
      duration: glide.duration,
      easing: segmentEasing(glide),
    }))
  } else {
    const { spinUp, period } = motion
    animations.push(element.animate([rotation(spinUp.from), rotation(spinUp.to)], {
      duration: spinUp.duration,
      easing: segmentEasing(spinUp),
      fill: 'forwards',
    }))
    // Starts where the spin-up ends; created later, so it wins from then on.
    animations.push(element.animate([rotation(spinUp.to), rotation(spinUp.to + 360)], {
      duration: period,
      delay: spinUp.duration,
      iterations: Infinity,
    }))
  }
  // Both clocks read the same timeline, so the motion picks up exactly where
  // the previous one was in the last painted frame.
  for (const animation of animations) animation.startTime = start
  return animations
}

/** The motion on screen: its stretches, start time, and running animations. */
interface PlayingMotion {
  motion: Motion
  start: number
  animations: Animation[]
}

/**
 * Wrap an icon that turns while `turning` is true. It speeds up from rest
 * and, when the work ends, glides on to the next angle where it looks as it
 * does at rest; `restEvery` is that angle's spacing, 180 for a symmetric pair
 * of arrows. See `turning.js`.
 */
export function Turning({ turning, restEvery = 360, children }: TurningProps) {
  const elementRef = useRef<HTMLSpanElement | null>(null)
  const playingRef = useRef<PlayingMotion | null>(null)

  useEffect(() => {
    const element = elementRef.current
    if (element === null || typeof element.animate !== 'function') return
    const timeline = element.ownerDocument?.timeline
    const now = typeof timeline?.currentTime === 'number' ? timeline.currentTime : performance.now()
    const playing = playingRef.current
    const state = playing === null ? { angle: 0, speed: 0 } : motionAt(playing.motion, now - playing.start)
    const motion = turning ? startTurning(state, turnPeriod()) : stopTurning(state, restEvery)
    if (playing !== null) for (const animation of playing.animations) animation.cancel()
    playingRef.current = motion === null ? null : { motion, start: now, animations: playMotion(element, motion, now) }
  }, [turning, restEvery])

  useEffect(() => () => {
    const playing = playingRef.current
    if (playing !== null) for (const animation of playing.animations) animation.cancel()
    playingRef.current = null
  }, [])

  return <span ref={elementRef} className="vcs-turning">{children}</span>
}

/**
 * Wrap an icon whose arrow (`.vcs-glyph-arrow`) slides along `direction`
 * while `moving` is true. When the work ends the arrow finishes the stroke
 * under way and stops at rest instead of snapping back; with reduced motion
 * it stays still and the header's progress line marks the work.
 */
export function Sliding({ moving, direction, children }: { moving: boolean, direction: 'up' | 'down', children: ReactNode }) {
  const elementRef = useRef<HTMLSpanElement | null>(null)
  const playingRef = useRef<Animation | null>(null)

  useEffect(() => {
    const arrow = elementRef.current?.querySelector<SVGGElement>('.vcs-glyph-arrow')
    const playing = playingRef.current
    if (!moving) {
      if (playing === null) return
      const iteration = playing.effect?.getComputedTiming().currentIteration
      playing.effect?.updateTiming({ iterations: (typeof iteration === 'number' ? iteration : 0) + 1 })
      return
    }
    if (playing !== null) {
      playing.effect?.updateTiming({ iterations: Infinity })
      return
    }
    if (arrow == null || typeof arrow.animate !== 'function' || reducedMotion()) return
    const animation = arrow.animate(slideFrames(direction).map(frame => ({ ...frame })), { duration: PERIOD, easing: 'ease-in-out', iterations: Infinity })
    animation.onfinish = () => { if (playingRef.current === animation) playingRef.current = null }
    playingRef.current = animation
  }, [moving, direction])

  useEffect(() => () => {
    playingRef.current?.cancel()
    playingRef.current = null
  }, [])

  return <span ref={elementRef} className="vcs-turning">{children}</span>
}

/** The still icon of one batch sync mode, as its menu item shows it. */
export function BatchModeIcon({ mode }: { mode: BatchSyncMode }) {
  switch (mode) {
    case 'sync': return <SyncIcon />
    case 'fetch': return <FetchIcon />
    case 'pull': return <PullIcon />
    case 'push': return <PushIcon />
  }
}

/** The batch sync's glyph for its left-click mode, in motion while the batch runs. */
export function ModeGlyph({ mode, working }: { mode: BatchSyncMode, working: boolean }) {
  switch (mode) {
    case 'sync': return <Turning turning={working} restEvery={180}><SyncIcon /></Turning>
    case 'fetch': return <Sliding moving={working} direction="down"><FetchIcon /></Sliding>
    case 'pull': return <Sliding moving={working} direction="down"><PullIcon /></Sliding>
    case 'push': return <Sliding moving={working} direction="up"><PushIcon /></Sliding>
  }
}

/**
 * One ref badge; kind decides its color. The branch HEAD points to takes the
 * HEAD color and reads as git's `HEAD -> name`, so one badge carries both.
 * A branch, remote-branch, or tag badge that receives `onRefContextMenu` is
 * an actions target: it opens the shared menu instead of the browser's context
 * menu. Git remote actions require the split remote and branch names.
 * The prop is `reference`, not `ref`: this client runs on React 18, where
 * `ref` is reserved and never reaches a function component's props.
 */
export function RefBadge({ reference, remoteBookmarks, onRefContextMenu, onRefActivate, tooltipSide = 'top', label }: RefBadgeProps) {
  const current = reference.current === true
  const remote = reference.kind === 'remote' && (remoteBookmarks
    || (typeof reference.remote === 'string' && typeof reference.branch === 'string'))
  const actionableKind = reference.kind === 'branch' || reference.kind === 'bookmark' || reference.kind === 'tag' || reference.kind === 'stash' || remote
  const interactive = actionableKind && typeof onRefActivate === 'function'
  const contextOnly = actionableKind && !interactive && typeof onRefContextMenu === 'function'
  const title = current ? `HEAD -> ${reference.name}` : reference.name
  const tone = current ? 'head' : reference.kind
  const dataKind = reference.kind === 'stash' ? 'stash' : undefined

  if (interactive) {
    const openFrom = (target: HTMLElement, event: RefCancellation) => {
      onRefActivate(reference, {
        ...anchorMenuPoint(target),
        preventDefault() { event?.preventDefault?.() },
        stopPropagation() { event?.stopPropagation?.() },
      }, target)
    }
    return (
      <Tooltip label={title} side={tooltipSide} delayMs={300} maxWidth={320}>
        <button
          type="button"
          className={`vcs-ref vcs-ref-button vcs-ref-${tone}`}
          data-kind={dataKind}
          aria-label={label === undefined ? undefined : reference.name}
          aria-haspopup="menu"
          data-ref-actions="true"
          onClick={event => { openFrom(event.currentTarget, event) }}
          onContextMenu={event => { onRefActivate(reference, event, event.currentTarget) }}
          onKeyDown={event => {
            // The timeline around an open row's badge would take these keys for the row.
            if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
            if (!isContextMenuKey(event)) return
            openFrom(event.currentTarget, event)
          }}
        >
          {label ?? reference.name}
        </button>
      </Tooltip>
    )
  }

  return (
    <Tooltip label={title} side={tooltipSide} delayMs={350} maxWidth={320}>
      <span
        className={`vcs-ref vcs-ref-${tone}`}
        data-kind={dataKind}
        data-ref-actions={contextOnly ? 'true' : undefined}
        onContextMenu={contextOnly
          ? event => { onRefContextMenu(reference, event) }
          : undefined}
      >
        {label ?? reference.name}
      </span>
    </Tooltip>
  )
}

/** A separate button keeps the timeline row itself a single navigation stop. */
export function ChangeActionsButton({ label, open, tabIndex }: {
  label: string
  open: (point: { clientX: number; clientY: number }, element: HTMLButtonElement) => void
  tabIndex?: number
}) {
  return (
    <Tooltip label={label} side="bottom" delayMs={300}>
      <button type="button" className="vcs-icon-button vcs-change-actions" aria-label={label} aria-haspopup="menu" tabIndex={tabIndex}
        onClick={event => open(anchorMenuPoint(event.currentTarget), event.currentTarget)}
        onContextMenu={event => { event.preventDefault(); open(event, event.currentTarget) }}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
          if (!isContextMenuKey(event)) return
          event.preventDefault()
          open(anchorMenuPoint(event.currentTarget), event.currentTarget)
        }}>
        <MoreIcon />
      </button>
    </Tooltip>
  )
}

/** A revision's short id that copies the full one. */
export function CopyIdButton({ kind, id, tabIndex, t }: { kind: 'commit' | 'change'; id: string; tabIndex?: number; t: Translate }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return undefined
    const timer = setTimeout(() => { setCopied(false) }, 1600)
    return () => { clearTimeout(timer) }
  }, [copied])
  const label = t(kind === 'change' ? 'commit.copyChangeId' : 'commit.copySha')
  return (
    <Tooltip label={copied ? t('status.copied') : label} side="bottom" delayMs={250}>
      <button type="button" className="vcs-copy-id" aria-label={label} tabIndex={tabIndex}
        onClick={event => {
          event.stopPropagation()
          if (navigator.clipboard?.writeText === undefined) return
          navigator.clipboard.writeText(id).then(() => { setCopied(true) }).catch(() => { setCopied(false) })
        }}
        onDoubleClick={event => { event.stopPropagation() }}>
        <code>{kind === 'change' ? shortChangeId(id) : shortSha(id)}</code>
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
    </Tooltip>
  )
}

/** One branch as a badge that its remotes continue; every part keeps its own menu. */
export function JoinedRefBadge({ joined: { reference, remotes }, ...badge }: { joined: JoinedRef } & Omit<RefBadgeProps, 'reference' | 'label'>) {
  const own = <RefBadge reference={reference} {...badge} />
  if (remotes.length === 0) return own
  return (
    <span className="vcs-ref-group">
      {own}
      {remotes.map(({ reference: copy, remote }) => <RefBadge key={copy.name} reference={copy} label={remote} {...badge} />)}
    </span>
  )
}

/** Bounded ref badge row with a `+N` overflow indicator. */
export function RefBadgeList({
  refs, limit, separator = ', ', t, ...badge
}: {
  refs: readonly RefView[]
  limit: number
  separator?: string
  t: Translate
} & Omit<RefBadgeProps, 'reference' | 'label'>) {
  const joined = joinRefs(refs)
  return (
    <>
      {joined.slice(0, limit).map(entry => (
        <JoinedRefBadge key={`${entry.reference.kind}:${entry.reference.name}`} joined={entry} {...badge} />
      ))}
      {joined.length > limit ? (
        <Tooltip
          label={t('timeline.moreRefs', { refs: joined.slice(limit).map(({ reference }) => reference.name).join(separator) })}
          side="top"
          delayMs={250}
          maxWidth={320}
        >
          <span className="vcs-ref vcs-ref-more">
            +{joined.length - limit}
          </span>
        </Tooltip>
      ) : null}
    </>
  )
}

/** Vertical drag and keyboard divider between adjacent panel columns. */
export function PaneResizer({
  className, label, value, min, max, onResize, stopKeyPropagation = false,
}: {
  className: string
  label: string
  value: number
  min: number
  max: number
  onResize: (width: number) => void
  stopKeyPropagation?: boolean
}) {
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ x: number; width: number } | null>(null)
  const clamp = (next: number) => Math.min(max, Math.max(min, Math.round(next)))
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // A synthetic or already-released pointer simply skips capture.
    }
    dragRef.current = { x: event.clientX, width: value }
    setDragging(true)
  }
  const stopResize = (): void => {
    dragRef.current = null
    setDragging(false)
  }
  return (
    <div
      className={className}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      data-dragging={dragging ? '' : undefined}
      tabIndex={0}
      onPointerDown={startResize}
      onPointerMove={event => {
        if (dragRef.current !== null) onResize(clamp(dragRef.current.width + event.clientX - dragRef.current.x))
      }}
      onPointerUp={stopResize}
      onPointerCancel={stopResize}
      onLostPointerCapture={stopResize}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        if (stopKeyPropagation) event.stopPropagation()
        onResize(clamp(value + (event.key === 'ArrowLeft' ? -16 : 16)))
      }}
    />
  )
}

/** A working-copy commit may be shared by more than one checked workspace. */
export function WorkingCopyBadge({ labels, title, tooltipSide = 'top', tooltipDisabled = false }: WorkingCopyBadgeProps) {
  if (labels.length === 0) return null
  return (
    <Tooltip label={`${title}: ${labels.join(', ')}`} side={tooltipSide} delayMs={300} disabled={tooltipDisabled}>
      <span className="vcs-working-badge">
        <span className="vcs-working-badge-label">{labels[0]}</span>
        {labels.length > 1 ? <span>+{labels.length - 1}</span> : null}
      </span>
    </Tooltip>
  )
}

/** Git branch glyph. */
export function BranchIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <circle cx="4.5" cy="4" r="1.8" />
      <circle cx="4.5" cy="12" r="1.8" />
      <circle cx="11.5" cy="6" r="1.8" />
      <path d="M4.5 5.8v4.4M11.5 7.8c0 2-2 2.4-4.2 3.2" strokeLinecap="round" />
    </Icon>
  )
}

/** A clock with a backward arrow for the repository's operation history. */
export function HistoryIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <path d="M2.2 6A6 6 0 1 1 2.6 11M2 2.8V6h3.2M8 4.8V8l2.2 1.5" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Refresh arrow. */
export function RefreshIcon() {
  return (
    <Icon>
      <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.6v2.8h-2.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Two arrows chasing each other: the branch and its upstream trading commits. */
export function SyncIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 8a5 5 0 0 1 9.33-2.5M12.6 2.7v2.9H9.7" />
      <path d="M13 8a5 5 0 0 1-9.33 2.5M3.4 13.3v-2.9h2.9" />
    </Icon>
  )
}

/** A cloud and an arrow down out of it: remote-tracking refs catch up, nothing local moves. */
export function FetchIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 10.5H4.3a2.55 2.55 0 0 1-.26-5.09A3.8 3.8 0 0 1 11.3 4.6a2.95 2.95 0 0 1 .4 5.9H11" />
      <g className="vcs-glyph-arrow">
        <path d="M8 7v7M5.9 11.9 8 14l2.1-2.1" />
      </g>
    </Icon>
  )
}

/** An arrow coming down onto a line: the branch takes its upstream's commits. */
export function PullIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <g className="vcs-glyph-arrow">
        <path d="M8 2v8.2M4.9 7.3 8 10.4l3.1-3.1" />
      </g>
      <path d="M3 13.5h10" />
    </Icon>
  )
}

/** An arrow leaving a line upward: the branch's commits go to its upstream. */
export function PushIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <g className="vcs-glyph-arrow">
        <path d="M8 11.5V3.3M4.9 6.4 8 3.3l3.1 3.1" />
      </g>
      <path d="M3 13.5h10" />
    </Icon>
  )
}

/** A pulse line: the repositories with recent local work. */
export function ActivityIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1.8 8.5h2.6l1.7-4.6 3.4 8.4 1.8-3.8h2.9" />
    </Icon>
  )
}

/** A one-way arrow: the repositories whose sync only pushes or only pulls. */
export function OneWayIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.2 8h11M10.2 5l3 3-3 3" />
    </Icon>
  )
}

/** Ahead/behind counts as two small arrows; zero sides are left out. */
export function AheadBehind({ ahead, behind }: { ahead: number; behind: number }) {
  return (
    <>
      {ahead > 0 ? <span className="vcs-ahead"><Arrow up />{ahead}</span> : null}
      {behind > 0 ? <span className="vcs-behind"><Arrow />{behind}</span> : null}
    </>
  )
}

/** A sync control for either a branch or the overview's entire repository list. */
export type SyncButtonProps = ({ all?: false; upstream: string | null } | { all: true; mode: BatchSyncMode }) & {
  ahead: number
  behind: number
  /** The sync or remote transfer and any refresh it starts are running. */
  syncing: boolean
  /** Localized active-operation label while `syncing` is true. */
  busyLabel?: string
  /** Localized reason another write keeps the sync from starting now. */
  blocked?: string
  onSync: () => void
  /** Open the sync context menu on right-click or `Shift+F10` / `ContextMenu`. */
  onMenu?: (point: { readonly clientX: number; readonly clientY: number }, element: HTMLElement) => void
  className?: string
  tabIndex?: number
  t: Translate
  locale?: string
  tooltipSide?: TooltipSide
  tooltipAlign?: 'center' | 'end'
}

/**
 * The sync control: icon plus the counts it would settle. The header,
 * overview rows, and tiled column headers share it.
 *
 * It stays focusable while unavailable or running (`aria-disabled` rather
 * than `disabled`), so keyboard focus is not dropped mid-sync, the reason
 * it is unavailable remains readable, and right-click / `Shift+F10` can open
 * its context menu for fetch, pull, pull-rebase, or push.
 */
export function SyncButton(props: SyncButtonProps) {
  const {
    ahead, behind, syncing, busyLabel, blocked, onSync, onMenu, className, tabIndex, t, locale,
    tooltipSide = 'bottom', tooltipAlign,
  } = props
  const available = props.all || props.upstream !== null
  const counts = { ahead: formatCount(ahead, locale), behind: formatCount(behind, locale) }
  const label = props.all ? t(BATCH_MODE_KEYS[props.mode].button, counts) : props.upstream === null ? t('top.syncNoUpstream')
    : t('top.syncLabel', { upstream: props.upstream, ...counts })
  const inert = syncing || !available || blocked !== undefined
  const hint = props.all ? t('all.modeHint') : t('top.syncHint')
  const title = syncing
    ? (busyLabel ?? t('top.syncing'))
    : blocked ?? (available ? `${label}\n${hint}` : onMenu !== undefined ? `${label}\n${t('top.syncMenuHint')}` : label)
  return (
    <Tooltip label={title} side={tooltipSide} align={tooltipAlign} delayMs={250} maxWidth={360}>
      <button
        type="button"
        className={className === undefined ? 'vcs-sync' : `vcs-sync ${className}`}
        data-mode={props.all ? props.mode : undefined}
        tabIndex={tabIndex}
        aria-label={label}
        aria-disabled={inert ? 'true' : undefined}
        aria-busy={syncing ? 'true' : undefined}
        aria-description={syncing ? undefined : blocked ?? (!available && onMenu !== undefined ? t('top.syncMenuHint') : undefined)}
        onClick={() => { if (!inert) onSync() }}
        onContextMenu={onMenu === undefined ? undefined : event => {
          event.preventDefault()
          event.stopPropagation()
          onMenu(event, event.currentTarget)
        }}
        onKeyDown={onMenu === undefined ? undefined : event => {
          if (!isContextMenuKey(event)) return
          event.preventDefault()
          event.stopPropagation()
          onMenu(anchorMenuPoint(event.currentTarget), event.currentTarget)
        }}
      >
        {/* The icon itself moves while the sync runs; the bar under the header announces it. */}
        {props.all ? <ModeGlyph mode={props.mode} working={syncing} />
          : <Turning turning={syncing} restEvery={180}><SyncIcon /></Turning>}
        <AheadBehind ahead={ahead} behind={behind} />
      </button>
    </Tooltip>
  )
}

/** Chevron pointing right (collapsed) or down (expanded). */
export function Chevron({ open }: { open?: boolean }) {
  return (
    <svg className="vcs-chevron" viewBox="0 0 12 12" aria-hidden="true" data-open={open ? 'true' : undefined}>
      <path d="M4 2.5 8 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Outward chevrons for expanded diffs, inward chevrons for the folded list. */
export function FoldIcon({ expanded }: { expanded?: boolean }) {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      {!expanded ? (
        <>
          <path d="M4.5 2.5 8 6l3.5-3.5" />
          <path d="M4.5 13.5 8 10l3.5 3.5" />
          <path d="M3 8h10" />
        </>
      ) : (
        <>
          <path d="M4.5 6 8 2.5 11.5 6" />
          <path d="M4.5 10 8 13.5 11.5 10" />
        </>
      )}
    </Icon>
  )
}

/** Copy glyph. */
export function CopyIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <rect x="6" y="6" width="7" height="8" rx="1.4" />
      <path d="M10 6V4.4A1.4 1.4 0 0 0 8.6 3H4.4A1.4 1.4 0 0 0 3 4.4v6.2A1.4 1.4 0 0 0 4.4 12H6" />
    </Icon>
  )
}

/** A page of text lines: the whole file. */
export function WholeFileIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.1" strokeLinecap="round">
      <rect x="2.5" y="1.5" width="11" height="13" rx="1.5" />
      <path d="M5 4.5h6M5 7h6M5 9.5h6M5 12h4" />
    </Icon>
  )
}

/** A person: the pictures of commit authors. */
export function AuthorIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.1" strokeLinecap="round">
      <circle cx="8" cy="5.4" r="2.6" />
      <path d="M2.9 13.4c.6-2.5 2.6-3.9 5.1-3.9s4.5 1.4 5.1 3.9" />
    </Icon>
  )
}

/** A paintbrush: how the reading is rendered, gathered in one menu. */
export function RenderIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.5 13.5c2.2 0 2.7-.8 3-2 .3-1.3 1.2-2 2.3-2l1.1 1.1c0 1.6-1 3.4-4.2 3.1" />
      <path d="M7.8 9.5l1.1 1.1 4.9-6.3a.9.9 0 0 0-1.3-1.3z" />
    </Icon>
  )
}

/** A DSH product icon from the host's sprite, or the local copy of its artwork in a panel icon. */
function HostGlyph({ name, children }: { name: HostIconName; children: ReactNode }) {
  return <HostIcon name={name} className="vcs-icon" fallback={<Icon>{children}</Icon>} />
}

/**
 * Stacked layers: the staged and unstaged changes of a working tree read as
 * one list, from DSH's `layers-outline` icon (symbol
 * `dsw-icon-layers-outline-regular`, read from the DSH 0.3.0-rc.4 web client).
 */
export function StagingLayersIcon() {
  return (
    <HostGlyph name="IconLayersOutlineRegular">
      <g stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8.481371 2.304371a1.159971 1.159971 0 0 0-.962742 0L2.547971 4.566371a.580029 .580029 0 0 0 0 1.0614l4.9764 2.267829a1.159971 1.159971 0 0 0 .962829 0l4.9764-2.262a.580029 .580029 0 0 0 0-1.0614Z" />
        <path d="M2.199971 8a.580029 .580029 0 0 0 .336429 .527829l4.987971 2.267742a1.159971 1.159971 0 0 0 .957 0l4.9764-2.262A.580029 .580029 0 0 0 13.800029 8" />
        <path d="M2.199971 10.899971a.580029 .580029 0 0 0 .336429 .527829l4.987971 2.267829a1.159971 1.159971 0 0 0 .957 0l4.9764-2.262A.580029 .580029 0 0 0 13.800029 10.899971" />
      </g>
    </HostGlyph>
  )
}

/**
 * Two columns side by side, from DSH's `compare-split-outline` icon (symbol
 * `dsw-icon-compare-split-outline-regular`, read from the DSH 0.3.0-rc.4 web client).
 */
export function CompareSplitIcon() {
  return (
    <HostGlyph name="IconCompareSplitOutlineRegular">
      <g stroke="currentColor">
        <path d="M6 1.5H2.5C1.94772 1.5 1.5 1.94772 1.5 2.5V13.5C1.5 14.0523 1.94772 14.5 2.5 14.5H6C6.55228 14.5 7 14.0523 7 13.5V2.5C7 1.94772 6.55228 1.5 6 1.5Z" />
        <path d="M13.5 1.5H10C9.44772 1.5 9 1.94772 9 2.5V13.5C9 14.0523 9.44772 14.5 10 14.5H13.5C14.0523 14.5 14.5 14.0523 14.5 13.5V2.5C14.5 1.94772 14.0523 1.5 13.5 1.5Z" />
      </g>
    </HostGlyph>
  )
}

/**
 * Lines whose long one turns back under itself, from DSH's `wrap-lines-outline`
 * icon (symbol `dsw-icon-wrap-lines-outline-regular`, read from the DSH 0.3.0-rc.4 web client).
 */
export function WrapLinesIcon() {
  return (
    <HostGlyph name="IconWrapLinesOutlineRegular">
      <g stroke="currentColor">
        <path d="M2.3457 3.19299H13.6541" />
        <path d="M2.3457 7.46497H9.19332" />
        <path d="M2.3457 11.7369H6.4849" />
        <path d="M9.1936 7.46497H11.5183C12.6981 7.46497 13.6544 8.42132 13.6544 9.60103C13.6544 10.7808 12.6981 11.7371 11.5183 11.7371H9.1936" />
        <path d="M10.9505 9.7677L9.12262 11.5956C9.04452 11.6737 9.04452 11.8003 9.12262 11.8784L10.9505 13.7063" />
      </g>
    </HostGlyph>
  )
}

/** An eye for showing what is hidden, drawn by the host as its `eye-outline` icon. */
export function ShowHiddenIcon() {
  return (
    <HostGlyph name="IconEyeOutlineRegular">
      <g stroke="currentColor" strokeLinejoin="round">
        <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
        <circle cx="8" cy="8" r="2" />
      </g>
    </HostGlyph>
  )
}

/** A page with a plus: create a file. */
export function NewFileIcon() {
  return (
    <Icon stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 1.5H4A1.5 1.5 0 0 0 2.5 3v10A1.5 1.5 0 0 0 4 14.5h8a1.5 1.5 0 0 0 1.5-1.5V6L9 1.5ZM9 1.5V6h4.5M8 8v4M6 10h4" />
    </Icon>
  )
}

/** A folder with a plus: create a folder. */
export function NewFolderIcon() {
  return (
    <Icon stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1.5 12V4A1.5 1.5 0 0 1 3 2.5h3L7.5 4.5H13A1.5 1.5 0 0 1 14.5 6v6a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12ZM8 7v4M6 9h4" />
    </Icon>
  )
}

/** A rewritten line: two full lines, one line with the change inside it, or one of each. */
export function RewrittenLinesIcon({ style }: { style: DiffStyle }) {
  const inline = (y: number) => (
    <>
      <path d={`M2.5 ${y}h2M11.5 ${y}h2`} stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
      <rect x="6" y={y - 1.25} width="4" height="2.5" rx="0.6" fill="currentColor" />
    </>
  )
  const lines = (first: number, second: number) => (
    <path d={`M2.5 ${first}h11M2.5 ${second}h11`} stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
  )
  return (
    <Icon>
      {style === 'inline' ? inline(8) : style === 'lines' ? lines(6, 10) : <>{inline(4)}{lines(8.5, 12)}</>}
    </Icon>
  )
}

/** The view with the cursor bar held inside it while the reading scrolls. */
export function CursorInViewIcon() {
  return (
    <Icon>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" stroke="currentColor" />
      <rect x="5" y="7" width="6" height="2" rx="0.6" fill="currentColor" />
    </Icon>
  )
}

/** A bound book: one repository, beside its name. */
export function RepositoryIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12.8 2v12H4.8a1.6 1.6 0 0 1-1.6-1.6V3.6A1.6 1.6 0 0 1 4.8 2z" />
      <path d="M3.2 12.4a1.6 1.6 0 0 1 1.6-1.6h8" />
    </Icon>
  )
}

/** Stacked repositories: the overview's aggregate row, and the title of the history it opens. */
export function AllRepositoriesIcon() {
  const tv = useTokenVar()
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <rect x="5.5" y="2" width="8.5" height="7.5" rx="1.4" />
      <rect x="3.8" y="4.2" width="8.5" height="7.5" rx="1.4" fill={tv('alias-bg-base')} />
      <rect x="2" y="6.5" width="8.5" height="7.5" rx="1.4" fill={tv('alias-bg-base')} />
    </Icon>
  )
}

/** Open the same entry in the repository's timeline. */
export function OpenRepositoryIcon() {
  return (
    <Icon>
      <path d="M4 12 12 4m-5 0h5v5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Diagonal arrow of a cross-view jump: up-left (`↖`) to a wider view, or down-right (`↘`) to a narrower one. */
export function DiagonalArrowIcon({ direction }: { direction: 'up-left' | 'down-right' }) {
  return (
    <Icon>
      <path
        d={direction === 'up-left' ? 'M11.5 11.5 4.5 4.5M9.5 4.5h-5v5' : 'M4.5 4.5 11.5 11.5M6.5 11.5h5v-5'}
        stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"
      />
    </Icon>
  )
}

/** A read-only scope. */
export function LockIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.4" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </Icon>
  )
}

/**
 * A frame drawn as the columns a layout shows: Repositories beside History,
 * History alone, or the repository tiles across the whole frame. The layout
 * button wears the current one.
 */
export function LayoutIcon({ layout }: { layout: PanelLayout }) {
  return (
    <Icon stroke="currentColor" strokeWidth="1.1">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.6" />
      {layout === 'repos' ? <path d="M6.5 2.5v11" />
        : layout === 'tiles' ? <path d="M4.4 5v6M6.8 5v6M9.2 5v6M11.6 5v6" strokeLinecap="round" />
          : null}
    </Icon>
  )
}

/**
 * Gear for the repository settings action, from DSH's `settings-outline`
 * icon (`@deepseek-ai/dsh-client-ui-primitives` 0.2.2-rc.5, symbol
 * `dsw-icon-settings-outline-regular`).
 */
export function SettingsIcon() {
  return (
    <Icon stroke="currentColor">
      <path d="M8 9.75012C8.9665 9.75012 9.75 8.96662 9.75 8.00012C9.75 7.03362 8.9665 6.25012 8 6.25012C7.0335 6.25012 6.25 7.03362 6.25 8.00012C6.25 8.96662 7.0335 9.75012 8 9.75012Z" />
      <path
        d="M13.0107 7.79377C12.9505 7.89401 12.9205 7.94413 12.9205 7.99951C12.9205 8.0549 12.9505 8.10502 13.0106 8.20528L13.9849 9.83006C14.045 9.93029 14.0751 9.9804 14.0751 10.0358C14.0751 10.0911 14.045 10.1413 13.9849 10.2415L13.0037 11.8777C12.9468 11.9726 12.9184 12.0201 12.8725 12.0461C12.8267 12.072 12.7713 12.072 12.6607 12.072H10.6704C10.5598 12.072 10.5045 12.072 10.4586 12.098C10.4128 12.1239 10.3843 12.1714 10.3274 12.2662L9.33825 13.9142C9.28133 14.009 9.25287 14.0564 9.20703 14.0823C9.16118 14.1083 9.10588 14.1083 8.99529 14.1083H7.00486C6.89426 14.1083 6.83896 14.1083 6.79312 14.0823C6.74727 14.0564 6.71881 14.009 6.6619 13.9142L5.67273 12.2662C5.61581 12.1714 5.58735 12.1239 5.54151 12.098C5.49566 12.072 5.44036 12.072 5.32977 12.072H3.33945C3.2288 12.072 3.17347 12.072 3.12761 12.0461C3.08176 12.0201 3.0533 11.9726 2.9964 11.8777L2.0152 10.2415C1.9551 10.1413 1.92505 10.0911 1.92505 10.0358C1.92505 9.9804 1.9551 9.93029 2.0152 9.83006L2.98951 8.20528C3.04963 8.10502 3.07969 8.0549 3.07969 7.99951C3.07968 7.94413 3.04961 7.89401 2.98946 7.79377L2.01529 6.17011C1.95514 6.06987 1.92507 6.01975 1.92507 5.96437C1.92506 5.90899 1.95512 5.85886 2.01524 5.7586L2.9964 4.1224C3.0533 4.0275 3.08176 3.98005 3.12761 3.95408C3.17347 3.92811 3.2288 3.92811 3.33945 3.92811H5.32977C5.44036 3.92811 5.49566 3.92811 5.54151 3.90216C5.58735 3.87621 5.61581 3.82879 5.67273 3.73397L6.6619 2.08599C6.71881 1.99116 6.74727 1.94375 6.79312 1.9178C6.83896 1.89185 6.89426 1.89185 7.00486 1.89185H8.99529C9.10588 1.89185 9.16118 1.89185 9.20703 1.9178C9.25287 1.94375 9.28133 1.99116 9.33825 2.08599L10.3274 3.73397C10.3843 3.82879 10.4128 3.87621 10.4586 3.90216C10.5045 3.92811 10.5598 3.92811 10.6704 3.92811H12.6607C12.7713 3.92811 12.8267 3.92811 12.8725 3.95408C12.9184 3.98005 12.9468 4.0275 13.0037 4.1224L13.9849 5.7586C14.045 5.85886 14.0751 5.90899 14.0751 5.96437C14.0751 6.01975 14.045 6.06987 13.9849 6.17011L13.0107 7.79377Z"
        strokeMiterlimit="10"
      />
    </Icon>
  )
}

/**
 * Plus for a create action, from DSH's `plus-outline` icon
 * (`@deepseek-ai/dsh-client-ui-primitives` 0.2.2-rc.5, symbol `dsw-icon-plus-outline-regular`).
 */
export function PlusIcon() {
  return <Icon><path d="M8 2V14M2 8H14" stroke="currentColor" /></Icon>
}

/**
 * Cross for taking an entry out of a list, from DSH's `close-outline` icon
 * (symbol `dsw-icon-close-outline-regular`, read from the DSH 0.3.0-rc.3 web client).
 */
export function RemoveIcon() {
  return <Icon><path d="M2.5 2.5L13.5 13.5M13.5 2.5L2.5 13.5" stroke="currentColor" /></Icon>
}

/**
 * Three dots for a row's actions menu, from DSH's `ellipsis-outline` icon
 * (`@deepseek-ai/dsh-client-ui-primitives` 0.2.2-rc.5, symbol `dsw-icon-ellipsis-outline-regular`).
 */
export function MoreIcon() {
  return (
    <Icon>
      <circle cx="3" cy="8" r="1" fill="currentColor" />
      <circle cx="8" cy="8" r="1" fill="currentColor" />
      <circle cx="13" cy="8" r="1" fill="currentColor" />
    </Icon>
  )
}

/** Check glyph. */
export function CheckIcon() {
  return (
    <Icon>
      <path d="m3.5 8.5 3 3 6-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** A result that needs attention, such as repositories a batch failed on. */
export function WarningIcon() {
  return (
    <Icon stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 2.5 14.2 13.3H1.8L8 2.5ZM8 6.6v3.1M8 11.4v.1" />
    </Icon>
  )
}

/** Save the working changes into a stash. */
export function StashIcon() {
  return (
    <Icon>
      <path d="M8 2v7M5.4 6.4 8 9l2.6-2.6M2.5 9.5v3.8h11V9.5"
        stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Compact funnel glyph marking a narrowed history range on the worktree trigger. */
export function FilterIcon() {
  return (
    <Icon className="vcs-filter-icon">
      <path d="M2.5 3.5h11l-4.2 5v4l-2.6-1.3V8.5l-4.2-5Z" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </Icon>
  )
}

/** Three shortening bars: the order of a list. */
export function OrderIcon() {
  return (
    <Icon>
      <path d="M3 4.5h10M3 8h7M3 11.5h4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </Icon>
  )
}

/** Arrow used for ahead/behind counts. */
export function Arrow({ up = false }: { up?: boolean }) {
  return (
    <svg className="vcs-arrow" viewBox="0 0 8 8" aria-hidden="true" data-up={up ? 'true' : undefined}>
      <path d="M4 1.5v5M1.8 4.4 4 6.6l2.2-2.2" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

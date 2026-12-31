/**
 * The panel's movement keys.
 *
 * The timeline and the change tree share one vocabulary: up/down or `k`/`j`
 * move through one vertical list, left/right or `h`/`l` move between panes or
 * into a row, and Shift makes a key go further: Shift with up/down or `K`/`J`
 * pages as PageUp/PageDown do, brackets jump to the previous or next change
 * (a hunk or a change mark), and braces move between tree rows. Each arrow is
 * its letter, and Shift means the same on both, so a mode that reads one reads
 * the other. Each zone decides what a direction means; command modifiers keep
 * the key's usual meaning.
 */

/** Directions a movement key can ask for. */
export const UP = 'up'
export const DOWN = 'down'
export const BACK = 'back'
export const FORWARD = 'forward'

/** Key names by direction. */
const DIRECTIONS = new Map<string, string>([
  ['ArrowUp', UP],
  ['k', UP],
  ['ArrowDown', DOWN],
  ['j', DOWN],
  ['ArrowLeft', BACK],
  ['h', BACK],
  ['ArrowRight', FORWARD],
  ['l', FORWARD],
])

/** Keys that jump to the next or previous change: a hunk header or a change mark. */
const CHANGE_NEXT = ']'
const CHANGE_PREV = '['

/** Keys that move to the next or previous row of the change tree. */
const ROW_NEXT = '}'
const ROW_PREV = '{'

/** The attributes surface a real element or a test stub may expose. */
interface AttributeMapLike {
  has?(name: string): boolean
  get?(name: string): string | null
}

/** The document surface the focus helpers inspect. */
export interface DocumentLike {
  readonly activeElement?: ElementLike | null
  readonly body?: ElementLike | null
  readonly documentElement?: ElementLike | null
  hasFocus?(): boolean
}

/**
 * The subset of DOM element behavior the panel's keyboard helpers read.
 *
 * Real elements and the test stubs driven through these helpers both carry
 * these members; every optional member is checked before use.
 */
export interface ElementLike {
  readonly tagName?: string
  readonly isContentEditable?: boolean
  readonly classList?: {
    contains?(token: string): boolean
  }
  readonly dataset?: {
    readonly [name: string]: string | undefined
  }
  /** Real elements carry a NamedNodeMap; test stubs carry their own map. */
  readonly attributes?: unknown
  readonly parentElement?: ElementLike | null
  readonly offsetTop?: number
  readonly offsetParent?: ElementLike | null
  readonly ownerDocument?: DocumentLike | null
  getAttribute?(name: string): string | null
  hasAttribute?(name: string): boolean
  contains?(node: unknown): boolean
  querySelector?(selector: string): ElementLike | null
  querySelectorAll?(selector: string): ArrayLike<ElementLike> & Iterable<ElementLike>
  focus?(options?: FocusOptions): void
}

/**
 * Narrow one value to the element surface these helpers read.
 *
 * The helpers accept `unknown` because callers hand them `event.target` and
 * test stubs; a non-object value can carry none of the members, so it reads as
 * absent. The cast is the duck-typed boundary of this module.
 */
function elementOf(value: unknown): ElementLike | null {
  return value !== null && typeof value === 'object' ? value as ElementLike : null
}

/** The keyboard event fields the movement helpers read. */
export interface KeyEventLike {
  readonly key: string
  readonly altKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly shiftKey?: boolean
  getModifierState?(key: string): boolean
}

/**
 * The key a movement helper reads. A letter counts by itself, whatever its
 * case: Caps Lock turns `j` into `J` without Shift, and only Shift selects the
 * change stride.
 */
function movementKey(event: KeyEventLike): string {
  return event.key.length === 1 ? event.key.toLowerCase() : event.key
}

/**
 * Whether the event carries no command modifier. AltGr reports itself as Alt
 * on layouts where the right Alt key composes characters (German, French);
 * the character it produces is what the user asked for, so it still counts as
 * unmodified.
 */
export function unmodified(event: KeyEventLike): boolean {
  if (event.ctrlKey === true || event.metaKey === true) return false
  if (event.altKey !== true) return true
  return typeof event.getModifierState === 'function' && event.getModifierState('AltGraph') === true
}

/** Whether a keydown event asks to open a context menu (`ContextMenu` or `Shift+F10`). */
export function isContextMenuKey(event: { readonly key: string; readonly shiftKey?: boolean }): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey === true && event.key === 'F10')
}

/** Anchor coordinates for a keyboard-opened context menu below `element`. */
export function anchorMenuPoint(
  element: { getBoundingClientRect(): { left: number; top: number; height: number; bottom?: number } },
): { clientX: number; clientY: number } {
  const rect = element.getBoundingClientRect()
  return { clientX: rect.left + 12, clientY: rect.bottom ?? (rect.top + rect.height) }
}

/** The direction an unshifted key event asks for, or null when it asks for none. */
export function movement(event: KeyEventLike): string | null {
  if (!unmodified(event) || event.shiftKey === true) return null
  return DIRECTIONS.get(movementKey(event)) ?? null
}

/**
 * The page step a key event asks for: `J`, `Shift+↓` or PageDown 1; `K`,
 * `Shift+↑` or PageUp -1; 0 none. `Shift+←` / `Shift+→` stay unbound, as
 * `H` / `L` do.
 */
export function pageStep(event: KeyEventLike): number {
  if (!unmodified(event)) return 0
  if (event.key === 'PageDown') return 1
  if (event.key === 'PageUp') return -1
  if (event.shiftKey !== true) return 0
  const direction = DIRECTIONS.get(movementKey(event))
  if (direction === DOWN) return 1
  if (direction === UP) return -1
  return 0
}

/**
 * Read one key of a bracket pair by the character typed, whatever the layout
 * needed to type it: 1 for the closing key, -1 for the opening one, 0 none.
 */
function pairStep(event: KeyEventLike, next: string, previous: string): number {
  if (!unmodified(event)) return 0
  if (event.key === next) return 1
  if (event.key === previous) return -1
  return 0
}

/** The change step a key event asks for: `]` 1, `[` -1, 0 none. */
export function changeStep(event: KeyEventLike): number {
  return pairStep(event, CHANGE_NEXT, CHANGE_PREV)
}

/** The row step a key event asks for: `}` 1, `{` -1, 0 none. */
export function rowStep(event: KeyEventLike): number {
  return pairStep(event, ROW_NEXT, ROW_PREV)
}

/**
 * Whether a key event originated in a form control or editable element whose
 * keys belong to text or option input rather than panel navigation.
 */
export function isEditableTarget(target: unknown): boolean {
  const element = elementOf(target)
  if (element === null) return false
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable === true
}

/**
 * Walk `node` and its `parentElement` ancestors until `stop` (exclusive)
 * looking for the nearest node satisfying `predicate`.
 */
export function findAncestor(
  node: unknown,
  stop: unknown,
  predicate: (candidate: ElementLike) => boolean,
): ElementLike | null {
  let current = elementOf(node)
  const boundary = elementOf(stop)
  while (current !== null && current !== boundary) {
    if (predicate(current)) return current
    current = current.parentElement ?? null
  }
  return null
}

/** Whether an element carries CSS class `token` (safe on DOM and test stubs). */
export function hasClass(element: unknown, token: string): boolean {
  const node = elementOf(element)
  return node?.classList?.contains?.(token) === true
}

/**
 * Whether an element carries attribute `name` (optionally matching `value`).
 * Supports both real DOM Elements and `FakeElement` in tests.
 */
export function hasAttr(element: unknown, name: string, value?: string): boolean {
  const node = elementOf(element)
  if (node === null) return false
  if (typeof node.getAttribute === 'function') {
    if (value === undefined) return node.hasAttribute?.(name) ?? (node.getAttribute(name) !== null)
    return node.getAttribute(name) === value
  }
  const attributes = node.attributes
  if (attributes === null || attributes === undefined || typeof attributes !== 'object') return false
  const map = attributes as AttributeMapLike
  if (typeof map.has !== 'function') return false
  if (!map.has(name)) return false
  return value === undefined ? true : map.get?.(name) === value
}

/**
 * Which keyboard navigation zone (`'timeline'` or `'tree'`) contains
 * `element`, stopping before `stop`.
 */
export function zoneOf(element: unknown, stop: unknown = null): 'timeline' | 'tree' | null {
  const found = findAncestor(element, stop, node => (
    node?.dataset?.zone === 'timeline'
    || node?.dataset?.zone === 'step'
    || node?.dataset?.timelineIndex !== undefined
    || node?.dataset?.zone === 'tree'
    || node?.dataset?.rowKey !== undefined
    || hasAttr(node, 'data-diff-stop')
  ))
  // The step's bar lies among the timeline's rows, yet its keys go to whichever zone is active.
  if (found === null || found.dataset?.zone === 'step') return null
  if (found.dataset?.zone === 'timeline' || found.dataset?.timelineIndex !== undefined) return 'timeline'
  return 'tree'
}

/**
 * Whether `element` is (or sits inside) a cursor stop: a timeline row,
 * a change-tree row, or a diff stop (a hunk header, a gap row, or a line).
 */
export function isNavigationStop(element: unknown, stop: unknown = null): boolean {
  return findAncestor(element, stop, node => (
    hasClass(node, 'vcs-timeline-row')
    || hasClass(node, 'vcs-tree-row')
    || hasAttr(node, 'data-diff-stop')
  )) !== null
}

/** Whether this element is a panel overlay, which owns its keyboard behavior. */
function isOverlay(node: ElementLike): boolean {
  return hasClass(node, 'vcs-dialog-layer') || hasAttr(node, 'role', 'menu')
}

/** Whether `element` lives inside a panel dialog or floating menu. */
export function isOverlayTarget(element: unknown, stop: unknown = null): boolean {
  return findAncestor(element, stop, isOverlay) !== null
}

/** Whether `element` lives inside a dialog, floating menu, or menu trigger. */
export function isOverlayOrMenuTarget(element: unknown, stop: unknown = null): boolean {
  return findAncestor(element, stop, node => (
    isOverlay(node) || hasAttr(node, 'aria-haspopup', 'menu')
  )) !== null
}

/**
 * Whether `element` is (or sits inside) a discrete action button inside the
 * panel (such as sync, refresh, split/wrap/fold toggles, SHA copy, parent
 * commit jump, load more, or retry) rather than a navigation row or menu.
 */
export function isDiscreteActionButton(element: unknown, stop: unknown = null): boolean {
  const button = findAncestor(element, stop, node => (
    typeof node?.tagName === 'string' && node.tagName.toUpperCase() === 'BUTTON'
  ))
  if (button === null) return false
  return !isNavigationStop(element, stop) && !isOverlayOrMenuTarget(element, stop)
}

/**
 * Whether the panel can claim keyboard focus for its active navigation stop
 * when becoming visible or when the browser/app window regains focus, without
 * stealing focus from an external input, modal dialog, or another pane.
 */
export function canClaimFocusFrom(active: unknown, root: unknown): boolean {
  const rootNode = elementOf(root)
  if (rootNode === null) return false
  const doc: DocumentLike | null = rootNode.ownerDocument
    ?? (typeof document === 'undefined' ? null : document)
  const isModalNode = (node: ElementLike): boolean => hasAttr(node, 'aria-modal', 'true') || hasAttr(node, 'role', 'dialog')
  const activeModal = findAncestor(active, null, isModalNode)
  if (activeModal !== null && !rootNode.contains?.(activeModal) && !activeModal.contains?.(rootNode)) {
    return false
  }
  const modals = doc?.body?.querySelectorAll?.('[aria-modal="true"]')
  if (modals !== undefined && modals !== null) {
    for (const modal of modals) {
      if (!rootNode.contains?.(modal) && !modal.contains?.(rootNode)) return false
    }
  }
  if (active === null || active === undefined || active === doc?.body || active === doc?.documentElement || active === rootNode) {
    return true
  }
  if (rootNode.contains?.(active)) {
    return !isEditableTarget(active) && !isOverlayOrMenuTarget(active, rootNode)
  }
  if (hasClass(active, 'vcs-turn-banner') || hasAttr(active, 'data-dockkit-pane') || hasAttr(active, 'data-dockkit-float')) {
    return true
  }
  const pane = findAncestor(rootNode, null, node => hasAttr(node, 'data-dockkit-pane') || hasAttr(node, 'data-dockkit-float'))
  if (pane !== null && pane.contains?.(active) && !isEditableTarget(active)) {
    return true
  }
  return false
}

/** Whether the command key of shortcuts is ⌘. */
export function isApple(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/u.test(navigator.platform ?? '')
}

/** Keycap labels of a shortcut with the command key, such as `⌘S` or `Ctrl+S`. */
export function commandKeys(key: string): readonly string[] {
  return isApple() ? ['⌘', key] : ['Ctrl', '+', key]
}

import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { build } = require('esbuild')
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** Convert a `data-foo-bar` attribute name to its `dataset.fooBar` key. */
function datasetKey(attr: string): string {
  return attr.slice(5).replace(/-([a-z])/gu, (_match, letter: string) => letter.toUpperCase())
}

/** The fields of an element that lead to other elements, its document, or React. */
const TREE_LINKS = ['ownerDocument', 'props', 'children', 'parentElement', 'offsetParent', 'listeners', 'classList']

export interface FakeDocument {
  visibilityState: string
  documentElement: FakeElement
  body: FakeElement
  activeElement: FakeElement
  addEventListener(type: string, fn: (event: any) => void): void
  removeEventListener(type: string, fn: (event: any) => void): void
}

/** Minimal DOM element supporting focus, layout offsets, and attribute queries. */
export class FakeElement {
  declare tagName: string
  declare ownerDocument: FakeDocument
  declare props: Record<string, any>
  declare dataset: Record<string, string>
  declare attributes: Map<string, string>
  declare children: Array<FakeElement | string | number | boolean | null | undefined>
  declare parentElement: FakeElement | null
  declare offsetParent: FakeElement | null
  declare offsetTop: number
  declare offsetHeight: number
  declare style: { setProperty(name: string, value: string): void; removeProperty(name: string): void; [key: string]: any }
  declare clientWidth: number
  declare scrollWidth: number
  declare clientHeight: number
  declare scrollTop: number
  declare selectionStart?: number
  declare selectionEnd?: number
  declare listeners: Map<string, Set<(event: any) => void>>
  declare classList: { contains(token: string): boolean }
  [key: string]: any

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = String(tagName).toUpperCase()
    this.ownerDocument = ownerDocument
    this.props = {}
    this.dataset = {}
    this.attributes = new Map()
    this.children = []
    this.parentElement = null
    this.offsetParent = null
    this.offsetTop = 0
    this.offsetHeight = 0
    this.style = { setProperty() {}, removeProperty() {} }
    this.clientWidth = 1000
    this.scrollWidth = 0
    this.clientHeight = 500
    this.scrollTop = 0
    this.listeners = new Map()
    this.classList = {
      contains: token => {
        const raw = this.props.className
        return typeof raw === 'string' && raw.split(/\s+/u).includes(token)
      },
    }
    // A failed assertion prints both values without custom inspectors, a
    // thousand levels deep. Through these links one element reaches the whole
    // tree and React's elements, which takes gigabytes to print, so they stay
    // non-enumerable and the message shows only the element's own fields.
    for (const key of TREE_LINKS) Object.defineProperty(this, key, { enumerable: false, writable: true, value: this[key] })
  }

  applyProps(nextProps: Record<string, any>) {
    this.props = nextProps
    this.dataset = {}
    this.attributes.clear()
    for (const [key, value] of Object.entries(nextProps)) {
      if (value === undefined || value === null) continue
      if (key.startsWith('data-')) {
        this.dataset[datasetKey(key)] = String(value)
        this.attributes.set(key, String(value))
      } else if (key.startsWith('aria-') || key === 'id' || key === 'role' || key === 'title' || key === 'type') {
        this.attributes.set(key, String(value))
      }
    }
  }

  setChildren(children: Array<FakeElement | string>) {
    for (const previous of this.children) {
      if (previous instanceof FakeElement && previous.parentElement === this) {
        previous.parentElement = null
      }
    }
    this.children = children
    for (const child of children) {
      if (child instanceof FakeElement) {
        child.parentElement = this
        if (child.offsetParent === null) child.offsetParent = this
      }
    }
  }

  focus() {
    this.ownerDocument.activeElement = this
  }

  /** Set an attribute outside React, as code that marks the DOM directly does; the next render replaces it. */
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value))
    if (name.startsWith('data-')) this.dataset[datasetKey(name)] = String(value)
  }

  removeAttribute(name: string) {
    this.attributes.delete(name)
    if (name.startsWith('data-')) delete this.dataset[datasetKey(name)]
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body
    }
  }

  select() {}

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
  }

  /** Dispatch a click that bubbles through `onClick` props, as `HTMLElement.click()` does. */
  click() {
    let stopped = false
    const event: { detail: number; target: FakeElement; currentTarget: FakeElement; preventDefault(): void; stopPropagation(): void } = {
      detail: 0,
      target: this,
      currentTarget: this,
      preventDefault() {},
      stopPropagation() { stopped = true },
    }
    for (let cursor: FakeElement | null = this; cursor !== null && cursor !== undefined && !stopped; cursor = cursor.parentElement) {
      if (typeof cursor.props?.onClick === 'function') {
        event.currentTarget = cursor
        cursor.props.onClick(event)
      }
    }
  }

  scrollIntoView() {}

  /** Scroll to an offset and say so, as a browser does: to its listeners and to React. */
  scrollByUser(top: number) {
    for (const listener of this.listeners.get('wheel') ?? []) listener({})
    this.scrollTop = top
    for (const listener of this.listeners.get('scroll') ?? []) listener({ currentTarget: this })
    this.props.onScroll?.({ currentTarget: this })
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  get isConnected(): boolean {
    let cursor: FakeElement = this
    while (cursor.parentElement !== null && cursor.parentElement !== undefined) cursor = cursor.parentElement
    return cursor === this.ownerDocument.body || cursor === this.ownerDocument.documentElement
  }

  contains(target: FakeElement | null | undefined): boolean {
    let cursor = target
    while (cursor !== null && cursor !== undefined) {
      if (cursor === this) return true
      cursor = cursor.parentElement
    }
    return false
  }

  get textContent(): string {
    return textOf(this)
  }

  addEventListener(type: string, listener: (event: any) => void) {
    let set = this.listeners.get(type)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners.get(type)?.delete(listener)
  }

  get previousElementSibling(): FakeElement | null {
    const siblings = this.parentElement?.children.filter((child): child is FakeElement => child instanceof FakeElement) ?? []
    return siblings[siblings.indexOf(this) - 1] ?? null
  }

  getBoundingClientRect() {
    let top = 0
    let cursor: FakeElement | null = this
    while (cursor !== null) {
      top += cursor.offsetTop - (cursor.parentElement?.scrollTop ?? 0)
      cursor = cursor.parentElement
    }
    return { top, left: 0, width: this.clientWidth, height: 28, bottom: top + 28 }
  }

  matchesSelector(selector: string): boolean {
    if (selector.includes(',')) return selector.split(',').some(part => this.matchesSelector(part.trim()))
    const compound = /^(\.[\w-]+)(\[.+\])$/u.exec(selector)
    if (compound !== null) return this.matchesSelector(compound[1]) && this.matchesSelector(compound[2])
    if (/^(?:\[[a-z0-9-]+(?:="[^"]*")?\]){2,}$/iu.test(selector)) {
      return [...selector.matchAll(/\[([a-z0-9-]+)(?:="([^"]*)")?\]/giu)]
        .every(([, attr, value]) => (value === undefined ? this.attributes.has(attr) : this.attributes.get(attr) === value))
    }
    const exact = /^\[([a-z0-9-]+)="([^"]*)"\]$/iu.exec(selector)
    if (exact !== null) return this.attributes.get(exact[1]) === exact[2]
    const present = /^\[([a-z0-9-]+)\]$/iu.exec(selector)
    if (present !== null) return this.attributes.has(present[1])
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1))
    return false
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (!(child instanceof FakeElement)) continue
        if (child.matchesSelector(selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

/** The timeline that scrolls a change tree. */
export function scrollerOf(tree: FakeElement | null | undefined): FakeElement {
  let cursor = tree
  while (cursor && !cursor.classList.contains('vcs-timeline-scroll')) cursor = cursor.parentElement
  return cursor!
}

/** Compare hook dependency arrays with React's `Object.is` semantics. */
function sameDeps(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false
  }
  return true
}

/** Shallow prop equality used by `React.memo`. */
function shallowEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.is(left[key], right[key]))
}

/** Renders one change may set off before it counts as a loop, as React's own limit does. */
const MAX_RENDER_ROUNDS = 100

/**
 * Create an isolated React + DOM test harness that supports stateful re-renders,
 * layout/passive effects, refs, IntersectionObserver, ResizeObserver, and rAF.
 */
export function createHarness({ width = 1000 }: { width?: number } = {}) {
  const Fragment = Symbol('Fragment')
  const MEMO = Symbol('memo')
  const FORWARD_REF = Symbol('forwardRef')
  let activeInstance: any = null

  const docListeners = new Map<string, Set<(event: any) => void>>()
  const winListeners = new Map<string, Set<(event: any) => void>>()
  const NO_SELECTION = { isCollapsed: true, toString: () => '', removeAllRanges() {} }
  let selection = NO_SELECTION

  const addListener = (map: Map<string, Set<(event: any) => void>>, type: string, fn: (event: any) => void) => {
    let set = map.get(type)
    if (set === undefined) {
      set = new Set()
      map.set(type, set)
    }
    set.add(fn)
  }
  const removeListener = (map: Map<string, Set<(event: any) => void>>, type: string, fn: (event: any) => void) => {
    map.get(type)?.delete(fn)
  }

  const document: FakeDocument = {
    visibilityState: 'visible',
    documentElement: null as unknown as FakeElement,
    body: null as unknown as FakeElement,
    activeElement: null as unknown as FakeElement,
    addEventListener(type, fn) { addListener(docListeners, type, fn) },
    removeEventListener(type, fn) { removeListener(docListeners, type, fn) },
  }
  document.documentElement = new FakeElement('html', document)
  document.body = new FakeElement('body', document)
  document.body.parentElement = document.documentElement
  document.activeElement = document.body

  const win = {
    innerWidth: width,
    innerHeight: 800,
    addEventListener(type: string, fn: (event: any) => void) { addListener(winListeners, type, fn) },
    removeEventListener(type: string, fn: (event: any) => void) { removeListener(winListeners, type, fn) },
    getSelection() { return selection },
  }

  const frames: number[] = []
  const intersections: FakeIntersectionObserver[] = []
  const resizes: FakeResizeObserver[] = []

  class FakeIntersectionObserver {
    declare callback: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void
    declare observed: Set<FakeElement>
    constructor(callback: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void) {
      this.callback = callback
      this.observed = new Set()
      intersections.push(this)
    }
    observe(element: FakeElement) { this.observed.add(element) }
    unobserve(element: FakeElement) { this.observed.delete(element) }
    disconnect() { this.observed.clear() }
    trigger(predicate: (target: FakeElement) => boolean) {
      const entries: Array<{ target: FakeElement; isIntersecting: boolean }> = []
      for (const target of this.observed) {
        entries.push({ target, isIntersecting: predicate(target) })
      }
      if (entries.length > 0) this.callback(entries)
    }
  }

  class FakeResizeObserver {
    declare callback: (entries: unknown[]) => void
    declare observed: Set<FakeElement>
    constructor(callback: (entries: unknown[]) => void) {
      this.callback = callback
      this.observed = new Set()
      resizes.push(this)
    }
    observe(element: FakeElement) { this.observed.add(element) }
    unobserve(element: FakeElement) { this.observed.delete(element) }
    disconnect() { this.observed.clear() }
  }

  function createElement(type: any, rawProps?: Record<string, any> | null, ...restChildren: any[]) {
    const source = rawProps ?? {}
    const props: Record<string, any> = { ...source }
    const key = props.key ?? null
    const ref = props.ref ?? null
    delete props.key
    delete props.ref
    if (restChildren.length === 1) props.children = restChildren[0]
    else if (restChildren.length > 1) props.children = restChildren
    return { type, key, ref, props }
  }

  function cloneElement(element: any, extraProps?: Record<string, any> | null, ...restChildren: any[]) {
    const source = extraProps ?? {}
    const props: Record<string, any> = { ...element.props, ...source }
    const key = source.key !== undefined ? source.key : element.key
    const ref = source.ref !== undefined ? source.ref : element.ref
    delete props.key
    delete props.ref
    if (restChildren.length === 1) props.children = restChildren[0]
    else if (restChildren.length > 1) props.children = restChildren
    return { type: element.type, key, ref, props }
  }

  const CONTEXT_PROVIDER = Symbol('react.provider')
  let forceContext = false

  const react: Record<string, any> = {
    Fragment,
    createContext(defaultValue: any) {
      const context: any = { _currentValue: defaultValue, Provider: null }
      context.Provider = { $$typeof: CONTEXT_PROVIDER, _context: context }
      return context
    },
    useContext(context: any) {
      const value = context._currentValue
      if (activeInstance !== null) activeInstance.contexts.push({ context, value })
      return value
    },
    createElement,
    cloneElement,
    memo(component: any) {
      return { $$typeof: MEMO, type: component }
    },
    forwardRef(render: any) {
      return { $$typeof: FORWARD_REF, render }
    },
    useSyncExternalStore(subscribe: (cb: () => void) => () => void, getSnapshot: () => any) {
      const [, setSeen] = react.useState(getSnapshot)
      react.useEffect(() => {
        const read = () => { setSeen(() => getSnapshot()) }
        read()
        return subscribe(read)
      }, [subscribe, getSnapshot])
      return getSnapshot()
    },
    useState(initial: any) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      if (idx >= inst.hooks.length) {
        const slot: { value: any; setState: ((action: any) => void) | undefined } = {
          value: typeof initial === 'function' ? initial() : initial,
          setState: undefined,
        }
        // One setter for as long as the component lives, as in React.
        slot.setState = (action: any) => {
          const next = typeof action === 'function' ? action(slot.value) : action
          if (!Object.is(next, slot.value)) {
            slot.value = next
            inst.dirty = true
            scheduleRender()
          }
        }
        inst.hooks.push(slot)
      }
      const { value, setState } = inst.hooks[idx]
      return [value, setState]
    },
    useRef(initial: any) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      if (idx >= inst.hooks.length) inst.hooks.push({ current: initial })
      return inst.hooks[idx]
    },
    useMemo(factory: () => any, deps: unknown[] | undefined) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (prev !== undefined && sameDeps(prev.deps, deps)) return prev.value
      const value = factory()
      inst.hooks[idx] = { value, deps }
      return value
    },
    useCallback(fn: any, deps: unknown[] | undefined) {
      return react.useMemo(() => fn, deps)
    },
    useImperativeHandle(ref: any, create: () => any, deps?: unknown[]) {
      react.useLayoutEffect(() => {
        assignRef(ref, create())
        return () => { assignRef(ref, null) }
      }, deps === undefined ? undefined : [...deps, ref])
    },
    useLayoutEffect(create: () => any, deps?: unknown[]) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (prev === undefined || !sameDeps(prev.deps, deps)) {
        const entry = { create, deps, cleanup: prev?.cleanup }
        inst.hooks[idx] = entry
        inst.localLayout.push(entry)
      }
    },
    useEffect(create: () => any, deps?: unknown[]) {
      const inst = activeInstance
      const idx = inst.hookIndex++
      const prev = inst.hooks[idx]
      if (prev === undefined || !sameDeps(prev.deps, deps)) {
        const entry = { create, deps, cleanup: prev?.cleanup }
        inst.hooks[idx] = entry
        inst.localPassive.push(entry)
      }
    },
  }

  const jsxRuntime: Record<string, any> = {
    Fragment,
    jsx(type: any, rawProps?: Record<string, any> | null, maybeKey?: unknown) {
      const props: Record<string, any> = { ...(rawProps ?? {}) }
      if (maybeKey !== undefined) props.key = maybeKey
      return createElement(type, props)
    },
    jsxs(type: any, rawProps?: Record<string, any> | null, maybeKey?: unknown) {
      return jsxRuntime.jsx(type, rawProps, maybeKey)
    },
  }

  let rootElement: any = null
  let rootInstance: any = null
  let pendingLayout: any[] = []
  let pendingPassive: any[] = []
  let rendering = false
  let dirty = false
  let dispatching = 0
  let runs: Array<{ component: string; props: Record<string, any> }> | null = null

  /** Run one component's function with its hooks, and reconcile what it returns. */
  function renderComponent(inst: any, isForwardRef: boolean): any {
    runs?.push({ component: inst.fn.name, props: inst.props })
    inst.dirty = false
    inst.hookIndex = 0
    inst.contexts = []
    inst.localLayout = []
    inst.localPassive = []
    const saved = activeInstance
    activeInstance = inst
    try {
      inst.rendered = isForwardRef ? inst.fn(inst.props, inst.ref) : inst.fn(inst.props)
    } finally {
      activeInstance = saved
    }
    const { localLayout, localPassive } = inst
    inst.child = reconcile(inst.child, inst.rendered)
    pendingLayout.push(...localLayout)
    pendingPassive.push(...localPassive)
    return inst
  }

  function assignRef(ref: any, value: any) {
    if (ref === null || ref === undefined) return
    if (typeof ref === 'function') ref(value)
    else if (typeof ref === 'object') ref.current = value
  }

  function unmountNode(mounted: any) {
    if (mounted === null || mounted === undefined) return
    if (mounted.kind === 'component') {
      unmountNode(mounted.child)
      for (const hook of mounted.hooks) {
        if (typeof hook?.cleanup === 'function') {
          const clean = hook.cleanup
          hook.cleanup = undefined
          clean()
        }
      }
      return
    }
    if (mounted.kind === 'host') {
      for (const child of mounted.children) unmountNode(child)
      assignRef(mounted.ref, null)
      if (document.activeElement === mounted.dom) document.activeElement = document.body
      return
    }
    if (mounted.kind === 'list') {
      for (const child of mounted.items) unmountNode(child)
    }
    if (mounted.kind === 'provider') {
      for (const child of mounted.children) unmountNode(child)
    }
  }

  function domNodesOf(mounted: any, out: any[] = []): any[] {
    if (mounted === null || mounted === undefined) return out
    if (mounted.kind === 'text' || mounted.kind === 'host') out.push(mounted.dom)
    else if (mounted.kind === 'component') domNodesOf(mounted.child, out)
    else if (mounted.kind === 'list') {
      for (const item of mounted.items) domNodesOf(item, out)
    }
    else if (mounted.kind === 'provider') {
      for (const child of mounted.children) domNodesOf(child, out)
    }
    return out
  }

  function hasDirty(mounted: any): boolean {
    if (mounted === null || mounted === undefined) return false
    if (mounted.kind === 'component') return mounted.dirty === true || hasDirty(mounted.child)
    if (mounted.kind === 'host') return mounted.children.some(hasDirty)
    if (mounted.kind === 'list') return mounted.items.some(hasDirty)
    if (mounted.kind === 'provider') return mounted.children.some(hasDirty)
    return false
  }

  function reconcile(prev: any, vnode: any): any {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
      unmountNode(prev)
      return null
    }
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      unmountNode(prev)
      return { kind: 'text', dom: String(vnode) }
    }
    if (Array.isArray(vnode)) {
      return reconcileList(prev?.kind === 'list' ? prev : (unmountNode(prev), null), vnode)
    }
    if (vnode.type === Fragment) {
      const items = Array.isArray(vnode.props.children)
        ? vnode.props.children
        : vnode.props.children === undefined ? [] : [vnode.props.children]
      return reconcileList(prev?.kind === 'list' ? prev : (unmountNode(prev), null), items)
    }
    if (typeof vnode.type === 'object' && vnode.type?.$$typeof === CONTEXT_PROVIDER) {
      const ctx = vnode.type._context
      const saved = ctx._currentValue
      const valueChanged = prev?.kind !== 'provider' || prev.context !== ctx || !Object.is(prev.value, vnode.props.value)
      const prevForce = forceContext
      ctx._currentValue = vnode.props.value
      if (valueChanged) forceContext = true
      try {
        const items = Array.isArray(vnode.props.children)
          ? vnode.props.children
          : vnode.props.children === undefined ? [] : [vnode.props.children]
        const prevItems = prev?.kind === 'provider' && prev.context === ctx ? prev.children : (unmountNode(prev), [])
        return {
          kind: 'provider',
          key: vnode.key,
          context: ctx,
          value: vnode.props.value,
          children: reconcileChildren(prevItems, items),
        }
      } finally {
        forceContext = prevForce
        ctx._currentValue = saved
      }
    }
    const isMemo = typeof vnode.type === 'object' && vnode.type?.$$typeof === MEMO
    const inner = isMemo ? vnode.type.type : vnode.type
    const isForwardRef = typeof inner === 'object' && inner?.$$typeof === FORWARD_REF
    const fn = isForwardRef ? inner.render : inner
    if (typeof fn === 'function') {
      if (prev?.kind === 'component' && prev.fn === fn && prev.key === vnode.key) {
        // As in React, a component runs again only for new props or its own state;
        // below one that does not, only components with new state run.
        const sameProps = prev.vnode === vnode
          || (isMemo && shallowEqual(prev.props, vnode.props) && (!isForwardRef || Object.is(prev.ref, vnode.ref)))
        const contextChanged = prev.contexts?.some((entry: any) => !Object.is(entry.context._currentValue, entry.value)) === true
        prev.vnode = vnode
        if (sameProps && !forceContext && !contextChanged && prev.dirty !== true) {
          if (hasDirty(prev.child)) prev.child = reconcile(prev.child, prev.rendered)
          return prev
        }
        prev.props = vnode.props
        prev.ref = vnode.ref
        return renderComponent(prev, isForwardRef)
      }
      unmountNode(prev)
      return renderComponent({
        kind: 'component', fn, vnode, key: vnode.key, props: vnode.props, ref: vnode.ref, hooks: [], child: null,
      }, isForwardRef)
    }

    // Host element.
    const sameHost = prev?.kind === 'host' && prev.tag === vnode.type && prev.key === vnode.key
    if (!sameHost) unmountNode(prev)
    const dom = sameHost ? prev.dom : new FakeElement(vnode.type, document)
    if (!sameHost) dom.clientWidth = width
    if (sameHost && prev.ref !== vnode.ref) assignRef(prev.ref, null)
    dom.applyProps(vnode.props)
    const rawChildren = vnode.props.children
    const childList = Array.isArray(rawChildren)
      ? rawChildren
      : rawChildren === undefined ? [] : [rawChildren]
    const prevChildren = sameHost ? prev.children : []
    const nextChildren = reconcileChildren(prevChildren, childList)
    dom.setChildren(nextChildren.flatMap(child => domNodesOf(child)))
    if (!sameHost || prev.ref !== vnode.ref) assignRef(vnode.ref, dom)
    return { kind: 'host', tag: vnode.type, key: vnode.key, ref: vnode.ref, dom, children: nextChildren }
  }

  function reconcileChildren(prevList: any[], nextVNodes: any[]): any[] {
    const keyedPrev = new Map<any, any>()
    const unkeyedPrev: any[] = []
    for (const item of prevList) {
      if (item !== null && item !== undefined && item.key !== null && item.key !== undefined) {
        keyedPrev.set(item.key, item)
      } else {
        unkeyedPrev.push(item)
      }
    }
    let unkeyedAt = 0
    const next = nextVNodes.map(vnode => {
      const key = vnode !== null && typeof vnode === 'object' && !Array.isArray(vnode) ? vnode.key : null
      if (key !== null && key !== undefined) {
        const match = keyedPrev.get(key) ?? null
        if (match !== null) keyedPrev.delete(key)
        return reconcile(match, vnode)
      }
      const candidate = unkeyedPrev[unkeyedAt++] ?? null
      return reconcile(candidate, vnode)
    })
    for (const leftover of keyedPrev.values()) unmountNode(leftover)
    for (let i = unkeyedAt; i < unkeyedPrev.length; i += 1) unmountNode(unkeyedPrev[i])
    return next
  }

  function reconcileList(prev: any, items: any[]): any {
    const prevItems = prev?.items ?? []
    return { kind: 'list', key: null, items: reconcileChildren(prevItems, items) }
  }

  function flushEffects(list: any[]) {
    const batch = list.splice(0, list.length)
    for (const effect of batch) {
      if (typeof effect.cleanup === 'function') {
        const clean = effect.cleanup
        effect.cleanup = undefined
        clean()
      }
      const cleanup = effect.create()
      effect.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  function renderNow() {
    if (rootElement === null || rendering) {
      if (rendering) dirty = true
      return
    }
    rendering = true
    let rounds = 0
    try {
      do {
        rounds += 1
        if (rounds > MAX_RENDER_ROUNDS) throw new Error('A component keeps rendering itself')
        dirty = false
        rootInstance = reconcile(rootInstance, rootElement)
        const nodes = domNodesOf(rootInstance)
        document.body.setChildren(nodes)
        flushEffects(pendingLayout)
        flushEffects(pendingPassive)
      } while (dirty || pendingLayout.length > 0 || pendingPassive.length > 0)
    } finally {
      rendering = false
    }
  }

  function scheduleRender() {
    if (rendering) {
      dirty = true
      return
    }
    if (dispatching === 0) renderNow()
  }

  /** Bubble one event through the React handlers above `target`; as in React, state set on the way renders once they all ran. */
  function bubble(target: FakeElement, handler: string, event: any, isStopped: () => boolean) {
    dispatching += 1
    try {
      for (let node: FakeElement | null = target; node !== null && node !== undefined && !isStopped(); node = node.parentElement) {
        if (typeof node.props?.[handler] !== 'function') continue
        event.currentTarget = node
        node.props[handler](event)
      }
    } finally {
      dispatching -= 1
    }
    renderNow()
  }

  let nextFrameId = 1
  const frameMap = new Map<number, FrameRequestCallback>()
  const installGlobals = () => {
    const saved = {
      document: globalThis.document,
      window: globalThis.window,
      hasWindow: 'window' in globalThis,
      IntersectionObserver: globalThis.IntersectionObserver,
      ResizeObserver: globalThis.ResizeObserver,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
    }
    const g = globalThis as Record<string, any>
    g.document = document
    g.window = win
    g.IntersectionObserver = FakeIntersectionObserver
    g.ResizeObserver = FakeResizeObserver
    g.requestAnimationFrame = (callback: FrameRequestCallback) => {
      const id = nextFrameId++
      frameMap.set(id, callback)
      frames.push(id)
      return id
    }
    g.cancelAnimationFrame = (id: number) => { frameMap.delete(id) }
    return () => {
      g.document = saved.document
      if (saved.hasWindow) g.window = saved.window
      else delete g.window
      g.IntersectionObserver = saved.IntersectionObserver
      g.ResizeObserver = saved.ResizeObserver
      g.requestAnimationFrame = saved.requestAnimationFrame
      g.cancelAnimationFrame = saved.cancelAnimationFrame
    }
  }

  let fakeWindow: ReturnType<typeof installFakeWindow>['window'] | undefined

  return {
    react,
    jsxRuntime,
    document,
    window: win,
    get fakeWindow() { return fakeWindow },
    set fakeWindow(value) { fakeWindow = value },
    intersections,
    resizes,
    installGlobals,
    /** Record every component run from now on; the returned function hands over the runs so far and starts again. */
    recordRuns() {
      runs = []
      return () => runs!.splice(0)
    },
    setSelection(text: string) {
      selection = text
        ? { isCollapsed: false, toString: () => text, removeAllRanges() { selection = NO_SELECTION } }
        : NO_SELECTION
    },
    dispatchWindow(type: string, event: Record<string, unknown> = {}) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(event)
      renderNow()
    },
    dispatchDocument(type: string, event: Record<string, unknown> = {}) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event)
      renderNow()
    },
    mount(vnode: any) {
      rootElement = vnode
      renderNow()
    },
    /** Mount a change tree as the open step of a timeline, which scrolls it. */
    mountTree(vnode: any) {
      this.mount(createElement('div', { className: 'vcs-timeline-scroll' },
        createElement('div', { className: 'vcs-timeline-step' }, vnode)))
    },
    unmount() {
      unmountNode(rootInstance)
      rootInstance = null
      rootElement = null
    },
    flushFrames() {
      while (frames.length > 0) {
        const batch = frames.splice(0, frames.length)
        for (const id of batch) {
          const callback = frameMap.get(id)
          frameMap.delete(id)
          callback?.(0)
        }
        renderNow()
      }
    },
    async settle() {
      for (let i = 0; i < 6; i += 1) {
        await new Promise(resolve => { setTimeout(resolve, 0) })
        renderNow()
        this.flushFrames()
      }
    },
    keyDown(target: FakeElement, key: string, extra: Record<string, unknown> = {}) {
      let prevented = false
      let stopped = false
      const event = {
        key,
        target,
        currentTarget: target,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        get defaultPrevented() { return prevented },
        preventDefault() { prevented = true },
        stopPropagation() { stopped = true },
        ...extra,
      }
      bubble(target, 'onKeyDown', event, () => stopped)
      return { prevented, stopped }
    },
    mouseClick(target: FakeElement, extra: Record<string, unknown> = {}) {
      for (const fn of [...(docListeners.get('pointerdown') ?? [])]) {
        fn({ target, button: 0, clientX: 20, clientY: 20 })
      }
      let downPrevented = false
      let downStopped = false
      const downEvent = {
        button: 0,
        target,
        currentTarget: target,
        clientX: 20,
        clientY: 20,
        get defaultPrevented() { return downPrevented },
        preventDefault() { downPrevented = true },
        stopPropagation() { downStopped = true },
      }
      bubble(target, 'onMouseDown', downEvent, () => downStopped)
      if (!downPrevented) {
        let focusable: FakeElement | null = target
        while (focusable !== null && focusable !== undefined) {
          if (focusable.tagName === 'BUTTON' || focusable.tagName === 'SELECT' || focusable.tagName === 'INPUT') {
            document.activeElement = focusable
            break
          }
          focusable = focusable.parentElement
        }
      }
      let prevented = false
      let stopped = false
      const clickEvent = {
        detail: 1,
        clientX: 20,
        clientY: 20,
        target,
        currentTarget: target,
        get defaultPrevented() { return prevented },
        preventDefault() { prevented = true },
        stopPropagation() { stopped = true },
        ...extra,
      }
      bubble(target, 'onClick', clickEvent, () => stopped)
      return { downPrevented, prevented, stopped }
    },
    keyClick(target: FakeElement, key = 'Enter') {
      const result = this.keyDown(target, key)
      if (!result.prevented) {
        let stopped = false
        let prevented = false
        const clickEvent = {
          detail: 0,
          target,
          currentTarget: target,
          get defaultPrevented() { return prevented },
          preventDefault() { prevented = true },
          stopPropagation() { stopped = true },
        }
        bubble(target, 'onClick', clickEvent, () => stopped)
      }
      return result
    },
  }
}

export type Harness = ReturnType<typeof createHarness>

/** CodeMirror needs a real layout, so the editor a test puts in `globalThis.__TEST_EDITOR__` takes its place. */
const TEST_EDITOR = {
  name: 'test-editor',
  setup(context: any) {
    context.onLoad({ filter: /editor.codemirror\.ts$/ }, () => ({
      contents: 'export const createEditor = options => globalThis.__TEST_EDITOR__(options)',
    }))
  },
}

/** Bundle a client module in memory and evaluate it against a harness's React. */
const compiledCache = new Map<string, string>()
export async function loadClientModule<T = Record<string, any>>(
  entryRelPath: string,
  harness: { react: any; jsxRuntime: any },
): Promise<T> {
  let code = compiledCache.get(entryRelPath)
  if (code === undefined) {
    const built = await build({
      entryPoints: [resolve(ROOT, entryRelPath)],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      target: 'es2020',
      jsx: 'automatic',
      keepNames: true, // `recordRuns` names components as the source does
      external: ['react', 'react/jsx-runtime', '@deepseek-ai/*'],
      loader: { '.css': 'text' },
      plugins: [TEST_EDITOR],
    })
    const bundled: string = built.outputFiles[0].text
    code = bundled
    compiledCache.set(entryRelPath, bundled)
  }
  const mod = { exports: {} as T }
  new Function('require', 'module', 'exports', code)(
    (specifier: string) => {
      if (specifier === 'react') return harness.react
      if (specifier === 'react/jsx-runtime') return harness.jsxRuntime
      throw new Error(`unexpected require(${specifier})`)
    },
    mod,
    mod.exports,
  )
  return mod.exports
}

export const t = (key: string, vars?: Record<string, unknown>): string => (vars === undefined ? key : `${key}:${JSON.stringify(vars)}`)

/** Extract concatenated visible text beneath one FakeElement subtree. */
export function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return ((node as FakeElement).children ?? []).map(textOf).join('')
}

/** Install a minimal fake `window` object with dispatchable resize/scroll listeners. */
export function installFakeWindow(innerWidth = 1000, innerHeight = 800) {
  const saved = globalThis.window
  const listeners = new Map<string, Set<(event: any) => void>>()
  const fakeWindow = {
    innerWidth,
    innerHeight,
    addEventListener(type: string, fn: (event: any) => void, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      let set = listeners.get(key)
      if (set === undefined) {
        set = new Set()
        listeners.set(key, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (event: any) => void, capture = false) {
      listeners.get(`${type}:${Boolean(capture)}`)?.delete(fn)
    },
    dispatch(type: string, event: Record<string, unknown> = {}, capture = false) {
      for (const fn of [...(listeners.get(`${type}:${Boolean(capture)}`) ?? [])]) fn(event)
    },
  }
  ;(globalThis as Record<string, any>).window = fakeWindow
  return {
    window: fakeWindow,
    restore() {
      if (saved === undefined) delete (globalThis as Record<string, unknown>).window
      else globalThis.window = saved
    },
  }
}

/** A Map-backed Storage stand-in. */
export function fakeStorage(): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    getItem: key => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: at => [...map.keys()][at] ?? null,
    map,
  }
}

export interface HarnessOptions {
  width?: number
  fakeWindow?: boolean
}

/** Run one test body inside a harness while automatically saving and restoring globals. */
export function withHarness<T>(run: (harness: Harness) => T | Promise<T>): Promise<T>
export function withHarness<T>(options: HarnessOptions, run: (harness: Harness) => T | Promise<T>): Promise<T>
export async function withHarness<T>(
  optionsOrRun: HarnessOptions | ((harness: Harness) => T | Promise<T>),
  maybeRun?: (harness: Harness) => T | Promise<T>,
): Promise<T> {
  const [options, run] = typeof optionsOrRun === 'function' ? [{}, optionsOrRun] : [optionsOrRun, maybeRun!]
  const { width = 1000, fakeWindow = false } = options
  const savedFetch = globalThis.fetch
  const hasEventSource = 'EventSource' in globalThis
  const savedEventSource = globalThis.EventSource
  // A missing EventSource queues a delayed mount refresh, racing tests that count reads.
  // Keep the stream idle unless the test supplies its own notifications.
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  // Node 26 exposes a process-wide accessor for globalThis.sessionStorage; drop it unless a test installed its own storage.
  if (savedStorage?.get !== undefined) delete (globalThis as Record<string, unknown>).sessionStorage
  const harness = createHarness({ width })
  const restore = harness.installGlobals()
  const fakeWin = fakeWindow ? installFakeWindow(width) : null
  if (fakeWin !== null) harness.fakeWindow = fakeWin.window
  try {
    return await run(harness)
  } finally {
    harness.unmount()
    fakeWin?.restore()
    restore()
    globalThis.fetch = savedFetch
    if (hasEventSource) globalThis.EventSource = savedEventSource
    else delete (globalThis as Record<string, unknown>).EventSource
    if (savedStorage === undefined) delete (globalThis as Record<string, unknown>).sessionStorage
    else Object.defineProperty(globalThis, 'sessionStorage', savedStorage)
  }
}

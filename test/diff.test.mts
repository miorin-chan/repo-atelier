/**
 * Tests for the vendored FileDiff renderer and its defensive primitives adapter.
 *
 * `node --test` cannot parse JSX and the plugin runs tests against `lib/client/`,
 * so the test registers a tiny loader that resolves `react` to a minimal
 * element/hook stub. The component is written without JSX syntax for the same
 * reason; its element tree is inspected here without a DOM.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { Buffer } from 'node:buffer'
import { register } from 'node:module'

const REACT_STUB = `
export function createElement(type, props, ...children) {
  const source = props ?? {}
  const next = { ...source }
  delete next.key
  if (children.length === 1) next.children = children[0]
  else if (children.length > 1) next.children = children
  return { type, key: source.key, props: next }
}
export function cloneElement(element, props, ...children) {
  const source = props ?? {}
  const next = { ...element.props, ...source }
  const key = source.key !== undefined ? source.key : element.key
  delete next.key
  if (children.length === 1) next.children = children[0]
  else if (children.length > 1) next.children = children
  return { type: element.type, key, props: next }
}
export const Fragment = Symbol('Fragment')
export function forwardRef(render) {
  return { $$typeof: Symbol('forwardRef'), render }
}
export function createContext(defaultValue) {
  const context = { _currentValue: defaultValue, Provider: ({ value, children }) => children }
  return context
}
export function useContext(context) { return context._currentValue }
export function useCallback(fn) { return fn }
export function useEffect() {}
export function useLayoutEffect() {}
export function useMemo(factory) { return factory() }
export function useRef(value) { return { current: value } }
export function useState(value) { return [value, () => {}] }
export function useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() }
`

const reactUrl = 'data:text/javascript;base64,' + Buffer.from(REACT_STUB).toString('base64')
const loaderSource = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'react') return { url: ${JSON.stringify(reactUrl)}, shortCircuit: true }
  return nextResolve(specifier, context)
}
export async function load(url, context, nextLoad) {
  if (url.endsWith('.jsx')) return nextLoad(url, { ...context, format: 'module' })
  return nextLoad(url, context)
}
`
register('data:text/javascript,' + encodeURIComponent(loaderSource))

const diffModule: typeof import('../dist/react/diff/FileDiff.js') = await import(new URL('../dist/react/diff/FileDiff.js', import.meta.url).href)

const {
  FileDiff,
  default: FileDiffDefault,
  hunkRows,
  splitRows,
  unifiedRows,
  renderedHunks,
  isOneSided,
  isValidDiff,
  MAX_RENDERED_LINES,
} = diffModule

// ---------------------------------------------------------------------------
// Small element-tree helpers (no DOM).
// ---------------------------------------------------------------------------

interface VNode {
  type: unknown
  key?: unknown
  props: Record<string, any>
}

interface TCall {
  key: string
  vars: Record<string, unknown> | undefined
}

const testGlobals = globalThis as Record<string, unknown>

/** Render function and forwardRef components with the stubbed hooks until only host nodes remain. */
function renderTree(node: any): any {
  if (node === null || node === undefined) return node
  if (Array.isArray(node)) return node.map(renderTree)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return renderTree(node.type(node.props))
  if (typeof node.type === 'object' && node.type !== null && typeof node.type.render === 'function') {
    return renderTree(node.type.render(node.props, node.props?.ref ?? null))
  }
  const children = node.props?.children
  if (children === undefined) return node
  return { ...node, props: { ...node.props, children: renderTree(children) } }
}

/** Every element in a tree, depth first. */
function elements(node: any, out: VNode[] = []): VNode[] {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) elements(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node as VNode)
  elements(node.props?.children, out)
  return out
}

/** The text content of a node, including nested token spans. */
function textOf(node: any): string {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function hasClass(element: VNode | null | undefined, className: string): boolean {
  const value = element?.props?.className
  return typeof value === 'string' && value.split(' ').includes(className)
}

function findByClass(tree: any, className: string): VNode | undefined {
  return elements(tree).find(element => hasClass(element, className))
}

function findByAttribute(tree: any, attribute: string): VNode | undefined {
  return elements(tree).find(element => Object.hasOwn(element.props ?? {}, attribute))
}

function renderFileDiff(props: Record<string, any>): any {
  return renderTree(FileDiff({ diffStyle: 'auto', ...props } as unknown as Parameters<typeof FileDiff>[0]))
}

function tFor(calls: TCall[]) {
  return (key: string, vars?: Record<string, unknown>) => {
    calls.push({ key, vars })
    return vars === undefined ? key : `${key}:${vars.count}`
  }
}

function withTestPrimitives<T>(primitives: Record<string, unknown>, run: () => T): T {
  const previous = testGlobals.__ATELIER_TEST_PRIMITIVES__
  testGlobals.__ATELIER_TEST_PRIMITIVES__ = primitives
  try {
    return run()
  } finally {
    if (previous === undefined) delete testGlobals.__ATELIER_TEST_PRIMITIVES__
    else testGlobals.__ATELIER_TEST_PRIMITIVES__ = previous
  }
}

const HUNK = { oldStart: 10, oldLines: 3, newStart: 20, newLines: 3, lines: [' ctx', '-old', '+new'] }

function textDiff(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'text',
    path: 'src/view.jsx',
    before: true,
    after: true,
    hunks: [HUNK],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Row numbering.
// ---------------------------------------------------------------------------

test('MAX_RENDERED_LINES is 5000 and the module exposes named and default FileDiff', () => {
  assert.equal(MAX_RENDERED_LINES, 5000)
  assert.equal(typeof FileDiff, 'function')
  assert.equal(FileDiffDefault, FileDiff)
})

test('hunkRows numbers context, deletion, and addition lines', () => {
  const rows = hunkRows(HUNK)
  assert.deepEqual(rows, [
    { kind: 'context', old: 10, new: 20, text: 'ctx' },
    { kind: 'del', old: 11, new: undefined, text: 'old' },
    { kind: 'add', old: undefined, new: 21, text: 'new' },
  ])
})

test('hunkRows keeps numbering independent per hunk', () => {
  const first = hunkRows({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' one', '-two'] })
  const second = hunkRows({ oldStart: 100, oldLines: 2, newStart: 200, newLines: 2, lines: ['+x', ' y'] })
  assert.deepEqual(first.map(row => [row.old, row.new]), [[1, 1], [2, undefined]])
  assert.deepEqual(second.map(row => [row.old, row.new]), [[undefined, 200], [100, 201]])
})

test('hunkRows treats an empty payload line as context and strips the prefix', () => {
  const rows = hunkRows({ oldStart: 5, oldLines: 2, newStart: 5, newLines: 2, lines: [' ', '-'] })
  assert.deepEqual(rows, [
    { kind: 'context', old: 5, new: 5, text: '' },
    { kind: 'del', old: 6, new: undefined, text: '' },
  ])
})

// ---------------------------------------------------------------------------
// Side-by-side pairing.
// ---------------------------------------------------------------------------

test('splitRows pairs a deletion run with the following addition run row by row', () => {
  const rows = splitRows({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: ['-a', '-b', '+x', '+y', '+z'] })
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], { left: { no: 1, text: 'a', kind: 'del' }, right: { no: 1, text: 'x', kind: 'add' } })
  assert.deepEqual(rows[1], { left: { no: 2, text: 'b', kind: 'del' }, right: { no: 2, text: 'y', kind: 'add' } })
  assert.deepEqual(rows[2], { right: { no: 3, text: 'z', kind: 'add' } })
  assert.equal(Object.hasOwn(rows[2], 'left'), false)
})

test('splitRows puts context on both sides and flushes runs in order', () => {
  const rows = splitRows({ oldStart: 3, oldLines: 5, newStart: 7, newLines: 5, lines: ['-a', '+b', ' c', '-d', '+e', '+f'] })
  assert.deepEqual(rows, [
    { left: { no: 3, text: 'a', kind: 'del' }, right: { no: 7, text: 'b', kind: 'add' } },
    {
      left: { no: 4, text: 'c', kind: 'context' },
      right: { no: 8, text: 'c', kind: 'context' },
    },
    { left: { no: 5, text: 'd', kind: 'del' }, right: { no: 9, text: 'e', kind: 'add' } },
    { right: { no: 10, text: 'f', kind: 'add' } },
  ])
})

test('splitRows handles addition-only and deletion-only runs', () => {
  const additions = splitRows({ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ['+a', '+b'] })
  assert.deepEqual(additions, [
    { right: { no: 1, text: 'a', kind: 'add' } },
    { right: { no: 2, text: 'b', kind: 'add' } },
  ])
  const deletions = splitRows({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 0, lines: ['-a', '-b'] })
  assert.deepEqual(deletions, [
    { left: { no: 1, text: 'a', kind: 'del' } },
    { left: { no: 2, text: 'b', kind: 'del' } },
  ])
})

// ---------------------------------------------------------------------------
// Truncation.
// ---------------------------------------------------------------------------

const makeHunk = (count: number) => ({ oldStart: 1, oldLines: count, newStart: 1, newLines: count, lines: Array.from({ length: count }, () => '+x') })

test('renderedHunks keeps hunks under the line budget unchanged', () => {
  const hunks = [makeHunk(3000), makeHunk(2000)]
  const result = renderedHunks(hunks)
  assert.equal(result.truncated, false)
  assert.equal(result.hunks.length, 2)
  assert.equal(result.hunks[0], hunks[0])
  assert.equal(result.hunks[1], hunks[1])
})

test('renderedHunks shortens the straddling hunk and reports truncation', () => {
  const first = makeHunk(3000)
  const second = makeHunk(3000)
  const result = renderedHunks([first, second])
  assert.equal(result.truncated, true)
  assert.equal(result.hunks.length, 2)
  assert.equal(result.hunks[0], first)
  assert.equal(result.hunks[1].lines.length, 2000)
  assert.equal(first.lines.length, 3000)
  assert.equal(second.lines.length, 3000)
})

test('renderedHunks stops after the budget and reports truncation', () => {
  const hunks = [makeHunk(5000), makeHunk(1)]
  const result = renderedHunks(hunks)
  assert.equal(result.truncated, true)
  assert.equal(result.hunks.length, 1)
  assert.equal(result.hunks[0], hunks[0])
})

test('renderedHunks accepts empty hunks and an empty list without truncation', () => {
  const emptyHunk = { oldStart: 1, oldLines: 0, newStart: 1, newLines: 0, lines: [] }
  const result = renderedHunks([emptyHunk])
  assert.deepEqual(result, { hunks: [emptyHunk], truncated: false })
  assert.deepEqual(renderedHunks([]), { hunks: [], truncated: false })
})

// ---------------------------------------------------------------------------
// One-sided detection.
// ---------------------------------------------------------------------------

test('isOneSided is true only for addition-only or deletion-only comparisons', () => {
  const oneSided = (diff: unknown) => isOneSided(diff as Parameters<typeof isOneSided>[0])
  assert.equal(oneSided({ hunks: [{ lines: ['+a'] }] }), true)
  assert.equal(oneSided({ hunks: [{ lines: ['-a'] }] }), true)
  assert.equal(oneSided({ hunks: [{ lines: ['+a', '-b'] }] }), false)
  assert.equal(oneSided({ hunks: [{ lines: [' ctx'] }] }), false)
  assert.equal(oneSided({ hunks: [] }), false)
  assert.equal(oneSided({ hunks: [{ lines: ['+a'] }, { lines: ['-b'] }] }), false)
})

// ---------------------------------------------------------------------------
// FileDiff states.
// ---------------------------------------------------------------------------

test('FileDiff renders loading and missing states through t', () => {
  const calls: TCall[] = []
  const loading = renderFileDiff({ state: 'loading', split: false, wrap: false, retry() {}, t: tFor(calls) })
  assert.equal(hasClass(loading, 'vcs-diff-root'), true)
  // Loading draws the outline of a comparison; only its label reaches the text.
  const shape = findByClass(loading, 'vcs-diff-skeleton')!
  assert.equal(shape.props.role, 'status')
  assert.equal(shape.props['aria-busy'], 'true')
  assert.equal(hasClass(shape, 'vcs-skeleton'), true, 'it shares the delayed fade-in')
  assert.equal(findByClass(loading, 'vcs-diff-status'), undefined, 'no status sentence is shown')
  assert.equal(textOf(loading), 'diff.loading')

  const undefinedState = renderFileDiff({ state: undefined, split: false, wrap: false, retry() {}, t: tFor(calls) })
  assert.equal(textOf(undefinedState), 'diff.loading')

  const missing = renderFileDiff({ state: 'missing', split: false, wrap: false, retry() {}, t: tFor(calls) })
  assert.equal(textOf(missing), 'diff.missing')
  assert.deepEqual(calls.map(call => call.key), ['diff.loading', 'diff.loading', 'diff.missing'])
})

test('FileDiff error state renders an outline retry button and calls retry', () => {
  const calls: TCall[] = []
  let retried = 0
  const tree = renderFileDiff({
    state: 'error',
    split: false,
    wrap: false,
    retry() { retried += 1 },
    t: tFor(calls),
  })
  const button = elements(tree).find(element => element.type === 'button')
  assert.ok(button, 'expected a retry button')
  assert.equal(button.props.type, 'button')
  assert.equal(hasClass(button, 'vcs-diff-retry'), true)
  assert.equal(button.props['data-button-variant'], 'outline')
  assert.equal(button.props['data-button-size'], 'sm')
  assert.equal(textOf(button), 'diff.retry')
  assert.equal(textOf(tree).includes('diff.error'), true)
  button.props.onClick()
  assert.equal(retried, 1)

  // Null or malformed payloads degrade to the retryable error state instead of throwing.
  assert.equal(isValidDiff(null), false)
  assert.equal(isValidDiff({ kind: 'text' }), false)
  assert.equal(isValidDiff({ kind: 'binary', path: 'a.bin' }), true)
  assert.equal(isValidDiff(textDiff()), true)
  for (const invalid of [null, 42, {}, { kind: 'text' }, { kind: 'unknown' }]) {
    const fallback = renderFileDiff({ state: invalid, split: false, wrap: false, retry() { retried += 1 }, t: tFor([]) })
    assert.equal(textOf(fallback).includes('diff.error'), true)
  }
})

test('FileDiff renders binary and oversized notices through t', () => {
  const calls: TCall[] = []
  const t = tFor(calls)
  assert.equal(textOf(renderFileDiff({ state: { kind: 'binary', path: 'img.png' }, split: false, wrap: false, retry() {}, t })), 'diff.binary')
  assert.equal(textOf(renderFileDiff({ state: { kind: 'oversized', path: 'big.txt' }, split: false, wrap: false, retry() {}, t })), 'diff.oversized')
  assert.deepEqual(calls.map(call => call.key), ['diff.binary', 'diff.oversized'])
})

// ---------------------------------------------------------------------------
// Text comparison rendering.
// ---------------------------------------------------------------------------

test('FileDiff unified view renders hunk header, numbers, signs, and token spans', () => {
  const tree = renderFileDiff({ state: textDiff(), split: false, wrap: false, retry() {}, t: tFor([]) })
  const body = findByAttribute(tree, 'data-review-view')!
  assert.equal(body.props['data-review-view'], 'unified')
  assert.equal(body.props['data-review-wrap'], undefined)

  const header = findByAttribute(tree, 'data-diff-hunk-header')!
  assert.equal(textOf(header), '@@ -10,3 +20,3 @@')
  assert.equal(header.props.tabIndex, -1, 'a hunk header is focusable as a navigation stop')

  const rows = elements(tree).filter(element => Object.hasOwn(element.props ?? {}, 'data-diff-line'))
  assert.deepEqual(rows.map(row => row.props['data-diff-line']), ['context', 'del', 'add'])
  assert.equal(hasClass(rows[0], 'vcs-diff-line'), true)
  assert.equal(hasClass(rows[0], 'vcs-diff-context'), true)
  assert.equal(hasClass(rows[1], 'vcs-diff-del'), true)
  assert.equal(hasClass(rows[2], 'vcs-diff-add'), true)
  assert.deepEqual(rows.map(row => textOf(row)), ['1020 ctx', '11-old', '21+new'])
})

test('FileDiff highlights file text via DSH primitives without innerHTML and degrades cleanly without them', () => {
  const state = textDiff({ path: 'a.js', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['+const answer = "yes"'] }] })

  // Without runtime primitives, FileDiff renders plain monospace text safely.
  const plainTree = renderFileDiff({ state, split: false, wrap: false, retry() {}, t: tFor([]) })
  const plainText = findByClass(plainTree, 'vcs-diff-text')!
  assert.equal(textOf(plainText), 'const answer = "yes"')
  assert.equal(Object.hasOwn(plainText.props ?? {}, 'data-diff-code'), false)

  // With DSH primitives seeded, FileDiff renders Shiki token style spans without innerHTML.
  const seededTree = withTestPrimitives({
    languageForPath: (path: string) => (path.endsWith('.js') ? 'typescript' : undefined),
    useCodeHighlighter: (language: string | undefined) => (code: string) => {
      if (language !== 'typescript') return undefined
      return code.split('\n').map(line => (
        line.startsWith('const')
          ? [{ text: 'const', style: { color: 'var(--shiki-token-keyword)' } }, { text: line.slice(5), style: { color: 'var(--shiki-foreground)' } }]
          : [{ text: line, style: { color: 'var(--shiki-foreground)' } }]
      ))
    },
  }, () => renderFileDiff({ state, split: false, wrap: false, retry() {}, t: tFor([]) }))
  for (const element of elements(seededTree)) {
    assert.equal(Object.hasOwn(element.props ?? {}, 'dangerouslySetInnerHTML'), false)
  }
  const text = findByClass(seededTree, 'vcs-diff-text')!
  assert.equal(text.props['data-diff-code'], '')
  assert.equal(textOf(text), 'const answer = "yes"')
  const highlighted = elements(text).filter(element => element.props?.style?.color === 'var(--shiki-token-keyword)')
  assert.equal(highlighted.length, 1)
  assert.equal(textOf(highlighted[0]), 'const')
})

test('unifiedRows merges a rewritten line in place and keeps both numberings rising', () => {
  const hunk = {
    oldStart: 1, oldLines: 4, newStart: 1, newLines: 4,
    lines: [' ctx', '-gone()', '-const size = read(1)', '+const size = read(2)', '+fresh', ' end'],
  }
  const read = (style: Parameters<typeof unifiedRows>[1]) => unifiedRows(hunk, style).map(row => (
    row.kind === 'rewrite' ? `~${row.old}:${row.new}@${row.del},${row.add}` : `${row.row.kind}@${row.line}`))
  assert.deepEqual(read('lines'), ['context@0', 'del@1', 'del@2', 'add@3', 'add@4', 'context@5'])
  assert.deepEqual(read('auto'), ['context@0', 'del@1', '~3:2@2,3', 'add@4', 'context@5'])
})

test('unifiedRows never merges a deletion with an addition of another change or staging side', () => {
  const [del, add] = ['-const size = read(1)', '+const size = read(2)']
  const kinds = (lines: string[], origins?: Array<{ side: 'staged' | 'unstaged'; hunk: number; line: number }>) =>
    unifiedRows({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines, origins }, 'inline').map(row => row.kind)
  const from = (side: 'staged' | 'unstaged') => ({ side, hunk: 0, line: 0 })
  assert.deepEqual(kinds([del, add], [from('staged'), from('staged')]), ['rewrite'])
  assert.deepEqual(kinds([del, add], [from('staged'), from('unstaged')]), ['line', 'line'])
  assert.deepEqual(kinds([del, ' ctx', add]), ['line', 'line', 'line'])
  assert.deepEqual(kinds([add, del]), ['line', 'line'], 'an addition before a deletion belongs to the change above')
})

test('FileDiff draws a rewritten line once, with both numbers, both texts, and each side’s syntax', () => {
  const state = textDiff({ path: 'a.js', hunks: [{ oldStart: 7, oldLines: 1, newStart: 9, newLines: 1, lines: ['-const size = 1', '+const count = 1'] }] })
  const render = (props: Record<string, unknown> = {}) => withTestPrimitives({
    languageForPath: () => 'typescript',
    useCodeHighlighter: () => (code: string) => code.split('\n').map(line => line.split(' ').map((word, at) => (
      { text: at === 0 ? word : ` ${word}`, style: { color: word } }))),
  }, () => renderFileDiff({ state, split: false, wrap: false, retry() {}, t: tFor([]), ...props }))
  const rows = elements(render()).filter(element => Object.hasOwn(element.props ?? {}, 'data-diff-line'))
  assert.deepEqual(rows.map(row => [row.props['data-diff-line'], textOf(row)]), [['rewrite', '79~const sizecount = 1']])
  const colors = (type: string) => elements(rows[0]).filter(element => element.type === type)
    .map(element => elements(element).flatMap(child => child.props?.style?.color ?? []))
  assert.deepEqual(colors('del'), [['size']], 'the old text takes the old line’s tokens')
  assert.deepEqual(colors('ins'), [['count']])

  // Rejected: side by side, each version keeps its own column in every style.
  for (const wrap of [true, false]) {
    const tree = render({ split: true, wrap, diffStyle: 'inline' })
    assert.equal(elements(tree).some(element => element.type === 'del' || element.type === 'ins'), false)
  }
})

test('FileDiff states created, deleted, and unchanged comparisons', () => {
  const cases = [
    { diff: textDiff({ before: false }), key: 'diff.created' },
    { diff: textDiff({ after: false }), key: 'diff.deleted' },
    { diff: textDiff({ hunks: [] }), key: 'diff.unchanged' },
  ]
  for (const entry of cases) {
    const calls: TCall[] = []
    const tree = renderFileDiff({ state: entry.diff, split: false, wrap: false, retry() {}, t: tFor(calls) })
    assert.equal(textOf(findByAttribute(tree, 'data-diff-note')), entry.key)
    assert.equal(calls.some(call => call.key === entry.key), true)
  }
})

test('FileDiff renders coarse and truncation notes with the count', () => {
  const calls: TCall[] = []
  const state = textDiff({
    coarse: true,
    hunks: [makeHunk(3000), makeHunk(3000)],
  })
  const tree = renderFileDiff({ state, split: false, wrap: false, retry() {}, t: tFor(calls), locale: 'en-US' })
  assert.equal(textOf(findByAttribute(tree, 'data-diff-coarse')), 'diff.coarse')
  assert.equal(textOf(findByAttribute(tree, 'data-diff-truncated')), 'diff.truncated.other:5,000')
  assert.deepEqual(calls.find(call => call.key === 'diff.truncated.other')!.vars, { count: '5,000' })
  assert.equal(elements(tree).filter(element => Object.hasOwn(element.props ?? {}, 'data-diff-line')).length, 5000)
})

test('FileDiff split view renders two synced columns', () => {
  const tree = renderFileDiff({ state: textDiff(), split: true, wrap: false, retry() {}, t: tFor([]) })
  const body = findByAttribute(tree, 'data-review-view')!
  assert.equal(body.props['data-review-view'], 'split')
  const columns = elements(tree).filter(element => hasClass(element, 'vcs-diff-column'))
  assert.deepEqual(columns.map(column => column.props['data-diff-side']), ['left', 'right'])
  assert.equal(typeof columns[0].props.onScroll, 'function')
  const sideRows = elements(tree).filter(element => hasClass(element, 'vcs-diff-side-line'))
  assert.equal(sideRows.length, 4)
})

test('FileDiff split with wrap renders split rows in one column', () => {
  const tree = renderFileDiff({ state: textDiff(), split: true, wrap: true, retry() {}, t: tFor([]) })
  const body = findByAttribute(tree, 'data-review-view')!
  assert.equal(body.props['data-review-view'], 'split')
  assert.equal(body.props['data-review-wrap'], true)
  assert.equal(elements(tree).some(element => hasClass(element, 'vcs-diff-column')), false)
  assert.equal(elements(tree).filter(element => hasClass(element, 'vcs-diff-split-line')).length, 2)
})

test('FileDiff falls back to one column for one-sided comparisons', () => {
  const tree = renderFileDiff({
    state: textDiff({ hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+only'] }] }),
    split: true,
    wrap: false,
    retry() {},
    t: tFor([]),
  })
  assert.equal(findByAttribute(tree, 'data-review-view')!.props['data-review-view'], 'unified')
  assert.equal(elements(tree).some(element => hasClass(element, 'vcs-diff-column')), false)
})

// ---------------------------------------------------------------------------
// Unchanged context between hunks.
// ---------------------------------------------------------------------------

/** One change at line 30 of a 60-line file, and that file's full text. */
const MIDDLE_HUNK = {
  oldStart: 27,
  oldLines: 7,
  newStart: 27,
  newLines: 7,
  lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'],
}
const FULL_TEXT = Array.from({ length: 60 }, (_, at) => (at === 29 ? 'new' : `l${at + 1}`))

function contextDiff(context: Record<string, unknown>, props: Record<string, unknown> = {}) {
  return renderFileDiff({
    state: textDiff({ path: 'notes.txt', hunks: [MIDDLE_HUNK], newOid: 'a'.repeat(40) }),
    split: false,
    wrap: true,
    retry() {},
    t: tFor([]),
    context: { lines: null, total: undefined, ranges: [], onExpand() {}, ...context },
    ...props,
  })
}

const gapRows = (tree: any) => elements(tree).filter(element => Object.hasOwn(element.props ?? {}, 'data-diff-gap'))
const gapActions = (row: VNode) => elements(row).filter(element => Object.hasOwn(element.props ?? {}, 'data-gap-action'))
  .map(element => element.props['data-gap-action'])
const contextRows = (tree: any) => elements(tree).filter(element => Object.hasOwn(element.props ?? {}, 'data-diff-context'))

test('FileDiff offers the gap before the first hunk before the full text proves the file length', () => {
  const tree = contextDiff({})
  const rows = gapRows(tree)
  assert.equal(rows.length, 1, 'the gap after the last hunk waits for the line count')
  assert.equal(textOf(rows[0]).includes('context.gapStart.other:26'), true)
  assert.equal(Object.hasOwn(rows[0].props, 'data-diff-stop'), true, 'a gap row is a keyboard stop')
  assert.equal(rows[0].props.tabIndex, -1)
  assert.deepEqual(gapActions(rows[0]), ['up', 'all'])
  assert.equal(Object.hasOwn(findByAttribute(tree, 'data-diff-hunk-header')!.props, 'data-diff-stop'), true)
})

test('FileDiff shows expanded lines with both line numbers and keeps hidden runs behind gap rows', () => {
  const expanded: Array<{ range: unknown; gaps: Array<{ start: number; end: number }> }> = []
  const tree = contextDiff({
    lines: FULL_TEXT,
    total: 60,
    ranges: [[20, 26]],
    onExpand: (range: unknown, gaps: Array<{ start: number; end: number }>) => { expanded.push({ range, gaps }) },
  })
  const rows = gapRows(tree)
  assert.equal(rows.length, 2)
  assert.equal(textOf(rows[0]).includes('context.gapStart.other:19'), true)
  assert.deepEqual(gapActions(rows[0]), ['all'], 'a run of one step or less expands at once')
  assert.equal(textOf(rows[1]).includes('context.gapEnd.other:27'), true)
  assert.deepEqual(gapActions(rows[1]), ['down', 'all'])

  const shown = contextRows(tree)
  assert.equal(shown.length, 7)
  assert.equal(textOf(shown[0]), '2020 l20')
  assert.equal(Object.hasOwn(shown[0].props, 'data-diff-row-seq'), false, 'expanded lines are outside the staging rows')
  assert.equal(elements(shown[0]).some(element => Object.hasOwn(element.props ?? {}, 'data-stage-row-seq')), false)

  const down = elements(rows[1]).find(element => element.props?.['data-gap-action'] === 'down')!
  down.props.onClick()
  assert.deepEqual(expanded[0].range, [34, 53])
  assert.deepEqual(expanded[0].gaps.map(gap => [gap.start, gap.end]), [[1, 26], [34, 60]])
})

test('FileDiff says why a gap cannot expand and offers a retry only after a failed read', () => {
  const binary = gapRows(contextDiff({ blocked: 'binary', ranges: [[1, 5]] }))
  assert.equal(binary.length, 1)
  assert.equal(textOf(binary[0]).includes('context.binary'), true)
  assert.deepEqual(gapActions(binary[0]), [])

  let retried = 0
  const failed = gapRows(contextDiff({ blocked: 'error', onRetry: () => { retried += 1 } }))
  const retry = elements(failed[0]).find(element => element.type === 'button')!
  assert.equal(textOf(retry), 'diff.retry')
  retry.props.onClick()
  assert.equal(retried, 1)
  assert.equal(elements(gapRows(contextDiff({ blocked: 'changed' }))[0]).some(element => element.type === 'button'), false)
})

test('FileDiff draws gap rows in both columns with controls on the left only', () => {
  const tree = contextDiff({ lines: FULL_TEXT, total: 60, ranges: [[25, 26]] }, { split: true, wrap: false })
  const rows = gapRows(tree)
  assert.equal(rows.length, 4, 'each column draws both gaps')
  assert.equal(rows.flatMap(gapActions).length, 4, 'two gaps with two controls each, all in the left column')
  const sides = contextRows(tree).map(row => row.props['data-diff-side'])
  assert.deepEqual(sides, ['left', 'left', 'right', 'right'])
})

test('FileDiff reads a whole file from its first line to its last, with placeholders until the text arrives', () => {
  const before = contextDiff({ whole: true })
  assert.equal(gapRows(before).length, 0, 'the gap the hunks prove is drawn as lines at once')
  const placeholders = contextRows(before)
  assert.equal(placeholders.length, 26)
  assert.equal(placeholders.every(row => row.props['aria-busy'] === 'true'), true)

  const after = contextDiff({ whole: true, lines: FULL_TEXT, total: 60 })
  assert.equal(gapRows(after).length, 0)
  const lines = contextRows(after)
  assert.equal(lines.length, 53)
  assert.equal(textOf(lines[0]), '11 l1')
  assert.equal(textOf(lines.at(-1)), '6060 l60')
  assert.notEqual(findByAttribute(after, 'data-diff-hunk-header'), undefined, 'the hunk header stays in place')

  // Rejected: a file that cannot be filled says why, read whole or not.
  const blocked = gapRows(contextDiff({ whole: true, blocked: 'binary' }))
  assert.equal(blocked.length, 1)
  assert.equal(textOf(blocked[0]).includes('context.binary'), true)
  assert.equal(contextRows(contextDiff({ whole: true, blocked: 'conflict', ranges: [[1, 5]] })).length, 0)
})

test('FileDiff keeps the runs a whole file cannot fit under the line cap behind gap rows that say so', () => {
  // A 6,000-line file changed near its end: the run after the hunk fits, the run before it does not.
  const total = 6000
  const hunk = { oldStart: 5990, oldLines: 7, newStart: 5990, newLines: 7, lines: [' a', ' b', ' c', '-old', '+new', ' d', ' e', ' f'] }
  const text = Array.from({ length: total }, (_, at) => `l${at + 1}`)
  const tree = contextDiff({ whole: true, lines: text, total }, {
    state: textDiff({ path: 'notes.txt', hunks: [hunk], newOid: 'a'.repeat(40) }),
  })
  const rows = gapRows(tree)
  assert.equal(rows.length, 1)
  assert.match(textOf(rows[0]), /context\.gapStart\.other:5,?989/u)
  assert.equal(findByAttribute(rows[0], 'data-gap-blocked')!.props['data-gap-blocked'], 'capped')
  assert.deepEqual(gapActions(rows[0]), [], 'a whole-file reading offers no steps past the cap')
  assert.equal(contextRows(tree).length, 4)
})

test('FileDiff says when the node budget keeps a whole-file reading to its changes', () => {
  const limited = contextDiff({ limited: 'stream', lines: FULL_TEXT, total: 60 })
  assert.equal(textOf(findByAttribute(limited, 'data-diff-whole-limit')), 'context.wholeStream')
  assert.deepEqual(gapActions(gapRows(limited)[0]), ['up', 'all'], 'the file keeps its own gap controls')
  assert.equal(findByAttribute(contextDiff({ lines: FULL_TEXT, total: 60 }), 'data-diff-whole-limit'), undefined)
})

test('FileDiff has no gaps without a context or when the comparison is cut at the line cap', () => {
  assert.equal(gapRows(renderFileDiff({ state: textDiff({ hunks: [MIDDLE_HUNK] }), split: false, wrap: true, retry() {}, t: tFor([]) })).length, 0)
  const long = { ...MIDDLE_HUNK, lines: [...MIDDLE_HUNK.lines, ...Array.from({ length: MAX_RENDERED_LINES }, () => ' x')] }
  assert.equal(gapRows(contextDiff({}, { state: textDiff({ hunks: [long], newOid: 'a'.repeat(40) }) })).length, 0)
})

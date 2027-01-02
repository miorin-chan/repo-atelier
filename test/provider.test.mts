import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

import type { AtelierPrimitives } from '../dist/react/primitives.js'
import { withHarness } from './.helpers/keyboard-harness.mts'
import type { FakeElement, Harness } from './.helpers/keyboard-harness.mts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

async function loadProviderSuite(harness: Harness): Promise<Record<string, any>> {
  const built = await build({
    stdin: {
      contents: `
        export * from './src/react/shell.ts'
        export { useLanguageForPath } from './src/react/primitives.ts'
        export { AllRepositoriesIcon } from './src/react/ui.tsx'
        export { Graph } from './src/react/history/Graph.tsx'
      `,
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom'],
  })
  const mod: { exports: Record<string, any> } = { exports: {} }
  const req = (id: string) => {
    if (id === 'react') return harness.react
    if (id === 'react/jsx-runtime') return harness.jsxRuntime
    throw new Error(`Unexpected external import: ${id}`)
  }
  const fn = new Function('require', 'module', 'exports', built.outputFiles[0].text)
  fn(req, mod, mod.exports)
  return mod.exports
}

test('AtelierProvider isolates sibling theme prefixes and primitives, inherits omitted props, and honors explicit null', async () => {
  await withHarness(async harness => {
    const {
      AtelierProvider,
      AllRepositoriesIcon,
      Graph,
      Tooltip,
      useAtelierPrimitives,
      useAtelierTokenPrefix,
      useHasHostTooltip,
      useLanguageForPath,
      useTokenVar,
    } = await loadProviderSuite(harness)
    const { react, document } = harness
    const h = react.createElement

    const neutralLayout = {
      paths: [{ color: 0, neutral: true, points: [{ x: 10, y: 0.5 }, { x: 10, y: 1.5 }] }],
      links: [],
      dots: [{ center: { x: 10, y: 0.5 }, color: 0, neutral: false, type: 'head' }],
    }

    function Probe({ id }: { id: string }) {
      const prefix = useAtelierTokenPrefix()
      const tv = useTokenVar()
      const hasTip = useHasHostTooltip()
      const langOf = useLanguageForPath()
      const primitives = useAtelierPrimitives()
      return h(
        'div',
        {
          id,
          'data-prefix': prefix,
          'data-bg': tv('alias-bg-base'),
          'data-has-tip': String(hasTip),
          'data-lang': langOf('main.ts') ?? 'none',
          'data-has-primitives': String(primitives !== null),
        },
        h(AllRepositoriesIcon),
        h(Graph, { layout: neutralLayout, first: 0, last: 2, width: 24 }),
        h(Tooltip, { label: 'Tip' }, h('button', { id: `${id}-btn` }, 'x')),
      )
    }

    const HostTipA = ({ label, children }: { label: string; children: any }) => react.cloneElement(children, { 'data-tip-host': `A:${label}` })
    const HostTipB = ({ label, children }: { label: string; children: any }) => react.cloneElement(children, { 'data-tip-host': `B:${label}` })
    const primitivesA: AtelierPrimitives = { Tooltip: HostTipA, languageForPath: (path: string) => (path.endsWith('.ts') ? 'ts-a' : undefined) }
    const primitivesB: AtelierPrimitives = { Tooltip: HostTipB, languageForPath: (path: string) => (path.endsWith('.ts') ? 'ts-b' : undefined) }

    harness.mount(h(
      'div',
      null,
      h(Probe, { id: 'default' }),
      h(
        AtelierProvider,
        { tokenPrefix: '--host-a', primitives: primitivesA },
        h(Probe, { id: 'a' }),
        h(AtelierProvider, { tokenPrefix: '--host-a-nested' }, h(Probe, { id: 'a-inherit-primitives' })),
        h(AtelierProvider, { primitives: null }, h(Probe, { id: 'a-reset-primitives' })),
      ),
      h(
        AtelierProvider,
        { tokenPrefix: '--host-b-', primitives: primitivesB },
        h(Probe, { id: 'b' }),
      ),
    ))

    const read = (id: string) => document.body.querySelector(`[id="${id}"]`)!
    const readBtn = (id: string) => document.body.querySelector(`[id="${id}-btn"]`)!
    const elementsByTag = (root: FakeElement, tag: string): FakeElement[] => {
      const found: FakeElement[] = []
      const visit = (node: FakeElement) => {
        for (const child of node.children ?? []) {
          if (typeof child === 'object' && child !== null && 'tagName' in child) {
            if (child.tagName === tag.toUpperCase()) found.push(child)
            visit(child)
          }
        }
      }
      visit(root)
      return found
    }
    const iconRectFill = (id: string) => elementsByTag(read(id), 'rect').at(-1)!.props.fill
    const graphDotFill = (id: string) => read(id).querySelector('.vcs-graph-dot')!.props.fill

    // Default outside any provider.
    assert.equal(read('default').attributes.get('data-prefix'), '--atelier-')
    assert.equal(read('default').attributes.get('data-bg'), 'var(--atelier-alias-bg-base)')
    assert.equal(read('default').attributes.get('data-has-tip'), 'false')
    assert.equal(read('default').attributes.get('data-lang'), 'none')
    assert.equal(readBtn('default').attributes.get('title'), 'Tip')
    assert.equal(iconRectFill('default'), 'var(--atelier-alias-bg-base)')
    assert.equal(graphDotFill('default'), 'var(--atelier-alias-bg-base)')

    // Sibling A and sibling B stay completely isolated.
    assert.equal(read('a').attributes.get('data-prefix'), '--host-a-')
    assert.equal(read('a').attributes.get('data-bg'), 'var(--host-a-alias-bg-base)')
    assert.equal(read('a').attributes.get('data-has-tip'), 'true')
    assert.equal(read('a').attributes.get('data-lang'), 'ts-a')
    assert.equal(readBtn('a').attributes.get('data-tip-host'), 'A:Tip')
    assert.equal(iconRectFill('a'), 'var(--host-a-alias-bg-base)')
    assert.equal(graphDotFill('a'), 'var(--host-a-alias-bg-base)')

    assert.equal(read('b').attributes.get('data-prefix'), '--host-b-')
    assert.equal(read('b').attributes.get('data-bg'), 'var(--host-b-alias-bg-base)')
    assert.equal(read('b').attributes.get('data-has-tip'), 'true')
    assert.equal(read('b').attributes.get('data-lang'), 'ts-b')
    assert.equal(readBtn('b').attributes.get('data-tip-host'), 'B:Tip')
    assert.equal(iconRectFill('b'), 'var(--host-b-alias-bg-base)')
    assert.equal(graphDotFill('b'), 'var(--host-b-alias-bg-base)')

    // Omitted primitives inherit from enclosing provider.
    assert.equal(read('a-inherit-primitives').attributes.get('data-prefix'), '--host-a-nested-')
    assert.equal(read('a-inherit-primitives').attributes.get('data-lang'), 'ts-a')
    assert.equal(readBtn('a-inherit-primitives').attributes.get('data-tip-host'), 'A:Tip')
    assert.equal(graphDotFill('a-inherit-primitives'), 'var(--host-a-nested-alias-bg-base)')

    // Explicit null overrides enclosing provider back to local fallbacks while keeping inherited prefix.
    assert.equal(read('a-reset-primitives').attributes.get('data-prefix'), '--host-a-')
    assert.equal(read('a-reset-primitives').attributes.get('data-has-tip'), 'false')
    assert.equal(read('a-reset-primitives').attributes.get('data-lang'), 'none')
    assert.equal(readBtn('a-reset-primitives').attributes.get('title'), 'Tip')

    // __ATELIER_TEST_PRIMITIVES__ keeps priority over context.
    const testGlobals = globalThis as Record<string, unknown>
    const previous = testGlobals.__ATELIER_TEST_PRIMITIVES__
    testGlobals.__ATELIER_TEST_PRIMITIVES__ = primitivesB
    try {
      harness.mount(h(
        AtelierProvider,
        { tokenPrefix: '--host-a-', primitives: primitivesA },
        h(Probe, { id: 'override' }),
      ))
      assert.equal(read('override').attributes.get('data-lang'), 'ts-b')
      assert.equal(readBtn('override').attributes.get('data-tip-host'), 'B:Tip')
    } finally {
      if (previous === undefined) delete testGlobals.__ATELIER_TEST_PRIMITIVES__
      else testGlobals.__ATELIER_TEST_PRIMITIVES__ = previous
    }
  })
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClientModule, withHarness } from './.helpers/keyboard-harness.mts'

test('usePreflightInspection retains previous data, aborts stale queries, and avoids stale answers on revert', async () => {
  await withHarness(async harness => {
    const { usePreflightInspection } = await loadClientModule('src/react/usePreflightInspection.ts', harness)
    const { react } = harness
    const pending = new Map<string, { resolve: (value: string) => void; signal: AbortSignal }>()
    const seen: unknown[] = []

    const inspect = (query: string, signal: AbortSignal) => new Promise<string>(resolve => {
      pending.set(query, { resolve, signal })
    })

    function Probe({ scopeKey, query }: { scopeKey: string; query: string }) {
      const state = usePreflightInspection({ scopeKey, query, inspect })
      seen.push(state)
      return null
    }

    harness.mount(react.createElement(Probe, { scopeKey: 's1', query: 'A' }))
    const reqA1 = pending.get('A')!
    reqA1.resolve('ans-A1')
    await harness.settle()
    assert.deepEqual(seen.at(-1), { previous: 'ans-A1', current: { status: 'ready', data: 'ans-A1' } })

    harness.mount(react.createElement(Probe, { scopeKey: 's1', query: 'B' }))
    assert.deepEqual(seen.at(-1), { previous: 'ans-A1', current: undefined })
    const reqB = pending.get('B')!

    // Reverting back to A aborts B and never exposes ans-A1 before the fresh check settles?
    // Even if query equals 'A', a new scope/query clears until settled.
    harness.mount(react.createElement(Probe, { scopeKey: 's2', query: 'A' }))
    assert.equal(reqB.signal.aborted, true)
    assert.deepEqual(seen.at(-1), { previous: undefined, current: undefined })
    pending.get('A')!.resolve('ans-A2')
    await harness.settle()
    assert.deepEqual(seen.at(-1), { previous: 'ans-A2', current: { status: 'ready', data: 'ans-A2' } })
  })
})

test('Dialog inherits IME Escape guard from ModalDialog', async () => {
  await withHarness(async harness => {
    const { Dialog } = await loadClientModule('src/react/Dialog.tsx', harness)
    const { react, document } = harness
    let cancels = 0
    harness.mount(react.createElement(Dialog, {
      titleId: 'd-title',
      title: 'Test',
      busy: false,
      onCancel: () => { cancels += 1 },
      onSubmit: () => {},
    }, react.createElement('input', { id: 'name', 'data-autofocus': '' })))
    const input = document.body.querySelector('[id="name"]')!
    harness.keyDown(input, 'Escape', { isComposing: true })
    harness.keyDown(input, 'Escape', { keyCode: 229 })
    assert.equal(cancels, 0)
    harness.keyDown(input, 'Escape')
    assert.equal(cancels, 1)
  })
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { PointMenu } from '../dist/react/PointMenu.js'

test('point menus ignore unrelated scrolling but dismiss when the panel or its contents scroll', async t => {
  const { window } = new JSDOM(`
    <aside></aside>
    <main><div class="vcs-root"><section></section><div id="mount"></div></div></main>
  `, { pretendToBeVisual: true })
  const { document } = window
  const globals = {
    window, document, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame,
  }
  const store = globalThis as Record<string, unknown>
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else delete store[key]
    })
  }
  const root = createRoot(document.querySelector('#mount')!)
  const onClose = t.mock.fn()
  try {
    await act(() => root.render(createElement(PointMenu, {
      point: { x: 10, y: 20 }, estimate: { width: 100, height: 80 }, kind: 'commit', label: 'Commit', onClose, children: null,
    })))
    const scroll = (target: EventTarget) => target.dispatchEvent(new window.Event('scroll'))
    scroll(document.querySelector('aside')!)
    assert.equal(onClose.mock.callCount(), 0, 'the conversation can follow incoming messages')
    scroll(document.querySelector('section')!)
    scroll(document.querySelector('main')!)
    scroll(document)
    assert.deepEqual(onClose.mock.calls.map(call => call.arguments), [[false], [false], [false]])
  } finally {
    await act(() => root.unmount())
    window.close()
  }
})

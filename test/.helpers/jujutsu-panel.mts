/** Exercise the real React panel and request client with a per-test HTTP host. */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import * as react from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { loadClientModule, t } from './keyboard-harness.mts'

const { act } = react
const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', { react, jsxRuntime })

export async function mountPanel(context, scopeId, fetch, width = 1000, initial = {}) {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { document } = window
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => width })
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 640 })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  // The keyboard harness replaces only CodeMirror, whose layout jsdom cannot measure.
  const editors = []
  const globals = { window, document, fetch, IS_REACT_ACT_ENVIRONMENT: true, sessionStorage: window.sessionStorage,
    // Keep the watch stream idle. The no-EventSource fallback queues a
    // separate catch-up read 160 ms after mount, racing slow dialog tests.
    EventSource: class extends window.EventTarget {
      constructor() { super(); stream = this }
      close() {}
    },
    __TEST_EDITOR__(options) {
      editors.push({ text: options.text, readOnly: options.readOnly })
      return { text: () => options.text, position: () => ({ line: 1, top: 0 }), focus: () => options.parent.focus(),
        setDisk() {}, showLine() {}, configure() {}, destroy() {} }
    },
    HTMLElement: window.HTMLElement, Node: window.Node, Element: window.Element, requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame }
  let stream
  const saved = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main'))
  context.after(async () => {
    await act(() => root.unmount())
    window.close()
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key])
      else delete globalThis[key]
    }
  })
  const mount = (props = {}) => act(async () => {
    root.render(react.createElement(RepoAtelier, { scopeId, sessionScope: true, locale: 'en', t, ...props }))
  })
  await mount(initial)
  const query = selector => document.querySelector(selector)
  const click = element => act(async () => element.click())
  const action = id => query(`[data-change-action="${id}"]`)
  const choose = async id => {
    const button = action(id)
    assert.ok(button, `expected menu action ${id}`)
    await click(button)
  }
  const fill = (control, text) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value').set.call(control, text)
    control.dispatchEvent(new window.Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  const escape = async element => {
    await act(async () => { element.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) })
  }
  const checkboxes = () => [...document.querySelectorAll('.vcs-checkout-menu [role="menuitemcheckbox"]')]
  const toggleWorkspaces = async (...names) => {
    await click(query('.vcs-checkout-button'))
    for (const name of names) {
      const checkbox = checkboxes().find(item => item.querySelector('.vcs-menu-item-name').textContent === name)
      assert.ok(checkbox, `expected workspace ${name}`)
      await click(checkbox)
    }
    await click(query('.vcs-checkout-button'))
  }
  const notice = () => query('.vcs-panel-result')?.textContent
  const invalidate = domains => act(async () => {
    stream.dispatchEvent(new window.MessageEvent('invalidate', { data: JSON.stringify({ domains }) }))
  })
  return { mount, query, click, action, choose, fill, escape, checkboxes, toggleWorkspaces, notice, editors, invalidate }
}

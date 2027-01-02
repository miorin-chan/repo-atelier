/** Exercise the real React panel and request client with a per-test HTTP host. */
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { JSDOM } from 'jsdom'
import * as react from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { loadClientModule, t } from './keyboard-harness.mts'

const { act } = react
const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', { react, jsxRuntime })

export async function mountPanel(
  context: TestContext,
  scopeId: string,
  fetch: (url: any, init?: any) => Promise<any>,
  width = 1000,
  initial: Record<string, any> = {},
) {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { document } = window
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => width })
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 640 })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  // The keyboard harness replaces only CodeMirror, whose layout jsdom cannot measure.
  const editors: Array<{ text: string; readOnly: boolean }> = []
  let stream: any
  const globals: Record<string, any> = { window, document, fetch, IS_REACT_ACT_ENVIRONMENT: true, sessionStorage: window.sessionStorage,
    // Keep the watch stream idle. The no-EventSource fallback queues a
    // separate catch-up read 160 ms after mount, racing slow dialog tests.
    EventSource: class extends window.EventTarget {
      constructor() { super(); stream = this }
      close() {}
    },
    __TEST_EDITOR__(options: any) {
      editors.push({ text: options.text, readOnly: options.readOnly })
      return { text: () => options.text, position: () => ({ line: 1, top: 0 }), focus: () => options.parent.focus(),
        setDisk() {}, showLine() {}, configure() {}, destroy() {} }
    },
    HTMLElement: window.HTMLElement, Node: window.Node, Element: window.Element, requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame }
  const saved = Object.getOwnPropertyDescriptors(globalThis) as Record<string, PropertyDescriptor | undefined>
  Object.assign(globalThis, globals)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main')!)
  context.after(async () => {
    await act(() => root.unmount())
    window.close()
    for (const key of Object.keys(globals)) {
      const descriptor = saved[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
  })
  const mount = (props: Record<string, any> = {}) => act(async () => {
    root.render(react.createElement(RepoAtelier, { scopeId, sessionScope: true, locale: 'en', t, ...props }))
  })
  await mount(initial)
  const query = (selector: string): any => document.querySelector(selector)
  const click = (element: any) => act(async () => element.click())
  const action = (id: string): any => query(`[data-change-action="${id}"]`)
  const choose = async (id: string) => {
    const button = action(id)
    assert.ok(button, `expected menu action ${id}`)
    await click(button)
  }
  const fill = (control: any, text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, text)
    control.dispatchEvent(new window.Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  const escape = async (element: any) => {
    await act(async () => { element.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) })
  }
  const checkboxes = (): any[] => [...document.querySelectorAll('.vcs-checkout-menu [role="menuitemcheckbox"]')]
  const toggleWorkspaces = async (...names: string[]) => {
    await click(query('.vcs-checkout-button'))
    for (const name of names) {
      const checkbox = checkboxes().find(item => item.querySelector('.vcs-menu-item-name').textContent === name)
      assert.ok(checkbox, `expected workspace ${name}`)
      await click(checkbox)
    }
    await click(query('.vcs-checkout-button'))
  }
  const notice = (): string | undefined => query('.vcs-panel-result')?.textContent
  const invalidate = (domains: string[]) => act(async () => {
    stream.dispatchEvent(new window.MessageEvent('invalidate', { data: JSON.stringify({ domains }) }))
  })
  return { mount, query, click, action, choose, fill, escape, checkboxes, toggleWorkspaces, notice, editors, invalidate }
}

/** Exercise the working-copy action in React DOM, including the actual HTTP client. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as react from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { createRoot } from 'react-dom/client'

import { JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import { loadClientModule, t } from './.helpers/keyboard-harness.mts'

const { act } = react
const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', { react, jsxRuntime })
const scopeId = 'session-jj'
const repo = '/source tree'
const sibling = '/review'
const head = 'a'.repeat(40)
const child = 'b'.repeat(40)
const impact = { workspace: 'default', head, changeId: 'parent', conflict: false, immutable: false, affectedWorkspaces: [] }
const result = { head: child, changeId: 'newchild', conflict: false }

async function panel(context, { inspect = () => impact, write, enclosing = true, newChange = true } = {}) {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { document } = window
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 1000 })
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 640 })
  const calls = []
  const reads = []
  const unexpected = []
  let current = impact
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    if (pathname === '/api/vcs.change') {
      if (init.method === 'GET') {
        calls.push({ method: 'GET', ...Object.fromEntries(searchParams) })
        return Response.json(await inspect(init.signal))
      }
      calls.push({ method: init.method, ...JSON.parse(init.body) })
      if (write) return write()
      current = result
      return Response.json(result)
    }
    const preview = searchParams.get('worktree') === sibling
    const commit = { sha: current.head, changeId: current.changeId, author: 'Ada', authorTime: 1700000000000,
      subject: current.changeId, parents: current.head === child ? [head] : [], refs: [], workingCopy: true }
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo, repositories: [{
        path: repo, name: 'source tree', enclosing, capabilities: { ...JUJUTSU_CAPABILITIES, newChange },
        worktrees: [{ path: repo, name: 'default', head: current.head }, { path: sibling, name: 'review', head: 'c'.repeat(40) }],
      }] })
      case '/api/vcs.status':
        reads.push(searchParams.get('readOnly'))
        return Response.json({ defaultNode: '@', capabilities: JUJUTSU_CAPABILITIES, workingCopy: {
          node: '@', commitId: preview ? 'c'.repeat(40) : current.head, changeId: preview ? 'other' : current.changeId,
          refs: [], summary: { changed: 0, added: 0, deleted: 0 },
        } })
      case '/api/vcs.log': return Response.json({ commits: current.head === head ? [commit] : [commit,
        { ...commit, sha: head, subject: 'parent', changeId: 'parent', parents: [], workingCopy: false }] })
      case '/api/vcs.commit': return Response.json({ commit: { ...commit, files: [] } })
    }
    unexpected.push([init.method, pathname])
    return new Response(null, { status: 404 })
  }
  const globals = { window, document, fetch, IS_REACT_ACT_ENVIRONMENT: true, sessionStorage: window.sessionStorage,
    HTMLElement: window.HTMLElement, Node: window.Node, Element: window.Element, requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame }
  const saved = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const root = createRoot(document.querySelector('main'))
  context.after(async () => {
    await act(() => root.unmount())
    window.close()
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key])
      else delete globalThis[key]
    }
    assert.deepEqual(unexpected, [])
    assert.ok(reads.length > 0 && reads.every(value => value === '1'), 'all status reads bypass snapshots')
  })
  const mount = (props = {}) => act(async () => {
    root.render(react.createElement(RepoAtelier, { scopeId, sessionScope: true, locale: 'en', t, ...props }))
  })
  await mount()
  const query = selector => document.querySelector(selector)
  const start = () => query('.vcs-new-change')
  const click = (element = start()) => act(async () => element.click())
  const notice = () => query('.vcs-panel-result')?.textContent
  return { calls, reads, mount, query, start, click, notice }
}

test('new change inspects and writes once, then selects the child without taking another snapshot', async context => {
  const pending = Promise.withResolvers()
  const { query, reads, start, calls, notice } = await panel(context, { inspect: () => pending.promise })
  assert.equal(start().getAttribute('aria-label'), 'change.newHint')
  await act(async () => { start().click(); start().click() })
  assert.equal(start().getAttribute('aria-busy'), 'true')
  assert.deepEqual(calls, [{ method: 'GET', scopeId, repo, selected: repo, head }])
  await act(async () => pending.resolve(impact))
  assert.deepEqual(calls.slice(1), [{ method: 'POST', scopeId, repo, selected: [repo], head, workspace: 'default', action: 'new' }])
  assert.deepEqual(reads, ['1', '1'])
  assert.ok(!query('.vcs-dialog'))
  assert.match(notice(), /change.created.*newchild/u)
  assert.match(query('.vcs-working-copy-row[aria-current="true"]').textContent, /newchild/u)
})

for (const options of [{ enclosing: false }, { newChange: false }]) {
  test(`new change is hidden for ${JSON.stringify(options)}`, async context => {
    const { query, start } = await panel(context, options)
    assert.ok(query('.vcs-checkout-button'))
    assert.ok(!start())
  })
}

test('an unchecked workspace at risk blocks even the conflict prompt and sends no write', async context => {
  const { calls, click, query, notice } = await panel(context, {
    inspect: () => ({ ...impact, conflict: true, affectedWorkspaces: ['review', 'docs'] }),
  })
  await click()
  assert.match(notice(), /change.shared.*review.*docs/u)
  assert.ok(!query('.vcs-dialog'))
  assert.deepEqual(calls.map(call => call.method), ['GET'])
})

test('a selection change during inspection invalidates its response even if the old selection is restored', async context => {
  const pending = Promise.withResolvers()
  const { calls, click, query, start } = await panel(context, { inspect: () => pending.promise })
  await click()
  await click(query('.vcs-checkout-button'))
  const second = () => document.querySelectorAll('.vcs-checkout-menu [role="menuitemcheckbox"]')[1]
  await click(second())
  assert.ok(!start())
  await click(second())
  assert.ok(start())
  await act(async () => pending.resolve(impact))
  assert.deepEqual(calls.map(call => call.method), ['GET'])
})

test('a hidden session cannot submit a late inspection', async context => {
  const pending = Promise.withResolvers()
  const { calls, click, mount } = await panel(context, { inspect: () => pending.promise })
  await click()
  await mount({ visible: false })
  await act(async () => pending.resolve(impact))
  assert.deepEqual(calls.map(call => call.method), ['GET'])
})

test('a workspace that joined after inspection is named without submitting twice', async context => {
  const { calls, click, notice } = await panel(context, {
    write: () => Response.json({ error: { code: 'worktree-protected', affectedWorkspaces: ['review'] } }, { status: 409 }),
  })
  await click()
  assert.match(notice(), /change.shared.*review/u)
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST'])
})

test('an incomplete inspection never grants write access', async context => {
  const { calls, click, notice } = await panel(context, { inspect: () => ({ ...impact, conflict: undefined }) })
  await click()
  assert.equal(notice(), 'change.protected')
  assert.deepEqual(calls.map(call => call.method), ['GET'])
})

test('an incomplete write response cannot claim creation succeeded', async context => {
  const { calls, click, notice } = await panel(context, { write: () => Response.json({}) })
  await click()
  assert.equal(notice(), 'change.partial')
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST'])
})

test('conflicting @ requires explicit confirmation and an expired submission closes without replay', async context => {
  const { calls, click, query, notice, reads, start } = await panel(context, {
    inspect: () => ({ ...impact, conflict: true }),
    write: () => Response.json({ error: { code: 'worktree-stale' } }, { status: 409 }),
  })
  await click()
  assert.match(query('.vcs-dialog').textContent, /change.conflict.*default.*parent/u)
  assert.ok(document.activeElement === query('.vcs-dialog [data-autofocus]'))
  await click(document.activeElement)
  await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) })
  assert.ok(document.activeElement === start(), 'cancel restores focus to the new change button')
  assert.deepEqual(calls.map(call => call.method), ['GET'])
  await click()
  await click(query('.vcs-dialog [type="submit"]'))
  assert.ok(!query('.vcs-dialog'))
  assert.equal(notice(), 'change.stale')
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET', 'POST'])
  assert.deepEqual(reads, ['1', '1'])
})

for (const [code, message] of [['worktree-protected', 'change.protected'], ['worktree-partial', 'change.partial'],
  ['worktree-failed', 'change.failed'], ['network', 'change.partial']]) {
  test(`new change reports ${code} without replaying the request`, async context => {
    const { calls, click, notice } = await panel(context, { write: () => {
      if (code === 'network') throw new Error('connection lost')
      return Response.json({ error: { code } }, { status: 409 })
    } })
    await click()
    assert.equal(notice(), message)
    assert.deepEqual(calls.map(call => call.method), ['GET', 'POST'])
  })
}

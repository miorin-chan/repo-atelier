/** Exercise the working-copy action in React DOM, including the actual HTTP client. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import * as react from 'react'
import * as jsxRuntime from 'react/jsx-runtime'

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
const target = 'd'.repeat(40)
const rewritten = 'e'.repeat(40)
const selected = { ...impact, target, targetChangeId: 'original', description: 'Title\n\nBody\n', targetConflict: false,
  targetImmutable: false, descendants: 3, rewriteWorkspaces: [], mayAbandon: false, fingerprint: 'f'.repeat(64) }

async function panel(context, { inspect = () => impact, write, enclosing = true, newChange = true, changeTargets = false } = {}) {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { document } = window
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 1000 })
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 640 })
  const calls = []
  const reads = []
  const unexpected = []
  let current = impact
  let selectedSha = target
  let description = selected.description
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    if (pathname === '/api/vcs.change') {
      if (init.method === 'GET') {
        calls.push({ method: 'GET', ...Object.fromEntries(searchParams) })
        return Response.json(await inspect(init.signal, searchParams.get('target')))
      }
      calls.push({ method: init.method, ...JSON.parse(init.body) })
      if (write) return write()
      const request = calls.at(-1)
      if (request.action === 'describe') {
        description = request.description
        selectedSha = rewritten
        current = { ...impact, head: child }
      } else current = result
      if (request.target) return Response.json({ ...current, target: selectedSha,
        targetChangeId: selected.targetChangeId, descendants: selected.descendants })
      return Response.json(result)
    }
    const preview = searchParams.get('worktree') === sibling
    const commit = { sha: current.head, changeId: current.changeId, author: 'Ada', authorTime: 1700000000000,
      subject: current.changeId, parents: current.head === child ? [head] : [], refs: [], workingCopy: true }
    const historical = { ...commit, sha: selectedSha, subject: description.split('\n')[0], changeId: selected.targetChangeId,
      parents: [], workingCopy: false, refs: [{ kind: 'bookmark', name: 'draft' }, { kind: 'tag', name: 'v1' }] }
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo, repositories: [{
        path: repo, name: 'source tree', enclosing, capabilities: { ...JUJUTSU_CAPABILITIES, newChange, changeTargets },
        worktrees: [{ path: repo, name: 'default', head: current.head }, { path: sibling, name: 'review', head: 'c'.repeat(40) }],
      }] })
      case '/api/vcs.status':
        reads.push(searchParams.get('readOnly'))
        return Response.json({ defaultNode: '@', capabilities: JUJUTSU_CAPABILITIES, workingCopy: {
          node: '@', commitId: preview ? 'c'.repeat(40) : current.head, changeId: preview ? 'other' : current.changeId,
          refs: [], summary: { changed: 0, added: 0, deleted: 0 },
        } })
      case '/api/vcs.log': return Response.json({ commits: [{ ...commit, parents: [historical.sha] }, historical] })
      case '/api/vcs.commit': return Response.json({ commit: { ...(searchParams.get('sha') === selectedSha ? historical : commit), files: [] } })
    }
    unexpected.push([init.method, pathname])
    return new Response(null, { status: 404 })
  }
  const globals = { window, document, fetch, IS_REACT_ACT_ENVIRONMENT: true, sessionStorage: window.sessionStorage,
    HTMLElement: window.HTMLElement, Node: window.Node, Element: window.Element, requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame }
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

async function targetPanel(context, changes = {}, options = {}) {
  const view = await panel(context, { changeTargets: true, inspect: () => ({ ...selected, ...changes }), ...options })
  const { query, click } = view
  const row = () => query('.vcs-timeline-row:not(.vcs-working-copy-row)')
  const menu = () => click(row().closest('.vcs-change-row').querySelector('.vcs-change-actions'))
  const choose = action => click(query(`[data-change-action="${action}"]`))
  const field = () => query('#vcs-change-description')
  const submit = () => query('.vcs-change-dialog [type="submit"]')
  const input = text => act(async () => {
    const textarea = field()
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, text)
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  return { ...view, row, menu, choose, field, submit, input }
}

test('new change inspects and writes once, then selects the child without taking another snapshot', async context => {
  const pending = Promise.withResolvers()
  const { query, reads, start, calls, notice } = await panel(context, { inspect: () => pending.promise })
  assert.equal(start().getAttribute('aria-label'), 'change.newHint')
  assert.ok(!query('.vcs-change-actions'), 'newChange alone does not expose historical actions')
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

test('Shift+F10 opens a pinned description editor and saving follows the rewritten revision, not @', async context => {
  const { calls, click, query, row, choose, field, input, submit, notice } = await targetPanel(context)
  await act(async () => {
    row().focus()
    row().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }))
  })
  assert.ok(query('[data-ref-kind="change"]'))
  assert.deepEqual(calls, [], 'opening a menu does not inspect or write')
  await choose('describe')
  assert.deepEqual(calls, [{ method: 'GET', scopeId, repo, selected: repo, head, target }])
  assert.equal(field().value, selected.description)
  assert.ok(document.activeElement === field())
  assert.match(query('.vcs-change-dialog').textContent, /change.descendants.*3/u)
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await input('Title\n\nBody')
  await click(submit())
  assert.equal(calls.length, 1, 'jj supplies a missing final newline')
  await input('中'.repeat(21_846))
  await click(submit())
  assert.match(query('[role="alert"]').textContent, /change.tooLong/u)
  assert.equal(calls.length, 1)
  const description = 'Updated title\n\n  Body with spaces  \n'
  await input(description)
  await click(submit())
  assert.deepEqual(calls.slice(1), [{ method: 'POST', scopeId, repo, selected: [repo], head, target,
    workspace: 'default', action: 'describe', fingerprint: selected.fingerprint, description }])
  assert.ok(!query('.vcs-dialog'))
  assert.match(notice(), /change.saved.*eeeeeee.*3/u)
  assert.match(query('.vcs-timeline-row[aria-current="true"]').textContent, /Updated title/u)
  assert.ok(!query('.vcs-working-copy-row[aria-current="true"]'))
})

test('the current @ menu creates a child with the same direct action as the header', async context => {
  const { calls, click, query, choose } = await targetPanel(context, {}, { inspect: () => impact })
  await click(query('.vcs-working-copy-row').closest('.vcs-change-row').querySelector('.vcs-change-actions'))
  await choose('new')
  assert.deepEqual(calls, [{ method: 'GET', scopeId, repo, selected: repo, head },
    { method: 'POST', scopeId, repo, selected: [repo], head, workspace: 'default', action: 'new' }])
  assert.ok(!query('.vcs-dialog'))
})

test('the row menu can start at a protected parent after one confirmation including abandonment and conflict', async context => {
  const { calls, click, query, menu, choose, submit, notice } = await targetPanel(context, {
    targetImmutable: true, rewriteWorkspaces: ['review'], targetConflict: true, mayAbandon: true,
  })
  await menu()
  await choose('new')
  const dialog = query('.vcs-change-dialog')
  assert.match(dialog.textContent, /change.current.*default.*parent.*change.parent.*original.*ddddddd.*Title.*change.leave.*change.abandon.*change.inherit/u)
  assert.doesNotMatch(dialog.textContent, /Body/u)
  assert.ok(document.activeElement === dialog.querySelector('[data-autofocus]'))
  const revisions = dialog.querySelectorAll('details')
  assert.equal(revisions.length, 2)
  for (const [index, sha] of [head, target].entries()) {
    const details = revisions[index]
    const summary = details.querySelector('summary')
    assert.equal(details.open, false)
    assert.equal(summary.tabIndex, 0)
    assert.ok(!summary.textContent.includes(sha))
    await click(summary)
    assert.ok(details.open)
    assert.equal(details.lastElementChild.textContent, sha)
  }
  assert.equal(calls.length, 1)
  await click(submit())
  assert.deepEqual(calls.slice(1), [{ method: 'POST', scopeId, repo, selected: [repo], head, target,
    workspace: 'default', action: 'new', fingerprint: selected.fingerprint }])
  assert.ok(!query('.vcs-dialog'))
  assert.match(notice(), /change.created.*newchild/u)
  assert.match(query('.vcs-working-copy-row[aria-current="true"]').textContent, /newchild/u)
})

test('bookmark and tag actions use the attached revision and expose the same detail menu', async context => {
  const { calls, click, query, row, choose } = await targetPanel(context, { description: '' })
  await act(async () => {
    row().querySelector('.vcs-ref-bookmark').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
  assert.equal(row().getAttribute('aria-current'), 'true')
  assert.match(query('.vcs-ref-ops-name').textContent, /original/u)
  await act(async () => { query('.vcs-ref-ops').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await click(query('.vcs-detail .vcs-ref-tag'))
  await choose('describe')
  assert.equal(calls[0].target, target)
  await click(query('.vcs-change-dialog .vcs-dialog-actions button'))
  await click(query('.vcs-detail .vcs-change-actions'))
  await choose('new')
  assert.equal(calls[1].target, target)
  assert.match(query('.vcs-change-dialog').textContent, /commit.noDescription/u)
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET'])
})

for (const [action, changes, message] of [
  ['describe', { targetImmutable: true }, /change.immutable/u],
  ['describe', { rewriteWorkspaces: ['review'] }, /change.rewrite.*review/u],
  ['describe', { affectedWorkspaces: ['shared'] }, /change.snapshotRisk.*shared/u],
  ['new', { affectedWorkspaces: ['shared'] }, /change.snapshotRisk.*shared/u],
  ['new', { fingerprint: 'invalid' }, /change.unsafe/u],
]) {
  test(`${action} stays blocked for ${Object.keys(changes)[0]}`, async context => {
    const { calls, click, query, row, choose, submit } = await targetPanel(context, changes)
    await act(async () => { row().dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
    await choose(action)
    assert.match(query('.vcs-change-dialog [role="alert"]').textContent, message)
    assert.ok(document.activeElement === query('.vcs-change-dialog .vcs-dialog-actions button'))
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.deepEqual(calls.map(call => call.method), ['GET'])
  })
}

test('Escape dismisses IME composition before it can close the description dialog', async context => {
  const { calls, menu, choose, field, input } = await targetPanel(context)
  await menu()
  await choose('describe')
  await input('草稿')
  const escape = options => new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true, ...options })
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = escape(composition)
    await act(async () => { field().dispatchEvent(event) })
    assert.equal(event.defaultPrevented, false)
    assert.equal(field().value, '草稿')
  }
  await act(async () => { field().dispatchEvent(escape()) })
  assert.ok(!field())
  assert.deepEqual(calls.map(call => call.method), ['GET'])
})

test('leaving a session retires an inspected target without discarding an edited description', async context => {
  const { calls, click, query, mount, menu, choose, field, input, submit } = await targetPanel(context)
  await menu()
  await choose('describe')
  await input('Unsaved draft')
  await mount({ visible: false })
  await mount()
  assert.equal(field().value, 'Unsaved draft')
  assert.equal(query('.vcs-dialog-error').textContent, 'change.expired change.draft')
  await click(submit())
  assert.deepEqual(calls.map(call => call.method), ['GET'])
})

for (const changed of [{ target }, { changeId: 'wrong' }, { descendants: 0 }, { target: 'short' }]) {
  test(`describe does not report success for an inconsistent reply ${JSON.stringify(changed)}`, async context => {
    const { calls, click, query, menu, choose, input, submit, notice } = await targetPanel(context, {}, {
      write: () => Response.json({ ...impact, head: child, target: rewritten, targetChangeId: selected.targetChangeId,
        descendants: selected.descendants, ...changed }),
    })
    await menu()
    await choose('describe')
    await input('Updated')
    await click(submit())
    assert.equal(query('.vcs-dialog-error')?.textContent, 'change.unknown change.draft')
    assert.ok(!notice())
    assert.deepEqual(calls.map(call => call.method), ['GET', 'POST'])
  })
}

for (const [code, message] of [['worktree-stale', 'change.expired'], ['worktree-partial', 'change.unknown'], ['worktree-failed', 'change.error']]) {
  test(`description retains the draft after ${code}, with no reinspection or replay`, async context => {
    const { calls, click, query, menu, choose, field, input, submit } = await targetPanel(context, {}, {
      write: () => Response.json({ error: { code } }, { status: 409 }),
    })
    await menu()
    await choose('describe')
    await input('Draft\n\nDo not lose this')
    await click(submit())
    assert.equal(field().value, 'Draft\n\nDo not lose this')
    assert.equal(query('.vcs-dialog-error').textContent, `${message} change.draft`)
    await click(submit())
    assert.deepEqual(calls.map(call => call.method), ['GET', 'POST'])
  })
}

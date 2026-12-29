/** Exercise Jujutsu actions in React DOM, including the actual HTTP client. */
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
const review = 'c'.repeat(40)
const impact = { workspace: 'default', head, changeId: 'parent', conflict: false, immutable: false, affectedWorkspaces: [] }
const result = { head: child, changeId: 'newchild', conflict: false }
const target = 'd'.repeat(40)
const rewritten = 'e'.repeat(40)
const rootCommit = '0'.repeat(40)
const conflictPath = 'src/a.txt'
const conflictText = '<<<<<<< Conflict 1 of 1\nleft\n=======\nright\n>>>>>>> Conflict 1 of 1 ends\n'
const selected = { ...impact, target, targetChangeId: 'original', description: 'Title\n\nBody\n', targetConflict: false,
  headSubject: 'In progress', headEmpty: false, headMerge: false, relation: 'ancestor',
  targetImmutable: false, descendants: 3, rewriteWorkspaces: [], mayAbandon: false, fingerprint: 'f'.repeat(64) }
const merge = { ...result, parents: [head, target], target, targetChangeId: selected.targetChangeId, descendants: selected.descendants }

// Both working copies descend from the bookmark. Naming can leave the session on a new child.
const revisions = {
  [head]: { sha: head, changeId: 'p'.repeat(32), subject: 'Session', parents: [target] },
  [review]: { sha: review, changeId: 'r'.repeat(32), subject: 'Review', parents: [target] },
  [target]: { sha: target, changeId: 't'.repeat(32), subject: 'Title', parents: [] },
  [child]: { sha: child, changeId: 'n'.repeat(32), subject: '', parents: [head] },
}
const draft = { name: 'draft', commit: target, changeId: revisions[target].changeId, subject: 'Title' }

function namedHistory(current, historical, landed) {
  const order = current.head === child ? [child, head, review, target] : [head, review, target]
  return order.map(sha => {
    const refs = sha === target ? historical.refs.filter(ref => ref.kind !== landed?.kind || ref.name !== landed?.name) : []
    if (sha === landed?.sha) refs.unshift({ kind: landed.kind, name: landed.name })
    const revision = revisions[sha]
    return { ...historical, ...revision, parents: sha === current.head ? current.parents ?? revision.parents : revision.parents,
      refs, workingCopy: sha === current.head }
  })
}

async function panel(context, {
  inspect = () => impact, write, enclosing = true, newChange = true, changeTargets = false, naming, mergeResult, initialTarget = target,
} = {}) {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost/', pretendToBeVisual: true })
  const { document } = window
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 1000 })
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 640 })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const calls = []
  const reads = []
  const files = []
  const unexpected = []
  let current = naming ? { ...impact, changeId: revisions[head].changeId } : impact
  let selectedSha = initialTarget
  let description = selected.description
  let landed
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    if (pathname === '/api/vcs.name' && naming) {
      if (init.method === 'GET') {
        const request = { method: 'GET', name: '', ...Object.fromEntries(searchParams), selected: searchParams.getAll('selected') }
        calls.push(request)
        return Response.json(await naming.inspect(request))
      }
      const request = { method: init.method, ...JSON.parse(init.body) }
      calls.push(request)
      if (write) return write()
      landed = { kind: request.action === 'tag' ? 'tag' : 'bookmark', name: request.name, sha: request.target }
      if (naming.movesHead) current = { ...result, changeId: revisions[child].changeId }
      return Response.json({ head: current.head, changeId: current.changeId, conflict: current.conflict,
        workspace: 'default', name: request.name, target: request.target, targetChangeId: revisions[request.target].changeId })
    }
    if (pathname === '/api/vcs.change' && (!naming || mergeResult)) {
      if (init.method === 'GET') {
        const request = { method: 'GET', ...Object.fromEntries(searchParams) }
        calls.push(request)
        return Response.json(await inspect(request, init.signal))
      }
      calls.push({ method: init.method, ...JSON.parse(init.body) })
      if (write) return write()
      const request = calls.at(-1)
      if (request.action === 'edit' || request.action === 'merge') {
        current = request.action === 'edit'
          ? { ...merge, head: target, changeId: selected.targetChangeId, parents: [rootCommit] }
          : mergeResult ?? merge
        return Response.json(current)
      }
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
      subject: current.changeId, parents: current.parents ?? [selectedSha], refs: [], workingCopy: true, conflict: current.conflict }
    const historical = { ...commit, sha: selectedSha, subject: description.split('\n')[0], changeId: selected.targetChangeId,
      parents: selectedSha === rootCommit ? [] : [rootCommit], workingCopy: false, conflict: false,
      refs: [{ kind: 'bookmark', name: 'draft' }, { kind: 'tag', name: 'v1' }] }
    const previous = { ...commit, sha: head, changeId: impact.changeId, subject: selected.headSubject,
      parents: [target], workingCopy: false, conflict: false }
    const commits = naming ? namedHistory(current, historical, landed)
      : current.head === target ? [previous, { ...historical, workingCopy: true }]
      : current.parents?.length === 2 ? [commit, previous, historical] : [commit, historical]
    const capabilities = { ...JUJUTSU_CAPABILITIES, newChange, changeTargets, naming: !!naming }
    if (init.method === 'GET') switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo, repositories: [{
        path: repo, name: 'source tree', enclosing, capabilities,
        worktrees: [{ path: repo, name: 'default', head: current.head }, { path: sibling, name: 'review', head: review }],
      }] })
      case '/api/vcs.status':
        reads.push(searchParams.get('readOnly'))
        return Response.json({ defaultNode: '@', capabilities, workingCopy: {
          node: '@', commitId: preview ? review : current.head, changeId: preview ? revisions[review].changeId : current.changeId,
          refs: [], conflict: !preview && current.conflict, summary: { changed: 0, added: 0, deleted: 0 },
        } })
      case '/api/vcs.log': return Response.json({ commits })
      case '/api/vcs.commit': {
        const revision = commits.find(row => row.sha === searchParams.get('sha'))
        return Response.json({ commit: { ...revision, files: [], conflictFiles: revision?.conflict ? current.conflictFiles : undefined } })
      }
      case '/api/vcs.tree': {
        const path = searchParams.get('path') ?? ''
        const entry = path === '' ? { name: 'src', path: 'src/', type: 'dir' } : { name: 'a.txt', path: conflictPath, type: 'file' }
        return Response.json({ kind: 'dir', path, entries: [entry], total: 1, truncated: false })
      }
      case '/api/vcs.file':
        files.push(Object.fromEntries(searchParams))
        return Response.json({ kind: 'text', path: conflictPath, text: conflictText, lines: 5, conflict: true })
    }
    unexpected.push([init.method, pathname])
    return new Response(null, { status: 404 })
  }
  // The keyboard harness replaces only CodeMirror, whose layout jsdom cannot measure.
  const editors = []
  const globals = { window, document, fetch, IS_REACT_ACT_ENVIRONMENT: true, sessionStorage: window.sessionStorage,
    __TEST_EDITOR__(options) {
      editors.push({ text: options.text, readOnly: options.readOnly })
      return { text: () => options.text, position: () => ({ line: 1, top: 0 }), focus: () => options.parent.focus(),
        setDisk() {}, showLine() {}, configure() {}, destroy() {} }
    },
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
  const resolveConflict = () => { current = { ...current, head: rewritten, conflict: false, conflictFiles: undefined } }
  return { calls, reads, mount, query, start, click, notice, files, editors, resolveConflict }
}

async function targetPanel(context, changes = {}, options = {}) {
  const view = await panel(context, { changeTargets: true, inspect: () => ({ ...selected, ...changes }), ...options })
  const { query, click } = view
  const row = () => query('.vcs-timeline-row:not(.vcs-working-copy-row)')
  const menu = (entry = row()) => click(entry.closest('.vcs-change-row').querySelector('.vcs-change-actions'))
  const choose = async action => {
    const button = query(`[data-change-action="${action}"]`)
    assert.ok(button, `expected menu action ${action}`)
    await click(button)
  }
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
  assert.ok(!query('[data-change-action="edit"], [data-change-action="merge"]'))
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
  ['edit', { targetImmutable: true }, /change.editImmutable/u],
  ['edit', { rewriteWorkspaces: ['review'] }, /change.editShared.*review/u],
  ['merge', { affectedWorkspaces: ['review'] }, /change.snapshotRisk.*review/u],
  ['merge', { uncertainWorkspaces: ['sibling'] }, /change.unsafe.*sibling/u],
  ['merge', { headEmpty: undefined }, /change.unsafe/u],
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

const targetRead = { method: 'GET', scopeId, repo, selected: repo, head, target }
const targetWrite = { method: 'POST', scopeId, repo, selected: [repo], head, target, workspace: 'default', fingerprint: selected.fingerprint }

test('the root revision cannot be a second merge parent', async context => {
  const { menu, query, calls } = await targetPanel(context, {}, { initialTarget: rootCommit })
  await menu()
  assert.ok(query('[data-change-action="new"]'))
  assert.ok(!query('[data-change-action="merge"]'))
  assert.deepEqual(calls, [])
})

test('naming alone does not enable editing or merging a selected revision', async context => {
  const { menu, action, calls } = await namePanel(context, { changeTargets: false })
  await menu(target)
  assert.ok(action('bookmark') && action('tag'))
  assert.ok(!action('edit') && !action('merge'))
  assert.deepEqual(calls, [])
})

test('editing an original revision warns about leaving an unnamed empty merge and follows the original @', async context => {
  const { menu, choose, submit, query, calls, reads, notice } = await targetPanel(context, {
    headEmpty: true, headMerge: true, headSubject: '', mayAbandon: true, conflict: true,
  })
  await menu()
  await choose('edit')
  const dialog = query('.vcs-change-dialog')
  assert.deepEqual(calls, [targetRead])
  assert.match(dialog.textContent, /change.current.*default.*aaaaaaa.*change.target.*ddddddd.*Title/u)
  assert.match(dialog.textContent, /change.editRisk.*3/u)
  assert.match(dialog.textContent, /change.abandonMerge/u)
  assert.ok(document.activeElement === dialog.querySelector('.vcs-dialog-actions [type="button"]'))
  await act(async () => { submit().click(); submit().click() })
  assert.deepEqual(calls, [targetRead, { ...targetWrite, action: 'edit' }])
  assert.deepEqual(reads, ['1', '1'])
  assert.ok(!query('.vcs-dialog'))
  assert.match(notice(), /change.edited.*original.*ddddddd/u)
  assert.match(query('.vcs-working-copy-row[aria-current="true"]').textContent, /Title.*draft/u)
})

test('the detail menu merges an empty @ with a protected shared ancestor and keeps both parents', async context => {
  const { query, click, row, choose, submit, calls, reads, notice } = await targetPanel(context, {
    headEmpty: true, targetImmutable: true, rewriteWorkspaces: ['review'],
  })
  await click(row())
  await click(query('.vcs-detail .vcs-change-actions'))
  assert.ok(query('[data-change-action="edit"]'))
  await choose('merge')
  const dialog = query('.vcs-change-dialog')
  assert.deepEqual(calls, [targetRead])
  const summaries = [...dialog.querySelectorAll('summary')].map(node => node.textContent)
  assert.match(summaries[0], /change.firstParent.*default.*aaaaaaa.*In progress/u)
  assert.match(summaries[1], /change.secondParent.*ddddddd.*Title/u)
  assert.match(dialog.textContent, /change.mergeEmpty/u)
  assert.match(dialog.textContent, /change.mergeAncestor/u)
  assert.match(dialog.textContent, /change.mergeConflict/u)
  assert.doesNotMatch(dialog.textContent, /change.abandon/u)
  assert.ok(document.activeElement === dialog.querySelector('.vcs-dialog-actions [type="button"]'))
  await click(submit())
  assert.deepEqual(calls, [targetRead, { ...targetWrite, action: 'merge' }])
  assert.deepEqual(reads, ['1', '1'])
  assert.match(notice(), /change.merged.*newchild.*bbbbbbb/u)
  assert.match(query('.vcs-working-copy-row[aria-current="true"]').textContent, /newchild/u)
  assert.equal(document.querySelectorAll('.vcs-timeline-row').length, 3)
  assert.equal(query('.vcs-timeline-row .vcs-ref-bookmark').textContent, 'draft')
})

for (const reference of [{ kind: 'bookmark', name: 'draft' }, { kind: 'tag', name: 'v1' }]) {
  test(`a ${reference.kind} merge pins the displayed revision and sends the reference for revalidation`, async context => {
    const changeId = revisions[head].changeId
    const targetChangeId = revisions[target].changeId
    const { click, row, action, choose, query, calls, posts, notice } = await namePanel(context, {
      inspect: () => ({ ...selected, changeId, targetChangeId }),
      mergeResult: { ...merge, changeId: revisions[child].changeId, targetChangeId },
    })
    if (reference.kind === 'bookmark') await openBookmark(row(target))
    else {
      await click(row(target))
      await click(query('.vcs-detail .vcs-ref-tag'))
    }
    assert.ok(!action('edit'))
    await choose('merge')
    assert.deepEqual(calls.at(-1), targetRead)
    const dialog = query('.vcs-change-dialog')
    assert.ok(dialog.textContent.includes(t(`change.${reference.kind}Parent`, { name: reference.name })))
    await click(dialog.querySelector('[type="submit"]'))
    assert.deepEqual(posts(), [{ ...targetWrite, action: 'merge', reference }])
    assert.match(notice(), /change.merged/u)
    assert.equal(row(child).getAttribute('aria-current'), 'true')
    assert.equal(row(target).querySelector(`.vcs-ref-${reference.kind}`).textContent, reference.name)
  })
}

test('a zero-diff merge opens its conflict read-only at the merged SHA and clears on external resolution', async context => {
  // The initial watcher and the later host invalidation must share a clock.
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const view = await targetPanel(context, {}, {
    mergeResult: { ...merge, conflict: true, conflictFiles: [conflictPath] },
    inspect: request => request.head === head ? selected : { ...selected, head: child, changeId: result.changeId,
      headEmpty: true, headMerge: true, headSubject: '', mayAbandon: true, conflict: true },
  })
  const { menu, choose, click, submit, notice, query, files, editors, calls, mount, reads, resolveConflict } = view
  await menu()
  await choose('merge')
  await click(submit())
  assert.match(notice(), /change.merged.*change.conflictFiles.one.*1/u)
  assert.match(query('.vcs-working-copy-row[aria-current="true"]').textContent, /newchild/u)
  assert.ok(!query('.vcs-tree-file'))
  const path = () => query('.vcs-commit-conflicts .vcs-conflict-path')
  assert.equal(path().textContent, conflictPath)
  assert.deepEqual(files, [])
  const message = notice()
  await menu(query('.vcs-timeline-row .vcs-ref-bookmark'))
  await choose('edit')
  assert.match(query('.vcs-change-dialog').textContent, /change.abandonMerge/u)
  await click(query('.vcs-change-dialog .vcs-dialog-actions [type="button"]'))
  assert.equal(notice(), message, 'canceling the next change keeps the confirmed merge and its conflict entry')
  // Enter immediately. A pending focus return from the canceled edit must not reclaim the keyboard.
  await click(query('[data-change-conflicts]'))
  assert.equal(query('.vcs-file-pane').getAttribute('aria-label'), conflictPath)
  assert.match(query('.vcs-file-access').textContent, /file.readOnly/u)
  assert.ok(!query('.vcs-file-save, .vcs-file-revert, .vcs-finder-create'))
  assert.ok(query(`[data-tree-path="${conflictPath}"][data-conflict][aria-selected="true"]`))
  assert.deepEqual(files, [{ scopeId, repo, scope: 'commit', rev: child, path: conflictPath }])
  assert.deepEqual(editors.at(-1), { text: conflictText, readOnly: true })
  await click(query('.vcs-file-back'))
  await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) })
  assert.ok(document.activeElement === path())
  resolveConflict()
  await mount({ refresh: { reason: 'activity', revision: 1 } })
  await act(async () => context.mock.timers.tick(500))
  assert.deepEqual(reads, ['1', '1', '1'])
  assert.ok(!query('.vcs-commit-conflicts, [data-change-conflicts]'))
  assert.match(query('.vcs-working-copy-row[aria-current="true"]').textContent, /newchild/u)
  assert.deepEqual(calls, [targetRead, { ...targetWrite, action: 'merge' }, { ...targetRead, head: child }])
})

test('a merge with incomplete conflict paths offers the file tree without claiming a count or opening an arbitrary file', async context => {
  const { menu, choose, click, submit, notice, query, files, calls } = await targetPanel(context, {}, {
    mergeResult: { ...merge, conflict: true },
  })
  await menu()
  await choose('merge')
  await click(submit())
  assert.match(notice(), /change.merged.*change.hasConflicts/u)
  assert.doesNotMatch(notice(), /change.conflictFiles/u)
  assert.ok(query('.vcs-commit-conflicts [data-conflict-tree]'))
  await click(query('[data-change-conflicts]'))
  assert.ok(query('.vcs-file-pane .vcs-finder'))
  assert.ok(!query('.vcs-file-save, .vcs-finder-create'))
  assert.deepEqual(files, [])
  assert.deepEqual(calls, [targetRead, { ...targetWrite, action: 'merge' }])
})

for (const [action, problem, write, message] of [
  ['edit', 'wrong working copy', () => Response.json({ ...merge, changeId: selected.targetChangeId, parents: [rootCommit] }), 'change.unknown'],
  ['merge', 'reversed parents', () => Response.json({ ...merge, parents: [target, head] }), 'change.unknown'],
  ['merge', 'stale confirmation', () => Response.json({ error: { code: 'worktree-stale' } }, { status: 409 }), 'change.expired'],
]) {
  test(`${action} after ${problem} refreshes read-only without replaying the write`, async context => {
    const { menu, choose, click, submit, query, notice, calls, reads } = await targetPanel(context, {}, { write })
    await menu()
    await choose(action)
    await click(submit())
    assert.equal(query('.vcs-change-dialog [role="alert"]').textContent, message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.deepEqual(calls, [targetRead, { ...targetWrite, action }])
    assert.deepEqual(reads, ['1', '1'])
    assert.ok(!notice())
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

async function namePanel(context, { preview = () => ({}), movesHead = false, write, ...options } = {}) {
  const inspect = async request => {
    const revision = revisions[request.target]
    return {
      head, changeId: revisions[head].changeId, conflict: false, workspace: 'default',
      target: revision.sha, targetChangeId: revision.changeId, subject: revision.subject, targetEmpty: false, targetConflict: false,
      candidates: request.action === 'advance' && request.target !== target ? [draft] : [],
      existing: request.action === 'advance' && request.name === draft.name ? [target] : [],
      protectedCommits: movesHead ? [head] : [], affectedWorkspaces: [], movesHead,
      blocked: request.name ? null : 'missing', fingerprint: selected.fingerprint, ...await preview(request),
    }
  }
  const view = await panel(context, { changeTargets: true, naming: { inspect, movesHead }, write, ...options })
  const { click, query, calls } = view
  const row = sha => [...document.querySelectorAll('.vcs-timeline-row')]
    .find(node => node.querySelector('.vcs-timeline-sha').textContent === revisions[sha].changeId.slice(0, 8))
  const trigger = sha => row(sha).closest('.vcs-change-row')?.querySelector('.vcs-change-actions')
  const menu = async sha => {
    assert.ok(trigger(sha), 'a concrete revision has an actions menu')
    await click(trigger(sha))
  }
  const action = id => query(`[data-change-action="${id}"]`)
  const choose = async id => {
    assert.ok(action(id), `expected a ${id} action`)
    await click(action(id))
  }
  const dialog = () => query('.vcs-name-dialog')
  const field = () => query('#vcs-name')
  const submit = () => dialog().querySelector('[type="submit"]')
  const checkDraft = async change => {
    // Advance the name check debounce without replacing jsdom's focus timers for the whole test.
    context.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      await change()
      await act(async () => context.mock.timers.tick(500))
    } finally {
      context.mock.timers.reset()
    }
  }
  const input = (text, control = field()) => checkDraft(() => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value').set.call(control, text)
    control.dispatchEvent(new window.Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  }))
  const escape = async element => {
    await act(async () => { element.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))) })
  }
  const posts = () => calls.filter(call => call.method === 'POST')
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
  return { ...view, row, trigger, menu, action, choose, dialog, field, submit, input, posts, checkboxes, toggleWorkspaces, checkDraft, escape }
}

test('multiple workspaces allow a safe bookmark on review@ without enabling change writes or losing the reading position', async context => {
  const view = await namePanel(context, {
    preview: ({ name }) => name === 'protected' ? { blocked: 'shared', affectedWorkspaces: ['review'], protectedCommits: [review] } : {},
  })
  const { toggleWorkspaces, menu, row, action, choose, field, input, submit, dialog, click, query, calls, posts, checkboxes } = view
  await toggleWorkspaces('review')
  await click(row(target))
  await menu(review)
  assert.ok(!query('.vcs-new-change') && !action('new') && !action('describe') && !action('advance-head'))
  assert.ok(!action('edit') && !action('merge'))
  assert.match(query('[role="menu"]').textContent, /change.single.*default/u)
  assert.ok(action('advance') && action('tag'))
  await choose('bookmark')
  assert.ok(document.activeElement === field())
  await input('protected')
  assert.match(dialog().querySelector('[role="alert"]').textContent, /name.shared.*review/u)
  assert.equal(field().value, 'protected')
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  assert.deepEqual(posts(), [])
  await input('feature/search')
  const request = { scopeId, repo, selected: [repo, sibling], target: review, action: 'bookmark', name: 'feature/search' }
  assert.deepEqual(calls.at(-1), { method: 'GET', ...request })
  assert.match(dialog().textContent, /name.stays/u)
  await act(async () => { submit().click(); submit().click() })
  assert.deepEqual(posts(), [{ method: 'POST', ...request, head, workspace: 'default', fingerprint: selected.fingerprint }])
  assert.ok(!dialog())
  assert.match(query('[data-name-result]').textContent, /name.bookmarkResult.*feature\/search/u)
  assert.equal(row(review).querySelector('.vcs-ref-bookmark').textContent, request.name)
  assert.equal(row(target).getAttribute('aria-current'), 'true')
  assert.match(row(review).textContent, /review@/u)
  assert.match(row(head).textContent, /default@/u)
  await click(query('.vcs-checkout-button'))
  assert.deepEqual(checkboxes().map(item => item.getAttribute('aria-checked')), ['true', 'true'])
})

test('previewing only review advances a chosen bookmark to the concrete revision from the detail menu', async context => {
  const { toggleWorkspaces, click, row, query, action, choose, field, submit, calls, dialog, input, posts } = await namePanel(context)
  await toggleWorkspaces('review', 'default')
  await click(row(review))
  assert.ok(query('.vcs-detail .vcs-change-actions'))
  await click(query('.vcs-detail .vcs-change-actions'))
  assert.ok(!query('.vcs-new-change') && !action('new') && !action('describe') && !action('advance-head'))
  assert.ok(!action('edit') && !action('merge'))
  assert.ok(action('bookmark') && action('tag'))
  await choose('advance')
  const request = { scopeId, repo, selected: [sibling], target: review, action: 'advance' }
  assert.deepEqual(calls, [{ method: 'GET', ...request, name: '' }])
  assert.deepEqual([...field().options].map(option => option.value).filter(Boolean), ['draft'])
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await input('draft')
  assert.match(dialog().textContent, /name.from.*ddddddd.*Title.*name.to.*ccccccc.*Review/u)
  await click(submit())
  assert.deepEqual(posts(), [{ method: 'POST', ...request, name: 'draft', head, workspace: 'default', fingerprint: selected.fingerprint }])
  assert.ok(!row(target).querySelector('.vcs-ref-bookmark'))
  assert.equal(row(review).querySelector('.vcs-ref-bookmark').textContent, 'draft')
  assert.equal(row(review).getAttribute('aria-current'), 'true')
  assert.ok(!row(head).classList.contains('vcs-working-copy-row'))
})

test('a tag protecting @ shows the risk and refreshes both the tag and the new working copy with separate links', async context => {
  const { click, menu, choose, input, row, submit, dialog, query, posts, reads } = await namePanel(context, {
    movesHead: true, preview: () => ({ targetConflict: true, conflict: true }),
  })
  await menu(head)
  await choose('tag')
  await input('v2')
  assert.match(dialog().textContent, /source tree/u)
  assert.match(dialog().textContent, /name.protected/u)
  assert.match(dialog().textContent, /name.moves.*default/u)
  assert.match(dialog().textContent, /name.inherit/u)
  await click(submit())
  assert.deepEqual(posts(), [{ method: 'POST', scopeId, repo, selected: [repo], target: head, action: 'tag', name: 'v2',
    head, workspace: 'default', fingerprint: selected.fingerprint }])
  assert.deepEqual(reads, ['1', '1'])
  const feedback = query('[data-name-result]').textContent
  assert.match(feedback, /name.tagResult.*v2/u)
  assert.match(feedback, /"workspace":"default"/u)
  assert.match(feedback, /"target":"pppppppp.*aaaaaaa/u)
  assert.match(feedback, /"head":"nnnnnnnn.*bbbbbbb/u)
  assert.equal(row(head).querySelector('.vcs-ref-tag').textContent, 'v2')
  assert.equal(row(head).getAttribute('aria-current'), 'true')
  assert.ok(row(child).classList.contains('vcs-working-copy-row'))
  await click(query('[data-name-locate="head"]'))
  assert.equal(row(child).getAttribute('aria-current'), 'true')
  await click(query('[data-name-locate="target"]'))
  assert.equal(row(head).getAttribute('aria-current'), 'true')
  assert.equal(posts().length, 1)
})

test('a tag requiring a single workspace keeps its draft and checks it again after the selection changes', async context => {
  const view = await namePanel(context, {
    movesHead: true, preview: ({ selected, name }) => name && selected.length > 1 ? { blocked: 'single' } : {},
  })
  const { toggleWorkspaces, menu, choose, field, input, submit, dialog, click, posts, row, escape, checkDraft, calls } = view
  await toggleWorkspaces('review')
  await menu(head)
  await choose('tag')
  await input('v2')
  assert.match(dialog().querySelector('[role="alert"]').textContent, /name.single.*default/u)
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  assert.deepEqual(posts(), [])
  assert.equal(field().value, 'v2')
  assert.match(row(review).textContent, /review@/u)
  await escape(field())
  await toggleWorkspaces('review')
  await menu(head)
  await checkDraft(() => choose('tag'))
  assert.equal(field().value, 'v2')
  assert.deepEqual(calls.at(-1), { method: 'GET', scopeId, repo, selected: [repo], target: head, action: 'tag', name: 'v2' })
  assert.ok(!dialog().querySelector('[role="alert"]'))
  assert.deepEqual(posts(), [])
})

async function openBookmark(row) {
  await act(async () => {
    row.querySelector('.vcs-ref-bookmark').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
}

function recheckButton(dialog) {
  return [...dialog.querySelectorAll('button')].find(button => button.textContent === 'name.check')
}

test('the eligible bookmark shortcut fixes the old bookmark and points at empty @ itself', async context => {
  const { row, choose, dialog, query, click, submit, calls, posts } = await namePanel(context, {
    preview: () => ({ targetEmpty: true }),
  })
  await click(row(review))
  await openBookmark(row(target))
  const request = { scopeId, repo, selected: [repo], target: head, action: 'advance' }
  assert.deepEqual(calls, [{ method: 'GET', ...request, name: '' }])
  await choose('advance-head')
  assert.deepEqual(calls.at(-1), { method: 'GET', ...request, name: 'draft' })
  assert.match(dialog().textContent, /draft/u)
  assert.match(dialog().textContent, /name.empty/u)
  assert.ok(document.activeElement === query('.vcs-name-dialog .vcs-dialog-actions [type="button"]'))
  await click(submit())
  assert.deepEqual(posts(), [{ method: 'POST', ...request, name: 'draft', head, workspace: 'default', fingerprint: selected.fingerprint }])
  assert.equal(row(head).querySelector('.vcs-ref-bookmark').textContent, 'draft')
  assert.equal(row(review).getAttribute('aria-current'), 'true')
})

test('a bookmark absent from the candidate set has no shortcut, and preview scopes never probe @', async context => {
  const { row, calls, action, toggleWorkspaces, query, escape } = await namePanel(context, { preview: () => ({ candidates: [] }) })
  await openBookmark(row(target))
  assert.ok(!action('advance-head'))
  assert.deepEqual(calls.map(call => call.target), [head])
  await escape(query('.vcs-ref-ops'))
  await toggleWorkspaces('review')
  await openBookmark(row(target))
  assert.ok(!action('advance-head') && !action('new') && !action('describe') && !action('merge'))
  await escape(query('.vcs-ref-ops'))
  await toggleWorkspaces('default')
  await openBookmark(row(target))
  assert.ok(query('.vcs-ref-ops') && !action('advance-head') && !action('new') && !action('describe') && !action('merge'))
  assert.equal(calls.length, 1)
})

test('a bookmark moved after opening the list cannot be advanced and Escape restores the filtered list', async context => {
  const moved = { ...draft, commit: rewritten, changeId: 'x'.repeat(32) }
  const { query, input, choose, dialog, submit, posts, click, escape } = await namePanel(context, {
    preview: ({ name }) => name ? { candidates: [moved], existing: [rewritten] } : {},
  })
  assert.ok(query('.vcs-open-refs'))
  await click(query('.vcs-open-refs'))
  const search = () => query('.vcs-ref-browser input')
  const more = () => query('.vcs-ref-browser .vcs-ref-more')
  await input('dra', search())
  await click(more())
  await choose('advance-head')
  assert.equal(dialog().querySelector('[role="alert"]').textContent, t('name.shortcutStale', { name: 'draft' }))
  assert.ok(!recheckButton(dialog()))
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  assert.deepEqual(posts(), [])
  await escape(document.activeElement)
  assert.ok(!dialog())
  assert.equal(search().value, 'dra')
  assert.ok(document.activeElement === more())
})

for (const fixed of [true, false]) {
  test(`an expired advance ${fixed ? 'shortcut requires reopening' : 'picker permits a fresh check'} without replay`, async context => {
    const { menu, row, choose, input, dialog, submit, click, calls, posts } = await namePanel(context, {
      write: () => Response.json({ error: { code: 'worktree-stale' } }, { status: 409 }),
    })
    if (fixed) {
      await openBookmark(row(target))
      await choose('advance-head')
    } else {
      await menu(head)
      await choose('advance')
      await input('draft')
    }
    await click(submit())
    const message = t(fixed ? 'name.shortcutStale' : 'name.advanceStale', { name: 'draft' })
    assert.equal(dialog().querySelector('[role="alert"]').textContent, message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    const check = recheckButton(dialog())
    if (fixed) {
      assert.ok(!check)
      assert.equal(calls.at(-1).method, 'POST')
    } else {
      assert.ok(check)
      await click(check)
      assert.deepEqual(calls.at(-1), { method: 'GET', scopeId, repo, selected: [repo], target: head, action: 'advance', name: 'draft' })
      assert.ok(!dialog().querySelector('[role="alert"]'))
    }
    assert.equal(posts().length, 1)
  })
}

test('late approval for a previous name cannot override a duplicate, and Escape restores the menu trigger', async context => {
  const pending = Promise.withResolvers()
  const { menu, choose, input, field, dialog, trigger, submit, posts, click, calls, escape } = await namePanel(context, {
    preview: ({ name }) => name === 'first' ? pending.promise : name === 'v1' ? { blocked: 'duplicate', existing: [target] } : {},
  })
  await menu(head)
  await choose('tag')
  await input('first')
  assert.equal(calls.at(-1).name, 'first')
  await input('v1')
  await act(async () => pending.resolve({}))
  assert.match(dialog().textContent, /name.duplicate/u)
  assert.match(dialog().textContent, /name.existing.*ddddddd/u)
  assert.equal(field().value, 'v1')
  await click(submit())
  assert.deepEqual(posts(), [])
  await escape(field())
  assert.ok(!dialog())
  assert.ok(document.activeElement === trigger(head))
})

test('losing and regaining session scope retires an approved name without discarding the draft', async context => {
  const { menu, choose, input, mount, dialog, field, submit, calls, click } = await namePanel(context)
  await menu(target)
  await choose('bookmark')
  await input('feature/ready')
  assert.match(dialog().textContent, /name.stays/u)
  assert.notEqual(submit().getAttribute('aria-disabled'), 'true')
  const inspected = calls.length
  await mount({ sessionScope: false })
  await mount()
  assert.equal(field().value, 'feature/ready')
  assert.match(dialog().querySelector('[role="alert"]').textContent, /name.stale/u)
  assert.equal(submit().getAttribute('aria-disabled'), 'true')
  await click(submit())
  assert.equal(calls.length, inspected, 'restoring the scope cannot renew or submit an old confirmation')
})

for (const [code, message] of [['worktree-stale', /name.stale/u], ['worktree-partial', /change.unknown/u]]) {
  test(`a ${code} bookmark write keeps the draft and never replays the old confirmation`, async context => {
    const { menu, choose, input, field, dialog, submit, posts, click, query, calls, reads, checkDraft } = await namePanel(context, {
      write: () => Response.json({ error: { code } }, { status: 409 }),
    })
    await menu(target)
    await choose('bookmark')
    await input('save-me')
    await click(submit())
    assert.equal(field().value, 'save-me')
    assert.match(dialog().querySelector('[role="alert"]').textContent, message)
    assert.equal(submit().getAttribute('aria-disabled'), 'true')
    await click(submit())
    assert.deepEqual(reads, ['1', '1'])
    const check = recheckButton(dialog())
    if (code === 'worktree-stale') {
      assert.ok(check)
      await checkDraft(() => click(check))
      assert.equal(calls.at(-1).method, 'GET')
      assert.equal(calls.at(-1).name, 'save-me')
      assert.ok(!dialog().querySelector('[role="alert"]'))
    } else {
      assert.ok(!check && field().readOnly)
    }
    assert.equal(posts().length, 1)
    assert.ok(!query('[data-name-result]'))
  })
}

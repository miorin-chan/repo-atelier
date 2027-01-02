import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { act } from 'react'
import { JUJUTSU_CAPABILITIES } from '../dist/core/capabilities.js'
import { mountPanel } from './.helpers/jujutsu-panel.mts'

const repo = '/source'
const workspace = 'default'
const head = 'a'.repeat(40)
const updated = 'b'.repeat(40)
const base = 'c'.repeat(40)
const changeId = 'p'.repeat(32)
const parentId = 'q'.repeat(32)

async function panel(context: TestContext, hold: 'GET' | 'POST' | null, failReadback = false) {
  const capabilities = hold ? { ...JUJUTSU_CAPABILITIES, changeTargets: true, newChange: true, revisionOps: true, naming: true }
    : JUJUTSU_CAPABILITIES
  const copied: string[] = []
  const saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text) } } })
  context.after(() => {
    if (saved) Object.defineProperty(navigator, 'clipboard', saved)
    else delete (navigator as { clipboard?: Clipboard }).clipboard
  })
  const gate = Promise.withResolvers<void>()
  const snapshots: string[] = []
  const inspections: { head: string; target: string }[] = []
  let current = head
  const view = await mountPanel(context, 'menu', async (url, init) => {
    const { pathname, searchParams } = new URL(url, window.location.href)
    if (pathname === '/api/vcs.snapshot') {
      snapshots.push(init.method)
      if (init.method === hold) await gate.promise
      init.signal?.throwIfAborted()
      if (init.method === 'GET') return Response.json({ workspace, head, changeId, fingerprint: '1'.repeat(64) })
      current = updated
      return Response.json({ workspace, head: updated, changeId, changed: true })
    }
    assert.equal(init.method, 'GET')
    const common = { refs: [], author: 'Ada', authorTime: 1700000000000 }
    const commits = [{ ...common, sha: current, changeId, parents: [base], subject: 'Current work', workingCopy: true },
      { ...common, sha: base, changeId: parentId, parents: [], subject: 'Earlier work' }]
    switch (pathname) {
      case '/api/vcs.repositories': return Response.json({ cwd: repo, repositories: [{ path: repo, name: 'source', vcs: 'jujutsu', enclosing: true,
        capabilities, worktrees: [{ path: repo, name: workspace, head: current }] }] })
      case '/api/vcs.status': return Response.json({ capabilities, defaultNode: '@', workingCopy: { node: '@', commitId: current,
        changeId, refs: [], conflict: false, colocated: !!hold } })
      case '/api/vcs.log':
        if (failReadback && current === updated) return Response.json({ error: { code: 'busy' } }, { status: 409 })
        return Response.json({ commits })
      case '/api/vcs.commit': return Response.json({ commit: { ...commits.find(row => row.sha === searchParams.get('sha')), files: [] } })
      case '/api/vcs.change':
        inspections.push({ head: searchParams.get('head')!, target: searchParams.get('target')! })
        return Response.json({ error: { code: 'worktree-stale' } }, { status: 409 })
      default: throw new Error(pathname)
    }
  })
  const right = async (working = false) => {
    const row = view.query(working ? '.vcs-working-copy-row' : '.vcs-timeline-row:not(.vcs-working-copy-row)')
    await act(async () => { row.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })) })
  }
  return { ...view, right, copied, snapshots, inspections, release: () => act(async () => { gate.resolve() }) }
}

test('read-only rows copy full IDs from the right-clicked revision without changing selection', async context => {
  const { right, query, choose, action, copied, snapshots } = await panel(context, null)
  await right()
  assert.equal(query('.vcs-change-scope').textContent, 'file.readOnly')
  assert.equal(action('describe'), null)
  await choose('copy-change-id')
  await right()
  await choose('copy-id')
  assert.deepEqual(copied, [parentId, base])
  assert.ok(query('.vcs-working-copy-row[aria-current=true]'))
  assert.deepEqual(snapshots, [])
})

test('opening and copying during preflight leaves the snapshot active and refreshes the menu head', async context => {
  const { action, right, choose, release, copied, snapshots, inspections } = await panel(context, 'GET')
  await right()
  assert.equal(action('describe').getAttribute('aria-description'), 'snapshot.working')
  await choose('describe')
  assert.deepEqual(inspections, [])
  await choose('copy-change-id')
  assert.deepEqual(copied, [parentId])
  await right()
  await release()
  assert.deepEqual(snapshots, ['GET', 'POST'])
  await choose('describe')
  assert.deepEqual(inspections, [{ head: updated, target: base }])
})

test('a replaced @ keeps its original IDs and only offers navigation to the new version', async context => {
  const { action, right, choose, release, query, copied, inspections } = await panel(context, 'POST')
  await right(true)
  assert.equal(action('describe').getAttribute('aria-disabled'), 'true')
  assert.equal(action('copy-id').hasAttribute('aria-disabled'), false)
  await release()
  assert.equal(query('.vcs-change-scope').textContent, 'change.expired')
  assert.equal(action('describe'), null)
  assert.ok(action('locate'))
  await choose('copy-id')
  assert.deepEqual(copied, [head])
  assert.deepEqual(inspections, [])
})

test('relocating a replaced revision moves the reader without opening a write dialog', async context => {
  const { action, click, right, choose, release, query, inspections } = await panel(context, 'POST')
  await click(query('.vcs-timeline-row:not(.vcs-working-copy-row)'))
  await right(true)
  await release()
  assert.equal(action('locate').textContent, 'change.relocate')
  assert.ok(query('.vcs-timeline-row:not(.vcs-working-copy-row)[aria-current=true]'))
  await choose('locate')
  assert.ok(query('.vcs-working-copy-row[aria-current=true]'))
  assert.equal(query('[role=dialog]'), null)
  assert.deepEqual(inspections, [])
})

test('a denied clipboard reports the failure and leaves the read-only selection intact', async context => {
  const { right, choose, query, copied } = await panel(context, null)
  navigator.clipboard.writeText = async () => { throw new Error('denied') }
  await right()
  await choose('copy-id')
  assert.ok(query('main').textContent.includes('refs.copyError'))
  assert.ok(query('.vcs-working-copy-row[aria-current=true]'))
  assert.deepEqual(copied, [])
})

test('a failed history readback explains the block and preserves the exact clipboard target', async context => {
  const { action, right, choose, release, query, copied, inspections } = await panel(context, 'POST', true)
  await right(true)
  await release()
  assert.equal(query('.vcs-change-scope').textContent, 'error.busy')
  assert.equal(action('describe').getAttribute('aria-disabled'), 'true')
  await choose('copy-id')
  assert.deepEqual(copied, [head])
  assert.deepEqual(inspections, [])
})

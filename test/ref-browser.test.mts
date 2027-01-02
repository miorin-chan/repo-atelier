import assert from 'node:assert/strict'
import test from 'node:test'
import { type Harness, loadClientModule, t, textOf, withHarness } from './.helpers/keyboard-harness.mts'
import type { RefEntry, RefListing, RefQuery, RemoteTagListing } from '../dist/core/refs.js'
import type { Api } from '../dist/react/api.js'
import type { RefBrowserProps } from '../dist/react/ref-management.js'

const head = 'a'.repeat(40)
const old = 'b'.repeat(40)
const oid = 'c'.repeat(40)
type BranchEntry = Extract<RefEntry, { kind: 'branch' }>
type RemoteEntry = Extract<RefEntry, { kind: 'remote' }>
type TagEntry = Extract<RefEntry, { kind: 'tag' }>
const branch = (name: string, current = false): BranchEntry => ({
  kind: 'branch', name, ref: `refs/heads/${name}`, oid: head, sha: head, current,
  upstream: current ? 'origin/main' : null, checkout: current ? '/repo' : '/linked',
})
const tracking = (remote: string, name: string): RemoteEntry => ({
  kind: 'remote', name: `${remote}/${name}`, remote, branch: name, sha: old, oid: old, ref: `refs/remotes/${remote}/${name}`,
})
const tag = (name: string, sha: string | null = old): TagEntry => ({ kind: 'tag', name, ref: `refs/tags/${name}`, oid, sha })
const detailed = (row: TagEntry): TagEntry => ({ ...row, detail: {
  type: 'signed', target: row.sha ?? head, targetType: row.sha ? 'commit' : 'tree',
  time: 1700000000000, tagger: 'A Tagger', message: 'Release\n\nSecond paragraph',
} })
const listing = (entries: RefEntry[], fields: Partial<RefListing> = {}): RefListing => ({
  entries, head, current: 'main', remotes: ['origin', 'fork'], more: false, ...fields,
})

type BrowserProps = Partial<Omit<RefBrowserProps, 'api'>> & { api?: Partial<Api> }

async function browser(h: Harness, props: BrowserProps = {}) {
  const { RefBrowser } = await loadClientModule('src/react/RefBrowser.tsx', h)
  const body = h.document.body
  const actions: unknown[][] = []
  const base: BrowserProps & Pick<RefBrowserProps, 'repo' | 't' | 'kind' | 'busy' | 'choices' | 'onChoose' | 'onLocate' | 'onCancel'> = {
    repo: '/repo', t, kind: 'branch', busy: false,
    choices: target => target.kind === 'remote-tag'
      ? [{ id: 'fetch-tag', label: 'fetch' }, { id: 'delete-remote-tag', label: 'remove', danger: true }]
      : [{ id: 'create-branch', label: 'branch', disabled: !target.sha ? 'requires a commit' : undefined },
        { id: 'copy-name', label: 'copy' }],
    onChoose: (...args) => { actions.push(args) }, onLocate: sha => { actions.push(['locate', sha]) },
    onCancel: () => { actions.push(['cancel']) }, ...props,
  }
  const render = (extra: BrowserProps = {}) => h.mount(h.react.createElement(RefBrowser, { ...base, ...extra }))
  render()
  await h.settle()
  const all = (selector: string) => body.querySelectorAll(selector)
  const one = (selector: string) => body.querySelector(selector)
  const control = (label: string) => all('.vcs-button, [role="menuitem"], [role="tab"]').find(button => textOf(button) === label)
  const change = (selector: string, value: string) => one(selector)!.props.onChange({ currentTarget: { value } })
  return {
    actions, render, one, all, control, text: () => textOf(body),
    row: (name: string) => all('.vcs-ref-name').find(button => button.getAttribute('aria-label') === name),
    search: (value: string) => change('[aria-label="refs.search"]', value),
    select: (value: string) => change('[aria-label="tag.remote"]', value),
  }
}

test('names locate without checking out, and all three menu gestures share focus, targets and busy rules', () => withHarness(async h => {
  const main = branch('main', true)
  const topic = branch('release/topic')
  const ui = await browser(h, { api: { refs: async () => listing([main, topic]) } })
  const search = h.document.activeElement
  assert.equal(search.getAttribute('aria-label'), 'refs.search')
  assert.equal(ui.row('main')!.getAttribute('aria-current'), 'true')
  assert.match(ui.text(), /origin\/main.*refs.noUpstream.*\/linked/u)
  h.keyDown(search, 'ArrowDown')
  assert.ok(h.document.activeElement === ui.row(main.name))
  h.keyDown(h.document.activeElement, 'End')
  const name = ui.row(topic.name)!
  assert.ok(h.document.activeElement === name)
  h.keyClick(name)
  assert.deepEqual(ui.actions, [['locate', head]])
  h.keyDown(name, 'F10', { shiftKey: true })
  h.flushFrames()
  assert.ok(h.document.activeElement === ui.control('branch'))
  h.keyDown(h.document.activeElement, 'ArrowDown')
  assert.ok(h.document.activeElement === ui.control('copy'))
  h.keyDown(h.document.activeElement, 'Escape')
  assert.ok(h.document.activeElement === name)
  assert.ok(!ui.one('[role="menu"]'))
  h.keyDown(name, 'ArrowRight')
  const more = h.document.activeElement
  assert.equal(more.getAttribute('aria-haspopup') ?? more.props['aria-haspopup'], 'menu')
  h.keyClick(more)
  h.flushFrames()
  h.keyDown(h.document.activeElement, 'Tab')
  assert.ok(h.document.activeElement === more)
  let prevented = false
  name.parentElement!.props.onContextMenu({
    currentTarget: name.parentElement, target: name, preventDefault: () => { prevented = true }, stopPropagation() {}, clientX: 57, clientY: 100,
  })
  h.flushFrames()
  assert.equal(prevented, true)
  assert.equal(ui.one('[role="menu"]')!.props.style.left, '57px')
  h.mouseClick(ui.control('branch')!)
  assert.deepEqual(ui.actions.at(-1), ['create-branch', topic])
  h.mouseClick(ui.one('[aria-label="refs.createBranch"]')!)
  assert.deepEqual(ui.actions.at(-1), ['create-branch', { kind: 'commit', name: 'HEAD', sha: head }])
  ui.render({ busy: true })
  h.mouseClick(more)
  h.flushFrames()
  assert.equal(ui.control('branch')!.getAttribute('aria-disabled'), 'true')
  h.mouseClick(ui.control('branch')!)
  assert.equal(ui.actions.length, 3)
  h.mouseClick(ui.control('copy')!)
  assert.deepEqual(ui.actions.at(-1), ['copy-name', topic])
  h.keyDown(more, 'Escape')
  assert.deepEqual(ui.actions.at(-1), ['cancel'])
}))

test('search, group and repository changes reject stale results, and pagination retries without losing the first page', () => withHarness(async h => {
  const requests: Array<{
    repo: string
    query: RefQuery
    signal: AbortSignal | undefined
    resolve: (value: RefListing) => void
    reject: (reason?: unknown) => void
  }> = []
  const api = {
    refs: (repo: string, query: RefQuery, signal?: AbortSignal) =>
      new Promise<RefListing>((resolve, reject) => { requests.push({ repo, query, signal, resolve, reject }) }),
  }
  const ui = await browser(h, { api })
  ui.search('  old  ')
  assert.equal(requests[1].query.search, 'old')
  ui.search('new')
  assert.ok(requests[0].signal!.aborted && requests[1].signal!.aborted)
  requests[2].resolve(listing([branch('new')], { more: true }))
  requests[1].resolve(listing([branch('old')]))
  await h.settle()
  assert.ok(ui.row('new') && !ui.row('old'))
  h.mouseClick(ui.control('history.loadMore')!)
  assert.deepEqual(requests[3].query, { kind: 'branch', search: 'new', offset: 1 })
  assert.ok(h.document.activeElement === ui.one('.vcs-ref-list'))
  requests[3].reject(new Error('read interrupted'))
  await h.settle()
  assert.match(ui.text(), /read interrupted/u)
  assert.ok(ui.row('new'))
  assert.ok(h.document.activeElement === ui.control('error.retry'))
  h.mouseClick(ui.control('error.retry')!)
  assert.deepEqual(requests[4].query, requests[3].query)
  requests[4].resolve(listing([branch('newer')]))
  await h.settle()
  assert.ok(ui.row('new') && ui.row('newer') && !ui.control('history.loadMore'))
  assert.ok(h.document.activeElement === ui.row('newer'))
  ui.search('  ')
  h.mouseClick(ui.control('refs.remoteBranches')!)
  assert.equal(requests[5].signal!.aborted, true)
  assert.deepEqual(requests[6].query, { kind: 'remote', offset: 0, search: '' })
  requests[6].resolve(listing([tracking('a/b', 'one'), tracking('fork', 'two'), tracking('a/b', 'three')]))
  await h.settle()
  assert.deepEqual(ui.all('.vcs-dialog-label').map(textOf), ['a/b', 'fork'])
  assert.deepEqual(ui.all('.vcs-ref-name').map(button => button.props['aria-label']), ['a/b/one', 'a/b/three', 'fork/two'])
  ui.search('obsolete')
  ui.render({ repo: '/other' })
  assert.equal(requests[7].signal!.aborted, true)
  assert.equal(requests[8].repo, '/other')
  requests[8].resolve(listing([], { head: null, remotes: [] }))
  requests[7].resolve(listing([tracking('a/b', 'obsolete')]))
  await h.settle()
  assert.match(ui.text(), /history.empty/u)
  assert.equal(ui.one('[aria-label="refs.createBranch"]')!.props['aria-disabled'], 'true')
  assert.ok(!ui.row('a/b/obsolete'))
  ui.search('absent')
  requests[9].resolve(listing([]))
  await h.settle()
  assert.match(ui.text(), /refs.noMatches/u)
  h.mouseClick(ui.control('refs.remoteBranches')!)
  requests[10].resolve(listing([], { remotes: [] }))
  await h.settle()
  assert.match(ui.text(), /error.noRemote/u)
}))

test('folded tiles resolve each exact tag independently including tags outside history and non-commit tags', () => withHarness(async h => {
  const tags = [detailed(tag('v1')), detailed(tag('v10', head)), detailed(tag('tree', null))]
  const queries: RefQuery[] = []
  const ui = await browser(h, { kind: 'tag', initialTags: tags, api: { refs: async (_repo: string, query: RefQuery) => {
    queries.push(query)
    return listing(tags.filter(row => row.name === query.name))
  } } })
  assert.deepEqual(queries, tags.map(({ name }) => ({ kind: 'tag', name })))
  for (const row of tags) h.mouseClick(ui.row(row.name)!)
  h.flushFrames()
  assert.deepEqual(ui.actions, [['locate', old], ['locate', head]])
  assert.equal(ui.control('branch')!.getAttribute('aria-description'), 'requires a commit')
  h.mouseClick(ui.control('branch')!)
  assert.equal(ui.actions.length, 2)
  h.keyDown(h.document.activeElement, 'Escape')
  h.mouseClick(ui.one('[aria-label="refs.createTag"]')!)
  assert.deepEqual(ui.actions.at(-1), ['create-tag', { kind: 'commit', name: 'HEAD', sha: head }])
  h.mouseClick(ui.control('refs.showAll')!)
  assert.deepEqual(queries.at(-1), { kind: 'tag', search: '', offset: 0 })
  assert.equal(h.document.activeElement.tagName, 'INPUT')
  ui.render({ initialTags: [{ name: 'v1', sha: head }, { name: 'v10', sha: head }] })
  await h.settle()
  assert.match(ui.text(), /refForm.changed/u)
  assert.ok(!ui.row('v1'))
  assert.ok(ui.row('v10'))
}))

test('direct openings verify the badge commit and preserve the complete annotation and unpeeled ID', () => withHarness(async h => {
  const item = detailed(tag('v1'))
  const ui = await browser(h, { kind: 'tag', initialName: item.name, initialSha: head, openMenu: true,
    api: { refs: async () => listing([item]) } })
  assert.ok(!ui.one('[role="menu"]'))
  assert.match(ui.text(), /refForm.changed/u)
  ui.render({ initialSha: old })
  await h.settle()
  assert.ok(h.document.activeElement === ui.control('refs.tagDetails'))
  h.mouseClick(ui.control('branch')!)
  assert.deepEqual(ui.actions, [['create-branch', item]])
  ui.render({ initialSha: old, openMenu: false })
  await h.settle()
  const details = textOf(ui.one('.vcs-tag-details'))
  for (const value of [old, oid, 'refs.signed', item.detail!.tagger!, item.detail!.message]) assert.ok(details.includes(value))
  assert.match(ui.text(), /refs.unverified/u)
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const copied: string[] = []
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} })
    h.mouseClick(ui.one('[aria-label="refs.copyObject"]')!)
    await h.settle()
    assert.match(ui.text(), /refs.copyFailed/u)
    ;(globalThis.navigator as { clipboard?: { writeText: (value: string) => Promise<void> } }).clipboard = {
      writeText: async value => { copied.push(value) },
    }
    h.mouseClick(ui.one('[aria-label="refs.copyObject"]')!)
    await h.settle()
    assert.deepEqual(copied, [oid])
    assert.doesNotMatch(ui.text(), /refs.copyFailed/u)
    h.mouseClick(ui.one('[aria-label="refs.copyTarget"]')!)
    await h.settle()
    assert.deepEqual(copied, [oid, old])
  } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved)
    else delete (globalThis as { navigator?: Navigator }).navigator
  }
  h.keyDown(h.document.activeElement, 'Escape')
  assert.ok(!ui.one('.vcs-tag-details'))
  assert.ok(h.document.activeElement === ui.one('.vcs-ref-more'))
}))

test('tag actions wait for exact details, retry a failed read, and reject a replacement on the same commit', () => withHarness(async h => {
  const item = tag('stable')
  const reads: Array<{ signal: AbortSignal | undefined; resolve: (value: RefListing) => void; reject: (reason?: unknown) => void }> = []
  const ui = await browser(h, { kind: 'tag', api: { refs: async (_repo: string, query: RefQuery, signal?: AbortSignal) => {
    if (!query.name) return listing([item])
    return new Promise<RefListing>((resolve, reject) => { reads.push({ signal, resolve, reject }) })
  } } })
  const more = ui.one('.vcs-ref-more')!
  h.mouseClick(more)
  h.flushFrames()
  assert.ok(!ui.control('branch'))
  h.keyDown(h.document.activeElement, 'Escape')
  assert.equal(reads[0].signal!.aborted, true)
  h.mouseClick(more)
  reads[1].reject(new Error('annotation unavailable'))
  await h.settle()
  assert.match(ui.text(), /annotation unavailable/u)
  h.mouseClick(ui.control('error.retry')!)
  reads[2].resolve(listing([detailed({ ...item, oid: head })]))
  await h.settle()
  assert.match(ui.text(), /refForm.changed/u)
  assert.ok(!ui.control('branch'))
  h.mouseClick(ui.control('error.retry')!)
  await h.settle()
  h.mouseClick(ui.one('.vcs-ref-more')!)
  reads[3].resolve(listing([detailed(item)]))
  await h.settle()
  h.mouseClick(ui.control('branch')!)
  assert.deepEqual(ui.actions, [['create-branch', detailed(item)]])
}))

test('remote status requires an explicit check and discards cancelled, superseded and failed snapshots', () => withHarness(async h => {
  const checks: Array<{
    repo: string
    remote: string
    signal: AbortSignal | undefined
    resolve: (value: RemoteTagListing) => void
    reject: (reason?: unknown) => void
  }> = []
  const ui = await browser(h, { kind: 'tag', api: {
    refs: async () => listing([tag('release')]),
    remoteTags: (repo: string, remote: string, signal?: AbortSignal) =>
      new Promise<RemoteTagListing>((resolve, reject) => { checks.push({ repo, remote, signal, resolve, reject }) }),
  } })
  assert.ok(ui.control('refs.checkRemote')!.props.disabled)
  ui.select('origin')
  assert.match(ui.text(), /refs.unchecked/u)
  assert.equal(checks.length, 0)
  h.mouseClick(ui.control('refs.checkRemote')!)
  h.mouseClick(ui.control('refs.checkRemote')!)
  assert.equal(checks.length, 1)
  ui.select('fork')
  assert.equal(checks[0].signal!.aborted, true)
  h.mouseClick(ui.control('refs.checkRemote')!)
  assert.equal(checks[1].repo, '/repo')
  assert.equal(checks[1].remote, 'fork')
  checks[1].resolve({ remote: 'fork', tags: [{ name: 'release', oid }] })
  checks[0].resolve({ remote: 'origin', tags: [] })
  await h.settle()
  assert.match(ui.text(), /refs.same/u)
  ui.render({ t: key => key })
  assert.equal(checks.length, 2)
  h.mouseClick(ui.control('refs.checkRemote')!)
  assert.doesNotMatch(ui.text(), /refs.same/u)
  checks[2].reject(new Error('offline'))
  await h.settle()
  assert.match(ui.text(), /refs.checkFailed.*offline/u)
  assert.doesNotMatch(ui.text(), /refs.same|refs.localOnly/u)
  h.mouseClick(ui.control('error.retry')!)
  checks[3].resolve({ remote: 'fork', tags: [] })
  await h.settle()
  assert.match(ui.text(), /refs.localOnly/u)
  h.mouseClick(ui.control('refs.checkRemote')!)
  h.unmount()
  assert.ok(checks[4].signal!.aborted)
}))

test('only exact local absence enables fetch, and remote deletion retains the checked remote object', () => withHarness(async h => {
  const missing = { name: 'missing', oid: old }
  const later = tag('later')
  const remoteLater = { name: later.name, oid: head }
  const checks: Array<{ name: string; resolve: (value: RefListing) => void; reject: (reason?: unknown) => void }> = []
  const ui = await browser(h, { kind: 'tag', api: {
    refs: async (_repo: string, query: RefQuery) => {
      if (query.name) return new Promise<RefListing>((resolve, reject) => { checks.push({ name: query.name!, resolve, reject }) })
      return query.offset ? listing([later]) : listing([tag('first')], { more: true })
    },
    remoteTags: async (_repo: string, remote: string) => ({ remote, tags: [missing, remoteLater] }),
  } })
  ui.select('fork')
  h.mouseClick(ui.control('refs.checkRemote')!)
  await h.settle()
  assert.deepEqual(checks.map(check => check.name), ['missing', 'later'])
  assert.doesNotMatch(ui.text(), /refs.remoteOnly/u)
  checks[0].reject(new Error('local check failed'))
  checks[1].resolve(listing([detailed(later)]))
  await h.settle()
  assert.match(ui.text(), /local check failed/u)
  assert.doesNotMatch(ui.text(), /refs.remoteOnly/u)
  assert.match(textOf(ui.row('later')), /refs.different/u)
  h.keyDown(ui.row('later')!, 'ContextMenu')
  h.flushFrames()
  assert.ok(!ui.control('fetch'))
  h.mouseClick(ui.control('remove')!)
  assert.deepEqual(ui.actions, [['delete-remote-tag', { kind: 'remote-tag', remote: 'fork', ...remoteLater }]])
  h.mouseClick(ui.control('error.retry')!)
  assert.equal(checks[2].name, missing.name)
  checks[2].resolve(listing([]))
  await h.settle()
  assert.match(textOf(ui.row('missing')), /refs.remoteOnly/u)
  h.mouseClick(ui.row('missing')!)
  h.flushFrames()
  h.mouseClick(ui.control('fetch')!)
  assert.deepEqual(ui.actions.at(-1), ['fetch-tag', { kind: 'remote-tag', remote: 'fork', ...missing }])
  h.mouseClick(ui.control('history.loadMore')!)
  await h.settle()
  assert.deepEqual(ui.all('.vcs-ref-name').map(button => button.props['aria-label']), ['first', 'later', 'missing'])
  assert.match(textOf(ui.row('later')), /refs.different/u)
}))

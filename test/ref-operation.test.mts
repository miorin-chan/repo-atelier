import test from 'node:test'
import assert from 'node:assert/strict'
import { type FakeElement, type Harness, loadClientModule, t, textOf, withHarness } from './.helpers/keyboard-harness.mts'
import type { ExpectedCheckout } from '../dist/core/protocol.js'
import type { RefEntry, RefListing, RefQuery, TagDetail } from '../dist/core/refs.js'
import type { Api } from '../dist/react/api.js'
import type { RefCommand, RefFormAction, RefOperationProps, RefTarget } from '../dist/react/ref-management.js'

const tip = '1'.repeat(40)
const head = '2'.repeat(40)
const oid = '3'.repeat(40)
const topic = {
  kind: 'branch', name: 'fix/v1', ref: 'refs/heads/fix/v1', sha: tip, oid: tip,
  current: false, checkout: null, upstream: 'upstream/release',
} satisfies Extract<RefEntry, { kind: 'branch' }>
const main = {
  ...topic, name: 'main', ref: 'refs/heads/main', sha: head, oid: head, current: true, checkout: '/repo',
} satisfies Extract<RefEntry, { kind: 'branch' }>
const remote = {
  kind: 'remote', name: 'team/fork/fix/v1', remote: 'team/fork', branch: 'fix/v1',
  ref: 'refs/remotes/team/fork/fix/v1', oid, sha: oid,
} satisfies Extract<RefEntry, { kind: 'remote' }>
const tag = { kind: 'tag', name: 'v1', ref: 'refs/tags/v1', oid, sha: tip } satisfies Extract<RefEntry, { kind: 'tag' }>
const remoteTag = { kind: 'remote-tag', name: tag.name, remote: remote.remote, oid } satisfies Extract<RefTarget, { kind: 'remote-tag' }>
const expected: ExpectedCheckout = { ref: 'refs/heads/main', head, worktree: '/repo/checkout' }
const list = (entries: RefEntry[], fields: Partial<RefListing> = {}): RefListing => ({
  entries, remotes: ['upstream', remote.remote], head, current: 'main', more: false, ...fields,
})

type FormProps = Partial<Omit<RefOperationProps, 'api'>> & { api?: Partial<Api> }
interface FormContext {
  body: FakeElement
  harness: Harness
  sent: RefCommand[]
  cancelled: boolean[]
  render: (changes?: FormProps) => void
  find: (selector: string) => FakeElement | null
  change: (id: string, value: string) => void
  check: (index: number, checked: boolean) => void
  submit: () => void
  blocked: () => void
}

/** Mount the actual dialog tree. In particular, submit even when aria-disabled to test its keyboard guard. */
function withForm(action: RefFormAction, target: RefTarget, run: (ctx: FormContext) => Promise<void> | void, fields: FormProps = {}) {
  return withHarness(async harness => {
    const { RefOperationDialog } = await loadClientModule('src/react/RefOperationDialog.tsx', harness)
    const { body } = harness.document
    const sent: RefCommand[] = []
    const cancelled: boolean[] = []
    const props: FormProps & {
      action: RefFormAction
      target: RefTarget
      repo: string
      t: typeof t
      busy: boolean
      error: RefOperationProps['error']
      onConfirm: (command: RefCommand) => void
      onCancel: () => void
      onClearError: () => void
    } = {
      action, target, repo: '/repo', t, busy: false, error: null,
      api: { refs: async (_repo: string, query: RefQuery) => list(query.kind === 'remote' ? [remote] : [main, topic]) },
      onConfirm: command => sent.push(command), onCancel: () => cancelled.push(true),
      onClearError: () => render({ error: null }), ...fields,
    }
    function render(changes: FormProps = {}) {
      Object.assign(props, changes)
      harness.mount(harness.react.createElement(RefOperationDialog, { ...props }))
    }
    const find = (selector: string) => body.querySelector(selector)
    const submit = () => find('.vcs-dialog')!.props.onSubmit({ preventDefault() {} })
    const change = (id: string, value: string) => find(`[id="${id}"]`)!.props.onChange({ currentTarget: { value } })
    const check = (index: number, checked: boolean) => body.querySelectorAll('[type="checkbox"]')[index].props.onChange({ currentTarget: { checked } })
    const blocked = () => {
      const count = sent.length
      assert.equal(find('[type="submit"]')!.getAttribute('aria-disabled'), 'true')
      submit()
      assert.equal(sent.length, count)
    }
    render()
    await harness.settle()
    await run({ body, harness, sent, cancelled, render, find, change, check, submit, blocked })
  })
}

test('a one-off push has an explicit destination and preserves the previous upstream by default', async () => {
  await withForm('push-to', topic, async ({ body, change, check, blocked, submit, sent }) => {
    blocked()
    change('vcs-ref-remote', remote.remote)
    change('vcs-ref-destination', 'fix..v1')
    blocked()
    assert.equal(textOf(body.querySelector('[role="alert"]')), 'error.branchInvalid')
    change('vcs-ref-destination', ' fix/release ')
    assert.ok(textOf(body).includes('refs/heads/fix/release'))
    assert.ok(textOf(body).includes(topic.upstream))
    submit()
    const request = {
      action: 'push-to', branch: topic.name, expectedTip: tip, remote: remote.remote,
      destination: 'fix/release', expectedUpstream: topic.upstream, setUpstream: false,
    }
    assert.deepEqual(sent[0], { domain: 'branch', request })
    check(0, true)
    assert.ok(textOf(body).includes('team/fork/fix/release'))
    submit()
    assert.deepEqual(sent[1].request, { ...request, setUpstream: true })
  })
})

test('upstream selection can reach a later page or clear tracking without a push', async () => {
  const queries: RefQuery[] = []
  const first = { ...remote, ref: 'refs/remotes/upstream/release', name: topic.upstream }
  const api = { async refs(_repo: string, query: RefQuery) {
    queries.push(query)
    // A moving list can repeat the last row. The cursor still counts both pages.
    return query.offset === 2 ? list([remote]) : list([first], { more: true })
  } }
  await withForm('set-upstream', topic, async ({ harness, body, change, blocked, check, submit, sent }) => {
    change('vcs-ref-branch', 'refs/remotes/upstream/release')
    blocked()
    for (let i = 0; i < 2; i++) {
      harness.mouseClick(body.querySelectorAll('.vcs-button').find(button => textOf(button) === 'history.loadMore')!)
      await harness.settle()
    }
    assert.deepEqual(queries, [{ kind: 'remote' }, { kind: 'remote', offset: 1 }, { kind: 'remote', offset: 2 }])
    assert.deepEqual(body.querySelector('[id="vcs-ref-branch"]')!.children.map(option => (option as FakeElement).props.value), ['', first.ref, remote.ref])
    change('vcs-ref-branch', remote.ref)
    assert.ok(textOf(body).includes(remote.name))
    submit()
    check(0, true)
    assert.ok(!body.querySelector('[id="vcs-ref-branch"]'))
    submit()
    const request = { action: 'set-upstream', branch: topic.name, expectedTip: tip, expectedUpstream: topic.upstream }
    assert.deepEqual(sent, [remote.name, null].map(upstream => ({ domain: 'branch', request: { ...request, upstream } })))
  }, { api })
})

test('creating a local branch separates tracking and checkout and preserves slash-containing names', async () => {
  await withForm('create-local', remote, async ({ harness, change, check, submit, blocked, sent }) => {
    assert.equal(harness.document.activeElement.props.value, remote.branch)
    submit()
    change('vcs-ref-local', '-unsafe')
    blocked()
    change('vcs-ref-local', 'release')
    check(0, false)
    check(1, true)
    submit()
    const source = { action: 'create-local', branch: remote.name, expectedTip: remote.oid }
    assert.deepEqual(sent.map(command => command.request), [
      { ...source, local: remote.branch, track: true, checkout: false },
      { ...source, local: 'release', track: false, checkout: true },
    ])
  })
})

test('fast-forward excludes occupied branches, cancels superseded searches and pins both tips', async () => {
  const occupied = { ...topic, checkout: '/elsewhere' }
  const pending = Promise.withResolvers<RefListing>()
  let signal: AbortSignal | undefined
  const api = { async refs(_repo: string, query: RefQuery, abort?: AbortSignal) {
    if (query.search === 'old') { signal = abort; return pending.promise }
    return list(query.search ? [topic] : [main, occupied])
  } }
  await withForm('fast-forward', remote, async ({ harness, body, find, change, blocked, submit, sent }) => {
    assert.ok(textOf(body).includes(occupied.checkout))
    change('vcs-ref-branch', occupied.ref)
    blocked()
    const search = (value: string) => find('[aria-label="refForm.filterBranches"]')!.props.onChange({ currentTarget: { value } })
    search('old')
    search('fix')
    assert.equal(signal!.aborted, true)
    pending.resolve(list([occupied]))
    await harness.settle()
    assert.ok(!textOf(body).includes(occupied.checkout))
    change('vcs-ref-branch', topic.ref)
    submit()
    assert.deepEqual(sent, [{ domain: 'branch', request: {
      action: 'fast-forward', branch: remote.name, expectedTip: remote.oid, local: topic.name, localTip: topic.oid,
    } }])
  }, { api })
})

test('merge strategies preserve source, receiving ref, worktree and HEAD, and stale checkouts stay blocked', async () => {
  await withForm('merge', topic, async ({ harness, body, find, render, change, check, submit, sent, blocked, cancelled }) => {
    for (const value of [expected.worktree, expected.head, expected.ref, topic.ref, topic.oid]) assert.ok(textOf(body).includes(value))
    assert.equal(textOf(harness.document.activeElement), 'branch.cancel')
    const choices = ['default', 'ff-only', 'no-ff', 'squash']
    const select = () => find('[id="vcs-ref-strategy"]')!
    const pause = () => find('[type="checkbox"]')
    assert.deepEqual(select().children.map(option => (option as FakeElement).props.value), choices)
    for (const strategy of choices) {
      change('vcs-ref-strategy', strategy)
      assert.equal(textOf(body).includes('refForm.squashHint'), strategy === 'squash')
      assert.equal(!!pause(), strategy === 'no-ff')
      submit()
      assert.deepEqual(sent.at(-1), { domain: 'branch', request: {
        action: 'merge', branch: topic.name, expectedTip: topic.oid, strategy, expected,
      } })
      if (strategy === 'no-ff') {
        assert.equal(pause()!.props.checked, false)
        check(0, true)
        assert.equal(select().props.value, 'no-ff')
        assert.match(textOf(body), /refForm\.pauseHint/u)
        submit()
        assert.equal((sent.at(-1)!.request as { strategy?: string }).strategy, 'no-ff-pause')
      }
    }
    change('vcs-ref-strategy', 'no-ff')
    assert.equal(pause()!.props.checked, false)
    check(0, true)
    render({ action: 'merge-remote', target: remote })
    assert.ok(!pause())
    submit()
    assert.deepEqual(sent.at(-1)!.request, {
      action: 'merge-remote', branch: remote.name, expectedTip: remote.oid, strategy: 'default', expected,
    })
    render({ busy: true })
    blocked()
    harness.keyDown(find('.vcs-dialog')!, 'Escape')
    assert.equal(cancelled.length, 0)
    render({ busy: false, blocked: true })
    blocked()
    harness.keyDown(find('.vcs-dialog')!, 'Escape')
    assert.equal(cancelled.length, 1)
    render({ blocked: false, error: { code: 'checkout-stale', currentRef: 'refs/heads/renamed', currentHead: oid } })
    change('vcs-ref-strategy', 'ff-only')
    assert.ok(textOf(body).includes('refs/heads/renamed'))
    blocked()
  }, { expected })
})

test('delete compares exact branch identities and requires a second confirmation for the same mainline', async () => {
  const checks: RefQuery[] = []
  const api = { async refs(_repo: string, query: RefQuery) {
    if (!query.base) return list(query.kind === 'remote' ? [remote] : [topic, main])
    checks.push(query)
    const base = query.base === remote.ref ? remote : main
    return list([topic], { comparison: { ref: base.ref, oid: base.oid, unique: base === main ? 17 : 0 } })
  } }
  await withForm('delete', topic, async ({ harness, body, render, find, change, submit, blocked, sent }) => {
    blocked()
    change('vcs-ref-branch', main.ref)
    blocked()
    await harness.settle()
    assert.ok(textOf(body).includes('refForm.unmerged · 17'))
    assert.deepEqual(checks, [{ kind: 'branch', name: topic.name, base: main.ref }])
    const button = find('[type="submit"]')!
    assert.ok(button.classList.contains('vcs-button-danger'))
    button.focus()
    submit()
    render({ error: { code: 'branch-unmerged' } })
    assert.equal(textOf(harness.document.activeElement), 'branch.cancel')
    assert.equal(textOf(button), 'branch.deleteAnyway')
    submit()
    const request = { action: 'delete', branch: topic.name, expectedTip: topic.oid, base: { ref: main.ref, oid: main.oid } }
    assert.deepEqual(sent, [false, true].map(force => ({ domain: 'branch', request: { ...request, force } })))
    change('vcs-ref-branch', remote.ref)
    blocked()
    await harness.settle()
    assert.deepEqual(checks.at(-1), { kind: 'branch', name: topic.name, base: remote.ref })
    assert.ok(textOf(body).includes('refForm.unmerged · 0'))
    submit()
    assert.deepEqual(sent.at(-1)!.request, { ...request, force: false, base: { ref: remote.ref, oid: remote.oid } })
  }, { api })
})

test('a changed branch, changed mainline or newly occupied checkout prevents deletion', async () => {
  for (const [entry, base] of [[{ ...topic, oid }, main], [topic, { ...main, oid }], [{ ...topic, checkout: '/other' }, main]]) {
    const api = { async refs(_repo: string, query: RefQuery) {
      return query.base ? list([entry], { comparison: { ref: base.ref, oid: base.oid, unique: 0 } })
        : list(query.kind === 'branch' ? [main] : [])
    } }
    await withForm('delete', topic, async ({ harness, body, change, blocked }) => {
      change('vcs-ref-branch', main.ref)
      await harness.settle()
      assert.ok(textOf(body).includes(entry.checkout ?? 'refForm.changed'))
      blocked()
    }, { api })
  }
})

test('tag creation preserves multiline annotations and sends only the chosen type and exact source', async () => {
  const commit: RefTarget = { kind: 'commit', name: 'Fix the release', sha: head }
  await withForm('create-tag', commit, async ({ harness, body, find, render, change, blocked, submit, sent }) => {
    assert.ok(harness.document.activeElement === find('[id="vcs-tag-name"]'))
    assert.ok(textOf(body).includes(commit.name))
    blocked()
    change('vcs-tag-name', 'v1')
    change('vcs-tag-type', 'annotated')
    const message = 'Fix the release\n\n  Keep this indentation.'
    change('vcs-tag-message', message)
    submit()
    assert.deepEqual(sent[0], { domain: 'commit', request: { action: 'tag', name: 'v1', sha: head, tagType: 'annotated', message } })
    change('vcs-tag-type', 'lightweight')
    assert.ok(!find('[id="vcs-tag-message"]'))
    submit()
    assert.deepEqual(sent[1].request, { action: 'tag', name: 'v1', sha: head, tagType: 'lightweight' })
    render({ target: { ...tag, sha: null } })
    change('vcs-tag-name', 'v2')
    blocked()
    assert.ok(textOf(body).includes('refs.nonCommit'))
  })
})

test('when publication fails only a push of the newly created object is available', async () => {
  const requests: Array<{ repo: string; query: RefQuery }> = []
  const api = { async refs(repo: string, query: RefQuery) { requests.push({ repo, query }); return list([]) } }
  await withForm('create-tag', tag, async ({ harness, body, find, render, change, check, blocked, submit, sent }) => {
    change('vcs-tag-name', 'v2')
    change('vcs-tag-type', 'signed')
    assert.ok(textOf(body).includes('refForm.signHint'))
    assert.equal(requests.length, 0)
    check(0, true)
    await harness.settle()
    blocked()
    change('vcs-ref-remote', remote.remote)
    submit()
    assert.deepEqual(sent[0], { domain: 'commit', publishTo: remote.remote, request: {
      action: 'tag', sha: tip, name: 'v2', tagType: 'signed', message: '', source: { ref: tag.ref, oid },
    } })
    const created = { name: 'v2', remote: remote.remote, oid: '4'.repeat(40) }
    render({ created, error: { code: 'tag-push-failed' } })
    assert.ok(textOf(body).includes('refForm.created'))
    assert.ok(textOf(body).includes(created.oid))
    assert.equal(textOf(find('[type="submit"]')), 'refForm.retryPush')
    assert.ok(!find('[id="vcs-tag-name"]'))
    assert.ok(!find('[id="vcs-ref-remote"]'))
    submit()
    assert.deepEqual(sent[1], { domain: 'tag', request: {
      action: 'push', tag: created.name, remote: remote.remote, expectedTip: created.oid,
    } })
    assert.deepEqual(requests, [{ repo: '/repo', query: { kind: 'remote' } }])
  }, { api })
})

test('signed tag edits obtain exact original details and require explicit re-signing for each operation', async () => {
  const detail = { type: 'signed', target: tip, targetType: 'commit' } as unknown as TagDetail
  const queries: RefQuery[] = []
  const api = { async refs(_repo: string, query: RefQuery) { queries.push(query); return list([{ ...tag, detail }]) } }
  await withForm('rename-tag', tag, async ({ body, render, change, check, blocked, submit, sent }) => {
    assert.deepEqual(queries, [{ kind: 'tag', name: tag.name }])
    for (const value of [tag.ref, oid, tip, 'refForm.rebuild', 'refForm.resign']) assert.ok(textOf(body).includes(value))
    change('vcs-ref-tag-new', 'release/v1')
    blocked()
    check(0, true)
    submit()
    assert.deepEqual(sent[0], { domain: 'tag', request: {
      action: 'rename', name: 'release/v1', tag: tag.name, expectedTip: oid, resign: true,
    } })
    render({ action: 'move-tag', target: { ...tag, detail } })
    change('vcs-ref-tag-new', head)
    blocked()
    check(0, true)
    change('vcs-ref-tag-new', head.slice(0, 8))
    blocked()
    change('vcs-ref-tag-new', tip)
    blocked()
    change('vcs-ref-tag-new', head)
    submit()
    assert.deepEqual(sent[1], { domain: 'tag', request: { action: 'move', sha: head, tag: tag.name, expectedTip: oid, resign: true } })
    render({ target: { ...tag, oid: head, detail: { ...detail, type: 'annotated' } } })
    assert.ok(textOf(body).includes('refForm.rebuild'))
    assert.ok(!textOf(body).includes('refForm.resign'))
    change('vcs-ref-tag-new', oid)
    submit()
    assert.deepEqual(sent[2].request, { action: 'move', sha: oid, tag: tag.name, expectedTip: head })
  }, { api })
})

test('retagging the same commit invalidates the original edit before submission', async () => {
  const api = { async refs() {
    return list([{ ...tag, oid: head, detail: { type: 'annotated', target: tip } as unknown as TagDetail }])
  } }
  await withForm('rename-tag', tag, async ({ body, change, blocked }) => {
    change('vcs-ref-tag-new', 'release/v1')
    assert.ok(textOf(body).includes('refForm.changed'))
    blocked()
  }, { api })
})

test('tag push retries a failed local remote list and local deletion never includes a remote', async () => {
  let attempts = 0
  const api = { async refs() {
    if (++attempts === 1) throw { code: 'timeout' }
    return list([])
  } }
  await withForm('push-tag', tag, async ({ harness, body, find, change, render, blocked, submit, sent }) => {
    blocked()
    harness.mouseClick(body.querySelectorAll('.vcs-button').find(button => textOf(button) === 'error.retry')!)
    await harness.settle()
    assert.ok(harness.document.activeElement === find('[id="vcs-ref-remote"]'))
    change('vcs-ref-remote', remote.remote)
    submit()
    assert.deepEqual(sent[0], { domain: 'tag', request: { action: 'push', expectedTip: oid, remote: remote.remote, tag: tag.name } })
    render({ action: 'delete-tag' })
    assert.ok(!find('[id="vcs-ref-remote"]'))
    assert.ok(textOf(body).includes('tag.deleteText'))
    submit()
    assert.deepEqual(sent[1], { domain: 'tag', request: { action: 'delete', expectedTip: oid, tag: tag.name } })
    assert.equal(attempts, 2)
  }, { api })
})

test('fetch uses the remote object and deletion requires a separate acknowledgement bound to that remote and object', async () => {
  await withForm('fetch-tag', remoteTag, async ({ harness, body, find, render, check, blocked, submit, sent }) => {
    submit()
    const request = { tag: tag.name, remote: remote.remote, expectedTip: oid }
    assert.deepEqual(sent[0], { domain: 'tag', request: { ...request, action: 'fetch' } })
    render({ action: 'delete-remote-tag' })
    for (const value of ['/repo', tag.ref, oid, remote.remote]) assert.ok(textOf(body).includes(value))
    assert.equal(textOf(harness.document.activeElement), 'branch.cancel')
    assert.ok(find('[type="submit"]')!.classList.contains('vcs-button-danger'))
    blocked()
    check(0, true)
    submit()
    assert.deepEqual(sent[1], { domain: 'tag', request: { ...request, action: 'delete-remote' } })
    render({ target: { ...remoteTag, remote: 'another' } })
    blocked()
    check(0, true)
    render({ target: { ...remoteTag, remote: 'another', oid: tip } })
    blocked()
    check(0, true)
    render({ error: { code: 'ref-stale' } })
    blocked()
  })
})

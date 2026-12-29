import assert from 'node:assert/strict'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { createWatchHub } from '../dist/node/index.js'
import type { FileListener } from '../dist/node/watch-files.js'

function subscribe(t: TestContext, watchedRefs: (root: string, signal: AbortSignal) => Promise<string[]>, roots = ['main']) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const common = join('main', '.git')
  const listeners = new Map<FileListener, string>()
  const files = {
    directory(path: string, listener: FileListener) {
      listeners.set(listener, path)
      return () => { listeners.delete(listener) }
    },
    tree: async () => () => {},
  }
  const hub = createWatchHub({} as never, { files, signal: lifetime.signal })
  const backend = { gitDir: async () => common, watchedRefs }
  const opening = hub.open({
    scopeId: 'panel', cwd: 'main', roots, common, client: undefined,
    repo: { root: 'main', vcs: 'git', backend: backend as never },
    request: new Request('http://localhost/api/vcs.watch'),
  })
  async function tick() {
    t.mock.timers.tick(100)
    await setImmediate()
  }
  function change(name: string) {
    for (const [listener, path] of listeners) if (path === common) listener('change', name)
  }
  return { opening, change, tick, listeners, common }
}

test('slow initial Git ref discovery coalesces notifications across batches into one fresh read', async t => {
  const first = Promise.withResolvers<string[]>()
  let reads = 0
  const { opening, change, tick, listeners, common } = subscribe(t, async () =>
    ++reads === 1 ? first.promise : ['refs/heads/topic'])
  await setImmediate()
  assert.equal(reads, 1)
  for (const name of ['HEAD', 'config', 'packed-refs']) {
    change(name)
    await tick()
  }
  assert.equal(reads, 1)
  first.resolve(['refs/heads/old/branch'])
  await opening
  assert.ok(![...listeners.values()].includes(join(common, 'refs', 'heads', 'old')))
  await tick()
  await tick()
  assert.equal(reads, 2)
  assert.ok([...listeners.values()].includes(join(common, 'refs', 'heads')))
})

test('a failed worktree ref read waits for its slow sibling before the queued refresh', async t => {
  const slow = Promise.withResolvers<string[]>()
  const reads: string[] = []
  const { opening, change, tick } = subscribe(t, async root => {
    reads.push(root)
    if (reads.length === 3) throw new Error('worktree unavailable')
    return reads.length === 4 ? slow.promise : []
  }, ['main', 'linked'])
  await opening
  change('HEAD')
  await tick()
  change('config')
  await tick()
  assert.equal(reads.length, 4)
  slow.resolve([])
  await setImmediate()
  await tick()
  assert.deepEqual(reads, ['main', 'linked', 'main', 'linked', 'main', 'linked'])
})

test('unsubscribing during a slow Git ref refresh drops its queued read and late watchers', async t => {
  const slow = Promise.withResolvers<string[]>()
  const signals: AbortSignal[] = []
  const { opening, change, tick, listeners } = subscribe(t, async (_root, signal) => {
    signals.push(signal)
    return signals.length === 1 ? ['refs/heads/main'] : slow.promise
  })
  const response = await opening
  change('HEAD')
  await tick()
  change('config')
  await tick()
  await response.body!.cancel()
  assert.ok(signals[1].aborted)
  slow.resolve(['refs/heads/late'])
  await setImmediate()
  await tick()
  assert.equal(signals.length, 2)
  assert.equal(listeners.size, 0)
})

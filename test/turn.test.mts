
import test from 'node:test'
import assert from 'node:assert/strict'

import { pickRepository } from '../dist/react/history/timeline-model.js'
import {
  createTurnSummaryStore, normalizeTurnHead, normalizeTurnSummary,
} from '../dist/react/turn-summary.js'

/** One tool/call event in turn 3. */
function call(callId, name, args) {
  return { type: 'tool/call', data: { turn: 3, callId, name, arguments: JSON.stringify(args) } }
}

/** One successful tool/result in turn 3. */
function result(callId, { isError = false, surfaceOp = 'append' } = {}) {
  return {
    type: 'tool/result',
    surfaceOp,
    data: { turn: 3, message: { isError, source: { callId } } },
  }
}

/** Start the definition's Turn-3 context. */
function startContext(definition) {
  const match = {
    event: { type: 'turn/start', data: { turn: 3 } },
    role: 'start',
  }
  return { state: definition.start({ key: 'vcs-changes:3' }, match) }
}

/** Apply one event as an update. */
function apply(definition, context, event) {
  return definition.update(context, { event, role: 'update' })
}

test('pickRepository prefers the persisted path, then the enclosing repository, then the first', () => {
  const list = [
    { path: '/w/sub', enclosing: false },
    { path: '/w', enclosing: true },
  ]
  assert.deepEqual(pickRepository(list, '/w/sub'), { path: '/w/sub', enclosing: false })
  assert.deepEqual(pickRepository(list, '/gone'), { path: '/w', enclosing: true })
  assert.deepEqual(pickRepository([{ path: '/w/sub', enclosing: false }], null), { path: '/w/sub', enclosing: false })
  assert.equal(pickRepository([], '/w'), null)
  assert.equal(pickRepository(null, '/w'), null)
})

test('normalizeTurnHead and normalizeTurnSummary validate per-turn payloads', () => {
  assert.deepEqual(normalizeTurnHead({ kind: 'branch', name: 'main' }), { kind: 'branch', name: 'main' })
  assert.equal(normalizeTurnHead({ kind: 'branch', name: '' }), null)
  assert.deepEqual(normalizeTurnHead({ kind: 'detached' }), { kind: 'detached' })
  assert.deepEqual(normalizeTurnHead({ kind: 'unborn' }), { kind: 'unborn' })
  assert.deepEqual(normalizeTurnHead({ kind: 'workingCopy', changeId: 'qpvuntsm' }), {
    kind: 'workingCopy',
    changeId: 'qpvuntsm',
  })
  assert.deepEqual(normalizeTurnHead({ kind: 'workingCopy', changeId: '' }), {
    kind: 'workingCopy',
    changeId: null,
  })
  assert.equal(normalizeTurnHead({ kind: 'unknown' }), null)
  assert.equal(normalizeTurnHead(null), null)

  assert.deepEqual(normalizeTurnSummary({
    turn: 3,
    head: { kind: 'branch', name: 'feat/a' },
    changed: 2,
    added: 14,
    deleted: 3,
  }), {
    head: { kind: 'branch', name: 'feat/a' },
    changed: 2,
    added: 14,
    deleted: 3,
  })

  // Non-repo workspace turn: counts without a repository head.
  assert.deepEqual(normalizeTurnSummary({
    turn: 1,
    head: null,
    changed: 1,
    added: 8,
    deleted: 0,
  }), {
    head: null,
    changed: 1,
    added: 8,
    deleted: 0,
  })

  // Head-only fallback when change counts were not recorded.
  assert.deepEqual(normalizeTurnSummary({
    turn: 2,
    head: { kind: 'workingCopy', changeId: 'abcd1234' },
    changed: null,
    added: null,
    deleted: null,
  }), {
    head: { kind: 'workingCopy', changeId: 'abcd1234' },
    changed: null,
    added: null,
    deleted: null,
  })

  assert.equal(normalizeTurnSummary({ head: null, changed: null, added: null, deleted: null }), null)
  assert.equal(normalizeTurnSummary({ head: null, changed: -1, added: 0, deleted: 0 }), null)
  assert.equal(normalizeTurnSummary({ head: null, changed: 1, added: 2 }), null)
  assert.equal(normalizeTurnSummary(null), null)

  const graph = { path: '/fixture/alpha', name: 'alpha', files: 1 }
  const summary = { head: null, changed: 2, added: 0, deleted: 0 }
  assert.deepEqual(normalizeTurnSummary({ ...summary, graphs: [null, graph, graph, { ...graph, path: '/bad', files: -1 }] }), {
    ...summary, graphs: [graph],
  })
  assert.deepEqual(normalizeTurnSummary({ ...summary, graphs: [{ ...graph, files: 3 }] }), summary)
})

test('normalizeTurnSummary keeps outside changes only when they fit inside the turn totals', () => {
  const totals = { head: null, changed: 3, added: 9, deleted: 4 }
  const outside = { files: [0, 2], added: 5, deleted: 4 }
  assert.deepEqual(normalizeTurnSummary({ ...totals, outside }), { ...totals, outside })

  for (const rejected of [
    null, [], { ...outside, files: [] }, { ...outside, files: [0, 0] }, { ...outside, files: [0, -1] },
    { ...outside, files: [0, '2'] }, { ...outside, files: [0, 1, 2, 3] }, { ...outside, added: 10 },
    { ...outside, deleted: 5 }, { files: [0], added: 1 },
  ]) assert.deepEqual(normalizeTurnSummary({ ...totals, outside: rejected }), totals, JSON.stringify(rejected))

  // A graph and the outside list cannot both claim the same file.
  const graph = { path: '/fixture/alpha', name: 'alpha', files: 2 }
  assert.deepEqual(normalizeTurnSummary({ ...totals, graphs: [graph], outside }), { ...totals, outside })
  const fitting = { ...graph, files: 1 }
  assert.deepEqual(normalizeTurnSummary({ ...totals, graphs: [fitting], outside }), { ...totals, graphs: [fitting], outside })
})

test('normalizeTurnSummary bounds disjoint review groups and the remaining graphs together', () => {
  const outside = { files: [1], added: 1, deleted: 2 }
  const totals = { head: null, changed: 3, added: 4, deleted: 3, outside }
  const ignored = { files: [0, 2], added: 3, deleted: 1 }
  const graph = { path: '/repo', name: 'repo', files: 1 }
  assert.deepEqual(normalizeTurnSummary({ ...totals, ignored, graphs: [graph] }), { ...totals, ignored })
  for (const invalid of [{ files: [1] }, { files: [3] }, { added: 4 }, { deleted: 2 }]) {
    assert.deepEqual(normalizeTurnSummary({ ...totals, ignored: { ...ignored, ...invalid } }), totals)
  }
})

/** Drain pending microtasks of an async store read. */
async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

/** Build a minimal JSON `Response` for mocked `fetchImpl` calls. */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('the turn-summary store caches resolved turns, remembers missing ones, and retries transient failures', async () => {
  const calls = []
  let failNetworkOnce = true
  const store = createTurnSummaryStore({
    maxIdle: 2,
    fetchImpl: async url => {
      const parsed = new URL(url, 'http://localhost')
      assert.equal(parsed.pathname, '/api/vcs.turn')
      const scopeId = parsed.searchParams.get('scopeId')
      const turn = Number(parsed.searchParams.get('turn'))
      const seq = parsed.searchParams.has('seq') ? Number(parsed.searchParams.get('seq')) : undefined
      calls.push([scopeId, turn, seq])
      if (turn === 1) {
        return jsonResponse({
          turn: 1,
          head: { kind: 'branch', name: 'main' },
          changed: 2,
          added: 15,
          deleted: 4,
        })
      }
      if (turn === 2) {
        return jsonResponse({ error: { code: 'not-found', message: 'gone' } }, 404)
      }
      if (turn === 3 && failNetworkOnce) {
        failNetworkOnce = false
        throw new TypeError('offline')
      }
      return jsonResponse({
        turn,
        head: { kind: 'branch', name: `branch-${turn}` },
        changed: 1,
        added: turn,
        deleted: 0,
      })
    },
  })

  let notified = 0
  const off1 = store.subscribe('s1', 1, 10, () => { notified += 1 })
  store.observe('s1', 1, 10)
  store.observe('s1', 1, 10)
  await settle()

  assert.deepEqual(calls, [['s1', 1, 10]])
  assert.equal(notified, 1)
  assert.deepEqual(store.get('s1', 1, 10), {
    head: { kind: 'branch', name: 'main' },
    changed: 2,
    added: 15,
    deleted: 4,
  })
  off1()

  // Re-observing a cached turn makes no network request.
  store.observe('s1', 1, 10)
  await settle()
  assert.equal(calls.length, 1)

  // A 404 from a pre-restart turn marks the record missing and does not poll again.
  store.observe('s1', 2, 20)
  await settle()
  assert.equal(store.get('s1', 2, 20), null)
  store.observe('s1', 2, 20)
  await settle()
  assert.equal(calls.length, 2)

  // A transient network failure retries on a later observe or connection reset.
  const off3 = store.subscribe('s1', 3, 30, () => { notified += 1 })
  store.observe('s1', 3, 30)
  await settle()
  assert.equal(store.get('s1', 3, 30), null)
  store.reset()
  await settle()
  assert.deepEqual(store.get('s1', 3, 30), {
    head: { kind: 'branch', name: 'branch-3' },
    changed: 1,
    added: 3,
    deleted: 0,
  })
  // Settled turn 1 survived `reset()`.
  assert.equal(store.get('s1', 1, 10)?.head?.name, 'main')
  off3()

  // Unsubscribed entries past `maxIdle` evict in LRU order.
  store.observe('s1', 4, 40)
  await settle()
  assert.equal(store.get('s1', 1, 10), null, 'oldest idle turn evicted past maxIdle=2')
  assert.equal(store.get('s1', 3, 30)?.head?.name, 'branch-3')
  assert.equal(store.get('s1', 4, 40)?.head?.name, 'branch-4')

  store.dispose()
})

test('the turn-summary store aborts an in-flight read when its last banner unmounts', async () => {
  let aborted = false
  let requests = 0
  const store = createTurnSummaryStore({
    fetchImpl: (_url, init) => {
      requests += 1
      if (requests === 1) {
        return new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => {
            aborted = true
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
      }
      return Promise.resolve(jsonResponse({
        turn: 5,
        head: { kind: 'workingCopy', changeId: 'zyxw9876' },
        changed: 1,
        added: 6,
        deleted: 2,
      }))
    },
  })

  const off = store.subscribe('s2', 5, 50, () => {})
  store.observe('s2', 5, 50)
  await Promise.resolve()
  off()
  await settle()
  assert.equal(aborted, true)

  // Mounting again starts a clean request and resolves.
  const offAgain = store.subscribe('s2', 5, 50, () => {})
  store.observe('s2', 5, 50)
  await settle()
  assert.deepEqual(store.get('s2', 5, 50), {
    head: { kind: 'workingCopy', changeId: 'zyxw9876' },
    changed: 1,
    added: 6,
    deleted: 2,
  })
  offAgain()
  store.dispose()
})

test('the turn-summary store marks empty 200 payloads missing and malformed 200 payloads retryable', async () => {
  const attempts = new Map()
  const invalidPayloads = [
    null,
    {},
    { turn: 0, head: null, changed: null, added: null, deleted: null },
    { turn: 11, head: { kind: 'branch', name: '' }, changed: null, added: null, deleted: null },
    { turn: 12, head: null, changed: -1, added: 0, deleted: 0 },
    { turn: 13, head: null, changed: null, added: null, deleted: null, graphs: 'bad' },
  ]
  const store = createTurnSummaryStore({
    fetchImpl: async url => {
      const turn = Number(new URL(url, 'http://localhost').searchParams.get('turn'))
      const count = (attempts.get(turn) ?? 0) + 1
      attempts.set(turn, count)
      if (turn === 10) return jsonResponse({ turn: 10, head: null, changed: null, added: null, deleted: null })
      if (count === 1) return jsonResponse(invalidPayloads[turn - 20])
      return jsonResponse({ turn, head: { kind: 'branch', name: `fixed-${turn}` }, changed: 1, added: 2, deleted: 0 })
    },
  })

  // Legitimate empty non-repo turn payload is permanent missing and not retried.
  store.observe('s1', 10, 100)
  await settle()
  assert.equal(store.get('s1', 10, 100), null)
  store.observe('s1', 10, 100)
  await settle()
  assert.equal(attempts.get(10), 1)

  // Malformed 200 payloads stay retryable and recover on the next observe.
  for (let i = 0; i < invalidPayloads.length; i += 1) {
    const turn = 20 + i
    store.observe('s1', turn, 200 + i)
    await settle()
    assert.equal(store.get('s1', turn, 200 + i), null)
    assert.equal(attempts.get(turn), 1)
    store.observe('s1', turn, 200 + i)
    await settle()
    assert.equal(attempts.get(turn), 2, `turn ${turn} should retry malformed 200 payload`)
    assert.deepEqual(store.get('s1', turn, 200 + i), {
      head: { kind: 'branch', name: `fixed-${turn}` },
      changed: 1,
      added: 2,
      deleted: 0,
    })
  }
  store.dispose()
})

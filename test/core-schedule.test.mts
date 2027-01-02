import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CONCURRENCY,
  TaskPool,
  contentAnswer,
  createFetchSchedule,
  createReadFlight,
  parseFileAction,
} from '../dist/core/index.js'

test('core barrel re-exports concurrency, content-search, and files modules', () => {
  assert.equal(typeof CONCURRENCY.gitJobs, 'number')
  assert.equal(typeof TaskPool, 'function')
  assert.equal(typeof contentAnswer, 'function')
  assert.equal(typeof parseFileAction, 'function')
})

test('createReadFlight lets a stale read abort when its original waiter cancels while a replacement waits', async () => {
  const flights = createReadFlight<string>()
  const controllerA = new AbortController()
  const controllerB = new AbortController()
  const startedA = Promise.withResolvers<void>()
  let abortedA = false
  let calls = 0

  const readA = flights.read('/repo', signal => {
    calls += 1
    startedA.resolve()
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        abortedA = true
        reject(signal.reason)
      }, { once: true })
    })
  }, controllerA.signal)

  await startedA.promise
  flights.invalidate('/repo')

  const readB = flights.read('/repo', async () => {
    calls += 1
    return 'fresh'
  }, controllerB.signal)

  await Promise.resolve()
  controllerA.abort()

  await assert.rejects(readA, { name: 'AbortError' })
  assert.equal(abortedA, true, 'stale flight must abort when waiter A cancels')
  assert.equal(await readB, 'fresh')
  assert.equal(calls, 2)
})

test('createReadFlight rejects a cancelled replacement waiter without aborting the active stale read', async () => {
  const flights = createReadFlight<string>()
  const controllerA = new AbortController()
  const controllerB = new AbortController()
  const startedA = Promise.withResolvers<void>()
  const finishA = Promise.withResolvers<string>()
  let abortedA = false

  const readA = flights.read('/repo', signal => {
    startedA.resolve()
    signal.addEventListener('abort', () => { abortedA = true }, { once: true })
    return finishA.promise
  }, controllerA.signal)

  await startedA.promise
  flights.invalidate('/repo')

  const readB = flights.read('/repo', async () => assert.fail('cancelled waiter must not start a replacement read'), controllerB.signal)
  controllerB.abort()
  await assert.rejects(readB, { name: 'AbortError' })
  assert.equal(abortedA, false)

  finishA.resolve('stale-result')
  assert.equal(await readA, 'stale-result')
})

test('createReadFlight refuses an already-aborted signal without starting work', async () => {
  const flights = createReadFlight<string>()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    flights.read('/repo', async () => assert.fail('aborted caller must not run'), controller.signal),
    { name: 'AbortError' },
  )
})

test('createFetchSchedule preserves a newer markFetched window when an in-flight auto fetch fails', async () => {
  let now = 1000
  const schedule = createFetchSchedule(() => now)
  const target = { store: '/repo/.git', remote: 'origin', keys: ['/repo/.git'] }
  const started = Promise.withResolvers<void>()
  const failRun = Promise.withResolvers<void>()
  const never = () => assert.fail('unexpected call')

  const auto = schedule.fetch(target, 'auto', async () => {
    started.resolve()
    await failRun.promise
  }, never)

  await started.promise
  now = 2000
  const freshUntil = schedule.markFetched(target)
  failRun.reject(new Error('network blip'))

  assert.deepEqual(await auto, { outcome: 'skipped', remote: 'origin', nextEligibleAt: freshUntil })
  assert.deepEqual(await schedule.fetch(target, 'auto', never, never), {
    outcome: 'skipped',
    remote: 'origin',
    nextEligibleAt: freshUntil,
  })
})

test('createFetchSchedule preserves a markFetched window set during the pre-run yield and still backs off normal failures', async () => {
  let now = 1000
  const schedule = createFetchSchedule(() => now)
  const target = { store: '/repo/.git', remote: 'origin', keys: ['/repo/.git'] }
  const never = () => assert.fail('unexpected call')

  const auto = schedule.fetch(target, 'auto', async () => {
    throw new Error('network blip')
  }, never)
  const freshUntil = schedule.markFetched(target)
  assert.deepEqual(await auto, { outcome: 'skipped', remote: 'origin', nextEligibleAt: freshUntil })

  // Without an intervening markFetched, an expired failure escalates backoff normally.
  now = freshUntil
  assert.deepEqual(await schedule.fetch(target, 'auto', async () => {
    throw new Error('still down')
  }, never), { outcome: 'skipped', remote: 'origin', nextEligibleAt: now + 5 * 60_000 })
  now += 5 * 60_000
  assert.deepEqual(await schedule.fetch(target, 'auto', async () => {
    throw new Error('still down')
  }, never), { outcome: 'skipped', remote: 'origin', nextEligibleAt: now + 15 * 60_000 })
})

test('createFetchSchedule re-checks write reservations before a queued manual fetch starts', async () => {
  const schedule = createFetchSchedule(() => 1000)
  const remoteA = { store: '/repo/.git', remote: 'origin', keys: ['/repo/.git'] }
  const remoteB = { store: '/repo/.git', remote: 'upstream', keys: ['/repo/.git'] }
  const startedA = Promise.withResolvers<void>()
  const releaseA = Promise.withResolvers<void>()
  const busyError = new Error('repository busy')
  let ranB = false

  const fetchA = schedule.fetch(remoteA, 'manual', async () => {
    startedA.resolve()
    await releaseA.promise
  }, () => { throw busyError })
  const fetchB = schedule.fetch(remoteB, 'manual', async () => { ranB = true }, () => { throw busyError })
  const fetchBRejected = assert.rejects(fetchB, error => error === busyError)

  await startedA.promise
  const writer = schedule.beginWrite(remoteA.keys)
  assert.ok(writer !== undefined)
  let writerReady = false
  void writer.ready.then(() => { writerReady = true })

  releaseA.resolve()
  assert.equal((await fetchA).outcome, 'fetched')
  await fetchBRejected
  assert.equal(ranB, false, 'queued fetch must not overtake a reserved write')
  await writer.ready
  assert.equal(writerReady, true)
  writer.release()

  // Without a write reservation, the queued manual fetch runs once the conflicting fetch finishes.
  const releaseA2 = Promise.withResolvers<void>()
  const secondA = schedule.fetch(remoteA, 'manual', () => releaseA2.promise, () => { throw busyError })
  const secondB = schedule.fetch(remoteB, 'manual', async () => { ranB = true }, () => { throw busyError })
  releaseA2.resolve()
  assert.equal((await secondA).outcome, 'fetched')
  assert.equal((await secondB).outcome, 'fetched')
  assert.equal(ranB, true)
})

test('TaskPool hands off an admitted slot when the waiter aborts before resuming', async () => {
  const pool = new TaskPool(1)
  const releaseFirst = await pool.acquire()
  const controllerB = new AbortController()
  let ranC = false

  const waitB = pool.acquire(controllerB.signal)
  const waitC = pool.run(async () => {
    ranC = true
    return 'c'
  })

  // Release admits B synchronously; aborting before B's microtask resumes must pass the slot to C.
  releaseFirst()
  controllerB.abort()

  await assert.rejects(waitB, { name: 'AbortError' })
  assert.equal(await waitC, 'c')
  assert.equal(ranC, true)
  assert.equal(pool.running, 0)
  assert.equal(pool.waiting, 0)

  // With no waiter behind B, running must drop back to 0.
  const releaseOnly = await pool.acquire()
  const controllerSolo = new AbortController()
  const waitSolo = pool.acquire(controllerSolo.signal)
  releaseOnly()
  controllerSolo.abort()
  await assert.rejects(waitSolo, { name: 'AbortError' })
  assert.equal(pool.running, 0)
  assert.equal(pool.waiting, 0)
})

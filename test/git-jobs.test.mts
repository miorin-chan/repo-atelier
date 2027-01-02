import assert from 'node:assert/strict'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { GitRunner } from '../dist/node/git/runner.js'
import { isJjRead, JujutsuRunner } from '../dist/node/jj/runner.js'

const limit = 8

function fixture() {
  const warnings: string[] = []
  const jobs: Array<{
    cwd: string, argv: string[], signal: AbortSignal, stopped: number, waits: number,
    result: ReturnType<typeof Promise.withResolvers<{ exitCode: number }>>,
    exit: ReturnType<typeof Promise.withResolvers<boolean>>,
  }> = []
  const subprocess = {
    resolveExecutable: async () => '/git',
    spawn({ cwd, signal, argv }: { cwd: string, signal: AbortSignal, argv: string[] }) {
      if (cwd === 'missing') throw new Error('spawn failed')
      const result = Promise.withResolvers<{ exitCode: number }>()
      const exit = Promise.withResolvers<boolean>()
      const job = { cwd, argv, signal, result, exit, stopped: 0, waits: 0 }
      jobs.push(job)
      if (!cwd.startsWith('pending')) result.resolve({ exitCode: 0 })
      return {
        collected: {}, done: result.promise,
        terminate() { job.stopped++ },
        waitForExit() { job.waits++; return exit.promise },
      }
    },
  }
  const runner = (local = false) => new GitRunner({
    subprocess, logger: { warn: (message: string) => warnings.push(message) },
  } as never, local ? 'git-readonly' : undefined)
  const run = (cwd: string, opts = {}, local = false) => runner(local).run(['rev-parse', 'HEAD'], { cwd, ...opts })
  const fill = () => Promise.all(Array.from({ length: limit }, (_, i) => run(String(i))))
  return { jobs, warnings, run, fill, subprocess, runner }
}

test('direct results stay prompt while independent runners share exit capacity in FIFO order', async () => {
  const { jobs, run, fill } = fixture()
  await fill()
  const first = run('temporary', {}, true)
  const second = run('ordinary')
  await turn()
  assert.equal(jobs.length, limit)
  const other = fixture()
  await other.run('independent')
  other.jobs[0].exit.resolve(true)
  jobs[0].exit.resolve(true)
  await first
  assert.deepEqual(jobs.slice(limit).map(j => j.cwd), ['temporary'])
  jobs[1].exit.resolve(true)
  await second
  assert.equal(jobs.at(-1)?.cwd, 'ordinary')
  jobs.forEach(job => job.exit.resolve(true))
})

test('aborted and expired queue entries never spawn or steal the next grant', async () => {
  const { jobs, run, fill } = fixture()
  await fill()
  const controller = new AbortController()
  const cancelled = assert.rejects(run('cancelled', { signal: controller.signal }), { name: 'AbortError' })
  const expired = assert.rejects(run('expired', { timeoutMs: 10 }), { code: 'timeout' })
  await turn()
  controller.abort()
  await Promise.all([cancelled, expired, delay(20)])
  const next = run('next')
  jobs[0].exit.resolve(true)
  await next
  assert.deepEqual(jobs.slice(limit).map(j => j.cwd), ['next'])
  jobs.forEach(job => job.exit.resolve(true))
})

test('a full queue rejects excess work and cancellation removes its entries immediately', async () => {
  const { run, jobs, fill } = fixture()
  await fill()
  const controller = new AbortController()
  const queue = Array.from({ length: 256 }, (_, i) =>
    assert.rejects(run(`queued-${i}`, { signal: controller.signal }), { name: 'AbortError' }))
  await turn()
  await assert.rejects(run('excess'), { code: 'git-capacity' })
  controller.abort()
  const next = run('next')
  await Promise.all(queue)
  jobs[0].exit.resolve(true)
  await next
  assert.deepEqual(jobs.slice(limit).map(job => job.cwd), ['next'])
  jobs.forEach(job => job.exit.resolve(true))
})

test('a failed spawn releases its reservation but a rejected direct outcome still needs exit confirmation', async () => {
  const { jobs, run } = fixture()
  await assert.rejects(run('missing'), { code: 'internal' })
  const failed = assert.rejects(run('pending-error'), { code: 'internal' })
  await turn()
  jobs[0].result.reject(new Error('provider error'))
  await failed
  await Promise.all(Array.from({ length: limit - 1 }, (_, i) => run(String(i))))
  const next = run('next')
  await turn()
  assert.equal(jobs.length, limit)
  jobs[0].exit.resolve(true)
  await next
  jobs.forEach(job => job.exit.resolve(true))
})

test('a stuck read can be cancelled or time out without freeing a still-live job', { timeout: 2000 }, async () => {
  const { jobs, run } = fixture()
  const controller = new AbortController()
  const cancelled = assert.rejects(run('pending-cancel', { signal: controller.signal }), { name: 'AbortError' })
  const expired = assert.rejects(run('pending-timeout', { timeoutMs: 10 }), { code: 'timeout' })
  await turn()
  controller.abort()
  await Promise.all([cancelled, expired, delay(20)])
  assert.ok(jobs.every(job => job.signal.aborted))
  assert.ok(jobs.every(job => job.waits === 1))
  jobs[0].result.reject(new Error('late error'))
  await Promise.all(Array.from({ length: limit - 2 }, (_, i) => run(String(i))))
  const next = run('next')
  await turn()
  assert.equal(jobs.length, limit)
  jobs[1].exit.resolve(true)
  await next
  jobs[1].result.resolve({ exitCode: 0 })
  jobs.forEach(job => job.exit.resolve(true))
})

test('a stalled executable lookup cannot outlive the read deadline or poison later resolution', { timeout: 2000 }, async () => {
  const { subprocess, runner, jobs } = fixture()
  const lookup = Promise.withResolvers<string>()
  subprocess.resolveExecutable = () => lookup.promise
  const git = runner()
  const expired = assert.rejects(git.run(['status'], { cwd: 'slow', timeoutMs: 10 }), { code: 'timeout' })
  await Promise.all([expired, delay(20)])
  subprocess.resolveExecutable = async () => '/new/git'
  await git.run(['status'], { cwd: 'next' })
  lookup.resolve('/old/git')
  await turn()
  assert.equal(git.executable, '/new/git')
  assert.deepEqual(jobs.map(job => job.cwd), ['next'])
  jobs[0].exit.resolve(true)
})

test('a cancelled write still waits for its direct outcome and retains the user monitor policy', async () => {
  const { runner, jobs } = fixture()
  const controller = new AbortController()
  let ended = false
  const command = runner().run(['switch', '--', 'status'], { cwd: 'pending-write', signal: controller.signal })
  const cancelled = assert.rejects(command, { name: 'AbortError' }).then(() => { ended = true })
  await turn()
  controller.abort()
  await turn()
  assert.ok(!jobs[0].argv.includes('core.fsmonitor=false'))
  assert.equal(ended, false)
  jobs[0].result.resolve({ exitCode: 1 })
  await cancelled
  jobs[0].exit.resolve(true)
})

test('a late exit after the termination grace restores only the confirmed slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { run, jobs, warnings } = fixture()
  const controller = new AbortController()
  await Promise.all(Array.from({ length: limit }, (_, i) => run(String(i), { signal: controller.signal })))
  controller.abort()
  t.mock.timers.tick(2001)
  await assert.rejects(run('blocked'), { code: 'git-capacity' })
  assert.equal(warnings.length, limit)
  jobs[0].exit.resolve(true)
  await turn()
  await run('recovered')
  assert.equal(jobs.length, limit + 1)
  jobs.forEach(job => job.exit.resolve(true))
})

test('a failed observation can recover through termination and a confirmed second wait', async () => {
  const { subprocess, run, jobs, warnings } = fixture()
  const spawn = subprocess.spawn
  subprocess.spawn = spec => {
    const handle = spawn(spec)
    const wait = handle.waitForExit
    handle.waitForExit = () => { handle.waitForExit = wait; throw new Error('temporary failure') }
    return handle
  }
  for (let i = 0; i <= limit; i++) {
    await run(String(i))
    assert.equal(jobs[i].stopped, 1)
    jobs[i].exit.resolve(true)
    await turn()
  }
  assert.deepEqual(warnings, [])
})

test('lost observations never replenish capacity and exhaustion rejects queued and future commands', async () => {
  const { jobs, warnings, run, fill } = fixture()
  await fill()
  const queued = assert.rejects(run('blocked'), { code: 'git-capacity' })
  await turn()
  for (const [i, job] of jobs.entries()) {
    if (i % 2) job.exit.reject(new Error('private details'))
    else job.exit.resolve(false)
  }
  await queued
  await assert.rejects(run('still blocked'), { code: 'git-capacity' })
  assert.equal(jobs.length, limit)
  assert.ok(jobs.every(job => job.stopped === 1 && job.waits === 2))
  assert.ok(warnings.length > 0)
  assert.doesNotMatch(warnings.join(' '), /private details/u)
})

test('an already-aborted caller throws AbortError instead of git-capacity when queue is full or exhausted', async () => {
  const { jobs, run, fill } = fixture()
  await fill()
  const queueController = new AbortController()
  const queue = Array.from({ length: 256 }, (_, i) =>
    assert.rejects(run(`queued-${i}`, { signal: queueController.signal }), { name: 'AbortError' }))
  await turn()
  const aborted = AbortSignal.abort()
  await assert.rejects(run('already-aborted-full', { signal: aborted }), { name: 'AbortError' })
  await assert.rejects(run('live-excess'), { code: 'git-capacity' })
  queueController.abort()
  await Promise.all(queue)
  for (const job of jobs) job.exit.resolve(false)
  await turn()
  await assert.rejects(run('already-aborted-exhausted', { signal: aborted }), { name: 'AbortError' })
  await assert.rejects(run('live-exhausted'), { code: 'git-capacity' })
})

test('CommandRunner.resolve coalesces concurrent calls and retries transient failures without poisoning cache', async () => {
  const { subprocess, runner } = fixture()
  let calls = 0
  let current = Promise.withResolvers<string>()
  subprocess.resolveExecutable = () => {
    calls += 1
    return current.promise
  }
  const git = runner()
  const controller = new AbortController()
  const cancelled = assert.rejects(git.resolve(controller.signal), { name: 'AbortError' })
  const first = git.resolve()
  const second = git.resolve()
  assert.equal(calls, 1)
  controller.abort()
  await cancelled
  current.reject(new Error('EACCES'))
  assert.deepEqual(await Promise.all([first, second]), [null, null])
  assert.equal(git.executable, null)

  // Transient error was not permanently negative-cached; next call retries and succeeds.
  current = Promise.withResolvers<string>()
  const retried = git.resolve()
  assert.equal(calls, 2)
  current.resolve('/retry/git')
  assert.equal(await retried, '/retry/git')
  assert.equal(git.executable, '/retry/git')
  assert.equal(await git.resolve(), '/retry/git')
  assert.equal(calls, 2)

  // Explicit null return (confirmed missing binary) is cached.
  let missingCalls = 0
  const missing = createMissingRunner(() => { missingCalls += 1; return Promise.resolve(null as never) })
  assert.equal(await missing.resolve(), null)
  assert.equal(await missing.resolve(), null)
  assert.equal(missingCalls, 1)
})

function createMissingRunner(resolveExecutable: () => Promise<string>) {
  return new GitRunner({
    subprocess: {
      resolveExecutable,
      spawn() { throw new Error('unused') },
    },
  } as never)
}

test('JujutsuRunner shares an 8-slot pool independently of GitRunner and guards read exit', async () => {
  const { subprocess, warnings, run: runGit, fill: fillGit } = fixture()
  const jjJobs: Array<{
    cwd: string, argv: string[], signal: AbortSignal, stopped: number, waits: number,
    result: ReturnType<typeof Promise.withResolvers<{ exitCode: number }>>,
    exit: ReturnType<typeof Promise.withResolvers<boolean>>,
  }> = []
  const jjSubprocess = {
    resolveExecutable: async () => '/jj',
    spawn({ cwd, signal, argv }: { cwd: string, signal: AbortSignal, argv: string[] }) {
      const result = Promise.withResolvers<{ exitCode: number }>()
      const exit = Promise.withResolvers<boolean>()
      const job = { cwd, argv, signal, result, exit, stopped: 0, waits: 0 }
      jjJobs.push(job)
      if (!cwd.startsWith('pending')) result.resolve({ exitCode: 0 })
      return {
        collected: {}, done: result.promise,
        terminate() { job.stopped++ },
        waitForExit() { job.waits++; return exit.promise },
      }
    },
  }
  const sharedSubprocess = {
    resolveExecutable: async (name: string) => (name === 'git' ? '/git' : '/jj'),
    spawn: (spec: { cwd: string, signal: AbortSignal, argv: string[] }) =>
      spec.argv[0] === '/git' ? subprocess.spawn(spec) : jjSubprocess.spawn(spec),
  }
  const makeJj = () => new JujutsuRunner({
    subprocess: sharedSubprocess,
    logger: { warn: (message: string) => warnings.push(message) },
  } as never)

  assert.equal(isJjRead(['--ignore-working-copy', '--at-op=@', 'log']), true)
  assert.equal(isJjRead(['--ignore-working-copy', '--at-op=@', 'git', 'remote', 'list']), true)
  assert.equal(isJjRead(['--ignore-working-copy', '--at-op=@', 'op', 'integrate', '0'.repeat(128)]), false)
  assert.equal(isJjRead(['--ignore-working-copy', '--at-op=@', '--no-integrate-operation', 'bookmark', 'set', 'main']), false)
  assert.equal(isJjRead(['log']), false)

  // Fill all 8 Git slots first: JujutsuRunner must still run immediately on its own pool.
  const gitFilled = fillGit()
  await gitFilled
  const jjReads = Array.from({ length: limit }, (_, i) =>
    makeJj().run(['--ignore-working-copy', '--at-op=@', 'log'], { cwd: `jj-${i}` }))
  await Promise.all(jjReads)
  assert.equal(jjJobs.length, limit)

  // Excess queued callers abort or hit capacity; read abort returns immediately while keeping slot until exit proof.
  const abortController = new AbortController()
  const blocked = makeJj().run(['--ignore-working-copy', '--at-op=@', 'log'], { cwd: 'jj-queued', signal: abortController.signal })
  const writeCall = makeJj().run(['--ignore-working-copy', '--at-op=@', 'op', 'integrate', '0'.repeat(128)], { cwd: 'jj-write', signal: abortController.signal })
  await turn()
  assert.equal(jjJobs.length, limit)
  abortController.abort()
  await assert.rejects(blocked, { name: 'AbortError' })
  await assert.rejects(writeCall, { name: 'AbortError' })

  const activeRead = new AbortController()
  const pendingRead = makeJj().run(['--ignore-working-copy', '--at-op=@', 'log'], { cwd: 'pending-read', signal: activeRead.signal })
  const pendingWrite = makeJj().run(['--ignore-working-copy', '--at-op=@', 'op', 'integrate', '0'.repeat(128)], { cwd: 'pending-write' })
  jjJobs[0].exit.resolve(true)
  jjJobs[1].exit.resolve(false)
  await turn()
  assert.equal(jjJobs.length, limit + 1)
  assert.equal(jjJobs[1].stopped, 1)
  activeRead.abort()
  await assert.rejects(pendingRead, { name: 'AbortError' })
  jjJobs[limit].exit.resolve(true)
  await turn()
  assert.equal(jjJobs.length, limit + 2)
  assert.equal(jjJobs.at(-1)?.cwd, 'pending-write')
  jjJobs.at(-1)!.result.resolve({ exitCode: 0 })
  await pendingWrite
  for (const job of jjJobs) job.exit.resolve(true)
  await runGit('still-ok').catch(() => {})
})

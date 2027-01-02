/** Share Git admission across requests, backend instances and temporary views on one provider. */
import { CONCURRENCY, TaskPool } from '../core/concurrency.js'
import { VcsError } from '../core/errors.js'
import { untilAbort } from './command.js'
import type { AtelierHost, AtelierLogger, AtelierSpawnSpec, AtelierSubprocess, AtelierSubprocessHandle } from './host.js'

const { gitJobs, gitWaiting } = CONCURRENCY
const providers = new WeakMap<AtelierSubprocess, GitJobs>()

function busy(): VcsError {
  return new VcsError('git-capacity', 'Git is waiting for previous jobs to exit.')
}

class GitJobs {
  readonly #pool = new TaskPool(gitJobs)
  #unconfirmed = 0

  acquire(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.#unconfirmed === gitJobs || this.#pool.waiting >= gitWaiting) throw busy()
    return this.#pool.acquire(signal)
  }

  /** Failed observation costs one slot, never an unbounded list of handles or captured output. */
  track(
    handle: AtelierSubprocessHandle, outcome: AtelierSubprocessHandle['done'],
    { signal, graceMs }: AtelierSpawnSpec, release: () => void, logger?: AtelierLogger,
  ): void {
    let overdue = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const quarantine = () => {
      if (overdue) return
      overdue = true
      this.#unconfirmed++
      if (this.#unconfirmed === gitJobs) this.#pool.rejectWaiting(busy())
      logger?.warn?.(`Git exit unconfirmed. ${this.#unconfirmed}/${gitJobs} slots unavailable.`)
    }
    // The provider receives the same abort signal. Do not cancel our own proof of exit with it.
    const onAbort = () => { grace = setTimeout(quarantine, graceMs).unref() }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })

    const observe = async () => {
      try {
        if (!await confirmed(handle)) {
          handle.terminate()
          if (!await confirmed(handle)) {
            quarantine()
            return
          }
        }
        if (overdue) this.#unconfirmed--
        release()
      } finally {
        clearTimeout(grace)
        signal.removeEventListener('abort', onAbort)
      }
    }
    void outcome.then(observe, observe).catch(quarantine)
  }
}

async function confirmed(handle: AtelierSubprocessHandle): Promise<boolean> {
  try { return await handle.waitForExit() === true } catch { return false }
}

/** Reads may stop waiting before cleanup. Writes retain their route lock until the direct outcome. */
export async function spawnGit(ctx: AtelierHost, spec: AtelierSpawnSpec, mode: 'read' | 'command') {
  const { subprocess } = ctx
  let jobs = providers.get(subprocess)
  if (!jobs) {
    jobs = new GitJobs()
    providers.set(subprocess, jobs)
  }
  const release = await jobs.acquire(spec.signal)
  let handle: AtelierSubprocessHandle
  try {
    spec.signal.throwIfAborted()
    handle = subprocess.spawn(spec)
  } catch (error) {
    release()
    throw error
  }
  const done = mode === 'read' ? untilAbort(handle.done, spec.signal) : handle.done
  jobs.track(handle, done, spec, release, ctx.logger)
  return { collected: handle.collected, done }
}

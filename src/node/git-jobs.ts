/** Share Git admission across requests, backend instances and temporary views on one provider. */
import { VcsError } from '../core/errors.js'
import { untilAbort } from './command.js'
import type { AtelierHost, AtelierLogger, AtelierSpawnSpec, AtelierSubprocess, AtelierSubprocessHandle } from './host.js'

const MAX_JOBS = 8
const MAX_WAITING = 256
const providers = new WeakMap<AtelierSubprocess, GitJobs>()

interface Waiter {
  admit(): void
  fail(): void
}

function busy(): VcsError {
  return new VcsError('git-capacity', 'Git is waiting for previous jobs to exit.')
}

class GitJobs {
  #available = MAX_JOBS
  #unconfirmed = 0
  readonly #waiting = new Set<Waiter>()

  async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.#available) {
      this.#available--
      return
    }
    if (this.#unconfirmed === MAX_JOBS || this.#waiting.size >= MAX_WAITING) throw busy()
    await new Promise<void>((resolve, reject) => {
      const remove = () => {
        this.#waiting.delete(waiter)
        signal.removeEventListener('abort', cancel)
      }
      const cancel = () => { remove(); reject(signal.reason) }
      const waiter = {
        admit: () => { remove(); resolve() },
        fail: () => { remove(); reject(busy()) },
      }
      this.#waiting.add(waiter)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  release(): void {
    const next = this.#waiting.values().next().value
    if (next) next.admit()
    else this.#available++
  }

  /** Failed observation costs one slot, never an unbounded list of handles or captured output. */
  track(
    handle: AtelierSubprocessHandle, outcome: AtelierSubprocessHandle['done'],
    { signal, graceMs }: AtelierSpawnSpec, logger?: AtelierLogger,
  ): void {
    let overdue = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const quarantine = () => {
      if (overdue) return
      overdue = true
      this.#unconfirmed++
      if (this.#unconfirmed === MAX_JOBS) {
        for (const waiter of this.#waiting) waiter.fail()
      }
      logger?.warn?.(`Git exit unconfirmed. ${this.#unconfirmed}/${MAX_JOBS} slots unavailable.`)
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
        this.release()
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
  await jobs.acquire(spec.signal)
  let handle: AtelierSubprocessHandle
  try {
    spec.signal.throwIfAborted()
    handle = subprocess.spawn(spec)
  } catch (error) {
    jobs.release()
    throw error
  }
  const done = mode === 'read' ? untilAbort(handle.done, spec.signal) : handle.done
  jobs.track(handle, done, spec, ctx.logger)
  return { collected: handle.collected, done }
}

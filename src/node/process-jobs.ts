/** Share Git and Jujutsu admission across requests, backend instances and temporary views on one provider. */
import { CONCURRENCY, TaskPool } from '../core/concurrency.js'
import { VcsError } from '../core/errors.js'
import { untilAbort } from './command.js'
import type { AtelierHost, AtelierLogger, AtelierSpawnSpec, AtelierSubprocess, AtelierSubprocessHandle } from './host.js'

const { gitJobs, gitWaiting, jjJobs, jjWaiting } = CONCURRENCY
const gitProviders = new WeakMap<AtelierSubprocess, ProcessJobs>()
const jjProviders = new WeakMap<AtelierSubprocess, ProcessJobs>()

class ProcessJobs {
  readonly #pool: TaskPool
  readonly #label: string
  readonly #maxJobs: number
  readonly #maxWaiting: number
  readonly #busyMessage: string
  #unconfirmed = 0

  constructor(label: string, maxJobs: number, maxWaiting: number, busyMessage: string) {
    this.#label = label
    this.#maxJobs = maxJobs
    this.#maxWaiting = maxWaiting
    this.#busyMessage = busyMessage
    this.#pool = new TaskPool(maxJobs)
  }

  #busy(): VcsError {
    return new VcsError('git-capacity', this.#busyMessage)
  }

  acquire(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.#unconfirmed === this.#maxJobs || this.#pool.waiting >= this.#maxWaiting) throw this.#busy()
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
      if (this.#unconfirmed === this.#maxJobs) this.#pool.rejectWaiting(this.#busy())
      logger?.warn?.(`${this.#label} exit unconfirmed. ${this.#unconfirmed}/${this.#maxJobs} slots unavailable.`)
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

async function spawnManaged(
  providers: WeakMap<AtelierSubprocess, ProcessJobs>,
  createJobs: () => ProcessJobs,
  ctx: AtelierHost,
  spec: AtelierSpawnSpec,
  mode: 'read' | 'command',
) {
  const { subprocess } = ctx
  let jobs = providers.get(subprocess)
  if (!jobs) {
    jobs = createJobs()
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

/** Reads may stop waiting before cleanup. Writes retain their route lock until the direct outcome. */
export function spawnGit(ctx: AtelierHost, spec: AtelierSpawnSpec, mode: 'read' | 'command') {
  return spawnManaged(
    gitProviders,
    () => new ProcessJobs('Git', gitJobs, gitWaiting, 'Git is waiting for previous jobs to exit.'),
    ctx, spec, mode,
  )
}

/** Separate admission pool for Jujutsu so slow Git reads cannot starve Jujutsu or vice versa. */
export function spawnJj(ctx: AtelierHost, spec: AtelierSpawnSpec, mode: 'read' | 'command') {
  return spawnManaged(
    jjProviders,
    () => new ProcessJobs('Jujutsu', jjJobs, jjWaiting, 'Jujutsu is waiting for previous jobs to exit.'),
    ctx, spec, mode,
  )
}

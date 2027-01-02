/** Limits count different units. A request may hold a repository slot while waiting for a Git job. */
export const CONCURRENCY = {
  // Shared by Git or Jujutsu runners on one subprocess provider.
  gitJobs: 8,
  gitWaiting: 256,
  jjJobs: 8,
  jjWaiting: 256,
  // Per fetch scheduler. Batch sync has its own workspace preference in repository-config-limits.
  autoFetch: 2,
  // Per request.
  discovery: 8,
  repositories: 4,
  overviewStatus: 4,
  // Per repository or worktree.
  revisionCounts: 4,
  directoryEntries: 32,
  fileVersions: 8,
  // Per panel view.
  worktreeStatus: 4,
  tileHistory: 4,
  diff: 4,
  listings: 4,
  avatars: 2,
} as const

interface Waiter {
  admit(): void
  reject(error: unknown): void
}

/** FIFO admission. Use run for ordinary tasks, acquire when cleanup outlives the result. */
export class TaskPool {
  readonly #limit: number
  readonly #waiting = new Set<Waiter>()
  #running = 0

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid concurrency limit')
    this.#limit = limit
  }

  get running() { return this.#running }
  get waiting() { return this.#waiting.size }

  rejectWaiting(error: Error): void {
    for (const waiter of this.#waiting) waiter.reject(error)
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    if (this.#running < this.#limit) this.#running++
    else {
      await new Promise<void>((resolve, reject) => {
        const remove = () => {
          this.#waiting.delete(waiter)
          signal?.removeEventListener('abort', cancel)
        }
        const cancel = () => waiter.reject(signal?.reason)
        const waiter: Waiter = {
          admit: () => { remove(); resolve() },
          reject: error => { remove(); reject(error) },
        }
        this.#waiting.add(waiter)
        signal?.addEventListener('abort', cancel, { once: true })
      })
      if (signal?.aborted) {
        const next = this.#waiting.values().next().value
        if (next) next.admit()
        else this.#running--
        signal.throwIfAborted()
      }
    }

    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.#waiting.values().next().value
      if (next) next.admit()
      else this.#running--
    }
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal)
    try {
      signal?.throwIfAborted()
      return await task()
    } finally {
      release()
    }
  }
}

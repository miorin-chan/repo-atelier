import { abortError } from './errors.js'

/** One in-flight read for one root, shared by its waiters. */
interface Flight<T> {
  /** Aborts the read when every waiter has gone away. */
  controller: AbortController
  /** How many requests currently await this read. */
  waiters: number
  /** True once a write invalidated this read; the next request starts fresh. */
  stale: boolean
  /** The read's own result. */
  result: Promise<T>
}

/** Coalesced reads keyed by a working-directory or repository root. */
export interface ReadFlight<T> {
  /** Read one root's status, sharing an in-flight read. */
  read(root: string, run: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T>
  /** Mark the root's in-flight read stale so the next request replaces it. */
  invalidate(root: string): void
}

/** One inner read per root, with independently cancellable callers. */
export function createReadFlight<T>(): ReadFlight<T> {
  const byRoot = new Map<string, Flight<T>>()

  function wait(flight: Flight<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError())
    return new Promise((resolve, reject) => {
      flight.waiters += 1
      const onAbort = () => settle(reject, abortError())
      function settle<R>(callback: (value: R) => void, value: R): void {
        signal.removeEventListener('abort', onAbort)
        flight.waiters -= 1
        if (flight.waiters === 0) flight.controller.abort()
        callback(value)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      flight.result.then(
        value => { if (!signal.aborted) settle(resolve, value) },
        error => { if (!signal.aborted) settle(reject, error) },
      )
    })
  }

  function waitSettled(flight: Flight<T>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError())
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort)
        reject(abortError())
      }
      const onSettled = () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      flight.result.then(onSettled, onSettled)
    })
  }

  async function read(root: string, run: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted()
    let flight = byRoot.get(root)
    if (flight?.stale || flight?.controller.signal.aborted) {
      await waitSettled(flight, signal)
      return read(root, run, signal)
    }
    if (flight === undefined) {
      const controller = new AbortController()
      const created: Flight<T> = {
        controller,
        waiters: 0,
        stale: false,
        result: Promise.resolve()
          .then(() => run(controller.signal))
          .finally(() => {
            if (byRoot.get(root) === created) byRoot.delete(root)
          }),
      }
      flight = created
      byRoot.set(root, created)
    }
    return wait(flight, signal)
  }

  return {
    read,
    invalidate(root: string): void {
      const flight = byRoot.get(root)
      if (flight !== undefined) flight.stale = true
    },
  }
}

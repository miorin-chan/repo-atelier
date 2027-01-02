/**
 * The one place backend commands are started.
 *
 * argv is always built by the caller from fixed strings plus validated values,
 * never through a shell; the environment is scrubbed so a repository's own
 * configuration cannot redirect output, open an editor, or take a lock; and
 * every command has a deadline and a bound on captured stdout.
 */

import type { AtelierHost, AtelierSpawnSpec, AtelierSubprocessHandle } from './host.js'

import { abortError, outputTooLarge, timeoutError, VcsError } from '../core/errors.js'

/** Milliseconds one backend command may run before the request is abandoned. */
export const TIMEOUT_MS = 30_000
/** Deadline for a command that talks to a remote (fetch, push), including its hooks. */
export const REMOTE_TIMEOUT_MS = 120_000
/** Ceiling on one command's captured stdout. */
export const OUTPUT_MAX_BYTES = 8 * 1024 * 1024
/** Retained stderr tail; enough for diagnostics, never forwarded verbatim. */
export const STDERR_TAIL_BYTES = 16 * 1024
/** How long a terminated child gets to exit before being killed. */
export const TERMINATE_GRACE_MS = 2_000

type CommandHandle = Pick<AtelierSubprocessHandle, 'collected' | 'done'>

/** Stop waiting even if a provider ignores cancellation. Still consume any late rejection. */
export function untilAbort<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

/** The executable and fixed prefix one runner starts every command from. */
export interface CommandOptions {
  /** The executable name resolved on this host. */
  command: string
  /** Fixed arguments after the executable and before the caller's own. */
  args?: string[]
  /** Environment entries layered under the caller's own on every run. */
  env?: Record<string, string | undefined>
}

/** One command's directory, cancellation, input, and limits. */
export interface RunOptions {
  /** Directory to run in. */
  cwd: string
  /** Request cancellation. */
  signal?: AbortSignal
  /** Complete standard input, or ignored when absent. */
  stdin?: string
  /** stdout cap; {@link OUTPUT_MAX_BYTES} by default. */
  maxBytes?: number
  /** Deadline; {@link TIMEOUT_MS} by default. */
  timeoutMs?: number
  /** Extra environment entries for this run only. */
  env?: Record<string, string | undefined>
}

/** What one finished command reported. */
export interface CommandResult {
  /** Exit code, or null when the process died from a signal. */
  exitCode: number | null
  /** Captured stdout text. */
  stdout: string
  /** Captured stderr tail. */
  stderr: string
  /** True when stdout overflowed its cap and only the retained text remains. */
  lossy: boolean
}

/**
 * Run one external command to completion inside one directory.
 *
 * `run` reports the exit code and both output streams; it throws only when the
 * command could not be run or observed at all. Callers decide whether a
 * nonzero exit is a legitimate answer (an empty repository, for example).
 */
interface ResolveFlight {
  controller: AbortController
  waiters: number
  promise: Promise<string | null>
}

export class CommandRunner {
  #executable: string | null | undefined
  #resolving: ResolveFlight | undefined
  #command: string
  #prefixArgs: string[]
  #env: Record<string, string | undefined>

  /** The Host context this runner starts commands through. */
  declare readonly ctx: AtelierHost

  constructor(ctx: AtelierHost, { command, args = [], env = {} }: CommandOptions) {
    this.ctx = ctx
    this.#command = command
    this.#prefixArgs = args
    this.#env = env
  }

  /** The resolved executable, or null when this host does not have it. */
  get executable(): string | null {
    return this.#executable ?? null
  }

  /** Locate the executable once, coalescing concurrent lookups; transient failures are retried. */
  async resolve(signal?: AbortSignal): Promise<string | null> {
    if (this.#executable !== undefined) return this.#executable
    if (signal?.aborted) throw abortError()
    let flight = this.#resolving
    if (flight === undefined) {
      const controller = new AbortController()
      const created: ResolveFlight = {
        controller,
        waiters: 0,
        promise: Promise.resolve(null),
      }
      created.promise = (async () => {
        try {
          const executable = await this.ctx.subprocess.resolveExecutable(this.#command, undefined, controller.signal)
          if (this.#resolving === created) this.#executable = executable
          return executable
        } catch {
          // A canceled or transient lookup (e.g. EACCES/EMFILE) must not permanently cache null.
          return null
        } finally {
          if (this.#resolving === created) this.#resolving = undefined
        }
      })()
      this.#resolving = created
      flight = created
    }

    const active = flight
    active.waiters += 1
    return new Promise<string | null>((resolve, reject) => {
      let settled = false
      const finish = (cb: () => void) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        active.waiters -= 1
        cb()
      }
      const onAbort = () => finish(() => {
        if (this.#resolving === active && active.waiters === 0) {
          this.#resolving = undefined
          active.controller.abort()
        }
        reject(abortError())
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      void active.promise.then(
        value => finish(() => {
          if (signal?.aborted) reject(abortError())
          else resolve(value)
        }),
        error => finish(() => reject(error)),
      )
    })
  }

  /**
   * Run one command.
   *
   * stdin is either ignored or fed a complete string; stdout and stderr are
   * collected, with stdout capped at `options.maxBytes` (8 MB by default).
   * A capped stdout is reported through `lossy` instead of being silently
   * shortened, so a caller can answer with a stable "oversized" state.
   */
  run(args: string[], options: RunOptions): Promise<CommandResult> {
    return this.execute(args, options, spec => this.ctx.subprocess.spawn(spec))
  }

  /** Backend admission shares the command's deadline and cancellation signal. */
  protected async execute(
    args: string[], options: RunOptions,
    start: (spec: AtelierSpawnSpec) => CommandHandle | Promise<CommandHandle>,
  ): Promise<CommandResult> {
    if (options.signal?.aborted) throw abortError()
    const deadline = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS)
    const signal = options.signal === undefined
      ? deadline
      : AbortSignal.any([options.signal, deadline])

    let handle: CommandHandle
    try {
      const executable = this.#executable ?? await this.resolve(signal)
      signal.throwIfAborted()
      if (executable === null) throw new VcsError('vcs-missing', `${this.#command} is not available on this host.`)
      handle = await start({
        argv: [executable, ...this.#prefixArgs, ...args],
        cwd: options.cwd,
        stdio: {
          stdin: options.stdin === undefined ? 'ignore' : { data: options.stdin },
          stdout: { maxBytes: options.maxBytes ?? OUTPUT_MAX_BYTES },
          stderr: { maxBytes: STDERR_TAIL_BYTES },
        },
        graceMs: TERMINATE_GRACE_MS,
        signal,
        // A backend's environment is scrubbed so a repository's own config
        // cannot redirect output, prompt, or take a lock. Each backend states
        // exactly what its commands may inherit.
        env: {
          LC_ALL: 'C',
          ...this.#env,
          ...options.env,
        },
      })
    } catch (error) {
      if (deadline.aborted) throw timeoutError()
      if (options.signal?.aborted) throw abortError()
      if (error instanceof VcsError) throw error
      throw new VcsError('internal', `The ${this.#command} command could not be started.`)
    }

    let outcome: Awaited<AtelierSubprocessHandle['done']>
    try {
      outcome = await handle.done
    } catch {
      if (deadline.aborted) throw timeoutError()
      if (options.signal?.aborted) throw abortError()
      throw new VcsError('internal', `The ${this.#command} command could not be completed.`)
    }

    // A request abort is the browser leaving; it must not become a JSON error.
    if (options.signal?.aborted) throw abortError()
    if (deadline.aborted) throw timeoutError()

    const stdout = handle.collected.stdout?.readFrom(0) ?? { text: '', lossy: false }
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    return { exitCode: outcome.exitCode, stdout: stdout.text, stderr, lossy: stdout.lossy === true }
  }

  /** Run one command that must succeed and stay inside the output cap. */
  async ok(args: string[], options: RunOptions): Promise<CommandResult> {
    const result = await this.run(args, options)
    if (result.exitCode !== 0) {
      throw new VcsError('internal', `The ${this.#command} command did not complete.`)
    }
    if (result.lossy) throw outputTooLarge()
    return result
  }
}

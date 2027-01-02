import { resolve } from 'node:path'

import type { AtelierActivityEvent, AtelierHost, AtelierTurnSummary } from './host.js'

import { canonicalDirectory } from './contain.js'
import { errorMessage, VcsError } from '../core/errors.js'
import { hasGitMarker } from './jujutsu-worktrees.js'
import { isPathWithin, sameRepoPath } from './paths.js'
import { resolveSessionRepository } from './repositories.js'
import type { ReadFlight } from '../core/read-flight.js'
import { createReadFlight } from '../core/read-flight.js'
import type { VcsStatus } from './vcs/index.js'
import type { FileWatches } from './watch-files.js'
import { createFileWatches } from './watch-files.js'
import { REFS, REPOSITORIES, WORKING, watchDiscovery, watchRepository } from './watch-repository.js'
import type { WatchedRepository, WatchReceive } from './watch-repository.js'

const STREAM_MAX = 64
const TURN_MAX = 16
const ACTIVITY = 'activity'
const MUTATION_MAX = 128
const COALESCE_MS = 100
const encoder = new TextEncoder()

/** One authenticated panel watching its session's repositories. */
export interface WatchStream {
  /** The session that owns this stream, when the request named one. */
  scopeId: string | null
  /** Canonical session working directory. */
  cwd: string
  /** The selected repository, or null while the session has none. */
  repo: WatchedRepository | null
  /** Selected checkout roots, anchor first. */
  roots: string[]
  /** The repository's common directory, when it has one. */
  common: string | null
  /** Cancellation for this stream. */
  signal: AbortSignal
  /** A checkout seen as colocated stays notification-only for this subscription. */
  colocated: Set<string>
  /** Turn processing starts after the initial checkout probes finish. */
  readonly ready: boolean
  /** Forbid further sends and release the watches. */
  close(): void
  /** Report that one write finished, carrying its domains and origin. */
  completeWrite(changes: readonly string[], writer: string | undefined): void
  /** Mark domains stale, coalescing the notification. */
  invalidate(changes: readonly string[], writer?: string, workingRoot?: string): void
  /** Arm the coalescing timer. */
  schedule(): void
  /** Re-check Jujutsu operation heads after a snapshot. */
  checkOperation?: () => Promise<void>
}

/** One write in flight, for streams that must wait for its notification. */
interface WriteInFlight {
  repo: WatchedRepository
  common: string | null
  resolving: boolean
}

/** One turn's observed changes, coalesced before a refresh. */
interface TurnObservation {
  calls: Map<string, string | null>
  paths: Set<string>
  refreshed: Set<string>
  ended: boolean
  workspaceChanged: boolean
  workspaceSent?: boolean
  activitySent?: boolean
  unknown: boolean
  seq?: number
  summary?: AtelierTurnSummary | null
}

/** What one live scope has queued for the refresh hub. */
interface SessionState {
  scope: string
  cwd: string | null | undefined
  cwdReady: Promise<void> | undefined
  turns: Map<number, TurnObservation>
  controller: AbortController
  signal: AbortSignal
  timer: ReturnType<typeof setTimeout> | undefined
  running: boolean
  queued?: boolean
}

/** One client opening the refresh stream. */
export interface WatchOpenOptions {
  /** The session the request named. */
  scopeId: string | null
  /** Canonical session working directory. */
  cwd: string
  /** The selected repository, or null while the session has none. */
  repo: WatchedRepository | null
  /** Selected checkout roots, anchor first. */
  roots: string[]
  /** The repository's common directory, when it has one. */
  common: string | null
  /** The panel's client id, echoed back with its own post-write refresh. */
  client: string | undefined
  /** The streaming request, whose abort link must stay alive until close. */
  request: Request
  /** The verified Jujutsu entry and store backing this one Git checkout. */
  gitView?: { anchor: string; jjCommon: string; recheck(signal: AbortSignal): Promise<void> }
}

/** The callback that ends one write's bookkeeping. */
export type WriteFinish = (changes: readonly string[] | undefined, origin: string | undefined) => void

/** The refresh signals the Host routes share. */
export interface WatchHub {
  readonly signal: AbortSignal
  /** Open one authenticated invalidation stream. */
  open(options: WatchOpenOptions): Promise<Response>
  /** Subscribe to the host's activity signals. */
  attach(): () => void
  /** Account for one write in flight and return its finisher. */
  beginWrite(repo: WatchedRepository, signal: AbortSignal, shared?: boolean): Promise<WriteFinish>
  /** Tell matching streams (same scope or canonical cwd) that discovery configuration changed. */
  repositoryConfigChanged(scopeId: string | null, origin: string | undefined, cwd?: string | null): void
  /** The coalesced Git status reader routes read through. */
  gitStatus: ReadFlight<VcsStatus>
  /** Overlapping overviews can share just the changed-entry count for a validated checkout. */
  gitDirty?: ReadFlight<number | null>
}

/** The shared state a hub is created with. */
export interface WatchHubOptions {
  /** Plugin lifetime signal. */
  signal?: AbortSignal
  /** The watcher implementation; tests replace the OS watcher. */
  files?: FileWatches
}

/** The watched-client id a request may carry; it names one browser tab. */
export function watchClientId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value) ? value : undefined
}

/** One Server-Sent Events frame. */
function sse(event: string, body: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`)
}

/** Bridge filesystem and activity changes to authenticated, bounded invalidation streams. */
export function createWatchHub(
  ctx: AtelierHost,
  { signal, files = createFileWatches() }: WatchHubOptions = {},
): WatchHub {
  const streams = new Set<WatchStream>()
  const gitStatus = createReadFlight<VcsStatus>()
  const gitDirty = createReadFlight<number | null>()
  function invalidateStatus(root: string) {
    gitStatus.invalidate(root)
    gitDirty.invalidate(root)
  }
  const writes = new Set<WriteInFlight>()
  const sessions = new Map<string, SessionState>()
  const lifetime = new AbortController()
  if (signal !== undefined) {
    if (signal.aborted) lifetime.abort()
    else signal.addEventListener('abort', () => lifetime.abort(), { once: true })
  }

  function localMatch(stream: WatchStream, repo: WatchedRepository): boolean {
    const watched = stream.repo
    return watched !== null && watched.vcs === repo.vcs && (sameRepoPath(watched.root, repo.root)
      || stream.roots.some(root => sameRepoPath(root, repo.root)))
  }

  function storeMatch(stream: WatchStream, write: WriteInFlight): boolean {
    return stream.repo?.vcs === write.repo.vcs
      && (localMatch(stream, write.repo) || stream.common !== null && write.common !== null && sameRepoPath(stream.common, write.common))
  }

  /** Join explicit notifications and ambiguous OS events behind the existing write lock. */
  async function beginWrite(repo: WatchedRepository, signal: AbortSignal, shared = true): Promise<WriteFinish> {
    const write: WriteInFlight = { repo, common: null, resolving: shared }
    writes.add(write)
    try {
      if (shared && [...streams].some(stream => stream.repo?.vcs === repo.vcs)) {
        const path = await repo.backend.commonDir?.(repo.root, signal)
        if (path != null) write.common = await canonicalDirectory(ctx, path, signal)
      }
    } catch {
      // Filesystem observation stays optional even when shared metadata cannot be located.
    } finally {
      write.resolving = false
    }
    return (domains, origin) => {
      if (repo.vcs === 'git') invalidateStatus(repo.root)
      writes.delete(write)
      for (const stream of streams) {
        if (domains !== undefined && (shared ? storeMatch(stream, write) : stream.roots.some(root => sameRepoPath(root, repo.root)))) {
          stream.completeWrite(domains, origin)
        } else if (domains?.includes(REPOSITORIES)) {
          // An unselected repository can still be in this panel's discovery list.
          stream.invalidate([REPOSITORIES], origin)
        }
        stream.schedule()
      }
    }
  }

  function repositoryConfigChanged(scopeId: string | null, origin: string | undefined, cwd?: string | null): void {
    for (const stream of streams) {
      if (stream.scopeId === scopeId || (cwd != null && sameRepoPath(stream.cwd, cwd))) {
        stream.invalidate([REPOSITORIES], origin)
      }
    }
  }

  function resolveSessionCwd(state: SessionState): void {
    if (state.cwd !== undefined) return
    const raw = ctx.scopes.get(state.scope)?.cwd
    if (typeof raw !== 'string' || raw === '') {
      state.cwd = null
      return
    }
    state.cwd = resolve(raw)
    state.cwdReady = canonicalDirectory(ctx, raw, state.signal).then(canonical => {
      if (!state.signal.aborted && canonical !== null) state.cwd = canonical
    }, () => {})
  }

  function matchesSessionScope(stream: WatchStream, state: SessionState): boolean {
    if (stream.scopeId === state.scope) return true
    if (state.cwd == null) return false
    return sameRepoPath(stream.cwd, state.cwd)
      || isPathWithin(stream.cwd, state.cwd)
      || isPathWithin(state.cwd, stream.cwd)
  }

  function sessionState(scope: string): SessionState {
    let state = sessions.get(scope)
    if (state === undefined) {
      const controller = new AbortController()
      state = {
        scope, cwd: undefined, cwdReady: undefined, turns: new Map(), controller,
        signal: AbortSignal.any([controller.signal, lifetime.signal]), timer: undefined, running: false,
      }
      sessions.set(scope, state)
    }
    if (state.cwd === undefined) resolveSessionCwd(state)
    return state
  }

  function relevant(turn: TurnObservation, stream: WatchStream, root: string): boolean {
    const summary = turn.summary
    const coversCwd = sameRepoPath(root, stream.cwd) || isPathWithin(root, stream.cwd)
    if (summary != null) {
      return (summary.files ?? []).some(file => typeof file.path === 'string' && isPathWithin(root, resolve(summary.cwd ?? stream.cwd, file.path)))
        || summary.total > (summary.files?.length ?? 0) && coversCwd
    }
    return [...turn.paths].some(path => isPathWithin(root, path))
      || coversCwd && (turn.unknown || turn.workspaceChanged && turn.paths.size === 0)
  }

  function loadSummary(state: SessionState, turn: TurnObservation): void {
    if (!turn.workspaceChanged || turn.seq === undefined) return
    // The installed recorder publishes the event before inserting its summary.
    // Look it up at flush time, after append and storage have both completed.
    turn.summary = ctx.turns?.summary?.(state.scope, turn.seq)
  }

  async function isCurrentWorkspace(stream: WatchStream, root: string, signal: AbortSignal): Promise<boolean> {
    const { repo, cwd, common } = stream
    if (repo === null) return false
    const match = await resolveSessionRepository(ctx, cwd, repo.root, signal)
    if (match?.vcs !== 'jujutsu') return false
    if (common === null || await repo.backend.commonDir(root, signal) !== common) return false
    if (sameRepoPath(root, repo.root)) return true
    for await (const tree of repo.backend.worktrees(repo.root, signal, { paths: [root], commonDir: common })) {
      if (sameRepoPath(tree.path, root)) return true
    }
    return false
  }

  async function flushTurns(state: SessionState): Promise<void> {
    if (state.cwdReady !== undefined) await state.cwdReady
    if (state.signal.aborted) return
    const currentStreams = [...streams].filter(stream => stream.ready && matchesSessionScope(stream, state))
    if (!currentStreams.length) return
    for (const turn of state.turns.values()) {
      if (!turn.workspaceChanged && !turn.unknown && turn.paths.size === 0) continue
      loadSummary(state, turn)
      const workspacePending = turn.workspaceChanged && !turn.workspaceSent
      turn.workspaceSent = turn.workspaceChanged
      for (const stream of currentStreams) {
        if (state.signal.aborted || stream.signal.aborted) continue
        const streamRepo = stream.repo
        if (workspacePending && streamRepo?.vcs === 'git' && stream.roots.some(root => relevant(turn, stream, root))) {
          stream.invalidate([WORKING])
        }
        if (!turn.ended || streamRepo?.vcs !== 'jujutsu') continue
        for (const root of stream.roots) {
          if (turn.refreshed.has(root) || !relevant(turn, stream, root)) continue
          let notifyOnly = true
          try {
            if (!await isCurrentWorkspace(stream, root, state.signal) || stream.signal.aborted) continue
            // Workspaces in the same store can have different Git checkouts.
            // Consume the turn even when a marker check fails: reconnecting must not replay a write.
            turn.refreshed.add(root)
            notifyOnly = currentStreams.some(target => !target.signal.aborted && target.colocated.has(root))
              || await hasGitMarker(ctx, root, state.signal)
            if (notifyOnly) stream.colocated.add(root)
            if (!notifyOnly && !stream.signal.aborted) await streamRepo.backend.snapshot?.(root, state.signal)
          } catch (error) {
            if (!state.signal.aborted) ctx.logger?.warn?.(`changed-turn refresh: ${errorMessage(error)}`)
          }
          if (state.signal.aborted) return
          for (const target of streams) {
            if (target.repo?.vcs !== 'jujutsu') continue
            const selected = target.roots.some(path => sameRepoPath(path, root))
            if (notifyOnly) {
              if (selected) target.invalidate([WORKING])
            } else if (selected || (stream.common !== null && target.common !== null && sameRepoPath(target.common, stream.common))) {
              if (target.checkOperation === undefined) target.invalidate(REFS)
              else await target.checkOperation()
            }
          }
        }
      }
      // A turn received only by a temporary view must never be replayed as a
      // snapshot by a later Jujutsu subscription after marker replacement.
      if (turn.ended) {
        for (const stream of currentStreams) {
          for (const root of stream.colocated) {
            if (relevant(turn, stream, root)) turn.refreshed.add(root)
          }
        }
      }
      if (turn.ended && !turn.activitySent && currentStreams.some(stream => !stream.signal.aborted)) {
        turn.activitySent = true
        for (const stream of currentStreams) {
          if (!stream.signal.aborted) stream.invalidate([ACTIVITY])
        }
      }
    }
  }

  function scheduleTurns(state: SessionState | undefined): void {
    if (state === undefined || state.signal.aborted || ![...streams].some(stream => matchesSessionScope(stream, state) && stream.repo !== null)) return
    if (state.running) {
      state.queued = true
      return
    }
    if (state.timer !== undefined) return
    state.timer = setTimeout(async () => {
      state.timer = undefined
      state.running = true
      try {
        await flushTurns(state)
      } finally {
        state.running = false
        if (state.queued) {
          state.queued = false
          scheduleTurns(state)
        }
      }
    }, COALESCE_MS)
    state.timer.unref?.()
  }

  function observe(event: Exclude<AtelierActivityEvent, { kind: 'scope-disposed' }>): void {
    const { scope, turn: turnNumber } = event
    if (lifetime.signal.aborted) return
    if (event.kind === 'mutation-result' && !sessions.has(scope)) return

    const state = sessionState(scope)
    let turn = state.turns.get(turnNumber)
    if (turn === undefined) {
      if (event.kind === 'mutation-result') return
      turn = { calls: new Map(), paths: new Set(), refreshed: new Set(), ended: false, workspaceChanged: false, unknown: false }
      state.turns.set(turnNumber, turn)
      const oldest = state.turns.keys().next().value
      if (state.turns.size > TURN_MAX && oldest !== undefined) state.turns.delete(oldest)
    }

    if (event.kind === 'mutation-call') {
      if (turn.calls.size < MUTATION_MAX) turn.calls.set(event.call, event.path)
      return
    }
    if (event.kind === 'mutation-result') {
      const id = event.call
      if (id === undefined || !turn.calls.has(id)) return
      const path = turn.calls.get(id)
      turn.calls.delete(id)
      if (event.failed) return
      if (path === null || path === undefined || turn.paths.size >= MUTATION_MAX) turn.unknown = true
      else turn.paths.add(path)
    } else if (event.kind === 'workspace-changed') {
      turn.workspaceChanged = true
      turn.workspaceSent = false
      turn.seq = event.seq
    } else {
      turn.ended = true
      turn.calls.clear()
    }

    if (event.kind !== 'turn-end') {
      for (const stream of streams) {
        if (!matchesSessionScope(stream, state)) continue
        const streamRepo = stream.repo
        if (streamRepo === null) stream.invalidate([REPOSITORIES])
        else if (event.kind === 'mutation-result' && streamRepo.vcs === 'git' && stream.roots.some(root => relevant(turn, stream, root))) {
          stream.invalidate([WORKING])
        }
      }
    }
    if (turn.ended || event.kind === 'workspace-changed') scheduleTurns(state)
  }

  function forget(scope: string): void {
    const state = sessions.get(scope)
    if (state !== undefined) {
      state.controller.abort()
      if (state.timer !== undefined) clearTimeout(state.timer)
      sessions.delete(scope)
    }
    for (const stream of streams) {
      if (stream.scopeId === scope) stream.close()
    }
  }

  function attach(): () => void {
    const off = ctx.activity?.subscribe(event => {
      if (event.kind === 'scope-disposed') forget(event.scope)
      else observe(event)
    })
    return () => {
      off?.()
      lifetime.abort()
      for (const state of [...sessions.values()]) forget(state.scope)
    }
  }

  async function open({ scopeId, cwd, repo, roots, common, client, request, gitView }: WatchOpenOptions): Promise<Response> {
    if (streams.size >= STREAM_MAX) throw new VcsError('busy', 'Too many panels are watching repositories.')
    const closeSignal = new AbortController()
    request.signal.throwIfAborted()
    const active = AbortSignal.any([lifetime.signal, closeSignal.signal])
    active.throwIfAborted()
    const abortRequest = () => closeSignal.abort(request.signal.reason)
    request.signal.addEventListener('abort', abortRequest, { once: true })
    const stops: Array<() => void> = []
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let ready = false
    let manual = false
    const domains = new Set<string>()
    const affectedRoots = new Set<string>()
    let origin: string | undefined

    function keep(stop: (() => void) | null): void {
      if (stop === null) return
      if (active.aborted) stop()
      else stops.push(stop)
    }

    function dispose(): void {
      request.signal.removeEventListener('abort', abortRequest)
      streams.delete(stream)
      if (timer !== undefined) clearTimeout(timer)
      for (const stop of stops.splice(0)) stop()
      controller?.close()
    }

    let checking = false
    let membershipChanged = false
    async function checkMembership(): Promise<void> {
      if (!gitView || checking || active.aborted) return
      checking = true
      try {
        do {
          membershipChanged = false
          await gitView.recheck(active)
        } while (membershipChanged && !active.aborted)
      } catch {
        // Never keep observing a replaced or no longer authorized checkout.
        stream.close()
      } finally {
        checking = false
      }
    }

    function send(): void {
      if (active.aborted || !ready || controller === undefined || controller.desiredSize === null || controller.desiredSize <= 0 || domains.size === 0
        || [...writes].some(write => storeMatch(stream, write) || write.resolving && repo?.vcs === write.repo.vcs)) return
      const frame = sse('invalidate', {
        domains: [...domains],
        ...(affectedRoots.size > 0 && affectedRoots.size < roots.length ? { worktrees: [...affectedRoots] } : {}),
        ...(!gitView && origin === client && origin !== undefined ? { origin } : {}),
      })
      domains.clear()
      affectedRoots.clear()
      origin = undefined
      controller.enqueue(frame)
    }

    const stream: WatchStream = {
      scopeId, cwd, repo, roots, common, signal: active,
      get ready() { return ready },
      colocated: new Set(gitView ? roots : []),
      close: () => closeSignal.abort(),
      completeWrite(changes, writer) {
        const covered = [...domains].every(domain => changes.includes(domain))
        this.invalidate(changes, writer)
        // All covered signals were already pending before the successful POST
        // returned. Its client's post-write reads will see that state too.
        origin = covered ? writer : undefined
      },
      invalidate(changes, writer, workingRoot) {
        if (gitView && changes.includes(REPOSITORIES)) membershipChanged = true
        if (!gitView && repo?.vcs === 'git' && changes.includes(WORKING)) {
          for (const root of workingRoot === undefined ? roots : [workingRoot]) {
            affectedRoots.add(root)
            invalidateStatus(root)
          }
        }
        if (domains.size === 0) origin = writer
        else if (origin !== writer) origin = undefined
        for (const domain of changes) domains.add(domain)
        this.schedule()
      },
      schedule() {
        if (active.aborted || timer !== undefined || domains.size === 0) return
        timer = setTimeout(() => {
          timer = undefined
          send()
          // Retire a stale observer even when its client has stopped reading.
          if (ready && membershipChanged) void checkMembership()
        }, COALESCE_MS)
        timer.unref?.()
      },
    }
    streams.add(stream)
    active.addEventListener('abort', dispose, { once: true })
    try {
      const receive: WatchReceive = (changes, root) => stream.invalidate(changes, undefined, root)
      const [, checkOperation] = await Promise.all([
        watchDiscovery(files, cwd, repo === null, receive, active, keep),
        repo === null ? undefined : watchRepository(files, {
          fs: ctx.fs, repo, roots, common, receive, signal: active, keep,
          gitView: gitView && { ...gitView, unavailable: () => { manual = true } },
        }),
        repo?.vcs === 'jujutsu' && Promise.all(roots.map(async root => {
          if (await hasGitMarker(ctx, root, active).catch(() => true)) stream.colocated.add(root)
        })),
      ])
      stream.checkOperation = checkOperation
      await gitView?.recheck(active)
      active.throwIfAborted()
    } catch (error) {
      stream.close()
      throw error
    }
    const body = new ReadableStream<Uint8Array>({
      start(target) {
        controller = target
        controller.enqueue(sse('ready', manual ? { manual: true } : {}))
        ready = true
        stream.schedule()
      },
      pull() { if (timer === undefined) send() },
      cancel() {
        controller = undefined
        stream.close()
      },
    })
    for (const state of sessions.values()) {
      if (matchesSessionScope(stream, state)) scheduleTurns(state)
    }
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' } })
  }

  return { signal: lifetime.signal, open, attach, beginWrite, repositoryConfigChanged, gitStatus, gitDirty }
}

/**
 * The host services the Repo Atelier engine runs on.
 *
 * Each port names only the operations the engine calls, so a host supplies its
 * own filesystem, process launcher, and scope lookup. Path authorization and
 * host-to-process path mapping belong to the filesystem port; argv
 * allowlisting, environment scrubbing, deadlines, and output bounds stay in the
 * engine. The subprocess port owns process creation, termination and exit observation.
 */

import type { WorkspaceFileSystem } from '@miorin/workspace-repositories/node'

import type { VcsHead } from './vcs/index.js'

/** A resolved filesystem location. The engine treats it as opaque apart from these fields. */
export interface AtelierFsTarget {
  /** Stable identity: the same file yields the same key. */
  readonly targetKey: string
  /** Path for display. */
  readonly displayPath: string
}

/** Freshness token of one filesystem entry; compared and hashed, never parsed. */
export type AtelierFsVersion = string

/** Metadata about a resolved target. */
export interface AtelierFsInfo {
  version: AtelierFsVersion
  type: 'file' | 'directory' | 'other'
  size?: number
}

/** Metadata about a path without following its final symbolic link. */
export interface AtelierFsPathInfo {
  version: AtelierFsVersion
  type: 'file' | 'directory' | 'symlink' | 'other'
  size?: number
}

/** One direct child of a listed directory. */
export interface AtelierFsDirEntry {
  name: string
  type: 'file' | 'directory' | 'other'
  target: AtelierFsTarget
  version?: AtelierFsVersion
  size?: number
}

/** The freshness guard of one full-file write. */
export type AtelierFsWriteIntent =
  | { kind: 'createIfAbsent' }
  | { kind: 'replaceIfVersion'; version: AtelierFsVersion }

/** The authority one engine write runs under: inside one scope's working directory. */
export interface AtelierFsWritePolicy {
  mode: 'workspace-write'
  /** Canonical working directory the write must stay inside. */
  workspaceRoot: string
  /** Scope the write is attributed to, when the request named one. */
  scope?: string
}

/**
 * Filesystem access with containment.
 *
 * A failed write reports its cause through an `Error` whose `code` is
 * `FS_STALE_VERSION`, `FS_NOT_OBSERVED`, or `FS_ALREADY_EXISTS` when the guard
 * rejected it.
 */
export interface AtelierFileSystem extends WorkspaceFileSystem {
  /** Resolve a path, following symbolic links, into a stable target. */
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<AtelierFsTarget>
  /** The canonical absolute path a subprocess sees for one target. */
  processPath(target: AtelierFsTarget): string
  /** Map a host path a subprocess printed back to its process path, when the host translates paths. */
  processPathFromHostPath?(hostPath: string): string | undefined
  /** Whether one target sits inside another. */
  contains(parent: AtelierFsTarget, child: AtelierFsTarget): boolean
  /** Metadata for one target, or undefined when it is absent. */
  stat(target: AtelierFsTarget, signal?: AbortSignal): Promise<AtelierFsInfo | undefined>
  /** Metadata for one path without following its final link, or undefined when it is absent. */
  lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<AtelierFsPathInfo | undefined>
  /** Read one regular file, failing beyond `maxBytes`. */
  readBytes(target: AtelierFsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  /** Stream one regular UTF-8 text file as decoded chunks. */
  streamText(target: AtelierFsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>>
  /** List one directory's direct children. */
  listDir(target: AtelierFsTarget, signal?: AbortSignal): Promise<AtelierFsDirEntry[]>
  /** Write one whole text file under a freshness guard and a write policy, and name the version it left. */
  writeText(
    target: AtelierFsTarget,
    content: string,
    expected: AtelierFsWriteIntent | undefined,
    signal: AbortSignal | undefined,
    policy: AtelierFsWritePolicy,
  ): Promise<{ version: AtelierFsVersion }>
}

/** Bounded access to one collected output stream. */
export interface AtelierOutputReader {
  readFrom(fromByte: number): { text: string; lossy?: boolean }
}

/** One process the engine started. */
export interface AtelierSubprocessHandle {
  readonly collected: { readonly stdout?: AtelierOutputReader; readonly stderr?: AtelierOutputReader }
  readonly done: Promise<{ exitCode: number | null }>
  /** Idempotently start termination of the managed range, also triggered by the spawn signal. */
  terminate(): void
  /** Only true confirms the entire managed range is empty, independently of direct command completion. */
  waitForExit(): Promise<boolean>
}

/** What the engine asks the subprocess port to start. */
export interface AtelierSpawnSpec {
  argv: string[]
  cwd: string
  stdio: {
    stdin: 'ignore' | { data: string }
    stdout: { maxBytes: number }
    stderr: { maxBytes: number }
  }
  /** Milliseconds a terminated process gets before it is killed. */
  graceMs: number
  signal: AbortSignal
  /** The complete environment layered over the host's base environment. */
  env: Record<string, string | undefined>
}

/** Process launching. */
export interface AtelierSubprocess {
  /** Resolve an executable name on this host. */
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  /** Start one process with bounded collected output. */
  spawn(spec: AtelierSpawnSpec): AtelierSubprocessHandle
}

/** What a scope lookup reports: the scope exists, with or without a working directory. */
export interface AtelierScope {
  /** Jujutsu commands require a declared kind. Recovery is limited to the enclosing session checkout. */
  readonly kind?: 'session' | 'workspace'
  /** Working directory the scope authorizes, when it has one. */
  readonly cwd: string | undefined
}

/**
 * The scopes requests address.
 *
 * A request names a scope identity rather than a path, so a client cannot aim
 * the engine at an arbitrary directory.
 */
export interface AtelierScopes {
  /** The scope one identity names, or undefined when it no longer exists. */
  get(id: string): AtelierScope | undefined
  /** Directories live scopes occupy, so a checkout in use is never removed. */
  directories(): readonly string[]
}

/**
 * One step of agent work a host observed in a scope.
 *
 * A turn is one round of agent work. Mutation calls name the file a writing
 * tool targets, so the panel refreshes only the checkouts that file touches;
 * a workspace change means the host recorded the turn's changed files, which
 * {@link AtelierTurns.summary} reads by `seq`.
 */
export type AtelierActivityEvent =
  | { kind: 'mutation-call'; scope: string; turn: number; call: string; path: string | null }
  | { kind: 'mutation-result'; scope: string; turn: number; call: string | undefined; failed: boolean }
  | { kind: 'workspace-changed'; scope: string; turn: number; seq: number | undefined }
  | { kind: 'turn-end'; scope: string; turn: number }
  | { kind: 'scope-disposed'; scope: string }

/** A source of agent activity. */
export interface AtelierActivity {
  /** Receive activity until the returned function is called. */
  subscribe(listener: (event: AtelierActivityEvent) => void): () => void
}

/** The repository head a host recorded at the end of one turn. */
export interface AtelierTurnHead {
  /** The backend's own head read, passed through unread. */
  head: VcsHead | null
  /** The repository root the head belongs to. */
  root: string | null
}

/** One file of a recorded turn listing. */
export interface AtelierTurnFile {
  /** Path relative to the directory the turn's tools ran in, or an absolute path outside it. */
  path?: string
  /** Lines added to this file. */
  added?: number
  /** Lines deleted from this file. */
  deleted?: number
}

/** What one turn changed, as the host recorded it. */
export interface AtelierTurnSummary {
  /** The turn the summary belongs to. */
  turn: number
  /** Changed files in total, including the ones the listing omits. */
  total: number
  /** Lines added across the turn. */
  added: number
  /** Lines deleted across the turn. */
  deleted: number
  /** The recorded file listing, when the host kept one. */
  files?: readonly AtelierTurnFile[]
  /** The directory the turn's tools ran in. */
  cwd?: string
}

/** Recorded turns. */
export interface AtelierTurns {
  /** The head recorded for one turn, or undefined when none is kept. */
  head?(scope: string, turn: number, signal?: AbortSignal): Promise<AtelierTurnHead | undefined>
  /** The change summary recorded under one event sequence number. */
  summary?(scope: string, seq: number): AtelierTurnSummary | null | undefined
}

/** Diagnostics; messages carry no host prefix. */
export interface AtelierLogger {
  warn?(message: string): void
}

/** Reads from the web. Without this port the panel offers nothing that needs one. */
export interface AtelierWeb {
  fetch(url: string, init: { headers: Record<string, string>, signal: AbortSignal }): Promise<Response>
  /** A private directory for answers worth keeping between runs; without one they last as long as the engine. */
  readonly cacheDirectory?: string
}

/** The services one engine instance runs on. */
export interface AtelierHost {
  readonly fs: AtelierFileSystem
  readonly subprocess: AtelierSubprocess
  readonly scopes: AtelierScopes
  readonly activity?: AtelierActivity
  readonly turns?: AtelierTurns
  readonly web?: AtelierWeb
  readonly logger?: AtelierLogger
}

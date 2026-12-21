/**
 * Repository discovery for one session working directory.
 *
 * Listing and direct target checks share the same discovery rules. Only the
 * listing enumerates directories; requests for a single root recheck that root.
 *
 * A repository is a directory carrying one of the registered markers. The
 * marker is checked with `lstat`, so a `.git` file (a linked worktree or a
 * submodule) and a `.jj` workspace are found without being read through.
 */

import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import type { AtelierHost, AtelierFileSystem, AtelierFsTarget } from './host.js'
import { isBatchScope } from '../core/batch-scope.js'
import type { BatchScope } from '../core/batch-scope.js'

import { isAbortError, VcsError } from '../core/errors.js'
import { isPathWithin, repositoryName, sameRepoPath, validateRelPath } from './paths.js'
import type { BackendPreference, DiscoveryConfig, DiscoveryRules } from './repository-config.js'
import { loadDiscoveryConfig, readDiscoveryRules, writeDiscoveryConfig } from './repository-config.js'
import { DIRECTORY_CHECK_MAX, REPOSITORY_LIMIT_DEFAULT } from '../core/repository-config-limits.js'
import type { DiscoveryTruncation, RepositoryLimit } from '../core/repository-config-limits.js'
import type {
  ConfigBackendEntry,
  ConfigPathEntry,
  RepositoryConfigDescription,
  RepositorySource,
} from '../core/protocol.js'
export type {
  ConfigBackendEntry,
  ConfigPathEntry,
  RepositoryConfigDescription,
  RepositorySource,
} from '../core/protocol.js'
import { VCS_MARKERS } from './vcs/index.js'

/** Directories that are never worth one lstat each during discovery. */
const REPOSITORY_SCAN_IGNORED = new Set(['.git', '.jj', 'node_modules'])

/** How far the upward marker walk may go before giving up. */
const ENCLOSING_MAX_DEPTH = 64

/** One repository the session may open. */
export interface DiscoveredRepository {
  path: string
  name: string
  /** Whether this is the nearest repository enclosing the session directory. */
  enclosing: boolean
  /** The backend that reads this repository; undefined when no marker resolved one. */
  vcs: string | undefined
  /** Every backend whose marker is present, in precedence order. */
  availableVcs: string[]
  sources: RepositorySource[]
}

/** The nearest repository enclosing a working directory. */
export interface EnclosingRepository {
  path: string
  vcs: string | undefined
  availableVcs: string[]
}

/** One repository discovery accepted for a request. */
export interface SessionRepository {
  path: string
  vcs: string | undefined
  availableVcs?: string[]
}

/** The repositories one session may open, plus the bound that stopped the list early. */
export interface RepositoryListing {
  repositories: DiscoveredRepository[]
  truncation: DiscoveryTruncation | null
  cwd: string
  batchScope: BatchScope
  batchConcurrency: number
  configRevision: string
  configError?: string
}

/** One repository a preview would offer, named relative to the session directory. */
export interface PreviewRepository {
  path: string
  name: string
  vcs: string | undefined
  availableVcs: string[]
}

/** What previewing one configured directory or repository would add. */
export interface RepositoryPreview {
  repositories: PreviewRepository[]
  truncated: boolean
}

/** The save request body; each field is validated here rather than by the caller. */
export interface SaveRepositoryConfigBody {
  revision: unknown
  scanDirectories: unknown
  repositories: unknown
  repositoryLimit: unknown
  backends: unknown
  batchConcurrency?: unknown
}

/** The batch-scope save request body; each field is validated here rather than by the caller. */
export interface SaveBatchScopeBody {
  revision: unknown
  batchScope: unknown
}

/** The counters one discovery pass keeps while it scans. */
interface RepositoryScan {
  add(path: string, available: string[], source: RepositorySource, enclosing?: boolean): void
  inspect(path: string, source: RepositorySource): Promise<boolean>
  scan(target: AtelierFsTarget, source: RepositorySource): Promise<void>
  result(): { repositories: DiscoveredRepository[]; truncation: DiscoveryTruncation | null }
}

/** The path lists a save validates before it writes them. */
const CONFIG_PATH_KEYS = ['scanDirectories', 'repositories'] as const

/** Canonicalize a path through the filesystem capability. */
async function canonicalPath(ctx: AtelierHost, path: string, signal: AbortSignal): Promise<string | undefined> {
  const target = await resolveTarget(ctx.fs, path, signal)
  return target === undefined ? undefined : ctx.fs.processPath(target)
}

/**
 * The preference key for one repository: `"."` at the session root, otherwise
 * the session-relative path with `/` separators.
 */
function backendKey(canonicalCwd: string, path: string): string {
  const name = relative(canonicalCwd, path)
  return name === '' ? '.' : name.split(sep).join('/')
}

/** Look up the backend configured for a repository path. */
function backendPreferences(
  backends: readonly BackendPreference[],
  canonicalCwd: string,
): (path: string) => string | undefined {
  const choices = new Map(backends.map(entry => [entry.path, entry.vcs]))
  return path => choices.get(backendKey(canonicalCwd, path))
}

/** Which registered backend marks this directory as a repository root. */
export async function markersAt(ctx: AtelierHost, directory: string, signal: AbortSignal): Promise<string[]> {
  const available: string[] = []
  for (const marker of VCS_MARKERS) {
    try {
      // lstat does not follow the final component, so a `.git` symlink or a
      // gitfile (worktree, submodule) is found without being read through.
      const found = await ctx.fs.lstat(join(directory, marker.marker), {}, signal)
      if (found !== undefined && found !== null) available.push(marker.vcs)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
    }
  }
  return available
}

/** The configured backend when its marker is present, else marker precedence. */
function effectiveBackend(available: readonly string[], preferred: string | undefined): string | undefined {
  if (available.length === 0) return undefined
  return preferred !== undefined && available.includes(preferred) ? preferred : available[0]
}

/** The nearest enclosing repository root, walking up from the working directory. */
async function enclosingRepository(
  ctx: AtelierHost,
  canonicalCwd: string,
  signal: AbortSignal,
  prefer: (path: string) => string | undefined = () => undefined,
): Promise<EnclosingRepository | undefined> {
  let directory = canonicalCwd
  for (let depth = 0; depth < ENCLOSING_MAX_DEPTH; depth += 1) {
    const available = await markersAt(ctx, directory, signal)
    if (available.length > 0) {
      const path = await canonicalPath(ctx, directory, signal)
      return path === undefined
        ? undefined
        : { path, vcs: effectiveBackend(available, prefer(path)), availableVcs: available }
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

/**
 * Locate the nearest repository enclosing a working directory, without scanning
 * child directories. Returns `null` when the directory is outside any
 * repository or cannot be resolved.
 */
export async function findEnclosingRepository(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<EnclosingRepository | null> {
  const cwdTarget = await resolveTarget(ctx.fs, cwd, signal)
  if (cwdTarget === undefined) return null
  const canonicalCwd = ctx.fs.processPath(cwdTarget)
  const { rules } = await loadDiscoveryConfig(ctx.fs, cwdTarget, signal)
  const prefer = backendPreferences(rules.backends, canonicalCwd)
  return (await enclosingRepository(ctx, canonicalCwd, signal, prefer)) ?? null
}

/** Resolve one absolute path, reporting an absent target as undefined. */
async function resolveTarget(fs: AtelierFileSystem, path: string, signal: AbortSignal): Promise<AtelierFsTarget | undefined> {
  try {
    return await fs.resolve(path, { signal })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return undefined
  }
}

/** Resolve the session working directory, failing when it is unavailable. */
async function requireCwdTarget(fs: AtelierFileSystem, cwd: string, signal: AbortSignal): Promise<AtelierFsTarget> {
  const target = await resolveTarget(fs, cwd, signal)
  if (target === undefined) throw new VcsError('no-cwd', 'The session working directory is not available.')
  return target
}

/** Resolve one configured directory, requiring a contained live directory. */
async function resolveDirectory(fs: AtelierFileSystem, cwd: AtelierFsTarget, path: string, signal: AbortSignal): Promise<AtelierFsTarget | undefined> {
  const target = await resolveTarget(fs, join(fs.processPath(cwd), path), signal)
  if (target === undefined || !fs.contains(cwd, target)) return undefined
  try {
    return (await fs.stat(target, signal))?.type === 'directory' ? target : undefined
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return undefined
  }
}

/** Whether `path` is a directly named child directory of `parent`. */
function directChild(parent: string, path: string): boolean {
  return !sameRepoPath(parent, path) && sameRepoPath(parent, dirname(path))
    && !REPOSITORY_SCAN_IGNORED.has(repositoryName(path))
}

/** Enumerate the child directories of one scanned directory. */
async function* childDirectories(fs: AtelierFileSystem, parent: AtelierFsTarget, signal: AbortSignal): AsyncGenerator<string> {
  let entries
  try {
    entries = await fs.listDir(parent, signal)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    return
  }
  for (const entry of entries) {
    const path = fs.processPath(entry.target)
    if (entry.type === 'directory' && !REPOSITORY_SCAN_IGNORED.has(entry.name)
      && fs.contains(parent, entry.target) && directChild(fs.processPath(parent), path)) yield path
  }
}

/** Count marker checks across all scan directories and bound the visible list. */
function collectRepositories(
  ctx: AtelierHost,
  signal: AbortSignal,
  prefer: (path: string) => string | undefined,
  limit: RepositoryLimit,
): RepositoryScan {
  const entries = new Map<string, DiscoveredRepository>()
  let checked = 0
  let truncation: DiscoveryTruncation | null = null

  function add(path: string, available: string[], source: RepositorySource, enclosing = false) {
    const previous = entries.get(path)
    if (previous !== undefined) {
      if (!previous.sources.some(item => item.kind === source.kind && item.path === source.path)) previous.sources.push(source)
    } else if (limit === 'unlimited' || entries.size < limit) {
      entries.set(path, {
        path,
        name: repositoryName(path),
        enclosing,
        vcs: effectiveBackend(available, prefer(path)),
        availableVcs: available,
        sources: [source],
      })
    } else {
      truncation ??= 'repository-limit'
    }
  }

  async function inspect(path: string, source: RepositorySource): Promise<boolean> {
    if (checked === DIRECTORY_CHECK_MAX) {
      truncation ??= 'directory-limit'
      return false
    }
    checked += 1
    const available = await markersAt(ctx, path, signal)
    if (available.length > 0) add(path, available, source)
    return true
  }

  async function scan(target: AtelierFsTarget, source: RepositorySource) {
    for await (const path of childDirectories(ctx.fs, target, signal)) {
      if (!await inspect(path, source)) break
    }
  }

  return { add, inspect, scan, result: () => ({ repositories: [...entries.values()], truncation }) }
}

/** Enumerate candidates for the picker. */
export async function discoverRepositories(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<RepositoryListing> {
  const fs = ctx.fs
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)
  const { rules, revision, error } = await loadDiscoveryConfig(fs, cwdTarget, signal)
  const prefer = backendPreferences(rules.backends, canonicalCwd)
  const list = collectRepositories(ctx, signal, prefer, rules.repositoryLimit)
  const enclosing = await enclosingRepository(ctx, canonicalCwd, signal, prefer)
  if (enclosing !== undefined) list.add(enclosing.path, enclosing.availableVcs, { kind: 'default' }, true)

  // Explicit entries retain their slots when a broad scan exceeds its budget.
  for (const path of rules.repositories) {
    const target = await resolveDirectory(fs, cwdTarget, path, signal)
    if (target !== undefined) await list.inspect(fs.processPath(target), { kind: 'repository', path })
  }
  await list.scan(cwdTarget, { kind: 'default' })
  for (const path of rules.scanDirectories) {
    const target = await resolveDirectory(fs, cwdTarget, path, signal)
    if (target === undefined) continue
    const source: RepositorySource = { kind: 'directory', path }
    if (!await list.inspect(fs.processPath(target), source)) break
    await list.scan(target, source)
  }
  return {
    ...list.result(), cwd: canonicalCwd, batchScope: rules.batchScope, batchConcurrency: rules.batchConcurrency,
    configRevision: revision, ...error && { configError: error },
  }
}

/** Check repository eligibility without listing candidates or trusting the browser. */
export async function resolveSessionRepository(
  ctx: AtelierHost,
  cwd: string,
  query: string,
  signal: AbortSignal,
): Promise<SessionRepository | undefined> {
  if (!isAbsolute(query)) return undefined
  const fs = ctx.fs
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const canonicalCwd = fs.processPath(cwdTarget)
  const { rules } = await loadDiscoveryConfig(fs, cwdTarget, signal)
  const prefer = backendPreferences(rules.backends, canonicalCwd)
  const enclosing = await enclosingRepository(ctx, canonicalCwd, signal, prefer)
  if (enclosing !== undefined && sameRepoPath(enclosing.path, query)) return enclosing

  if (!isPathWithin(canonicalCwd, query)) return undefined
  const target = await resolveDirectory(fs, cwdTarget, relative(canonicalCwd, query), signal)
  if (target === undefined) return undefined
  const path = fs.processPath(target)
  if (!sameRepoPath(path, query)) return undefined
  if (!directChild(canonicalCwd, path) && !await matchesConfiguredPath(fs, cwdTarget, path, rules, signal)) return undefined
  const vcs = effectiveBackend(await markersAt(ctx, path, signal), prefer(path))
  return vcs === undefined ? undefined : { path, vcs }
}

/** Whether a repository sits directly under or at one configured discovery path. */
async function matchesConfiguredPath(
  fs: AtelierFileSystem,
  cwdTarget: AtelierFsTarget,
  path: string,
  rules: DiscoveryRules,
  signal: AbortSignal,
): Promise<boolean> {
  for (const [paths, scan] of [[rules.repositories, false], [rules.scanDirectories, true]] as const) {
    for (const configured of paths) {
      const candidate = await resolveDirectory(fs, cwdTarget, configured, signal)
      if (candidate === undefined) continue
      const parent = fs.processPath(candidate)
      if (sameRepoPath(parent, path) || (scan && directChild(parent, path))) return true
    }
  }
  return false
}

/** Describe one discovery configuration with each entry's current availability. */
async function describeConfig(
  ctx: AtelierHost,
  cwdTarget: AtelierFsTarget,
  { rules, revision, error }: DiscoveryConfig,
  signal: AbortSignal,
): Promise<RepositoryConfigDescription> {
  const markersFor = async (path: string) => {
    const target = await resolveDirectory(ctx.fs, cwdTarget, path, signal)
    return target === undefined ? undefined : markersAt(ctx, ctx.fs.processPath(target), signal)
  }
  const describe = async (paths: readonly string[], checkMarker: boolean) => {
    const entries: ConfigPathEntry[] = []
    for (const path of paths) {
      const available = checkMarker
        ? ((await markersFor(path))?.length ?? 0) > 0
        : await resolveDirectory(ctx.fs, cwdTarget, path, signal) !== undefined
      entries.push({ path, available })
    }
    return entries
  }
  const backends: ConfigBackendEntry[] = []
  for (const entry of rules.backends) {
    backends.push({ path: entry.path, vcs: entry.vcs, available: (await markersFor(entry.path))?.includes(entry.vcs) === true })
  }
  return {
    scanDirectories: await describe(rules.scanDirectories, false),
    repositories: await describe(rules.repositories, true),
    repositoryLimit: rules.repositoryLimit,
    backends,
    batchScope: rules.batchScope,
    batchConcurrency: rules.batchConcurrency,
    revision,
    ...error && { error },
  }
}

/** Read the discovery configuration for the panel's editor. */
export async function repositoryConfig(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<RepositoryConfigDescription> {
  const target = await requireCwdTarget(ctx.fs, cwd, signal)
  return describeConfig(ctx, target, await loadDiscoveryConfig(ctx.fs, target, signal), signal)
}

/** The failure for a path the configuration cannot name. */
function unavailablePath(): VcsError {
  return new VcsError('repository-path-unavailable', 'Choose an available directory or repository within this session directory.')
}

/** Preview what one configured directory or repository would add. */
export async function previewRepositoryConfig(
  ctx: AtelierHost,
  cwd: string,
  kind: string | null,
  path: string | null,
  signal: AbortSignal,
): Promise<RepositoryPreview> {
  const rel = validateRelPath(path)
  if (rel === undefined || (kind !== 'directory' && kind !== 'repository')) throw unavailablePath()
  const fs = ctx.fs
  const cwdTarget = await requireCwdTarget(fs, cwd, signal)
  const target = await resolveDirectory(fs, cwdTarget, rel, signal)
  if (target === undefined) throw unavailablePath()
  const base = fs.processPath(cwdTarget)
  const { rules } = await loadDiscoveryConfig(fs, cwdTarget, signal)
  // A preview lists what one path adds; it stays at the default bound whatever the saved limit is.
  const list = collectRepositories(ctx, signal, backendPreferences(rules.backends, base), REPOSITORY_LIMIT_DEFAULT)
  const source: RepositorySource = { kind, path: rel }
  await list.inspect(fs.processPath(target), source)
  if (kind === 'directory') await list.scan(target, source)
  const { repositories, truncation } = list.result()
  if (kind === 'repository' && repositories.length === 0) throw unavailablePath()
  return {
    repositories: repositories.map(({ path: repoPath, name, vcs, availableVcs }) => ({
      path: relative(base, repoPath).split(sep).join('/'), name, vcs, availableVcs,
    })),
    truncated: truncation !== null,
  }
}

/** Save the discovery configuration the panel edited. */
export async function saveRepositoryConfig(
  ctx: AtelierHost,
  cwd: string,
  scopeId: string | null,
  { revision, scanDirectories, repositories, repositoryLimit, backends, batchConcurrency }: SaveRepositoryConfigBody,
  signal: AbortSignal,
): Promise<RepositoryConfigDescription> {
  if (typeof revision !== 'string' || !Array.isArray(scanDirectories) || !Array.isArray(repositories)) {
    throw new VcsError('repository-config-invalid', 'The repository configuration requires a revision and both path lists.')
  }
  const rules = readDiscoveryRules({ scanDirectories, repositories, repositoryLimit, backends, batchConcurrency })
  const fs = ctx.fs
  const target = await requireCwdTarget(fs, cwd, signal)
  const current = await loadDiscoveryConfig(fs, target, signal)
  if (current.error === 'repository-path-unavailable') throw unavailablePath()
  if (revision !== current.revision || current.error === 'repository-config-conflict') {
    throw new VcsError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
  }
  if (current.error !== undefined) {
    throw new VcsError('repository-config-invalid', 'Correct the repository configuration file before saving.')
  }
  const draft = await describeConfig(ctx, target, { rules, revision }, signal)
  for (const key of CONFIG_PATH_KEYS) {
    if (draft[key].some(entry => !entry.available && !current.rules[key].includes(entry.path))) throw unavailablePath()
  }
  const previous = new Map(current.rules.backends.map(entry => [entry.path, entry.vcs]))
  // An existing choice stays configured when its repository or marker is
  // temporarily unavailable; the panel falls back to marker precedence.
  if (draft.backends.some(entry => !entry.available && previous.get(entry.path) !== entry.vcs)) throw unavailablePath()
  // The dialog edits discovery rules only; a stored batch scope stays untouched.
  const savedRules = { ...rules, batchScope: current.rules.batchScope }
  await writeDiscoveryConfig(fs, target, current, savedRules, scopeId, signal)
  return describeConfig(ctx, target, await loadDiscoveryConfig(fs, target, signal), signal)
}

/** Save the batch scope into the workspace configuration without touching discovery rules. */
export async function saveBatchScope(
  ctx: AtelierHost,
  cwd: string,
  scopeId: string | null,
  { revision, batchScope }: SaveBatchScopeBody,
  signal: AbortSignal,
): Promise<{ batchScope: BatchScope, revision: string }> {
  if (typeof revision !== 'string' || !isBatchScope(batchScope)) {
    throw new VcsError('repository-config-invalid', 'The batch scope save requires a revision and all, active, or clean.')
  }
  const fs = ctx.fs
  const target = await requireCwdTarget(fs, cwd, signal)
  const current = await loadDiscoveryConfig(fs, target, signal)
  if (current.error === 'repository-path-unavailable') throw unavailablePath()
  if (revision !== current.revision || current.error === 'repository-config-conflict') {
    throw new VcsError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
  }
  if (current.error !== undefined) {
    throw new VcsError('repository-config-invalid', 'Correct the repository configuration file before saving.')
  }
  if (current.rules.batchScope === batchScope) {
    return { batchScope: current.rules.batchScope, revision: current.revision }
  }
  await writeDiscoveryConfig(fs, target, current, { ...current.rules, batchScope }, scopeId, signal)
  const loaded = await loadDiscoveryConfig(fs, target, signal)
  return { batchScope: loaded.rules.batchScope, revision: loaded.revision }
}

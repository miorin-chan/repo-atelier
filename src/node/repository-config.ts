import { createHash } from 'node:crypto'
import { join } from 'node:path'

import type { AtelierFileSystem, AtelierFsInfo, AtelierFsTarget, AtelierFsVersion, AtelierFsWriteIntent } from './host.js'

import {
  BATCH_CONCURRENCY_DEFAULT, BATCH_CONCURRENCY_MAX, BATCH_CONCURRENCY_MIN,
  parseBatchConcurrency, parseRepositoryLimit, REPOSITORY_CONFIG_PATH_MAX, REPOSITORY_LIMIT_DEFAULT,
} from '../core/repository-config-limits.js'
import type { RepositoryLimit } from '../core/repository-config-limits.js'
import { isBatchScope } from '../core/batch-scope.js'
import type { BatchScope } from '../core/batch-scope.js'
import { errorCode, isAbortError, isRecord, VcsError } from '../core/errors.js'
import { sameRepoPath, validateRelPath, validateRepoPath } from './paths.js'

const MAX_BYTES = 64 * 1024
/** Backends a repository preference may name. */
const BACKENDS = new Set(['git', 'jujutsu'])

/** The discovery rules, repository limit, backend preferences, batch scope, and batch concurrency stored in `.dsh/vcs-panel.json`. */
export interface DiscoveryRules {
  scanDirectories: readonly string[]
  repositories: readonly string[]
  repositoryLimit: RepositoryLimit
  backends: readonly BackendPreference[]
  batchScope: BatchScope
  batchConcurrency: number
}

/** One repository preference: the session-relative path and the backend that reads it. */
export interface BackendPreference {
  path: string
  vcs: string
}

/** One config read: rules, the revision a write must still match, and why they are unusable. */
export interface DiscoveryConfig {
  rules: DiscoveryRules
  revision: string
  version?: AtelierFsVersion
  error?: string
}

const DEFAULT_RULES: DiscoveryRules = Object.freeze({
  scanDirectories: Object.freeze([]),
  repositories: Object.freeze([]),
  repositoryLimit: REPOSITORY_LIMIT_DEFAULT,
  backends: Object.freeze([]),
  batchScope: 'all',
  batchConcurrency: BATCH_CONCURRENCY_DEFAULT,
})
const CONFIG_INVALID = 'repository-config-invalid'

/** Whether every listed value is a session-relative path. */
function isRelativePaths(items: readonly unknown[]): items is readonly string[] {
  return items.every(item => validateRelPath(item) !== undefined)
}

/**
 * Read the per-repository backend choices.
 *
 * An absent list means every repository follows its marker; an entry names the
 * repository by session-relative path and the backend that should read it.
 * `"."` addresses the session root. Duplicate paths are rejected so one
 * repository never has two answers.
 */
function readBackends(value: unknown): BackendPreference[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > REPOSITORY_CONFIG_PATH_MAX) {
    throw new VcsError(CONFIG_INVALID, 'Backend preferences must be a list of path and backend pairs.')
  }
  const entries: readonly unknown[] = value
  const seen = new Set<string>()
  return entries.map(entry => {
    if (!isRecord(entry) || Object.keys(entry).some(key => key !== 'path' && key !== 'vcs')) {
      throw new VcsError(CONFIG_INVALID, 'Each backend preference names a path and a backend.')
    }
    const path = validateRepoPath(entry.path)
    const vcs = entry.vcs
    if (path === undefined || typeof vcs !== 'string' || !BACKENDS.has(vcs) || seen.has(path)) {
      throw new VcsError(CONFIG_INVALID, 'Each backend preference names one relative path and a known backend.')
    }
    seen.add(path)
    return { path, vcs }
  })
}

/** Read one configured path list, rejecting absolute and escaping paths. */
function readPathList(value: Record<string, unknown>, key: 'scanDirectories' | 'repositories'): readonly string[] {
  const raw = value[key]
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new VcsError(CONFIG_INVALID, 'Repository configuration paths must be relative to this session directory.')
  }
  const items: readonly unknown[] = raw === undefined ? [] : raw
  if (items.length > REPOSITORY_CONFIG_PATH_MAX || !isRelativePaths(items)) {
    throw new VcsError(CONFIG_INVALID, 'Repository configuration paths must be relative to this session directory.')
  }
  return [...new Set(items)]
}

/** Read the repository limit; an absent limit is the default. */
function readRepositoryLimit(value: unknown): RepositoryLimit {
  if (value === undefined) return REPOSITORY_LIMIT_DEFAULT
  const limit = parseRepositoryLimit(value)
  if (limit === undefined) {
    throw new VcsError(CONFIG_INVALID, 'The repository limit must be a whole number from 1 to 1000, or "unlimited".')
  }
  return limit
}

/** Read the batch concurrency; an absent count is the default. */
function readBatchConcurrency(value: unknown): number {
  if (value === undefined) return BATCH_CONCURRENCY_DEFAULT
  const count = parseBatchConcurrency(value)
  if (count === undefined) {
    throw new VcsError(
      CONFIG_INVALID,
      `The batch concurrency must be a whole number from ${BATCH_CONCURRENCY_MIN} to ${BATCH_CONCURRENCY_MAX}.`,
    )
  }
  return count
}

/** Parse the discovery rules object of `.dsh/vcs-panel.json`. */
export function readDiscoveryRules(value: unknown): DiscoveryRules {
  if (!isRecord(value) || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_RULES, key))) {
    throw new VcsError(
      CONFIG_INVALID,
      'The repository configuration may only contain discovery rules, the repository limit, backend preferences, the batch scope, and the batch concurrency.',
    )
  }
  const batchScope = value.batchScope === undefined ? 'all' : value.batchScope
  if (!isBatchScope(batchScope)) {
    throw new VcsError(CONFIG_INVALID, 'The batch scope must be all, active, or clean.')
  }
  return {
    scanDirectories: readPathList(value, 'scanDirectories'),
    repositories: readPathList(value, 'repositories'),
    repositoryLimit: readRepositoryLimit(value.repositoryLimit),
    backends: readBackends(value.backends),
    batchScope,
    batchConcurrency: readBatchConcurrency(value.batchConcurrency),
  }
}

/** Resolve the configuration file's target, refusing links and escapes. */
async function configTarget(fs: AtelierFileSystem, cwd: AtelierFsTarget, signal?: AbortSignal): Promise<AtelierFsTarget> {
  const directory = join(fs.processPath(cwd), '.dsh')
  const path = join(directory, 'vcs-panel.json')
  const info = await fs.lstat(directory, {}, signal)
  const file = info?.type === 'directory' ? await fs.lstat(path, {}, signal) : undefined
  // Test the lexical path too: resolving a dangling link may report an absent target.
  if ((info !== undefined && info.type !== 'directory') || file?.type === 'symlink') {
    throw new VcsError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
  const target = await fs.resolve(path, { signal })
  if (!fs.contains(cwd, target) || !sameRepoPath(path, fs.processPath(target))) {
    throw new VcsError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
  return target
}

/** Read the discovery configuration for one session working directory. */
export async function loadDiscoveryConfig(
  fs: AtelierFileSystem,
  cwd: AtelierFsTarget,
  signal?: AbortSignal,
): Promise<DiscoveryConfig> {
  let bytes: Uint8Array
  let info: AtelierFsInfo | undefined
  try {
    const target = await configTarget(fs, cwd, signal)
    info = await fs.stat(target, signal)
    if (info === undefined) return { rules: DEFAULT_RULES, revision: 'absent' }
    if (info.type !== 'file') return { rules: DEFAULT_RULES, revision: 'invalid', error: CONFIG_INVALID }
    bytes = await fs.readBytes(target, signal, MAX_BYTES)
    if ((await fs.stat(target, signal))?.version !== info.version) {
      return { rules: DEFAULT_RULES, revision: 'invalid', error: 'repository-config-conflict' }
    }
    const revision = createHash('sha256').update(info.version).update('\0').update(bytes).digest('hex')
    const rules = readDiscoveryRules(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    return { rules, revision, version: info.version }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    const code = errorCode(error)
    return {
      rules: DEFAULT_RULES,
      revision: 'invalid',
      error: code === 'repository-path-unavailable' ? code : CONFIG_INVALID,
    }
  }
}

/** Write the discovery configuration, guarded by the revision the caller read. */
export async function writeDiscoveryConfig(
  fs: AtelierFileSystem,
  cwd: AtelierFsTarget,
  current: DiscoveryConfig,
  rules: DiscoveryRules,
  scopeId: string | null,
  signal?: AbortSignal,
): Promise<void> {
  const text = `${JSON.stringify({
    scanDirectories: rules.scanDirectories,
    repositories: rules.repositories,
    ...(rules.repositoryLimit === REPOSITORY_LIMIT_DEFAULT ? {} : { repositoryLimit: rules.repositoryLimit }),
    ...(rules.backends.length === 0 ? {} : { backends: rules.backends }),
    ...(rules.batchScope === 'all' ? {} : { batchScope: rules.batchScope }),
    ...(rules.batchConcurrency === BATCH_CONCURRENCY_DEFAULT ? {} : { batchConcurrency: rules.batchConcurrency }),
  }, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_BYTES) {
    throw new VcsError(CONFIG_INVALID, 'The repository configuration exceeds the size limit.')
  }
  const target = await configTarget(fs, cwd, signal)
  const expected: AtelierFsWriteIntent = current.version === undefined
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: current.version }
  try {
    await fs.writeText(target, text, expected, signal, {
      mode: 'workspace-write', workspaceRoot: fs.processPath(cwd), scope: scopeId === null ? undefined : scopeId,
    })
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    const code = errorCode(error)
    if (code !== undefined && ['FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_ALREADY_EXISTS'].includes(code)) {
      throw new VcsError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
    }
    throw new VcsError('repository-config-write-failed', 'The repository configuration could not be saved.')
  }
}

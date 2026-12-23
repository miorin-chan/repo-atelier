/**
 * VCS Panel-specific workspace preferences stored in `<workspace>/.dsh/vcs-panel.json`.
 *
 * Shared repository discovery rules (`scanDirectories`, `repositories`,
 * `repositoryLimit`, `backends`) live in `<workspace>/.dsh/repositories.json`
 * via `@miorin/workspace-repositories/node`. This module owns only the panel's
 * batch-sync preferences (`batchScope` and `batchConcurrency`).
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import type { AtelierFileSystem, AtelierFsInfo, AtelierFsTarget, AtelierFsVersion, AtelierFsWriteIntent } from './host.js'

import {
  BATCH_CONCURRENCY_DEFAULT,
  BATCH_CONCURRENCY_MAX,
  BATCH_CONCURRENCY_MIN,
  parseBatchConcurrency,
} from '../core/repository-config-limits.js'
import { isBatchScope } from '../core/batch-scope.js'
import type { BatchScope } from '../core/batch-scope.js'
import { errorCode, isAbortError, isRecord, VcsError } from '../core/errors.js'
import { sameRepoPath } from './paths.js'

const MAX_BYTES = 64 * 1024
const CONFIG_INVALID = 'repository-config-invalid'

/** Panel-only workspace settings persisted in `.dsh/vcs-panel.json`. */
export interface PanelPreferences {
  batchScope: BatchScope
  batchConcurrency: number
}

/** One read of `.dsh/vcs-panel.json`: settings, optimistic revision, and any load error. */
export interface PanelConfig {
  preferences: PanelPreferences
  revision: string
  version?: AtelierFsVersion
  error?: string
}

export const DEFAULT_PANEL_PREFERENCES: PanelPreferences = Object.freeze({
  batchScope: 'all',
  batchConcurrency: BATCH_CONCURRENCY_DEFAULT,
})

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

/** Parse the VCS Panel preferences object of `.dsh/vcs-panel.json`. */
export function readPanelPreferences(value: unknown): PanelPreferences {
  if (!isRecord(value) || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_PANEL_PREFERENCES, key))) {
    throw new VcsError(
      CONFIG_INVALID,
      'The VCS panel configuration may only contain batchScope and batchConcurrency.',
    )
  }
  const batchScope = value.batchScope === undefined ? 'all' : value.batchScope
  if (!isBatchScope(batchScope)) {
    throw new VcsError(CONFIG_INVALID, 'The batch scope must be all, active, or clean.')
  }
  return {
    batchScope,
    batchConcurrency: readBatchConcurrency(value.batchConcurrency),
  }
}

/** Resolve `<cwd>/.dsh/vcs-panel.json`, refusing links and escapes. */
async function panelConfigTarget(fs: AtelierFileSystem, cwd: AtelierFsTarget, signal?: AbortSignal): Promise<AtelierFsTarget> {
  const directory = join(fs.processPath(cwd), '.dsh')
  const path = join(directory, 'vcs-panel.json')
  const info = await fs.lstat(directory, {}, signal)
  const file = info?.type === 'directory' ? await fs.lstat(path, {}, signal) : undefined
  if ((info !== undefined && info.type !== 'directory') || file?.type === 'symlink') {
    throw new VcsError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
  const target = await fs.resolve(path, { signal })
  if (!fs.contains(cwd, target) || !sameRepoPath(path, fs.processPath(target))) {
    throw new VcsError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
  return target
}

/** Read `.dsh/vcs-panel.json` for one workspace directory. */
export async function loadPanelConfig(
  fs: AtelierFileSystem,
  cwd: AtelierFsTarget,
  signal?: AbortSignal,
): Promise<PanelConfig> {
  let bytes: Uint8Array
  let info: AtelierFsInfo | undefined
  try {
    const target = await panelConfigTarget(fs, cwd, signal)
    info = await fs.stat(target, signal)
    if (info === undefined) return { preferences: DEFAULT_PANEL_PREFERENCES, revision: 'absent' }
    if (info.type !== 'file') return { preferences: DEFAULT_PANEL_PREFERENCES, revision: 'invalid', error: CONFIG_INVALID }
    bytes = await fs.readBytes(target, signal, MAX_BYTES)
    if ((await fs.stat(target, signal))?.version !== info.version) {
      return { preferences: DEFAULT_PANEL_PREFERENCES, revision: 'invalid', error: 'repository-config-conflict' }
    }
    const revision = createHash('sha256').update(info.version).update('\0').update(bytes).digest('hex')
    const preferences = readPanelPreferences(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    return { preferences, revision, version: info.version }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    const code = errorCode(error)
    return {
      preferences: DEFAULT_PANEL_PREFERENCES,
      revision: 'invalid',
      error: code === 'repository-path-unavailable' ? code : CONFIG_INVALID,
    }
  }
}

/** Write `.dsh/vcs-panel.json` guarded by the version read during load. */
export async function writePanelConfig(
  fs: AtelierFileSystem,
  cwd: AtelierFsTarget,
  current: PanelConfig,
  preferences: PanelPreferences,
  scopeId: string | null,
  signal?: AbortSignal,
): Promise<void> {
  const payload: Record<string, unknown> = {
    ...(preferences.batchScope === 'all' ? {} : { batchScope: preferences.batchScope }),
    ...(preferences.batchConcurrency === BATCH_CONCURRENCY_DEFAULT ? {} : { batchConcurrency: preferences.batchConcurrency }),
  }
  const text = `${JSON.stringify(payload, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_BYTES) {
    throw new VcsError(CONFIG_INVALID, 'The VCS panel configuration exceeds the size limit.')
  }
  const target = await panelConfigTarget(fs, cwd, signal)
  const expected: AtelierFsWriteIntent = current.version === undefined
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: current.version }
  try {
    await fs.writeText(target, text, expected, signal, {
      mode: 'workspace-write',
      workspaceRoot: fs.processPath(cwd),
      scope: scopeId === null ? undefined : scopeId,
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

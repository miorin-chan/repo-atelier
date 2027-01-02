/**
 * Repo Atelier workspace preferences stored in `<workspace>/.dsh/repo-atelier.json`.
 *
 * Shared repository discovery rules (`scanDirectories`, `repositories`,
 * `repositoryLimit`) live in `<workspace>/.kanon/repositories.json`
 * via `@miorin/workspace-repositories/node`. This module owns only the panel's
 * batch-sync preferences (`batchScope` and `batchConcurrency`).
 */

import { loadWorkspaceJson, writeWorkspaceJson } from '@miorin/workspace-repositories/node'
import { RepositoryConfigError } from '@miorin/workspace-repositories/core'

import type { AtelierFileSystem, AtelierFsTarget, AtelierFsVersion } from './host.js'
import {
  BATCH_CONCURRENCY_DEFAULT,
  BATCH_CONCURRENCY_MAX,
  BATCH_CONCURRENCY_MIN,
  parseBatchConcurrency,
} from '../core/repository-config-limits.js'
import { isBatchScope } from '../core/batch-scope.js'
import type { BatchScope } from '../core/batch-scope.js'
import { isRecord, VcsError } from '../core/errors.js'

const PANEL_CONFIG_DIR = '.dsh'
const CONFIG_FILE = 'repo-atelier.json'
const CONFIG_INVALID = 'repository-config-invalid'

/** Panel-only workspace settings persisted in `.dsh/repo-atelier.json`. */
export interface PanelPreferences {
  batchScope: BatchScope
  batchConcurrency: number
}

/** One read of `.dsh/repo-atelier.json`: settings, optimistic revision, and any load error. */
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

/** Parse the preferences object of `.dsh/repo-atelier.json`. */
export function readPanelPreferences(value: unknown): PanelPreferences {
  if (!isRecord(value) || Object.keys(value).some(key => !Object.hasOwn(DEFAULT_PANEL_PREFERENCES, key))) {
    throw new VcsError(CONFIG_INVALID, 'The Repo Atelier configuration may only contain batchScope and batchConcurrency.')
  }
  const batchScope = value.batchScope === undefined ? 'all' : value.batchScope
  if (!isBatchScope(batchScope)) {
    throw new VcsError(CONFIG_INVALID, 'The batch scope must be all, active, or clean.')
  }
  const batchConcurrency = value.batchConcurrency === undefined ? BATCH_CONCURRENCY_DEFAULT : parseBatchConcurrency(value.batchConcurrency)
  if (batchConcurrency === undefined) {
    throw new VcsError(CONFIG_INVALID, `The batch concurrency must be a whole number from ${BATCH_CONCURRENCY_MIN} to ${BATCH_CONCURRENCY_MAX}.`)
  }
  return { batchScope, batchConcurrency }
}

/** Read `.dsh/repo-atelier.json` for one workspace directory. */
export async function loadPanelConfig(
  fs: AtelierFileSystem,
  cwd: AtelierFsTarget,
  signal?: AbortSignal,
): Promise<PanelConfig> {
  const loaded = await loadWorkspaceJson(fs, cwd, CONFIG_FILE, DEFAULT_PANEL_PREFERENCES, readPanelPreferences, signal, PANEL_CONFIG_DIR)
  return {
    preferences: loaded.value,
    revision: loaded.revision,
    ...(loaded.version !== undefined ? { version: loaded.version } : {}),
    ...(loaded.error !== undefined ? { error: loaded.error } : {}),
  }
}

/** Write `.dsh/repo-atelier.json` guarded by the version read during load. */
export async function writePanelConfig(
  fs: AtelierFileSystem,
  cwd: AtelierFsTarget,
  current: PanelConfig,
  preferences: PanelPreferences,
  scopeId: string | null,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await writeWorkspaceJson(fs, cwd, CONFIG_FILE, current.version, {
      ...(preferences.batchScope === 'all' ? {} : { batchScope: preferences.batchScope }),
      ...(preferences.batchConcurrency === BATCH_CONCURRENCY_DEFAULT ? {} : { batchConcurrency: preferences.batchConcurrency }),
    }, scopeId, signal, PANEL_CONFIG_DIR)
  } catch (error) {
    if (error instanceof RepositoryConfigError) throw new VcsError(error.code, error.message)
    throw error
  }
}

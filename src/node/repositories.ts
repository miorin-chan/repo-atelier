/**
 * Repository discovery and configuration bridge for Repo Atelier.
 *
 * Delegates shared repository discovery, `.dsh/repositories.json` persistence,
 * rule previews, and recursive depth-1 resolution to `@miorin/workspace-repositories/node`,
 * and pairs them with VCS Panel's `.dsh/vcs-panel.json` (`batchScope`, `batchConcurrency`).
 */

import {
  describeRepositoriesConfig,
  discoverWorkspaceRepositories,
  findEnclosingRepository as findWorkspaceEnclosingRepository,
  loadRepositoriesConfig,
  markersAt as workspaceMarkersAt,
  previewRepositoryRule,
  requireCwdTarget,
  resolveWorkspaceRepository,
  saveRepositoriesConfig,
} from '@miorin/workspace-repositories/node'
import type { EnclosingRepository } from '@miorin/workspace-repositories/node'
import { RepositoryConfigError } from '@miorin/workspace-repositories/core'
import type {
  DiscoveredWorkspaceRepository,
  DiscoveryTruncation,
  PreviewRepository,
  RepositoryPreviewAnswer,
} from '@miorin/workspace-repositories/core'

import type { AtelierHost } from './host.js'
import { isBatchScope } from '../core/batch-scope.js'
import type { BatchScope } from '../core/batch-scope.js'
import { VcsError } from '../core/errors.js'
import type { RepositoryConfigDescription } from '../core/protocol.js'
export type {
  ConfigBackendEntry,
  ConfigPathEntry,
  RepositoryConfigDescription,
  RepositorySource,
} from '../core/protocol.js'
export type { EnclosingRepository, PreviewRepository }
import {
  BATCH_CONCURRENCY_DEFAULT,
  BATCH_CONCURRENCY_MAX,
  BATCH_CONCURRENCY_MIN,
  parseBatchConcurrency,
} from '../core/repository-config-limits.js'
import { loadPanelConfig, writePanelConfig } from './repository-config.js'

/** One repository the session may open. */
export type DiscoveredRepository = DiscoveredWorkspaceRepository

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

/** What previewing one configured directory or repository would add. */
export type RepositoryPreview = RepositoryPreviewAnswer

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

function wrapError(error: unknown): never {
  if (error instanceof RepositoryConfigError) {
    throw new VcsError(error.code, error.message)
  }
  throw error
}

function combineRevision(repoRevision: string, panelRevision: string): string {
  return `${repoRevision}|${panelRevision}`
}

function splitRevision(raw: string): { repoRevision: string; panelRevision: string } | undefined {
  const idx = raw.indexOf('|')
  if (idx < 0) return undefined
  return { repoRevision: raw.slice(0, idx), panelRevision: raw.slice(idx + 1) }
}

/** Which registered backend marks this directory as a repository root. */
export function markersAt(ctx: AtelierHost, directory: string, signal: AbortSignal): Promise<string[]> {
  return workspaceMarkersAt(ctx.fs, directory, signal)
}

/** Locate the nearest repository enclosing a working directory without scanning child directories. */
export async function findEnclosingRepository(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<EnclosingRepository | null> {
  try {
    return await findWorkspaceEnclosingRepository(ctx.fs, cwd, signal)
  } catch (error) {
    wrapError(error)
  }
}

/** Enumerate candidate repositories for the picker. */
export async function discoverRepositories(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<RepositoryListing> {
  try {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const [listing, panel] = await Promise.all([
      discoverWorkspaceRepositories(ctx.fs, cwd, signal),
      loadPanelConfig(ctx.fs, cwdTarget, signal),
    ])
    const configError = listing.configError ?? panel.error
    return {
      repositories: listing.repositories,
      truncation: listing.truncation,
      cwd: listing.cwd,
      batchScope: panel.preferences.batchScope,
      batchConcurrency: panel.preferences.batchConcurrency,
      configRevision: combineRevision(listing.configRevision, panel.revision),
      ...(configError !== undefined ? { configError } : {}),
    }
  } catch (error) {
    wrapError(error)
  }
}

/** Check repository eligibility without listing candidates or trusting the browser. */
export async function resolveSessionRepository(
  ctx: AtelierHost,
  cwd: string,
  query: string,
  signal: AbortSignal,
): Promise<SessionRepository | undefined> {
  try {
    return await resolveWorkspaceRepository(ctx.fs, cwd, query, signal)
  } catch (error) {
    wrapError(error)
  }
}

/** Read the combined discovery and panel configuration for the settings dialog. */
export async function repositoryConfig(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<RepositoryConfigDescription> {
  try {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const [repoDesc, panel] = await Promise.all([
      describeRepositoriesConfig(ctx.fs, cwd, signal),
      loadPanelConfig(ctx.fs, cwdTarget, signal),
    ])
    const error = repoDesc.error ?? panel.error
    return {
      scanDirectories: repoDesc.scanDirectories,
      repositories: repoDesc.repositories,
      repositoryLimit: repoDesc.repositoryLimit,
      backends: repoDesc.backends,
      batchScope: panel.preferences.batchScope,
      batchConcurrency: panel.preferences.batchConcurrency,
      revision: combineRevision(repoDesc.revision, panel.revision),
      ...(error !== undefined ? { error } : {}),
    }
  } catch (error) {
    wrapError(error)
  }
}

/** Preview what one configured directory or repository would add. */
export async function previewRepositoryConfig(
  ctx: AtelierHost,
  cwd: string,
  kind: string | null,
  path: string | null,
  signal: AbortSignal,
): Promise<RepositoryPreview> {
  try {
    return await previewRepositoryRule(ctx.fs, cwd, kind, path, signal)
  } catch (error) {
    wrapError(error)
  }
}

/** Save the shared `.dsh/repositories.json` and, when changed, VCS Panel's `.dsh/vcs-panel.json`. */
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
  const parsedConcurrency = batchConcurrency === undefined
    ? BATCH_CONCURRENCY_DEFAULT
    : parseBatchConcurrency(batchConcurrency)
  if (parsedConcurrency === undefined) {
    throw new VcsError(
      'repository-config-invalid',
      `The batch concurrency must be a whole number from ${BATCH_CONCURRENCY_MIN} to ${BATCH_CONCURRENCY_MAX}.`,
    )
  }

  const parts = splitRevision(revision)
  try {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const panelCurrent = await loadPanelConfig(ctx.fs, cwdTarget, signal)
    if (panelCurrent.error === 'repository-path-unavailable') {
      throw new VcsError('repository-path-unavailable', 'The repository configuration path is unavailable.')
    }
    if (parts === undefined || parts.panelRevision !== panelCurrent.revision || panelCurrent.error === 'repository-config-conflict') {
      throw new VcsError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
    }
    if (panelCurrent.error !== undefined) {
      throw new VcsError('repository-config-invalid', 'Correct the repository configuration file before saving.')
    }

    const repoDesc = await saveRepositoriesConfig(
      ctx.fs,
      cwd,
      scopeId,
      {
        revision: parts.repoRevision,
        scanDirectories,
        repositories,
        repositoryLimit,
        backends,
      },
      signal,
    )

    let panelAfter = panelCurrent
    const concurrencyChanged = parsedConcurrency !== panelCurrent.preferences.batchConcurrency
    if (concurrencyChanged) {
      await writePanelConfig(
        ctx.fs,
        cwdTarget,
        panelCurrent,
        { ...panelCurrent.preferences, batchConcurrency: parsedConcurrency },
        scopeId,
        signal,
      )
      panelAfter = await loadPanelConfig(ctx.fs, cwdTarget, signal)
    }

    const error = repoDesc.error ?? panelAfter.error
    return {
      scanDirectories: repoDesc.scanDirectories,
      repositories: repoDesc.repositories,
      repositoryLimit: repoDesc.repositoryLimit,
      backends: repoDesc.backends,
      batchScope: panelAfter.preferences.batchScope,
      batchConcurrency: panelAfter.preferences.batchConcurrency,
      revision: combineRevision(repoDesc.revision, panelAfter.revision),
      ...(error !== undefined ? { error } : {}),
    }
  } catch (error) {
    wrapError(error)
  }
}

/** Save the batch scope into `.dsh/vcs-panel.json` without touching `.dsh/repositories.json`. */
export async function saveBatchScope(
  ctx: AtelierHost,
  cwd: string,
  scopeId: string | null,
  { revision, batchScope }: SaveBatchScopeBody,
  signal: AbortSignal,
): Promise<{ batchScope: BatchScope; revision: string }> {
  if (typeof revision !== 'string' || !isBatchScope(batchScope)) {
    throw new VcsError('repository-config-invalid', 'The batch scope save requires a revision and all, active, or clean.')
  }
  const parts = splitRevision(revision)
  try {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const [repoCurrent, panelCurrent] = await Promise.all([
      loadRepositoriesConfig(ctx.fs, cwdTarget, signal),
      loadPanelConfig(ctx.fs, cwdTarget, signal),
    ])
    if (panelCurrent.error === 'repository-path-unavailable') {
      throw new VcsError('repository-path-unavailable', 'The repository configuration path is unavailable.')
    }
    if (parts === undefined || parts.panelRevision !== panelCurrent.revision || panelCurrent.error === 'repository-config-conflict') {
      throw new VcsError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
    }
    if (panelCurrent.error !== undefined) {
      throw new VcsError('repository-config-invalid', 'Correct the repository configuration file before saving.')
    }
    if (panelCurrent.preferences.batchScope === batchScope) {
      return {
        batchScope: panelCurrent.preferences.batchScope,
        revision: combineRevision(repoCurrent.revision, panelCurrent.revision),
      }
    }
    await writePanelConfig(
      ctx.fs,
      cwdTarget,
      panelCurrent,
      { ...panelCurrent.preferences, batchScope },
      scopeId,
      signal,
    )
    const loaded = await loadPanelConfig(ctx.fs, cwdTarget, signal)
    return {
      batchScope: loaded.preferences.batchScope,
      revision: combineRevision(repoCurrent.revision, loaded.revision),
    }
  } catch (error) {
    wrapError(error)
  }
}

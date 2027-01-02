/**
 * Repository discovery and configuration bridge for Repo Atelier.
 *
 * Delegates shared repository discovery, `.kanon/repositories.json` persistence,
 * rule previews, and recursive depth-1 resolution to `@miorin/workspace-repositories/node`,
 * and pairs them with `.dsh/repo-atelier.json` (`batchScope`, `batchConcurrency`).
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
import type { EnclosingRepository, WorkspaceFsDirEntry } from '@miorin/workspace-repositories/node'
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
import type { PanelConfig } from './repository-config.js'

export type DiscoveredRepository = DiscoveredWorkspaceRepository

export interface SessionRepository {
  path: string
  vcs: string | undefined
  availableVcs?: string[]
}

export interface RepositoryListing {
  repositories: DiscoveredRepository[]
  truncation: DiscoveryTruncation | null
  unlistedHint: string[]
  cwd: string
  batchScope: BatchScope
  batchConcurrency: number
  configRevision: string
  configError?: string
}

export type RepositoryPreview = RepositoryPreviewAnswer

export interface SaveRepositoryConfigBody {
  revision: unknown
  scanDirectories: unknown
  repositories: unknown
  repositoryLimit: unknown
  migrate?: unknown
  batchConcurrency?: unknown
}

export interface SaveBatchScopeBody {
  revision: unknown
  batchScope: unknown
}

async function asVcsError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof RepositoryConfigError) throw new VcsError(error.code, error.message)
    throw error
  }
}

const combineRevision = (repoRevision: string, panelRevision: string) => `${repoRevision}|${panelRevision}`

function splitRevision(raw: string): { repoRevision: string; panelRevision: string } | undefined {
  const idx = raw.indexOf('|')
  if (idx <= 0 || idx >= raw.length - 1) return undefined
  return { repoRevision: raw.slice(0, idx), panelRevision: raw.slice(idx + 1) }
}

function assertPanelWritable(panel: PanelConfig, expectedRevision: string | undefined): void {
  if (panel.error === 'repository-path-unavailable') {
    throw new VcsError('repository-path-unavailable', 'The repository configuration path is unavailable.')
  }
  if (expectedRevision === undefined || expectedRevision !== panel.revision || panel.error === 'repository-config-conflict') {
    throw new VcsError('repository-config-conflict', 'The repository configuration changed. Reload it before saving.')
  }
  if (panel.error !== undefined) {
    throw new VcsError('repository-config-invalid', 'Correct the repository configuration file before saving.')
  }
}

/** Which registered backend marks this directory as a repository root. */
export function markersAt(ctx: AtelierHost, directory: string, signal: AbortSignal): Promise<string[]> {
  return workspaceMarkersAt(ctx.fs, directory, signal)
}

/** Locate the nearest repository enclosing a working directory without scanning child directories. */
export function findEnclosingRepository(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<EnclosingRepository | null> {
  return asVcsError(() => findWorkspaceEnclosingRepository(ctx.fs, cwd, signal))
}

/** Enumerate candidate repositories for the picker. */
export function discoverRepositories(
  ctx: AtelierHost,
  cwd: string,
  signal: AbortSignal,
  topEntries?: readonly WorkspaceFsDirEntry[],
): Promise<RepositoryListing> {
  return asVcsError(async () => {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const [listing, panel] = await Promise.all([
      discoverWorkspaceRepositories(ctx.fs, cwd, signal, topEntries === undefined ? undefined : { topEntries }),
      loadPanelConfig(ctx.fs, cwdTarget, signal),
    ])
    const configError = listing.configError ?? panel.error
    return {
      repositories: listing.repositories,
      truncation: listing.truncation,
      unlistedHint: listing.unlistedHint,
      cwd: listing.cwd,
      batchScope: panel.preferences.batchScope,
      batchConcurrency: panel.preferences.batchConcurrency,
      configRevision: combineRevision(listing.configRevision, panel.revision),
      ...(configError !== undefined ? { configError } : {}),
    }
  })
}

/** Check repository eligibility without listing candidates or trusting the browser. */
export function resolveSessionRepository(
  ctx: AtelierHost,
  cwd: string,
  query: string,
  signal: AbortSignal,
): Promise<SessionRepository | undefined> {
  return asVcsError(() => resolveWorkspaceRepository(ctx.fs, cwd, query, signal))
}

/** Read the combined discovery and panel configuration for the settings dialog. */
export function repositoryConfig(ctx: AtelierHost, cwd: string, signal: AbortSignal): Promise<RepositoryConfigDescription> {
  return asVcsError(async () => {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const [repoDesc, panel] = await Promise.all([
      describeRepositoriesConfig(ctx.fs, cwd, signal),
      loadPanelConfig(ctx.fs, cwdTarget, signal),
    ])
    const error = repoDesc.error ?? panel.error
    return {
      ...repoDesc,
      batchScope: panel.preferences.batchScope,
      batchConcurrency: panel.preferences.batchConcurrency,
      revision: combineRevision(repoDesc.revision, panel.revision),
      ...(error !== undefined ? { error } : {}),
    }
  })
}

/** Preview what one configured directory or repository would add. */
export function previewRepositoryConfig(
  ctx: AtelierHost,
  cwd: string,
  kind: string | null,
  path: string | null,
  signal: AbortSignal,
): Promise<RepositoryPreview> {
  return asVcsError(() => previewRepositoryRule(ctx.fs, cwd, kind, path, signal))
}

/** Save the shared `.kanon/repositories.json` and, when changed, `.dsh/repo-atelier.json`. */
export function saveRepositoryConfig(
  ctx: AtelierHost,
  cwd: string,
  scopeId: string | null,
  { revision, scanDirectories, repositories, repositoryLimit, migrate, batchConcurrency }: SaveRepositoryConfigBody,
  signal: AbortSignal,
): Promise<RepositoryConfigDescription> {
  if (typeof revision !== 'string' || !Array.isArray(scanDirectories) || !Array.isArray(repositories)) {
    throw new VcsError('repository-config-invalid', 'The repository configuration requires a revision and both path lists.')
  }
  const parsedConcurrency = batchConcurrency === undefined ? BATCH_CONCURRENCY_DEFAULT : parseBatchConcurrency(batchConcurrency)
  if (parsedConcurrency === undefined) {
    throw new VcsError(
      'repository-config-invalid',
      `The batch concurrency must be a whole number from ${BATCH_CONCURRENCY_MIN} to ${BATCH_CONCURRENCY_MAX}.`,
    )
  }

  const parts = splitRevision(revision)
  if (parts === undefined) {
    throw new VcsError('repository-config-invalid', 'The repository configuration revision is invalid.')
  }
  return asVcsError(async () => {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const panelCurrent = await loadPanelConfig(ctx.fs, cwdTarget, signal)
    assertPanelWritable(panelCurrent, parts.panelRevision)

    const repoDesc = await saveRepositoriesConfig(
      ctx.fs,
      cwd,
      scopeId,
      { revision: parts.repoRevision, scanDirectories, repositories, repositoryLimit, migrate },
      signal,
    )

    let panelAfter = panelCurrent
    if (parsedConcurrency !== panelCurrent.preferences.batchConcurrency) {
      await writePanelConfig(ctx.fs, cwdTarget, panelCurrent, { ...panelCurrent.preferences, batchConcurrency: parsedConcurrency }, scopeId, signal)
      panelAfter = await loadPanelConfig(ctx.fs, cwdTarget, signal)
    }

    const error = repoDesc.error ?? panelAfter.error
    return {
      ...repoDesc,
      batchScope: panelAfter.preferences.batchScope,
      batchConcurrency: panelAfter.preferences.batchConcurrency,
      revision: combineRevision(repoDesc.revision, panelAfter.revision),
      ...(error !== undefined ? { error } : {}),
    }
  })
}

/** Save the batch scope into `.dsh/repo-atelier.json` without touching `.kanon/repositories.json`. */
export function saveBatchScope(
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
  return asVcsError(async () => {
    const cwdTarget = await requireCwdTarget(ctx.fs, cwd, signal)
    const [repoCurrent, panelCurrent] = await Promise.all([
      loadRepositoriesConfig(ctx.fs, cwdTarget, signal),
      loadPanelConfig(ctx.fs, cwdTarget, signal),
    ])
    assertPanelWritable(panelCurrent, parts?.panelRevision)
    if (panelCurrent.preferences.batchScope === batchScope) {
      return { batchScope, revision: combineRevision(repoCurrent.revision, panelCurrent.revision) }
    }
    await writePanelConfig(ctx.fs, cwdTarget, panelCurrent, { ...panelCurrent.preferences, batchScope }, scopeId, signal)
    const loaded = await loadPanelConfig(ctx.fs, cwdTarget, signal)
    return { batchScope: loaded.preferences.batchScope, revision: combineRevision(repoCurrent.revision, loaded.revision) }
  })
}

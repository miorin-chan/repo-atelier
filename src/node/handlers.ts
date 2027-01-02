/**
 * The panel's routes cover repository management, reads, staging, sync,
 * branch switching, the branch and remote-branch actions menus (rename,
 * delete, merge, rebase, push, checkout-remote, delete-remote, merge-remote,
 * pull-remote), the tag actions menu (delete, push), and the commit actions
 * menu (tag, branch, checkout, cherry-pick, revert, drop, merge, rebase,
 * reset).
 *
 * Every handler takes one authenticated `Request` and answers with a JSON
 * `Response`. Backend-specific work lives behind the registry in `vcs/`;
 * this module only resolves the session and the repository, validates the
 * request shape, and dispatches.
 *
 * `createHandlers` exists apart from the Cordis wiring so tests can drive the
 * routes with a fake host context, and so `apply` stays thin.
 */

import { basename, dirname, isAbsolute, join } from 'node:path'

import { mapLimited, probeUnlistedHint, requireCwdTarget, scanUnlistedRepositories } from '@miorin/workspace-repositories/node'
import type { WorkspaceFsDirEntry } from '@miorin/workspace-repositories/node'

import type { AtelierHost } from './host.js'

import { ACTIVITY_PAGE_MAX, ACTIVITY_PAGE_SIZE, mergeActivity } from '../core/activity.js'
import type { ActivityFailure, ActivityRepositoryAnswer } from '../core/activity.js'
import { operationQuery, operationView } from './operation-request.js'
import { canonicalDirectory } from './contain.js'
import { badRequest, errorCode, errorMessage, errorResponse, isAbortError, isRecord, json, notFound, VcsError } from '../core/errors.js'
import { createFetchSchedule } from '../core/fetch-schedule.js'
import { createBackends } from './vcs/index.js'
import type { BackendRegistry, VcsBackend, VcsCapabilities } from './vcs/index.js'
import { CONCURRENCY, TaskPool } from '../core/concurrency.js'
import { unsupportedOverview } from './git/overview.js'
import type { GitOverviewWorktrees, OverviewRepository } from './git/overview.js'
import { WORKING_TREE_NODE } from '../core/nodes.js'
import { createAvatars } from './avatars.js'
import { isFullSha, repositoryName, sameRepoPath, validateRelPath } from './paths.js'
import {
  discoverRepositories, previewRepositoryConfig,
  repositoryConfig as readRepositoryConfig, resolveSessionRepository,
  saveBatchScope as persistBatchScope, saveRepositoryConfig as persistRepositoryConfig,
} from './repositories.js'
import { groupRepositories } from './repository-grouping.js'
import {
  logPage, readInteger, readNonNegativeInteger, treeTarget,
  treeVersion, validateWorktreeSelection,
} from './request-parsers.js'
import { createGitRouteHandlers } from './handlers-git.js'
import { createOperationRouteHandlers } from './handlers-operations.js'
import { HANDLER_POLICIES } from './routes.js'
import type { DiffScope } from '../core/protocol.js'
import { CONTENT_SCOPES } from './content.js'
import { CONTENT_QUERY_MIN } from '../core/content-search.js'
import { isLineEnding } from '../core/edit.js'
import { parseFileAction } from '../core/files.js'
import { runFileAction } from './file-ops.js'
import { readEditableFile, writeEditableFile } from './edit.js'
import type { EditPlace } from './worktree-place.js'
import type { ContentScope } from './content.js'
import { SEARCH_QUERY_MAX } from '../core/tree.js'
import { stageHistoryError } from './git/index-transaction.js'
import { EMPTY_STAGE_HISTORY } from './git/stage-history.js'
import { attributeTurnChanges, type TurnAttribution } from './turn-repositories.js'
import { createReadFlight } from '../core/read-flight.js'
import { createWatchHub, watchClientId } from './watch.js'
import type { WatchHub, WriteFinish } from './watch.js'
import { HISTORY, REFS, WORKING } from './watch-repository.js'
import { readJjPointerTarget } from './jj/worktrees.js'
import { createGitView, rejectGitView } from './git/view.js'

const DIFF_SCOPES = new Set<DiffScope>(['staged', 'unstaged', 'untracked', 'commit', 'stash', 'stash-untracked'])

/** One route handler: one authenticated request in, one JSON response out. */
export type RouteHandler = (request: Request) => Promise<Response>

/** The route handlers one Host context serves, keyed by route. */
export interface VcsRouteHandlers {
  repositories: RouteHandler
  repositoryConfig: RouteHandler
  repositoryPreview: RouteHandler
  repositoryScan: RouteHandler
  saveRepositoryConfig: RouteHandler
  saveBatchScope: RouteHandler
  overview: RouteHandler
  activity: RouteHandler
  watch: RouteHandler
  status: RouteHandler
  untracked: RouteHandler
  diff: RouteHandler
  file: RouteHandler
  editFile: RouteHandler
  saveFile: RouteHandler
  organizeFiles: RouteHandler
  tree: RouteHandler
  treeSearch: RouteHandler
  contentSearch: RouteHandler
  compare: RouteHandler
  log: RouteHandler
  operations: RouteHandler
  operationDetail: RouteHandler
  recovery: RouteHandler
  commit: RouteHandler
  avatar: RouteHandler
  stash: RouteHandler
  stashCheck: RouteHandler
  stashOp: RouteHandler
  turn: RouteHandler
  fetch: RouteHandler
  sync: RouteHandler
  branches: RouteHandler
  refs: RouteHandler
  remoteTags: RouteHandler
  remotes: RouteHandler
  switchBranch: RouteHandler
  branchOp: RouteHandler
  tagOp: RouteHandler
  commitOp: RouteHandler
  changeImpact: RouteHandler
  changeOp: RouteHandler
  snapshotImpact: RouteHandler
  recordSnapshot: RouteHandler
  nameImpact: RouteHandler
  nameOp: RouteHandler
  revisionImpact: RouteHandler
  revisionOp: RouteHandler
  worktreeOp: RouteHandler
  stage: RouteHandler
  stageHistory: RouteHandler
}

/** The shared state the Host hands the routes. */
export interface CreateHandlersOptions {
  /** Backend instances by VCS id. */
  backends?: BackendRegistry
  /** The refresh-signal hub. */
  watchHub?: WatchHub
  /** Plugin lifetime for in-flight writes independently of the browser. */
  signal?: AbortSignal
}

/** The host scope one request addresses. */
export interface RequestScope {
  scopeId: string
  cwd: string
  kind?: 'session' | 'workspace'
}

/** One selected repository, with the backend that reads it. */
export interface RepositoryTarget {
  root: string
  name: string
  vcs: string
  backend: VcsBackend
}

/** One selected repository plus the capabilities the answer reports. */
interface BrowseTarget extends RepositoryTarget {
  capabilities: VcsCapabilities
  preview: boolean
}

/** One selected worktree's path and head, as the log route answers. */
interface WorktreeHead {
  path: string
  head: string | null
}

/** One parsed write request. */
export interface WriteRequest {
  body: Record<string, unknown>
  query: URLSearchParams
  origin: string | undefined
}

/** One write's refresh bookkeeping. */
export interface RunWriteOptions {
  /** Fail with the staging-history lock instead of the general busy error. */
  stageHistory?: boolean
  /** Wrap the write in the backend's history recording. */
  considerHistory?: boolean
  /** Changed view domains reported to watching panels. */
  domains?: readonly string[]
  /** Canonical owning store for a lifecycle request that already resolved it. */
  common?: string
  /** Override the usual success rule for partial writes and verified no-ops. */
  changed?: (succeeded: boolean) => boolean
}

/** Shared helpers passed to extracted handler groups. */
export interface HandlerContext {
  ctx: AtelierHost
  fetchSchedule: ReturnType<typeof createFetchSchedule>
  watchHub: WatchHub
  lifetime: AbortSignal | undefined
  requireScope(query: URLSearchParams): Promise<RequestScope>
  requireRepository(query: URLSearchParams, signal: AbortSignal): Promise<RepositoryTarget>
  requireRepositoryMatch(cwd: string, path: string, signal: AbortSignal): Promise<{ path: string; vcs: string | undefined }>
  repositoryTarget(match: { path: string; vcs: string | undefined }): RepositoryTarget
  writeTarget(repo: RepositoryTarget, signal: AbortSignal, common?: string): Promise<{ store: string | null; keys: string[] }>
  runWrite(repo: RepositoryTarget, request: Request, run: (store: string | null) => Promise<unknown>, options?: RunWriteOptions): Promise<Response>
  readWrite(request: Request, label: string, allowLifecycleTarget?: boolean): Promise<WriteRequest>
  invalidateDiscovery(cwd: string, signal: AbortSignal): Promise<string | null>
}

/** Build the route handlers bound to one host context. */
export function createHandlers(ctx: AtelierHost, {
  backends = createBackends(ctx), watchHub = createWatchHub(ctx), signal: lifetime,
}: CreateHandlersOptions = {}): VcsRouteHandlers {
  /**
   * Resolve the session a request addresses to its working directory.
   * The client sends a session identity rather than a path, so the browser
   * cannot aim this plugin at an arbitrary directory.
   */
  async function requireScope(query: URLSearchParams): Promise<RequestScope> {
    const scopeId = query.get('scopeId')
    if (scopeId === null || scopeId === '') throw badRequest('scopeId is required.')
    const scope = ctx.scopes.get(scopeId)
    if (scope === undefined) {
      throw new VcsError('no-session', 'This session is no longer available.')
    }
    const cwd = scope.cwd
    if (typeof cwd !== 'string' || cwd === '') {
      throw new VcsError('no-cwd', 'This session has no working directory.')
    }
    return { scopeId, cwd, kind: scope.kind }
  }

  /**
   * Resolve the request's repository query against what discovery offers,
   * never against the string alone.
   */
  async function requireRepository(query: URLSearchParams, signal: AbortSignal): Promise<RepositoryTarget> {
    const { cwd } = await requireScope(query)
    const repoQuery = query.get('repo')
    if (repoQuery === null || repoQuery === '') throw badRequest('repo is required.')
    return repositoryTarget(await requireRepositoryMatch(cwd, repoQuery, signal))
  }

  function repositoryTarget(match: { path: string, vcs: string | undefined }): RepositoryTarget {
    const vcs = match.vcs
    if (vcs === undefined) {
      throw new VcsError('internal', 'This repository uses an unsupported version control backend.')
    }
    const backend = backends.get(vcs)
    if (backend === undefined) {
      throw new VcsError('internal', 'This repository uses an unsupported version control backend.')
    }
    return { root: match.path, name: repositoryName(match.path), vcs, backend }
  }

  async function requireRepositoryMatch(cwd: string, path: string, signal: AbortSignal) {
    const match = await resolveSessionRepository(ctx, cwd, path, signal)
    if (match === undefined) throw new VcsError('not-a-repo', 'The requested repository is not available in this scope.')
    return match
  }

  /** Content reads can target a verified sibling of the allowed repository. */
  async function requireBrowseTarget(query: URLSearchParams, signal: AbortSignal): Promise<BrowseTarget> {
    const repo = await requireRepository(query, signal)
    const path = query.get('worktree')
    if (path === null) return { ...repo, capabilities: repo.backend.capabilities, preview: false }
    if (query.getAll('worktree').length !== 1) throw badRequest('Select one worktree for this request.')
    if (isAbsolute(path) && !sameRepoPath(path, repo.root) && typeof repo.backend.worktrees === 'function') {
      for await (const worktree of repo.backend.worktrees(repo.root, signal, { paths: [path] })) {
        return {
          ...repo,
          root: worktree.path,
          name: worktree.name ?? repositoryName(worktree.path),
          capabilities: repo.backend.worktreeCapabilities,
          preview: true,
        }
      }
    }
    throw new VcsError('not-a-repo', 'That worktree is not available from the selected repository.')
  }

  async function runFindRepositories(cwd: string, signal: AbortSignal) {
    let topEntries: readonly WorkspaceFsDirEntry[] | undefined
    try {
      topEntries = await ctx.fs.listDir(await requireCwdTarget(ctx.fs, cwd, signal), signal)
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error
    }
    const found = await discoverRepositories(ctx, cwd, signal, topEntries)
    const { gitWorktrees, ...grouped } = await groupRepositories(ctx, backends, found.repositories, signal)
    return {
      listing: { ...found, ...grouped },
      gitWorktrees,
      topEntries,
    }
  }

  // Concurrent panel mounts (repositories, overview, activity, turn banners)
  // share one in-flight discovery pass per canonical working directory.
  const discoveryFlight = createReadFlight<Awaited<ReturnType<typeof runFindRepositories>>>()

  async function findRepositoriesWithEntries(cwd: string, signal: AbortSignal) {
    const canonical = await canonicalDirectory(ctx, cwd, signal).catch(error => {
      if (signal.aborted || isAbortError(error)) throw error
      return null
    })
    return discoveryFlight.read(canonical ?? cwd, inner => runFindRepositories(cwd, inner), signal)
  }

  async function findRepositories(cwd: string, signal: AbortSignal) {
    return (await findRepositoriesWithEntries(cwd, signal)).listing
  }

  async function invalidateDiscovery(cwd: string, signal: AbortSignal): Promise<string | null> {
    discoveryFlight.invalidate(cwd)
    const canonical = await canonicalDirectory(ctx, cwd, signal).catch(() => null)
    if (canonical !== null && canonical !== cwd) discoveryFlight.invalidate(canonical)
    return canonical
  }

  /** Handle `GET /api/vcs.repositories`. */
  async function repositories(request: Request): Promise<Response> {
    const { signal } = request
    const { cwd } = await requireScope(new URL(request.url).searchParams)
    const { listing, topEntries } = await findRepositoriesWithEntries(cwd, signal)
    const hint = await probeUnlistedHint(ctx.fs, listing.cwd, signal, {
      topEntries,
      listedRoots: listing.repositories.map(repo => repo.path),
      listedCommons: listing.repositories.flatMap(repo => (repo.commonDir ? [repo.commonDir] : [])),
    }).catch(error => {
      if (signal.aborted || isAbortError(error)) throw error
      return { directories: [] }
    })
    return json({ ...listing, unlistedHint: hint.directories, avatars: avatars !== null })
  }

  /** Handle `GET /api/vcs.activity` without taking a write lock or snapshot. */
  async function activity(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const rawUntil = query.get('until')
    const until = rawUntil === null ? null : readNonNegativeInteger(rawUntil)
    if (until === undefined || query.getAll('until').length > 1) {
      throw badRequest('until must be a non-negative safe integer.')
    }
    const limit = readInteger(query.get('limit'), ACTIVITY_PAGE_SIZE)
    if (limit === undefined || limit < 1 || limit > ACTIVITY_PAGE_MAX || query.getAll('limit').length > 1) {
      throw badRequest(`limit must be an integer from 1 to ${ACTIVITY_PAGE_MAX}.`)
    }
    const { signal } = request
    const { cwd } = await requireScope(query)
    signal.throwIfAborted()
    const { repositories } = await findRepositories(cwd, signal)
    const results = await mapLimited(repositories, CONCURRENCY.repositories, async (item): Promise<{ repo: string; page: ActivityRepositoryAnswer } | ActivityFailure> => {
      signal.throwIfAborted()
      const repo = item.path
      try {
        const match = await requireRepositoryMatch(cwd, repo, signal)
        if (match.vcs !== item.vcs) throw new VcsError('not-a-repo', 'The repository has changed.')
        const backend = match.vcs === undefined ? undefined : backends.get(match.vcs)
        if (typeof backend?.activity !== 'function') return { repo, error: { code: 'unsupported' } }
        await backend.require(signal)
        const heads = [...new Set((item.worktrees ?? []).map(tree => tree.head).filter(isFullSha))]
        return { repo, page: await backend.activity(match.path, { until, limit, heads }, signal) }
      } catch (error) {
        if (signal.aborted || isAbortError(error)) throw error
        if (!(error instanceof VcsError)) warn(errorMessage(error))
        return { repo, error: { code: error instanceof VcsError ? error.code : 'internal' } }
      }
    })
    signal.throwIfAborted()
    return json(mergeActivity(results, limit))
  }

  async function repositoryConfig(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { cwd } = await requireScope(query)
    return json(await readRepositoryConfig(ctx, cwd, request.signal))
  }

  async function repositoryPreview(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { cwd } = await requireScope(query)
    return json(await previewRepositoryConfig(ctx, cwd, query.get('kind'), query.get('path'), request.signal))
  }

  /** Handle `GET /api/vcs.repository-scan` with pure-FS discovery only, without spawning git/jj or reading summaries. */
  async function repositoryScan(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { signal } = request
    signal.throwIfAborted()
    if (query.getAll('scopeId').length > 1) throw badRequest('Request one session.')
    const { cwd: scopeCwd } = await requireScope(query)
    const cwd = await canonicalDirectory(ctx, scopeCwd, signal)
    if (cwd === null) throw new VcsError('no-cwd', 'The session working directory is not available.')

    const { repositories } = await findRepositories(cwd, signal)
    const roots: string[] = []
    const commons: string[] = []
    for (const repo of repositories) {
      roots.push(repo.path)
      if (repo.commonDir !== undefined && !commons.includes(repo.commonDir)) {
        commons.push(repo.commonDir)
      }
      for (const tree of repo.worktrees ?? []) {
        if (!roots.includes(tree.path)) roots.push(tree.path)
      }
    }
    signal.throwIfAborted()
    const found = await scanUnlistedRepositories(ctx.fs, cwd, { roots, commons }, signal)
    signal.throwIfAborted()
    return json(found)
  }

  async function saveRepositoryConfig(request: Request): Promise<Response> {
    const { body, query, origin } = await readWrite(request, 'Repository configuration')
    const { scopeId, cwd } = await requireScope(query)
    if (Object.hasOwn(body, 'backends') || Object.hasOwn(body, 'migrate')) {
      throw new VcsError('repository-config-invalid', 'Backend preferences are no longer accepted.')
    }
    const result = await persistRepositoryConfig(ctx, cwd, scopeId, {
      revision: body.revision,
      scanDirectories: body.scanDirectories,
      repositories: body.repositories,
      repositoryLimit: body.repositoryLimit,
      batchConcurrency: body.batchConcurrency,
    }, request.signal)
    const canonical = await invalidateDiscovery(cwd, request.signal)
    watchHub.repositoryConfigChanged(scopeId, origin, canonical ?? cwd)
    return json(result)
  }

  async function saveBatchScope(request: Request): Promise<Response> {
    const { body, query, origin } = await readWrite(request, 'Batch scope')
    const { scopeId, cwd } = await requireScope(query)
    const result = await persistBatchScope(ctx, cwd, scopeId, {
      revision: body.revision,
      batchScope: body.batchScope,
    }, request.signal)
    const canonical = await invalidateDiscovery(cwd, request.signal)
    watchHub.repositoryConfigChanged(scopeId, origin, canonical ?? cwd)
    return json(result)
  }

  /**
   * Handle `GET /api/vcs.overview`: one NDJSON line per repository, in the order
   * the reads finish, so the first answers draw before the slowest one. With
   * `repo`, only that discovered repository is read; without it, every
   * discovered repository is read.
   */
  async function overview(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { cwd: scopeCwd } = await requireScope(query)
    const requested = query.getAll('repo')
    if (requested.length > 1) throw badRequest('Request one repository or every repository.')
    const cwd = await canonicalDirectory(ctx, scopeCwd, request.signal)
    if (cwd === null) throw new VcsError('no-cwd', 'The session working directory is not available.')
    let targets: Array<{ path: string, vcs: string, gitWorktrees?: GitOverviewWorktrees }>
    if (requested.length === 1) {
      const repo = await requireRepository(query, request.signal)
      await repo.backend.require(request.signal)
      targets = [{ path: repo.root, vcs: repo.vcs }]
    } else {
      const { listing, gitWorktrees } = await findRepositoriesWithEntries(scopeCwd, request.signal)
      targets = listing.repositories.flatMap(({ path, vcs }) => vcs === undefined ? [] : [{ path, vcs, gitWorktrees: gitWorktrees.get(path) }])
    }
    const reading = new AbortController()
    const signal = AbortSignal.any([request.signal, reading.signal])
    const statusLimiter = new TaskPool(CONCURRENCY.overviewStatus)
    const encoder = new TextEncoder()

    const readOne = async ({ path, vcs, gitWorktrees }: typeof targets[number]): Promise<Record<string, unknown>> => {
      const registered = true
      const backend = backends.get(vcs)
      if (typeof backend?.overview !== 'function') return { type: 'repository', repository: unsupportedOverview(path, vcs, registered) }
      try {
        await backend.require(signal)
        const repository: OverviewRepository = await backend.overview(path, {
          registered, statusLimiter, signal, gitWorktrees, gitDirty: watchHub.gitDirty, fresh: query.get('fresh') === '1',
        })
        return { type: 'repository', repository }
      } catch (error) {
        if (signal.aborted) throw error
        const code = error instanceof VcsError ? error.code : 'internal'
        if (!(error instanceof VcsError)) warn(errorMessage(error))
        return { type: 'error', path, vcs, registered, error: { code, message: error instanceof VcsError ? error.message : 'The repository could not be read.' } }
      }
    }

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (line: Record<string, unknown>) => {
          if (!signal.aborted) controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`))
        }
        const run = async () => {
          send({ type: 'scope', cwd, repositories: targets.length })
          await mapLimited(targets, CONCURRENCY.repositories, async target => {
            signal.throwIfAborted()
            send(await readOne(target))
          })
          send({ type: 'done' })
        }
        run().then(() => {
          if (!signal.aborted) controller.close()
        }, error => {
          if (signal.aborted) return
          warn(errorMessage(error))
          send({ type: 'done', failed: true })
          controller.close()
        })
      },
      cancel() { reading.abort() },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' } })
  }

  /** Handle `GET /api/vcs.watch` with the same repository and worktree validation as reads. */
  async function watch(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const signal = AbortSignal.any([request.signal, watchHub.signal])
    const { scopeId, cwd: scopeCwd } = await requireScope(query)
    const cwd = await canonicalDirectory(ctx, scopeCwd, signal)
    if (cwd === null) throw new VcsError('no-cwd', 'The session working directory is not available.')
    const repo = query.has('repo') ? await requireRepository(query, signal) : null
    const paths = query.getAll('worktree')
    validateWorktreeSelection(paths)
    if (repo === null && paths.length > 0) throw badRequest('A worktree selection requires a repository.')
    let roots: string[] = []
    let common: string | null = null
    if (repo !== null) {
      await repo.backend.require(signal)
      const siblings = paths.filter(path => !sameRepoPath(path, repo.root))
      const selected = await requireWorktrees(repo, siblings, signal)
      roots = selected.map(tree => tree.path)
      if (paths.length === 0 || paths.some(path => sameRepoPath(path, repo.root))) roots.unshift(repo.root)
      const path = await repo.backend.commonDir?.(repo.root, signal)
      if (path != null) common = await canonicalDirectory(ctx, path, signal)
    }
    return watchHub.open({
      scopeId, cwd, repo, roots, common,
      client: watchClientId(query.get('client')), request,
    })
  }

  /** Handle `GET /api/vcs.status`. */
  async function status(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    await repo.backend.require(request.signal)
    const readStatus = (signal: AbortSignal) => repo.backend.status(repo.root, signal, { snapshot: query.get('readOnly') !== '1', checkout: true })
    const fresh = query.get('fresh') === '1'
    if (fresh && repo.vcs === 'git') watchHub.gitStatus.invalidate(repo.root)
    const answer = repo.vcs === 'git' && !fresh
      ? await watchHub.gitStatus.read(repo.root, readStatus, request.signal)
      : await readStatus(request.signal)
    return json({
      ...answer,
      stageHistory: repo.preview ? EMPTY_STAGE_HISTORY : repo.backend.stageHistoryTips?.(repo.root) ?? EMPTY_STAGE_HISTORY,
      repo: { path: repo.root, name: repo.name },
      vcs: repo.vcs,
      capabilities: repo.capabilities,
      defaultNode: repo.preview && repo.capabilities.workingCopy === 'row' ? WORKING_TREE_NODE : answer.defaultNode,
    })
  }

  /** Handle `GET /api/vcs.untracked`. */
  async function untracked(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    if (repo.capabilities.untracked !== true || typeof repo.backend.untracked !== 'function') {
      throw badRequest('This repository has no untracked directories to expand.')
    }
    await repo.backend.require(request.signal)
    const answer = await repo.backend.untracked(repo.root, query.get('path'), request.signal)
    return json(answer)
  }

  /** Handle `GET /api/vcs.diff`. */
  async function diff(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    await repo.backend.require(request.signal)

    const scope = query.get('scope')
    if (scope === null || scope === '') throw badRequest('scope is required.')
    if (!DIFF_SCOPES.has(scope as DiffScope)) {
      throw badRequest(
        repo.vcs === 'jujutsu'
          ? 'scope is commit for Jujutsu.'
          : 'scope is unstaged, staged, untracked, commit, stash, or stash-untracked.',
      )
    }
    const diffScope = scope as DiffScope
    if ((diffScope === 'stash' || diffScope === 'stash-untracked') && !repo.capabilities.stashOps) {
      throw badRequest('This repository has no stash detail.')
    }
    const rel = validateRelPath(query.get('path'))
    if (rel === undefined) throw badRequest('path must be a repository-relative file path.')
    const rawOldPath = query.get('oldPath')
    const oldPath = rawOldPath === null ? null : validateRelPath(rawOldPath)
    if (rawOldPath !== null && oldPath === undefined) {
      throw badRequest('oldPath must be a repository-relative file path.')
    }

    const answer = await repo.backend.diff(repo.root, {
      scope: diffScope,
      path: rel,
      oldPath: oldPath ?? undefined,
      rev: query.get('rev'),
      readOnly: repo.preview,
    }, request.signal)
    return json(answer)
  }

  /** Handle `GET /api/vcs.file`. */
  async function file(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    if (repo.capabilities.contentRead !== true || typeof repo.backend.file !== 'function') {
      throw badRequest('This repository cannot read file contents.')
    }
    await repo.backend.require(request.signal)

    const scope = query.get('scope')
    if (scope === null || !CONTENT_SCOPES.has(scope)) {
      throw badRequest('scope is worktree, index, commit, stash, or stash-untracked.')
    }
    if ((scope === 'stash' || scope === 'stash-untracked') && !repo.capabilities.stashOps) {
      throw badRequest('This repository has no stash detail.')
    }
    const path = validateRelPath(query.get('path'))
    if (path === undefined) throw badRequest('path must be a repository-relative file path.')

    const answer = await repo.backend.file(repo.root, {
      scope: scope as ContentScope,
      path,
      rev: query.get('rev'),
    }, request.signal)
    return json(answer)
  }

  /** Resolve the checkout an edit runs in: a scope's own repository entry, never a sibling worktree. */
  async function requireEditPlace(query: URLSearchParams, signal: AbortSignal): Promise<{ repo: RepositoryTarget, place: EditPlace }> {
    if (query.has('worktree')) throw new VcsError('forbidden', 'Worktree previews are read-only.')
    const { scopeId, cwd } = await requireScope(query)
    const repo = await requireRepository(query, signal)
    if (repo.backend.capabilities.fileEdit !== true) throw badRequest('This repository has no files to edit here.')
    await repo.backend.require(signal)
    return { repo, place: { scopeId, cwd, root: repo.root } }
  }

  /** Handle `GET /api/vcs.edit`. */
  async function editFile(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const path = validateRelPath(query.get('path'))
    if (path === undefined) throw badRequest('path must be a repository-relative file path.')
    const { repo, place } = await requireEditPlace(query, request.signal)
    await repo.backend.requireEditable?.(repo.root, path, request.signal)
    return json(await readEditableFile(ctx, place, path, request.signal))
  }

  /** What a write to working-tree files changes: an edit of a working-copy commit moves that commit as well. */
  function editDomains(repo: RepositoryTarget) {
    return repo.backend.capabilities.workingCopy === 'commit' ? REFS : [WORKING]
  }

  /** Handle `POST /api/vcs.edit`. The write leaves the index alone. */
  async function saveFile(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'File editing')
    const { text, lineEnding, version } = body
    const path = validateRelPath(body.path)
    if (path === undefined) throw badRequest('path must be a repository-relative file path.')
    if (typeof text !== 'string' || /[\0\r]/u.test(text)) throw badRequest('text must be text with line feeds.')
    if (!isLineEnding(lineEnding)) throw badRequest('lineEnding is lf or crlf.')
    if (typeof version !== 'string' || version === '') throw badRequest('version must name the content that was opened.')
    const { repo, place } = await requireEditPlace(query, request.signal)
    return runWrite(repo, request, async () => {
      await repo.backend.requireEditable?.(repo.root, path, request.signal)
      return writeEditableFile(ctx, place, { path, text, lineEnding, version }, request.signal)
    }, { domains: editDomains(repo) })
  }

  /** Handle `POST /api/vcs.files`: create, move, delete, or take one of them back. The index stays as it is. */
  async function organizeFiles(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Organizing files')
    const action = parseFileAction(body, validateRelPath)
    if (action === undefined) throw badRequest('The request must name repository-relative files and one action on them.')
    const { repo, place } = await requireEditPlace(query, request.signal)
    const { fileFacts, metadataDir } = repo.backend
    if (fileFacts === undefined || metadataDir === undefined) throw badRequest('This repository has no files to organize here.')
    const backend = { fileFacts: fileFacts.bind(repo.backend), metadataDir: metadataDir.bind(repo.backend) }
    const context = await writeContext(place, repo, request.signal)
    return runWrite(repo, request, async store => {
      if (repo.vcs === 'jujutsu') {
        const fresh = await requireEditPlace(query, request.signal)
        if (!store || fresh.repo.backend !== repo.backend || (await writeTarget(fresh.repo, request.signal)).store !== store
          || context !== await writeContext(fresh.place, fresh.repo, request.signal)) {
          throw new VcsError('worktree-stale', 'The workspace has changed.')
        }
      }
      return runFileAction(ctx, place, backend, action, request.signal)
    }, { domains: editDomains(repo) })
  }

  /** Handle `GET /api/vcs.compare`: one file between the `base` version and the `scope` version. */
  async function compare(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    if (repo.capabilities.browse !== true || typeof repo.backend.compare !== 'function') {
      throw badRequest('This repository cannot compare its versions.')
    }
    const path = validateRelPath(query.get('path'))
    if (path === undefined) throw badRequest('path must be a repository-relative file path.')
    const base = treeVersion(query, repo, { scope: 'baseScope', rev: 'baseRev' })
    const version = treeVersion(query, repo)
    // One request reads one working tree; it is never compared with itself.
    if (base.scope === 'worktree' && version.scope === 'worktree') {
      throw badRequest('Compare a working tree with a commit or a stash.')
    }
    await repo.backend.require(request.signal)
    return json(await repo.backend.compare(repo.root, path, base, version, request.signal))
  }

  /** Handle `GET /api/vcs.tree`. */
  async function tree(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    if (repo.capabilities.browse !== true || typeof repo.backend.tree !== 'function') {
      throw badRequest('This repository cannot list its files.')
    }
    await repo.backend.require(request.signal)
    const target = { ...treeTarget(query, repo, query.get('path') ?? ''), ignored: query.get('ignored') === '1' && repo.capabilities.ignoredFiles }
    return json(await repo.backend.tree(repo.root, target, request.signal))
  }

  /** Handle `GET /api/vcs.tree-search`. */
  async function treeSearch(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    if (repo.capabilities.browse !== true || typeof repo.backend.treeSearch !== 'function') {
      throw badRequest('This repository cannot list its files.')
    }
    const text = query.get('query') ?? ''
    if (text.trim() === '' || text.length > SEARCH_QUERY_MAX) {
      throw badRequest(`query must have 1–${SEARCH_QUERY_MAX} characters.`)
    }
    await repo.backend.require(request.signal)
    const target = treeTarget(query, repo, '')
    return json(await repo.backend.treeSearch(repo.root, target, text, request.signal))
  }

  /** Handle `GET /api/vcs.content-search`. */
  async function contentSearch(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    if (repo.capabilities.browse !== true || typeof repo.backend.contentSearch !== 'function') {
      throw badRequest('This repository cannot search its files.')
    }
    const text = query.get('query') ?? ''
    if (text.trim().length < CONTENT_QUERY_MIN || text.length > SEARCH_QUERY_MAX || /[\0\r\n]/u.test(text)) {
      throw badRequest(`query must be one line of ${CONTENT_QUERY_MIN}–${SEARCH_QUERY_MAX} characters.`)
    }
    await repo.backend.require(request.signal)
    return json(await repo.backend.contentSearch(repo.root, treeVersion(query, repo), text, request.signal))
  }

  async function operations(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const input = operationQuery(query)
    const { backend, root } = await requireBrowseTarget(query, request.signal)
    if (!backend.operations) throw badRequest('Operation history is unavailable.')
    await backend.require(request.signal)
    return json(await backend.operations(root, input, request.signal))
  }

  async function operationDetail(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { backend, root, capabilities } = await requireBrowseTarget(query, request.signal)
    if (!backend.operationDetail) throw badRequest('Operation history is unavailable.')
    const input = operationView(query, capabilities.operationHistory)
    await backend.require(request.signal)
    return json(await backend.operationDetail(root, input, request.signal))
  }

  /** Handle `GET /api/vcs.log`. */
  async function log(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireRepository(query, request.signal)
    await repo.backend.require(request.signal)
    const { ref, limit, skip } = logPage(query, repo.backend.capabilities)
    const paths = query.getAll('worktree')
    if (paths.length === 0) return json(await repo.backend.log(repo.root, { ref, limit, skip }, request.signal))
    validateWorktreeSelection(paths)
    const operation = await repo.backend.currentOperation?.(repo.root, request.signal)
    const worktreeHeads = await requireWorktrees(repo, paths, request.signal, operation)
    const heads = worktreeHeads.flatMap(tree => tree.head === null ? [] : [tree.head])
    const page = await repo.backend.log(repo.root, { ref, limit, skip, heads, operation }, request.signal)
    return json({ ...page, worktreeHeads })
  }

  async function requireWorktrees(repo: RepositoryTarget, paths: string[], signal: AbortSignal, operation?: string): Promise<WorktreeHead[]> {
    if (paths.length === 0) return []
    if (typeof repo.backend.worktrees !== 'function') throw badRequest('This repository has no worktree selection.')
    const remaining = [...paths]
    const worktreeHeads: WorktreeHead[] = []
    for await (const tree of repo.backend.worktrees(repo.root, signal, { paths, operation })) {
      const index = remaining.findIndex(path => sameRepoPath(path, tree.path))
      if (index < 0) continue
      remaining.splice(index, 1)
      worktreeHeads.push({ path: tree.path, head: tree.head })
      if (remaining.length === 0) break
    }
    if (remaining.length > 0) throw new VcsError('not-a-repo', 'The worktree selection is no longer available from this repository.')
    return worktreeHeads
  }

  /** Handle `GET /api/vcs.commit`. */
  async function commit(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireBrowseTarget(query, request.signal)
    await repo.backend.require(request.signal)

    const answer = await repo.backend.commit(repo.root, query.get('sha'), request.signal)
    return json(answer)
  }

  const avatars = ctx.web === undefined ? null : createAvatars(ctx.web, { signal: lifetime, warn })

  /** Handle `GET /api/vcs.avatar`: the picture of one commit's author, which only a panel whose reader allowed it asks for. */
  async function avatar(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { backend, root } = await requireRepository(query, request.signal)
    if (avatars === null || backend.authorEmail === undefined || backend.authorOrigin === undefined) {
      throw badRequest('Author pictures are not available here.')
    }
    const sha = query.get('sha')
    if (!isFullSha(sha)) throw badRequest('sha must be a full commit id.')
    await backend.require(request.signal)
    const email = await backend.authorEmail(root, sha, request.signal)
    return json(await avatars.read({ email, origin: signal => backend.authorOrigin!(root, email, signal) }))
  }

  const fetchSchedule = createFetchSchedule()

  async function writeTarget(repo: RepositoryTarget, signal: AbortSignal, common?: string) {
    const commonDir = common ?? await repo.backend.commonDir(repo.root, signal)
    const store = commonDir === null ? null : await canonicalDirectory(ctx, commonDir, signal)
    const keys = store === null ? [repo.root] : [repo.root, store]
    // Standard colocated stores have different metadata paths, but own the
    // same primary checkout. Other stores still synchronize by exact identity.
    if (store !== null && repo.vcs === 'git' && basename(store) === '.git') keys.push(dirname(store))
    if (store !== null && repo.vcs === 'jujutsu') {
      if (basename(store) === 'repo' && basename(dirname(store)) === '.jj') keys.push(dirname(dirname(store)))
      const gitTarget = await readJjPointerTarget(ctx, join(store, 'store'), 'git_target', signal)
      if (gitTarget !== null) {
        keys.push(gitTarget)
        if (basename(gitTarget) === '.git') keys.push(dirname(gitTarget))
      }
    }
    return { store, keys: [...new Set(keys)] }
  }

  /** Run one write under the repository's single-flight lock. */
  async function runWrite(
    repo: RepositoryTarget,
    request: Request,
    run: (store: string | null) => Promise<unknown>,
    { stageHistory = false, considerHistory = false, domains = [WORKING], common, changed }: RunWriteOptions = {},
  ): Promise<Response> {
    const { store, keys } = await writeTarget(repo, request.signal, common)
    const lock = fetchSchedule.beginWrite(keys)
    if (lock === undefined) {
      if (stageHistory) throw stageHistoryError('busy')
      throw new VcsError('busy', 'Another write is already running for this repository.')
    }
    let finish: WriteFinish | undefined
    let succeeded = false
    try {
      await lock.ready
      request.signal.throwIfAborted()
      // Detached recovery previews share the lock but must not consume external watch events.
      if (domains.length) finish = await watchHub.beginWrite(repo, request.signal, domains.includes(HISTORY))
      const result = considerHistory && typeof repo.backend.aroundHistoryWrite === 'function'
        ? await repo.backend.aroundHistoryWrite(repo.root, request.signal, () => run(store))
        : await run(store)
      succeeded = true
      return json(result)
    } finally {
      lock.release()
      // A partially successful write must invalidate the initiator too.
      const notify = changed?.(succeeded) ?? succeeded
      finish?.(notify ? domains : undefined, succeeded ? watchClientId(request.headers.get('X-VCS-Client')) : undefined)
    }
  }

  /**
   * Read the JSON body of a write route and resolve its session and repository
   * fields into a query.
   *
   * The body is JSON, which a cross-site form cannot send without a CORS
   * preflight, and a browser-declared cross-site request is refused outright.
   * Only the scope's authorized repository entries can be written to.
   */
  async function readWrite(request: Request, label: string, allowLifecycleTarget = false): Promise<WriteRequest> {
    if (request.method !== 'POST') throw badRequest(`${label} is a POST request.`)
    const site = request.headers.get('sec-fetch-site')
    if (site !== null && site !== 'same-origin' && site !== 'none') {
      throw new VcsError('forbidden', `${label} only accepts requests from this app.`)
    }
    if (!/^application\/json(?:\s*;|$)/iu.test(request.headers.get('content-type') ?? '')) {
      throw badRequest(`${label} expects a JSON body.`)
    }
    let body: unknown
    try {
      body = await request.json()
    } catch {
      throw badRequest('The request body is not valid JSON.')
    }
    if (!isRecord(body)) {
      throw badRequest('The request body must be an object.')
    }
    if (Object.hasOwn(body, 'view') || Object.hasOwn(body, 'viewKey')) throw rejectGitView()
    if ((!allowLifecycleTarget && Object.hasOwn(body, 'worktree')) || new URL(request.url).searchParams.has('worktree')) {
      throw new VcsError('forbidden', 'Worktree previews are read-only.')
    }
    const query = new URLSearchParams()
    for (const key of ['scopeId', 'repo']) {
      const value = body[key]
      if (typeof value === 'string') query.set(key, value)
    }
    return { body, query, origin: watchClientId(request.headers.get('X-VCS-Client')) }
  }

  const handlerContext: HandlerContext = {
    ctx,
    fetchSchedule,
    watchHub,
    lifetime,
    requireScope,
    requireRepository,
    requireRepositoryMatch,
    repositoryTarget,
    writeTarget,
    runWrite,
    readWrite,
    invalidateDiscovery,
  }
  const gitHandlers = createGitRouteHandlers(handlerContext)
  const { writeContext, ...operationHandlers } = createOperationRouteHandlers(handlerContext)

  /** Handle `GET /api/vcs.turn`. */
  async function turn(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { scopeId, cwd } = await requireScope(query)
    const turnNumber = readNonNegativeInteger(query.get('turn'))
    if (turnNumber === undefined || turnNumber < 1) {
      throw badRequest('turn must be a positive integer.')
    }
    const rawSeq = query.get('seq')
    const seq = rawSeq === null ? undefined : readNonNegativeInteger(rawSeq)
    if (rawSeq !== null && seq === undefined) {
      throw badRequest('seq must be a non-negative integer.')
    }

    const recordedHead = await ctx.turns?.head?.(scopeId, turnNumber, request.signal)
    const recordedChanges = seq === undefined ? undefined : ctx.turns?.summary?.(scopeId, seq)
    if (recordedChanges !== undefined && recordedChanges !== null) {
      if (typeof recordedChanges !== 'object') {
        throw new VcsError('internal', 'The turn summary could not be read.')
      }
      if (recordedChanges.turn !== turnNumber) {
        throw badRequest('seq does not belong to turn.')
      }
      if (!Number.isSafeInteger(recordedChanges.total) || recordedChanges.total < 0
        || !Number.isSafeInteger(recordedChanges.added) || recordedChanges.added < 0
        || !Number.isSafeInteger(recordedChanges.deleted) || recordedChanges.deleted < 0) {
        throw new VcsError('internal', 'The turn summary could not be read.')
      }
    }
    if (recordedHead === undefined && (recordedChanges === undefined || recordedChanges === null)) {
      throw notFound('That turn summary is no longer available.')
    }

    let attribution: TurnAttribution = { graphs: [] }
    if (recordedChanges && recordedChanges.total > 0 && Array.isArray(recordedChanges.files) && recordedChanges.files.length > 0) {
      try {
        const listing = await findRepositories(cwd, request.signal)
        // Recorded paths are relative to the canonical directory the turn started in,
        // which a session can have left, or removed, by the time this is read.
        const started = typeof recordedChanges.cwd === 'string' && recordedChanges.cwd !== '' ? recordedChanges.cwd : null
        const base = started === null ? listing.cwd : await canonicalDirectory(ctx, started, request.signal) ?? started
        attribution = await attributeTurnChanges(ctx, base, recordedChanges.files, request.signal, {
          cwd: listing.cwd, repositories: listing.repositories, git: backends.get('git'), warn,
        })
      } catch (error) {
        if (request.signal.aborted || isAbortError(error)) throw error
        warn(`turn graph attribution: ${errorCode(error) ?? 'internal'}`)
      }
    }
    const { graphs, ...groups } = attribution
    const head = graphs.length === 0 || (graphs.length === 1 && graphs[0].path === recordedHead?.root)
      ? recordedHead?.head ?? null : null
    return json({
      turn: turnNumber,
      head,
      changed: recordedChanges?.total ?? null,
      added: recordedChanges?.added ?? null,
      deleted: recordedChanges?.deleted ?? null,
      ...(graphs.length === 0 ? {} : { graphs }),
      ...groups,
    })
  }

  /** Write one diagnostic line to the Host log; a broken logger must not replace the answer. */
  function warn(text: string): void {
    try {
      ctx.logger?.warn?.(text)
    } catch {
      // The answer still goes out.
    }
  }

  /**
   * Turn a thrown route failure into its JSON answer, except for a cancelled
   * request, which keeps its abort so the transport can drop it.
   */
  function wrap(key: keyof VcsRouteHandlers, handler: RouteHandler): RouteHandler {
    const policy = HANDLER_POLICIES[key]
    return async function route(request: Request): Promise<Response> {
      try {
        const query = new URL(request.url).searchParams
        const ownView = 'ownViewParam' in policy && policy.ownViewParam === true
          && query.getAll('view').length === 1 && query.get('view') !== 'git-readonly'
        if (query.has('viewKey') || (query.has('view') && !ownView)) return await gitView(key, request, query)
        return await handler(request)
      } catch (error) {
        if (isAbortError(error) || (policy.lifetime !== 'managed' && request.signal.aborted)) throw error
        if (error instanceof VcsError) {
          if (error.detail !== undefined) warn(`${error.code}: ${error.detail}`)
          return errorResponse(error)
        }
        warn(errorMessage(error))
        return errorResponse(error)
      }
    }
  }

  const gitView = createGitView(ctx, watchHub, requireScope, logPage)
  const raw: VcsRouteHandlers = {
    repositories, repositoryConfig, repositoryPreview, repositoryScan, saveRepositoryConfig,
    saveBatchScope,
    overview, activity, watch, status, untracked, diff, file, editFile, saveFile, organizeFiles, tree, treeSearch, contentSearch, compare, log, commit, avatar,
    turn, operations, operationDetail,
    ...gitHandlers,
    ...operationHandlers,
  }
  return Object.fromEntries(
    (Object.entries(raw) as [keyof VcsRouteHandlers, RouteHandler][]).map(([key, handler]) => [key, wrap(key, handler)]),
  ) as unknown as VcsRouteHandlers
}

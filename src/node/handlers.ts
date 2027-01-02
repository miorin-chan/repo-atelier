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

import { loadRepositoriesConfig, mapLimited, probeUnlistedHint, requireCwdTarget, scanUnlistedRepositories } from '@miorin/workspace-repositories/node'
import type { WorkspaceFsDirEntry } from '@miorin/workspace-repositories/node'

import type { AtelierHost } from './host.js'

import { ACTIVITY_PAGE_MAX, ACTIVITY_PAGE_SIZE, mergeActivity } from '../core/activity.js'
import type { ActivityFailure, ActivityRepositoryAnswer } from '../core/activity.js'
import { CHANGE_DESCRIPTION_BYTES } from '../core/change.js'
import type { ChangeWrite, NameQuery, PublishTarget } from '../core/protocol.js'
import { parseRevisionQuery, parseRevisionWrite } from './revision-request.js'
import { operationQuery, operationView, recoveryRequest } from './operation-request.js'
import { branchRequest, expectedCheckout, isRefName, mergeChoice, refIdentity, refQuery, tagRequest } from './ref-requests.js'
import { canonicalDirectory } from './contain.js'
import { abortError, badRequest, errorCode, errorMessage, errorResponse, isAbortError, isRecord, json, notFound, VcsError } from '../core/errors.js'
import { AUTO_FETCH_TIMEOUT_MS } from './fetch.js'
import { createFetchSchedule } from '../core/fetch-schedule.js'
import type { FetchAnswer } from '../core/fetch-schedule.js'
import type { SyncMode } from './sync.js'
import { createBackends } from './vcs/index.js'
import type { BackendRegistry, VcsBackend, VcsCapabilities } from './vcs/index.js'
import { LOG_PAGE_MAX, LOG_SKIP_MAX } from './log.js'
import { CONCURRENCY, TaskPool } from '../core/concurrency.js'
import { unsupportedOverview } from './overview.js'
import type { GitOverviewWorktrees, OverviewRepository } from './overview.js'
import { WORKING_TREE_NODE } from '../core/nodes.js'
import { createAvatars } from './avatars.js'
import { isFullSha, repositoryName, sameRepoPath, validateRelPath, validateSha } from './paths.js'
import { RESET_MODES } from './ref-utils.js'
import { requireStashSha } from './stash.js'
import { STASH_MESSAGE_MAX } from '../core/stash-types.js'
import type { StashRequest } from '../core/stash-types.js'
import {
  discoverRepositories, findEnclosingRepository, previewRepositoryConfig,
  repositoryConfig as readRepositoryConfig, resolveSessionRepository,
  saveBatchScope as persistBatchScope, saveRepositoryConfig as persistRepositoryConfig,
} from './repositories.js'
import type { DiscoveredRepository } from './repositories.js'
import { DIFF_MAX_LINES } from '../core/diff.js'
import { CONTENT_SCOPES } from './content.js'
import { CONTENT_QUERY_MIN } from '../core/content-search.js'
import { isLineEnding } from '../core/edit.js'
import { parseFileAction } from '../core/files.js'
import { runFileAction } from './file-ops.js'
import { readEditableFile, writeEditableFile } from './edit.js'
import type { EditPlace } from './worktree-place.js'
import type { ContentScope } from './content.js'
import { parseTreeDir, SEARCH_QUERY_MAX, TREE_SCOPES } from '../core/tree.js'
import type { TreeScope, TreeTarget, TreeVersion } from '../core/tree.js'
import { STAGING_FILES_MAX, STAGING_FILES_SCOPES, STAGING_SCOPES, stagingUnsupported } from './staging.js'
import type { StagedLineAddress, StagingFileRequest, StagingFilesScope, StagingScope } from './staging.js'
import { stageHistoryError } from './index-transaction.js'
import { EMPTY_STAGE_HISTORY } from './stage-history.js'
import { attributeTurnChanges, type TurnAttribution } from './turn-repositories.js'
import { createReadFlight } from '../core/read-flight.js'
import { createWatchHub, watchClientId } from './watch.js'
import type { WatchHub, WriteFinish } from './watch.js'
import { HISTORY, REFS, REPOSITORIES, WORKING } from './watch-repository.js'
import { newWorktreePath, worktreeInUse, worktreeSessionDirectories, type RecheckTarget, type WorktreeChange } from './worktree-ops.js'
import { hasGitMarker, readJjPointerTarget } from './jujutsu-worktrees.js'
import { createGitView, rejectGitView } from './git-view.js'
import type { Worktree } from './worktrees.js'

const BRANCH_HISTORY_ACTIONS = new Set(['rename', 'merge', 'rebase', 'checkout-remote', 'merge-remote', 'pull-remote'])

/** Most related worktrees the repository picker shows for one session. */
const WORKTREE_MAX = 50

const SYNC_MODES = new Set<SyncMode>(['sync', 'pull', 'pull-rebase', 'push'])

/** The actions the commit menu can run. */
const COMMIT_ACTIONS = new Set([
  'tag', 'branch', 'checkout', 'cherry-pick', 'revert', 'drop', 'merge', 'rebase', 'reset',
])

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
interface RequestScope {
  scopeId: string
  cwd: string
  kind?: 'session' | 'workspace'
}

/** One selected repository, with the backend that reads it. */
interface RepositoryTarget {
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

/** One discovered repository as the picker answer groups it. */
interface GroupedRepository {
  path: string
  name: string
  enclosing: boolean
  vcs: string | undefined
  availableVcs: string[]
  sources: DiscoveredRepository['sources']
  commonDir?: string
  capabilities: VcsCapabilities | undefined
  worktrees?: Worktree[]
}

/** One selected worktree's path and head, as the log route answers. */
interface WorktreeHead {
  path: string
  head: string | null
}

/** One parsed write request. */
interface WriteRequest {
  body: Record<string, unknown>
  query: URLSearchParams
  origin: string | undefined
}

/** One write's refresh bookkeeping. */
interface RunWriteOptions {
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

/** Whether a parsed value is a changed line address. */
function isLineAddress(value: unknown): value is StagedLineAddress {
  if (value === null || typeof value !== 'object') return false
  if (!('hunk' in value) || !('line' in value)) return false
  return typeof value.hunk === 'number' && Number.isSafeInteger(value.hunk) && value.hunk >= 0
    && typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line >= 0
}

/** Read an optional boolean field from a JSON write body. */
function optionalBoolean(body: Record<string, unknown>, key: string): boolean {
  const value = body[key]
  if (value !== undefined && typeof value !== 'boolean') throw badRequest(`${key} must be a boolean.`)
  return value === true
}

/** Clamp a number into a range. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** Read an optional integer query value. */
function readInteger(value: string | null, fallback: number): number | undefined {
  if (value === null) return fallback
  if (!/^-?\d+$/u.test(value)) return undefined
  return Number(value)
}

/** Read a non-negative safe integer query value. */
function readNonNegativeInteger(value: string | null): number | undefined {
  if (value === null || !/^\d+$/u.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

/**
 * Validate the files of a group or folder write. Each names a repository-relative
 * file, or with a trailing slash an untracked directory to stage; a rename may
 * name its original path.
 */
function readStagingFiles(body: Record<string, unknown>): { scope: StagingFilesScope; files: StagingFileRequest[] } {
  const { scope, files } = body
  if (typeof scope !== 'string' || !STAGING_FILES_SCOPES.has(scope)) throw badRequest('scope is staged or unstaged for several files.')
  if (body.path !== undefined || body.oldPath !== undefined || body.fingerprint !== undefined || body.lines !== undefined) {
    throw badRequest('files replaces path, oldPath, fingerprint, and lines.')
  }
  if (!Array.isArray(files) || files.length === 0 || files.length > STAGING_FILES_MAX) {
    throw badRequest(`files lists 1 to ${STAGING_FILES_MAX} files.`)
  }
  const entries: readonly unknown[] = files
  const seen = new Set<string>()
  return {
    scope: scope as StagingFilesScope,
    files: entries.map(file => {
      if (!isRecord(file) || typeof file.path !== 'string') {
        throw badRequest('Each file names a repository-relative path.')
      }
      const directory = file.path.endsWith('/')
      const path = validateRelPath(directory ? file.path.slice(0, -1) : file.path)
      if (path === undefined || (directory && scope !== 'unstaged')) {
        throw badRequest('Each file names a repository-relative path; only staging names an untracked directory.')
      }
      const oldPath = validateRelPath(file.oldPath)
      if (file.oldPath != null && (oldPath === undefined || oldPath === path || directory)) {
        throw badRequest('oldPath must name a different repository-relative file.')
      }
      if (seen.has(path)) throw badRequest('Each file appears once.')
      seen.add(path)
      return { path, ...(oldPath === undefined ? {} : { oldPath }), ...(directory ? { directory: true as const } : {}) }
    }),
  }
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

  /** Group checkouts of the same backend and store under a session-allowed anchor. */
  async function groupRepositories(roots: DiscoveredRepository[], signal: AbortSignal) {
    // Keep complete backend results separate from the picker's synthetic anchors and shared sibling budget.
    const gitWorktrees = new Map<string, GitOverviewWorktrees>()
    const probed = await mapLimited(roots, CONCURRENCY.discovery, async repo => {
      const backend = repo.vcs === undefined ? undefined : backends.get(repo.vcs)
      if (typeof backend?.worktrees !== 'function') return { repo, entry: { ...repo, capabilities: backend?.capabilities } as GroupedRepository, trees: null as Worktree[] | null, forgotten: false, truncated: false }
      const entry: GroupedRepository = { ...repo, capabilities: backend.capabilities }
      const trees: Worktree[] = []
      let truncated = false
      try {
        const lifecycle = await backend.lifecycleInfo?.(repo.path, signal)
        if (lifecycle?.forgotten === true) return { repo, entry, trees: null, forgotten: true, truncated: false }
        entry.capabilities = lifecycle?.capabilities ?? backend.capabilities
        const commonDir = await backend.commonDir(repo.path, signal)
        if (commonDir !== null) {
          for await (const tree of backend.worktrees(repo.path, signal, { commonDir })) {
            trees.push(tree)
            if (trees.length > WORKTREE_MAX + 1) {
              truncated = true
              break
            }
          }
          if (repo.vcs === 'git' && !truncated && trees.length > 0 && sameRepoPath(trees[0].path, repo.path)) {
            gitWorktrees.set(repo.path, { commonDir, trees })
          }
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error
        if (errorCode(error) === 'output-too-large') truncated = true
      }
      return { repo, entry, trees, forgotten: false, truncated }
    })

    const hasSiblings = probed.some(item => item.trees?.some(tree => !sameRepoPath(tree.path, item.repo.path)) === true)
    const sessionDirectories = hasSiblings
      ? await worktreeSessionDirectories(ctx, signal).catch(error => {
        if (signal.aborted || isAbortError(error)) throw error
        return null
      })
      : null

    const repositories: GroupedRepository[] = []
    let siblings = 0
    let worktreesTruncated = false
    for (const { repo, entry, trees, forgotten, truncated } of probed) {
      if (trees === null) {
        if (!forgotten) repositories.push(entry)
        continue
      }
      // Keep independently discovered roots when their store cannot supply a
      // verified path for them (for example an old Jujutsu registration).
      const group = repositories.find(item => item.vcs === repo.vcs
        && item.worktrees?.some(tree => sameRepoPath(tree.path, repo.path)))
      if (group !== undefined) {
        for (const source of repo.sources) {
          if (!group.sources.some(item => item.kind === source.kind && item.path === source.path)) group.sources.push(source)
        }
        continue
      }
      const worktrees: Worktree[] = [{ path: repo.path, name: repo.name, branch: null, head: null }]
      worktreesTruncated ||= truncated
      for (const tree of trees) {
        if (sameRepoPath(tree.path, repo.path)) {
          worktrees[0] = { ...tree, name: tree.name ?? repo.name, canRemove: false, canForget: false }
        } else if (!worktrees.some(existing => sameRepoPath(existing.path, tree.path))) {
          if (siblings === WORKTREE_MAX) {
            worktreesTruncated = true
            break
          }
          siblings += 1
          const inUse = sessionDirectories === null ? undefined : await worktreeInUse(ctx, tree.path, sessionDirectories, signal).catch(error => {
            if (signal.aborted || isAbortError(error)) throw error
            return undefined
          })
          const eligible = tree.primary === false && !tree.locked && inUse === false
          worktrees.push({ ...tree, name: tree.name ?? repositoryName(tree.path), inUse,
            canRemove: eligible && entry.capabilities?.worktreeRemove === true,
            canForget: eligible && entry.capabilities?.worktreeForget === true })
        }
      }
      repositories.push({ ...entry, worktrees })
    }
    return { repositories, worktreesTruncated, gitWorktrees }
  }

  async function runFindRepositories(cwd: string, signal: AbortSignal) {
    let topEntries: readonly WorkspaceFsDirEntry[] | undefined
    try {
      topEntries = await ctx.fs.listDir(await requireCwdTarget(ctx.fs, cwd, signal), signal)
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error
    }
    const found = await discoverRepositories(ctx, cwd, signal, topEntries)
    const { gitWorktrees, ...grouped } = await groupRepositories(found.repositories, signal)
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
    if ((scope === 'stash' || scope === 'stash-untracked') && !repo.capabilities.stashOps) {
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
      scope,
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

  /** Read a version a tree route names: `scope` and `rev`, or another pair of names. */
  function treeVersion(
    query: URLSearchParams, repo: { capabilities: VcsCapabilities }, names = { scope: 'scope', rev: 'rev' },
  ): TreeVersion {
    const scope = query.get(names.scope)
    if (scope === null || !TREE_SCOPES.has(scope)) throw badRequest(`${names.scope} is worktree, commit, or stash.`)
    if (scope === 'stash' && !repo.capabilities.stashOps) throw badRequest('This repository has no stash detail.')
    return { scope: scope as TreeScope, rev: query.get(names.rev) }
  }

  /** Read the version a tree route names: its scope, directory, and revision. */
  function treeTarget(query: URLSearchParams, repo: { capabilities: VcsCapabilities }, path: unknown): TreeTarget {
    const version = treeVersion(query, repo)
    const dir = parseTreeDir(path, validateRelPath)
    if (dir === undefined) throw badRequest('path is empty for the root, or a repository-relative directory ending with /.')
    return { ...version, path: dir === '' ? '' : `${dir}/` }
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

  function logPage(query: URLSearchParams, { ranges, defaultRange }: VcsCapabilities) {
    const ref = query.get('ref') ?? defaultRange
    if (!ranges.some(range => range.value === ref)) {
      const values = ranges.map(range => range.value).join(', ')
      throw badRequest(`ref is ${values}.`)
    }
    const limitValue = readInteger(query.get('limit'), LOG_PAGE_MAX)
    const skipValue = readInteger(query.get('skip'), 0)
    if (limitValue === undefined) throw badRequest('limit must be an integer.')
    if (skipValue === undefined) throw badRequest('skip must be an integer.')
    const limit = clamp(limitValue, 1, LOG_PAGE_MAX)
    const skip = clamp(skipValue, 0, LOG_SKIP_MAX)
    return { ref, limit, skip }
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

  function validateWorktreeSelection(paths: string[]): void {
    if (paths.length > WORKTREE_MAX + 1 || paths.some((path, index) => (
      !isAbsolute(path) || paths.slice(0, index).some(other => sameRepoPath(path, other))
    ))) {
      throw badRequest('The worktree selection is invalid.')
    }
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

  async function stash(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { backend, root } = await requireRepository(query, request.signal)
    if (!backend.capabilities.stashOps || backend.stash === undefined) throw badRequest('This repository has no stash detail.')
    const sha = requireStashSha(query.get('sha'))
    await backend.require(request.signal)
    return json(await backend.stash(root, sha, request.signal))
  }

  async function stashCheck(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { backend, root } = await requireRepository(query, request.signal)
    if (!backend.capabilities.stashOps || backend.stashCheck === undefined) throw badRequest('This repository has no stash actions.')
    const sha = requireStashSha(query.get('sha'))
    const mode = query.get('mode')
    const index = query.get('index')
    if (mode !== 'apply' && mode !== 'branch') throw badRequest('mode must be apply or branch.')
    if (index !== '0' && index !== '1') throw badRequest('index must be 0 or 1.')
    await backend.require(request.signal)
    return json(await backend.stashCheck(root, sha, mode, index === '1', request.signal))
  }

  const fetchSchedule = createFetchSchedule()
  const creating = new Set<string>()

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

  /** Handle `POST /api/vcs.fetch` without integrating remote commits. */
  async function fetch(request: Request): Promise<Response> {
    const { body, query, origin } = await readWrite(request, 'Fetch')
    const { mode, remote: requested } = body
    if (mode !== 'auto' && mode !== 'manual') throw badRequest('mode must be auto or manual.')
    if (requested !== undefined && !isRefName(requested)) throw badRequest('remote must name a configured remote.')

    const flightSignal = lifetime ?? request.signal
    const signal = mode === 'auto' && lifetime !== undefined
      ? AbortSignal.any([request.signal, lifetime]) : flightSignal
    const skipped: FetchAnswer = { outcome: 'skipped' }
    try {
      const repo = await requireRepository(query, signal)
      const { backend, root } = repo
      if (repo.vcs !== 'git' || backend.fetchRemotes === undefined || backend.fetch === undefined) {
        if (mode === 'auto') return json(skipped)
        throw badRequest('This repository cannot fetch from the panel.')
      }
      await backend.require(signal)
      const { store, keys } = await writeTarget(repo, signal)
      if (store === null) throw badRequest('The repository storage could not be verified.')
      const remotes = await backend.fetchRemotes(root, mode === 'manual' ? requested : undefined, mode, signal)
      if (remotes.length === 0) {
        if (mode === 'auto') return json(skipped)
        throw new VcsError('no-remote', 'This repository has no configured remote to fetch.')
      }
      signal.throwIfAborted()
      const fetchOne = (remote: string) => fetchSchedule.fetch({ store, keys, remote }, mode, async () => {
        const operationSignal = mode === 'auto'
          ? AbortSignal.any([flightSignal, AbortSignal.timeout(AUTO_FETCH_TIMEOUT_MS)]) : flightSignal
        const finish = await watchHub.beginWrite(repo, operationSignal)
        let succeeded = false
        try {
          await backend.fetch!(root, remote, mode, operationSignal)
          succeeded = true
        } finally {
          finish(succeeded ? REFS : undefined, origin)
        }
      }, () => { throw new VcsError('busy', 'Another write is already running for this repository.') })

      if (remotes.length === 1) return json(await fetchOne(remotes[0]))

      const fetched: string[] = []
      let nextEligibleAt: number | undefined
      for (const remote of remotes) {
        signal.throwIfAborted()
        const answer = await fetchOne(remote)
        if (answer.outcome === 'fetched') {
          fetched.push(answer.remote ?? remote)
          if (answer.nextEligibleAt !== undefined && (nextEligibleAt === undefined || answer.nextEligibleAt < nextEligibleAt)) {
            nextEligibleAt = answer.nextEligibleAt
          }
        }
      }
      if (fetched.length === 0) return json(skipped)
      return json({
        outcome: 'fetched',
        remote: fetched[0],
        remotes: fetched,
        ...(nextEligibleAt === undefined ? {} : { nextEligibleAt }),
      })
    } catch (error) {
      if (signal.aborted) throw abortError()
      if (mode === 'auto' && !isAbortError(error)) return json(skipped)
      throw error
    }
  }

  /** Handle `POST /api/vcs.sync`. */
  async function sync(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Sync')
    const rawMode = body.mode
    if (rawMode !== undefined && (typeof rawMode !== 'string' || !SYNC_MODES.has(rawMode as SyncMode))) {
      throw badRequest('mode must be sync, pull, pull-rebase, or push.')
    }
    const mode: SyncMode = (rawMode as SyncMode | undefined) ?? 'sync'
    let publish: PublishTarget | undefined
    if (body.publish !== undefined) {
      const target = body.publish
      if (mode !== 'push' || !isRecord(target) || !isRefName(target.branch) || !isRefName(target.remote)) {
        throw badRequest('publish requires push mode, a branch and a remote.')
      }
      publish = { branch: target.branch, remote: target.remote }
    }

    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.sync !== true || typeof backend.sync !== 'function') {
      throw badRequest('This repository cannot sync from the panel.')
    }
    await backend.require(request.signal)
    const runSync = backend.sync
    return runWrite(repo, request, store => runSync.call(backend, repo.root, request.signal, remote => {
      if (store !== null) fetchSchedule.markFetched({ store, remote })
    }, mode, publish), { considerHistory: true, domains: REFS })
  }

  /**
   * Handle `GET /api/vcs.branches`, the local branches a switch can target.
   */
  async function branches(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.branchSwitch !== true || typeof backend.branches !== 'function') {
      throw badRequest('This repository has no local branches to switch.')
    }
    await backend.require(request.signal)
    return json(await backend.branches(repo.root, request.signal))
  }

  async function refs(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { backend, root } = await requireRepository(query, request.signal)
    if (!backend.refs) throw badRequest('This repository has no Git refs.')
    const target = refQuery(query)
    await backend.require(request.signal)
    return json(await backend.refs(root, target, request.signal))
  }

  /** Require explicit same-origin intent before making a network read. */
  async function remoteTags(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Remote tags')
    const { backend, root } = await requireRepository(query, request.signal)
    if (!backend.remoteTags || !isRefName(body.remote)) throw badRequest('Choose a configured Git remote.')
    await backend.require(request.signal)
    return json(await backend.remoteTags(root, body.remote, request.signal))
  }

  /**
   * List tag destinations or preview the destination for a first branch push.
   */
  async function remotes(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (query.has('publish')) {
      if (query.get('publish') !== '1' || backend.capabilities.sync !== true || typeof backend.previewPublish !== 'function') {
        throw badRequest('This request cannot preview a first push.')
      }
      await backend.require(request.signal)
      return json(await backend.previewPublish(repo.root, request.signal))
    }
    if ((backend.capabilities.tagOps !== true && backend.capabilities.branchOps !== true)
      || typeof backend.remotes !== 'function') {
      throw badRequest('This repository has no remotes to list.')
    }
    await backend.require(request.signal)
    return json(await backend.remotes(repo.root, request.signal))
  }

  /**
   * Handle `POST /api/vcs.switch`.
   *
   * The branch name is checked against the repository's own local branch list
   * by the backend, so only an existing local branch can reach `git switch`.
   */
  async function switchBranch(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Branch switching')
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.branchSwitch !== true || typeof backend.switchBranch !== 'function') {
      throw badRequest('This repository cannot switch branches from the panel.')
    }
    const branch = body.branch
    if (!isRefName(branch)) throw badRequest('branch must name a local branch.')
    const source = body.expectedTip === undefined ? undefined : refIdentity({ ref: `refs/heads/${branch}`, oid: body.expectedTip })
    await backend.require(request.signal)
    const runSwitch = backend.switchBranch
    return runWrite(repo, request, async () => {
      if (source) {
        if (!backend.verifySource) throw badRequest('This repository cannot check a Git branch.')
        await backend.verifySource(repo.root, source, source.oid, request.signal)
      }
      return runSwitch.call(backend, repo.root, branch, request.signal)
    }, { considerHistory: true, domains: REFS })
  }

  /**
   * Handle `POST /api/vcs.branch`, the branch actions menu's write.
   *
   * `action` selects one fixed command. The target branch and, for a rename,
   * the new name are strings checked here and then against the repository's
   * own branch list or ref rules, so no request value reaches git unverified.
   */
  async function branchOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Branch actions')
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.branchOps !== true || typeof backend.branchOp !== 'function') {
      throw badRequest('This repository has no branch actions.')
    }
    const target = branchRequest(body)
    await backend.require(request.signal)
    const runBranchOp = backend.branchOp
    return runWrite(repo, request, () => runBranchOp.call(backend, repo.root, target, request.signal), {
      considerHistory: BRANCH_HISTORY_ACTIONS.has(target.action) || (target.action === 'create-local' && target.checkout),
      domains: target.action === 'delete' ? [HISTORY] : REFS,
      changed: succeeded => succeeded || target.action === 'pull-remote',
    })
  }

  /**
   * Handle `POST /api/vcs.tag`, the tag actions menu's write.
   *
   * Deleting removes one local tag; pushing sends one tag to a remote the
   * backend confirms this repository lists. Both names are checked here and
   * again by the backend before reaching git.
   */
  async function tagOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Tag actions')
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.tagOps !== true || typeof backend.tagOp !== 'function') {
      throw badRequest('This repository has no tag actions.')
    }
    const target = tagRequest(body)
    await backend.require(request.signal)
    const runTagOp = backend.tagOp
    return runWrite(repo, request, () => runTagOp.call(backend, repo.root, target, request.signal), { domains: [HISTORY] })
  }

  /**
   * Handle `POST /api/vcs.commit-op`, the commit actions menu's write.
   *
   * The commit id is hexadecimal. Tag and branch creation, optional checkout on
   * branch creation, reset, and the optional tag message are checked here and
   * again by the backend before reaching git. Every action names one existing
   * commit.
   */
  async function commitOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Commit actions')
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.commitOps !== true || typeof backend.commitOp !== 'function') {
      throw badRequest('This repository has no commit actions.')
    }
    const action = body.action
    if (typeof action !== 'string' || !COMMIT_ACTIONS.has(action)) {
      throw badRequest('action must be tag, branch, checkout, cherry-pick, revert, drop, merge, rebase, or reset.')
    }
    const sha = validateSha(body.sha)
    if (sha === undefined) throw badRequest('sha must be a hexadecimal commit id.')

    let name: string | undefined
    if (action === 'tag' || action === 'branch') {
      if (!isRefName(body.name)) throw badRequest('name must name the new ref.')
      name = body.name
    }
    let message = ''
    if (action === 'tag' && body.message !== undefined) {
      if (typeof body.message !== 'string' || body.message.length > 4000) {
        throw badRequest('message must be text of at most 4000 characters.')
      }
      message = body.message
    }
    const tagType = action === 'tag' ? body.tagType : undefined
    if (action === 'tag' && ['key', 'privateKey', 'signingKey', 'password', 'passphrase'].some(key => key in body)) {
      throw badRequest('Git uses its configured signer. Do not send keys or credentials.')
    }
    if (tagType !== undefined && tagType !== 'lightweight' && tagType !== 'annotated' && tagType !== 'signed') {
      throw badRequest('Unknown tag type.')
    }
    if (tagType === 'lightweight' && message !== '') throw badRequest('A lightweight tag has no annotation.')
    const source = body.source === undefined ? undefined : refIdentity(body.source)
    const checkout = action === 'branch' ? optionalBoolean(body, 'checkout') : false
    const strategy = action === 'merge' ? mergeChoice(body.strategy) : undefined
    const expected = action === 'tag' || action === 'branch' || action === 'checkout' ? undefined : expectedCheckout(body.expected)
    if (expected !== undefined && !isFullSha(sha)) throw badRequest('A history change needs a full target commit id.')
    let mode: string | undefined
    if (action === 'reset') {
      if (typeof body.mode !== 'string' || !RESET_MODES.has(body.mode)) {
        throw badRequest('mode must be soft, mixed, or hard.')
      }
      mode = body.mode
    }

    await backend.require(request.signal)
    const runCommitOp = backend.commitOp
    return runWrite(repo, request, () => runCommitOp.call(backend, repo.root, {
      action,
      sha,
      name,
      message,
      tagType,
      source,
      checkout,
      strategy,
      mode,
      expected,
    }, request.signal), {
      considerHistory: action !== 'tag' && (action !== 'branch' || checkout),
      domains: action === 'tag' || (action === 'branch' && !checkout) ? [HISTORY] : REFS,
    })
  }

  /** Handle `POST /api/vcs.stash`; resolve selectors and repeat preflight inside runWrite. */
  async function stashOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Stash actions')
    const repo = await requireRepository(query, request.signal)
    const { backend, root } = repo
    const run = backend.stashOp
    if (!backend.capabilities.stashOps || run === undefined) throw badRequest('This repository has no stash actions.')

    const { action, message, untracked, index, drop, name } = body
    let target: StashRequest
    if (action === 'push') {
      if (typeof untracked !== 'boolean') throw badRequest('untracked must be a boolean.')
      if (message !== undefined && (typeof message !== 'string' || message.length > STASH_MESSAGE_MAX
        || /[\0\r\n\u2028\u2029]/u.test(message))) {
        throw badRequest('message must be a single line of at most 1000 characters.')
      }
      target = { action, message, untracked }
    } else if (action === 'apply') {
      if (typeof index !== 'boolean' || typeof drop !== 'boolean') throw badRequest('index and drop must be booleans.')
      target = { action, sha: requireStashSha(body.sha), index, drop }
    } else if (action === 'branch') {
      if (!isRefName(name)) throw new VcsError('branch-invalid', 'That name is not a valid branch name.')
      target = { action, sha: requireStashSha(body.sha), name }
    } else if (action === 'drop') {
      target = { action, sha: requireStashSha(body.sha) }
    } else throw badRequest('action must be push, apply, branch, or drop.')

    await backend.require(request.signal)
    let changed = false
    return runWrite(repo, request, async () => {
      try {
        return await run.call(backend, root, target, request.signal)
      } catch (error) {
        changed = action !== 'drop' && error instanceof VcsError
          && (error.code === 'stash-conflict' || error.code === 'stash-failed')
        throw error
      }
    }, { domains: action === 'drop' ? [HISTORY] : REFS, considerHistory: true, changed: succeeded => succeeded || changed })
  }

  /** Resolve an operation only at the exact repository entry authorized by the host. */
  async function operationTarget(query: URLSearchParams, signal: AbortSignal, purpose: 'selected' | 'recovery' = 'selected') {
    if (query.has('worktree')) throw new VcsError('forbidden', 'Worktree previews are read-only.')
    const path = query.get('repo')
    if (!path || !isAbsolute(path) || query.getAll('repo').length !== 1 || query.getAll('scopeId').length !== 1) {
      throw badRequest('Choose one scope and an absolute repository path.')
    }
    const scope = await requireScope(query)
    const { cwd, kind, scopeId } = scope
    if (kind !== 'session' && kind !== 'workspace') throw new VcsError('forbidden', 'Choose a session or workspace.')
    if (purpose === 'recovery' && kind !== 'session') throw new VcsError('forbidden', 'Recovery requires a session.')
    const match = purpose === 'recovery' ? await findEnclosingRepository(ctx, cwd, signal)
      : await requireRepositoryMatch(cwd, path, signal)
    if (match?.path !== path) throw new VcsError('forbidden', 'Choose the authorized repository entry.')
    const repo = repositoryTarget(match)
    await repo.backend.require(signal)
    const { store } = await writeTarget(repo, signal)
    if (store === null) throw new VcsError('worktree-protected', 'Could not verify the repository storage.')
    const context = await writeContext(scope, repo, signal, store)
    return { repo, cwd, scopeId, kind, context, store, purpose }
  }

  async function changeTarget(query: URLSearchParams, selected: unknown, head: unknown, signal: AbortSignal) {
    if (!isFullSha(head) || !Array.isArray(selected) || selected.length !== 1 || typeof selected[0] !== 'string'
      || !isAbsolute(selected[0])) throw badRequest('Select one working copy and its full commit id.')
    if (selected[0] !== query.get('repo')) throw new VcsError('forbidden', 'Select only the repository entry workspace.')
    const operation = await operationTarget(query, signal)
    if (!operation.repo.backend.changeImpact) throw badRequest('This repository does not have working-copy changes.')
    return { ...operation, head }
  }

  async function changeImpact(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    if (query.getAll('head').length !== 1) throw badRequest('Specify one working-copy commit.')
    const targets = query.getAll('target')
    if (targets.length > 1 || targets.some(id => !isFullSha(id))) throw badRequest('Specify one full target commit id.')
    const { repo, head, context } = await changeTarget(query, query.getAll('selected'), query.get('head'), request.signal)
    const action = query.get('action') ?? undefined
    if (action !== undefined && (action !== 'describe' || !targets.length || query.getAll('action').length !== 1)) {
      throw badRequest('Specify a single description target.')
    }
    return json(await repo.backend.changeImpact!(repo.root, head, request.signal, targets[0], action, context))
  }

  async function writeContext({ cwd, scopeId, kind }: RequestScope, repo: RepositoryTarget, signal: AbortSignal, store?: string) {
    if (repo.vcs !== 'jujutsu') return ''
    const colocated = await hasGitMarker(ctx, repo.root, signal)
    if (!colocated && !store) return ''
    const config = await loadRepositoriesConfig(ctx.fs, await requireCwdTarget(ctx.fs, cwd, signal), signal)
    if (config.error) throw new VcsError('worktree-protected', 'Could not verify the repository configuration.')
    return JSON.stringify([kind, scopeId, cwd, repo.root, store, colocated, config.revision])
  }

  async function snapshotImpact(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { signal } = request
    if (query.getAll('head').length !== 1 || [...query.keys()].some(key => !['scopeId', 'repo', 'selected', 'head'].includes(key))) {
      throw badRequest('Review one working copy.')
    }
    const operation = await changeTarget(query, query.getAll('selected'), query.get('head'), signal)
    const { repo: { root, backend }, head } = operation
    if (!backend.snapshotImpact) throw badRequest('Snapshotting is unavailable.')
    return json(await backend.snapshotImpact({ root, head, context: operation.context }, signal))
  }

  async function recordSnapshot(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Recording the working copy')
    const { workspace, fingerprint } = body
    const fields = ['scopeId', 'repo', 'selected', 'head', 'workspace', 'fingerprint']
    if (new URL(request.url).search || Object.keys(body).some(key => !fields.includes(key))
      || typeof workspace !== 'string' || !workspace || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
      throw badRequest('Review the working copy before recording it.')
    }
    const { signal } = request
    const operation = await changeTarget(query, body.selected, body.head, signal)
    const { repo: { root, backend }, head } = operation
    if (!backend.recordSnapshot) throw badRequest('Snapshotting is unavailable.')
    return operationWrite(request, query, operation, changed => backend.recordSnapshot!(
      { root, head, context: operation.context, workspace, fingerprint }, signal, changed, changed.recheck), result => result.changed)
  }

  function changeRequest(body: Record<string, unknown>): ChangeWrite {
    const { action, target, fingerprint, description, reference } = body
    const fields = ['scopeId', 'repo', 'selected', 'head', 'workspace', 'action']
    if (target !== undefined) fields.push('target', 'fingerprint')
    if (action === 'describe') fields.push('description')
    if (action === 'merge') fields.push('reference')
    if (Object.keys(body).some(key => !fields.includes(key))) throw badRequest('Unexpected change fields.')
    if (action === 'new' && target === undefined) return { action }
    if (!isFullSha(target) || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
      throw badRequest('Review one target revision first.')
    }
    if (action === 'new' || action === 'edit') return { action, target, fingerprint }
    if (action === 'merge') {
      if (reference === undefined) return { action, target, fingerprint }
      if (!isRecord(reference) || Object.keys(reference).length !== 2
        || (reference.kind !== 'bookmark' && reference.kind !== 'tag') || !isRefName(reference.name)
        || reference.name.includes('@') || Buffer.from(reference.name).toString() !== reference.name) {
        throw badRequest('Choose one local bookmark or tag.')
      }
      return { action, target, fingerprint, reference: { kind: reference.kind, name: reference.name } }
    }
    if (action === 'describe' && typeof description === 'string' && !description.includes('\0')
      && Buffer.byteLength(description) <= CHANGE_DESCRIPTION_BYTES && Buffer.from(description).toString() === description) {
      return { action, target, fingerprint, description }
    }
    throw badRequest('Choose a change action and a valid description.')
  }

  async function changeOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Change operation')
    const { workspace, selected } = body
    if (typeof workspace !== 'string' || !workspace || new URL(request.url).search) throw badRequest('Choose one workspace.')
    const op = changeRequest(body)
    const { signal } = request
    const operation = await changeTarget(query, selected, body.head, signal)
    const { repo, head } = operation
    if (!repo.backend.changeOp) throw badRequest('This repository cannot modify changes.')
    return operationWrite(request, query, operation, changed => repo.backend.changeOp!(repo.root, head, workspace, op, signal, changed, operation.context))
  }

  async function recovery(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Recovery')
    if (new URL(request.url).search || !Array.isArray(body.selected) || body.selected.length !== 1) {
      throw badRequest('Select exactly one workspace to recover.')
    }
    const operation = await operationTarget(query, request.signal, 'recovery')
    const { root, backend } = operation.repo
    if (body.selected[0] !== root) throw new VcsError('forbidden', 'Select only the repository entry workspace.')
    if (!backend.previewRecovery || !backend.recover) throw badRequest('Recovery is unavailable.')
    const input = recoveryRequest(body, backend.capabilities.operationHistory)
    if ('fingerprint' in input) {
      return operationWrite(request, query, operation, changed => backend.recover!(root, input, request.signal, changed))
    }
    // A jj preview may create a detached candidate. Serialize it with writes but
    // do not report a successful dry run as a change to the visible repository.
    return operationWrite(request, query, operation, () => backend.previewRecovery!(root, input, request.signal), 'preview')
  }

  async function revisionImpact(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const { repo, context } = await changeTarget(query, query.getAll('selected'), query.get('head'), request.signal)
    if (!repo.backend.revisionImpact) throw badRequest('Revision actions are not available here.')
    return json(await repo.backend.revisionImpact(repo.root, parseRevisionQuery(query), request.signal, context))
  }

  async function revisionOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Revision operation')
    if (new URL(request.url).search) throw badRequest('Send revision options in the request body.')
    const input = parseRevisionWrite(body)
    const operation = await changeTarget(query, body.selected, input.head, request.signal)
    const { repo } = operation
    if (!repo.backend.revisionOp) throw badRequest('Revision actions are not available here.')
    return operationWrite(request, query, operation, changed => repo.backend.revisionOp!(repo.root, input, request.signal, changed, operation.context))
  }

  function nameQuery(action: unknown, target: unknown, selected: unknown, name: unknown): NameQuery {
    if ((action !== 'bookmark' && action !== 'advance' && action !== 'tag') || !isFullSha(target)
      || !Array.isArray(selected) || !selected.length || !selected.every(path => typeof path === 'string')
      || typeof name !== 'string' || name.length > 1024) throw badRequest('Specify a name action, target and workspace selection.')
    validateWorktreeSelection(selected)
    return { action, target, selected, name }
  }

  async function nameImpact(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    if (['target', 'action', 'name'].some(key => query.getAll(key).length > 1)) throw badRequest('Specify one name and target.')
    const input = nameQuery(query.get('action'), query.get('target'), query.getAll('selected'), query.get('name') ?? '')
    const { repo, context } = await operationTarget(query, request.signal)
    if (!repo.backend.nameImpact) throw badRequest('This repository cannot name changes.')
    return json(await repo.backend.nameImpact(repo.root, input, request.signal, context))
  }

  async function nameOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Naming a change')
    const { workspace, head, fingerprint } = body
    const fields = ['scopeId', 'repo', 'selected', 'action', 'name', 'target', 'workspace', 'head', 'fingerprint']
    if (new URL(request.url).search || Object.keys(body).some(key => !fields.includes(key)) || !isFullSha(head)
      || typeof workspace !== 'string' || !workspace || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
      throw badRequest('Review the name and target before submitting.')
    }
    const input = nameQuery(body.action, body.target, body.selected, body.name)
    const operation = await operationTarget(query, request.signal)
    const { repo } = operation
    if (!repo.backend.nameOp) throw badRequest('This repository cannot name changes.')
    return operationWrite(request, query, operation, changed => repo.backend.nameOp!(repo.root,
      { ...input, workspace, head, fingerprint }, request.signal, changed, operation.context))
  }

  async function operationWrite<T>(request: Request, query: URLSearchParams, operation: Awaited<ReturnType<typeof operationTarget>>,
    execute: (changed: WorktreeChange & { recheck: RecheckTarget }) => Promise<T>,
    effect: 'write' | 'preview' | ((result: T) => boolean) = 'write') {
    const { signal } = request
    const { repo, cwd, scopeId } = operation
    let changed: boolean | undefined
    return runWrite(repo, request, async store => {
      const recheck = async () => {
        const current = await operationTarget(query, signal, operation.purpose)
        if (current.kind !== operation.kind || current.cwd !== cwd || current.context !== operation.context
          || current.repo.backend !== repo.backend || current.store !== store) {
          throw new VcsError('worktree-stale', 'The selected workspace has changed.')
        }
      }
      await recheck()
      try {
        const result = await execute(Object.assign(() => {
          const scope = ctx.scopes.get(scopeId)
          if (scope?.kind !== operation.kind || scope.cwd !== cwd) throw new VcsError('worktree-stale', 'The selected workspace has changed.')
          changed = true
        }, { recheck }))
        // Dispatch may already have changed the checkout if execute throws. Only a
        // verified result can retract that signal without clearing queued external events.
        if (typeof effect === 'function') changed = effect(result)
        return result
      } finally {
        if (changed) await invalidateDiscovery(cwd, signal)
      }
    }, { common: operation.store, domains: effect === 'preview' ? [] : [REPOSITORIES, ...REFS], changed: succeeded => changed ?? succeeded })
  }

  /** Handle `POST /api/vcs.worktree` with a session-authorized repository as anchor. */
  async function worktreeOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Worktree lifecycle', true)
    const { action, path, worktree, mode, name, revision, expectedName, expectedBranch, expectedHead } = body
    if (action !== 'create' && action !== 'remove' && action !== 'forget') throw badRequest('Choose a worktree lifecycle action.')
    const signal = request.signal
    const scope = await requireScope(query)
    const { cwd } = scope
    const repo = await requireRepository(query, signal)
    const context = await writeContext(scope, repo, signal)
    const backend = repo.backend
    await backend.require(signal)
    const capabilities = (await backend.lifecycleInfo?.(repo.root, signal))?.capabilities ?? backend.capabilities
    const canRun = action === 'create' ? capabilities.worktreeCreate && backend.createWorktree !== undefined
      : (action === 'remove' ? capabilities.worktreeRemove : capabilities.worktreeForget) && backend.deleteWorktree !== undefined
    if (!canRun) throw new VcsError('worktree-unsupported', 'This repository does not support that worktree lifecycle action.')
    const commonDir = await backend.commonDir(repo.root, signal)
    const common = commonDir === null ? null : await canonicalDirectory(ctx, commonDir, signal)
    if (common === null) throw new VcsError('worktree-protected', 'The repository storage could not be verified.')

    const canonicalCwd = await canonicalDirectory(ctx, cwd, signal).catch(() => null)
    let mutated = false
    const changed = () => {
      mutated = true
      discoveryFlight.invalidate(cwd)
      if (canonicalCwd !== null && canonicalCwd !== cwd) discoveryFlight.invalidate(canonicalCwd)
    }
    const options = { common, domains: [REPOSITORIES, ...REFS], changed: (succeeded: boolean) => succeeded || mutated }
    const recheckRepository = async () => {
      const fresh = await requireRepository(query, signal)
      const dir = await backend.commonDir(repo.root, signal)
      if (fresh.vcs !== repo.vcs || !sameRepoPath(fresh.root, repo.root)
        || context !== await writeContext(await requireScope(query), fresh, signal)
        || dir === null || await canonicalDirectory(ctx, dir, signal) !== common) {
        throw new VcsError('worktree-stale', 'The repository has changed. Refresh and choose the worktree again.')
      }
    }
    if (action === 'create') {
      if (typeof path !== 'string') throw new VcsError('worktree-path-invalid', 'Choose a valid new worktree directory.')
      if (worktree !== undefined || expectedName !== undefined || expectedBranch !== undefined || expectedHead !== undefined) {
        throw badRequest('Creation takes a new directory, without an existing worktree target.')
      }
      if (mode !== undefined && mode !== 'new' && mode !== 'existing' && mode !== 'detach') throw badRequest('Choose a Git checkout mode.')
      if (name !== undefined && (typeof name !== 'string' || name.trim() === '' || name.length > 255 || /[\u0000-\u001f\u007f]/u.test(name))) {
        throw badRequest('Choose a valid branch or workspace name.')
      }
      if (revision !== undefined && (typeof revision !== 'string' || revision.trim() === '' || revision.length > 1024
        || revision.startsWith('-') || /[\u0000-\u001f\u007f]/u.test(revision))) {
        throw new VcsError('worktree-revision-invalid', 'Choose a valid worktree revision.')
      }
      return runWrite(repo, request, async () => {
        await recheckRepository()
        if (body.source !== undefined) {
          if (!backend.verifySource || !isFullSha(revision) || mode === 'existing') throw badRequest('Choose a Git source commit.')
          await backend.verifySource(repo.root, refIdentity(body.source), revision, signal)
        }
        const destination = await newWorktreePath(ctx, cwd, repo.root, path, signal)
        const key = process.platform === 'win32' || process.platform === 'darwin' ? destination.toLowerCase() : destination
        if (creating.has(key)) throw new VcsError('busy', 'Another worktree creation is using this destination.')
        creating.add(key)
        try {
          await backend.createWorktree!(repo.root, common, { path: destination, mode, name, revision }, signal, recheckRepository, changed)
          changed()
          return { path: destination }
        } finally {
          creating.delete(key)
        }
      }, options)
    }
    if (typeof worktree !== 'string' || !isAbsolute(worktree) || worktree.includes('\0') || worktree.length > 4096
      || path !== undefined || mode !== undefined || name !== undefined || revision !== undefined
      || expectedName !== undefined && typeof expectedName !== 'string'
      || expectedBranch !== undefined && expectedBranch !== null && typeof expectedBranch !== 'string'
      || expectedHead !== undefined && expectedHead !== null && validateSha(expectedHead) !== expectedHead) {
      throw badRequest('Choose a registered worktree by its absolute path.')
    }
    const readTarget = async (): Promise<Worktree> => {
      await recheckRepository()
      for await (const tree of backend.worktrees(repo.root, signal, { commonDir: common, paths: [worktree] })) {
        if (tree.path !== worktree) continue
        const target = await ctx.fs.resolve(tree.path, { signal })
        const storage = await ctx.fs.resolve(common, { signal })
        const anchor = await ctx.fs.resolve(repo.root, { signal })
        if (tree.primary !== false || ctx.fs.contains(target, storage) || ctx.fs.contains(target, anchor)) {
          throw new VcsError('worktree-protected', 'The primary or current checkout is protected.')
        }
        if (tree.locked) throw new VcsError('worktree-locked', 'Unlock this Git worktree before removing it.')
        if (expectedName !== undefined && expectedName !== tree.name
          || expectedBranch !== undefined && expectedBranch !== tree.branch
          || expectedHead !== undefined && expectedHead !== tree.head) {
          throw new VcsError('worktree-stale', 'The checkout has changed. Refresh and choose it again.')
        }
        if (await worktreeInUse(ctx, tree.path, await worktreeSessionDirectories(ctx, signal), signal)) {
          throw new VcsError('worktree-in-use', 'An active session is using this directory.')
        }
        return tree
      }
      throw new VcsError('worktree-stale', 'That worktree is no longer available from the selected repository.')
    }
    return runWrite(repo, request, async () => {
      const tree = await readTarget()
      await backend.deleteWorktree!(repo.root, common, tree, action, signal, async () => {
        const fresh = await readTarget()
        if (fresh.branch !== tree.branch || fresh.name !== tree.name || (fresh.branch == null && fresh.head !== tree.head)) {
          throw new VcsError('worktree-stale', 'The checkout has changed. Refresh and choose it again.')
        }
      }, changed)
      changed()
      return { path: tree.path }
    }, options)
  }

  /** Handle `POST /api/vcs.stage`. */
  async function stage(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Staging')
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.stageOps !== true || typeof backend.stage !== 'function') {
      throw stagingUnsupported()
    }
    const runStage = backend.stage
    const { scope, fingerprint, lines } = body
    if (body.files !== undefined) {
      const target = readStagingFiles(body)
      await backend.require(request.signal)
      return runWrite(repo, request, () => runStage.call(backend, repo.root, target, request.signal))
    }
    if (typeof scope !== 'string' || !STAGING_SCOPES.has(scope)) throw badRequest('scope is staged, unstaged, or untracked.')
    const path = validateRelPath(body.path)
    if (path === undefined) throw badRequest('path must be a repository-relative file path.')
    const oldPath = validateRelPath(body.oldPath)
    if (body.oldPath != null && (oldPath === undefined || oldPath === path || scope === 'untracked')) {
      throw badRequest('oldPath must name a different repository-relative file.')
    }
    if ((fingerprint !== undefined || lines !== undefined)
      && (typeof fingerprint !== 'string' || !/^[\da-f]{64}$/u.test(fingerprint))) {
      throw badRequest('A valid comparison fingerprint is required for selected lines.')
    }
    if (lines !== undefined && (!Array.isArray(lines) || lines.length === 0 || lines.length > DIFF_MAX_LINES
      || !lines.every(isLineAddress))) {
      throw badRequest('lines must contain changed line addresses with non-negative hunk and line indexes.')
    }
    const target = {
      scope: scope as StagingScope,
      path,
      oldPath,
      fingerprint: fingerprint as string | undefined,
      lines: lines as StagedLineAddress[] | undefined,
    }
    await backend.require(request.signal)
    return runWrite(repo, request, () => runStage.call(backend, repo.root, target, request.signal))
  }

  /** Handle `POST /api/vcs.stage-history`. */
  async function stageHistory(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Staging history')
    const repo = await requireRepository(query, request.signal)
    const backend = repo.backend
    if (backend.capabilities.stageOps !== true || typeof backend.replayStage !== 'function') {
      throw stageHistoryError('unavailable')
    }
    const { action, id } = body
    if (action !== 'undo' && action !== 'redo') throw badRequest('action must be undo or redo.')
    if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)) {
      throw badRequest('id must identify a staging history entry.')
    }
    await backend.require(request.signal)
    const runReplay = backend.replayStage
    return runWrite(repo, request, () => runReplay.call(backend, repo.root, { action, id }, request.signal), { stageHistory: true })
  }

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
  function wrap(key: string, handler: RouteHandler): RouteHandler {
    return async function route(request: Request): Promise<Response> {
      try {
        const query = new URL(request.url).searchParams
        // Operation history already uses `view` for its before/after selector.
        const operation = key === 'operationDetail' && query.getAll('view').length === 1 && query.get('view') !== 'git-readonly'
        if (query.has('viewKey') || (query.has('view') && !operation)) return await gitView(key, request, query)
        return await handler(request)
      } catch (error) {
        if (isAbortError(error) || key !== 'fetch' && request.signal.aborted) throw error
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
    overview, activity, watch, status, untracked, diff, file, editFile, saveFile, organizeFiles, tree, treeSearch, contentSearch, compare, log, commit, avatar, stash, stashCheck, stashOp,
    turn, fetch, sync, branches, refs, remoteTags, remotes, switchBranch, branchOp, tagOp, commitOp, changeImpact, changeOp, nameImpact, nameOp,
    operations, operationDetail, recovery, revisionImpact, revisionOp, snapshotImpact, recordSnapshot, worktreeOp,
    stage, stageHistory,
  }
  return Object.fromEntries(
    Object.entries(raw).map(([key, handler]) => [key, wrap(key, handler)]),
  ) as unknown as VcsRouteHandlers
}

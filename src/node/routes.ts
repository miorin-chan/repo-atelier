/**
 * The engine's HTTP surface: one exact path per route, each with its methods.
 *
 * A read follows the client request and stops when the client leaves; a write
 * runs to completion once started, bounded only by the engine lifetime, so a
 * closed panel never cuts a push, fast-forward, or switch short.
 */

import type { AtelierHost } from './host.js'
import { createHandlers } from './handlers.js'
import type { VcsRouteHandlers } from './handlers.js'
import type { BackendRegistry } from './vcs/index.js'
import { createWatchHub } from './watch.js'
import type { WatchHub } from './watch.js'

/** The methods a route can own. */
export type RouteMethod = 'GET' | 'POST'

/** How a route's abort signal and lifetime are scoped. */
export type HandlerLifetime = 'request' | 'engine' | 'stream' | 'managed'

/** Per-handler execution and temporary-Git-view policy. */
export interface HandlerPolicy {
  readonly lifetime: HandlerLifetime
  /** Query parameters permitted by the temporary read-only Git view; omitted means disallowed. */
  readonly gitViewFields?: readonly string[]
  /** True when the route defines its own non-Git-view `view` query parameter. */
  readonly ownViewParam?: true
}

/** Exhaustive per-handler policies matching every key of {@link VcsRouteHandlers}. */
export const HANDLER_POLICIES = {
  repositories: { lifetime: 'request' },
  repositoryConfig: { lifetime: 'request' },
  repositoryPreview: { lifetime: 'request' },
  repositoryScan: { lifetime: 'request' },
  saveRepositoryConfig: { lifetime: 'engine' },
  saveBatchScope: { lifetime: 'engine' },
  overview: { lifetime: 'request' },
  activity: { lifetime: 'request' },
  watch: { lifetime: 'stream', gitViewFields: ['client'] },
  status: { lifetime: 'request', gitViewFields: ['probe', 'readOnly'] },
  untracked: { lifetime: 'request', gitViewFields: ['path'] },
  diff: { lifetime: 'request', gitViewFields: ['scope', 'path', 'oldPath', 'rev', 'fileVersion'] },
  file: { lifetime: 'request', gitViewFields: ['scope', 'path', 'rev', 'fileVersion'] },
  editFile: { lifetime: 'request' },
  saveFile: { lifetime: 'engine' },
  organizeFiles: { lifetime: 'engine' },
  tree: { lifetime: 'request', gitViewFields: ['scope', 'rev', 'path'] },
  treeSearch: { lifetime: 'request', gitViewFields: ['scope', 'rev', 'query'] },
  contentSearch: { lifetime: 'request', gitViewFields: ['scope', 'rev', 'query'] },
  compare: { lifetime: 'request' },
  log: { lifetime: 'request', gitViewFields: ['ref', 'limit', 'skip', 'historyVersion'] },
  operations: { lifetime: 'request' },
  operationDetail: { lifetime: 'request', ownViewParam: true },
  recovery: { lifetime: 'engine' },
  commit: { lifetime: 'request', gitViewFields: ['sha'] },
  avatar: { lifetime: 'request' },
  stash: { lifetime: 'request' },
  stashCheck: { lifetime: 'request' },
  stashOp: { lifetime: 'engine' },
  turn: { lifetime: 'request' },
  fetch: { lifetime: 'managed' },
  sync: { lifetime: 'engine' },
  branches: { lifetime: 'request' },
  refs: { lifetime: 'request', gitViewFields: ['kind', 'search', 'offset', 'name'] },
  remoteTags: { lifetime: 'request' },
  remotes: { lifetime: 'request' },
  switchBranch: { lifetime: 'engine' },
  branchOp: { lifetime: 'engine' },
  tagOp: { lifetime: 'engine' },
  commitOp: { lifetime: 'engine' },
  changeImpact: { lifetime: 'request' },
  changeOp: { lifetime: 'engine' },
  snapshotImpact: { lifetime: 'request' },
  recordSnapshot: { lifetime: 'engine' },
  nameImpact: { lifetime: 'request' },
  nameOp: { lifetime: 'engine' },
  revisionImpact: { lifetime: 'request' },
  revisionOp: { lifetime: 'engine' },
  worktreeOp: { lifetime: 'engine' },
  stage: { lifetime: 'engine' },
  stageHistory: { lifetime: 'engine' },
} as const satisfies Readonly<Record<keyof VcsRouteHandlers, HandlerPolicy>>

/** Map each method on one path to its handler key. */
type RouteHandlers = Readonly<Partial<Record<RouteMethod, keyof VcsRouteHandlers>>>

/** Every route path with the handler each method runs. */
export const ATELIER_ROUTES: readonly (readonly [string, RouteHandlers])[] = [
  ['/api/vcs.repositories', { GET: 'repositories' }],
  ['/api/vcs.repository-config', { GET: 'repositoryConfig', POST: 'saveRepositoryConfig' }],
  ['/api/vcs.batch-scope', { POST: 'saveBatchScope' }],
  ['/api/vcs.repository-preview', { GET: 'repositoryPreview' }],
  ['/api/vcs.repository-scan', { GET: 'repositoryScan' }],
  ['/api/vcs.overview', { GET: 'overview' }],
  ['/api/vcs.activity', { GET: 'activity' }],
  ['/api/vcs.watch', { GET: 'watch' }],
  ['/api/vcs.status', { GET: 'status' }],
  ['/api/vcs.branches', { GET: 'branches' }],
  ['/api/vcs.refs', { GET: 'refs' }],
  ['/api/vcs.remote-tags', { POST: 'remoteTags' }],
  ['/api/vcs.remotes', { GET: 'remotes' }],
  ['/api/vcs.untracked', { GET: 'untracked' }],
  ['/api/vcs.diff', { GET: 'diff' }],
  ['/api/vcs.file', { GET: 'file' }],
  ['/api/vcs.edit', { GET: 'editFile', POST: 'saveFile' }],
  ['/api/vcs.files', { POST: 'organizeFiles' }],
  ['/api/vcs.tree', { GET: 'tree' }],
  ['/api/vcs.tree-search', { GET: 'treeSearch' }],
  ['/api/vcs.content-search', { GET: 'contentSearch' }],
  ['/api/vcs.compare', { GET: 'compare' }],
  ['/api/vcs.log', { GET: 'log' }],
  ['/api/vcs.operations', { GET: 'operations' }],
  ['/api/vcs.operation', { GET: 'operationDetail' }],
  ['/api/vcs.recovery', { POST: 'recovery' }],
  ['/api/vcs.commit', { GET: 'commit' }],
  ['/api/vcs.avatar', { GET: 'avatar' }],
  ['/api/vcs.stash', { GET: 'stash', POST: 'stashOp' }],
  ['/api/vcs.stash-check', { GET: 'stashCheck' }],
  ['/api/vcs.turn', { GET: 'turn' }],
  ['/api/vcs.fetch', { POST: 'fetch' }],
  ['/api/vcs.sync', { POST: 'sync' }],
  ['/api/vcs.switch', { POST: 'switchBranch' }],
  ['/api/vcs.branch', { POST: 'branchOp' }],
  ['/api/vcs.tag', { POST: 'tagOp' }],
  ['/api/vcs.commit-op', { POST: 'commitOp' }],
  ['/api/vcs.change', { GET: 'changeImpact', POST: 'changeOp' }],
  ['/api/vcs.snapshot', { GET: 'snapshotImpact', POST: 'recordSnapshot' }],
  ['/api/vcs.name', { GET: 'nameImpact', POST: 'nameOp' }],
  ['/api/vcs.revision', { GET: 'revisionImpact', POST: 'revisionOp' }],
  ['/api/vcs.worktree', { POST: 'worktreeOp' }],
  ['/api/vcs.stage', { POST: 'stage' }],
  ['/api/vcs.stage-history', { POST: 'stageHistory' }],
]

/** One registered path. */
export interface AtelierRoute {
  path: string
  methods: RouteMethod[]
  fetch(request: Request): Promise<Response>
}

/** The shared state the routes run with. */
export interface AtelierRoutesOptions {
  /** Backend instances by VCS id. */
  backends?: BackendRegistry
  /** The refresh-signal hub. */
  watchHub?: WatchHub
  /** Engine lifetime: aborting it stops reads and in-flight writes. */
  signal: AbortSignal
}

/** Build every route over one host, binding each request to the engine lifetime. */
export function createAtelierRoutes(host: AtelierHost, { backends, signal, watchHub = createWatchHub(host, { signal }) }: AtelierRoutesOptions): AtelierRoute[] {
  const handlers = createHandlers(host, { ...(backends === undefined ? {} : { backends }), watchHub, signal })
  return ATELIER_ROUTES.map(([path, byMethod]) => ({
    path,
    methods: Object.keys(byMethod) as RouteMethod[],
    async fetch(request: Request): Promise<Response> {
      const key = byMethod[request.method as RouteMethod]
      if (key === undefined) throw new Error(`no handler for ${request.method}`)
      // Stream and managed handlers own the original request lifetime.
      const { lifetime } = HANDLER_POLICIES[key]
      if (lifetime === 'stream' || lifetime === 'managed') return handlers[key](request)
      const read = lifetime === 'request'
      const response = await handlers[key](new Request(request, {
        signal: read ? AbortSignal.any([request.signal, signal]) : signal,
      }))
      // Node's Request forwards aborts through a weak reference. Retain the
      // original through the last read and discard a response racing cancellation.
      if (read) request.signal.throwIfAborted()
      return response
    },
  }))
}

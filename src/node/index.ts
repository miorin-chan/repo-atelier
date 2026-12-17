/**
 * Repo Atelier Node engine: Git and Jujutsu backends, repository discovery,
 * staging and writes, refresh signals, and the HTTP routes, all running on the
 * host ports in `host.ts`.
 */

export type * from './host.js'
export { ATELIER_ROUTES, createAtelierRoutes } from './routes.js'
export type { AtelierRoute, AtelierRoutesOptions, RouteMethod } from './routes.js'
export { createHandlers } from './handlers.js'
export type { CreateHandlersOptions, RouteHandler, VcsRouteHandlers } from './handlers.js'
export { createWatchHub } from './watch.js'
export type { WatchHub, WatchHubOptions } from './watch.js'
export { createBackends } from './vcs/index.js'
export type { BackendRegistry, VcsBackend, VcsHead } from './vcs/index.js'
export { findEnclosingRepository } from './repositories.js'
export type { EnclosingRepository } from './repositories.js'

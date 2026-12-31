/**
 * Engine entry points over fixture contexts.
 *
 * Fixtures describe each scope as a session with `header.cwd`, optionally a
 * `workingDirectory` service naming its current directory, turn summaries
 * through `workspaceChanges` (or `get('workspaceChanges')`), and route
 * registration through `connection.fetch` and `effect`.
 */

import { createAtelierRoutes, createHandlers as createEngineHandlers } from '../../dist/node/index.js'

/** The service one fixture context provides under `name`. */
function service(ctx: any, name: string): any {
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
}

/** An Atelier host over one fixture context; `turnTracker` supplies recorded turn heads. */
export function testHost(ctx: any, turnTracker?: any) {
  return {
    fs: ctx.fs,
    subprocess: ctx.subprocess,
    scopes: {
      get(id: string) {
        const session = ctx.sessions?.get(id)
        if (session === undefined) return undefined
        const cwd = session?.header?.cwd
        return { cwd: typeof cwd === 'string' ? cwd : undefined }
      },
      directories() {
        const workingDirectory = service(ctx, 'workingDirectory')
        return [...new Set((ctx.sessions?.list?.() ?? [])
          .flatMap((session: any) => [session.header.cwd, workingDirectory?.get(session)]))]
          .filter(path => path !== undefined) as string[]
      },
    },
    turns: {
      ...(turnTracker === undefined
        ? {}
        : { head: (scope: string, turn: number, signal?: AbortSignal) => turnTracker.read(scope, turn, signal) }),
      summary(scope: string, seq: number) {
        const workspaceChanges = service(ctx, 'workspaceChanges')
        return typeof workspaceChanges?.summary === 'function' ? workspaceChanges.summary(scope, seq) : undefined
      },
    },
    ...(ctx.web === undefined ? {} : { web: ctx.web }),
    ...(ctx.logger === undefined ? {} : { logger: { warn: (message: string) => ctx.logger?.warn?.(message) } }),
  }
}

/** Route handlers over one fixture context. */
export function createHandlers(ctx: any, { turnTracker, ...options }: any = {}) {
  return createEngineHandlers(testHost(ctx, turnTracker), options)
}

/** Register every route through the fixture's `connection.fetch`, ending them through its `effect` cleanups. */
export function applyTestHost(ctx: any): void {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  for (const route of createAtelierRoutes(testHost(ctx), { signal: lifetime.signal })) {
    ctx.effect(() => ctx.connection.fetch.register(route))
  }
}

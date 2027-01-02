/**
 * Operation-guarded route handlers extracted from `handlers.ts`: change,
 * snapshot, recovery, revision, name, and worktree lifecycle routes.
 */

import { isAbsolute } from 'node:path'

import { loadRepositoriesConfig, requireCwdTarget } from '@miorin/workspace-repositories/node'

import { badRequest, json, VcsError } from '../core/errors.js'
import { canonicalDirectory } from './contain.js'
import { isFingerprint } from './digest.js'
import type { HandlerContext, RepositoryTarget, RequestScope, RouteHandler } from './handlers.js'
import { hasGitMarker } from './jj/worktrees.js'
import { recoveryRequest } from './operation-request.js'
import { isFullSha, sameRepoPath, validateSha } from './paths.js'
import { refIdentity } from './ref-requests.js'
import { findEnclosingRepository } from './repositories.js'
import { changeRequest, nameQuery } from './request-parsers.js'
import { parseRevisionQuery, parseRevisionWrite } from './revision-request.js'
import type { Worktree } from './vcs/index.js'
import { REFS, REPOSITORIES } from './watch-repository.js'
import {
  newWorktreePath, worktreeInUse, worktreeSessionDirectories,
  type RecheckTarget, type WorktreeChange,
} from './worktree-ops.js'

export interface OperationRouteHandlers {
  writeContext(scope: RequestScope, repo: RepositoryTarget, signal: AbortSignal, store?: string): Promise<string>
  changeImpact: RouteHandler
  changeOp: RouteHandler
  snapshotImpact: RouteHandler
  recordSnapshot: RouteHandler
  recovery: RouteHandler
  revisionImpact: RouteHandler
  revisionOp: RouteHandler
  nameImpact: RouteHandler
  nameOp: RouteHandler
  worktreeOp: RouteHandler
}

export function createOperationRouteHandlers({
  ctx,
  requireScope,
  requireRepository,
  requireRepositoryMatch,
  repositoryTarget,
  writeTarget,
  runWrite,
  readWrite,
  invalidateDiscovery,
}: HandlerContext): OperationRouteHandlers {
  const creating = new Set<string>()

  async function writeContext({ cwd, scopeId, kind }: RequestScope, repo: RepositoryTarget, signal: AbortSignal, store?: string) {
    if (repo.vcs !== 'jujutsu') return ''
    const colocated = await hasGitMarker(ctx, repo.root, signal)
    if (!colocated && !store) return ''
    const config = await loadRepositoriesConfig(ctx.fs, await requireCwdTarget(ctx.fs, cwd, signal), signal)
    if (config.error) throw new VcsError('worktree-protected', 'Could not verify the repository configuration.')
    return JSON.stringify([kind, scopeId, cwd, repo.root, store, colocated, config.revision])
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
      || typeof workspace !== 'string' || !workspace || !isFingerprint(fingerprint)) {
      throw badRequest('Review the working copy before recording it.')
    }
    const { signal } = request
    const operation = await changeTarget(query, body.selected, body.head, signal)
    const { repo: { root, backend }, head } = operation
    if (!backend.recordSnapshot) throw badRequest('Snapshotting is unavailable.')
    return operationWrite(request, query, operation, changed => backend.recordSnapshot!(
      { root, head, context: operation.context, workspace, fingerprint }, signal, changed, changed.recheck), result => result.changed)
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
      || typeof workspace !== 'string' || !workspace || !isFingerprint(fingerprint)) {
      throw badRequest('Review the name and target before submitting.')
    }
    const input = nameQuery(body.action, body.target, body.selected, body.name)
    const operation = await operationTarget(query, request.signal)
    const { repo } = operation
    if (!repo.backend.nameOp) throw badRequest('This repository cannot name changes.')
    return operationWrite(request, query, operation, changed => repo.backend.nameOp!(repo.root,
      { ...input, workspace, head, fingerprint }, request.signal, changed, operation.context))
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

    let mutated = false
    const changed = () => {
      mutated = true
      void invalidateDiscovery(cwd, signal)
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

  return {
    writeContext,
    changeImpact,
    changeOp,
    snapshotImpact,
    recordSnapshot,
    recovery,
    revisionImpact,
    revisionOp,
    nameImpact,
    nameOp,
    worktreeOp,
  }
}

/**
 * Git-oriented route handlers extracted from `handlers.ts`: stash, fetch,
 * sync, branches, refs, tags, commits, and staging.
 */

import { abortError, badRequest, isAbortError, isRecord, json, VcsError } from '../core/errors.js'
import type { FetchAnswer } from '../core/fetch-schedule.js'
import type { PublishTarget } from '../core/protocol.js'
import { AUTO_FETCH_TIMEOUT_MS } from './git/fetch.js'
import { stageHistoryError } from './git/index-transaction.js'
import { stagingUnsupported } from './git/staging.js'
import { requireStashSha } from './git/stash.js'
import type { SyncMode } from './git/sync.js'
import type { HandlerContext, RouteHandler } from './handlers.js'
import { branchRequest, isRefName, refIdentity, refQuery, tagRequest } from './ref-requests.js'
import { parseCommitOpTarget, parseStageTarget, parseStashOpTarget } from './request-parsers.js'
import { HISTORY, REFS } from './watch-repository.js'

const BRANCH_HISTORY_ACTIONS = new Set(['rename', 'merge', 'rebase', 'checkout-remote', 'merge-remote', 'pull-remote'])
const SYNC_MODES = new Set<SyncMode>(['sync', 'pull', 'pull-rebase', 'push'])

export interface GitRouteHandlers {
  stash: RouteHandler
  stashCheck: RouteHandler
  stashOp: RouteHandler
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
  stage: RouteHandler
  stageHistory: RouteHandler
}

export function createGitRouteHandlers({
  fetchSchedule,
  watchHub,
  lifetime,
  requireRepository,
  writeTarget,
  runWrite,
  readWrite,
}: HandlerContext): GitRouteHandlers {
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
    const target = parseCommitOpTarget(body)
    await backend.require(request.signal)
    const runCommitOp = backend.commitOp
    return runWrite(repo, request, () => runCommitOp.call(backend, repo.root, target, request.signal), {
      considerHistory: target.action !== 'tag' && (target.action !== 'branch' || target.checkout),
      domains: target.action === 'tag' || (target.action === 'branch' && !target.checkout) ? [HISTORY] : REFS,
    })
  }

  /** Handle `POST /api/vcs.stash`; resolve selectors and repeat preflight inside runWrite. */
  async function stashOp(request: Request): Promise<Response> {
    const { body, query } = await readWrite(request, 'Stash actions')
    const repo = await requireRepository(query, request.signal)
    const { backend, root } = repo
    const run = backend.stashOp
    if (!backend.capabilities.stashOps || run === undefined) throw badRequest('This repository has no stash actions.')

    const target = parseStashOpTarget(body)
    await backend.require(request.signal)
    let changed = false
    return runWrite(repo, request, async () => {
      try {
        return await run.call(backend, root, target, request.signal)
      } catch (error) {
        changed = target.action !== 'drop' && error instanceof VcsError
          && (error.code === 'stash-conflict' || error.code === 'stash-failed')
        throw error
      }
    }, { domains: target.action === 'drop' ? [HISTORY] : REFS, considerHistory: true, changed: succeeded => succeeded || changed })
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
    const target = parseStageTarget(body)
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

  return {
    stash,
    stashCheck,
    stashOp,
    fetch,
    sync,
    branches,
    refs,
    remoteTags,
    remotes,
    switchBranch,
    branchOp,
    tagOp,
    commitOp,
    stage,
    stageHistory,
  }
}

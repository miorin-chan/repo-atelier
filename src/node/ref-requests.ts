/** Decode only the fields used by the selected operation. Never pass raw bodies to Git. */
import { badRequest, isRecord } from '../core/errors.js'
import type { ExpectedCheckout } from '../core/protocol.js'
import type { BranchManagementRequest, MergeChoice, RefIdentity, RefQuery, TagRequest } from '../core/refs.js'
import type { GitBranchRequest } from './git/branch-ops.js'
import { isFullSha } from './paths.js'

export function isRefName(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 255
    && !/[\u0000-\u0020\u007f]/u.test(value) && !value.startsWith('-')
}

function name(value: unknown): string {
  if (!isRefName(value)) throw badRequest('Choose a valid name.')
  return value
}

function oid(value: unknown): string {
  if (!isFullSha(value)) throw badRequest('A full object ID is required.')
  return value
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw badRequest('Expected a boolean choice.')
  return value
}

function fullRef(value: unknown, allowTags: boolean): string {
  if (typeof value !== 'string') throw badRequest('A full ref is required.')
  const parts = /^refs\/(heads|remotes|tags)\/(.+)$/u.exec(value)
  if (!parts || !isRefName(parts[2]) || (!allowTags && parts[1] === 'tags')) throw badRequest('Invalid ref namespace.')
  return value
}

export function refIdentity(value: unknown, allowTags = true): RefIdentity {
  if (!isRecord(value)) throw badRequest('Choose a ref and its expected object.')
  return { ref: fullRef(value.ref, allowTags), oid: oid(value.oid) }
}

/** This identifies the displayed receiver. It never selects a directory or a Git argument. */
export function expectedCheckout(value: unknown): ExpectedCheckout {
  if (!isRecord(value) || typeof value.worktree !== 'string' || value.worktree === ''
    || typeof value.ref !== 'string' || !value.ref.startsWith('refs/heads/') || !isFullSha(value.head)) {
    throw badRequest('expected must identify the worktree, full branch ref and HEAD commit.')
  }
  return { worktree: value.worktree, ref: `refs/heads/${name(value.ref.slice('refs/heads/'.length))}`, head: value.head }
}

export function refQuery(query: URLSearchParams): RefQuery {
  const kind = query.get('kind')
  if (kind !== 'branch' && kind !== 'remote' && kind !== 'tag') throw badRequest('Choose a ref kind.')
  const search = query.get('search') ?? ''
  const offset = query.get('offset') ?? '0'
  if (search.length > 255 || /[\u0000-\u001f\u007f]/u.test(search) || !/^\d{1,9}$/u.test(offset)) {
    throw badRequest('Invalid name search or offset.')
  }
  const result: RefQuery = { kind, offset: Number(offset), search }
  if (query.has('name')) {
    if (search || result.offset) throw badRequest('Exact refs do not take search or offset.')
    result.name = name(query.get('name'))
  }
  if (query.has('base')) {
    if (kind !== 'branch' || !result.name) throw badRequest('Choose one branch to compare.')
    result.base = fullRef(query.get('base'), false)
  }
  return result
}

function upstream(value: unknown): string | null {
  return value === null ? null : name(value)
}

export function mergeChoice(value: unknown = 'default'): MergeChoice {
  if (value === 'default' || value === 'ff-only' || value === 'no-ff' || value === 'no-ff-pause' || value === 'squash') return value
  throw badRequest('Unknown merge strategy.')
}

export function branchRequest(body: Record<string, unknown>): GitBranchRequest | BranchManagementRequest {
  const { action } = body
  const branch = name(body.branch)
  const tip = body.expectedTip === undefined ? {} : { expectedTip: oid(body.expectedTip) }
  switch (action) {
    case 'rename': return { action, branch, ...tip, name: name(body.name) }
    case 'push': return { action, branch, ...tip,
      expectedUpstream: body.expectedUpstream === undefined ? undefined : name(body.expectedUpstream) }
    case 'delete': return { action, branch, expectedTip: oid(body.expectedTip), base: refIdentity(body.base, false),
      force: body.force === undefined ? false : flag(body.force) }
    case 'delete-remote': return { action, branch, remote: name(body.remote), expectedTip: oid(body.expectedTip) }
    case 'checkout-remote': {
      const local = name(body.local)
      if (body.fastForward !== undefined && flag(body.fastForward)) return {
        action, branch, ...tip, local, fastForward: true, localTip: oid(body.localTip), localCurrent: flag(body.localCurrent),
      }
      if (body.localTip !== undefined || body.localCurrent !== undefined) throw badRequest('Choose a fast-forward for an existing branch.')
      return { action, branch, ...tip, local, fastForward: false }
    }
    case 'merge': case 'merge-remote': case 'pull-remote':
      return { action, branch, ...tip, strategy: mergeChoice(body.strategy), expected: expectedCheckout(body.expected) }
    case 'rebase': return { action, branch, ...tip, expected: expectedCheckout(body.expected) }
    case 'push-to': return { action, branch, expectedTip: oid(body.expectedTip), remote: name(body.remote),
      destination: name(body.destination), setUpstream: flag(body.setUpstream), expectedUpstream: upstream(body.expectedUpstream) }
    case 'set-upstream': return { action, branch, expectedTip: oid(body.expectedTip),
      upstream: upstream(body.upstream), expectedUpstream: upstream(body.expectedUpstream) }
    case 'create-local': return { action, branch, expectedTip: oid(body.expectedTip), local: name(body.local),
      track: flag(body.track), checkout: flag(body.checkout) }
    case 'fast-forward': return { action, branch, expectedTip: oid(body.expectedTip), local: name(body.local), localTip: oid(body.localTip) }
    default: throw badRequest('Unknown branch action.')
  }
}

export function tagRequest(body: Record<string, unknown>): TagRequest {
  const { action } = body
  const tag = name(body.tag)
  const expectedTip = oid(body.expectedTip)
  switch (action) {
    case 'delete': return { action, tag, expectedTip }
    case 'push': case 'fetch': case 'delete-remote': return { action, tag, expectedTip, remote: name(body.remote) }
    case 'rename': return { action, tag, expectedTip, name: name(body.name), resign: body.resign === undefined ? false : flag(body.resign) }
    case 'move': return { action, tag, expectedTip, sha: oid(body.sha), resign: body.resign === undefined ? false : flag(body.resign) }
    default: throw badRequest('Unknown tag action.')
  }
}

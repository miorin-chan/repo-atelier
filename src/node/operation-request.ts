import { badRequest } from '../core/errors.js'
import type { OperationQuery, OperationSelection, OperationView, RecoveryAction, RecoveryQuery, RecoveryWrite } from '../core/operations.js'
import type { VcsCapabilities } from '../core/capabilities.js'
import { isFullSha } from './paths.js'

type Source = VcsCapabilities['operationHistory']
const digest = /^[0-9a-f]{64}$/u
const operationId = /^[0-9a-f]{128}$/u

function invalid() {
  return badRequest('Choose a valid operation and its matching options.')
}

function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value)
}

function selection({ id, selector, parent }: Record<string, unknown>, source: Source): OperationSelection {
  if (typeof id !== 'string') throw invalid()
  if (source === 'git' && digest.test(id) && parent === undefined && text(selector, 1100)
    && /^(?:HEAD|refs\/(?:heads|remotes)\/.+)@\{(?:0|[1-9]\d{0,8})\}$/u.test(selector)) return { id, selector }
  if (source === 'jj' && operationId.test(id) && selector === undefined) {
    if (parent === undefined) return { id }
    if (typeof parent === 'string' && operationId.test(parent)) return { id, parent }
  }
  throw invalid()
}

function page(query: URLSearchParams, fields: string[]) {
  const allowed = ['repo', 'worktree', 'scopeId', 'skip', 'limit', ...fields]
  for (const key of query.keys()) if (!allowed.includes(key) || query.getAll(key).length !== 1) throw invalid()
  const skip = query.get('skip') ?? '0'
  const limit = query.get('limit') ?? '50'
  if (!/^\d{1,6}$/u.test(skip) || Number(skip) > 100_000 || !/^\d{1,3}$/u.test(limit)
    || Number(limit) < 1 || Number(limit) > 200) throw invalid()
  return { skip: Number(skip), limit: Number(limit) }
}

export function operationQuery(query: URLSearchParams): OperationQuery {
  const result: OperationQuery = page(query, ['filter', 'search', 'anchor'])
  const { filter, search, anchor } = Object.fromEntries(query)
  if (filter) {
    if (!text(filter, 1024)) throw invalid()
    result.filter = filter
  }
  if (search) {
    if (!text(search, 200)) throw invalid()
    result.search = search
  }
  if (anchor !== undefined) {
    if (!digest.test(anchor)) throw invalid()
    result.anchor = anchor
  }
  if (result.skip && !result.anchor) throw invalid()
  return result
}

export function operationView(query: URLSearchParams, source: Source): OperationView {
  const { view } = Object.fromEntries(query)
  if (view !== 'diff' && view !== 'before' && view !== 'after' && view !== 'compareBefore' && view !== 'compareAfter') throw invalid()
  return { ...page(query, ['id', 'selector', 'parent', 'view']), ...selection(Object.fromEntries(query), source), view }
}

function recoveryAction({ action, name, side, sha }: Record<string, unknown>, source: Source): RecoveryAction {
  if (source === 'jj' && (action === 'undo' || action === 'redo' || action === 'revert' || action === 'restore')) return { action }
  if (side !== 'before' && side !== 'after') throw invalid()
  if (source === 'git' && action === 'moveBranch') return { action, side }
  if (!text(name, 1024)) throw invalid()
  if (source === 'git' && action === 'branch') return { action, name, side }
  if (source === 'jj' && action === 'bookmark' && isFullSha(sha) && !/^0+$/u.test(sha)) return { action, name, side, sha }
  throw invalid()
}

export function recoveryRequest(body: Record<string, unknown>, source: Source): RecoveryQuery | RecoveryWrite {
  const input = { ...selection(body, source), ...recoveryAction(body, source) }
  const fields = ['scopeId', 'repo', 'selected', 'fingerprint', ...Object.keys(input)]
  if (Object.keys(body).some(key => !fields.includes(key))) throw invalid()
  const { fingerprint } = body
  if (fingerprint === undefined) return input
  if (typeof fingerprint !== 'string' || !digest.test(fingerprint)) throw invalid()
  return { ...input, fingerprint }
}

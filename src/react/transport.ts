/**
 * Lightweight HTTP transport primitives shared by the full panel client
 * (`api.ts`) and startup-only readers (`turn-summary.ts`), so early host
 * surfaces never pull the full API validator layer into the entry bundle.
 */

import type { MergeReason } from '../core/errors.js'
import { UNRECORDED_SAMPLE_MAX } from '../core/files.js'
import type { StashBlock, StashBlockInfo, StashPaths } from '../core/stash-types.js'
import { isRecord } from './state-schema.js'

const STASH_BLOCK_REASONS: Readonly<Record<StashBlock, true>> = {
  operation: true,
  conflict: true,
  overwrite: true,
  'untracked-exists': true,
  'index-conflict': true,
  dirty: true,
}

/** Read typed fields from a Host failure; unknown or incomplete payloads stay generic. */
export function stashFailureFields(error: Record<string, unknown> | undefined): { stashBlock?: StashBlockInfo; stashPaths?: StashPaths } {
  if (error === undefined) return {}
  const { code, reason, paths, pathsTruncated } = error
  if (!Array.isArray(paths) || !paths.every(path => typeof path === 'string') || typeof pathsTruncated !== 'boolean') return {}
  if (code === 'stash-blocked' && typeof reason === 'string' && Object.hasOwn(STASH_BLOCK_REASONS, reason)) {
    return { stashBlock: { reason: reason as StashBlock, paths, pathsTruncated } }
  }
  return code === 'stash-conflict' ? { stashPaths: { paths, pathsTruncated } } : {}
}

/** One query value a request may carry. */
export type QueryParam = string | number | string[] | undefined | null

/** Query values by name. */
export type QueryParams = Record<string, QueryParam>

/** The parts of a thrown failure the panel reads. */
export interface ApiFailure {
  readonly name?: string
  readonly code?: string
  readonly message?: string
  readonly status?: number
  readonly currentRef?: string | null
  readonly currentHead?: string | null
  readonly mergeReason?: MergeReason
  /** Present when a targeted pull fetched the branch but did not confirm a successful merge. */
  readonly fetched?: string | null
  /** The file or directory the Host names as the reason. */
  readonly path?: string
  /** Original relative paths of retained deletions, when available. */
  readonly paths?: string[]
  readonly affectedWorkspaces?: string[]
  /** The host verified a completed snapshot before a later step failed. */
  readonly snapshotRecorded?: true
  readonly stashBlock?: StashBlockInfo
  readonly stashPaths?: StashPaths
}

/**
 * Read a caught value as a failure.
 *
 * The value is thrown by the transport, a JSON decode, or the Host's error
 * response; the panel only ever inspects these fields.
 */
export function failureOf(error: unknown): ApiFailure {
  return typeof error === 'object' && error !== null ? error as ApiFailure : {}
}

/** A failed Host request with its stable error code. */
export class ApiError extends Error {
  /** Host error code. */
  readonly code: string
  /** HTTP status. */
  readonly status: number
  readonly currentRef?: string | null
  readonly currentHead?: string | null
  readonly mergeReason?: MergeReason
  readonly fetched?: string | null
  readonly path?: string
  readonly paths?: string[]
  readonly affectedWorkspaces?: string[]
  readonly snapshotRecorded?: true
  readonly stashBlock?: StashBlockInfo
  readonly stashPaths?: StashPaths

  constructor(code: string, message: string, status: number, error?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    if (error?.snapshotRecorded === true) this.snapshotRecorded = true
    if (code === 'worktree-protected' && Array.isArray(error?.affectedWorkspaces)) {
      this.affectedWorkspaces = error.affectedWorkspaces.filter(name => typeof name === 'string' && name !== '')
    }
    if (typeof error?.path === 'string') this.path = error.path
    if (code === 'worktree-trash' && Array.isArray(error?.paths)) {
      this.paths = error.paths.slice(0, UNRECORDED_SAMPLE_MAX).filter((path): path is string => typeof path === 'string' && path !== '')
    }
    if (typeof error?.currentRef === 'string' || error?.currentRef === null) this.currentRef = error.currentRef
    if (typeof error?.currentHead === 'string' || error?.currentHead === null) this.currentHead = error.currentHead
    const reason = error?.mergeReason
    if (reason === 'conflict' || reason === 'ff-only' || reason === 'verify-signatures') this.mergeReason = reason
    if (typeof error?.fetched === 'string' || error?.fetched === null) this.fetched = error.fetched
    Object.assign(this, stashFailureFields(error))
  }
}

/** Build the query string for one request. */
export function queryString(params: QueryParams): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, item)
    } else search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : `?${text}`
}

/** Whether an async failure came from an AbortSignal cancellation. */
export function isAborted(error: unknown, signal?: AbortSignal): boolean {
  const failure = failureOf(error)
  return failure.name === 'AbortError' || failure.code === 'ABORT_ERR' || signal?.aborted === true
}

/** Normalize a cancelled request to an `AbortError`. */
export function toAbortError(error: unknown): unknown {
  if (failureOf(error).name === 'AbortError') return error
  return new DOMException('The request was aborted.', 'AbortError')
}

/** Decode one Host JSON answer, turning a non-2xx status into an {@link ApiError}. */
export async function decodeJsonResponse(
  response: Response,
  signal?: AbortSignal,
  writing = false,
): Promise<Record<string, unknown>> {
  let body: unknown = null
  let bodyFailed = false
  try {
    body = await response.json()
  } catch (error) {
    if (isAborted(error, signal)) throw toAbortError(error)
    // A body-less failure still carries its HTTP status.
    bodyFailed = true
  }
  if (signal?.aborted === true) throw toAbortError(signal.reason)
  if (!response.ok) {
    const error = isRecord(body) ? body.error : undefined
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'internal'
    const message = isRecord(error) && typeof error.message === 'string' ? error.message : `Request failed (${response.status}).`
    const details = isRecord(error) ? { ...error, snapshotRecorded: writing && error.snapshotRecorded === true } : undefined
    throw new ApiError(code, message, response.status, details)
  }
  if (bodyFailed || body === null || typeof body !== 'object') {
    throw new ApiError('internal', 'The version control response could not be read.', response.status)
  }
  return body as Record<string, unknown>
}

export interface JsonGetOptions {
  fetchImpl?: typeof fetch
  base?: string
  signal?: AbortSignal
}

/** Send one GET request with standard credentials, caching, and JSON/error decoding. */
export async function getJson<T = Record<string, unknown>>(
  path: string,
  params: QueryParams,
  { fetchImpl = globalThis.fetch, base = '', signal }: JsonGetOptions = {},
): Promise<T> {
  let response: Response
  try {
    response = await fetchImpl(`${base}${path}${queryString(params)}`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: signal ?? undefined,
    })
  } catch (error) {
    if (isAborted(error, signal)) throw toAbortError(error)
    throw new ApiError('network', 'The version control panel could not reach the Host.', 0)
  }
  return await decodeJsonResponse(response, signal) as T
}

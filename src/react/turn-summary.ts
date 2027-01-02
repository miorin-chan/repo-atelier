/**
 * Fetch-once cache of per-turn repository head and line-diff summaries served
 * by `/api/vcs.turn`.
 *
 * A completed turn's recorded branch / `@` identity and change totals are
 * immutable facts of that turn: once resolved, a record stands for the browser
 * session's lifetime (bounded by LRU eviction of unsubscribed entries) so
 * scrolling Chat or returning from `VCS` paints synchronously without another
 * request. A `404` / `400` / `409` answer marks the turn `'missing'` so a
 * reopened conversation from before a Host restart never polls for gone data.
 */

import { createApi, failureOf, type Api } from './api.js'
import { isRecord } from './state.js'
import type { TurnChangeGroup, TurnRepository } from '../core/protocol.js'

export interface TurnGraphTarget {
  scopeId: string
  graphs: readonly TurnRepository[]
}

/** Most unsubscribed turn summaries kept in memory before the oldest is dropped. */
export const MAX_IDLE_TURN_SUMMARIES = 500

/** The repository head one completed turn recorded. */
export type TurnHead =
  | { kind: 'branch'; name: string }
  | { kind: 'detached' }
  | { kind: 'unborn' }
  | { kind: 'workingCopy'; changeId: string | null }

/** One completed turn's immutable head and change totals. */
export interface TurnSummary {
  head: TurnHead | null
  /** Totals over every recorded file, including both separate review groups. */
  changed: number | null
  added: number | null
  deleted: number | null
  graphs?: readonly TurnRepository[]
  /** Recorded edits ignored by their owning Git checkout. */
  ignored?: TurnChangeGroup
  /** Recorded edits outside both the scope and its listed checkouts. */
  outside?: TurnChangeGroup
}

/** Whether a value is a count: a non-negative safe integer. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Normalize a turn's repository head descriptor from `/api/vcs.turn`. */
export function normalizeTurnHead(value: unknown): TurnHead | null {
  if (!isRecord(value)) return null
  switch (value.kind) {
    case 'branch':
      return typeof value.name === 'string' && value.name !== ''
        ? { kind: 'branch', name: value.name }
        : null
    case 'detached':
      return { kind: 'detached' }
    case 'unborn':
      return { kind: 'unborn' }
    case 'workingCopy':
      return {
        kind: 'workingCopy',
        changeId: typeof value.changeId === 'string' && value.changeId !== '' ? value.changeId : null,
      }
    default:
      return null
  }
}

/** Reserve each original row once and keep both groups within the recorded totals. */
function normalizeGroup(
  value: unknown, totals: { changed: number; added: number; deleted: number }, reserved?: TurnChangeGroup | null,
): TurnChangeGroup | null {
  if (!isRecord(value) || !Array.isArray(value.files)) return null
  const { added, deleted } = value
  if (!isCount(added) || added > totals.added - (reserved?.added ?? 0)
    || !isCount(deleted) || deleted > totals.deleted - (reserved?.deleted ?? 0) || value.files.length === 0) return null
  const seen = new Set(reserved?.files)
  const files: number[] = []
  for (const index of value.files) {
    if (!isCount(index) || index >= totals.changed || seen.has(index)) return null
    seen.add(index)
    files.push(index)
  }
  return { files, added, deleted }
}

/** Normalize a decoded `/api/vcs.turn` answer. */
export function normalizeTurnSummary(value: unknown): TurnSummary | null {
  if (!isRecord(value)) return null
  const answer = value
  const head = normalizeTurnHead(answer.head)
  const changed = answer.changed
  const added = answer.added
  const deleted = answer.deleted
  if (isCount(changed) && isCount(added) && isCount(deleted)) {
    const graphs: TurnRepository[] = []
    const seen = new Set<string>()
    let attributed = 0
    if (Array.isArray(answer.graphs) && answer.graphs.length <= 50) {
      for (const graph of answer.graphs) {
        if (!isRecord(graph) || typeof graph.path !== 'string' || graph.path === '' || seen.has(graph.path)
          || typeof graph.name !== 'string' || graph.name === ''
          || typeof graph.files !== 'number' || !Number.isSafeInteger(graph.files) || graph.files < 1) continue
        seen.add(graph.path)
        attributed += graph.files
        graphs.push({ path: graph.path, name: graph.name, files: graph.files })
      }
    }
    const totals = { changed, added, deleted }
    const outside = normalizeGroup(answer.outside, totals)
    const ignored = normalizeGroup(answer.ignored, totals, outside)
    const remaining = changed - (outside?.files.length ?? 0) - (ignored?.files.length ?? 0)
    return {
      head, changed, added, deleted,
      ...(graphs.length > 0 && attributed <= remaining && { graphs }),
      ...(ignored !== null && { ignored }),
      ...(outside !== null && { outside }),
    }
  }
  const countsAbsent = (changed === null || changed === undefined)
    && (added === null || added === undefined)
    && (deleted === null || deleted === undefined)
  if (countsAbsent && head !== null) {
    return { head, changed: null, added: null, deleted: null }
  }
  return null
}

/** Build the cache key for one `(scopeId, turn, seq)` tuple, or null when invalid. */
function recordKey(scopeId: unknown, turn: unknown, seq: unknown): string | null {
  if (typeof scopeId !== 'string' || scopeId === '') return null
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1) return null
  const validSeq = seq === null || seq === undefined || (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)
  if (!validSeq) return null
  return `${encodeURIComponent(scopeId)}:${turn}:${seq ?? 'none'}`
}

/** Whether a decoded 200 payload is the legitimate empty record for a non-repo turn without changes. */
function isEmptyTurnPayload(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.turn !== undefined && (typeof value.turn !== 'number' || !Number.isSafeInteger(value.turn) || value.turn < 1)) {
    return false
  }
  if (value.head !== null || value.changed !== null || value.added !== null || value.deleted !== null) {
    return false
  }
  return Object.keys(value).every(key => key === 'turn' || key === 'head' || key === 'changed' || key === 'added' || key === 'deleted')
}

/** Whether a failed request indicates that the Host does not hold this turn's summary. */
function isPermanentAbsence(error: unknown): boolean {
  const failure = failureOf(error)
  return failure.code === 'not-found'
    || failure.code === 'bad-request'
    || failure.code === 'no-session'
    || failure.code === 'no-cwd'
    || failure.status === 404
    || failure.status === 400
    || failure.status === 409
}

/** Where one turn's summary read stands. */
type SummaryPhase = 'idle' | 'awaitingSummary' | 'ready' | 'missing' | 'failed'

/** One cached turn summary and its subscribers. */
interface SummaryRecord {
  scopeId: string
  turn: number
  seq: number | null
  phase: SummaryPhase
  summary: TurnSummary | null
  awaitingSummary: AbortController | null
  listeners: Set<() => void>
}

/** Injection seams for the store. */
export interface TurnSummaryStoreOptions {
  /** Session API factory. */
  createApiImpl?: typeof createApi
  /** Idle record cap. */
  maxIdle?: number
}

/** The per-turn summary cache. */
export interface TurnSummaryStore {
  /** Resolved summary for one turn, or null while pending or unavailable. */
  get(scopeId: string, turn: number, seq?: number | null): TurnSummary | null
  /** Subscribe to summary resolution for one turn; returns the unsubscribe function. */
  subscribe(scopeId: string, turn: number, seq: number | null | undefined, listener: () => void): () => void
  /** Trigger a summary read when not already resolved, missing, or in flight. */
  observe(scopeId: string, turn: number, seq?: number | null): void
  /** Clear transient or missing entries on Host connection replacement; settled turns stay valid. */
  reset(): void
  /** Cancel all in-flight reads and drop cached state. */
  dispose(): void
}

/** Create a per-turn summary cache. */
export function createTurnSummaryStore({
  createApiImpl = createApi,
  maxIdle = MAX_IDLE_TURN_SUMMARIES,
}: TurnSummaryStoreOptions = {}): TurnSummaryStore {
  const records = new Map<string, SummaryRecord>()
  const apis = new Map<string, Api>()
  let disposed = false

  /** Reuse one API client per Session. */
  function apiFor(scopeId: string): Api {
    let api = apis.get(scopeId)
    if (api === undefined) {
      api = createApiImpl(scopeId)
      apis.set(scopeId, api)
    }
    return api
  }

  /** Touch or create the record for validated coordinates. */
  function ensure(key: string, scopeId: string, turn: number, seq: number | null | undefined): SummaryRecord {
    let record = records.get(key)
    if (record !== undefined) {
      records.delete(key)
      records.set(key, record)
      return record
    }
    record = {
      scopeId,
      turn,
      seq: seq ?? null,
      phase: 'idle',
      summary: null,
      awaitingSummary: null,
      listeners: new Set(),
    }
    records.set(key, record)
    return record
  }

  /** Drop the oldest unsubscribed records past `maxIdle`. */
  function evictIdle(): void {
    let idle = 0
    for (const record of records.values()) {
      if (record.listeners.size === 0) idle += 1
    }
    for (const [key, record] of records) {
      if (idle <= maxIdle) break
      if (record.listeners.size > 0) continue
      record.awaitingSummary?.abort()
      records.delete(key)
      idle -= 1
    }
  }

  /** Notify subscribers of one record. */
  function notify(record: SummaryRecord): void {
    for (const listener of [...record.listeners]) listener()
  }

  /** Start one `/api/vcs.turn` read for `record`. */
  async function loadRecord(key: string, record: SummaryRecord): Promise<void> {
    if (disposed || record.phase === 'ready' || record.phase === 'missing' || record.phase === 'awaitingSummary') {
      return
    }
    const controller = new AbortController()
    record.phase = 'awaitingSummary'
    record.awaitingSummary = controller
    try {
      const answer = await apiFor(record.scopeId).turn(
        record.turn,
        record.seq ?? undefined,
        controller.signal,
      )
      if (disposed || controller.signal.aborted || records.get(key) !== record) return
      record.awaitingSummary = null
      const summary = normalizeTurnSummary(answer)
      if (summary === null) {
        record.phase = isEmptyTurnPayload(answer) ? 'missing' : 'failed'
        evictIdle()
        return
      }
      record.phase = 'ready'
      record.summary = summary
      notify(record)
      evictIdle()
    } catch (error) {
      if (disposed || failureOf(error).name === 'AbortError' || controller.signal.aborted || records.get(key) !== record) {
        return
      }
      record.awaitingSummary = null
      record.phase = isPermanentAbsence(error) ? 'missing' : 'failed'
      evictIdle()
    }
  }

  return {
    get(scopeId, turn, seq = null) {
      const key = recordKey(scopeId, turn, seq)
      if (key === null) return null
      const record = records.get(key)
      return record?.phase === 'ready' ? record.summary : null
    },

    subscribe(scopeId, turn, seq, listener) {
      const key = recordKey(scopeId, turn, seq)
      if (disposed || key === null) return () => {}
      const record = ensure(key, scopeId, turn, seq)
      record.listeners.add(listener)
      return () => {
        record.listeners.delete(listener)
        if (record.listeners.size === 0) {
          if (record.phase === 'awaitingSummary') {
            record.awaitingSummary?.abort()
            record.awaitingSummary = null
            records.delete(key)
          } else {
            evictIdle()
          }
        }
      }
    },

    observe(scopeId, turn, seq = null) {
      const key = recordKey(scopeId, turn, seq)
      if (disposed || key === null) return
      const record = ensure(key, scopeId, turn, seq)
      void loadRecord(key, record)
    },

    reset() {
      if (disposed) return
      for (const [key, record] of [...records]) {
        if (record.phase === 'ready') continue
        record.awaitingSummary?.abort()
        record.awaitingSummary = null
        if (record.listeners.size === 0) {
          records.delete(key)
        } else {
          record.phase = 'idle'
          void loadRecord(key, record)
        }
      }
    },

    dispose() {
      disposed = true
      for (const record of records.values()) {
        record.awaitingSummary?.abort()
      }
      records.clear()
      apis.clear()
    },
  }
}

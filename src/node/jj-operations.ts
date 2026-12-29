/** Read the recorded operation graph without snapshotting or reconciling divergent heads. */
import { createHash } from 'node:crypto'

import { DIFF_MAX_BYTES } from '../core/diff.js'
import { badRequest, notFound, outputTooLarge, VcsError } from '../core/errors.js'
import type {
  OperationCommit, OperationDetail, OperationEntry, OperationPage, OperationQuery, OperationSelection, OperationView,
} from '../core/operations.js'
import { JJ_LOG_TEMPLATE, parseJjCommit, parseJjRecords, type JujutsuRunner } from './jujutsu.js'
import type { CommandResult } from './command.js'
import { LOG_SKIP_MAX } from './log.js'

type Entry = Extract<OperationEntry, { kind: 'jj' }>
const READ = ['--ignore-working-copy', '--at-op=@']
const OPERATION = /^[0-9a-f]{128}$/u
const SHA_SEARCH_MAX = 500
// These fields authorize recovery. Use methods directly: template aliases can shadow
// both the id keyword and json(). Never ask for attributes.args, even on a diff header.
const LOG_TEMPLATE = [
  '"\\x00" ++ self.id()', 'self.parents().map(|p| p.id()).join(",")', 'self.time().end().format("%s")',
  'self.current_operation()', 'self.snapshot()', 'self.workspace_name().escape_json()',
  'self.user().escape_json()', 'self.description().escape_json() ++ "\\n"',
].join(' ++ "\\t" ++ ')

function invalidLog() {
  return new VcsError('internal', 'Jujutsu did not return a valid operation log.')
}

function text(field: string): string {
  let value: unknown
  try { value = JSON.parse(field) } catch { throw invalidLog() }
  if (typeof value !== 'string') throw invalidLog()
  return value
}

function operation(line: string): Entry {
  const [id, ids, time, current, snapshot, workspace, user, description, ...extra] = line.split('\t')
  const parents = ids ? ids.split(',') : []
  if (extra.length || !OPERATION.test(id) || parents.some(parent => !OPERATION.test(parent))
    || !/^-?\d+$/u.test(time) || !['true', 'false'].includes(current) || !['true', 'false'].includes(snapshot)) throw invalidLog()
  return {
    kind: 'jj', id, parents, description: text(description), user: text(user), time: Number(time),
    workspace: text(workspace).replace(/@$/u, ''), current: current === 'true', snapshot: snapshot === 'true',
  }
}

export function rejectDiverged(result: CommandResult) {
  if (result.exitCode !== 0 && result.stderr.includes('resolved to more than one operation')) {
    throw new VcsError('diverged', 'The operation log has multiple heads.')
  }
}

function requireLog(result: CommandResult) {
  rejectDiverged(result)
  if (result.exitCode !== 0) throw invalidLog()
  if (result.lossy) throw outputTooLarge()
}

/** Resolve @ once when multiple commands must see exactly the same repository view. */
export async function currentJjOperation(runner: JujutsuRunner, root: string, signal: AbortSignal): Promise<string> {
  const result = await runner.run([...READ, 'op', 'log', '-G', '-n', '1', '-T', 'self.id()'], { cwd: root, signal })
  requireLog(result)
  if (!OPERATION.test(result.stdout)) throw invalidLog()
  return result.stdout
}

async function readLog(runner: JujutsuRunner, root: string, signal: AbortSignal, search = '') {
  // Only a commit lookup needs op diffs. One native walk includes removed versions and
  // reference-only changes, even when the operation's description omits the commit id.
  const bySha = /^[0-9a-f]{7,40}$/u.test(search)
  const cap = bySha ? SHA_SEARCH_MAX : LOG_SKIP_MAX
  const result = await runner.run([
    ...READ, 'op', 'log', '-G', '-n', String(cap + 1), '-T', LOG_TEMPLATE,
    ...bySha ? ['-d', '--show-changes-in', 'all()', '--config', `templates.commit_summary='"\\x00" ++ self.commit_id()'`] : [],
  ], { cwd: root, signal })
  requireLog(result)
  const entries: Entry[] = []
  const related = new Set<string>()
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('\0')) entries.push(operation(line.slice(1)))
    else if (bySha && /^[+-] \0[0-9a-f]{40}$/u.test(line) && line.startsWith(search, 3)) {
      related.add(entries[entries.length - 1].id)
    } else if (!bySha && line) throw invalidLog()
  }
  const heads = entries.filter(entry => entry.current).map(entry => entry.id)
  if (heads.length !== 1 || heads[0] !== entries[0].id) throw invalidLog()
  const truncated = entries.length > cap
  if (truncated) entries.pop()
  return { heads, entries, related, truncated }
}

export async function jjOperations(
  runner: JujutsuRunner, root: string, input: OperationQuery, signal: AbortSignal,
): Promise<OperationPage> {
  const { filter, skip, limit } = input
  const search = input.search?.trim().toLowerCase() ?? ''
  const { heads, entries, related, truncated } = await readLog(runner, root, signal, search)
  const anchor = createHash('sha256').update(JSON.stringify([heads, filter, search])).digest('hex')
  if (input.anchor !== undefined && input.anchor !== anchor) {
    throw new VcsError('ref-stale', 'The operation log changed. Refresh the history.')
  }
  const filters = [...new Set(entries.map(entry => entry.workspace).filter(Boolean))].sort()
  const matches = entries.filter(entry => (!filter || filter === '*' || entry.workspace === filter)
    && (!search || related.has(entry.id) || [entry.id, entry.description, entry.workspace, entry.user]
      .some(field => field.toLowerCase().includes(search))))
  return {
    entries: matches.slice(skip, skip + limit), filters, anchor, truncated,
    next: matches.length > skip + limit ? skip + limit : null,
  }
}

/** Shared by history and recovery. An object retained in the store need not still be reachable. */
export async function resolveJjOperation(
  runner: JujutsuRunner, root: string, input: OperationSelection, signal: AbortSignal,
): Promise<{ entry: Entry; parent: string | null; heads: string[] }> {
  if (input.selector !== undefined || !OPERATION.test(input.id)) throw badRequest('Expected a full Jujutsu operation id.')
  const { heads, entries } = await readLog(runner, root, signal)
  const entry = entries.find(row => row.id === input.id)
  if (!entry) throw notFound('The operation is no longer in the available log.')
  if (input.parent !== undefined && !entry.parents.includes(input.parent)) throw badRequest('Expected a direct parent operation.')
  const parent = input.parent ?? (entry.parents.length === 1 ? entry.parents[0] : null)
  return { entry, parent, heads }
}

async function history(
  runner: JujutsuRunner, root: string, id: string, { skip, limit }: OperationView, signal: AbortSignal,
): Promise<OperationDetail> {
  const end = Math.min(skip + limit, LOG_SKIP_MAX)
  // Pin the entire repository view, so names and the working copy also come from that operation.
  const { stdout } = await runner.ok([
    '--ignore-working-copy', `--at-op=${id}`, 'log', '-G', '-r', 'all() ~ root()', '-n', String(end + 1), '-T', JJ_LOG_TEMPLATE,
  ], { cwd: root, signal })
  const rows = parseJjRecords(stdout)
  const commits = rows.slice(skip, end).map(record => {
    const commit = parseJjCommit(record)
    if (!commit) throw invalidLog()
    const { sha, changeId, subject, parents, workingCopy, conflict, refs } = commit
    return { sha, changeId, subject, parents, workingCopy, conflict, names: refs.map(ref => ref.name) }
  })
  return {
    from: null, to: id, diff: '', commits, next: rows.length > end && end < LOG_SKIP_MAX ? end : null,
    truncated: rows.length > LOG_SKIP_MAX,
  }
}

// Keep the native patch and ref sections. Frame the commit metadata separately so
// a line in the patch that looks like a commit summary cannot become a link.
const SUMMARY = `"\\x00" ++ json({
  "sha" => self.commit_id(), "changeId" => self.change_id(), "subject" => self.description().first_line(),
  "parents" => self.parents().map(|p| p.commit_id()), "conflict" => self.conflict()
}) ++ "\\x00"`.replaceAll('\n', ' ')

async function difference(
  runner: JujutsuRunner, root: string, from: string, to: string, { skip, limit }: OperationView, signal: AbortSignal,
): Promise<OperationDetail> {
  const args = [
    ...READ, 'op', 'diff', '-G', '--from', from, '--to', to, '--show-changes-in', 'all()',
    '--config', `templates.op_summary='self.id().short() ++ " " ++ self.description()'`,
    '--config', `templates.commit_summary='${SUMMARY}'`,
  ]
  const options = { cwd: root, signal, maxBytes: DIFF_MAX_BYTES }
  const patch = await runner.run([...args, '--git'], options)
  if (patch.exitCode !== 0) throw invalidLog()
  // Never parse a partial commit record. A bounded summary retains the same endpoints and links.
  const { stdout } = patch.lossy ? await runner.ok([...args, '--summary'], options) : patch
  const related = new Map<string, OperationCommit>()
  const diff = stdout.replace(/\0(\{[^\0\n]+\})\0/gu, (_, json: string) => {
    const commit = parseJjCommit(JSON.parse(json))
    if (!commit || !commit.changeId) throw invalidLog()
    const { sha, changeId, subject, parents, conflict } = commit
    related.set(sha, { sha, changeId, subject, parents, conflict })
    return [changeId.slice(0, 12), sha.slice(0, 12), conflict && '(conflict)', subject].filter(Boolean).join(' ')
  })
  return {
    from, to, diff, commits: [...related.values()].slice(skip, skip + limit),
    next: related.size > skip + limit ? skip + limit : null, truncated: patch.lossy,
  }
}

export async function jjOperationDetail(
  runner: JujutsuRunner, root: string, input: OperationView, signal: AbortSignal,
): Promise<OperationDetail> {
  const { entry, parent, heads } = await resolveJjOperation(runner, root, input, signal)
  const before = input.view === 'before' || input.view === 'compareBefore' || input.view === 'diff'
  const selected = before ? parent : entry.id
  if (!selected) throw badRequest('Choose a parent operation to compare.')
  if (input.view === 'before' || input.view === 'after') return history(runner, root, selected, input, signal)
  return difference(runner, root, selected, input.view === 'diff' ? entry.id : heads[0], input, signal)
}

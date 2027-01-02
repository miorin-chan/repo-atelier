/** A reflog describes ref updates, not commit ancestry. Only the files backend
 * exposes the old id of each individual update to us. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { badRequest, notFound, outputTooLarge, VcsError } from '../../core/errors.js'
import type { OperationEntry, OperationPage, OperationQuery, OperationSelection } from '../../core/operations.js'
import { requireDirectHostFs } from '../direct-fs.js'
import { sha256Json } from '../digest.js'
import type { GitRunner } from './runner.js'
import { isFullSha, sameRepoPath } from '../paths.js'
import { refStale } from './ref-utils.js'

export type GitEntry = Extract<OperationEntry, { kind: 'git' }>
type Log = { entries: GitEntry[]; truncated: boolean }
type Store = { dir: string; common: string; reftable: boolean; width: number }
const SINGLE_BYTES = 4 * 1024 * 1024
const MERGED_BYTES = 128 * 1024
const MAX_RECORDS = 10_000
const MAX_LOGS = 128
const TABLE_RECORDS = 1_000

export function digest(...parts: string[]): string {
  return sha256Json(parts)
}

function invalidLog(): VcsError {
  return notFound('The selected Git log could not be verified.')
}

function supported(ref: string): boolean {
  return ref === 'HEAD' || (/^refs\/(?:heads|remotes)\//u.test(ref) && !/[\u0000-\u0020\u007f\\:*?\[~^\ufffd]/u.test(ref)
    && !ref.includes('..') && !ref.includes('@{') && !ref.endsWith('.')
    && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')))
}

/** The host can map process paths to a different filesystem. Do not pass a
 * host-only path to Node, follow a log symlink, or open a substituted FIFO. */
async function readTail(git: GitRunner, path: string, max: number, signal: AbortSignal) {
  signal.throwIfAborted()
  requireDirectHostFs(git.ctx.fs, path, () => { throw invalidLog() })
  const info = await lstat(path, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || !sameRepoPath(await realpath(path), path)) throw invalidLog()
  const version = (stat: typeof info) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stamp = version(info)
    if (version(await file.stat({ bigint: true })) !== stamp) throw refStale()
    const size = Number(info.size)
    if (!Number.isSafeInteger(size)) throw invalidLog()
    const buffer = Buffer.alloc(Math.min(max, size))
    const start = size - buffer.length
    let offset = 0
    while (offset < buffer.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset)
      if (!bytesRead) throw refStale()
      offset += bytesRead
    }
    if (version(await file.stat({ bigint: true })) !== stamp || version(await lstat(path, { bigint: true })) !== stamp) throw refStale()
    return { buffer, stamp, truncated: start > 0 }
  } finally {
    await file.close()
  }
}

/** HEAD lives in this checkout's admin directory. Shared branch logs live
 * in the common directory. A gitfile alone cannot authorize an outside read. */
async function storeAt(git: GitRunner, root: string, signal: AbortSignal): Promise<Store> {
  const { stdout } = await git.ok(['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir',
    '--git-common-dir', '--show-object-format', '--show-ref-format'], { cwd: root, signal, maxBytes: 64 * 1024 })
  const [top, dir, common, objectFormat, format, end, ...extra] = stdout.split('\n')
  if (end !== '' || extra.length || ![top, dir, common].every(isAbsolute) || !sameRepoPath(top, root)
    || !['sha1', 'sha256'].includes(objectFormat) || !['files', 'reftable', '--show-ref-format'].includes(format)) throw invalidLog()
  const marker = join(root, '.git')
  if (!sameRepoPath(marker, dir) || !sameRepoPath(dir, common)) {
    if (!sameRepoPath(dirname(dir), join(common, 'worktrees')) || !(await lstat(marker)).isFile()) throw invalidLog()
    const link = await readTail(git, join(dir, 'gitdir'), 65536, signal)
    const target = link.buffer.toString().replace(/\r?\n$/u, '')
    if (link.truncated || !sameRepoPath(resolve(dir, target), marker)) throw invalidLog()
  } else if (!(await lstat(marker)).isDirectory()) throw invalidLog()
  return { dir, common, reftable: format === 'reftable', width: objectFormat === 'sha256' ? 64 : 40 }
}

async function filtersAt(git: GitRunner, root: string, signal: AbortSignal): Promise<string[]> {
  // Git before 2.45 lacks `reflog list`. Some branches may then have no log.
  const options = { cwd: root, signal }
  const result = await git.run(['reflog', 'list'], options)
  if (result.lossy) throw outputTooLarge()
  const listed = result.exitCode === 0 ? result : await git.ok([
    'for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/',
  ], options)
  return [...new Set(['HEAD', ...listed.stdout.split('\n').filter(supported)])]
}

async function filesLog(git: GitRunner, store: Store, ref: string, merged: boolean, signal: AbortSignal): Promise<Log> {
  const path = join(ref === 'HEAD' ? store.dir : store.common, 'logs', ref)
  const tail = await readTail(git, path, merged ? MERGED_BYTES : SINGLE_BYTES, signal).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!tail) return { entries: [], truncated: false }
  const { buffer, stamp } = tail
  const entries: GitEntry[] = []
  let end = buffer.length
  while (end > 0 && entries.length < MAX_RECORDS) {
    // Discard the partial line at the start of a bounded tail. Never count
    // past a malformed line: the next ordinal could then be wrong.
    if (buffer[end - 1] !== 10 || end === 1) break
    const start = buffer.lastIndexOf(10, end - 2) + 1
    if (start === 0 && tail.truncated) break
    const row = buffer.subarray(start, end - 1)
    const match = /^([a-f0-9]+) ([a-f0-9]+) ([^<>\t\0]* <[^<>\t\0]*>) (\d+) [+-]\d{4}(?:\t([^\0]*))?$/u.exec(row.toString())
    if (!match) break
    const [, old, after, user, rawTime, description = ''] = match
    const time = Number(rawTime)
    if (old.length !== store.width || after.length !== store.width || /^0+$/u.test(after) || !Number.isSafeInteger(time)) break
    const selector = `${ref}@{${entries.length}}`
    const id = createHash('sha256').update(JSON.stringify([selector, stamp])).update(row).digest('hex')
    entries.push({ kind: 'git', ref, selector, id, after, before: /^0+$/u.test(old) ? null : old, user, time, description })
    end = start
  }
  return { entries, truncated: end > 0 || tail.truncated }
}

/** `git reflog show` exposes the new commit only. %gD with --date=raw gives
 * the log timestamp, not the commit timestamp. Never infer old from @{n+1}. */
async function tableLog(git: GitRunner, root: string, ref: string, signal: AbortSignal): Promise<Log> {
  const result = await git.run(['--no-replace-objects', 'reflog', 'show', '--no-show-signature', '--date=raw',
    `--max-count=${TABLE_RECORDS + 1}`, '--format=%H%x00%gD%x00%gn <%ge>%x00%gs', ref, '--'],
  { cwd: root, signal, env: { GIT_NO_LAZY_FETCH: '1' }, maxBytes: 1024 * 1024 })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0) {
    if ((await git.run(['reflog', 'exists', ref], { cwd: root, signal })).exitCode === 1) return { entries: [], truncated: false }
    throw invalidLog()
  }
  const rows = result.stdout.split('\n').slice(0, -1)
  const stamp = digest(root, result.stdout)
  const entries = rows.slice(0, TABLE_RECORDS).map((line, index): GitEntry => {
    const [after, dated, user, description, ...extra] = line.split('\0')
    const time = Number(/@\{(\d+) [+-]\d{4}\}$/u.exec(dated)?.[1])
    if (!isFullSha(after) || !dated.startsWith(`${ref}@{`) || !Number.isSafeInteger(time) || description === undefined || extra.length) throw invalidLog()
    const selector = `${ref}@{${index}}`
    return { kind: 'git', ref, selector, id: digest(selector, stamp, line), after, before: null, user, time, description }
  })
  return { entries, truncated: rows.length > TABLE_RECORDS }
}

function readLog(git: GitRunner, root: string, store: Store, ref: string, merged: boolean, signal: AbortSignal) {
  return store.reftable ? tableLog(git, root, ref, signal) : filesLog(git, store, ref, merged, signal)
}

export async function gitOperations(git: GitRunner, root: string, input: OperationQuery, signal: AbortSignal): Promise<OperationPage> {
  const { filter = 'HEAD', search = '', skip, limit } = input
  const [store, filters] = await Promise.all([storeAt(git, root, signal), filtersAt(git, root, signal)])
  if (filter !== '*' && !filters.includes(filter)) throw badRequest('Choose an available Git log.')
  const refs = filter === '*' ? filters : [filter]
  const cap = store.reftable ? 16 : MAX_LOGS
  const entries: GitEntry[] = []
  let truncated = refs.length > cap
  for (const ref of refs.slice(0, cap)) {
    const log = await readLog(git, root, store, ref, filter === '*', signal)
    entries.push(...log.entries)
    truncated ||= log.truncated
  }
  const needle = search.trim().toLowerCase()
  const anchor = digest(filter, needle, JSON.stringify(entries.map(entry => entry.id)))
  if (input.anchor !== undefined && anchor !== input.anchor) throw refStale()
  const matches = needle ? entries.filter(entry => [entry.selector, entry.user, entry.description, entry.before, entry.after]
    .some(value => value?.toLowerCase().includes(needle))) : entries
  if (filter === '*') matches.sort((a, b) => b.time - a.time)
  const end = skip + limit
  const more = end < matches.length
  return { entries: matches.slice(skip, end), filters, anchor, next: more && end <= 100_000 ? end : null,
    truncated: truncated || (more && end > 100_000) }
}

/** Git appends to logs through symlinked parent directories, even with
 * update-ref --no-deref. Check both destinations, including absent leaves. */
export async function requireBranchPaths(store: Store, name: string, signal: AbortSignal): Promise<void> {
  if (store.reftable) return
  const ref = `refs/heads/${name}`
  if (!supported(ref)) throw new VcsError('branch-invalid', 'Choose a valid branch name.')
  for (const relative of [ref, `logs/${ref}`]) {
    let path = store.common
    const parts = relative.split('/')
    for (const [i, part] of parts.entries()) {
      signal.throwIfAborted()
      path = join(path, part)
      const info = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (!info) break
      if (i === parts.length - 1 ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) {
        throw new VcsError('branch-invalid', 'The branch or its log has an unsafe path.')
      }
    }
  }
}

/** Re-read the actual selector. Never feed client-supplied revision expressions to Git. */
export async function selectedEntry(
  git: GitRunner, root: string, input: OperationSelection, signal: AbortSignal,
): Promise<{ entry: GitEntry; store: Store }> {
  const match = /^(.+)@\{(0|[1-9]\d*)\}$/u.exec(input.selector ?? '')
  if (!match || input.parent !== undefined || !supported(match[1])) throw badRequest('Choose a Git log entry.')
  const [, ref, index] = match
  const [store, filters] = await Promise.all([storeAt(git, root, signal), filtersAt(git, root, signal)])
  if (!filters.includes(ref)) throw refStale()
  const { entries } = await readLog(git, root, store, ref, false, signal)
  const entry = entries[Number(index)]
  if (!entry || entry.id !== input.id || entry.selector !== input.selector) throw refStale()
  return { entry, store }
}

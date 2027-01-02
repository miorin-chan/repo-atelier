/**
 * Jujutsu command output: one template language, one JSON record per line.
 *
 * Jujutsu has no porcelain mode designed for machine consumption, but its
 * template language serializes values as JSON. Each command therefore emits
 * one self-contained JSON object per line, and this module is the only place
 * that knows the field names.
 */

import type { AtelierHost } from '../host.js'

import { CommandRunner } from '../command.js'
import type { CommandResult, RunOptions } from '../command.js'
import type { GitRunner } from '../git/runner.js'
import { spawnJj } from '../process-jobs.js'
import { isBinaryDiff } from '../../core/diff.js'
import { isRecord, VcsError } from '../../core/errors.js'
import type { RawHit } from '../../core/content-search.js'
import type { CommitFile, CommitNode, JjRef } from '../../core/protocol.js'
export type { JjRef } from '../../core/protocol.js'
import { isFullSha } from '../paths.js'

/** One Jujutsu commit file entry with its conflict marker. */
export interface JjCommitFile extends CommitFile {
  conflict?: true
}

/** One decoded template record: its fields are the template's own names. */
export type JjRecord = Record<string, unknown>

/** One parsed commit record, from the log or detail template. */
export interface JjCommit extends CommitNode {
  /** Local, remote, and tag refs pointing at this commit. */
  refs: JjRef[]
  /** True for the working-copy commit. */
  workingCopy: boolean
  /** True when the commit changes nothing. */
  empty: boolean
  /** True when the commit has unresolved conflicts. */
  conflict: boolean
}

/** Per-file line counts the detail template reports. */
export interface JjStats {
  /** Lines added. */
  added: number
  /** Lines removed. */
  removed: number
  /** Jujutsu's status letter. */
  status: string
}

/** One changed-file entry the diff template reports. */
export interface JjEntry {
  /** Target path. */
  path: string
  /** Source path for a rename or copy. */
  source?: string
  /** Jujutsu's status letter. */
  status: string
  /** The target's file type, when the template reported one. */
  fileType: string
  /** True when the entry has unresolved conflicts. */
  conflict: boolean
}

/** Root commit id: every Jujutsu repository has the same empty root. */
const ZERO_SHA = '0'.repeat(40)

/** A Jujutsu template fragment that emits one JSON object followed by a newline. */
const NEWLINE = '\\n'

/**
 * Ref fields shared by every commit record.
 *
 * Local bookmarks, tracked/untracked remote bookmarks, and tags stay separate
 * here because they mean different things to the reader; the client decides
 * how many badges a row can hold.
 */
const REF_FIELDS = [
  '"localBookmarks" => local_bookmarks.map(|b| json({"name" => b.name(), "conflict" => b.conflict()}))',
  '"remoteBookmarks" => remote_bookmarks.map(|b| json({"name" => b.name(), "remote" => b.remote(), "tracked" => b.tracked()}))',
  '"tags" => tags.map(|b| json({"name" => b.name(), "remote" => b.remote()}))',
].join(', ')

/** Fields every timeline row needs. */
const COMMIT_FIELDS = [
  '"sha" => commit_id',
  '"changeId" => change_id',
  '"parents" => parents.map(|p| p.commit_id())',
  '"author" => author.name()',
  '"authorTime" => author.timestamp().format("%s")',
  '"subject" => description.first_line()',
  '"workingCopy" => current_working_copy',
  '"empty" => empty',
  '"conflict" => conflict',
].join(', ')

/** Fields only the selected node's detail needs. */
const COMMITTER_TIME = '"committerTime" => committer.timestamp().format("%s")'
const DETAIL_FIELDS = [
  '"description" => description',
  '"committer" => committer.name()',
  COMMITTER_TIME,
].join(', ')

/** Per-file line counts and the node totals. */
const STAT_FIELDS = [
  '"changed" => diff.stat().files().len()',
  '"added" => diff.stat().total_added()',
  '"deleted" => diff.stat().total_removed()',
  '"stats" => diff.stat().files().map(|f| json({"path" => f.path(), "added" => f.lines_added(), "removed" => f.lines_removed(), "status" => f.status_char()}))',
].join(', ')

/** One commit row per line; no patch, no per-file stats. */
export const JJ_LOG_TEMPLATE = `json({${COMMIT_FIELDS}, ${REF_FIELDS}}) ++ "${NEWLINE}"`

/** The same history row, with its activity ordering time. */
export const JJ_ACTIVITY_TEMPLATE = `json({${COMMIT_FIELDS}, ${REF_FIELDS}, ${COMMITTER_TIME}}) ++ "${NEWLINE}"`

/** One commit with its description and per-file stats; used by status and detail. */
export const JJ_DETAIL_TEMPLATE = `json({${COMMIT_FIELDS}, ${DETAIL_FIELDS}, ${STAT_FIELDS}, ${REF_FIELDS}}) ++ "${NEWLINE}"`

/** One changed file per line, with its source path for renames and copies. */
export const JJ_DIFF_ENTRY_TEMPLATE = [
  'json({',
  '"path" => self.target().path(),',
  '"source" => self.source().path(),',
  '"status" => self.status_char(),',
  '"fileType" => self.target().file_type(),',
  '"conflict" => self.target().conflict()',
  `}) ++ "${NEWLINE}"`,
].join(' ')

/** One tree entry `jj file list` reports: its type, resolved object id, and conflict state. */
export const JJ_FILE_ENTRY_TEMPLATE = [
  'json({',
  '"path" => self.path(),',
  '"fileType" => self.file_type(),',
  '"id" => if(self.normal_value(), self.normal_value().object_id(), ""),',
  '"conflict" => self.conflict()',
  `}) ++ "${NEWLINE}"`,
].join(' ')

/** Resolve the working-copy commit id; running this also snapshots the working copy. */
export const JJ_SNAPSHOT_TEMPLATE = 'commit_id'

/**
 * The runner for `jj`.
 *
 * `--color=never` and `--no-pager` are fixed argv; reads add
 * `--ignore-working-copy` themselves so only the explicit snapshot command
 * writes the working-copy commit.
 */
const JJ_VALUE_FLAGS = new Set(['--config', '--at-op', '--at-operation', '--repository', '-R', '--color'])
const JJ_BOOL_FLAGS = new Set(['--ignore-working-copy', '--no-pager', '--quiet', '--debug', '--ignore-immutable'])

/** Classify passive Jujutsu invocations so reads release callers promptly while still proving exit. */
export function isJjRead(args: readonly string[]): boolean {
  if (!args.includes('--ignore-working-copy') || args.includes('--no-integrate-operation')) return false
  const positionals: string[] = []
  for (let i = 0; i < args.length && positionals.length < 3; i += 1) {
    const arg = args[i]
    if (arg === '--') break
    if (JJ_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (
      JJ_BOOL_FLAGS.has(arg)
      || arg.startsWith('--at-op=')
      || arg.startsWith('--at-operation=')
      || arg.startsWith('--color=')
      || arg.startsWith('--repository=')
      || arg.startsWith('--config=')
    ) continue
    if (arg.startsWith('-')) break
    positionals.push(arg)
  }
  const [cmd, sub1, sub2] = positionals
  if (cmd === 'log' || cmd === 'show' || cmd === 'diff' || cmd === 'evolog' || cmd === 'root' || cmd === 'version') return true
  if (cmd === 'file') return sub1 === 'list' || sub1 === 'show'
  if (cmd === 'bookmark' || cmd === 'tag') return sub1 === 'list'
  if (cmd === 'workspace') return sub1 === 'list' || args.includes('-h') || args.includes('--help')
  if (cmd === 'op') return sub1 === 'log' || sub1 === 'show' || sub1 === 'diff'
  if (cmd === 'git') return sub1 === 'root' || (sub1 === 'remote' && sub2 === 'list')
  return false
}

export class JujutsuRunner extends CommandRunner {
  /** A temporary reader also restricts the Git commands used by checkout checks. */
  declare readonly localGit?: GitRunner

  constructor(ctx: AtelierHost, localGit?: GitRunner) {
    super(ctx, {
      command: 'jj',
      args: ['--color=never', '--no-pager'],
      env: {
        // No terminal prompt or pager can be triggered from a query string.
        JJ_EDITOR: 'true',
        ...localGit && { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      },
    })
    this.localGit = localGit
  }

  override run(args: string[], options: RunOptions): Promise<CommandResult> {
    return this.execute(args, options, spec => spawnJj(this.ctx, spec, isJjRead(args) ? 'read' : 'command'))
  }
}

/** Parse a timestamp Jujutsu formatted as epoch seconds. */
function seconds(value: unknown): number {
  if (typeof value !== 'string' || !/^-?\d+$/u.test(value)) return Number.NaN
  return Number(value) * 1000
}

/** Parse the JSON strings Jujutsu's template language produces for a list. */
function parseJsonList(values: unknown): JjRecord[] {
  if (!Array.isArray(values)) return []
  const parsed: JjRecord[] = []
  for (const value of values) {
    if (typeof value !== 'string') {
      throw new VcsError('internal', 'The Jujutsu output could not be parsed.')
    }
    let record: unknown
    try {
      record = JSON.parse(value)
    } catch {
      throw new VcsError('internal', 'The Jujutsu output could not be parsed.')
    }
    if (!isRecord(record)) {
      throw new VcsError('internal', 'The Jujutsu output could not be parsed.')
    }
    parsed.push(record)
  }
  return parsed
}

/**
 * Turn the three Jujutsu ref lists into the panel's ref shape.
 *
 * Local bookmarks and tags keep their names. Remote refs are written
 * `name@remote`, matching Jujutsu's own display, because two remotes may point
 * at the same commit.
 */
export function parseJjRefs(record: JjRecord): JjRef[] {
  const refs: JjRef[] = []
  const pushRefs = (values: unknown, kind: JjRef['kind'], includeRemote: boolean, includeConflict: boolean) => {
    for (const entry of parseJsonList(values)) {
      if (typeof entry.name !== 'string' || entry.name === '') continue
      const name = includeRemote && typeof entry.remote === 'string' && entry.remote !== ''
        ? `${entry.name}@${entry.remote}` : entry.name
      refs.push({ name, kind, ...(kind === 'tag' && typeof entry.remote === 'string' && entry.remote ? { remote: entry.remote } : {}),
        ...(includeConflict && entry.conflict === true ? { conflict: true } : {}) })
    }
  }
  pushRefs(record.localBookmarks, 'bookmark', false, true)
  pushRefs(record.remoteBookmarks, 'remote', true, true)
  pushRefs(record.tags, 'tag', true, false)
  return refs
}

/** Parse one decoded commit record into a timeline node. */
export function parseJjCommit(record: unknown): JjCommit | undefined {
  if (!isRecord(record)) return undefined
  if (!isFullSha(record.sha)) return undefined
  const parents = Array.isArray(record.parents)
    ? record.parents.filter((parent): parent is string => isFullSha(parent) && parent !== ZERO_SHA)
    : []
  const commit: JjCommit = {
    sha: record.sha,
    changeId: typeof record.changeId === 'string' ? record.changeId : undefined,
    parents,
    refs: parseJjRefs(record),
    author: typeof record.author === 'string' ? record.author : '',
    authorTime: seconds(record.authorTime),
    subject: typeof record.subject === 'string' ? record.subject : '',
    workingCopy: record.workingCopy === true,
    empty: record.empty === true,
    conflict: record.conflict === true,
  }
  if (typeof record.committer === 'string') commit.committer = record.committer
  if (record.committerTime !== undefined) commit.committerTime = seconds(record.committerTime)
  if (typeof record.description === 'string') commit.message = record.description.replace(/\n+$/u, '')
  return commit
}

/** Parse the per-file stats list a detail template emits. */
export function parseJjStats(values: unknown): Map<string, JjStats> {
  const stats = new Map<string, JjStats>()
  for (const entry of parseJsonList(values)) {
    if (typeof entry.path !== 'string' || entry.path === '') continue
    stats.set(entry.path, {
      added: typeof entry.added === 'number' && Number.isInteger(entry.added) ? entry.added : 0,
      removed: typeof entry.removed === 'number' && Number.isInteger(entry.removed) ? entry.removed : 0,
      status: typeof entry.status === 'string' ? entry.status : 'M',
    })
  }
  return stats
}

/** Parse one changed-file record. */
export function parseJjEntry(record: unknown): JjEntry | undefined {
  if (!isRecord(record)) return undefined
  if (typeof record.path !== 'string' || record.path === '') return undefined
  const status = typeof record.status === 'string' && record.status !== '' ? record.status : 'M'
  return {
    path: record.path,
    source: typeof record.source === 'string' && record.source !== '' ? record.source : undefined,
    status,
    fileType: typeof record.fileType === 'string' ? record.fileType : '',
    conflict: record.conflict === true,
  }
}

/** One entry of a commit's tree at one path. */
export interface JjTreeEntry {
  /** Repository-relative path. */
  path: string
  /** `file`, `symlink`, `tree`, `git-submodule`, or `conflict`. */
  fileType: string
  /** The resolved object id, or null for a conflict. */
  id: string | null
  /** True when the entry is an unresolved merge conflict. */
  conflict: boolean
}

/** Parse one tree-entry record. */
export function parseJjTreeEntry(record: unknown): JjTreeEntry | undefined {
  if (!isRecord(record) || typeof record.path !== 'string' || record.path === '') return undefined
  return {
    path: record.path,
    fileType: typeof record.fileType === 'string' ? record.fileType : '',
    id: typeof record.id === 'string' && /^[0-9a-f]+$/u.test(record.id) ? record.id : null,
    conflict: record.conflict === true,
  }
}

/** Pair changed-file entries with their line counts. */
export function mergeJjFiles(entries: JjEntry[], stats: Map<string, JjStats>): JjCommitFile[] {
  return entries.map(entry => {
    const measured = stats.get(entry.path)
    const status = entry.conflict ? 'U' : entry.status
    const renamed = (status === 'R' || status === 'C') && entry.source !== undefined && entry.source !== entry.path
    return {
      path: entry.path,
      status,
      ...(renamed ? { origPath: entry.source } : {}),
      added: measured?.added ?? 0,
      deleted: measured?.removed ?? 0,
      binary: false,
      ...(entry.conflict ? { conflict: true } : {}),
    }
  })
}

/**
 * Escape one repository-relative path as a Jujutsu `file:` fileset.
 *
 * The path is passed as its own argv element (no shell), so only the fileset's
 * string literal needs escaping. Backslashes and control characters were
 * already rejected by `validateRelPath`.
 */
export function jjFilePattern(path: string): string {
  return `file:"${path.replace(/"/gu, '\\"')}"`
}

/** A fileset of everything below one repository-relative directory. */
export function jjPrefixPattern(dir: string): string {
  return `root:"${dir.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`
}

/** One entry of a file tree: path, type, executable bit, and conflict state. */
export const JJ_TREE_TEMPLATE = [
  'json({',
  '"path" => self.path(),',
  '"fileType" => self.file_type(),',
  '"executable" => self.executable(),',
  '"id" => if(self.normal_value(), self.normal_value().object_id(), ""),',
  '"conflict" => self.conflict()',
  `}) ++ "${NEWLINE}"`,
].join(' ')

/** One hit of `jj file search -n`: path, line number, text. */
const JJ_HIT = /^(.+?):(\d+):(.*)$/u

/**
 * Read `jj file search -n` output. The command separates path, line number,
 * and text with colons and escapes none of them, so a path that holds `:3:`
 * is only told apart by the list of files that have hits: `names` is asked
 * for when a line can be read in more than one way.
 */
export async function parseJjHits(output: string, names: () => Promise<readonly string[]>): Promise<RawHit[]> {
  const lines = output.split('\n').filter(line => line !== '')
  let known: Promise<readonly string[]> | undefined
  const hits: RawHit[] = []
  for (const line of lines) {
    const match = JJ_HIT.exec(line)
    if (match === null) continue
    let [, path, number, text] = match
    if (JJ_HIT.test(text)) {
      known ??= names()
      const named = (await known).filter(name => line.startsWith(`${name}:`) && /^\d+:/u.test(line.slice(name.length + 1)))
      const longest = named.sort((a, b) => b.length - a.length)[0]
      if (longest !== undefined && longest !== path) {
        path = longest
        ;[number] = line.slice(path.length + 1).split(':', 1)
        text = line.slice(path.length + number.length + 2)
      }
    }
    hits.push({ path, line: Number(number), text })
  }
  return hits
}

/** One path per line, as JSON so any file name survives. */
export const JJ_PATH_TEMPLATE = `json(self.path()) ++ "${NEWLINE}"`

/**
 * Whether a Jujutsu `--git` patch carries binary content.
 *
 * Jujutsu prints binary files as a textual patch with the raw bytes rather
 * than a "Binary files differ" marker like git. Undecodable bytes arrive as
 * U+FFFD and a NUL byte survives decoding, so either means this is not text
 * the view can render.
 */
export function isJjBinaryDiff(text: string): boolean {
  return text.includes('\u0000') || text.includes('\uFFFD') || isBinaryDiff(text)
}

const JJ_OP_ID = /^[a-f0-9]{128}$/u
const JJ_CHANGE_ID = /^[k-z]{32}$/u

/** Whether a value is a full 128-hex-character Jujutsu operation id. */
export function isJjOpId(value: unknown): value is string {
  return typeof value === 'string' && JJ_OP_ID.test(value)
}

/** Whether a value is a full 32-character `k-z` Jujutsu change id. */
export function isJjChangeId(value: unknown): value is string {
  return typeof value === 'string' && JJ_CHANGE_ID.test(value)
}

/** Split template output into decoded JSON records. */
export function parseJjRecords(text: string): JjRecord[] {
  return parseJsonList(text.split('\n').filter(line => line !== ''))
}

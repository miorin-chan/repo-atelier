/**
 * Jujutsu backend.
 *
 * Jujutsu's working copy is a commit (`@`), so the timeline has no synthetic
 * working-tree row: a workspace's `@` is an ordinary commit row. A
 * commit's files are compared against the automatic merge of its parents,
 * which is Jujutsu's own `jj diff -r <rev>` meaning.
 *
 * Only standalone workspaces snapshot on refresh or the first read of `@`.
 * Colocated workspaces always browse recorded revisions. They have a separate
 * explicit write for recording the working copy.
 */

import { join } from 'node:path'

import type { AtelierHost } from '../host.js'

import type { CommandResult, RunOptions } from '../command.js'
import {
  abortError,
  badRequest,
  notFound,
  outputTooLarge,
  VcsError,
} from '../../core/errors.js'
import {
  countRenderedLines,
  DIFF_MAX_BYTES,
  DIFF_MAX_LINES,
  fileHeaderCount,
  parseUnifiedDiff,
} from '../../core/diff.js'
import type { ActivityRepositoryAnswer, ActivityRequest } from '../../core/activity.js'
import { blobContent, CONTENT_MAX_BYTES, countLines, looksBinary } from '../content.js'
import type { ContentTarget, FileContent } from '../content.js'
import { contentAnswer } from '../../core/content-search.js'
import type { ContentSearchAnswer } from '../../core/content-search.js'
import { UNRECORDED_SAMPLE_MAX } from '../../core/files.js'
import { listFromFiles, readComparison, SEARCH_SCAN_MAX, searchPaths } from '../../core/tree.js'
import type { TreeListing, TreeSearchAnswer, TreeTarget, TreeVersion, VersionComparison } from '../../core/tree.js'
import type { JjCommit, JjEntry, JjRecord } from '../jujutsu.js'
import {
  isJjBinaryDiff,
  JujutsuRunner,
  JJ_ACTIVITY_TEMPLATE,
  JJ_DETAIL_TEMPLATE,
  JJ_DIFF_ENTRY_TEMPLATE,
  JJ_FILE_ENTRY_TEMPLATE,
  JJ_LOG_TEMPLATE,
  JJ_PATH_TEMPLATE,
  JJ_SNAPSHOT_TEMPLATE,
  JJ_TREE_TEMPLATE,
  jjFilePattern,
  jjPrefixPattern,
  mergeJjFiles,
  parseJjCommit,
  parseJjEntry,
  parseJjHits,
  parseJjRecords,
  parseJjStats,
  parseJjTreeEntry,
} from '../jujutsu.js'
import type { FileFacts } from '../file-ops.js'
import { unrecordedOnDisk, withEmptyDirs } from '../worktree-files.js'
import { discoverJjWorkspaces, hasGitMarker, jjCommonDirAt, readWorkspaces, WORKSPACE_LIST } from '../jujutsu-worktrees.js'
import { createJjWorkspace, deleteJjWorkspace, supportsJjWorkspaceRemove } from '../jujutsu-worktree-ops.js'
import { readJjOverview } from '../jujutsu-overview.js'
import { mainRemote } from '../avatars.js'
import type { AuthorOrigin } from '../avatars.js'
import { currentJjOperation, jjOperations, jjOperationDetail, rejectDiverged } from '../jj-operations.js'
import { verifyFiles } from '../jj-recovery-checkout.js'
import { guardCheckout } from '../jj-checkout.js'
import { readState } from '../jj-state.js'
import { previewJjRecovery, runJjRecovery } from '../jj-recovery.js'
import { previewSnapshot, recordSnapshot } from '../jj-snapshot.js'
import type { OperationQuery, OperationView, RecoveryQuery, RecoveryWrite } from '../../core/operations.js'
import type { ChangeWrite, NameQuery, NameWrite, SnapshotQuery, SnapshotWrite } from '../../core/protocol.js'
import { runChange, readChangeImpact, readConflictFiles } from '../jujutsu-change.js'
import { readNameImpact, runName } from '../jujutsu-name.js'
import type { RevisionQuery, RevisionWrite } from '../../core/revision.js'
import { readRevisionImpact, runRevision } from '../jujutsu-revision.js'
import type { OverviewReadOptions, OverviewRepository } from '../overview.js'
import type { RecheckTarget, WorktreeChange, WorktreeCreate } from '../worktree-ops.js'
import { COMMIT_FILE_MAX } from '../commit.js'
import { LOG_SKIP_MAX } from '../log.js'
import { isFullSha, isRepositoryMetadataPath, validateRelPath, validateSha } from '../paths.js'
import type { Worktree, WorktreeOptions } from '../worktrees.js'
import type { VcsCapabilities } from '../../core/capabilities.js'
import { JUJUTSU_CAPABILITIES } from '../../core/capabilities.js'
import type {
  CommitAnswer,
  DiffAnswer,
  DiffTarget,
  LogPage,
  LogPageAnswer,
  VcsBackend,
  VcsHead,
  VcsStatus,
} from './index.js'
import { WORKING_COPY_NODE } from '../../core/nodes.js'

/** One snapshot read for a root, shared by waiters. */
interface ObservedSnapshot {
  /** True until the snapshot command settles. */
  pending: boolean
  /** Aborts the snapshot when every waiter has gone away; cleared once settled. */
  controller: AbortController | null
  /** How many callers await the snapshot. */
  waiters: number
  /** The snapshot command's own result; cleared once settled. */
  promise: Promise<void> | null
}

/** Output cap for one path's tree entries; a single file's record is far smaller. */
const FILE_LIST_MAX_BYTES = 64 * 1024

/** Output cap for a tree listing or a search: every scanned path with room for its record. */
const TREE_LIST_MAX_BYTES = SEARCH_SCAN_MAX * 256

/** Accept the only revision values the client may send: `@` or an id. */
function validateRevision(value: unknown): string | undefined {
  return value === WORKING_COPY_NODE ? value : validateSha(value)
}

/** The Jujutsu backend. */
export class JujutsuBackend implements VcsBackend {
  #observed = new Map<string, ObservedSnapshot>()
  #workspaceRemove: boolean | undefined

  /** The Host context. */
  declare readonly ctx: AtelierHost
  /** The `jj` runner. */
  declare readonly runner: JujutsuRunner

  constructor(ctx: AtelierHost) {
    this.ctx = ctx
    this.runner = new JujutsuRunner(ctx)
  }

  /** Capabilities the client reads to choose its layout. */
  get capabilities(): VcsCapabilities {
    return JUJUTSU_CAPABILITIES
  }

  get worktreeCapabilities(): VcsCapabilities {
    return JUJUTSU_CAPABILITIES
  }

  commonDir(root: string, signal: AbortSignal): Promise<string | null> {
    return jjCommonDirAt(this.ctx, root, signal)
  }

  currentOperation(root: string, signal: AbortSignal): Promise<string> {
    return currentJjOperation(this.runner, root, signal)
  }

  operations(root: string, query: OperationQuery, signal: AbortSignal) {
    return jjOperations(this.runner, root, query, signal)
  }

  operationDetail(root: string, view: OperationView, signal: AbortSignal) {
    return jjOperationDetail(this.runner, root, view, signal)
  }

  previewRecovery(root: string, input: RecoveryQuery, signal: AbortSignal) {
    return previewJjRecovery(this.runner, root, input, signal)
  }

  recover(root: string, input: RecoveryWrite, signal: AbortSignal, changed: WorktreeChange) {
    return runJjRecovery(this.runner, root, input, signal, changed)
  }

  changeImpact(root: string, head: string, signal: AbortSignal, target?: string, action?: 'describe', context?: string) {
    return readChangeImpact(this.runner, root, head, signal, target, action, context)
  }

  changeOp(root: string, head: string, workspace: string, op: ChangeWrite, signal: AbortSignal, changed: WorktreeChange, context?: string) {
    return runChange(this.runner, root, head, workspace, op, signal, changed, context)
  }

  nameImpact(root: string, query: NameQuery, signal: AbortSignal, context?: string) {
    return readNameImpact(this.runner, root, query, signal, context)
  }

  nameOp(root: string, request: NameWrite, signal: AbortSignal, changed: WorktreeChange, context?: string) {
    return runName(this.runner, root, request, signal, changed, context)
  }

  revisionImpact(root: string, query: RevisionQuery, signal: AbortSignal, context?: string) {
    return readRevisionImpact(this.runner, root, query, signal, context)
  }

  revisionOp(root: string, request: RevisionWrite, signal: AbortSignal, changed: WorktreeChange, context?: string) {
    return runRevision(this.runner, root, request, signal, changed, context)
  }

  overview(root: string, options: OverviewReadOptions): Promise<OverviewRepository> {
    return readJjOverview({ ctx: this.ctx, runner: this.runner, root, ...options })
  }

  async *worktrees(
    root: string,
    signal: AbortSignal,
    options?: WorktreeOptions,
  ): AsyncGenerator<Worktree> {
    const operation = options?.operation ?? await this.currentOperation(root, signal)
    yield* discoverJjWorkspaces(this.ctx, this.runner, root, signal, { ...options, operation })
  }

  async lifecycleInfo(root: string, signal: AbortSignal): Promise<{ capabilities: VcsCapabilities, forgotten: boolean }> {
    const entries = await this.runner.resolve(signal) === null ? null : await readWorkspaces(this.runner, root, WORKSPACE_LIST, signal)
    const verified = entries?.some(entry => entry.current && entry.path !== null) === true
    if (verified) this.#workspaceRemove ??= await supportsJjWorkspaceRemove(this.runner, root, signal)
    return {
      capabilities: { ...this.capabilities, newChange: verified, changeTargets: verified, naming: verified, revisionOps: verified,
        worktreeCreate: verified, worktreeForget: verified,
        worktreeRemove: verified && this.#workspaceRemove === true },
      forgotten: entries !== null && !entries.some(entry => entry.current),
    }
  }

  createWorktree(root: string, common: string, request: WorktreeCreate, signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange): Promise<void> {
    return createJjWorkspace(this.ctx, this.runner, root, common, request, signal, recheck, changed)
  }

  async deleteWorktree(root: string, common: string, tree: Worktree, action: 'remove' | 'forget', signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange): Promise<void> {
    await deleteJjWorkspace(this.ctx, this.runner, root, common, tree, action, signal, recheck, changed)
    this.#observed.delete(tree.path)
  }

  /** Fail with `vcs-missing` when this host has no jj. */
  async require(signal: AbortSignal): Promise<void> {
    if (await this.runner.resolve(signal) === null) {
      throw new VcsError('vcs-missing', 'jj is not available on this host.')
    }
  }

  /** Read-only working-copy identity without snapshotting or touching the op log. */
  async head(root: string, signal: AbortSignal): Promise<VcsHead | null> {
    if (await this.runner.resolve(signal) === null) return null
    const result = await this.#read(
      ['log', '--no-graph', '-r', WORKING_COPY_NODE, '-T', 'change_id'],
      { cwd: root, signal },
    )
    if (result.lossy || result.exitCode !== 0) return null
    const changeId = result.stdout.trim()
    return { kind: 'workingCopy', changeId: changeId === '' ? null : changeId }
  }

  /**
   * Check the actual workspace before consulting the shared snapshot. A Git
   * marker can appear while an old standalone request is still in flight.
   * Return whether this read is colocated so status and file checks agree.
   */
  async #observe(
    root: string,
    signal: AbortSignal,
    mode: 'refresh' | 'reuse' | 'pending' | 'readOnly' = 'reuse',
  ): Promise<boolean> {
    const colocated = await hasGitMarker(this.ctx, root, signal)
    if (signal.aborted) throw abortError()
    if (colocated || mode === 'readOnly') return colocated
    let entry = this.#observed.get(root)
    if (mode === 'pending' && !entry?.pending) return false
    if (mode === 'reuse' && entry && !entry.pending) return false

    if (entry === undefined || !entry.pending) {
      const controller = new AbortController()
      const created: ObservedSnapshot = {
        pending: true,
        controller,
        waiters: 0,
        // Replaced before this entry is published to any waiter.
        promise: Promise.resolve(),
      }
      created.promise = this.#snapshot(root, controller.signal).then(
        () => {
          created.pending = false
          created.controller = null
          created.promise = null
        },
        error => {
          created.pending = false
          created.controller = null
          created.promise = null
          if (this.#observed.get(root) === created) this.#observed.delete(root)
          throw error
        },
      )
      created.promise.catch(() => {})
      this.#observed.set(root, created)
      entry = created
    }

    entry.waiters += 1
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (finish: () => void) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters -= 1
        finish()
      }
      const onAbort = () => settle(() => {
        if (entry.pending && entry.waiters === 0) {
          if (this.#observed.get(root) === entry) this.#observed.delete(root)
          entry.controller?.abort()
        }
        reject(abortError())
      })
      signal.addEventListener('abort', onAbort, { once: true })
      const promise = entry.promise
      if (promise === null) settle(resolve)
      else promise.then(() => settle(resolve), error => settle(() => reject(error)))
    })
    return false
  }

  /** Run the one command that snapshots the working copy. */
  async #snapshot(root: string, signal: AbortSignal): Promise<void> {
    const result = await this.runner.run(
      ['--at-op=@', 'log', '--no-graph', '-r', WORKING_COPY_NODE, '-T', JJ_SNAPSHOT_TEMPLATE],
      { cwd: root, signal },
    )
    rejectDiverged(result)
    if (result.lossy) throw outputTooLarge()
    if (result.exitCode !== 0) {
      throw new VcsError('internal', 'The working copy could not be read.')
    }
  }

  /** --ignore-working-copy alone still reconciles concurrent operation heads. */
  async #read(args: string[], options: RunOptions, op = '@'): Promise<CommandResult> {
    const result = await this.runner.run(['--ignore-working-copy', `--at-op=${op}`, ...args], options)
    rejectDiverged(result)
    return result
  }

  /** Read one commit's detail record. */
  async #readDetail(root: string, rev: string, signal: AbortSignal, op = '@'): Promise<{ commit: JjCommit, record: JjRecord }> {
    const result = await this.#read(
      ['log', '--no-graph', '-r', rev, '-T', JJ_DETAIL_TEMPLATE],
      { cwd: root, signal }, op,
    )
    if (result.lossy) throw outputTooLarge()
    if (result.exitCode !== 0) throw notFound('That commit is not available.')
    const records = parseJjRecords(result.stdout)
    if (records.length === 0) throw notFound('That commit is not available.')
    if (records.length > 1) throw badRequest('The revision names more than one commit.')
    const commit = parseJjCommit(records[0])
    if (commit === undefined || !isFullSha(commit.sha)) {
      throw new VcsError('internal', 'The commit metadata could not be read.')
    }
    return { commit, record: records[0] }
  }

  /** Read the changed-file entries of one commit. */
  async #readEntries(root: string, rev: string, signal: AbortSignal, op: string): Promise<JjEntry[]> {
    const result = await this.#read(
      ['diff', '-r', rev, '-T', JJ_DIFF_ENTRY_TEMPLATE],
      { cwd: root, signal }, op,
    )
    if (result.lossy) throw outputTooLarge()
    if (result.exitCode !== 0) {
      throw new VcsError('internal', 'The commit files could not be read.')
    }
    return parseJjRecords(result.stdout)
      .map(parseJjEntry)
      .filter(entry => entry !== undefined)
  }

  /** Snapshot changes collected at the end of an Agent turn. */
  async snapshot(root: string, signal: AbortSignal): Promise<void> {
    await this.#observe(root, signal, 'refresh')
  }

  snapshotImpact(input: SnapshotQuery, signal: AbortSignal) {
    return previewSnapshot(this.runner, input, signal)
  }

  recordSnapshot(input: SnapshotWrite, signal: AbortSignal, changed: WorktreeChange, recheck: () => Promise<void>) {
    return recordSnapshot(this.runner, input, signal, changed, recheck)
  }

  /** Working-copy facts for the header, timeline, and default selection. */
  async status(
    root: string,
    signal: AbortSignal,
    { snapshot = true }: { snapshot?: boolean } = {},
  ): Promise<VcsStatus> {
    const colocated = await this.#observe(root, signal, snapshot ? 'refresh' : 'readOnly')
    const { commit, record } = await this.#readDetail(root, WORKING_COPY_NODE, signal)
    const changed = typeof record.changed === 'number' && Number.isInteger(record.changed) ? record.changed : 0
    const added = typeof record.added === 'number' && Number.isInteger(record.added) ? record.added : 0
    const deleted = typeof record.deleted === 'number' && Number.isInteger(record.deleted) ? record.deleted : 0
    return {
      branch: null,
      workingCopy: {
        node: WORKING_COPY_NODE,
        ...colocated && { colocated: true as const },
        commitId: commit.sha,
        changeId: commit.changeId,
        parents: commit.parents,
        refs: commit.refs,
        subject: commit.subject,
        author: commit.author,
        authorTime: commit.authorTime,
        empty: commit.empty,
        conflict: commit.conflict,
        summary: { changed, added, deleted },
      },
      groups: {},
      total: changed,
      truncated: false,
      defaultNode: WORKING_COPY_NODE,
    }
  }

  /** One page of history. */
  async log(root: string, page: LogPage, signal: AbortSignal): Promise<LogPageAnswer> {
    const { ref, limit, skip } = page
    const cap = Math.min(skip + limit, LOG_SKIP_MAX)
    if (cap <= skip) return { commits: [], truncated: false, nextSkip: null }

    // Status owns refreshes. The implicit history request can wait for a
    // snapshot already running, but must not start one if status failed.
    if (page.heads === undefined && this.#observed.get(root)?.pending) await this.#observe(root, signal, 'pending')
    let revset = '::@ ~ root()'
    if (ref === 'all') {
      revset = 'all() ~ root()'
    } else if (page.heads !== undefined) {
      const heads = [...new Set(page.heads)]
      if (heads.length === 0) return { commits: [], truncated: false, nextSkip: null }
      if (!heads.every(isFullSha)) throw badRequest('Workspace heads must be full commit ids.')
      revset = `::(${heads.map(head => `commit_id(${head})`).join(' | ')}) ~ root()`
    }
    const commits = (await this.#readLog(root, revset, cap, signal, page.operation)).slice(skip, skip + limit)
    const truncated = skip + commits.length >= LOG_SKIP_MAX
    return {
      commits,
      truncated,
      nextSkip: commits.length === 0 ? null : skip + commits.length,
    }
  }

  async activity(root: string, { until, limit }: ActivityRequest, signal: AbortSignal): Promise<ActivityRepositoryAnswer> {
    let revset = '(::(bookmarks() | working_copies() | (visible_heads() & mutable()))'
      + ' ~ root() ~ (working_copies() & description(exact:"")) ~ (empty() & description(exact:"") & ~merges()))'
    // jj's date parser (Jiff) tops out at 9999-12-30T22:00:00Z. For a
    // boundary beyond its range, read without the revset bound and filter below.
    if (until !== null && until < 253_402_207_200) {
      const before = new Date((until + 1) * 1000).toISOString()
      revset += ` & committer_date(before:"${before}")`
    }
    const commits = await this.#readLog(root, revset, limit, signal, '@', true)
    const entries = commits.flatMap((commit): ActivityRepositoryAnswer['entries'] => {
      const time = (commit.committerTime ?? NaN) / 1000
      return Number.isSafeInteger(time) && (until === null || time <= until) ? [{ kind: 'commit', time, commit }] : []
    })
    return { entries, exhausted: commits.length < limit }
  }

  async #readLog(root: string, revset: string, limit: number, signal: AbortSignal, op = '@', activity = false): Promise<JjCommit[]> {
    const result = await this.#read(
      ['log', '--no-graph', '-r', revset, '-n', String(limit), '-T', activity ? JJ_ACTIVITY_TEMPLATE : JJ_LOG_TEMPLATE],
      { cwd: root, signal, ...(activity && { env: { TZ: 'UTC' } }) }, op,
    )
    if (result.lossy) throw outputTooLarge()
    if (result.exitCode !== 0) throw new VcsError('internal', 'The history could not be read.')
    return parseJjRecords(result.stdout).map(parseJjCommit).filter(commit => commit !== undefined)
  }

  /** The author email of one commit, exactly as recorded. */
  async authorEmail(root: string, sha: string, signal: AbortSignal): Promise<string> {
    const result = await this.#read(['log', '--no-graph', '-r', sha, '-T', 'author.email()'], { cwd: root, signal })
    if (result.lossy || result.exitCode !== 0) throw notFound('That commit is not available.')
    return result.stdout
  }

  /** The main remote, and the author's newest commit among the bookmarks fetched from it or pushed to it. */
  async authorOrigin(root: string, email: string, signal: AbortSignal): Promise<AuthorOrigin | null> {
    const listed = await this.#read(['git', 'remote', 'list'], { cwd: root, signal })
    if (listed.lossy || listed.exitCode !== 0) return null
    const urls = new Map(listed.stdout.split('\n').flatMap(line => {
      const match = /^(\S+) (\S+)/u.exec(line)
      return match === null ? [] : [[match[1], match[2]] as const]
    }))
    const remote = mainRemote([...urls.keys()])
    const url = remote === undefined ? undefined : urls.get(remote)
    if (url === undefined) return null
    const pushed = await this.#read([
      'log', '--no-graph', '--limit', '1', '-T', 'commit_id',
      '-r', `author_email(exact-i:${JSON.stringify(email)}) & ::remote_bookmarks(remote=exact:${JSON.stringify(remote)})`,
    ], { cwd: root, signal })
    const sha = pushed.stdout.trim()
    return { url, sha: pushed.exitCode === 0 && isFullSha(sha) ? sha : null }
  }

  /** One commit's metadata and changed files. */
  async commit(root: string, rawRev: unknown, signal: AbortSignal): Promise<CommitAnswer> {
    const rev = validateRevision(rawRev)
    if (rev === undefined) throw badRequest('sha must be @ or a hexadecimal commit id.')

    if (rev === WORKING_COPY_NODE) await this.#observe(root, signal)
    const op = await this.currentOperation(root, signal)
    const { commit, record } = await this.#readDetail(root, rev, signal, op)
    const entries = await this.#readEntries(root, commit.sha, signal, op)
    const files = mergeJjFiles(entries, parseJjStats(record.stats))
    const truncated = files.length > COMMIT_FILE_MAX
    return {
      commit: {
        ...commit,
        message: commit.message ?? '',
        ...commit.conflict && await readConflictFiles(this.runner, root, signal, commit.sha, op),
        files: truncated ? files.slice(0, COMMIT_FILE_MAX) : files,
      },
      truncated,
    }
  }

  /** One file's comparison within a commit, or in the working-copy commit. */
  async diff(root: string, target: DiffTarget, signal: AbortSignal): Promise<DiffAnswer> {
    if (target.scope !== 'commit') {
      throw badRequest('scope is commit for Jujutsu.')
    }
    const rev = validateRevision(target.rev)
    if (rev === undefined) throw badRequest('rev must be @ or a hexadecimal commit id.')
    const rel = target.path

    if (rev === WORKING_COPY_NODE) await this.#observe(root, signal)
    const op = await this.currentOperation(root, signal)
    const output = await this.#read(
      ['diff', '--git', '-r', rev, '--', jjFilePattern(rel)],
      { cwd: root, signal, maxBytes: DIFF_MAX_BYTES + 1 }, op,
    )
    if (output.lossy || Buffer.byteLength(output.stdout, 'utf8') > DIFF_MAX_BYTES) {
      return { kind: 'oversized', path: rel }
    }
    if (output.exitCode !== 0) throw notFound('That comparison is not available.')
    if (fileHeaderCount(output.stdout) > 1) {
      throw badRequest('The path matches more than one file.')
    }
    if (isJjBinaryDiff(output.stdout)) return { kind: 'binary', path: rel }

    const comparison = parseUnifiedDiff(output.stdout)
    if (comparison.hunks.length === 0) {
      // An empty patch means either "no change" or "not in this commit"; list
      // the commit's files to tell them apart without touching the working tree.
      const listed = await this.#read(
        ['file', 'list', '-r', rev, '--', jjFilePattern(rel)],
        { cwd: root, signal }, op,
      )
      if (listed.lossy) throw outputTooLarge()
      if (listed.exitCode !== 0) {
        throw new VcsError('internal', 'The comparison could not be read.')
      }
      if (listed.stdout.trim() === '') throw notFound('That file is not part of the commit.')
      return {
        kind: 'text',
        path: rel,
        before: true,
        after: true,
        hunks: [],
      }
    }
    if (countRenderedLines(comparison.hunks) > DIFF_MAX_LINES) {
      return { kind: 'oversized', path: rel }
    }
    // Jujutsu's `--git` header abbreviates both object ids; the new side's
    // prefix still identifies the text a full read must match.
    const newOid = /^index [0-9a-f]+\.\.([0-9a-f]+)(?: |$)/mu.exec(output.stdout)?.[1]
    return {
      kind: 'text',
      path: rel,
      before: comparison.before,
      after: comparison.after,
      hunks: comparison.hunks,
      ...newOid === undefined || /^0+$/u.test(newOid) ? {} : { newOid },
    }
  }

  /** Read the file's identity and exact contents from one operation. */
  async file(root: string, target: ContentTarget, signal: AbortSignal): Promise<FileContent> {
    if (target.scope !== 'commit') throw badRequest('scope is commit for Jujutsu.')
    const rev = validateRevision(target.rev)
    if (rev === undefined) throw badRequest('rev must be @ or a hexadecimal commit id.')
    const { path } = target

    if (rev === WORKING_COPY_NODE) await this.#observe(root, signal)
    const op = await this.currentOperation(root, signal)
    // A directory lists every file below it; one file's record is far smaller.
    const listed = await this.#read(
      ['file', 'list', '-r', rev, '-T', JJ_FILE_ENTRY_TEMPLATE, '--', jjFilePattern(path)],
      { cwd: root, signal, maxBytes: FILE_LIST_MAX_BYTES }, op,
    )
    if (listed.lossy) throw badRequest('The path names a directory, not a file.')
    if (listed.exitCode !== 0) throw notFound('That commit is not available.')
    const entries = parseJjRecords(listed.stdout).map(parseJjTreeEntry).filter(entry => entry !== undefined)
    const entry = entries.find(candidate => candidate.path === path)
    if (entry === undefined) {
      if (entries.length > 0) throw badRequest('The path names a directory, not a file.')
      return { kind: 'missing', path }
    }
    if (entry.fileType === 'git-submodule') return { kind: 'submodule', path, commit: entry.id }
    if (entry.fileType === 'symlink') return { kind: 'symlink', path }
    if (entry.fileType === 'tree') throw badRequest('The path names a directory, not a file.')

    const shown = await this.#read(
      ['file', 'show', '-r', rev, '--', jjFilePattern(path)],
      { cwd: root, signal, maxBytes: CONTENT_MAX_BYTES + 1 }, op,
    )
    if (shown.lossy) return { kind: 'oversized', path }
    if (shown.exitCode !== 0) throw new VcsError('internal', 'The file could not be read.')
    const text = shown.stdout
    if (looksBinary(text)) return { kind: 'binary', path }
    // A conflict has no single object; its text carries the conflict markers.
    if (entry.conflict || entry.id === null) return { kind: 'text', path, text, lines: countLines(text), conflict: true }
    // Git-backed stores name files by their Git blob id, which also proves the
    // decoded text exact; another store's ids are passed through unverified.
    if (entry.id.length === 40 || entry.id.length === 64) return blobContent(path, text, entry.id, undefined)
    return { kind: 'text', path, text, lines: countLines(text), oid: entry.id }
  }

  async requireEditable(root: string, path: string, signal: AbortSignal): Promise<void> {
    const entry = await this.#read(['file', 'list', '-r', '@', '-T', 'self.conflict()', '--', jjFilePattern(path)],
      { cwd: root, signal, maxBytes: FILE_LIST_MAX_BYTES })
    // Untracked files have no recorded entry. A failed check must not enable the editor.
    if (entry.exitCode !== 0 || entry.lossy || (entry.stdout !== '' && entry.stdout !== 'false')) {
      throw new VcsError('file-not-editable', 'Could not verify a conflict-free file.')
    }
  }

  /** Resolve a tree request, sharing a standalone workspace's snapshot for `@`. */
  async #treeRevision(root: string, target: TreeVersion, signal: AbortSignal): Promise<string> {
    if (target.scope !== 'commit') throw badRequest('scope is commit for Jujutsu.')
    const rev = validateRevision(target.rev)
    if (rev === undefined) throw badRequest('rev must be @ or a hexadecimal commit id.')
    if (rev === WORKING_COPY_NODE) await this.#observe(root, signal)
    return rev
  }

  /**
   * One directory of a commit. `jj file list` reports every file below a
   * prefix, so the Host folds them into direct children and reads directory
   * chains from the same answer; a listing past the output cap is partial.
   */
  async tree(root: string, target: TreeTarget, signal: AbortSignal): Promise<TreeListing> {
    const rev = await this.#treeRevision(root, target, signal)
    const dir = target.path.slice(0, -1)
    const listed = await this.#read(
      ['file', 'list', '-r', rev, '-T', JJ_TREE_TEMPLATE, ...dir === '' ? [] : ['--', jjPrefixPattern(dir)]],
      { cwd: root, signal, maxBytes: TREE_LIST_MAX_BYTES },
    )
    if (listed.exitCode !== 0 && !listed.lossy) throw notFound('That commit is not available.')
    const lines = listed.stdout.split('\n')
    const records = parseJjRecords((listed.lossy ? lines.slice(0, -1) : lines).join('\n'))
    const files = records.flatMap(record => {
      const entry = parseJjTreeEntry(record)
      if (entry === undefined) return []
      const executable = (record as { executable?: unknown }).executable === true
      const type = entry.fileType === 'git-submodule' ? 'submodule' as const : entry.fileType === 'symlink' ? 'symlink' as const : 'file' as const
      return [{
        path: entry.path,
        type,
        ...executable ? { executable } : {},
        ...entry.conflict ? { conflict: true } : {},
        ...type === 'submodule' && entry.id !== null ? { commit: entry.id } : {},
      }]
    })
    const recorded = listFromFiles(dir, files)
    const listing = rev === WORKING_COPY_NODE ? await withEmptyDirs(this.ctx.fs, root, recorded, signal) : recorded
    if (listing.kind === 'missing' && dir === '') return { kind: 'dir', path: '', entries: [], total: 0, truncated: listed.lossy }
    return listed.lossy && listing.kind === 'dir' ? { ...listing, truncated: true } : listing
  }

  /**
   * One file's changes between two commits. An empty patch means the file is
   * the same on both sides or on neither; listing the newer commit tells them apart.
   */
  async compare(root: string, path: string, base: TreeVersion, version: TreeVersion, signal: AbortSignal): Promise<VersionComparison> {
    const from = await this.#treeRevision(root, base, signal)
    const to = await this.#treeRevision(root, version, signal)
    const op = await this.currentOperation(root, signal)
    const output = await this.#read(
      ['diff', '--git', '--context', '0', '--from', from, '--to', to, '--', jjFilePattern(path)],
      { cwd: root, signal, maxBytes: DIFF_MAX_BYTES + 1 }, op,
    )
    if (!output.lossy && output.exitCode !== 0) throw notFound('That comparison is not available.')
    if (!output.lossy && output.stdout.trim() === '') {
      const listed = await this.#read(['file', 'list', '-r', to, '--', jjFilePattern(path)], { cwd: root, signal }, op)
      if (listed.lossy || listed.exitCode !== 0) throw new VcsError('internal', 'The comparison could not be read.')
      return listed.stdout.trim() === '' ? { kind: 'missing', path } : { kind: 'text', path, hunks: [] }
    }
    return readComparison(path, output, isJjBinaryDiff)
  }

  /** Search every path of a commit. */
  async treeSearch(root: string, target: TreeTarget, query: string, signal: AbortSignal): Promise<TreeSearchAnswer> {
    const rev = await this.#treeRevision(root, target, signal)
    const listed = await this.#read(['file', 'list', '-r', rev, '-T', JJ_PATH_TEMPLATE], { cwd: root, signal, maxBytes: TREE_LIST_MAX_BYTES })
    if (listed.exitCode !== 0 && !listed.lossy) throw notFound('That commit is not available.')
    const lines = listed.stdout.split('\n')
    const completeLines = listed.lossy ? lines.slice(0, -1) : lines
    const paths = completeLines.flatMap(line => {
      if (line === '') return []
      let path: unknown
      try {
        path = JSON.parse(line)
      } catch {
        throw new VcsError('internal', 'The file list could not be read.')
      }
      if (typeof path !== 'string') {
        throw new VcsError('internal', 'The file list could not be read.')
      }
      return [path]
    })
    const answer = searchPaths(paths, query)
    return listed.lossy ? { ...answer, truncated: true } : answer
  }

  /** Search the text of every file of a commit. */
  async contentSearch(root: string, version: TreeVersion, query: string, signal: AbortSignal): Promise<ContentSearchAnswer> {
    const rev = await this.#treeRevision(root, version, signal)
    const op = await this.currentOperation(root, signal)
    // Everything after the kind is the literal text, quotes and backslashes included.
    const search = (...options: string[]) => this.#read(
      ['file', 'search', '-r', rev, '--skip-binary', ...options, '--pattern', `substring-i:${query}`],
      { cwd: root, signal, maxBytes: CONTENT_MAX_BYTES * 2 }, op,
    )
    const found = await search('-n')
    if (found.exitCode !== 0 && !found.lossy) throw new VcsError('internal', 'The files could not be searched.')
    const output = found.lossy ? found.stdout.slice(0, found.stdout.lastIndexOf('\n') + 1) : found.stdout
    const hits = await parseJjHits(output, async () => (await search('--name-only')).stdout.split('\n'))
    return contentAnswer(hits, query, found.lossy)
  }

  /**
   * A colocated workspace cannot snapshot before a move or deletion. Verify
   * recorded file bytes first so later edits cannot pass as already saved.
   */
  async fileFacts(root: string, paths: readonly string[], signal: AbortSignal): Promise<FileFacts> {
    const colocated = await this.#observe(root, signal, 'refresh')
    const state = colocated ? await readState(this.runner, root, signal) : undefined
    const guard = state && await guardCheckout(this.runner, root, signal, state)
    const listed = await this.#read(
      ['file', 'list', '-r', WORKING_COPY_NODE, '-T', JJ_TREE_TEMPLATE, '--', ...paths.map(jjPrefixPattern)],
      { cwd: root, signal, maxBytes: TREE_LIST_MAX_BYTES }, state?.op,
    )
    if (listed.lossy) throw outputTooLarge()
    if (listed.exitCode !== 0) throw new VcsError('internal', 'The working copy could not be read.')
    const unverified = () => new VcsError('worktree-protected', 'Could not verify the selected files against the recorded working copy.')
    let records: JjRecord[]
    try {
      records = parseJjRecords(listed.stdout)
    } catch (error) {
      if (colocated && error instanceof VcsError && error.code === 'internal') throw unverified()
      throw error
    }
    const recorded = records.map(parseJjTreeEntry).filter(entry => entry !== undefined)
    if (colocated && !recorded.some(entry => entry.conflict || entry.fileType === 'git-submodule')) {
      // Browsing may skip malformed records. Here every emitted line must count.
      if (recorded.length !== listed.stdout.split('\n').length - 1) throw unverified()
      const files = recorded.map(({ path, fileType, id }) => {
        if (fileType !== 'file' || !isFullSha(id) || validateRelPath(path) !== path || isRepositoryMetadataPath(path)) throw unverified()
        return { path, before: id }
      })
      await verifyFiles(this.runner, root, signal, files, 'before')
    }
    const onDisk = await unrecordedOnDisk(this.ctx.fs, root, paths, recorded.map(entry => entry.path), signal)
    await guard?.recheck()
    return {
      nested: recorded.find(entry => entry.fileType === 'git-submodule')?.path ?? onDisk.nested,
      conflicted: recorded.find(entry => entry.conflict)?.path ?? null,
      unrecorded: { paths: onDisk.paths.slice(0, UNRECORDED_SAMPLE_MAX), total: onDisk.paths.length, more: false },
    }
  }

  async metadataDir(root: string): Promise<string> {
    return join(root, '.jj')
  }
}

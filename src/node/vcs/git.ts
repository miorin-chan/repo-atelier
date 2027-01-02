/**
 * Git backend: status, one file's comparison, history, commit detail, branch
 * listing, switching, branch actions, tag actions, commit actions, and sync.
 *
 * Every route but the writes reads. Sync's fast-forward-or-push rules live in
 * `../sync.js`; the branch actions live in `../branch-ops.js`, the tag
 * actions in `../tag-ops.js`, and the commit actions in `../commit-ops.js`.
 * The runner states the fixed safety flags in `../git.js`; argv here is built
 * from fixed strings plus values already validated by the handler or by this
 * module, never from a shell.
 */

import { basename, dirname, join } from 'node:path'

import type { AtelierHost, AtelierFsTarget } from '../host.js'

import type { ActivityRepositoryAnswer, ActivityRequest } from '../../core/activity.js'
import type { ContentSearchAnswer } from '../../core/content-search.js'
import { TIMEOUT_MS } from '../command.js'
import type { RunOptions } from '../command.js'
import {
  badRequest,
  errorCode,
  errorMessage,
  notFound,
  outputTooLarge,
  VcsError,
} from '../../core/errors.js'
import {
  COMMIT_FILE_MAX,
  COMMIT_FORMAT,
  parseCommitMetadata,
  readCommitFiles,
} from '../git/commit.js'
import {
  countRenderedLines,
  decodeFileContent,
  DIFF_MAX_BYTES,
  DIFF_MAX_LINES,
  fileHeaderCount,
  isBinaryDiff,
  parseUnifiedDiff,
  syntheticNewFile,
} from '../../core/diff.js'
import { blobContent, CONTENT_MAX_BYTES, countLines, looksBinary } from '../content.js'
import type { ContentTarget, FileContent } from '../content.js'
import type { FileFacts } from '../file-ops.js'
import { gitFileFacts } from '../git/files.js'
import { gitCompare, gitContentSearch, gitTree, gitTreeSearch } from '../git/tree.js'
import type { TreeListing, TreeSearchAnswer, TreeTarget, TreeVersion, VersionComparison } from '../../core/tree.js'
import { GitRunner } from '../git/runner.js'
import { mainRemote } from '../avatars.js'
import type { AuthorOrigin } from '../avatars.js'
import { gitOperations, gitOperationDetail, previewGitRecovery, runGitRecovery } from '../git/operations.js'
import type { OperationQuery, OperationView, RecoveryQuery, RecoveryWrite } from '../../core/operations.js'
import { annotateRemoteRefs, LOG_FORMAT, LOG_SKIP_MAX, parseLog, parseRefNames } from '../git/log.js'
import type { Ref } from '../git/log.js'
import { WORKING_TREE_NODE } from '../../core/nodes.js'
import { EMPTY_TREE, isFullSha, isGitMetadataPath, isRepositoryMetadataPath, literalPathspec, validateRelPath } from '../paths.js'
import type { IndexHead, IndexTransactionRunner } from '../git/index-transaction.js'
import type { StatusBranch } from '../../core/status.js'
import { buildStatusGroups, parseNumstat, parsePorcelainV2 } from '../../core/status.js'
import { containPath } from '../contain.js'
import { joinMovedFiles } from '../git/moved-files.js'
import { gitDirectory, listGitRemotes, readGitOperation, remoteNames, upstreamName } from '../git/utils.js'
import { requireCommit, requireLocalBranch } from '../git/ref-utils.js'
import type { GitBranchOpResult, GitBranchRequest } from '../git/branch-ops.js'
import { runGitBranchOp, switchBranch } from '../git/branch-ops.js'
import { runGitBranchManagement } from '../git/branch-management.js'
import { listGitRefs, listRemoteTags } from '../git/ref-list.js'
import type { BranchManagementRequest, BranchManagementResult, RefIdentity, RefQuery, TagRequest, TagResult } from '../../core/refs.js'
import { runGitTagOp } from '../git/tag-ops.js'
import type { GitCommitOpResult, GitCommitRequest } from '../git/commit-ops.js'
import { runGitCommitOp } from '../git/commit-ops.js'
import { listStashes, readStashDetail, requireStash } from '../git/stash.js'
import type { StashCheck, StashDetailAnswer, StashMode, StashRequest, StashResult } from '../../core/stash-types.js'
import { checkStash, runStashOp } from '../git/stash-ops.js'
import { previewPublish, syncGitBranch } from '../git/sync.js'
import type { PublishTarget } from '../../core/protocol.js'
import type { SyncMode } from '../git/sync.js'
import { fetchGitRemote, selectGitFetchRemotes } from '../git/fetch.js'
import type { FetchMode } from '../git/fetch.js'
import {
  applyIndexPatch, readStagingPatch, requireStagingFiles, requireStagingTarget, selectedIndexPatch,
  staleDiff, stagingSourceFits, stagingUnsupported, updateIndexFiles,
} from '../git/staging.js'
import type { StagingPatch } from '../git/staging.js'
import { StageHistory } from '../git/stage-history.js'
import type { StageHistoryTips, StageReplayResult, StageResult } from '../git/stage-history.js'
import type { Worktree, WorktreeOptions } from '../git/worktrees.js'
import { discoverGitWorktrees, gitCommonDirAt } from '../git/worktrees.js'
import { createGitWorktree, removeGitWorktree } from '../git/worktree-ops.js'
import type { GitVersion, OverviewReadOptions, OverviewRepository } from '../git/overview.js'
import { readGitOverview, readGitVersion } from '../git/overview.js'
import type { RecheckTarget, WorktreeChange, WorktreeCreate } from '../worktree-ops.js'
import type { VcsCapabilities } from '../../core/capabilities.js'
import { GIT_CAPABILITIES, GIT_WORKTREE_CAPABILITIES } from '../../core/capabilities.js'
import type {
  BranchListing,
  CommitAnswer,
  DiffAnswer,
  DiffTarget,
  GitStageTarget,
  LogPage,
  LogPageAnswer,
  RemoteListing,
  ReplayOperation,
  SyncAnswer,
  UntrackedEntry,
  UntrackedListing,
  VcsBackend,
  VcsHead,
  VcsStatus,
} from './index.js'

/** Most entries one expanded untracked directory lists. */
const UNTRACKED_MAX = 500

/** Concurrent content reads for one worktree's untracked line total. */
const UNTRACKED_READS = 4

/** Most local branches the switch menu lists. */
const BRANCH_MAX = 500

/** The comparisons the diff route serves for Git. */
const SCOPES: Set<string> = new Set(['staged', 'unstaged', 'untracked', 'commit', 'stash', 'stash-untracked'])

/** Git's file modes for a symbolic link and a submodule commit. */
const SYMLINK_MODE = '120000'
const GITLINK_MODE = '160000'

/** One tree or index entry a full-text read resolved. */
interface BlobEntry {
  mode: string
  type: string
  oid: string
  size?: number
}

/** Parse `ls-tree -z -l` records into the entry at exactly one path. */
function treeEntryAt(output: string, path: string): BlobEntry | null {
  for (const record of output.split('\0')) {
    const tab = record.indexOf('\t')
    if (tab < 0 || record.slice(tab + 1) !== path) continue
    const [mode, type, oid, size] = record.slice(0, tab).split(/ +/u)
    return { mode, type, oid, ...size === '-' || size === undefined ? {} : { size: Number(size) } }
  }
  return null
}

/** A staging write applies only to the branch and commit its status read saw. */
function requireHead(branch: StatusBranch, head: IndexHead): void {
  const ref = branch.detached ? null : `refs/heads/${branch.name}`
  if (head.oid !== branch.oid || head.ref !== ref) throw staleDiff()
}

/** The error text a caught filesystem failure carries, for classification only. */
function caughtText(error: unknown): string {
  return `${errorCode(error) ?? ''} ${errorMessage(error)}`
}

/** Ask which working-tree paths Git ignores, in one batch. */
async function ignoredPaths(
  git: GitRunner,
  root: string,
  paths: string[],
  signal: AbortSignal,
): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  // check-ignore parses leading colons as pathspec magic even with --stdin.
  const literal = paths.map(path => path.startsWith(':') ? `./${path}` : path)
  const result = await git.run(['check-ignore', '-z', '--stdin', '--'], {
    cwd: root,
    signal,
    stdin: `${literal.join('\0')}\0`,
  })
  // 0 means "some paths matched", 1 means "none matched"; both are answers.
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new VcsError('internal', 'Ignored paths could not be checked.')
  }
  const matches = new Set(result.stdout.split('\0'))
  return new Set(paths.filter((path, i) => path !== '' && matches.has(literal[i])))
}

/** The Git backend. */
export class GitBackend implements VcsBackend {
  /** The Host context. */
  declare readonly ctx: AtelierHost
  /** The `git` runner with its fixed safety flags. */
  declare readonly git: GitRunner
  /** In-memory staging history for this backend's lifetime. */
  declare readonly stageHistory: StageHistory

  constructor(ctx: AtelierHost, git = new GitRunner(ctx)) {
    this.ctx = ctx
    this.git = git
    this.stageHistory = new StageHistory(ctx, this.git)
  }

  /** The installed release, read once it answers. */
  #version: GitVersion | undefined

  /** Capabilities the client reads to choose its layout. */
  get capabilities(): VcsCapabilities {
    return GIT_CAPABILITIES
  }

  /** The installed Git release; an unreadable answer is asked again next time. */
  async version(cwd: string, signal: AbortSignal): Promise<GitVersion | null> {
    if (this.#version !== undefined) return this.#version
    const version = await readGitVersion(this.git, cwd, signal)
    if (version !== null) this.#version = version
    return version
  }

  /** One repository's pointers, bases, and occupancy for the overview. */
  overview(root: string, options: OverviewReadOptions): Promise<OverviewRepository> {
    return readGitOverview({ ctx: this.ctx, git: this.git, root, ...options, getVersion: () => this.version(root, options.signal) })
  }

  /** Registered sibling trees can be browsed, never used for panel actions. */
  get worktreeCapabilities(): VcsCapabilities {
    return GIT_WORKTREE_CAPABILITIES
  }

  commonDir(root: string, signal: AbortSignal): Promise<string | null> {
    return gitCommonDirAt(this.git, root, signal)
  }

  operations(root: string, query: OperationQuery, signal: AbortSignal) {
    return gitOperations(this.git, root, query, signal)
  }

  operationDetail(root: string, view: OperationView, signal: AbortSignal) {
    return gitOperationDetail(this.git, root, view, signal)
  }

  previewRecovery(root: string, input: RecoveryQuery, signal: AbortSignal) {
    return previewGitRecovery(this.git, root, input, signal)
  }

  recover(root: string, input: RecoveryWrite, signal: AbortSignal, changed: WorktreeChange) {
    return runGitRecovery(this.git, root, input, signal, changed)
  }

  gitDir(root: string, signal: AbortSignal): Promise<string | null> {
    return gitDirectory(this.ctx, this.git, root, signal)
  }

  ignoredPaths(root: string, paths: string[], signal: AbortSignal): Promise<Set<string>> {
    return ignoredPaths(this.git, root, paths, signal)
  }

  /** Full names include the configured upstream even while its loose ref is absent. */
  async watchedRefs(root: string, signal: AbortSignal): Promise<string[]> {
    const symbolic = await this.git.run(['symbolic-ref', '-q', 'HEAD'], { cwd: root, signal })
    if (symbolic.lossy || symbolic.exitCode !== 0 || !symbolic.stdout.endsWith('\n')) return []
    const head = symbolic.stdout.slice(0, -1)
    if (!head.startsWith('refs/heads/')) return []
    const refs = await this.git.run(['for-each-ref', '--format=%(refname)%00%(upstream)', head], { cwd: root, signal })
    const line = refs.exitCode === 0 && !refs.lossy && refs.stdout.split('\n').find(record => record.startsWith(`${head}\0`))
    const upstream = line ? line.slice(head.length + 1) : ''
    return upstream.startsWith('refs/') && upstream !== head ? [head, upstream] : [head]
  }

  worktrees(
    root: string,
    signal: AbortSignal,
    options?: WorktreeOptions,
  ): AsyncGenerator<Worktree> {
    return discoverGitWorktrees(this.ctx, this.git, root, signal, options)
  }

  createWorktree(root: string, common: string, request: WorktreeCreate, signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange): Promise<void> {
    return createGitWorktree(this.ctx, this.git, root, common, request, signal, recheck, changed)
  }

  deleteWorktree(root: string, _common: string, tree: Worktree, _action: 'remove' | 'forget', signal: AbortSignal, recheck: RecheckTarget, changed: WorktreeChange): Promise<void> {
    return removeGitWorktree(this.ctx, this.git, root, tree, signal, recheck, changed)
  }

  /** Fail with `vcs-missing` when this host has no git. */
  async require(signal: AbortSignal): Promise<void> {
    if (await this.git.resolve(signal) === null) {
      throw new VcsError('vcs-missing', 'git is not available on this host.')
    }
  }

  /** Read-only head identity without scanning the working tree or index. */
  async head(root: string, signal: AbortSignal): Promise<VcsHead | null> {
    if (await this.git.resolve(signal) === null) return null
    const [symbolic, verified] = await Promise.all([
      this.git.run(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: root, signal }),
      this.git.run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: root, signal }),
    ])
    if (symbolic.lossy || verified.lossy) return null
    const name = symbolic.exitCode === 0 ? symbolic.stdout.trim() : ''
    const hasCommit = verified.exitCode === 0
    if (name !== '') return hasCommit ? { kind: 'branch', name } : { kind: 'unborn' }
    return hasCommit ? { kind: 'detached' } : null
  }

  /** Working-tree status and the three file groups. */
  async status(root: string, signal: AbortSignal, { checkout = false }: { checkout?: boolean } = {}): Promise<VcsStatus> {
    const statusResult = await this.git.run(
      ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal'],
      { cwd: root, signal },
    )
    if (statusResult.lossy) throw outputTooLarge()
    if (statusResult.exitCode !== 0) {
      throw new VcsError('internal', 'The repository status could not be read.')
    }
    const parsed = parsePorcelainV2(statusResult.stdout)
    const dirty = parsed.entries.length
    const entries = await joinMovedFiles(this.ctx, this.git, root, parsed.entries, signal)
    const moved = new Set(entries.filter(entry => entry.worktree === 'R').map(entry => entry.path))
    const untracked = entries.filter(entry => entry.untracked).map(entry => entry.path)
    const [staged, unstaged, untrackedAdded, operation] = await Promise.all([
      this.git.run(['--no-pager', 'diff', '--numstat', '-z', '--cached'], {
        cwd: root,
        signal,
      }),
      this.git.run(['--no-pager', 'diff', '--numstat', '-z'], {
        cwd: root,
        signal,
      }),
      this.#untrackedLineTotal(root, untracked, moved, signal),
      checkout ? this.#checkoutOperation(root, signal) : null,
    ])
    if (staged.lossy || unstaged.lossy) throw outputTooLarge()

    const grouped = buildStatusGroups(
      entries,
      parseNumstat(staged.stdout),
      parseNumstat(unstaged.stdout),
    )
    const defaultNode = grouped.total > 0
      ? WORKING_TREE_NODE
      : (parsed.branch.oid ?? WORKING_TREE_NODE)
    return {
      branch: parsed.branch,
      groups: grouped.groups,
      truncated: grouped.truncated,
      total: grouped.total,
      ...(checkout ? { checkout: { dirty, operation } } : {}),
      untrackedTotal: grouped.untrackedTotal,
      untrackedAdded,
      defaultNode,
    }
  }

  /** A linked tree's operation markers live in its private Git directory. */
  async #checkoutOperation(root: string, signal: AbortSignal) {
    try {
      const marker = join(root, '.git')
      const directory = (await this.ctx.fs.lstat(marker, undefined, signal))?.type === 'directory'
        ? marker : await this.gitDir(root, signal)
      return directory === null ? null : await readGitOperation(this.ctx, directory, signal)
    } catch {
      signal.throwIfAborted()
      return null
    }
  }

  /** Count regular UTF-8 files before the status groups are capped. */
  async #untrackedLineTotal(root: string, paths: string[], moved: ReadonlySet<string>, signal: AbortSignal): Promise<number | null> {
    if (paths.length === 0) return 0
    const countSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    try {
      if (paths.some(path => path.endsWith('/'))) {
        const listed = await this.git.run(['ls-files', '--others', '--exclude-standard', '-z'], {
          cwd: root,
          signal: countSignal,
        })
        if (listed.exitCode !== 0 || listed.lossy) return null
        // A trailing slash identifies a nested repository, which Git stages as a gitlink.
        paths = listed.stdout.split('\0').filter(path => path !== '' && !path.endsWith('/') && !moved.has(path))
      }
      const repository = await this.ctx.fs.resolve(root, { signal: countSignal })
      let added = 0
      for (let start = 0; start < paths.length; start += UNTRACKED_READS) {
        countSignal.throwIfAborted()
        const batch = await Promise.allSettled(paths.slice(start, start + UNTRACKED_READS).map(path =>
          this.#untrackedFileLines(repository, join(root, path), countSignal)))
        countSignal.throwIfAborted()
        for (const result of batch) {
          if (result.status === 'rejected') return null
          added += result.value
        }
      }
      return added
    } catch {
      signal.throwIfAborted()
      return null
    }
  }

  /** Use the new-file diff's LF and UTF-8 rules, including an unterminated last line. */
  async #untrackedFileLines(repository: AtelierFsTarget, path: string, signal: AbortSignal): Promise<number> {
    const fs = this.ctx.fs
    const info = await fs.lstat(path, undefined, signal)
    if (info?.type !== 'file') return 0
    const target = await fs.resolve(path, { signal })
    if (!fs.contains(repository, target)) throw badRequest('The path is outside the repository.')

    try {
      let chunks: Iterable<string> | AsyncIterable<string>
      if (info.size !== undefined && info.size <= DIFF_MAX_BYTES) {
        const content = decodeFileContent(await fs.readBytes(target, signal, DIFF_MAX_BYTES))
        if (content.binary) return 0
        chunks = [content.text]
      } else {
        chunks = await fs.streamText(target, signal)
      }

      let lines = 0
      let finalLine = 0
      for await (const text of chunks) {
        if (text === '') continue
        if (text.includes('\0')) return 0
        for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) lines += 1
        finalLine = text.endsWith('\n') ? 0 : 1
      }
      return lines + finalLine
    } catch (error) {
      if (errorCode(error) === 'FS_NOT_TEXT') return 0
      throw error
    }
  }

  /** Direct children of one untracked directory. */
  async untracked(root: string, raw: unknown, signal: AbortSignal): Promise<UntrackedListing> {
    if (typeof raw !== 'string' || !raw.endsWith('/')) {
      throw badRequest('path must be a directory path ending with /.')
    }
    const rel = validateRelPath(raw.slice(0, -1))
    if (rel === undefined) throw badRequest('path must be a repository-relative directory.')

    const target = await containPath(this.ctx, root, rel, signal)
    const info = await this.ctx.fs.stat(target, signal).catch(() => undefined)
    if (info === undefined) throw notFound('That directory is not present.')
    if (info.type !== 'directory') throw badRequest('That path is not a directory.')

    let listing
    try {
      listing = await this.ctx.fs.listDir(target, signal)
    } catch {
      throw notFound('That directory could not be read.')
    }

    const childPaths = listing.map(entry => `${rel}/${entry.name}`)
    const ignored = await ignoredPaths(this.git, root, childPaths, signal)

    const entries: UntrackedEntry[] = []
    for (const entry of listing) {
      const entryPath = `${rel}/${entry.name}`
      if (ignored.has(entryPath)) continue
      entries.push({
        name: entry.name,
        path: entryPath,
        type: entry.type === 'directory' ? 'directory' : 'file',
      })
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const truncated = entries.length > UNTRACKED_MAX
    return {
      path: `${rel}/`,
      entries: truncated ? entries.slice(0, UNTRACKED_MAX) : entries,
      truncated,
    }
  }

  /**
   * Resolve `rev` for a commit diff into the two commits to compare.
   *
   * The id is hexadecimal and resolved to a full commit before it is used in
   * any further argv, so a request value never becomes an option or a revision
   * expression beyond `rev-parse --verify`.
   */
  async resolveDiffCommit(rawRev: unknown, root: string, signal: AbortSignal): Promise<{ from: string, to: string }> {
    const to = await requireCommit(this.git, root, rawRev, signal, 'rev')

    const parentsResult = await this.git.run(['rev-list', '--parents', '-n', '1', to], {
      cwd: root,
      signal,
    })
    if (parentsResult.exitCode !== 0) {
      throw new VcsError('internal', 'The commit parents could not be read.')
    }
    const [, ...parents] = parentsResult.stdout.trim().split(' ').filter(value => value !== '')
    // A root commit has nothing to compare against, so it diffs from the empty
    // tree: every file in it renders as added.
    return { from: parents.length > 0 ? parents[0] : EMPTY_TREE, to }
  }

  /** Ask whether git's numstat calls the requested comparison binary. */
  async binaryFromNumstat(
    root: string,
    scope: string,
    range: { from: string, to: string } | undefined,
    paths: string[],
    rel: string,
    signal: AbortSignal,
    git: IndexTransactionRunner = this.git,
  ): Promise<boolean> {
    const args = ['--no-pager', 'diff', '--numstat', '-z', '--no-color']
    if (scope === 'staged') args.push('--cached')
    if (range !== undefined) args.push(range.from, range.to)
    args.push('--', ...paths.map(literalPathspec))
    const result = await git.run(args, { cwd: root, signal })
    if (result.lossy) throw outputTooLarge()
    if (result.exitCode !== 0) return false
    return parseNumstat(result.stdout).get(rel)?.binary === true
  }

  /** Confirm that a path is present on the commit side of a commit comparison. */
  async commitPathType(
    root: string,
    rev: string,
    rel: string,
    signal: AbortSignal,
  ): Promise<'blob' | 'tree' | 'absent'> {
    const result = await this.git.run(['cat-file', '-t', `${rev}:${rel}`], { cwd: root, signal })
    if (result.exitCode !== 0) return 'absent'
    const type = result.stdout.trim()
    return type === 'blob' || type === 'tree' ? type : 'absent'
  }

  /** Confirm that a path is tracked in the index. */
  async trackedInIndex(
    root: string,
    rel: string,
    signal: AbortSignal,
    git: IndexTransactionRunner = this.git,
  ): Promise<boolean> {
    const result = await git.run(['ls-files', '-z', '--', literalPathspec(rel)], {
      cwd: root,
      signal,
    })
    if (result.exitCode !== 0 || result.lossy) return false
    return result.stdout !== ''
  }

  /** Present one untracked file as a wholly new text or binary file. */
  async untrackedDiff(
    root: string,
    rel: string,
    target: AtelierFsTarget,
    signal: AbortSignal,
    allowStaging: boolean,
    git: IndexTransactionRunner = this.git,
  ): Promise<DiffAnswer> {
    const info = await this.ctx.fs.stat(target, signal).catch(() => undefined)
    if (info === undefined) throw notFound('That file is not present.')
    if (info.type !== 'file') throw badRequest('That path is not a file.')
    if (info.size !== undefined && info.size > DIFF_MAX_BYTES) {
      return { kind: 'oversized', path: rel }
    }

    let bytes
    try {
      bytes = await this.ctx.fs.readBytes(target, signal, DIFF_MAX_BYTES + 1)
    } catch (error) {
      if (/TOO_LARGE|too large/iu.test(caughtText(error))) return { kind: 'oversized', path: rel }
      throw notFound('That file is no longer available.')
    }
    if (bytes.byteLength > DIFF_MAX_BYTES) return { kind: 'oversized', path: rel }

    const decoded = decodeFileContent(bytes)
    if (decoded.binary) return { kind: 'binary', path: rel }
    const comparison = syntheticNewFile(decoded.text)
    if (countRenderedLines(comparison.hunks) > DIFF_MAX_LINES) {
      return { kind: 'oversized', path: rel }
    }
    const stagingPatch = allowStaging && comparison.hunks.length > 0 && !decoded.text.includes('\r')
      ? await this.#untrackedStagingPatch(root, rel, comparison.hunks[0].lines, signal, git)
      : undefined
    return { kind: 'text', path: rel, ...comparison, stagingPatch }
  }

  /** Confirm that Git sees the same regular file and can stage raw text bytes. */
  async #untrackedStagingPatch(
    root: string,
    path: string,
    lines: string[],
    signal: AbortSignal,
    git: IndexTransactionRunner,
  ): Promise<StagingPatch | undefined> {
    const options: RunOptions = { cwd: root, signal, maxBytes: DIFF_MAX_BYTES + 1 }
    const attrs = await git.run(['check-attr', '-z', 'filter', 'working-tree-encoding', 'ident', 'diff', '--', path], options)
    if (attrs.exitCode !== 0 || attrs.lossy) return undefined
    const values = attrs.stdout.split('\0').filter((_, index) => index % 3 === 2)
    if (values.length !== 4 || values[3] !== 'unspecified'
      || values.slice(0, 3).some(value => value !== 'unspecified' && value !== 'unset')) return undefined

    const output = await git.run([
      '--no-pager', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color',
      '--full-index', '--src-prefix=a/', '--dst-prefix=b/', '--', '/dev/null', path,
    ], options)
    if (output.exitCode !== 1 || output.lossy) return undefined
    let raw = output.stdout
    const executableMode = /^new file mode 100755$/mu
    if (executableMode.test(raw)) {
      const fileMode = await git.run(['config', '--bool', '--get', 'core.fileMode'], options)
      if (fileMode.exitCode === 0 && fileMode.stdout.trim() === 'false') {
        raw = raw.replace(executableMode, 'new file mode 100644')
      }
    }
    const patch = readStagingPatch(raw, { scope: 'untracked', path })
    if (patch?.hunks.length !== 1) return undefined
    const [hunk] = patch.hunks
    if (lines.length !== hunk.lines.length || !lines.every((line, index) => line === hunk.lines[index])) return undefined
    return patch
  }

  /** One file comparison, plus whether its lines can be staged. */
  async diff(root: string, target: DiffTarget, signal: AbortSignal): Promise<DiffAnswer> {
    const result = await this.#readDiff(root, target, signal)
    if (result.kind !== 'text') return result
    const { stagingPatch, ...answer } = result
    if (stagingPatch === undefined || !await stagingSourceFits(this.git, root, stagingPatch, signal)) {
      return answer
    }
    return { ...answer, lineStaging: true, fingerprint: stagingPatch.fingerprint }
  }

  stageHistoryTips(root: string): StageHistoryTips {
    return this.stageHistory.tips(root)
  }

  replayStage(root: string, operation: ReplayOperation, signal: AbortSignal): Promise<StageReplayResult> {
    return this.stageHistory.replay(root, operation, signal)
  }

  aroundHistoryWrite<T>(root: string, signal: AbortSignal, write: () => Promise<T>): Promise<T> {
    return this.stageHistory.aroundWrite(root, signal, write)
  }

  /** One staging write: whole files, or selected lines of one file. */
  stage(root: string, target: GitStageTarget, signal: AbortSignal): Promise<StageResult> {
    return this.stageHistory.stage(root, target, signal, (git, head) => this.#applyStage(git, root, target, head, signal))
  }

  async #applyStage(
    git: IndexTransactionRunner,
    root: string,
    target: GitStageTarget,
    head: IndexHead,
    signal: AbortSignal,
  ): Promise<{ paths: string[], files?: string[] }> {
    if (target.files !== undefined) {
      const resolved = await requireStagingFiles(git, root, target, signal)
      requireHead(resolved.branch, head)
      await updateIndexFiles(git, root, target.scope, resolved, signal)
      return { paths: resolved.paths, files: resolved.files }
    }
    const { scope, path, fingerprint, lines } = target
    const file = await requireStagingTarget(git, root, target, signal)
    requireHead(file.branch, head)
    if (fingerprint !== undefined || lines !== undefined) {
      if (file.renamed) throw stagingUnsupported()
      let comparison: DiffAnswer
      try {
        comparison = await this.#readDiff(root, target, signal, git)
      } catch (error) {
        if (errorCode(error) === 'not-found' || errorCode(error) === 'bad-request') throw staleDiff()
        throw error
      }
      if (comparison.kind !== 'text') throw stagingUnsupported()
      const patch = comparison.stagingPatch
      if (patch === undefined) throw stagingUnsupported()
      if (patch.fingerprint !== fingerprint) throw staleDiff()
      if (lines !== undefined) {
        const selection = await selectedIndexPatch(git, root, { scope, path, lines }, patch, signal)
        await applyIndexPatch(git, root, selection, signal)
        return { paths: [path] }
      }
    }
    await updateIndexFiles(git, root, scope, file, signal)
    return { paths: file.paths }
  }

  /** One file comparison. */
  async #readDiff(
    root: string,
    target: DiffTarget,
    signal: AbortSignal,
    git: IndexTransactionRunner = this.git,
  ): Promise<DiffAnswer> {
    const { scope, path: rel, oldPath } = target
    if (!SCOPES.has(scope)) {
      throw badRequest('scope is unstaged, staged, untracked, commit, stash, or stash-untracked.')
    }

    const stashScope = scope === 'stash' || scope === 'stash-untracked'
    // Stash comparisons never access the checkout, which might now have a
    // different file or symlink at the same path.
    const resolvedTarget = stashScope ? undefined : await containPath(this.ctx, root, rel, signal)
    if (scope === 'untracked' && resolvedTarget !== undefined) {
      return this.untrackedDiff(root, rel, resolvedTarget, signal, target.readOnly !== true, git)
    }
    if (!stashScope && oldPath !== undefined) await containPath(this.ctx, root, oldPath, signal)
    // A rename is only detected when both sides are named; one path reads as a
    // brand-new or deleted file instead.
    const paths = oldPath === undefined || oldPath === rel ? [rel] : [oldPath, rel]

    if (scope === 'unstaged' && paths.length === 2 && !(await this.trackedInIndex(root, rel, signal, git))) {
      return this.#movedDiff(root, rel, paths[0], signal, git)
    }

    let range: { from: string, to: string } | undefined
    if (scope === 'commit') {
      const resolved = await this.resolveDiffCommit(target.rev, root, signal)
      range = { from: resolved.from, to: resolved.to }
    } else if (stashScope) {
      const stash = await requireStash(this.git, root, target.rev, signal)
      if (scope === 'stash') range = { from: stash.base, to: stash.sha }
      else {
        if (stash.untracked === null) throw notFound('That stash has no untracked files.')
        const empty = await git.run(['hash-object', '-t', 'tree', '--stdin'], { cwd: root, signal, stdin: '' })
        const from = empty.stdout.trim()
        if (empty.lossy || empty.exitCode !== 0 || !isFullSha(from)) throw new VcsError('internal', 'The empty tree could not be resolved.')
        range = { from, to: stash.untracked }
      }
    }

    if (scope === 'unstaged' && resolvedTarget !== undefined
      && (await this.ctx.fs.stat(resolvedTarget, signal).catch(() => undefined))?.type === 'directory') {
      throw badRequest('That path is a directory, not a file.')
    }

    const args = [
      '--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--full-index', '-U3',
      '--src-prefix=a/', '--dst-prefix=b/', '--output-indicator-old=-', '--output-indicator-new=+', '--output-indicator-context= ',
    ]
    if (scope === 'staged') args.push('--cached')
    if (range !== undefined) {
      if (stashScope) args.push('-M')
      args.push(range.from, range.to)
    }
    args.push('--', ...paths.map(literalPathspec))
    const output = await git.run(args, {
      cwd: root,
      signal,
      maxBytes: DIFF_MAX_BYTES + 1,
    })
    if (output.lossy || Buffer.byteLength(output.stdout, 'utf8') > DIFF_MAX_BYTES) {
      return { kind: 'oversized', path: rel }
    }
    if (output.exitCode !== 0) {
      throw new VcsError('internal', 'The comparison could not be read.')
    }
    if (fileHeaderCount(output.stdout) > 1) {
      throw badRequest('The path matches more than one file.')
    }
    if (isBinaryDiff(output.stdout)) return { kind: 'binary', path: rel }

    const comparison = parseUnifiedDiff(output.stdout)
    if (comparison.hunks.length === 0) {
      if (await this.binaryFromNumstat(root, scope, range, paths, rel, signal, git)) {
        return { kind: 'binary', path: rel }
      }
      if (range !== undefined) {
        const type = await this.commitPathType(root, range.to, rel, signal)
        if (type === 'tree') throw badRequest('The path names a directory, not a file.')
        if (type !== 'blob') throw notFound('That file is not part of the comparison.')
      } else if (scope === 'staged') {
        if (!(await this.trackedInIndex(root, rel, signal, git))) {
          throw notFound('That file is not staged.')
        }
      } else {
        const fresh = resolvedTarget === undefined ? undefined
          : await this.ctx.fs.stat(resolvedTarget, signal).catch(() => undefined)
        if (fresh === undefined) throw notFound('That file is not present.')
        if (fresh.type === 'directory') throw badRequest('That path is a directory, not a file.')
      }
    }
    if (countRenderedLines(comparison.hunks) > DIFF_MAX_LINES) {
      return { kind: 'oversized', path: rel }
    }
    const stagingScope = scope === 'staged' || scope === 'unstaged' || scope === 'untracked' ? scope : undefined
    const stagingPatch = stagingScope !== undefined && oldPath === undefined && target.readOnly !== true
      && comparison.hunks.length > 0
      ? readStagingPatch(output.stdout, { scope: stagingScope, path: rel })
      : undefined
    // Full-index patch headers identify the exact objects on both sides: the
    // index side both working-tree comparisons share, and the new side a full
    // text read must match before it fills gaps.
    const objects = /^index ([0-9a-f]{40,64})\.\.([0-9a-f]{40,64})(?: |$)/mu.exec(output.stdout)
    const indexOid = scope === 'staged' ? objects?.[2] : scope === 'unstaged' ? objects?.[1] : undefined
    const newOid = objects === null || /^0+$/u.test(objects[2]) ? undefined : objects[2]
    return {
      kind: 'text',
      path: rel,
      ...comparison,
      ...(indexOid === undefined ? {} : { indexOid }),
      ...(newOid === undefined ? {} : { newOid }),
      stagingPatch,
    }
  }

  /** The comparison of a file that moved on disk alone. Its new name is untracked, so `git diff` cannot pair the two. */
  async #movedDiff(root: string, rel: string, oldPath: string, signal: AbortSignal, git: IndexTransactionRunner): Promise<DiffAnswer> {
    const [entry, hashed] = await Promise.all([
      this.#indexEntry(root, oldPath, signal),
      git.run(['hash-object', '--', rel], { cwd: root, signal }),
    ])
    const oid = hashed.stdout.trim()
    // Once the content differs, status no longer joins the two names either.
    if (hashed.exitCode !== 0 || entry === null || entry.oid !== oid) throw staleDiff()
    return { kind: 'text', path: rel, before: true, after: true, hunks: [], indexOid: oid, newOid: oid }
  }

  /**
   * One file's full text at one version: the working tree as the editor sees
   * it, the index, a commit, or a stash's working-tree or untracked commit.
   * Revision paths are read as literal tree paths, never as pathspecs.
   */
  async file(root: string, target: ContentTarget, signal: AbortSignal): Promise<FileContent> {
    const { scope, path } = target
    if (scope === 'worktree') return this.#worktreeFile(root, path, signal)
    let entry: BlobEntry | null
    if (scope === 'index') {
      entry = await this.#indexEntry(root, path, signal)
    } else {
      let tree: string
      if (scope === 'commit') {
        tree = await requireCommit(this.git, root, target.rev, signal, 'rev')
      } else {
        const stash = await requireStash(this.git, root, target.rev, signal)
        if (scope === 'stash') tree = stash.sha
        else if (stash.untracked === null) return { kind: 'missing', path }
        else tree = stash.untracked
      }
      const listed = await this.git.run(['ls-tree', '-z', '-l', tree, '--', literalPathspec(path)], { cwd: root, signal })
      if (listed.lossy) throw outputTooLarge()
      if (listed.exitCode !== 0) throw new VcsError('internal', 'The tree could not be read.')
      entry = treeEntryAt(listed.stdout, path)
    }
    return this.#blobFile(root, path, entry, signal)
  }

  /** One directory's direct children in a working tree, a commit, or a stash. */
  tree(root: string, target: TreeTarget, signal: AbortSignal): Promise<TreeListing> {
    return gitTree(this.ctx, this.git, root, target, signal)
  }

  /** One file's changes between two versions: working tree, commits, or stashes. */
  compare(root: string, path: string, base: TreeVersion, version: TreeVersion, signal: AbortSignal): Promise<VersionComparison> {
    return gitCompare(this.ctx, this.git, root, path, base, version, signal)
  }

  /** The paths of a working tree, a commit, or a stash that match a query. */
  treeSearch(root: string, target: TreeTarget, query: string, signal: AbortSignal): Promise<TreeSearchAnswer> {
    return gitTreeSearch(this.git, root, target, query, signal)
  }

  contentSearch(root: string, version: TreeVersion, query: string, signal: AbortSignal): Promise<ContentSearchAnswer> {
    return gitContentSearch(this.git, root, version, query, signal)
  }

  fileFacts(root: string, paths: readonly string[], signal: AbortSignal): Promise<FileFacts> {
    return gitFileFacts(this.git, root, paths, signal)
  }

  async metadataDir(root: string, signal: AbortSignal): Promise<string> {
    const directory = await gitDirectory(this.ctx, this.git, root, signal)
    if (directory === null) throw new VcsError('internal', 'The Git directory could not be read.')
    return directory
  }

  /** The stage-0 index entry at exactly one path, or null when there is none. */
  async #indexEntry(root: string, path: string, signal: AbortSignal): Promise<BlobEntry | null> {
    const listed = await this.git.run(['ls-files', '-z', '-s', '--', literalPathspec(path)], { cwd: root, signal })
    if (listed.lossy) throw outputTooLarge()
    if (listed.exitCode !== 0) throw new VcsError('internal', 'The index could not be read.')
    const records = listed.stdout.split('\0').filter(record => record !== '')
    for (const record of records) {
      const tab = record.indexOf('\t')
      const [mode, oid, stage] = record.slice(0, tab).split(' ')
      if (record.slice(tab + 1) === path && stage === '0') {
        return { mode, type: mode === GITLINK_MODE ? 'commit' : 'blob', oid }
      }
    }
    if (records.some(record => record.slice(record.indexOf('\t') + 1).startsWith(`${path}/`))) {
      throw badRequest('The path names a directory, not a file.')
    }
    return null
  }

  /** Read one resolved entry's blob, bounded by the full-text cap. */
  async #blobFile(root: string, path: string, entry: BlobEntry | null, signal: AbortSignal): Promise<FileContent> {
    if (entry === null) return { kind: 'missing', path }
    if (entry.type === 'tree') throw badRequest('The path names a directory, not a file.')
    if (entry.mode === GITLINK_MODE) return { kind: 'submodule', path, commit: entry.oid }
    if (entry.type !== 'blob') throw new VcsError('internal', 'The file could not be read.')
    let size = entry.size
    if (size === undefined) {
      const checked = await this.git.run(['cat-file', '-s', entry.oid], { cwd: root, signal })
      if (checked.exitCode !== 0) throw new VcsError('internal', 'The file could not be read.')
      size = Number(checked.stdout.trim())
    }
    if (size > CONTENT_MAX_BYTES) return { kind: 'oversized', path, size }
    const blob = await this.git.run(['cat-file', 'blob', entry.oid], { cwd: root, signal, maxBytes: CONTENT_MAX_BYTES + 1 })
    if (blob.lossy) return { kind: 'oversized', path, size }
    if (blob.exitCode !== 0) throw new VcsError('internal', 'The file could not be read.')
    if (entry.mode === SYMLINK_MODE) return { kind: 'symlink', path, target: blob.stdout }
    return blobContent(path, blob.stdout, entry.oid, size)
  }

  /**
   * Read one working-tree file as the editor sees it. The parent directory
   * must resolve inside the checkout; the file itself is inspected without
   * following a final symbolic link, whose target is never read.
   */
  async #worktreeFile(root: string, path: string, signal: AbortSignal): Promise<FileContent> {
    if (isGitMetadataPath(path)) throw badRequest('The path names Git metadata, not a working-tree file.')
    const parent = dirname(path)
    const directory = parent === '.' ? root : this.ctx.fs.processPath(await containPath(this.ctx, root, parent, signal))
    const info = await this.ctx.fs.lstat(join(directory, basename(path)), undefined, signal)
    if (info === undefined) return { kind: 'missing', path }
    if (info.type === 'symlink') return { kind: 'symlink', path }
    if (info.type === 'directory') throw badRequest('The path names a directory, not a file.')
    if (info.type !== 'file') throw badRequest('That path is not a regular file.')
    if (info.size !== undefined && info.size > CONTENT_MAX_BYTES) return { kind: 'oversized', path, size: info.size }

    const file = await containPath(this.ctx, root, path, signal)
    let bytes
    try {
      bytes = await this.ctx.fs.readBytes(file, signal, CONTENT_MAX_BYTES)
    } catch (error) {
      if (/TOO_LARGE|too large/iu.test(caughtText(error))) return { kind: 'oversized', path, ...info.size === undefined ? {} : { size: info.size } }
      if (signal.aborted) throw error
      return { kind: 'missing', path }
    }
    const decoded = decodeFileContent(bytes)
    if (decoded.binary || looksBinary(decoded.text)) return { kind: 'binary', path, size: bytes.byteLength }
    // The same clean filters a comparison applies name the content's object,
    // so the id matches the diff header whenever both read the same bytes.
    const hashed = await this.git.run(['hash-object', `--path=${path}`, '--stdin'], { cwd: root, signal, stdin: decoded.text })
    const oid = hashed.stdout.trim()
    return {
      kind: 'text',
      path,
      text: decoded.text,
      lines: countLines(decoded.text),
      ...hashed.exitCode === 0 && isFullSha(oid) ? { oid } : {},
    }
  }

  /** One page of commits. */
  async log(root: string, page: LogPage, signal: AbortSignal): Promise<LogPageAnswer> {
    const { ref, limit, skip } = page

    const args = ['--topo-order', `--format=${LOG_FORMAT}`, `--max-count=${limit}`, `--skip=${skip}`]
    const firstPage = () => skip === 0 ? listStashes(this.git, root, signal) : {}
    if (ref === 'all') args.push('--exclude=refs/stash', '--all')
    else if (page.heads === undefined) args.push('HEAD')
    else if (page.heads.length === 0) return { ...await firstPage(), commits: [], truncated: false, nextSkip: null }
    else args.push(...new Set(page.heads), '--')
    const [commits, stashPage] = await Promise.all([this.#readLog(root, args, signal, ref === 'HEAD'), firstPage()])
    if (commits === null) return { ...stashPage, commits: [], truncated: false, nextSkip: null }
    const truncated = skip + commits.length >= LOG_SKIP_MAX
    return {
      ...stashPage,
      commits,
      truncated,
      nextSkip: commits.length === 0 ? null : skip + commits.length,
    }
  }

  async activity(root: string, { until, limit, heads }: ActivityRequest, signal: AbortSignal): Promise<ActivityRepositoryAnswer> {
    // A damaged marker must not make Git walk up into a containing repository.
    if (await this.commonDir(root, signal) === null) throw new VcsError('not-a-repo', 'The repository is not available.')
    const args = ['--date-order', '--no-show-signature', `--format=${LOG_FORMAT}%x00%ct`, `--max-count=${limit}`]
    // The timezone makes this Git's exact raw date format. Without it, small
    // epoch values such as @0 are interpreted as approximate dates.
    if (until !== null) args.push(`--until=@${until} +0000`)
    args.push('--branches', ...heads, '--')
    const commits = await this.#readLog(root, args, signal) ?? []
    const { stashes, stashesTruncated } = await listStashes(this.git, root, signal)
    const entries: ActivityRepositoryAnswer['entries'] = []
    for (const commit of commits) {
      const time = (commit.committerTime ?? NaN) / 1000
      if (Number.isSafeInteger(time) && (until === null || time <= until)) entries.push({ kind: 'commit', time, commit })
    }
    for (const stash of stashes) {
      if (until === null || stash.time <= until) entries.push({ kind: 'stash', time: stash.time, stash })
    }
    return { entries, exhausted: commits.length < limit && !stashesTruncated }
  }

  async #readLog(root: string, args: string[], signal: AbortSignal, allowUnborn = false) {
    const result = await this.git.run(['--no-pager', 'log', '--no-color', '--decorate=full', ...args], { cwd: root, signal })
    if (result.lossy) throw outputTooLarge()
    if (result.exitCode !== 0) {
      // An unborn branch has no HEAD to walk; that is an empty history, not a
      // failure. Every other complaint is a real read failure.
      if (allowUnborn && /unknown revision|does not have any commits|bad revision|ambiguous argument/iu.test(result.stderr)) return null
      throw new VcsError('internal', 'The history could not be read.')
    }

    const parsed = parseLog(result.stdout)
    return parsed.some(commit => commit.refs.some(ref => ref.kind === 'remote'))
      ? annotateRemoteRefs(parsed, await remoteNames(this.git, root, signal))
      : parsed
  }

  /** Full Git decorations for a normal repository view. */
  async #commitRefs(root: string, full: string, signal: AbortSignal): Promise<Ref[]> {
    const [refsResult, headSymbolic, headCommit] = await Promise.all([
      this.git.run(
        ['for-each-ref', '--format=%(refname)%00%(HEAD)', `--points-at=${full}`],
        { cwd: root, signal },
      ),
      this.git.run(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: root, signal }),
      this.git.run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: root, signal }),
    ])
    if (refsResult.lossy) throw outputTooLarge()
    if (refsResult.exitCode !== 0) {
      throw new VcsError('internal', 'The commit refs could not be read.')
    }

    let refs = parseRefNames(refsResult.stdout)
    if (headSymbolic.exitCode !== 0 && headCommit.exitCode === 0 && headCommit.stdout.trim() === full) {
      refs = [{ name: 'HEAD', kind: 'head' }, ...refs]
    }
    return refs.some(ref => ref.kind === 'remote')
      ? annotateRemoteRefs([{ refs }], await remoteNames(this.git, root, signal))[0].refs
      : refs
  }

  /** The author email of one commit, exactly as recorded. */
  async authorEmail(root: string, sha: string, signal: AbortSignal): Promise<string> {
    const result = await this.git.run(['--no-pager', 'show', '-s', '--no-color', '--format=%ae', sha, '--'], { cwd: root, signal })
    if (result.lossy || result.exitCode !== 0) throw notFound('That commit is not available.')
    return result.stdout.replace(/\n$/u, '')
  }

  /** The main remote, and the author's newest commit among the branches fetched from it or pushed to it. */
  async authorOrigin(root: string, email: string, signal: AbortSignal): Promise<AuthorOrigin | null> {
    const remote = mainRemote((await listGitRemotes(this.git, root, signal)).remotes)
    if (remote === undefined) return null
    const [url, pushed] = await Promise.all([
      this.git.run(['remote', 'get-url', '--', remote], { cwd: root, signal }),
      this.git.run([
        '--no-pager', 'log', '--no-color', '--no-show-signature', '--max-count=1', '--format=%H', '--fixed-strings', `--author=<${email}>`,
        '--regexp-ignore-case', `--remotes=${remote}`, '--',
      ], { cwd: root, signal }),
    ])
    if (url.lossy || url.exitCode !== 0) return null
    const sha = pushed.stdout.trim()
    return { url: url.stdout.trim(), sha: pushed.exitCode === 0 && isFullSha(sha) ? sha : null }
  }

  /** One commit's metadata and changed files. */
  async commit(root: string, rawSha: unknown, signal: AbortSignal, localRefs?: Ref[]): Promise<CommitAnswer> {
    // A local view already verified the full id against the same tips that supplied its decorations.
    const full = localRefs === undefined ? await requireCommit(this.git, root, rawSha, signal) : rawSha
    if (!isFullSha(full)) throw badRequest('Select a full commit id.')
    const [metadataResult, refs] = await Promise.all([
      this.git.run(
        ['--no-pager', 'show', '-s', '--no-color', `--format=${COMMIT_FORMAT}`, full, '--'],
        { cwd: root, signal },
      ),
      localRefs ?? this.#commitRefs(root, full, signal),
    ])
    if (metadataResult.lossy) throw outputTooLarge()
    const metadata = metadataResult.exitCode === 0 ? parseCommitMetadata(metadataResult.stdout) : undefined
    if (metadata === undefined || metadata.sha !== full) {
      throw new VcsError('internal', 'The commit metadata could not be read.')
    }

    // A merge commit has no default diff in diff-tree; the design compares a
    // selected file against the first parent, so that comparison is explicit.
    // `--no-ext-diff` keeps a repository-configured external diff program out
    // of every comparison, matching the diff route.
    const tree = metadata.parents.length > 1
      ? [metadata.parents[0], full]
      : ['--root', full]
    const changed = await readCommitFiles(this.git, root, tree, signal)
    const files = localRefs === undefined ? changed : changed.filter(file => !isRepositoryMetadataPath(file.path)
      && (file.origPath === undefined || !isRepositoryMetadataPath(file.origPath)))

    const truncated = files.length > COMMIT_FILE_MAX
    return {
      commit: {
        sha: metadata.sha,
        parents: metadata.parents,
        refs,
        author: metadata.author,
        authorTime: metadata.authorTime,
        committer: metadata.committer,
        committerTime: metadata.committerTime,
        subject: metadata.subject,
        message: metadata.message,
        files: truncated ? files.slice(0, COMMIT_FILE_MAX) : files,
      },
      truncated,
    }
  }

  /**
   * Local branches, newest commit first, with the checked-out one marked.
   *
   * Only `refs/heads` is listed: switching to a remote-tracking branch would
   * create a local branch, which is a decision the panel leaves to the
   * terminal. A name that begins with `-` is refused by the route before it
   * gets here, so every listed name is safe as a positional argument.
   */
  async branches(root: string, signal: AbortSignal): Promise<BranchListing> {
    const result = await this.git.run(
      [
        'for-each-ref',
        '--sort=-committerdate',
        '--count', String(BRANCH_MAX + 1),
        '--format=%(refname)%00%(HEAD)%00%(worktreepath)%00%(objectname)%00%(upstream)%00%(symref)%00',
        'refs/heads',
      ],
      { cwd: root, signal },
    )
    if (result.lossy) throw outputTooLarge()
    if (result.exitCode !== 0) {
      throw new VcsError('internal', 'Local branches could not be read.')
    }
    const branches = []
    const rows = result.stdout.split(/\0\r?\n/u)
    for (const line of rows) {
      if (line === '') continue
      const [ref, marker, worktreePath, sha, upstream, symref] = line.split('\0')
      // The full ref is unambiguous even when a tag or remote branch shares
      // the short name; the menu only ever shows the part below refs/heads/.
      if (typeof ref !== 'string' || !ref.startsWith('refs/heads/')) continue
      const name = ref.slice('refs/heads/'.length)
      if (name === '' || symref || !isFullSha(sha)) continue
      branches.push({ name, current: marker === '*', occupied: Boolean(worktreePath), checkout: worktreePath || null,
        sha, upstream: upstreamName(upstream) })
    }
    const truncated = rows.length > BRANCH_MAX + 1
    return { branches: truncated ? branches.slice(0, BRANCH_MAX) : branches, truncated }
  }

  /**
   * Check out one local branch without forcing anything.
   *
   * Git itself decides whether the working tree can carry over: a switch that
   * would overwrite local or untracked changes is refused, and the panel
   * reports why instead of stashing, discarding, or retrying with `--force`.
   */
  async switchBranch(root: string, branch: string, signal: AbortSignal): Promise<{ branch: string }> {
    const target = await requireLocalBranch(this.git, root, branch, signal)
    if (!target.current) await switchBranch(this.git, root, [branch], signal)
    return { branch }
  }

  refs(root: string, query: RefQuery, signal: AbortSignal) {
    return listGitRefs(this.git, root, query, signal)
  }

  remoteTags(root: string, remote: string, signal: AbortSignal) {
    return listRemoteTags(this.git, root, remote, signal)
  }

  branchOp(root: string, request: GitBranchRequest | BranchManagementRequest, signal: AbortSignal): Promise<GitBranchOpResult | BranchManagementResult> {
    if (request.action === 'push-to' || request.action === 'set-upstream' || request.action === 'fast-forward' || request.action === 'create-local') {
      return runGitBranchManagement(this.git, root, request, signal)
    }
    return runGitBranchOp(this.git, root, request, signal)
  }

  /** The remotes a tag can be pushed to. */
  remotes(root: string, signal: AbortSignal): Promise<RemoteListing> {
    return listGitRemotes(this.git, root, signal)
  }

  /** Dispatch one tag action; see `../tag-ops.js`. */
  tagOp(root: string, request: TagRequest, signal: AbortSignal): Promise<TagResult> {
    return runGitTagOp(this.git, root, request, signal)
  }

  /** Dispatch one commit action; see `../commit-ops.js`. */
  async commitOp(root: string, request: GitCommitRequest & { source?: RefIdentity }, signal: AbortSignal): Promise<GitCommitOpResult> {
    if (request.source !== undefined) await this.verifySource(root, request.source, request.sha, signal)
    return runGitCommitOp(this.git, root, request, signal)
  }

  /** The selected ref must still be the exact object shown, even if the peeled commit is unchanged. */
  async verifySource(root: string, source: RefIdentity, sha: string, signal: AbortSignal): Promise<void> {
    const kind = source.ref.startsWith('refs/heads/') ? 'branch' : source.ref.startsWith('refs/tags/') ? 'tag' : 'remote'
    const name = source.ref.slice(source.ref.indexOf('/', 5) + 1)
    const { entries } = await this.refs(root, { kind, name }, signal)
    if (!entries.some(entry => entry.ref === source.ref && entry.oid === source.oid && entry.sha === sha)) {
      throw new VcsError('ref-stale', 'The selected ref changed. Choose it again.')
    }
  }

  stash(root: string, sha: string, signal: AbortSignal): Promise<StashDetailAnswer> {
    return readStashDetail(this.git, root, sha, signal)
  }

  async stashCheck(root: string, sha: string, mode: StashMode, index: boolean, signal: AbortSignal): Promise<StashCheck> {
    const stash = await requireStash(this.git, root, sha, signal)
    return checkStash(this.ctx, this.git, root, stash, mode, index, signal)
  }

  stashOp(root: string, request: StashRequest, signal: AbortSignal): Promise<StashResult> {
    return runStashOp(this.ctx, this.git, root, request, signal)
  }

  previewPublish(root: string, signal: AbortSignal): Promise<PublishTarget> {
    return previewPublish(this.git, root, signal)
  }

  /** Sync the checked-out branch with its upstream; see `../sync.js`. */
  async sync(
    root: string, signal: AbortSignal, onFetch?: (remote: string) => void, mode: SyncMode = 'sync', publish?: PublishTarget,
  ): Promise<SyncAnswer> {
    return syncGitBranch(this.git, root, signal, onFetch, mode, publish)
  }

  fetchRemotes(root: string, requested: string | undefined, mode: FetchMode, signal: AbortSignal): Promise<string[]> {
    return selectGitFetchRemotes(this.git, root, requested, mode, signal)
  }

  fetch(root: string, remote: string, mode: FetchMode, signal: AbortSignal): Promise<void> {
    return fetchGitRemote(this.git, root, remote, mode, signal)
  }
}

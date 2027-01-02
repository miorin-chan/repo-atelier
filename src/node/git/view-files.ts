/** File reads for a temporary Git view. No edit buffers, patch credentials or arbitrary object lookups. */
import { sha256Json } from '../digest.js'
import { lstat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { mapLimited } from '@miorin/workspace-repositories/node'
import { CONTENT_QUERY_MIN } from '../../core/content-search.js'
import { CONCURRENCY } from '../../core/concurrency.js'
import { badRequest, notFound, VcsError } from '../../core/errors.js'
import { parseTreeDir, SEARCH_QUERY_MAX } from '../../core/tree.js'
import type { TreeTarget } from '../../core/tree.js'
import { requireGitViewCommit } from './view-history.js'
import { isFullSha, isRepositoryMetadataPath, validateRelPath } from '../paths.js'
import { requireDirectHostFs } from '../direct-fs.js'
import type { AtelierFileSystem } from '../host.js'
import { staleDiff } from './staging.js'
import type { GitBackend } from '../vcs/git.js'
import type { VcsStatus } from '../vcs/index.js'

function digest(value: unknown) {
  return sha256Json(value)
}

// An atomic Git rename can replace a file with the same size within one clock tick.
// Compare the file identity as well as nanosecond timestamps on the local checkout.
async function stamp(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const info = await lstat(path, { bigint: true })
    return { regular: info.isFile(), version: `${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.ctimeNs}:${info.mtimeNs}` }
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined
    throw error
  }
}

/** A single token covers modes, paths and every merge stage, including deletions with no blob ID. */
export async function indexVersion({ ctx, git }: GitBackend, root: string, gitDir: string, signal: AbortSignal) {
  requireDirectHostFs(ctx.fs, gitDir, () => { throw staleDiff() })
  const [index, head] = await Promise.all([
    stamp(join(gitDir, 'index'), signal),
    git.run(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: root, signal }),
  ])
  if ((index && !index.regular) || head.lossy || !(head.exitCode === 1 && !head.stdout || head.exitCode === 0 && isFullSha(head.stdout.trim()))) {
    throw staleDiff()
  }
  return digest([index?.version, head.stdout])
}

function visible(path: string) {
  return !isRepositoryMetadataPath(path)
}

/** Confirm a candidate stays within `root` without following any parent symlink before statting it. */
async function containedCandidate(root: string, rel: string, signal: AbortSignal): Promise<string | undefined> {
  signal.throwIfAborted()
  if (validateRelPath(rel) !== rel) return undefined
  const base = resolve(root)
  const candidate = resolve(base, rel)
  const diff = relative(base, candidate)
  if (diff === '' || diff.startsWith('..') || isAbsolute(diff)) return undefined
  const parts = rel.split('/')
  let parent = base
  for (let index = 0; index < parts.length - 1; index += 1) {
    parent = join(parent, parts[index])
    try {
      const info = await lstat(parent)
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined
      throw error
    }
  }
  return candidate
}

async function fileVersion(root: string, path: string, signal: AbortSignal) {
  const candidate = await containedCandidate(root, path, signal)
  return digest([path, candidate === undefined ? undefined : await stamp(candidate, signal)])
}

/** Only the displayed paths need disk tokens. The index is checked in full independently of the display cap. */
export async function workingFiles(fs: AtelierFileSystem, root: string, status: VcsStatus, signal: AbortSignal) {
  requireDirectHostFs(fs, root, () => { throw staleDiff() })
  const groups = Object.fromEntries(Object.entries(status.groups).map(([key, entries]) => [key,
    entries.filter(entry => visible(entry.path) && (!entry.origPath || visible(entry.origPath)))] as const))
  const paths = new Set(Object.values(groups).flat().filter(entry => !entry.directory).map(entry => entry.path))
  const fileVersions = Object.fromEntries(await mapLimited([...paths], CONCURRENCY.fileVersions, async path =>
    [path, await fileVersion(root, path, signal)] as const))
  return { groups, fileVersions }
}

function filePath(raw: string | null) {
  const path = validateRelPath(raw)
  if (!path || !visible(path)) throw badRequest('Select a file outside repository metadata.')
  return path
}

/** Reject directory links and nested checkouts even when a direct URL skips the directory listing. */
async function requireVisible(backend: GitBackend, root: string, path: string, signal: AbortSignal) {
  const { fs } = backend.ctx
  const parts = path.split('/')
  let parent = root
  for (const part of parts) {
    if (!part) break
    parent = join(parent, part)
    const info = await fs.lstat(parent, undefined, signal)
    if (!info) break
    if (info.type === 'symlink') throw notFound('That file is not visible.')
    if (info.type === 'directory' && (await fs.lstat(join(parent, '.git'), undefined, signal)
      || await fs.lstat(join(parent, '.jj'), undefined, signal))) throw notFound('A nested checkout cannot be browsed here.')
  }
  if (path && (await backend.ignoredPaths(root, [path], signal)).size) throw notFound('That file is ignored.')
}

export async function gitViewFiles(backend: GitBackend, root: string, key: string, query: URLSearchParams, signal: AbortSignal) {
  const scope = query.get('scope')
  if (scope !== 'commit' && query.has('rev')) throw badRequest('Only a commit accepts a revision.')
  const rev = scope === 'commit' ? await requireGitViewCommit(backend, root, query.get('rev'), signal) : null
  if (key === 'diff' || key === 'file') {
    const path = filePath(query.get('path'))
    const oldPath = query.has('oldPath') ? filePath(query.get('oldPath')) : undefined
    const disk = scope === 'worktree' || scope === 'untracked' || scope === 'unstaged'
    if (disk) {
      await requireVisible(backend, root, path, signal)
      if (oldPath) await requireVisible(backend, root, oldPath, signal)
    }
    if (disk) requireDirectHostFs(backend.ctx.fs, root, () => { throw staleDiff() })
    const before = disk ? await fileVersion(root, path, signal) : undefined
    if (disk && query.has('fileVersion') && query.get('fileVersion') !== before) throw staleDiff()
    if (key === 'file' && (scope === 'worktree' || scope === 'index' || scope === 'commit')) {
      const answer = await backend.file(root, { scope, path, rev }, signal)
      if (disk && before !== await fileVersion(root, path, signal)) throw staleDiff()
      return answer
    }
    if (key === 'diff' && (scope === 'staged' || scope === 'unstaged' || scope === 'untracked' || scope === 'commit')) {
      const answer = await backend.diff(root, { scope, path, rev, oldPath, readOnly: true }, signal)
      if (disk && before !== await fileVersion(root, path, signal)) throw staleDiff()
      return answer
    }
    throw badRequest('Select a visible file version.')
  }
  if (key === 'untracked' || key === 'tree') {
    const dir = parseTreeDir(query.get('path') ?? '', validateRelPath)
    if (dir === undefined || !visible(dir)) throw badRequest('Select a visible directory.')
    const path = dir ? `${dir}/` : ''
    if (key === 'untracked' || scope === 'worktree') await requireVisible(backend, root, path, signal)
    if (key === 'untracked') {
      const answer = await backend.untracked(root, path, signal)
      return { ...answer, entries: answer.entries.filter(entry => visible(entry.path)) }
    }
    if (scope !== 'worktree' && scope !== 'commit') throw badRequest('Select a worktree or commit.')
    const answer = await backend.tree(root, { scope, rev, path }, signal)
    if (answer.kind !== 'dir') return answer
    const entries = answer.entries.filter(entry => visible(entry.path))
    return { ...answer, entries, total: answer.total - answer.entries.length + entries.length }
  }
  if (scope !== 'worktree' && scope !== 'commit') throw badRequest('Select a worktree or commit.')
  const target: TreeTarget = { scope, rev, path: '' }
  const text = query.get('query') ?? ''
  if (!text.trim() || text.length > SEARCH_QUERY_MAX || /[\0\r\n]/u.test(text)) throw badRequest('Choose a single-line search.')
  if (key === 'treeSearch') {
    const answer = await backend.treeSearch(root, target, text, signal)
    return { ...answer, matches: answer.matches.filter(visible) }
  }
  if (key === 'contentSearch') {
    if (text.trim().length < CONTENT_QUERY_MIN) throw badRequest('The search text is too short.')
    const answer = await backend.contentSearch(root, target, text, signal)
    return { ...answer, files: answer.files.filter(file => visible(file.path)) }
  }
  throw new VcsError('forbidden', 'This operation is not a Git view read.')
}

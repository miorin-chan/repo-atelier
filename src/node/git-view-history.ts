/** Local history for one authorized colocated checkout. Every read derives its own roots. */
import { createHash } from 'node:crypto'

import { badRequest, notFound, outputTooLarge, VcsError } from '../core/errors.js'
import type { RefEntry, RefListing, RefQuery } from '../core/refs.js'
import { LOG_FORMAT, LOG_SKIP_MAX, parseLog } from './log.js'
import type { Ref } from './log.js'
import { isFullSha } from './paths.js'
import { currentBranch, requireCommit } from './ref-utils.js'
import type { GitBackend } from './vcs/git.js'
import type { CommitAnswer, LogPage, LogPageAnswer } from './vcs/index.js'

const PAGE_SIZE = 100
const BRANCH = 'refs/heads/'
const TAG = 'refs/tags/'

type LocalEntry = Exclude<RefEntry, { kind: 'remote' }> & { sha: string }
interface LocalHistory {
  head: string | null
  current: string | null
  entries: LocalEntry[]
}

/** Pin the tips before walking. Using --all would include private Jujutsu refs and other detached checkouts. */
async function localHistory({ git }: GitBackend, root: string, signal: AbortSignal): Promise<LocalHistory> {
  const options = { cwd: root, signal }
  const [listed, checkout, branch] = await Promise.all([
    git.ok(['for-each-ref', '--sort=refname', '--format=%(refname)%00%(objectname)%00%(symref)', BRANCH, TAG], options),
    git.run(['rev-parse', '-q', '--verify', 'HEAD'], options),
    currentBranch(git, root, signal),
  ])
  if (checkout.lossy) throw outputTooLarge()
  const head = checkout.exitCode === 1 && branch ? null : checkout.stdout.trim()
  if (head !== null && (checkout.exitCode !== 0 || !isFullSha(head))) throw new VcsError('internal', 'HEAD could not be read.')

  const entries: LocalEntry[] = []
  const tags: { ref: string; oid: string }[] = []
  for (const line of listed.stdout.split('\n')) {
    const [ref, oid, symbolic] = line.split('\0')
    if (symbolic || !isFullSha(oid)) continue
    if (ref.startsWith(BRANCH)) {
      const name = ref.slice(BRANCH.length)
      entries.push({ kind: 'branch', ref, oid, name, sha: oid, current: name === branch, checkout: null, upstream: null })
    } else if (ref.startsWith(TAG)) tags.push({ ref, oid })
  }
  // Peel recursively by captured object ID. Filter before applying the offset to keep pages dense.
  if (tags.length) {
    const { stdout } = await git.ok(['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      ...options, stdin: tags.map(tag => `${tag.oid}^{}\n`).join(''),
    })
    const rows = stdout.split('\n')
    for (const [index, { ref, oid }] of tags.entries()) {
      const [sha, type] = rows[index]?.split(' ') ?? []
      if (!isFullSha(sha) || !['commit', 'tree', 'blob'].includes(type)) throw notFound('The local tag target is unavailable.')
      if (type === 'commit') entries.push({ kind: 'tag', ref, oid, sha, name: ref.slice(TAG.length) })
    }
  }
  return { head, current: branch || null, entries }
}

function tips(history: LocalHistory, ref: string): Set<string> {
  const roots = new Set<string>()
  if (history.head !== null) roots.add(history.head)
  if (ref === 'all') for (const entry of history.entries) roots.add(entry.sha)
  return roots
}

/** Use exactly the same set of names as the walk, including a detached HEAD. */
function decorations(history: LocalHistory): Map<string, Ref[]> {
  const refs = new Map<string, Ref[]>()
  if (history.head !== null && !history.current) refs.set(history.head, [{ kind: 'head', name: 'HEAD' }])
  for (const entry of history.entries) {
    const names = refs.get(entry.sha) ?? []
    names.push({ kind: entry.kind, name: entry.name, ...entry.kind === 'branch' && entry.current && { current: true as const } })
    refs.set(entry.sha, names)
  }
  return refs
}

export async function gitViewLog(
  backend: GitBackend, root: string, page: LogPage, signal: AbortSignal,
): Promise<LogPageAnswer & { historyVersion: string; worktreeHeads: { path: string; head: string | null }[] }> {
  const { ref, skip, limit } = page
  if (ref !== 'HEAD' && ref !== 'all') throw badRequest('Choose HEAD or local history.')
  const history = await localHistory(backend, root, signal)
  const historyVersion = createHash('sha256').update(JSON.stringify([ref, history])).digest('hex')
  const roots = tips(history, ref)
  const worktreeHeads = [{ path: root, head: history.head }]
  if (roots.size === 0) return { commits: [], nextSkip: null, truncated: false, historyVersion, worktreeHeads }

  // Even with --no-decorate, %D reads other namespaces. Supply our pinned names below instead.
  const { stdout } = await backend.git.ok([
    '--no-pager', 'log', '--no-color', '--no-decorate', '--topo-order',
    `--format=${LOG_FORMAT.replace('%D', '')}`, `--max-count=${limit}`, `--skip=${skip}`, '--stdin', '--',
  ], { cwd: root, signal, stdin: [...roots].join('\n') + '\n' })
  const refs = decorations(history)
  const commits = parseLog(stdout).map(commit => ({ ...commit, refs: refs.get(commit.sha) ?? [] }))
  const next = skip + commits.length
  return { commits, nextSkip: commits.length ? next : null, truncated: next >= LOG_SKIP_MAX, historyVersion, worktreeHeads }
}

export async function gitViewRefs(
  backend: GitBackend, root: string, query: RefQuery, signal: AbortSignal,
): Promise<RefListing> {
  const { kind, name, offset = 0 } = query
  if ((kind !== 'branch' && kind !== 'tag') || query.base !== undefined) throw badRequest('Choose a local branch or tag.')
  const { entries, current, head } = await localHistory(backend, root, signal)
  const search = query.search?.trim().toLowerCase() ?? ''
  const matches = entries.filter(entry => entry.kind === kind && (name === undefined || name === entry.name)
    && entry.name.toLowerCase().includes(search))
  return { entries: matches.slice(offset, offset + PAGE_SIZE), more: matches.length > offset + PAGE_SIZE, current, head, remotes: [] }
}

/** A known object ID alone is insufficient. Subtract the permitted histories from the selected commit. */
async function visibleCommit(backend: GitBackend, root: string, raw: unknown, signal: AbortSignal) {
  const sha = await requireCommit(backend.git, root, raw, signal)
  const history = await localHistory(backend, root, signal)
  const roots = tips(history, 'all')
  if (!roots.has(sha)) {
    const result = await backend.git.ok(['rev-list', '--max-count=1', '--stdin', '--'], {
      cwd: root, signal, stdin: `${sha}\n` + [...roots].map(tip => `^${tip}\n`).join(''),
    })
    if (result.stdout !== '') throw notFound('That commit is not available.')
  }
  return { sha, history }
}

export async function requireGitViewCommit(
  backend: GitBackend, root: string, raw: unknown, signal: AbortSignal,
): Promise<string> {
  return (await visibleCommit(backend, root, raw, signal)).sha
}

export async function gitViewCommit(
  backend: GitBackend, root: string, raw: unknown, signal: AbortSignal,
): Promise<CommitAnswer> {
  const { sha, history } = await visibleCommit(backend, root, raw, signal)
  return backend.commit(root, sha, signal, decorations(history).get(sha) ?? [])
}

/** A single temporary Git reader, subordinate to a session's Jujutsu repository. */
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { loadRepositoriesConfig, requireCwdTarget } from '@miorin/workspace-repositories/node'
import { GIT_VIEW_CAPABILITIES } from '../core/capabilities.js'
import type { GitUpdate, VcsCapabilities } from '../core/capabilities.js'
import { badRequest, json, VcsError } from '../core/errors.js'
import { WORKING_TREE_NODE } from '../core/nodes.js'
import { canonicalDirectory } from './contain.js'
import { GitRunner } from './git.js'
import { hasGitOperation } from './git-utils.js'
import { gitViewFiles, indexVersion, workingFiles } from './git-view-files.js'
import { gitViewCommit, gitViewLog, gitViewRefs } from './git-view-history.js'
import { gitViewIdentity } from './git-view-identity.js'
import type { AtelierHost } from './host.js'
import { checkSnapshot } from './jj-snapshot.js'
import { JujutsuRunner } from './jujutsu.js'
import { repositoryName } from './paths.js'
import { refQuery } from './ref-requests.js'
import { findEnclosingRepository, resolveSessionRepository } from './repositories.js'
import { staleDiff } from './staging.js'
import { GitBackend } from './vcs/git.js'
import type { LogPage } from './vcs/index.js'
import { watchClientId } from './watch.js'
import type { WatchHub } from './watch.js'

interface Scope { scopeId: string; cwd: string; kind?: 'session' | 'workspace' }

export function rejectGitView() {
  return new VcsError('forbidden', 'This request is not available in the temporary Git view.')
}

function gone() {
  return new VcsError('not-a-repo', 'The selected checkout is no longer available in this view.')
}

const fields = new Map<string, readonly string[]>([
  ['watch', ['client']], ['status', ['probe', 'readOnly']], ['untracked', ['path']],
  ['log', ['ref', 'limit', 'skip', 'historyVersion']], ['commit', ['sha']],
  ['refs', ['kind', 'search', 'offset', 'name']],
  ['diff', ['scope', 'path', 'oldPath', 'rev', 'fileVersion']], ['file', ['scope', 'path', 'rev', 'fileVersion']],
  ['tree', ['scope', 'rev', 'path']], ['treeSearch', ['scope', 'rev', 'query']], ['contentSearch', ['scope', 'rev', 'query']],
])
const commonFields = new Set(['view', 'scopeId', 'repo', 'worktree', 'viewKey', 'indexVersion'])

/** Reject other operations before even resolving an executable or inspecting a path. */
function selection(key: string, request: Request, query: URLSearchParams) {
  const allowed = fields.get(key)
  if (request.method !== 'GET' || !allowed) throw rejectGitView()
  if (query.get('view') !== 'git-readonly' || !query.get('scopeId') || !query.get('repo')) throw badRequest('Choose one Git view.')
  for (const name of query.keys()) {
    if (query.getAll(name).length !== 1) throw badRequest('Specify each field once.')
    if (!commonFields.has(name) && !allowed.includes(name)) throw badRequest('Unsupported Git view parameter.')
  }
  const anchor = query.get('repo')!
  const root = query.get('worktree') ?? anchor
  if (!isAbsolute(root) || !isAbsolute(anchor)) throw badRequest('Choose an absolute checkout path.')
  return { anchor, root }
}

/** Snapshot checks share the explicit action's safety checks but never issue a write credential. */
async function updateHint(backend: GitBackend, scope: Scope, anchor: string, root: string, dir: string,
  signal: AbortSignal): Promise<{ gitUpdate: GitUpdate; updateHead?: string }> {
  if (scope.kind !== 'session' || anchor !== root) return { gitUpdate: 'unavailable' }
  const { ctx, git } = backend
  try {
    const entry = await findEnclosingRepository(ctx, scope.cwd, signal)
    if (entry?.path !== root || entry.vcs !== 'jujutsu') return { gitUpdate: 'unavailable' }
    if (await ctx.fs.lstat(join(dir, 'index.lock'), undefined, signal)) return { gitUpdate: 'locked' }
    if (await hasGitOperation(ctx, dir, signal)) return { gitUpdate: 'operation' }
    const conflicts = await git.run(['ls-files', '--unmerged', '-z'], { cwd: root, signal })
    if (conflicts.exitCode !== 0) return { gitUpdate: 'unknown' }
    if (conflicts.lossy || conflicts.stdout) return { gitUpdate: 'conflict' }
    const staged = await git.run(['diff', '--cached', '--quiet', '--no-ext-diff', '--ita-invisible-in-index', '--'], { cwd: root, signal })
    if (staged.exitCode === 1) return { gitUpdate: 'staged' }
    if (staged.exitCode !== 0 || staged.lossy) return { gitUpdate: 'unknown' }
    const updateHead = await checkSnapshot(new JujutsuRunner(ctx, git), root, signal)
    return { gitUpdate: 'ready', updateHead }
  } catch (error) {
    signal.throwIfAborted()
    return { gitUpdate: error instanceof VcsError && error.code !== 'internal' ? 'blocked' : 'unknown' }
  }
}

export function createGitView(ctx: AtelierHost, watchHub: WatchHub, requireScope: (query: URLSearchParams) => Promise<Scope>,
  logPage: (query: URLSearchParams, capabilities: VcsCapabilities) => LogPage) {
  const backend = new GitBackend(ctx, new GitRunner(ctx, 'git-readonly'))
  return async function read(key: string, request: Request, query: URLSearchParams) {
    const { anchor, root } = selection(key, request, query)
    const signal = key === 'watch' ? AbortSignal.any([request.signal, watchHub.signal]) : request.signal
    async function authorize(active: AbortSignal) {
      const scope = await requireScope(query)
      const cwd = await requireCwdTarget(ctx.fs, scope.cwd, active)
      const config = await loadRepositoriesConfig(ctx.fs, cwd, active)
      if (config.error) throw gone()
      const repo = await resolveSessionRepository(ctx, scope.cwd, anchor, active)
      if (!repo || repo.path !== anchor) throw gone()
      if (repo.vcs !== 'jujutsu') throw rejectGitView()
      const verified = await gitViewIdentity(ctx, backend.git, anchor, root, active)
      const viewKey = createHash('sha256').update(JSON.stringify([scope.scopeId, scope.kind, scope.cwd,
        config.revision, anchor, root, verified.identity])).digest('hex')
      if (query.has('viewKey') && query.get('viewKey') !== viewKey) throw gone()
      return { ...verified, viewKey, scope }
    }
    const { viewKey, scope, gitDir, common, jjCommon } = await authorize(signal)
    async function recheck(active: AbortSignal) {
      if ((await authorize(active)).viewKey !== viewKey) throw gone()
    }
    const repo = { path: root, name: repositoryName(root) }
    if (key === 'watch') {
      const cwd = await canonicalDirectory(ctx, scope.cwd, signal)
      if (!cwd) throw gone()
      return watchHub.open({ scopeId: scope.scopeId, cwd, roots: [root], common, request,
        repo: { root, vcs: 'git', backend }, client: watchClientId(query.get('client')),
        gitView: { anchor, jjCommon, recheck } })
    }
    if (key === 'status' && query.get('probe') === '1') return json({ repo, viewKey })

    async function readPage() {
      switch (key) {
        case 'log': {
          const page = await gitViewLog(backend, root, logPage(query, GIT_VIEW_CAPABILITIES), signal)
          if (query.has('historyVersion') && query.get('historyVersion') !== page.historyVersion) {
            throw new VcsError('ref-stale', 'Local history changed. Reload the first page.')
          }
          return page
        }
        case 'refs': return gitViewRefs(backend, root, refQuery(query), signal)
        case 'commit': return gitViewCommit(backend, root, query.get('sha'), signal)
        case 'status': {
          const [status, hint] = await Promise.all([backend.status(root, signal), updateHint(backend, scope, anchor, root, gitDir, signal)])
          const files = await workingFiles(root, status, signal)
          return { ...status, ...files, ...hint, repo, vcs: 'git', capabilities: GIT_VIEW_CAPABILITIES,
            branch: status.branch && { ...status.branch, upstream: null, ahead: 0, behind: 0 }, defaultNode: WORKING_TREE_NODE }
        }
        default: return gitViewFiles(backend, root, key, query, signal)
      }
    }
    const working = key === 'status' || key === 'untracked' || query.has('scope') && query.get('scope') !== 'commit'
    const version = working ? await indexVersion(backend, root, gitDir, signal) : undefined
    if (working && query.has('indexVersion') && query.get('indexVersion') !== version) throw staleDiff()
    const page = await readPage()
    await recheck(signal)
    if (working && version !== await indexVersion(backend, root, gitDir, signal)) throw staleDiff()
    return json({ ...page, viewKey, indexVersion: version })
  }
}

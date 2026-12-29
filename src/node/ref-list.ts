/** Local Git refs and the separately requested snapshot of one remote's tags. */
import { badRequest, outputTooLarge, VcsError } from '../core/errors.js'
import type { RefEntry, RefIdentity, RefListing, RefQuery, RemoteTagListing, TagDetail } from '../core/refs.js'
import { REMOTE_TIMEOUT_MS } from './command.js'
import type { GitRunner } from './git.js'
import { configValue, listUsableRemotes, remoteNames, upstreamName } from './git-utils.js'
import { isFullSha } from './paths.js'
import { currentBranch, refStale, validateRefFormat } from './ref-utils.js'

const PAGE_SIZE = 100
const PREFIX = { branch: 'refs/heads/', remote: 'refs/remotes/', tag: 'refs/tags/' }
const LOCAL = { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' }
const REF_FIELDS = '%(refname)%00%(objectname)%00%(symref)%00'
const BRANCH_FIELDS = '%(objecttype)%00%(upstream)%00%(worktreepath)%00'
const TAG_FIELDS = [
  '%(objecttype)', '%(if:equals=tag)%(objecttype)%(then)%(object)', '%(type)', '%(taggername)',
  '%(taggerdate:unix)', '%(contents:signature)', '%(raw)%(end)', '',
].join('%00')

/** Inspect HEAD without lazy fetching, distinguishing an unborn branch from an incomplete read. */
async function localHead(git: GitRunner, root: string, signal: AbortSignal): Promise<string | null> {
  const result = await git.run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: root, signal, env: LOCAL })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode === 1) return null
  const oid = result.stdout.trim()
  if (result.exitCode !== 0 || !isFullSha(oid)) throw new VcsError('internal', 'HEAD could not be read.')
  return oid
}

/** The tag object's direct target can itself be another tag. Git recognizes signature blocks without verifying them. */
function tagDetail(oid: string, fields: string[]): TagDetail {
  const [type, target, targetType, tagger, seconds, signature, raw, end, ...extra] = fields
  if (type !== 'tag') {
    return { type: 'lightweight', target: oid, targetType: type, tagger: null, time: null, message: '' }
  }
  // %(contents) trims leading blank lines. Only strip the headers, signature and final line terminator for display.
  if (!isFullSha(target) || !targetType || !raw?.includes('\n\n') || !raw.endsWith(signature) || end !== '\n' || extra.length) {
    throw new VcsError('tag-failed', 'The tag annotation could not be read.')
  }
  return {
    type: signature === '' ? 'annotated' : 'signed', target, targetType, tagger: tagger || null,
    time: seconds === '' ? null : Number(seconds) * 1000,
    message: raw.slice(raw.indexOf('\n\n') + 2, raw.length - signature.length).replace(/\r?\n$/u, ''),
  }
}

/** Batch-peel just the displayed page by its recorded OIDs. A tree or blob has no commit actions. */
async function peelTags(
  git: GitRunner, root: string, page: Extract<RefEntry, { kind: 'tag' }>[], signal: AbortSignal,
): Promise<void> {
  const { stdout } = await git.ok(['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    cwd: root, signal, env: LOCAL, stdin: page.map(entry => `${entry.oid}^{}\n`).join(''),
  })
  const rows = stdout.split('\n')
  for (const [index, entry] of page.entries()) {
    const [oid, type] = rows[index]?.split(' ') ?? []
    if (!isFullSha(oid) || !['commit', 'tree', 'blob'].includes(type)) {
      throw new VcsError('tag-failed', 'The tag target could not be read.')
    }
    entry.sha = type === 'commit' ? oid : null
  }
}

/** Only local and remote-tracking branches with real commit tips can serve as a comparison base. */
function branchEntry(
  ref: string, oid: string, fields: string[], current: string | null, remotes: string[],
): RefEntry | null {
  const [type, upstream, checkout] = fields
  if (type !== 'commit') return null
  if (ref.startsWith(PREFIX.branch)) {
    const name = ref.slice(PREFIX.branch.length)
    return { kind: 'branch', name, ref, oid, sha: oid, current: name === current,
      upstream: upstreamName(upstream), checkout: checkout || null }
  }
  if (!ref.startsWith(PREFIX.remote)) return null
  const name = ref.slice(PREFIX.remote.length)
  const remote = remotes.find(candidate => name.startsWith(`${candidate}/`))
  if (!remote) return null
  const branch = name.slice(remote.length + 1)
  if (!branch || branch === 'HEAD') return null
  return { kind: 'remote', name, ref, oid, sha: oid, remote, branch }
}

/** No history or overview limits apply. Exact reads also check equality because Git matches ref prefixes. */
export async function listGitRefs(
  git: GitRunner, root: string, query: RefQuery, signal: AbortSignal,
): Promise<RefListing> {
  const { kind, name, base, offset = 0 } = query
  const search = query.search?.trim().toLowerCase() ?? ''
  const patterns = [PREFIX[kind] + (name ?? '')]
  if (base !== undefined) {
    if (kind !== 'branch' || name === undefined || patterns[0] === base
      || !(base.startsWith(PREFIX.branch) || base.startsWith(PREFIX.remote))) {
      throw badRequest('Choose another branch to compare with.')
    }
    patterns.push(base)
  }
  if (name !== undefined) {
    await Promise.all(patterns.map(ref => validateRefFormat(git, root, ref, 'bad-request', 'Invalid ref name.', signal)))
  }
  const detail = kind === 'tag' && name !== undefined
  const fields = kind !== 'tag' ? BRANCH_FIELDS : detail ? TAG_FIELDS : ''
  const [listed, remotes, head, branch] = await Promise.all([
    git.ok([
      'for-each-ref', '--sort=refname', `--format=${REF_FIELDS}${fields}`,
      ...(detail ? ['--count=1'] : []), '--', ...patterns,
    ], { cwd: root, signal, env: LOCAL }),
    remoteNames(git, root, signal), localHead(git, root, signal), currentBranch(git, root, signal),
  ])
  const current = branch || null
  const entries: RefEntry[] = []
  let comparison: RefIdentity | undefined
  let matches = 0
  // An exact tag has a single record with a raw multiline annotation.
  const records = detail ? [listed.stdout] : listed.stdout.split(/\0\r?\n/u)
  for (const record of records) {
    if (!record) continue
    const [ref, oid, symref, ...metadata] = record.split('\0')
    if (symref || !isFullSha(oid) || (name !== undefined && !patterns.includes(ref))) continue
    const entry: RefEntry | null = kind === 'tag'
      ? { kind, ref, oid, name: ref.slice(PREFIX.tag.length), sha: null, ...(detail && { detail: tagDetail(oid, metadata) }) }
      : branchEntry(ref, oid, metadata, current, remotes)
    if (!entry) continue
    if (ref === base) {
      comparison = { ref, oid }
      continue
    }
    if (entry.kind !== kind || (search && !entry.name.toLowerCase().includes(search))) continue
    if (matches++ < offset) continue
    if (entries.length === PAGE_SIZE) break
    entries.push(entry)
  }
  const result: RefListing = { entries, more: matches > offset + PAGE_SIZE, remotes, head, current }
  if (entries.length && entries.every(entry => entry.kind === 'tag')) await peelTags(git, root, entries, signal)
  if (base !== undefined) {
    if (!comparison || !entries.length) throw refStale()
    const { stdout } = await git.ok(['rev-list', '--count', `${comparison.oid}..${entries[0].oid}`, '--'], {
      cwd: root, signal, env: LOCAL,
    })
    if (!/^\d+$/u.test(stdout.trim())) throw new VcsError('internal', 'The branches could not be compared.')
    result.comparison = { ...comparison, unique: Number(stdout) }
  }
  return result
}

/** Never infer a missing tag from a partial response, or forward a remote's diagnostics and credentials. */
export async function listRemoteTags(
  git: GitRunner, root: string, remote: string, signal: AbortSignal,
): Promise<RemoteTagListing> {
  const remotes = await listUsableRemotes(git, root, signal)
  if (!remotes.includes(remote) || !(await configValue(git, root, `remote.${remote}.url`, signal))?.trim()) {
    throw new VcsError('remote-missing', 'That remote is not available.')
  }
  // --symref exposes aliases as extra `ref: ...` rows. Reject the snapshot instead of presenting those as direct tags.
  const result = await git.run(['ls-remote', '--tags', '--refs', '--symref', '--sort=refname', '--', remote], {
    cwd: root, signal, timeoutMs: REMOTE_TIMEOUT_MS,
  })
  if (result.lossy) throw outputTooLarge()
  const failed = () => new VcsError('remote-failed', 'The remote tags could not be read.')
  if (result.exitCode !== 0 || (result.stdout && !result.stdout.endsWith('\n'))) throw failed()
  const tags = result.stdout.split('\n').slice(0, -1).map(line => {
    const [oid, ref, extra] = line.split('\t')
    if (!isFullSha(oid) || !ref?.startsWith(PREFIX.tag) || extra !== undefined) throw failed()
    const name = ref.slice(PREFIX.tag.length)
    if (!name || /[\u0000-\u0020\u007f^]/u.test(name)) throw failed()
    return { name, oid }
  })
  return { remote, tags }
}

/**
 * Helpers shared by Git's write operations.
 *
 * A remote or ref value reaches a later argv, so it is checked here once:
 * options, control characters, and refs outside `refs/heads/` are refused.
 * `redactDetail` keeps credentials out of the Host log.
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import type { AtelierHost } from '../host.js'

import { REMOTE_TIMEOUT_MS } from '../command.js'
import { canonicalDirectory } from '../contain.js'
import { outputTooLarge, VcsError } from '../../core/errors.js'
import type { VcsErrorCode } from '../../core/errors.js'
import type { GitRunner } from './runner.js'
import type { CheckedRef } from './ref-utils.js'
import { isFullSha } from '../paths.js'

import type { GitOperation } from '../../core/protocol.js'
export type { GitOperation } from '../../core/protocol.js'

const OPERATION_FILES: ReadonlyArray<readonly [string, GitOperation]> = [
  ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'],
  ['BISECT_START', 'bisect'], ['BISECT_LOG', 'bisect'],
]

/** Resolve the checkout's own Git metadata directory, not the shared store. */
export async function gitDirectory(ctx: AtelierHost, git: GitRunner, root: string, signal: AbortSignal): Promise<string | null> {
  const result = await git.run(['rev-parse', '--absolute-git-dir'], { cwd: root, signal })
  if (result.lossy || result.exitCode !== 0 || !result.stdout.endsWith('\n')) return null
  const directory = result.stdout.slice(0, -1)
  return isAbsolute(directory) ? canonicalDirectory(ctx, directory, signal) : null
}

export async function readGitOperation(ctx: AtelierHost, gitDir: string, signal: AbortSignal): Promise<GitOperation | null> {
  const state = await Promise.all(OPERATION_FILES.map(([file]) => ctx.fs.lstat(join(gitDir, file), undefined, signal)))
  return OPERATION_FILES.find((_, index) => state[index] !== undefined)?.[1] ?? null
}

/** The sequencer also covers an interrupted series between individual commits. */
export async function hasGitOperation(ctx: AtelierHost, gitDir: string, signal: AbortSignal): Promise<boolean> {
  return await readGitOperation(ctx, gitDir, signal) !== null
    || await ctx.fs.lstat(join(gitDir, 'sequencer'), undefined, signal) !== undefined
}

/** Names that would read as an option or carry control characters are refused. */
export const UNSAFE_NAME = /^-|[\u0000-\u001f\u007f]/u

/** An upstream ref a push may target. */
export const MERGE_REF = /^refs\/heads\/[^\u0000-\u001f\u007f]+$/u

/** Use the full %(upstream) so a colliding tag cannot change the displayed or confirmed name. */
export function upstreamName(ref: string): string | null {
  return ref.replace(/^refs\/(?:remotes|heads)\//u, '') || null
}

/** Most remotes a listing exposes. */
export const REMOTE_MAX = 500

/** A remote name safe as a positional argument and readable in the dialog. */
const SAFE_REMOTE = /^[^\u0000-\u0020\u007f]+$/u

/** The newest stderr lines kept for the Host log. */
const DETAIL_LINES = 3

/** How a branch's upstream is validated. */
export interface BranchUpstreamOptions {
  /** Accept `.` (the branch's own repository) as its remote. */
  allowLocal?: boolean
  /** Message when the branch has no upstream. */
  missingMessage?: string
  /** Message when the upstream config is unusable. */
  invalidMessage?: string
}

/** Publish the current branch, publish a confirmed object, or delete with an explicit lease. */
type PushRequest = { remote: string } & ({ ref: string } | { checkedRef: CheckedRef }) & (
  | { kind: 'sync'; branch: string; setUpstream?: boolean }
  | { kind: 'publish'; oid: string; recheck: () => Promise<void> }
  | { kind: 'delete'; lease: string; recheck?: () => Promise<void> }
)

/**
 * Reduce a failed command's stderr to a short diagnostic safe for the Host
 * log: the last few lines, with any URL credentials removed.
 */
export function redactDetail(stderr: string): string {
  return stderr
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '')
    .slice(-DETAIL_LINES)
    .join(' | ')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu, '$1***@')
}

/** Read safe configured remote names in git's own order. */
async function readSafeRemotes(
  git: GitRunner,
  root: string,
  signal: AbortSignal | undefined,
  errorCode: VcsErrorCode = 'internal',
): Promise<string[]> {
  const result = await git.run(['remote'], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0) {
    throw new VcsError(errorCode, 'The remotes could not be read.', redactDetail(result.stderr))
  }
  return result.stdout.split('\n').filter(name => SAFE_REMOTE.test(name) && !UNSAFE_NAME.test(name))
}

/** List the remotes this repository has configured, capped at {@link REMOTE_MAX}. */
export async function listGitRemotes(
  git: GitRunner,
  root: string,
  signal?: AbortSignal,
): Promise<{ remotes: string[], truncated: boolean }> {
  const remotes = await readSafeRemotes(git, root, signal, 'tag-failed')
  const truncated = remotes.length > REMOTE_MAX
  return { remotes: truncated ? remotes.slice(0, REMOTE_MAX) : remotes, truncated }
}

/**
 * Configured remote names, longest first so `origin/feature` wins over an
 * `origin` remote when a remote-tracking ref is split.
 */
export async function remoteNames(git: GitRunner, root: string, signal?: AbortSignal): Promise<string[]> {
  const remotes = await readSafeRemotes(git, root, signal)
  return remotes.sort((first, second) => second.length - first.length)
}

/** List unique configured remotes that pass ref-format and name safety checks. */
export async function listUsableRemotes(git: GitRunner, root: string, signal?: AbortSignal, only?: string): Promise<string[]> {
  const candidates = [...new Set(await readSafeRemotes(git, root, signal))].filter(remote => (
    (only === undefined || remote === only) && remote !== '.' && remote.length <= 255 && !/\s/u.test(remote)
  ))
  const checks = await Promise.all(candidates.map(remote => (
    git.run(['check-ref-format', `refs/remotes/${remote}/dsh-fetch`], { cwd: root, signal })
  )))
  return candidates.filter((_, index) => checks[index].exitCode === 0)
}

/** A section without a URL can open a same-named directory. Only a push may rely on pushurl alone. */
export async function requireTagRemote(
  git: GitRunner, root: string, remote: string, signal: AbortSignal, mode: 'read' | 'push' = 'read',
): Promise<void> {
  if (!(await listUsableRemotes(git, root, signal, remote)).includes(remote)
    || (mode === 'read' && !(await configValue(git, root, `remote.${remote}.url`, signal))?.trim())) {
    throw new VcsError('remote-missing', 'That remote is not available.')
  }
}

/** Return null only for a missing key. An empty or padded destination must not select a fallback. */
export async function configValue(
  git: GitRunner,
  root: string,
  key: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await git.run(['config', '--null', '--get', key], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode === 1) return null
  if (result.exitCode !== 0 || !result.stdout.endsWith('\0')) {
    throw new VcsError('internal', 'The Git configuration could not be read.')
  }
  return result.stdout.slice(0, -1)
}

/** Carry selected effective settings, including conditional includes, into a private repository. */
export async function isolatedGitConfig(
  git: GitRunner, root: string, settings: string, failure: () => VcsError, signal: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  const config = await git.run(['config', '--null', '--get-regexp', settings], { cwd: root, signal })
  if (config.lossy || (config.exitCode !== 0 && config.exitCode !== 1) || config.stdout.includes('\ufffd')) throw failure()
  const entries = config.stdout.split('\0').filter(Boolean)
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: String(entries.length),
  }
  for (const [index, entry] of entries.entries()) {
    const split = entry.indexOf('\n')
    env[`GIT_CONFIG_KEY_${index}`] = split < 0 ? entry : entry.slice(0, split)
    env[`GIT_CONFIG_VALUE_${index}`] = split < 0 ? 'true' : entry.slice(split + 1)
  }
  return env
}

/** Read and validate one local branch's configured upstream remote and merge ref. */
export async function readBranchUpstream(
  git: GitRunner,
  root: string,
  branch: string,
  signal?: AbortSignal,
  {
    allowLocal = false,
    missingMessage = 'This branch has no upstream to sync with.',
    invalidMessage = missingMessage,
  }: BranchUpstreamOptions = {},
): Promise<{ remote: string, merge: string }> {
  const [remote, merge] = await Promise.all([
    configValue(git, root, `branch.${branch}.remote`, signal),
    configValue(git, root, `branch.${branch}.merge`, signal),
  ])
  if (remote === null || merge === null || (!allowLocal && remote === '.')) {
    throw new VcsError('no-upstream', missingMessage)
  }
  if (!SAFE_REMOTE.test(remote) || UNSAFE_NAME.test(remote) || !MERGE_REF.test(merge)) {
    throw new VcsError('no-upstream', invalidMessage)
  }
  return { remote, merge }
}

function unsafePush(): VcsError {
  return new VcsError('remote-unsafe', 'The remote configuration does not limit this push to the selected destination.')
}

/** Keep the effective URL inside the runner. Neither argv nor diagnostics may expose embedded credentials. */
interface PushDestination {
  url: string
  sameAsFetch: boolean
}

/** Git pushes to all effective push URLs, falling back to every fetch URL when none is set. */
async function pushDestination(
  git: GitRunner, root: string, remote: string, signal?: AbortSignal,
): Promise<PushDestination> {
  const options = { cwd: root, signal }
  const [urls, fetch, mirror, pushUrl, url] = await Promise.all([
    git.run(['remote', 'get-url', '--push', '--all', '--', remote], options),
    git.run(['remote', 'get-url', '--', remote], options),
    git.run(['config', '--bool', '--get', `remote.${remote}.mirror`], options),
    configValue(git, root, `remote.${remote}.pushurl`, signal),
    configValue(git, root, `remote.${remote}.url`, signal),
  ])
  // A remote section without a URL can make Git treat the name itself as a path.
  if (urls.exitCode === 2 || (pushUrl === null && url === null)) {
    throw new VcsError('remote-missing', 'That remote is not available.')
  }
  if (urls.exitCode !== 0 || urls.lossy || !/^[^\u0000-\u001f\u007f\ufffd]+\n$/u.test(urls.stdout)
    || !(pushUrl ?? url)?.trim() || (mirror.exitCode !== 1 && (mirror.exitCode !== 0 || mirror.stdout !== 'false\n'))) {
    throw unsafePush()
  }
  return {
    url: urls.stdout.slice(0, -1),
    sameAsFetch: !!url && fetch.exitCode === 0 && !fetch.lossy && fetch.stdout === urls.stdout,
  }
}

/** Only positive fetch refspecs with a destination can map a remote ref to a local ref. */
async function fetchMappings(git: GitRunner, root: string, remote: string, signal?: AbortSignal) {
  const config = await git.run(['config', '--null', '--get-all', `remote.${remote}.fetch`], { cwd: root, signal })
  if (config.exitCode === 1) return []
  if (config.exitCode !== 0 || config.lossy || !config.stdout.endsWith('\0')) throw unsafePush()
  return config.stdout.split('\0').flatMap(spec => {
    const [source, destination] = spec.replace(/^\+/u, '').split(':')
    return destination && !source.startsWith('^') ? [{ source, destination }] : []
  })
}

/** Git permits one wildcard on each side of a mapping, including in the middle of a name. */
function mapRef(ref: string, source: string, destination: string): string | null {
  const [before, after] = source.split('*')
  if (after === undefined) return source === ref ? destination : null
  if (!ref.startsWith(before) || !ref.endsWith(after) || ref.length < before.length + after.length) return null
  return destination.replace('*', () => ref.slice(before.length, ref.length - after.length))
}

/** `branch -u` reverses fetch mappings. A custom mapping could silently select a different branch or remote. */
export async function matchesUpstream(
  git: GitRunner, root: string, remote: string, branch: string, signal: AbortSignal,
): Promise<boolean> {
  const tracking = `refs/remotes/${remote}/${branch}`
  const head = `refs/heads/${branch}`
  let matched = false
  for (const { source, destination } of await fetchMappings(git, root, remote, signal)) {
    const upstream = mapRef(tracking, destination, source)
    const local = mapRef(head, source, destination)
    if ((upstream !== null && upstream !== head) || (local !== null && local !== tracking)) return false
    if (upstream === head) matched = true
  }
  return matched
}

/** A branch may update only its own tracking ref. A tag push must leave all local refs alone. */
async function checkPushTracking(
  git: GitRunner, root: string, remote: string, ref: string, signal?: AbortSignal,
): Promise<void> {
  const tracking = ref.startsWith('refs/heads/') ? `refs/remotes/${remote}/${ref.slice('refs/heads/'.length)}` : null
  for (const { source, destination } of await fetchMappings(git, root, remote, signal)) {
    const local = mapRef(ref, source, destination)
    if (local !== null && local !== tracking) throw unsafePush()
  }
  if (tracking !== null) {
    const link = await git.run(['symbolic-ref', '-q', tracking], { cwd: root, signal })
    if (link.exitCode !== 1) throw unsafePush()
  }
}

/** Match the full name, ignoring suffix matches. Reject advertised symbolic refs even at the expected OID. */
export async function readRemoteRef(
  git: GitRunner, root: string, remote: string, ref: string, errorCode: VcsErrorCode,
  signal?: AbortSignal, env?: Record<string, string>,
): Promise<string | null> {
  const result = await git.run(['-c', 'protocol.version=2', 'ls-remote', '--symref', '--refs', '--', remote, ref], {
    cwd: root, signal, env, timeoutMs: REMOTE_TIMEOUT_MS,
  })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0 || (result.stdout !== '' && !result.stdout.endsWith('\n')) || result.stdout.includes('\ufffd')) {
    throw new VcsError(errorCode, 'The remote ref could not be checked.')
  }
  const suffix = `\t${ref}`
  const matches = result.stdout.split('\n').filter(line => line.endsWith(suffix))
  if (matches.length === 0) return null
  const oid = matches[0].slice(0, -suffix.length)
  if (matches.length !== 1 || !isFullSha(oid)) {
    throw new VcsError('remote-unsafe', 'The remote did not advertise a single direct ref.')
  }
  return oid
}

function staleDeletion(ref: string): VcsError {
  return ref.startsWith('refs/tags/') ? new VcsError('ref-stale', 'The remote tag changed or disappeared.')
    : new VcsError('remote-branch-stale', 'The remote tip changed or the branch disappeared.')
}

/** A lease checks the object ID but Git can still follow a symbolic destination to another branch. */
async function checkRemoteRef(
  git: GitRunner, root: string, target: PushDestination, remote: string, ref: string,
  lease: string | null, errorCode: VcsErrorCode, signal?: AbortSignal,
): Promise<void> {
  let name = remote
  let env: Record<string, string> | undefined
  if (!target.sameAsFetch) {
    // A deletion must reach the repository the user inspected. A publication can use a separate push URL.
    if (lease !== null) throw unsafePush()
    name = `atelier-${randomUUID()}`
    env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `remote.${name}.url`, GIT_CONFIG_VALUE_0: target.url }
    // Reject a second insteadOf rewrite of the already expanded push URL.
    const resolved = await git.run(['ls-remote', '--get-url', '--', name], { cwd: root, signal, env })
    if (resolved.exitCode !== 0 || resolved.lossy || resolved.stdout !== `${target.url}\n`) throw unsafePush()
  }
  const oid = await readRemoteRef(git, root, name, ref, errorCode, signal, env)
  if (lease !== null && oid !== lease) throw staleDeletion(ref)
}

/** Derive the refspec from the same destination and object that the preflight checks. */
function pushArgs(request: PushRequest, ref: string): string[] {
  const tag = ref.startsWith('refs/tags/')
  if (request.kind === 'sync') {
    if (tag) throw unsafePush()
    return [`refs/heads/${request.branch}:${ref}`]
  }
  if (request.kind === 'delete') {
    if (!isFullSha(request.lease)) throw unsafePush()
    const guard = `--force-with-lease=${ref}:${request.lease}`
    return tag ? [guard, `:${ref}`] : [guard, '--delete', ref]
  }
  // A plain hexadecimal source could select a ref named after the object.
  if (!isFullSha(request.oid)) throw unsafePush()
  return [`${request.oid}^{${tag ? 'object' : 'commit'}}:${ref}`]
}

export async function runPorcelainPush(
  git: GitRunner, root: string, request: PushRequest, signal: AbortSignal,
): Promise<{ pushed: boolean }> {
  const { remote } = request
  const ref = 'checkedRef' in request ? request.checkedRef : request.ref
  const lease = request.kind === 'delete' ? request.lease : null
  const tag = ref.startsWith('refs/tags/')
  const errorCode = tag ? (lease === null ? 'tag-push-failed' : 'tag-delete-failed') : 'remote-failed'
  if (!/^refs\/(heads|tags)\//u.test(ref)) throw unsafePush()
  if ('ref' in request && (await git.run(['check-ref-format', ref], { cwd: root, signal })).exitCode !== 0) throw unsafePush()
  const args = pushArgs(request, ref)
  if (tag) await requireTagRemote(git, root, remote, signal, lease === null ? 'push' : 'read')
  else if (remote === '.' || UNSAFE_NAME.test(remote) || !SAFE_REMOTE.test(remote)) throw unsafePush()
  const [target, name] = await Promise.all([
    pushDestination(git, root, remote, signal),
    tag ? null : git.run(['check-ref-format', `refs/remotes/${remote}/branch`], { cwd: root, signal }),
  ])
  if (name && name.exitCode !== 0) throw unsafePush()
  await checkRemoteRef(git, root, target, remote, ref, lease, errorCode, signal)
  // A slow advertisement must not let a config edit redirect the subsequent write.
  const [current] = await Promise.all([
    pushDestination(git, root, remote, signal),
    checkPushTracking(git, root, remote, ref, signal),
    request.kind !== 'sync' && request.recheck?.(),
  ])
  if (current.url !== target.url || (lease !== null && !current.sameAsFetch)) throw unsafePush()
  // Even an explicit refspec otherwise follows reachable annotated tags when push.followTags is set.
  const result = await git.run(
    ['-c', 'push.autoSetupRemote=false', 'push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
      ...(request.kind === 'sync' && request.setUpstream ? ['--set-upstream'] : []), remote, ...args],
    { cwd: root, signal, timeoutMs: REMOTE_TIMEOUT_MS },
  )
  if (result.exitCode !== 0) {
    // `--porcelain` marks the refused ref with `!` and its reason.
    const refused = result.stdout.split('\n').find(line => line.startsWith('!')) ?? ''
    if (errorCode === 'tag-push-failed' && refused.includes('(already exists)')) {
      throw new VcsError('tag-conflict', 'The remote has a different tag with that name.')
    }
    if (lease !== null && refused.includes('(stale info)')) throw staleDeletion(ref)
    const errorMessage = tag ? (lease ? 'The remote did not delete the tag.' : 'The remote did not accept the tag.')
      : (lease ? 'The remote did not accept the deletion.' : 'The remote did not accept the push.')
    const detail = `${result.stderr}\n${refused}`.replaceAll(target.url, '***')
    throw new VcsError(errorCode, errorMessage, redactDetail(detail))
  }
  // Porcelain starts with a `To <remote>` header and ends with `Done`; the
  // ref lines between them start with a flag, '=' meaning already up to date.
  const output = result.stdout.split('\n')
    .filter(line => line !== '' && line !== 'Done' && !line.startsWith('To '))
  return { pushed: output.some(line => !line.startsWith('=')) }
}

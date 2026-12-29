/** Git tags are identified by their unpeeled object, including the annotation and any signature. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { badRequest, VcsError } from '../core/errors.js'
import type { TagRequest, TagResult, TagType } from '../core/refs.js'
import { REMOTE_TIMEOUT_MS } from './command.js'
import type { GitRunner } from './git.js'
import { configValue, listUsableRemotes, readRemoteRef, redactDetail, runPorcelainPush, UNSAFE_NAME } from './git-utils.js'
import { isFullSha } from './paths.js'
import { refStale, requireCommit, validateRefFormat } from './ref-utils.js'

export type GitTagRequest = TagRequest
export type GitTagOpResult = TagResult

type TagEdit = Extract<TagRequest, { action: 'rename' | 'move' }>
type RemoteTag = Extract<TagRequest, { remote: string }>
interface TagTarget { oid: string; type: string }

function tagExists(): VcsError {
  return new VcsError('tag-exists', 'A tag with that name already exists.')
}

function signingFailed(): VcsError {
  return new VcsError('tag-sign-failed', 'Git could not sign the tag with the configured signer.')
}

async function tagRef(git: GitRunner, root: string, tag: string, signal: AbortSignal, creating = false): Promise<string> {
  const code = creating ? 'tag-invalid' : 'bad-request'
  const message = 'That is not a valid tag name.'
  if (UNSAFE_NAME.test(tag)) throw new VcsError(code, message)
  const ref = `refs/tags/${tag}`
  await validateRefFormat(git, root, ref, code, message, signal)
  return ref
}

/** A for-each-ref pattern also admits descendants. Never act on a prefix match or through a symref. */
async function localTag(git: GitRunner, root: string, ref: string, signal: AbortSignal): Promise<TagTarget | null> {
  const { stdout } = await git.ok([
    '--no-replace-objects', 'for-each-ref', '--count=1',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)', '--', ref,
  ], { cwd: root, signal })
  const [name, oid, type, symref] = stdout.slice(0, -1).split('\0')
  if (name !== ref) return null
  if (!isFullSha(oid) || symref !== '') throw new VcsError('tag-conflict', 'That tag is not a direct reference.')
  return { oid, type }
}

/** Install only complete objects. A rename creates the destination and removes the confirmed source in one transaction. */
async function writeTags(git: GitRunner, root: string, commands: string[], signal: AbortSignal): Promise<void> {
  const result = await git.run(['update-ref', '--no-deref', '--stdin'], {
    cwd: root, signal, stdin: `${commands.join('\n')}\n`,
  })
  if (result.exitCode === 0) return
  if (/already exists/u.test(result.stderr)) throw tagExists()
  if (/but expected|reference is missing|unable to resolve reference/u.test(result.stderr)) throw refStale()
  throw new VcsError('tag-failed', 'The tag could not be updated.', redactDetail(result.stderr))
}

/** Copy effective signer and identity settings, including conditional includes, into the isolated Git process only. */
async function signerEnvironment(git: GitRunner, root: string, signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
  const settings = '^(user\\.(name|email|signingkey|useconfigonly)|committer\\.(name|email)|gpg\\..*)$'
  const config = await git.run(['config', '--null', '--get-regexp', settings], { cwd: root, signal })
  if (config.lossy || (config.exitCode !== 0 && config.exitCode !== 1) || config.stdout.includes('\ufffd')) throw signingFailed()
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

/**
 * `git tag -s` always writes a ref and signs the tag name itself. Give it an empty ref store and the real object
 * directory so even a same-name move can be signed before the compare-and-swap, without a temporary public tag.
 */
async function signTag(
  git: GitRunner, root: string, tag: string, target: string, message: string, signal: AbortSignal,
): Promise<string> {
  const [objects, config] = await Promise.all([
    git.ok(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { cwd: root, signal }),
    signerEnvironment(git, root, signal),
  ])
  const directory = objects.stdout.slice(0, -1)
  if (!isAbsolute(directory) || /[\r\n\ufffd]/u.test(directory)) throw signingFailed()
  const temporary = await mkdtemp(join(tmpdir(), 'atelier-sign-tag-'))
  try {
    const init = await git.run([
      'init', '--quiet', '--bare', '--template=', `--object-format=${target.length === 64 ? 'sha256' : 'sha1'}`, temporary,
    ], { cwd: root, signal, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
    if (init.exitCode !== 0) throw signingFailed()
    const env = {
      ...config, GIT_DIR: temporary, GIT_WORK_TREE: root, GIT_OBJECT_DIRECTORY: directory, GIT_NO_REPLACE_OBJECTS: '1',
    }
    const result = await git.run(['tag', '--sign', '--cleanup=verbatim', '--file=-', '--', tag, target], {
      cwd: root, signal, env, stdin: message,
    })
    if (result.exitCode !== 0) throw signingFailed()
    const signed = await git.run([
      'for-each-ref', '--format=%(objectname)%00%(object)%00%(if)%(contents:signature)%(then)signed%(end)',
      '--', `refs/tags/${tag}`,
    ], { cwd: root, signal, env })
    const [oid, object, signature] = signed.stdout.split('\0')
    if (signed.exitCode !== 0 || signed.lossy || !isFullSha(oid) || object !== target || signature !== 'signed\n') throw signingFailed()
    return oid
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** Explicit unsigned choices must remain unsigned even when tag.gpgSign or tag.forceSignAnnotated is set. */
async function tagObject(
  git: GitRunner, root: string, tag: string, target: TagTarget, type: TagType, message: string, signal: AbortSignal,
): Promise<string> {
  if (type === 'lightweight') return target.oid
  if (type === 'signed') return signTag(git, root, tag, target.oid, message, signal)
  const ident = await git.run(['var', 'GIT_COMMITTER_IDENT'], { cwd: root, signal })
  if (ident.exitCode !== 0 || ident.lossy) throw new VcsError('tag-failed', 'The tagger identity is not available.')
  const stdin = `object ${target.oid}\ntype ${target.type}\ntag ${tag}\ntagger ${ident.stdout.trimEnd()}\n\n${message}`
  const result = await git.run(['--no-replace-objects', 'mktag'], { cwd: root, signal, stdin })
  const oid = result.stdout.trim()
  if (result.exitCode !== 0 || !isFullSha(oid)) throw new VcsError('tag-failed', 'The annotation could not be created.')
  return oid
}

/** Creating the local tag and publishing it are distinct requests. Return the actual object for the second confirmation. */
export async function addGitTag(
  git: GitRunner, root: string, { name: tag, sha: rawSha, message = '', tagType }: {
    name: string; sha: string; message?: string; tagType?: TagType
  }, signal: AbortSignal,
): Promise<{ tag: string; sha: string; oid: string }> {
  const type = tagType ?? (message === '' ? 'lightweight' : 'annotated')
  if ((type === 'lightweight' && message !== '') || message.includes('\0')) throw badRequest('Invalid tag message.')
  const ref = await tagRef(git, root, tag, signal, true)
  if (await localTag(git, root, ref, signal)) throw tagExists()
  const sha = await requireCommit(git, root, rawSha, signal)
  const text = message === '' || message.endsWith('\n') ? message : `${message}\n`
  const oid = await tagObject(git, root, tag, { oid: sha, type: 'commit' }, type, text, signal)
  await writeTags(git, root, [`create ${ref} ${oid}`], signal)
  return { tag, sha, oid }
}

/** Read the direct target, preserving the entire message. Git locates the signature without running verification. */
async function readAnnotation(git: GitRunner, root: string, ref: string, expected: string, signal: AbortSignal) {
  const { stdout } = await git.ok([
    '--no-replace-objects', 'for-each-ref', '--count=1',
    '--format=%(objectname)%00%(object)%00%(type)%00%(raw)%00%(contents:signature)', '--', ref,
  ], { cwd: root, signal })
  const [oid, target, type, raw, signature, ...extra] = stdout.slice(0, -1).split('\0')
  if (oid !== expected) throw refStale()
  // An undecodable byte becomes U+FFFD in the host's text stream. Distinguish it from a literal U+FFFD in a valid note.
  const lossless = !raw.includes('\ufffd') || (await git.ok(['hash-object', '-t', 'tag', '--stdin'], {
    cwd: root, signal, stdin: raw,
  })).stdout.trim() === oid
  if (!isFullSha(target) || extra.length !== 0 || !lossless || !raw.includes('\n\n') || !raw.endsWith(signature)) {
    throw new VcsError('tag-conflict', 'This annotation cannot be safely reconstructed.')
  }
  const message = raw.slice(raw.indexOf('\n\n') + 2, raw.length - signature.length)
  return { target: { oid: target, type }, message, signed: signature !== '' }
}

async function editTag(
  git: GitRunner, root: string, request: TagEdit, ref: string, original: TagTarget, signal: AbortSignal,
): Promise<TagResult> {
  const tag = request.action === 'rename' ? request.name : request.tag
  let destination = ref
  let target = original
  if (request.action === 'rename') {
    destination = await tagRef(git, root, tag, signal, true)
    if (await localTag(git, root, destination, signal)) throw tagExists()
  } else {
    if (!isFullSha(request.sha) || await requireCommit(git, root, request.sha, signal) !== request.sha) {
      throw badRequest('The new target must be the full id of a commit.')
    }
    target = { oid: request.sha, type: 'commit' }
  }
  let oid = target.oid
  if (original.type === 'tag') {
    const annotation = await readAnnotation(git, root, ref, original.oid, signal)
    if (annotation.signed && request.resign !== true) {
      throw new VcsError('tag-sign-failed', 'Confirm re-signing before changing a signed tag.')
    }
    if (request.action === 'rename') target = annotation.target
    oid = await tagObject(git, root, tag, target, annotation.signed ? 'signed' : 'annotated', annotation.message, signal)
  }
  await writeTags(git, root, request.action === 'rename'
    ? [`create ${destination} ${oid}`, `delete ${ref} ${original.oid}`]
    : [`update ${ref} ${oid} ${original.oid}`], signal)
  return { tag, oid }
}

async function requireRemote(git: GitRunner, root: string, request: RemoteTag, signal: AbortSignal): Promise<void> {
  const { remote, action } = request
  // A remote section without a URL can make Git open a directory named after the remote instead.
  if (!(await listUsableRemotes(git, root, signal)).includes(remote)
    || (action !== 'push' && !(await configValue(git, root, `remote.${remote}.url`, signal))?.trim())) {
    throw new VcsError('remote-missing', 'That remote is not available.')
  }
}

/** Check before and after the object-only fetch. Only a confirmed, still-missing tag can be installed. */
async function fetchTag(
  git: GitRunner, root: string, request: RemoteTag, ref: string, signal: AbortSignal,
): Promise<TagResult> {
  const { tag, remote, expectedTip } = request
  const local = await localTag(git, root, ref, signal)
  if (local !== null) {
    if (local.oid === expectedTip) throw tagExists()
    throw new VcsError('tag-conflict', 'A different local tag already has that name.')
  }
  const confirm = async () => {
    if (await readRemoteRef(git, root, remote, ref, 'tag-fetch-failed', signal) !== expectedTip) throw refStale()
  }
  await confirm()
  const fetched = await git.run([
    '-c', 'fetch.bundleURI=', 'fetch', '--quiet', '--no-tags', '--no-prune', '--no-prune-tags',
    '--no-recurse-submodules', '--no-write-fetch-head',
    '--no-auto-maintenance', '--no-write-commit-graph', '--refmap=', '--', remote, ref,
  ], {
    cwd: root, signal, timeoutMs: REMOTE_TIMEOUT_MS,
    env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `remote.${remote}.followRemoteHEAD`, GIT_CONFIG_VALUE_0: 'never' },
  })
  if (fetched.exitCode !== 0) {
    if (fetched.stderr.includes("couldn't find remote ref")) throw refStale()
    throw new VcsError('tag-fetch-failed', 'The tag could not be fetched.')
  }
  await confirm()
  await writeTags(git, root, [`create ${ref} ${expectedTip}`], signal)
  return { tag, remote, oid: expectedTip }
}

/** The shared push guard checks the effective URL, advertised direct ref and lease before the deletion. */
async function deleteRemoteTag(
  git: GitRunner, root: string, request: RemoteTag, ref: string, signal: AbortSignal,
): Promise<TagResult> {
  const { tag, remote, expectedTip } = request
  await runPorcelainPush(git, root, {
    remote, args: [`--force-with-lease=${ref}:${expectedTip}`, `:${ref}`],
    errorCode: 'tag-delete-failed', errorMessage: 'The remote did not delete the tag.',
  }, signal)
  return { tag, remote }
}

/** Fetch and remote deletion confirm the remote object. All other actions confirm the local object. */
export async function runGitTagOp(
  git: GitRunner, root: string, request: GitTagRequest, signal: AbortSignal,
): Promise<GitTagOpResult> {
  const { tag, expectedTip } = request
  if (!isFullSha(expectedTip) || /^0+$/u.test(expectedTip)) throw badRequest('A tag action requires a full object id.')
  const ref = await tagRef(git, root, tag, signal)
  if (request.action === 'fetch' || request.action === 'delete-remote') {
    await requireRemote(git, root, request, signal)
    return request.action === 'fetch'
      ? fetchTag(git, root, request, ref, signal)
      : deleteRemoteTag(git, root, request, ref, signal)
  }
  const local = await localTag(git, root, ref, signal)
  if (local === null) throw new VcsError('tag-missing', 'That tag no longer exists.')
  if (local.oid !== expectedTip) throw refStale()
  switch (request.action) {
    case 'delete':
      await writeTags(git, root, [`delete ${ref} ${local.oid}`], signal)
      return { tag }
    case 'rename':
    case 'move':
      return editTag(git, root, request, ref, local, signal)
    case 'push': {
      const { remote } = request
      await requireRemote(git, root, request, signal)
      // Pin the checked object even if the tag changes before Git starts. ^{object} prevents a hex-named branch matching.
      const { pushed } = await runPorcelainPush(git, root, {
        remote, args: [`${local.oid}^{object}:${ref}`],
        recheck: async () => {
          if ((await localTag(git, root, ref, signal))?.oid !== expectedTip) throw refStale()
        },
        errorCode: 'tag-push-failed', errorMessage: 'The remote did not accept the tag.',
      }, signal)
      return { tag, remote, pushed }
    }
  }
}

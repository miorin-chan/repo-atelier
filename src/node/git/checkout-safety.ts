/** Protect files outside the index when Git can replace ignored content. */

import { isAbsolute, join } from 'node:path'
import { FileActionError, MergeBlockedError, VcsError } from '../../core/errors.js'
import type { GitRunner } from './runner.js'
import { redactDetail } from './utils.js'
import { isFullSha, isGitMetadataPath } from '../paths.js'

/** Let Git check ignored paths at checkout time. A parent operation never checks out submodule worktrees. */
export const SWITCH = ['switch', '--no-overwrite-ignore', '--no-recurse-submodules', '--quiet'] as const
export const MERGE = ['merge', '--no-overwrite-ignore', '--quiet'] as const

type MergeCheckout = { kind: 'merge'; head: string } & ({ target: string; ffOnly: boolean } | { tree: string })
type Checkout = { kind: 'hard-reset'; target: string } | MergeCheckout

/** Reject incomplete listings, including Git warnings about directories it could not read. */
async function paths(
  git: GitRunner, root: string, args: string[], code: 'commit-blocked' | 'merge-blocked', signal: AbortSignal,
): Promise<string[]> {
  const { stdout, stderr } = await git.ok(args, { cwd: root, signal })
  if (stderr !== '' || stdout.includes('\ufffd') || (stdout !== '' && !stdout.endsWith('\0'))) {
    throw new VcsError(code, 'The affected paths could not be checked.')
  }
  return stdout.split('\0').filter(Boolean)
}

/** Compute a clean result without touching the index or starting a merge. */
export async function previewMergeTree(
  git: GitRunner, root: string, head: string, target: string, signal: AbortSignal,
): Promise<string> {
  const result = await git.run(['--no-replace-objects', 'merge-tree', '--write-tree', '--no-messages', head, target], { cwd: root, signal })
  if (result.exitCode === 1) throw new MergeBlockedError('conflict', redactDetail(result.stderr))
  const tree = result.stdout.trim()
  if (result.exitCode !== 0 || result.lossy || !isFullSha(tree)) {
    throw new VcsError('merge-blocked', 'The merge conflicts or its result could not be checked.', redactDetail(result.stderr))
  }
  return tree
}

/** Previews and fast-forward checks must see the same ancestry as the final merge. */
async function mergeBase(git: GitRunner, root: string, head: string, target: string, signal: AbortSignal): Promise<string> {
  const base = await git.run(['--no-replace-objects', 'merge-base', head, target], { cwd: root, signal })
  const common = base.stdout.trim()
  if (base.exitCode !== 0 || base.lossy || !isFullSha(common)) {
    throw new VcsError('merge-blocked', 'The merge base could not be determined.')
  }
  return common
}

/** Check the tree that will be staged. Only a regular three-way merge still needs a preview. */
async function mergeDestinations(git: GitRunner, root: string, checkout: MergeCheckout, signal: AbortSignal): Promise<string[]> {
  const { head } = checkout
  let tree: string
  if ('tree' in checkout) tree = checkout.tree
  else {
    const { target } = checkout
    const common = await mergeBase(git, root, head, target, signal)
    if (common === target) return []
    if (checkout.ffOnly && common !== head) throw new MergeBlockedError('ff-only')
    tree = common === head ? target : await previewMergeTree(git, root, head, target, signal)
  }
  // A rename contributes its destination. Paths deleted on our side and left deleted are harmless.
  return paths(git, root, [
    '--no-replace-objects', 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-renames', '--diff-filter=d',
    '--name-only', '-z', head, tree, '--',
  ], 'merge-blocked', signal)
}

/** Include the path itself. A file at any of these locations blocks the other tree. */
function* prefixes(path: string): Generator<string> {
  for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) yield path.slice(0, end)
  yield path
}

/** Consider possible filesystem aliases, then check the actual spelling on disk. */
function pathKey(path: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? path.normalize('NFC').toUpperCase() : path
}

/** A new file below an untracked directory may be a harmless sibling. Never follow a link. */
async function checkDestination(
  git: GitRunner, root: string, path: string, kind: Checkout['kind'], signal: AbortSignal,
): Promise<void> {
  if (isAbsolute(path) || isGitMetadataPath(path) || path.split('/').some(part =>
    part === '' || part === '.' || part === '..' || (process.platform === 'win32' && /[\\:]/u.test(part)))) {
    throw new VcsError(kind === 'merge' ? 'merge-blocked' : 'commit-blocked', 'The target contains an unsafe path.')
  }
  for (const prefix of prefixes(path)) {
    signal.throwIfAborted()
    const entry = await git.ctx.fs.lstat(join(root, prefix), undefined, signal)
    if (entry === undefined) return
    if (entry.type !== 'directory' || prefix === path) {
      throw new FileActionError(kind === 'merge' ? 'merge-blocked' : 'checkout-obstructed', prefix)
    }
  }
}

/**
 * `--others` without exclusions includes ignored files. `--killed` also covers
 * a directory on disk in place of a file still tracked in both trees. Collapse
 * untracked directories so a large ignored build tree does not fill stdout.
 */
export async function requireSafeCheckout(git: GitRunner, root: string, checkout: Checkout, signal: AbortSignal): Promise<void> {
  const local = await paths(git, root, [
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    'ls-files', '--others', '--killed', '--directory', '--no-empty-directory', '-z',
  ], checkout.kind === 'merge' ? 'merge-blocked' : 'commit-blocked', signal)
  if (local.length === 0) return

  const target = checkout.kind === 'merge'
    ? await mergeDestinations(git, root, checkout, signal)
    : await paths(git, root, ['ls-tree', '-r', '-z', '--name-only', checkout.target], 'commit-blocked', signal)
  const occupied = new Set<string>()
  const containingDirectories = new Set<string>()
  for (const entry of local) {
    const path = pathKey(entry.endsWith('/') ? entry.slice(0, -1) : entry)
    occupied.add(path)
    for (const prefix of prefixes(path)) if (prefix !== path) containingDirectories.add(prefix)
  }

  // Check both directions: a target replacing a directory with local children,
  // and a target at or below an untracked file, link or collapsed directory.
  for (const path of target) {
    const key = pathKey(path)
    if (containingDirectories.has(key) || Array.from(prefixes(key)).some(prefix => occupied.has(prefix))) {
      await checkDestination(git, root, path, checkout.kind, signal)
    }
  }
}

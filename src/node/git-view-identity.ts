/** Verify the two registrations of one temporary Git view independently of its write eligibility. */
import { lstat, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { abortError, VcsError } from '../core/errors.js'
import { canonicalDirectory } from './contain.js'
import { requireDirectHostFs } from './direct-fs.js'
import type { GitRunner } from './git.js'
import { gitDirectory } from './git-utils.js'
import { gitWorktreeRegistrations } from './git-worktree-ops.js'
import type { AtelierHost } from './host.js'
import { JujutsuRunner } from './jujutsu.js'
import { jjCommonDirAt, readJjPointerTarget } from './jujutsu-worktrees.js'
import { sameRepoPath } from './paths.js'
import { gitCommonDirAt } from './worktrees.js'

function unavailable() {
  return new VcsError('not-a-repo', 'This Git working tree is no longer available from the Jujutsu workspace.')
}

// The directories change contents as the user edits, stages and switches HEAD.
// Bind to the directory entries themselves so a replacement at the same path is detected.
async function directoryIdentity(ctx: AtelierHost, path: string): Promise<string> {
  requireDirectHostFs(ctx.fs, path, () => { throw unavailable() })
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory()) throw unavailable()
  return `${path}\0${info.dev}:${info.ino}:${info.birthtimeNs}`
}

// Use methods directly, without aliases such as `root` or `json` that can be
// shadowed by configuration. A path may contain tabs and line breaks.
const REGISTRATION = 'self.name() ++ "\\x00" ++ self.root() ++ "\\x00" ++ self.current_workspace() ++ "\\x00"'

async function registration(jj: JujutsuRunner, cwd: string, root: string, op: string, signal: AbortSignal) {
  const result = await jj.run(['--ignore-working-copy', `--at-op=${op}`, 'workspace', 'list', '-T', REGISTRATION], { cwd, signal })
  if (result.lossy || result.exitCode !== 0 || !result.stdout.endsWith('\0') || result.stdout.includes('\ufffd')) throw unavailable()
  const fields = result.stdout.slice(0, -1).split('\0')
  let current: string | undefined
  let selected: string | undefined
  for (let i = 0; i < fields.length; i += 3) {
    const [name, path, here] = fields.slice(i, i + 3)
    if (!name || (here !== 'true' && here !== 'false')) throw unavailable()
    if (here === 'true') {
      if (current || path !== cwd) throw unavailable()
      current = name
    }
    if (path === root) {
      if (selected) throw unavailable()
      selected = name
    }
  }
  if (!current || !selected) throw unavailable()
  return { current, selected }
}

async function workspace(ctx: AtelierHost, path: string, signal: AbortSignal) {
  if (await canonicalDirectory(ctx, path, signal) !== path) throw unavailable()
  const marker = join(path, '.jj')
  const [dir, jj, repo] = await Promise.all([
    directoryIdentity(ctx, path), directoryIdentity(ctx, marker), ctx.fs.lstat(join(marker, 'repo'), undefined, signal),
  ])
  if (repo?.type !== 'file' && repo?.type !== 'directory') throw unavailable()
  const common = await jjCommonDirAt(ctx, path, signal)
  if (!common) throw unavailable()
  return { dir, jj, common }
}

/** A Git registration by path alone cannot distinguish two swapped gitfiles in the same store. */
async function verifyBacklink(ctx: AtelierHost, marker: string, common: string, gitDir: string, signal: AbortSignal) {
  if (!sameRepoPath(dirname(gitDir), join(common, 'worktrees'))) throw unavailable()
  const backlink = join(gitDir, 'gitdir')
  if ((await ctx.fs.lstat(backlink, undefined, signal))?.type !== 'file') throw unavailable()
  const data = await ctx.fs.readBytes(await ctx.fs.resolve(backlink, { signal }), signal, 65536)
  const pointer = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/\r?\n$/u, '')
  if (!pointer || !sameRepoPath(resolve(gitDir, pointer), marker)) throw unavailable()
}

/** The caller has resolved `anchor` through the scope's Jujutsu discovery rules. */
export async function gitViewIdentity(ctx: AtelierHost, git: GitRunner, anchor: string, root: string, signal: AbortSignal) {
  try {
    signal.throwIfAborted()
    if (!isAbsolute(anchor) || !isAbsolute(root)) throw unavailable()
    const source = await workspace(ctx, anchor, signal)
    const jjCommon = source.common
    const jj = new JujutsuRunner(ctx, git)
    // Never ask jj to reconcile divergent operations. The selected workspace
    // must be registered under the same name on every live operation head.
    const opHeadsDir = join(jjCommon, 'op_heads', 'heads')
    requireDirectHostFs(ctx.fs, opHeadsDir, () => { throw unavailable() })
    const entries = (await readdir(opHeadsDir, { withFileTypes: true }))
      .filter(entry => /^[a-f0-9]{128}$/u.test(entry.name))
    if (!entries.length || entries.some(entry => !entry.isFile())) throw unavailable()
    const heads = entries.map(entry => entry.name)
    const first = await registration(jj, anchor, root, heads[0], signal)
    for (const op of heads.slice(1)) {
      const entry = await registration(jj, anchor, root, op, signal)
      if (entry.current !== first.current || entry.selected !== first.selected) throw unavailable()
    }
    // Do not access a client-supplied sibling path until every head names it.
    const target = root === anchor ? source : await workspace(ctx, root, signal)
    if (!sameRepoPath(target.common, jjCommon)) throw unavailable()
    if (root !== anchor) {
      for (const op of heads) {
        if ((await registration(jj, root, root, op, signal)).current !== first.selected) throw unavailable()
      }
    }

    const marker = join(root, '.git')
    const info = await ctx.fs.lstat(marker, undefined, signal)
    if (info?.type !== 'file' && info?.type !== 'directory') throw unavailable()
    const [common, gitDir, backing, trees] = await Promise.all([
      gitCommonDirAt(git, root, signal), gitDirectory(ctx, git, root, signal),
      readJjPointerTarget(ctx, join(jjCommon, 'store'), 'git_target', signal),
      gitWorktreeRegistrations(git, root, signal),
    ])
    if (!common || !gitDir || !backing || !sameRepoPath(backing, common)) throw unavailable()
    const matches = trees.filter(tree => sameRepoPath(tree.path, root))
    if (matches.length !== 1 || matches[0].prunable || matches[0].primary !== sameRepoPath(common, gitDir)) throw unavailable()
    if (matches[0].primary) {
      if (info.type !== 'directory' || !sameRepoPath(gitDir, marker)) throw unavailable()
    } else {
      if (info.type !== 'file') throw unavailable()
      await verifyBacklink(ctx, marker, common, gitDir, signal)
    }
    const stores = await Promise.all([...new Set([jjCommon, common, gitDir])].map(path => directoryIdentity(ctx, path)))
    signal.throwIfAborted()
    const identity = JSON.stringify([source, target, first, stores])
    return { common, jjCommon, gitDir, identity }
  } catch {
    if (signal.aborted) throw abortError()
    throw unavailable()
  }
}

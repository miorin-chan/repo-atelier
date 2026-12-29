import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'

import type { AtelierHost, AtelierFsTarget } from './host.js'

import type { CommandResult } from './command.js'
import { VcsError } from '../core/errors.js'
import { redactDetail } from './git-utils.js'
import { sameRepoPath, validateRelPath } from './paths.js'

export interface WorktreeCreate {
  path: string
  mode?: 'new' | 'existing' | 'detach'
  name?: string
  revision?: string
}

/** Mark a possible write. Session routes also supply the live scope and backend check between commands. */
export type WorktreeChange = (() => void) & { recheck?: RecheckTarget }
export type RecheckTarget = () => Promise<void>

const METADATA = /^\.(?:git|jj|dsh)(?:[. ]*)$/iu

/** A new checkout may go inside the session or immediately beside its authorized repository. */
export async function newWorktreePath(ctx: AtelierHost, cwd: string, root: string, raw: string, signal: AbortSignal): Promise<string> {
  const absolute = isAbsolute(raw)
  const local = absolute ? raw.slice(parse(raw).root.length).replaceAll('\\', '/') : raw
  const sibling = !absolute && local.startsWith('../') && !local.slice(3).includes('/')
  const relative = sibling ? local.slice(3) : local
  if (raw.length > 4096 || validateRelPath(relative) === undefined || relative.split('/').some(part => METADATA.test(part))) {
    throw new VcsError('worktree-path-invalid', 'Choose a new directory inside the session or an immediate sibling of the repository.')
  }
  const path = resolve(root, raw)
  const parent = dirname(path)
  const [scope, parentTarget] = await Promise.all([ctx.fs.resolve(cwd, { signal }), ctx.fs.resolve(parent, { signal })])
  const canonicalParent = ctx.fs.processPath(parentTarget)
  if (!sameRepoPath(parent, canonicalParent) || (await ctx.fs.lstat(parent, undefined, signal))?.type !== 'directory') {
    throw new VcsError('worktree-path-invalid', 'The destination needs an existing parent directory without symbolic links.')
  }
  if ((!ctx.fs.contains(scope, parentTarget) && !sameRepoPath(parent, dirname(root)))
    || (sibling && !sameRepoPath(parent, dirname(root)))) {
    throw new VcsError('worktree-path-invalid', 'Choose a new directory inside the session or an immediate sibling of the repository.')
  }
  const destination = resolve(canonicalParent, basename(path))
  await requireAbsentDestination(ctx, destination, signal)
  return destination
}

/** Recheck an absent destination before handing it to a native command that accepts empty directories. */
export async function requireAbsentDestination(ctx: AtelierHost, path: string, signal: AbortSignal): Promise<void> {
  const parent = dirname(path)
  const target = await ctx.fs.resolve(parent, { signal })
  if (!sameRepoPath(parent, ctx.fs.processPath(target)) || (await ctx.fs.lstat(parent, undefined, signal))?.type !== 'directory') {
    throw new VcsError('worktree-path-invalid', 'The destination parent has changed.')
  }
  if (await ctx.fs.lstat(path, undefined, signal) !== undefined) {
    throw new VcsError('worktree-exists', 'The destination already exists.')
  }
}

/** Directories live scopes occupy: project roots and current directories. */
export async function worktreeSessionDirectories(ctx: AtelierHost, signal: AbortSignal): Promise<AtelierFsTarget[]> {
  const directories: AtelierFsTarget[] = []
  for (const path of new Set(ctx.scopes.directories())) {
    directories.push(await ctx.fs.resolve(path, { signal }))
  }
  return directories
}

export async function worktreeInUse(ctx: AtelierHost, path: string, directories: readonly AtelierFsTarget[], signal: AbortSignal): Promise<boolean> {
  if (directories.length === 0) return false
  const target = await ctx.fs.resolve(path, { signal })
  return directories.some(directory => ctx.fs.contains(target, directory))
}

/** Check disk entries without following checkout symlinks into another directory. */
export async function checkWorktreeFiles(
  ctx: AtelierHost, path: string, metadata: ReadonlySet<string>, checkFile: (path: string) => void, signal: AbortSignal,
): Promise<void> {
  const root = await ctx.fs.resolve(path, { signal })
  const pending = [{ target: root, prefix: '' }]
  let count = 0
  while (pending.length > 0) {
    signal.throwIfAborted()
    const item = pending.pop()!
    const entries = await ctx.fs.listDir(item.target, signal)
    for (const entry of entries) {
      if (++count > 100_000) throw new VcsError('worktree-unsupported', 'This checkout has too many files to verify for safe removal.')
      const name = entry.name.toLowerCase()
      if (item.prefix === '' && metadata.has(entry.name)) continue
      if (name === '.git' || name === '.jj') {
        throw new VcsError('worktree-protected', 'This checkout contains another repository or submodule.')
      }
      const rel = `${item.prefix}${entry.name}`
      const entryPath = join(path, rel)
      const info = await ctx.fs.lstat(entryPath, undefined, signal)
      if (info?.type === 'directory' && ctx.fs.contains(root, entry.target) && sameRepoPath(entryPath, ctx.fs.processPath(entry.target))) {
        pending.push({ target: entry.target, prefix: `${rel}/` })
      } else if (info?.type === 'file' || info?.type === 'symlink') {
        checkFile(rel)
      } else {
        throw new VcsError('worktree-dirty', 'This checkout has filesystem entries that could not be verified for removal.')
      }
    }
  }
}

/** Run one worktree/workspace mutation, checking partial state before rethrowing non-abort failures. */
export async function runWorktreeMutation(
  options: {
    recheck: RecheckTarget
    absent?: { ctx: AtelierHost; path: string }
    changed: WorktreeChange
    run: () => Promise<CommandResult>
    verify: (result: CommandResult | undefined) => Promise<'ok' | 'partial' | 'failed'>
    partialMessage: string
    failedMessage: string
  },
  signal: AbortSignal,
): Promise<void> {
  await options.recheck()
  if (options.absent !== undefined) await requireAbsentDestination(options.absent.ctx, options.absent.path, signal)
  options.changed()
  let result: CommandResult | undefined
  let failure: unknown
  try {
    result = await options.run()
  } catch (error) {
    if (signal.aborted) throw error
    failure = error
  }
  const outcome = await options.verify(result)
  if (outcome === 'ok') return
  if (outcome === 'partial') {
    throw new VcsError('worktree-partial', options.partialMessage, redactDetail(result?.stderr ?? ''))
  }
  if (failure !== undefined) throw failure
  throw new VcsError('worktree-failed', options.failedMessage, redactDetail(result?.stderr ?? ''))
}

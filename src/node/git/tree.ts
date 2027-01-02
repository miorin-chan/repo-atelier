/**
 * Git's file trees: one directory's children and a search
 * over every path, at a commit, at a stash, or in a working tree.
 *
 * A commit reads its tree object with `ls-tree`, whose path arguments list
 * several directories' children in one call, so folding a directory chain
 * costs one command per level rather than one per directory. A stash joins
 * the working-tree commit it saved with the commit of its untracked files.
 * A working tree is the checkout as the editor sees it: entries are inspected
 * with `lstat` so a symbolic link is never followed, `.git` stays hidden, and
 * ignored entries drop out unless they hold tracked files.
 */

import { basename, dirname, join } from 'node:path'

import { mapLimited } from '@miorin/workspace-repositories/node'

import type { AtelierHost } from '../host.js'

import { containPath } from '../contain.js'
import { CONTENT_MAX_BYTES, looksBinary } from '../content.js'
import { contentAnswer } from '../../core/content-search.js'
import { CONCURRENCY } from '../../core/concurrency.js'
import type { ContentSearchAnswer, RawHit } from '../../core/content-search.js'
import { DIFF_MAX_BYTES, isBinaryDiff } from '../../core/diff.js'
import { outputTooLarge, VcsError } from '../../core/errors.js'
import type { GitRunner } from './runner.js'
import { isGitMetadataPath, literalPathspec } from '../paths.js'
import { requireCommit } from './ref-utils.js'
import { requireStash } from './stash.js'
import {
  finishListing, foldChains, readComparison, SEARCH_SCAN_MAX, searchPaths, shownEntries,
} from '../../core/tree.js'
import type {
  TreeEntry, TreeListing, TreeSearchAnswer, TreeTarget, TreeVersion, VersionComparison,
} from '../../core/tree.js'

const TREE_MODE = '040000'
const GITLINK_MODE = '160000'
const SYMLINK_MODE = '120000'
const EXECUTABLE_MODE = '100755'

/** Output one folding round may read; a larger level stops folding, not the listing. */
const LEVEL_MAX_BYTES = 1024 * 1024

/** Output a search may read: every scanned path with room for long names. */
const SEARCH_MAX_BYTES = SEARCH_SCAN_MAX * 256

/** Directories inspected at once in a working tree. */
const FS_CONCURRENCY = CONCURRENCY.directoryEntries

/** The trees a revision scope reads, the first winning on a shared path. */
async function revisionTrees(git: GitRunner, root: string, target: TreeVersion, signal: AbortSignal): Promise<string[]> {
  if (target.scope === 'commit') return [await requireCommit(git, root, target.rev, signal, 'rev')]
  const stash = await requireStash(git, root, target.rev, signal)
  return stash.untracked === null ? [stash.sha] : [stash.sha, stash.untracked]
}

/** One `ls-tree -l` record as an entry; the path is repository-relative. */
function parseTreeRecord(record: string): TreeEntry | undefined {
  const tab = record.indexOf('\t')
  if (tab < 0) return undefined
  const [mode, , oid, size] = record.slice(0, tab).split(/\s+/u)
  const path = record.slice(tab + 1)
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (mode === TREE_MODE) return { name, path: `${path}/`, type: 'dir' }
  if (mode === GITLINK_MODE) return { name, path, type: 'submodule', commit: oid }
  const bytes = Number(size)
  const sized = Number.isSafeInteger(bytes) ? { size: bytes } : {}
  if (mode === SYMLINK_MODE) return { name, path, type: 'symlink', ...sized }
  return { name, path, type: 'file', ...mode === EXECUTABLE_MODE ? { executable: true as const } : {}, ...sized }
}

/** The parent directory of an entry, with its trailing slash; the root is the empty string. */
function parentOf(entry: TreeEntry): string {
  const path = entry.type === 'dir' ? entry.path.slice(0, -1) : entry.path
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash + 1)
}

/**
 * The direct children of several directories of a set of trees, by parent.
 * The root lists with no path; a directory lists with its trailing slash.
 */
async function readTreeLevels(
  git: GitRunner, root: string, trees: readonly string[], dirs: readonly string[], signal: AbortSignal, maxBytes?: number,
): Promise<Map<string, TreeEntry[]> | null> {
  const byParent = new Map<string, Map<string, TreeEntry>>(dirs.map(dir => [dir, new Map()]))
  for (const tree of trees) {
    const paths = dirs.filter(dir => dir !== '').map(literalPathspec)
    const args = ['ls-tree', '-z', '-l', tree, ...paths.length === 0 ? [] : ['--', ...paths]]
    const listed = await git.run(args, { cwd: root, signal, maxBytes })
    if (listed.lossy) {
      if (maxBytes !== undefined) return null
      throw outputTooLarge()
    }
    if (listed.exitCode !== 0) throw new VcsError('internal', 'The tree could not be read.')
    for (const record of listed.stdout.split('\0')) {
      const entry = parseTreeRecord(record)
      if (entry === undefined) continue
      const children = byParent.get(parentOf(entry))
      if (children !== undefined && !children.has(entry.path)) children.set(entry.path, entry)
    }
  }
  return new Map([...byParent].map(([dir, children]) => [dir, [...children.values()]]))
}

/** One directory of a commit or stash. */
async function revisionListing(git: GitRunner, root: string, target: TreeTarget, signal: AbortSignal): Promise<TreeListing> {
  const trees = await revisionTrees(git, root, target, signal)
  const levels = await readTreeLevels(git, root, trees, [target.path], signal)
  const entries = levels?.get(target.path) ?? []
  // A tree never records an empty directory, so no children means no directory.
  if (entries.length === 0 && target.path !== '') return { kind: 'missing', path: target.path }
  const folded = await foldChains(shownEntries(entries), dirs => (
    readTreeLevels(git, root, trees, dirs, signal, LEVEL_MAX_BYTES)
  ))
  return finishListing(target.path.slice(0, -1), folded, entries.length)
}

/** The children of one working-tree directory, unfiltered; undefined when it is not a directory. */
async function readDirectory(
  ctx: AtelierHost, root: string, dir: string, signal: AbortSignal,
): Promise<{ entries: TreeEntry[], nested: boolean } | undefined> {
  const rel = dir.slice(0, -1)
  const target = await (rel === '' ? ctx.fs.resolve(root, { signal }) : containPath(ctx, root, rel, signal)).catch(() => undefined)
  if (target === undefined) return undefined
  const info = await ctx.fs.stat(target, signal).catch(() => undefined)
  if (info?.type !== 'directory') return undefined
  const names = await ctx.fs.listDir(target, signal).then(list => list.map(entry => entry.name)).catch(() => undefined)
  if (names === undefined) return undefined
  const base = ctx.fs.processPath(target)
  const entries = await mapLimited(names.filter(name => name.toLowerCase() !== '.git'), FS_CONCURRENCY, async name => {
    const path = `${dir}${name}`
    const stat = await ctx.fs.lstat(join(base, name), undefined, signal).catch(() => undefined)
    if (stat?.type === 'directory') return { name, path: `${path}/`, type: 'dir' } satisfies TreeEntry
    if (stat?.type === 'symlink') return { name, path, type: 'symlink' } satisfies TreeEntry
    if (stat?.type === 'file') return { name, path, type: 'file', ...stat.size === undefined ? {} : { size: stat.size } } satisfies TreeEntry
    return undefined
  })
  return {
    entries: entries.filter(entry => entry !== undefined),
    nested: names.some(name => name.toLowerCase() === '.git'),
  }
}

/**
 * Drop ignored entries, or mark them when they are asked for. `check-ignore` never reports a tracked file, but it
 * does report a directory whose pattern matches even when files below it are
 * tracked, so an ignored directory stays when the index holds anything in it.
 */
async function visibleEntries(
  git: GitRunner, root: string, entries: readonly TreeEntry[], withIgnored: boolean, signal: AbortSignal,
): Promise<TreeEntry[]> {
  if (entries.length === 0) return []
  const checked = await git.run(['check-ignore', '-z', '--stdin'], {
    cwd: root,
    signal,
    stdin: `${entries.map(entry => entry.type === 'dir' ? entry.path.slice(0, -1) : entry.path).join('\0')}\0`,
  })
  if (checked.lossy) throw outputTooLarge()
  if (checked.exitCode !== 0 && checked.exitCode !== 1) throw new VcsError('internal', 'Ignored paths could not be checked.')
  const ignored = new Set(checked.stdout.split('\0').filter(path => path !== ''))
  const ignoredDirs = entries.filter(entry => entry.type === 'dir' && ignored.has(entry.path.slice(0, -1)))
  let tracked = new Set<string>()
  if (ignoredDirs.length > 0) {
    const listed = await git.run(['ls-files', '-z', '--cached', '--', ...ignoredDirs.map(entry => literalPathspec(entry.path))], {
      cwd: root, signal, maxBytes: LEVEL_MAX_BYTES,
    })
    // Too many tracked files to list still means the directory holds some.
    tracked = listed.lossy
      ? new Set(ignoredDirs.map(entry => entry.path))
      : new Set(ignoredDirs.filter(entry => listed.stdout.split('\0').some(path => path.startsWith(entry.path))).map(entry => entry.path))
  }
  return entries.flatMap(entry => {
    const path = entry.type === 'dir' ? entry.path.slice(0, -1) : entry.path
    if (!ignored.has(path) || tracked.has(entry.path)) return [entry]
    return withIgnored ? [{ ...entry, ignored: true as const }] : []
  })
}

/** One directory of a working tree. */
async function worktreeListing(
  ctx: AtelierHost, git: GitRunner, root: string, dir: string, withIgnored: boolean, signal: AbortSignal,
): Promise<TreeListing> {
  if (isGitMetadataPath(dir)) return { kind: 'missing', path: dir }
  const read = await readDirectory(ctx, root, dir, signal)
  if (read === undefined) return { kind: 'missing', path: dir }
  const visible = await visibleEntries(git, root, read.entries, withIgnored, signal)
  const entries = shownEntries(visible)
  // A nested repository is an entry of its own, never part of this checkout's tree.
  const dirs = entries.filter(entry => entry.type === 'dir')
  const levels = new Map(await mapLimited(dirs, FS_CONCURRENCY, async entry => [entry.path, await readDirectory(ctx, root, entry.path, signal)] as const))
  const marked = entries.map(entry => (
    entry.type === 'dir' && levels.get(entry.path)?.nested === true
      ? { ...entry, path: entry.path.slice(0, -1), type: 'submodule' as const }
      : entry
  ))
  let first = true
  const folded = await foldChains(marked, async paths => {
    const read = first
      ? paths.map(path => [path, levels.get(path)] as const)
      : await mapLimited(paths, FS_CONCURRENCY, async path => [path, await readDirectory(ctx, root, path, signal)] as const)
    first = false
    // Only a directory with one child can fold, so only those children need the ignore check.
    const single = read.filter(([, level]) => level !== undefined && !level.nested && level.entries.length === 1)
    // An ignored child keeps a row of its own, so the mark stays on what is ignored.
    const visible = new Set((await visibleEntries(git, root, single.map(([, level]) => level!.entries[0]), false, signal)).map(entry => entry.path))
    return new Map(single.map(([path, level]) => [path, level!.entries.filter(entry => visible.has(entry.path))]))
  })
  return finishListing(dir.slice(0, -1), folded, visible.length)
}

/** One directory of a commit, a stash, or a working tree. */
export function gitTree(ctx: AtelierHost, git: GitRunner, root: string, target: TreeTarget, signal: AbortSignal): Promise<TreeListing> {
  return target.scope === 'worktree'
    ? worktreeListing(ctx, git, root, target.path, target.ignored === true, signal)
    : revisionListing(git, root, target, signal)
}

/** NUL-separated records, without the partial last one a capped read may leave. */
function records(output: string, lossy: boolean): string[] {
  const parts = output.split('\0')
  return (lossy ? parts.slice(0, -1) : parts).filter(part => part !== '')
}

/** Every file path of a version, in tree order, and whether the read was cut short. */
async function versionPaths(git: GitRunner, root: string, target: TreeTarget, signal: AbortSignal): Promise<{ paths: string[], cut: boolean }> {
  const read = async (args: string[]) => {
    const listed = await git.run(args, { cwd: root, signal, maxBytes: SEARCH_MAX_BYTES })
    if (listed.exitCode !== 0 && !listed.lossy) throw new VcsError('internal', 'The paths could not be listed.')
    return { paths: records(listed.stdout, listed.lossy), cut: listed.lossy }
  }
  if (target.scope === 'worktree') {
    const [present, deleted] = await Promise.all([
      read(['ls-files', '-z', '--cached', '--others', '--exclude-standard']),
      read(['ls-files', '-z', '--deleted']),
    ])
    const gone = new Set(deleted.paths)
    return { paths: [...new Set(present.paths)].filter(path => !gone.has(path)), cut: present.cut }
  }
  const trees = await revisionTrees(git, root, target, signal)
  const lists = await Promise.all(trees.map(tree => read(['ls-tree', '-r', '-z', '--name-only', tree])))
  return { paths: [...new Set(lists.flatMap(list => list.paths))], cut: lists.some(list => list.cut) }
}

/** Search every path of a commit, a stash, or a working tree. */
export async function gitTreeSearch(git: GitRunner, root: string, target: TreeTarget, query: string, signal: AbortSignal): Promise<TreeSearchAnswer> {
  const { paths, cut } = await versionPaths(git, root, target, signal)
  const answer = searchPaths(paths, query)
  return cut ? { ...answer, truncated: true } : answer
}

/** Output a content search may read before its answer is cut short. */
const CONTENT_MAX_OUTPUT = 4 * 1024 * 1024

/** Read `git grep -z -n` output: path, line number, and text of each hit. */
export function parseGrep(output: string, prefix = ''): RawHit[] {
  const hits: RawHit[] = []
  for (let at = 0; at < output.length;) {
    const pathEnd = output.indexOf('\0', at)
    const lineEnd = output.indexOf('\0', pathEnd + 1)
    const textEnd = output.indexOf('\n', lineEnd + 1)
    // Only a capped read stops inside a record.
    if (pathEnd < 0 || lineEnd < 0 || textEnd < 0) break
    hits.push({ path: output.slice(at + prefix.length, pathEnd), line: Number(output.slice(pathEnd + 1, lineEnd)), text: output.slice(lineEnd + 1, textEnd) })
    at = textEnd + 1
  }
  return hits
}

/**
 * Search the text of every file of a commit, a stash, or a working tree. The
 * repository's own `grep.*` settings must not change what is printed, so each
 * one that could is overridden.
 */
export async function gitContentSearch(
  git: GitRunner, root: string, version: TreeVersion, query: string, signal: AbortSignal,
): Promise<ContentSearchAnswer> {
  const trees = version.scope === 'worktree' ? [null] : await revisionTrees(git, root, version, signal)
  const read = async (tree: string | null) => {
    const found = await git.run([
      '--no-pager', 'grep', '-z', '-n', '-I', '-F', '-i', '--full-name', '--no-color', '--no-column', '--no-heading', '--no-break',
      '--no-textconv', '--no-recurse-submodules', ...tree === null ? ['--untracked'] : [], '-e', query, ...tree === null ? [] : [tree], '--',
    ], { cwd: root, signal, maxBytes: CONTENT_MAX_OUTPUT })
    // Finding nothing exits with 1 and prints nothing.
    if (!found.lossy && found.exitCode !== 0 && (found.exitCode !== 1 || found.stdout !== '')) {
      throw new VcsError('internal', 'The files could not be searched.')
    }
    return { hits: parseGrep(found.stdout, tree === null ? '' : `${tree}:`), cut: found.lossy }
  }
  const [first, ...rest] = await Promise.all(trees.map(read))
  // A stash's untracked commit adds the files its working-tree commit does not have.
  const known = new Set(first.hits.map(hit => hit.path))
  const hits = [...first.hits, ...rest.flatMap(found => found.hits.filter(hit => !known.has(hit.path)))]
  return contentAnswer(hits, query, first.cut || rest.some(found => found.cut))
}

/** Where one version keeps a regular file: a blob, or a file in the working tree. */
type VersionFile =
  | { kind: 'blob', oid: string, size?: number }
  | { kind: 'disk', file: string, size?: number }

/** Modes of a regular file, the only entries whose lines can be compared. */
const REGULAR_MODES: ReadonlySet<string> = new Set(['100644', '100755'])

/**
 * Find one path's regular file in a version, or null when the version has no
 * such file: it is absent, a link, a submodule, or a directory. A working
 * tree is read as the editor sees it, without following a final link.
 */
async function versionFile(
  ctx: AtelierHost, git: GitRunner, root: string, path: string, version: TreeVersion, signal: AbortSignal,
): Promise<VersionFile | null> {
  if (version.scope === 'worktree') {
    if (isGitMetadataPath(path)) return null
    const parent = dirname(path)
    const directory = parent === '.' ? root
      : await containPath(ctx, root, parent, signal).then(target => ctx.fs.processPath(target), () => undefined)
    if (directory === undefined) return null
    const file = join(directory, basename(path))
    const info = await ctx.fs.lstat(file, undefined, signal)
    return info?.type === 'file' ? { kind: 'disk', file, ...info.size === undefined ? {} : { size: info.size } } : null
  }
  for (const tree of await revisionTrees(git, root, version, signal)) {
    const listed = await git.run(['ls-tree', '-z', '-l', tree, '--', literalPathspec(path)], { cwd: root, signal })
    if (listed.lossy) throw outputTooLarge()
    if (listed.exitCode !== 0) throw new VcsError('internal', 'The tree could not be read.')
    for (const record of listed.stdout.split('\0')) {
      const tab = record.indexOf('\t')
      if (tab < 0 || record.slice(tab + 1) !== path) continue
      const [mode, , oid, size] = record.slice(0, tab).split(/ +/u)
      if (!REGULAR_MODES.has(mode)) return null
      return { kind: 'blob', oid, ...size === undefined || size === '-' ? {} : { size: Number(size) } }
    }
  }
  return null
}

/**
 * Compare one file between two versions without touching the index. Two
 * stored versions diff their blobs; against the working tree, Git compares
 * the file on disk with the stored text on standard input, so nothing is
 * written to the object store.
 */
export async function gitCompare(
  ctx: AtelierHost, git: GitRunner, root: string, path: string, base: TreeVersion, version: TreeVersion, signal: AbortSignal,
): Promise<VersionComparison> {
  const [from, to] = await Promise.all([
    versionFile(ctx, git, root, path, base, signal),
    versionFile(ctx, git, root, path, version, signal),
  ])
  if (from === null || to === null) return { kind: 'missing', path }
  if ((from.size ?? 0) > CONTENT_MAX_BYTES || (to.size ?? 0) > CONTENT_MAX_BYTES) return { kind: 'oversized', path }
  const options = ['--no-ext-diff', '--no-textconv', '--no-color', '-U0']
  if (from.kind === 'blob' && to.kind === 'blob') {
    if (from.oid === to.oid) return { kind: 'text', path, hunks: [] }
    const output = await git.run(['--no-pager', 'diff', ...options, from.oid, to.oid], { cwd: root, signal, maxBytes: DIFF_MAX_BYTES + 1 })
    if (!output.lossy && output.exitCode !== 0) throw new VcsError('internal', 'The versions could not be compared.')
    return readComparison(path, output, isBinaryDiff)
  }
  // The route never compares two working trees, so exactly one side is stored.
  const stored = from.kind === 'blob' ? from : to.kind === 'blob' ? to : null
  if (stored === null) return { kind: 'missing', path }
  const blob = await git.run(['cat-file', 'blob', stored.oid], { cwd: root, signal, maxBytes: CONTENT_MAX_BYTES + 1 })
  if (blob.lossy) return { kind: 'oversized', path }
  if (blob.exitCode !== 0) throw new VcsError('internal', 'The file could not be read.')
  if (looksBinary(blob.stdout)) return { kind: 'binary', path }
  // An absolute path never reads as `-`, the name that stands for standard input.
  const side = (file: VersionFile) => (file.kind === 'disk' ? file.file : '-')
  const output = await git.run(
    ['--no-pager', 'diff', '--no-index', ...options, '--', side(from), side(to)],
    { cwd: root, signal, stdin: blob.stdout, maxBytes: DIFF_MAX_BYTES + 1 },
  )
  // `--no-index` exits 1 when the files differ.
  if (!output.lossy && output.exitCode !== 0 && output.exitCode !== 1) throw new VcsError('internal', 'The versions could not be compared.')
  return readComparison(path, output, isBinaryDiff)
}

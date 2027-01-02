/**
 * Organizing working-tree files: create, move, delete, and undo.
 *
 * The filesystem port writes text and nothing else, so directories, moves, and
 * deletions run on `node:fs` after the port has resolved and contained every
 * path. Three rules hold throughout. Nothing is overwritten: a name that is
 * taken refuses the action. An action on several entries checks them all
 * before touching one, and puts back what it moved when a later step fails.
 * And a deletion is a move: the entries wait in the checkout's metadata
 * directory, from where undo puts them back exactly.
 */

import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { link, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { AtelierHost } from './host.js'

import { badRequest, errorCode, FileActionError, isAbortError, notFound, VcsError } from '../core/errors.js'
import { isDirPath, plainPath, topmostPaths } from '../core/files.js'
import type { DeleteAsk, FileAction, FileAnswer, FileMove, FileUndo, UnrecordedContent } from '../core/files.js'
import { pruneTrash, trashDirectory } from './file-trash.js'
import { requireDirectHostFs } from './direct-fs.js'
import { isRepositoryMetadataPath } from './paths.js'
import { placeEntry } from './worktree-place.js'
import type { EditPlace, PlacedEntry } from './worktree-place.js'

/** The entry at one path, without following a link; undefined when there is none. */
async function entryAt(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined
    throw error
  }
}

/** What a backend knows about entries that are about to move or go. */
export interface FileFacts {
  /** A submodule or a nested repository among them, or below one of them. */
  nested: string | null
  /** A file with an unresolved conflict. */
  conflicted: string | null
  /** Content only the disk holds. */
  unrecorded: UnrecordedContent
}

/** The backend's part in organizing files. */
export interface FileBackend {
  /** Inspect entries, named without a trailing slash. */
  fileFacts(root: string, paths: readonly string[], signal: AbortSignal): Promise<FileFacts>
  /** The checkout's own metadata directory. */
  metadataDir(root: string, signal: AbortSignal): Promise<string>
}

/** An entry that is on disk. */
interface PresentEntry extends PlacedEntry {
  info: Stats
}

/** Everything one action works with. */
interface Work {
  ctx: AtelierHost
  place: EditPlace
  backend: FileBackend
  signal: AbortSignal
}

/** Codes a filesystem without hard links answers `link` with. */
const NO_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'])

/** The tree's spelling of a path: a directory ends with a slash. */
function treePath({ path, info }: { path: string, info: Stats }): string {
  return info.isDirectory() ? `${path}/` : path
}

/** Refuse direct `node:fs` file actions when the host translates paths. */
function requireDirect(ctx: AtelierHost, path: string): void {
  requireDirectHostFs(ctx.fs, path, () => {
    throw new VcsError('file-action-failed', 'Organizing files requires direct host filesystem access.')
  })
}

/** Resolve an entry that must be on disk. */
async function present({ ctx, place, signal }: Work, path: string): Promise<PresentEntry> {
  const entry = await placeEntry(ctx, place, plainPath(path), signal)
  requireDirect(ctx, entry.file)
  const info = await entryAt(entry.file)
  if (info === undefined) throw notFound('The file is no longer in the working tree.')
  return { ...entry, info }
}

/** Resolve the place of an entry that is about to appear; its parents may be missing, but none may be a file. */
async function vacant({ ctx, place, signal }: Work, path: string): Promise<PlacedEntry> {
  const rel = plainPath(path)
  if (isRepositoryMetadataPath(rel)) {
    throw badRequest('The path names repository metadata, not a working-tree file.')
  }
  const parts = rel.split('/')
  const [workspace, checkout] = await Promise.all([
    ctx.fs.resolve(place.cwd, { signal }),
    ctx.fs.resolve(place.root, { signal }),
  ])
  for (let depth = 1; depth < parts.length; depth += 1) {
    const parent = parts.slice(0, depth).join('/')
    const target = await ctx.fs.resolve(join(place.root, parent), { signal }).catch(error => {
      if (signal.aborted || isAbortError(error)) throw error
      throw badRequest('The path does not resolve inside the repository.')
    })
    if (!ctx.fs.contains(checkout, target)) {
      throw badRequest('The path is outside the repository.')
    }
    if (!ctx.fs.contains(workspace, target)) {
      throw new VcsError('file-outside-scope', 'The file is outside the working directory of this session.')
    }
    const parentPath = ctx.fs.processPath(target)
    requireDirect(ctx, parentPath)
    const info = await stat(parentPath).catch(() => undefined)
    if (info === undefined) break
    if (!info.isDirectory()) throw new FileActionError('file-exists', parent)
  }
  return placeEntry(ctx, place, rel, signal)
}

/** Whether two names lead to one entry, as they do when only the case of a name changes. */
function sameEntry(from: PresentEntry, to: PlacedEntry, info: Stats): boolean {
  return from.info.ino === info.ino && from.info.dev === info.dev
    && dirname(from.file) === dirname(to.file)
    && from.path.toLocaleLowerCase('en-US') === to.path.toLocaleLowerCase('en-US')
}

/** Create a directory and its missing parents, and name the ones created, outermost first. */
async function createDirs(entry: PlacedEntry): Promise<string[]> {
  const first = await mkdir(entry.file, { recursive: true })
  if (first === undefined) return []
  const created = [`${entry.path}/`]
  for (let { file, path } = entry; file !== first && path.includes('/');) {
    [file, path] = [dirname(file), dirname(path)]
    created.unshift(`${path}/`)
  }
  return created
}

/** Create the directories an entry needs around it. */
async function createParents(entry: PlacedEntry): Promise<string[]> {
  return entry.path.includes('/') ? createDirs({ ...entry, path: dirname(entry.path), file: dirname(entry.file) }) : []
}

/** Remove directories an action created, innermost first, as far as they are still empty. */
async function removeEmptyDirs(files: readonly string[]): Promise<void> {
  for (const file of [...files].reverse()) await rmdir(file).catch(() => {})
}

/**
 * Give one entry another name, refusing a name that is taken. `rename`
 * replaces a file without a word, so a regular file is linked to its new name
 * first, which fails when an entry appeared there meanwhile.
 */
async function relocate(info: Stats, from: string, to: string, taken: string, renamesCase = false): Promise<void> {
  if (!renamesCase) {
    if (info.isFile()) {
      try {
        await link(from, to)
      } catch (error) {
        if (errorCode(error) === 'EEXIST') throw new FileActionError('file-exists', taken)
        if (!NO_LINK_CODES.has(errorCode(error) ?? '')) throw error
        if (await entryAt(to) !== undefined) throw new FileActionError('file-exists', taken)
        return rename(from, to)
      }
      try {
        return await unlink(from)
      } catch (error) {
        await unlink(to)
        throw error
      }
    }
    if (await entryAt(to) !== undefined) throw new FileActionError('file-exists', taken)
  }
  return rename(from, to)
}

/** Steps to run in reverse when a later one fails. */
async function withRollback<T>(run: (undo: (() => Promise<unknown>)[]) => Promise<T>): Promise<T> {
  const undo: (() => Promise<unknown>)[] = []
  try {
    return await run(undo)
  } catch (error) {
    for (const step of undo.reverse()) await step().catch(() => {})
    throw error
  }
}

/** Refuse entries that must stay where they are. */
async function requireMovable({ ctx, place, backend, signal }: Work, entries: readonly PresentEntry[]): Promise<FileFacts> {
  for (const entry of entries) {
    if (!entry.info.isDirectory()) continue
    if (await entryAt(join(entry.file, '.git')) !== undefined) throw new FileActionError('file-nested-repository', entry.path)
    const target = await ctx.fs.resolve(entry.file, { signal })
    for (const directory of ctx.scopes.directories()) {
      const used = await ctx.fs.resolve(directory, { signal }).catch(() => undefined)
      if (used !== undefined && ctx.fs.contains(target, used)) throw new FileActionError('file-in-use', entry.path)
    }
  }
  const facts = await backend.fileFacts(place.root, entries.map(entry => entry.path), signal)
  if (facts.nested !== null) throw new FileActionError('file-nested-repository', facts.nested)
  if (facts.conflicted !== null) throw new FileActionError('file-conflicted', facts.conflicted)
  return facts
}

/** Create one empty file, or one directory. */
async function create(work: Work, path: string): Promise<FileUndo> {
  const { ctx, place, signal } = work
  const entry = await vacant(work, path)
  if (await entryAt(entry.file) !== undefined) throw new FileActionError('file-exists', entry.path)
  if (isDirPath(path)) {
    const dirs = await createDirs(entry)
    // Another writer created the directory first.
    if (dirs.at(-1) !== `${entry.path}/`) throw new FileActionError('file-exists', entry.path)
    return { kind: 'create', path: `${entry.path}/`, version: null, dirs: dirs.slice(0, -1) }
  }
  return withRollback(async undo => {
    const dirs = await createParents(entry)
    undo.push(() => removeEmptyDirs(dirs.map(dir => join(place.root, dir))))
    try {
      const target = await ctx.fs.resolve(entry.file, { signal })
      const { version } = await ctx.fs.writeText(target, '', { kind: 'createIfAbsent' }, signal, {
        mode: 'workspace-write', workspaceRoot: ctx.fs.processPath(entry.workspace), scope: place.scopeId,
      })
      return { kind: 'create', path: entry.path, version, dirs }
    } catch (error) {
      if (['FS_NOT_OBSERVED', 'FS_ALREADY_EXISTS'].includes(errorCode(error) ?? '')) throw new FileActionError('file-exists', entry.path)
      throw error
    }
  })
}

/** Move entries, all or none. */
async function move(work: Work, moves: readonly FileMove[]): Promise<FileUndo> {
  if (topmostPaths(moves.map(({ from }) => from)).length !== moves.length) throw badRequest('Each entry can move once.')
  const planned: { from: PresentEntry, to: PlacedEntry, renamesCase: boolean }[] = []
  for (const { from: source, to: destination } of moves) {
    const from = await present(work, source)
    const to = await vacant(work, destination)
    if (from.path === to.path || to.path.startsWith(`${from.path}/`)) throw badRequest('An entry cannot move into itself.')
    const info = await entryAt(to.file)
    const renamesCase = info !== undefined && sameEntry(from, to, info)
    if ((info !== undefined && !renamesCase) || planned.some(other => other.to.path === to.path)) {
      throw new FileActionError('file-exists', to.path)
    }
    planned.push({ from, to, renamesCase })
  }
  await requireMovable(work, planned.map(({ from }) => from))
  return withRollback(async undo => {
    const dirs: string[] = []
    for (const { from, to, renamesCase } of planned) {
      const created = await createParents(to)
      dirs.push(...created)
      undo.push(() => removeEmptyDirs(created.map(dir => join(work.place.root, dir))))
      await relocate(from.info, from.file, to.file, to.path, renamesCase)
      undo.push(() => relocate(from.info, to.file, from.file, from.path, renamesCase))
    }
    return {
      kind: 'move',
      moves: planned.map(({ from, to }) => ({ from: treePath({ path: to.path, info: from.info }), to: treePath(from) })),
      dirs,
    }
  })
}

/** Where deleted entries of one checkout wait. */
async function trashDir({ ctx, backend, place, signal }: Work): Promise<string> {
  const dir = trashDirectory(await backend.metadataDir(place.root, signal))
  requireDirect(ctx, dir)
  return dir
}

/** Put entries away, or answer with what the user has to know first. */
async function remove(work: Work, paths: readonly string[], ask: DeleteAsk): Promise<FileAnswer> {
  const entries: PresentEntry[] = []
  for (const path of topmostPaths(paths)) entries.push(await present(work, path))
  const { unrecorded } = await requireMovable(work, entries)
  if (ask === 'always' || (ask === 'unrecorded' && unrecorded.total > 0)) return { outcome: 'confirm', unrecorded }
  const now = Date.now()
  const trash = await trashDir(work)
  await pruneTrash(trash, now)
  const id = `${now.toString(36)}-${randomBytes(8).toString('hex')}`
  const directory = join(trash, id)
  await withRollback(async undo => {
    await mkdir(directory, { recursive: true })
    // Written first, so an interrupted deletion can still be traced by hand.
    const manifest = join(directory, 'manifest.json')
    await writeFile(manifest, `${JSON.stringify({ paths: entries.map(treePath) }, null, 2)}\n`)
    // An entry that could not go back stays here, and its manifest with it.
    undo.push(async () => {
      if ((await readdir(directory)).length === 1) await rm(directory, { recursive: true })
    })
    for (const [at, entry] of entries.entries()) {
      const kept = join(directory, String(at))
      await rename(entry.file, kept)
      undo.push(() => relocate(entry.info, kept, entry.file, entry.path))
    }
  })
  return { outcome: 'done', undo: { kind: 'delete', id } }
}

/** Put deleted entries back where they were. */
async function restore(work: Work, id: string): Promise<void> {
  const directory = join(await trashDir(work), id)
  const manifest = await readFile(join(directory, 'manifest.json'), 'utf8')
    .then(text => JSON.parse(text) as { paths: string[] }, () => undefined)
  if (manifest === undefined) throw notFound('The deleted files are no longer kept.')
  const planned: { info: Stats, kept: string, to: PlacedEntry }[] = []
  for (const [at, path] of manifest.paths.entries()) {
    const to = await vacant(work, path)
    if (await entryAt(to.file) !== undefined) throw new FileActionError('file-exists', to.path)
    const kept = join(directory, String(at))
    planned.push({ info: await lstat(kept), kept, to })
  }
  await withRollback(async undo => {
    for (const { info, kept, to } of planned) {
      const created = await createParents(to)
      undo.push(() => removeEmptyDirs(created.map(dir => join(work.place.root, dir))))
      await relocate(info, kept, to.file, to.path)
      undo.push(() => rename(to.file, kept))
    }
  })
  await rm(directory, { recursive: true, force: true }).catch(() => {})
}

/** Take back a creation, unless something was put into the entry since. */
async function discardCreated(work: Work, path: string, version: string | null): Promise<void> {
  const entry = await present(work, path)
  if (version === null) {
    try {
      return await rmdir(entry.file)
    } catch (error) {
      if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(errorCode(error) ?? '')) throw new FileActionError('file-undo-stale', entry.path)
      throw error
    }
  }
  const { fs } = work.ctx
  const now = entry.info.isFile() ? await fs.stat(await fs.resolve(entry.file, { signal: work.signal }), work.signal) : undefined
  if (now?.version !== version) throw new FileActionError('file-undo-stale', entry.path)
  await unlink(entry.file)
}

/** Take one finished action back. */
async function undoAction(work: Work, undo: FileUndo): Promise<void> {
  if (undo.kind === 'delete') return restore(work, undo.id)
  if (undo.kind === 'move') await move(work, undo.moves)
  else await discardCreated(work, undo.path, undo.version)
  // Directories the action created go too, but only while they are empty.
  const { ctx, place, signal } = work
  const dirs = await Promise.all(undo.dirs.map(dir => placeEntry(ctx, place, plainPath(dir), signal)))
  await removeEmptyDirs(dirs.map(dir => dir.file))
}

/** Carry out one request, and answer with the step that takes it back. */
export async function runFileAction(
  ctx: AtelierHost, place: EditPlace, backend: FileBackend, request: FileAction, signal: AbortSignal,
): Promise<FileAnswer> {
  const work: Work = { ctx, place, backend, signal }
  try {
    requireDirect(ctx, place.root)
    switch (request.action) {
      case 'create': return { outcome: 'done', undo: await create(work, request.path) }
      case 'move': return { outcome: 'done', undo: await move(work, request.moves) }
      case 'delete': return await remove(work, request.paths, request.ask)
      case 'undo':
        await undoAction(work, request.undo)
        return { outcome: 'undone' }
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error) || error instanceof VcsError) throw error
    throw new VcsError('file-action-failed', 'The files could not be changed.', errorCode(error))
  }
}

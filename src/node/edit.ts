/**
 * Edits of one working-tree file: read it for editing, and write it back only
 * while it still holds the content that was read.
 *
 * The path is contained twice: inside the repository, like every read, and
 * inside the scope's working directory, which bounds what a scope may write
 * even when its repository starts further up.
 */

import { basename, dirname, join } from 'node:path'

import type { AtelierFsTarget, AtelierHost } from './host.js'

import { decodeFileContent } from '../core/diff.js'
import { EDIT_MAX_BYTES, lineEndingOf, toLineFeeds, withLineEnding } from '../core/edit.js'
import type { EditableFile, SavedFile } from '../core/edit.js'
import { badRequest, errorCode, isAbortError, notFound, VcsError } from '../core/errors.js'
import { containPath } from './contain.js'
import { isGitMetadataPath } from './paths.js'

/** The checkout and the scope one edit runs in. */
export interface EditPlace {
  scopeId: string
  /** The scope's working directory. */
  cwd: string
  /** The checkout's root. */
  root: string
}

/** The write guard's answers for a file that no longer holds the content that was read. */
const CHANGED_CODES = new Set(['FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_ALREADY_EXISTS'])

function tooLarge(): VcsError {
  return new VcsError('file-too-large', 'The file is too large to edit here.')
}

function notEditable(): VcsError {
  return new VcsError('file-not-editable', 'Only regular UTF-8 text files with one kind of line ending can be edited here.')
}

/** Resolve one regular file an edit may touch, without following a final symbolic link. */
async function editTarget(
  ctx: AtelierHost, { cwd, root }: EditPlace, path: string, signal: AbortSignal,
): Promise<{ target: AtelierFsTarget; workspace: AtelierFsTarget }> {
  if (isGitMetadataPath(path) || path.split('/').some(part => part.toLowerCase() === '.jj')) {
    throw badRequest('The path names repository metadata, not a working-tree file.')
  }
  const parent = dirname(path)
  const directory = parent === '.' ? root : ctx.fs.processPath(await containPath(ctx, root, parent, signal))
  const info = await ctx.fs.lstat(join(directory, basename(path)), undefined, signal)
  if (info === undefined) throw notFound('The file is no longer in the working tree.')
  if (info.type !== 'file') throw notEditable()
  const target = await containPath(ctx, root, path, signal)
  const workspace = await ctx.fs.resolve(cwd, { signal })
  if (!ctx.fs.contains(workspace, target)) {
    throw new VcsError('file-outside-scope', 'The file is outside the working directory of this session.')
  }
  return { target, workspace }
}

/** Open one working-tree file for editing. */
export async function readEditableFile(ctx: AtelierHost, place: EditPlace, path: string, signal: AbortSignal): Promise<EditableFile> {
  const { target } = await editTarget(ctx, place, path, signal)
  // The version is taken before the bytes: a write in between leaves an older
  // version here, so the save is refused rather than undoing that write.
  const info = await ctx.fs.stat(target, signal)
  if (info === undefined) throw notFound('The file is no longer in the working tree.')
  if (info.size !== undefined && info.size > EDIT_MAX_BYTES) throw tooLarge()
  let bytes
  try {
    bytes = await ctx.fs.readBytes(target, signal, EDIT_MAX_BYTES)
  } catch (error) {
    if (errorCode(error) === 'FS_TOO_LARGE') throw tooLarge()
    throw error
  }
  const decoded = decodeFileContent(bytes)
  if (decoded.binary) throw notEditable()
  const lineEnding = lineEndingOf(decoded.text)
  if (lineEnding === null) throw notEditable()
  return { path, text: toLineFeeds(decoded.text), lineEnding, version: info.version }
}

/** Write one edit back, refusing it once the file has changed since it was opened. */
export async function writeEditableFile(ctx: AtelierHost, place: EditPlace, file: EditableFile, signal: AbortSignal): Promise<SavedFile> {
  const content = withLineEnding(file.text, file.lineEnding)
  if (Buffer.byteLength(content) > EDIT_MAX_BYTES) throw tooLarge()
  const { target, workspace } = await editTarget(ctx, place, file.path, signal)
  try {
    const { version } = await ctx.fs.writeText(target, content, { kind: 'replaceIfVersion', version: file.version }, signal, {
      mode: 'workspace-write', workspaceRoot: ctx.fs.processPath(workspace), scope: place.scopeId,
    })
    return { path: file.path, version }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw error
    if (CHANGED_CODES.has(errorCode(error) ?? '')) {
      throw new VcsError('file-changed', 'The file has changed since it was opened. Nothing was saved.')
    }
    throw new VcsError('file-write-failed', 'The file could not be saved.')
  }
}

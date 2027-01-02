/**
 * Strict request-parameter and JSON-body parsers shared by route handlers and
 * the temporary read-only Git view.
 */

import { isAbsolute } from 'node:path'

import { CHANGE_DESCRIPTION_BYTES } from '../core/change.js'
import { DIFF_MAX_LINES } from '../core/diff.js'
import { badRequest, isRecord, VcsError } from '../core/errors.js'
import type { ChangeWrite, NameQuery } from '../core/protocol.js'
import type { RefIdentity } from '../core/refs.js'
import { STASH_MESSAGE_MAX } from '../core/stash-types.js'
import type { StashRequest } from '../core/stash-types.js'
import { parseTreeDir, TREE_SCOPES } from '../core/tree.js'
import type { TreeScope, TreeTarget, TreeVersion } from '../core/tree.js'
import type { GitCommitRequest, ResetMode } from './commit-ops.js'
import { LOG_PAGE_MAX, LOG_SKIP_MAX } from './log.js'
import { isFullSha, sameRepoPath, validateRelPath, validateSha } from './paths.js'
import { expectedCheckout, isRefName, mergeChoice, refIdentity } from './ref-requests.js'
import { RESET_MODES } from './ref-utils.js'
import { WORKTREE_MAX } from './repository-grouping.js'
import { STAGING_FILES_MAX, STAGING_FILES_SCOPES, STAGING_SCOPES } from './staging.js'
import type { StagedLineAddress, StagingFileRequest, StagingFilesScope, StagingScope } from './staging.js'
import { requireStashSha } from './stash.js'
import type { GitStageTarget, LogPage, VcsCapabilities } from './vcs/index.js'

/** The actions the commit menu can run. */
const COMMIT_ACTIONS = new Set([
  'tag', 'branch', 'checkout', 'cherry-pick', 'revert', 'drop', 'merge', 'rebase', 'reset',
])

/** Whether a parsed value is a changed line address. */
export function isLineAddress(value: unknown): value is StagedLineAddress {
  if (value === null || typeof value !== 'object') return false
  if (!('hunk' in value) || !('line' in value)) return false
  return typeof value.hunk === 'number' && Number.isSafeInteger(value.hunk) && value.hunk >= 0
    && typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line >= 0
}

/** Read an optional boolean field from a JSON write body. */
export function optionalBoolean(body: Record<string, unknown>, key: string): boolean {
  const value = body[key]
  if (value !== undefined && typeof value !== 'boolean') throw badRequest(`${key} must be a boolean.`)
  return value === true
}

/** Clamp a number into a range. */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** Read an optional integer query value. */
export function readInteger(value: string | null, fallback: number): number | undefined {
  if (value === null) return fallback
  if (!/^-?\d+$/u.test(value)) return undefined
  return Number(value)
}

/** Read a non-negative safe integer query value. */
export function readNonNegativeInteger(value: string | null): number | undefined {
  if (value === null || !/^\d+$/u.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

/** Validate history page query parameters against the backend's supported ranges. */
export function logPage(query: URLSearchParams, { ranges, defaultRange }: VcsCapabilities): LogPage {
  const ref = query.get('ref') ?? defaultRange
  if (!ranges.some(range => range.value === ref)) {
    const values = ranges.map(range => range.value).join(', ')
    throw badRequest(`ref is ${values}.`)
  }
  const limitValue = readInteger(query.get('limit'), LOG_PAGE_MAX)
  const skipValue = readInteger(query.get('skip'), 0)
  if (limitValue === undefined) throw badRequest('limit must be an integer.')
  if (skipValue === undefined) throw badRequest('skip must be an integer.')
  const limit = clamp(limitValue, 1, LOG_PAGE_MAX)
  const skip = clamp(skipValue, 0, LOG_SKIP_MAX)
  return { ref, limit, skip }
}

/** Ensure worktree selection paths are absolute, unique, and bounded. */
export function validateWorktreeSelection(paths: string[]): void {
  if (paths.length > WORKTREE_MAX + 1 || paths.some((path, index) => (
    !isAbsolute(path) || paths.slice(0, index).some(other => sameRepoPath(path, other))
  ))) {
    throw badRequest('The worktree selection is invalid.')
  }
}

/** Read a version a tree route names: `scope` and `rev`, or another pair of names. */
export function treeVersion(
  query: URLSearchParams, repo: { capabilities: VcsCapabilities }, names = { scope: 'scope', rev: 'rev' },
): TreeVersion {
  const scope = query.get(names.scope)
  if (scope === null || !TREE_SCOPES.has(scope)) throw badRequest(`${names.scope} is worktree, commit, or stash.`)
  if (scope === 'stash' && !repo.capabilities.stashOps) throw badRequest('This repository has no stash detail.')
  return { scope: scope as TreeScope, rev: query.get(names.rev) }
}

/** Read the version a tree route names: its scope, directory, and revision. */
export function treeTarget(query: URLSearchParams, repo: { capabilities: VcsCapabilities }, path: unknown): TreeTarget {
  const version = treeVersion(query, repo)
  const dir = parseTreeDir(path, validateRelPath)
  if (dir === undefined) throw badRequest('path is empty for the root, or a repository-relative directory ending with /.')
  return { ...version, path: dir === '' ? '' : `${dir}/` }
}

/**
 * Validate the files of a group or folder write. Each names a repository-relative
 * file, or with a trailing slash an untracked directory to stage; a rename may
 * name its original path.
 */
export function readStagingFiles(body: Record<string, unknown>): { scope: StagingFilesScope; files: StagingFileRequest[] } {
  const { scope, files } = body
  if (typeof scope !== 'string' || !STAGING_FILES_SCOPES.has(scope)) throw badRequest('scope is staged or unstaged for several files.')
  if (body.path !== undefined || body.oldPath !== undefined || body.fingerprint !== undefined || body.lines !== undefined) {
    throw badRequest('files replaces path, oldPath, fingerprint, and lines.')
  }
  if (!Array.isArray(files) || files.length === 0 || files.length > STAGING_FILES_MAX) {
    throw badRequest(`files lists 1 to ${STAGING_FILES_MAX} files.`)
  }
  const entries: readonly unknown[] = files
  const seen = new Set<string>()
  return {
    scope: scope as StagingFilesScope,
    files: entries.map(file => {
      if (!isRecord(file) || typeof file.path !== 'string') {
        throw badRequest('Each file names a repository-relative path.')
      }
      const directory = file.path.endsWith('/')
      const path = validateRelPath(directory ? file.path.slice(0, -1) : file.path)
      if (path === undefined || (directory && scope !== 'unstaged')) {
        throw badRequest('Each file names a repository-relative path; only staging names an untracked directory.')
      }
      const oldPath = validateRelPath(file.oldPath)
      if (file.oldPath != null && (oldPath === undefined || oldPath === path || directory)) {
        throw badRequest('oldPath must name a different repository-relative file.')
      }
      if (seen.has(path)) throw badRequest('Each file appears once.')
      seen.add(path)
      return { path, ...(oldPath === undefined ? {} : { oldPath }), ...(directory ? { directory: true as const } : {}) }
    }),
  }
}

/** Validate a single-file or multi-file staging write request body. */
export function parseStageTarget(body: Record<string, unknown>): GitStageTarget {
  if (body.files !== undefined) return readStagingFiles(body)
  const { scope, fingerprint, lines } = body
  if (typeof scope !== 'string' || !STAGING_SCOPES.has(scope)) throw badRequest('scope is staged, unstaged, or untracked.')
  const path = validateRelPath(body.path)
  if (path === undefined) throw badRequest('path must be a repository-relative file path.')
  const oldPath = validateRelPath(body.oldPath)
  if (body.oldPath != null && (oldPath === undefined || oldPath === path || scope === 'untracked')) {
    throw badRequest('oldPath must name a different repository-relative file.')
  }
  if ((fingerprint !== undefined || lines !== undefined)
    && (typeof fingerprint !== 'string' || !/^[\da-f]{64}$/u.test(fingerprint))) {
    throw badRequest('A valid comparison fingerprint is required for selected lines.')
  }
  if (lines !== undefined && (!Array.isArray(lines) || lines.length === 0 || lines.length > DIFF_MAX_LINES
    || !lines.every(isLineAddress))) {
    throw badRequest('lines must contain changed line addresses with non-negative hunk and line indexes.')
  }
  return {
    scope: scope as StagingScope,
    path,
    oldPath,
    fingerprint: fingerprint as string | undefined,
    lines: lines as StagedLineAddress[] | undefined,
  }
}

/** Validate a commit-menu action request into its strongly typed domain union. */
export function parseCommitOpTarget(body: Record<string, unknown>): GitCommitRequest & { source?: RefIdentity } {
  const { action } = body
  if (typeof action !== 'string' || !COMMIT_ACTIONS.has(action)) {
    throw badRequest('action must be tag, branch, checkout, cherry-pick, revert, drop, merge, rebase, or reset.')
  }
  const sha = validateSha(body.sha)
  if (sha === undefined) throw badRequest('sha must be a hexadecimal commit id.')

  if (action === 'tag') {
    if (!isRefName(body.name)) throw badRequest('name must name the new ref.')
    let message = ''
    if (body.message !== undefined) {
      if (typeof body.message !== 'string' || body.message.length > 4000) {
        throw badRequest('message must be text of at most 4000 characters.')
      }
      message = body.message
    }
    const tagType = body.tagType
    if (['key', 'privateKey', 'signingKey', 'password', 'passphrase'].some(key => key in body)) {
      throw badRequest('Git uses its configured signer. Do not send keys or credentials.')
    }
    if (tagType !== undefined && tagType !== 'lightweight' && tagType !== 'annotated' && tagType !== 'signed') {
      throw badRequest('Unknown tag type.')
    }
    if (tagType === 'lightweight' && message !== '') throw badRequest('A lightweight tag has no annotation.')
    const source = body.source === undefined ? undefined : refIdentity(body.source)
    return { action, sha, name: body.name, message, tagType, ...(source === undefined ? {} : { source }) }
  }

  if (action === 'branch') {
    if (!isRefName(body.name)) throw badRequest('name must name the new ref.')
    const source = body.source === undefined ? undefined : refIdentity(body.source)
    const checkout = optionalBoolean(body, 'checkout')
    return { action, sha, name: body.name, checkout, ...(source === undefined ? {} : { source }) }
  }

  const source = body.source === undefined ? undefined : refIdentity(body.source)
  const withSource = source === undefined ? {} : { source }
  if (action === 'checkout') {
    return { action, sha, ...withSource }
  }

  const expected = expectedCheckout(body.expected)
  if (!isFullSha(sha)) throw badRequest('A history change needs a full target commit id.')
  if (action === 'reset') {
    if (typeof body.mode !== 'string' || !RESET_MODES.has(body.mode)) {
      throw badRequest('mode must be soft, mixed, or hard.')
    }
    return { action, sha, mode: body.mode as ResetMode, expected, ...withSource }
  }
  if (action === 'merge') {
    const strategy = mergeChoice(body.strategy)
    return { action, sha, expected, strategy, ...withSource }
  }
  return {
    action: action as 'cherry-pick' | 'revert' | 'drop' | 'rebase',
    sha,
    expected,
    ...withSource,
  }
}

/** Validate a stash action request body into its domain union. */
export function parseStashOpTarget(body: Record<string, unknown>): StashRequest {
  const { action, message, untracked, index, drop, name } = body
  if (action === 'push') {
    if (typeof untracked !== 'boolean') throw badRequest('untracked must be a boolean.')
    if (message !== undefined && (typeof message !== 'string' || message.length > STASH_MESSAGE_MAX
      || /[\0\r\n\u2028\u2029]/u.test(message))) {
      throw badRequest('message must be a single line of at most 1000 characters.')
    }
    return { action, message, untracked }
  }
  if (action === 'apply') {
    if (typeof index !== 'boolean' || typeof drop !== 'boolean') throw badRequest('index and drop must be booleans.')
    return { action, sha: requireStashSha(body.sha), index, drop }
  }
  if (action === 'branch') {
    if (!isRefName(name)) throw new VcsError('branch-invalid', 'That name is not a valid branch name.')
    return { action, sha: requireStashSha(body.sha), name }
  }
  if (action === 'drop') {
    return { action, sha: requireStashSha(body.sha) }
  }
  throw badRequest('action must be push, apply, branch, or drop.')
}

/** Validate a Jujutsu change-operation write body. */
export function changeRequest(body: Record<string, unknown>): ChangeWrite {
  const { action, target, fingerprint, description, reference } = body
  const fields = ['scopeId', 'repo', 'selected', 'head', 'workspace', 'action']
  if (target !== undefined) fields.push('target', 'fingerprint')
  if (action === 'describe') fields.push('description')
  if (action === 'merge') fields.push('reference')
  if (Object.keys(body).some(key => !fields.includes(key))) throw badRequest('Unexpected change fields.')
  if (action === 'new' && target === undefined) return { action }
  if (!isFullSha(target) || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
    throw badRequest('Review one target revision first.')
  }
  if (action === 'new' || action === 'edit') return { action, target, fingerprint }
  if (action === 'merge') {
    if (reference === undefined) return { action, target, fingerprint }
    if (!isRecord(reference) || Object.keys(reference).length !== 2
      || (reference.kind !== 'bookmark' && reference.kind !== 'tag') || !isRefName(reference.name)
      || reference.name.includes('@') || Buffer.from(reference.name).toString() !== reference.name) {
      throw badRequest('Choose one local bookmark or tag.')
    }
    return { action, target, fingerprint, reference: { kind: reference.kind, name: reference.name } }
  }
  if (action === 'describe' && typeof description === 'string' && !description.includes('\0')
    && Buffer.byteLength(description) <= CHANGE_DESCRIPTION_BYTES && Buffer.from(description).toString() === description) {
    return { action, target, fingerprint, description }
  }
  throw badRequest('Choose a change action and a valid description.')
}

/** Validate a Jujutsu name-action query or write target. */
export function nameQuery(action: unknown, target: unknown, selected: unknown, name: unknown): NameQuery {
  if ((action !== 'bookmark' && action !== 'advance' && action !== 'tag') || !isFullSha(target)
    || !Array.isArray(selected) || !selected.length || !selected.every(path => typeof path === 'string')
    || typeof name !== 'string' || name.length > 1024) throw badRequest('Specify a name action, target and workspace selection.')
  validateWorktreeSelection(selected)
  return { action, target, selected, name }
}

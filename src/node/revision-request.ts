import { CHANGE_DESCRIPTION_BYTES } from '../core/change.js'
import { badRequest } from '../core/errors.js'
import { REVISION_ACTIONS, type RevisionQuery, type RevisionWrite } from '../core/revision.js'
import { isFingerprint } from './digest.js'
import { isFullSha, isRepositoryMetadataPath, validateRelPath } from './paths.js'
import { COMMIT_FILE_MAX } from './vcs/index.js'

function invalid() {
  return badRequest('Choose a revision and valid options for this action.')
}

function revisionFields(body: Record<string, unknown>, write: boolean): RevisionQuery {
  const action = REVISION_ACTIONS.find(item => item === body.action)
  const { target, head, destination, descendants, retainBookmarks } = body
  if (!action || !isFullSha(target) || /^0+$/u.test(target) || !isFullSha(head)) throw invalid()
  const keys = ['scopeId', 'repo', 'selected', 'head', 'target', 'action']
  if (action === 'squash' || action === 'rebase') keys.push('destination')
  if (action === 'rebase') keys.push('descendants')
  if (action === 'abandon') keys.push('retainBookmarks')
  if (write) {
    keys.push('workspace', 'fingerprint')
    if (action === 'squash' || action === 'split') keys.push('description')
    if (action === 'split') keys.push('files')
  }
  if (Object.keys(body).some(key => !keys.includes(key))) throw invalid()
  if (destination !== undefined && !isFullSha(destination)) throw invalid()
  if (descendants !== undefined && typeof descendants !== 'boolean') throw invalid()
  if (retainBookmarks !== undefined && typeof retainBookmarks !== 'boolean') throw invalid()
  return { action, target, head, ...(destination && { destination }), ...(descendants && { descendants }),
    ...(retainBookmarks && { retainBookmarks }) }
}

export function parseRevisionQuery(params: URLSearchParams): RevisionQuery {
  const input: Record<string, unknown> = Object.create(null)
  for (const [key, value] of params) {
    if (Object.hasOwn(input, key)) throw invalid()
    if (key === 'descendants' || key === 'retainBookmarks') {
      if (value !== 'true' && value !== 'false') throw invalid()
      input[key] = value === 'true'
    } else input[key] = value
  }
  return revisionFields(input, false)
}

export function parseRevisionWrite(body: Record<string, unknown>): RevisionWrite {
  const query = revisionFields(body, true)
  const { action, destination } = query
  const { workspace, fingerprint, description, files } = body
  if (typeof workspace !== 'string' || !workspace || !isFingerprint(fingerprint)) throw invalid()
  const request = { ...query, workspace, fingerprint }
  if (action === 'rebase') {
    if (!destination) throw invalid()
    return { ...request, action, destination }
  }
  if (action !== 'squash' && action !== 'split') return { ...request, action }
  if (typeof description !== 'string' || description.includes('\0') || Buffer.byteLength(description) > CHANGE_DESCRIPTION_BYTES
    || Buffer.from(description).toString() !== description) throw invalid()
  if (action === 'squash') {
    if (!destination) throw invalid()
    return { ...request, action, destination, description }
  }
  if (!Array.isArray(files) || !files.length || files.length >= COMMIT_FILE_MAX || new Set(files).size !== files.length
    || !files.every((file): file is string => typeof file === 'string' && validateRelPath(file) === file && !isRepositoryMetadataPath(file))) throw invalid()
  return { ...request, action, files, description }
}

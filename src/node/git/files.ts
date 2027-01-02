/**
 * What Git knows about entries of a checkout that are about to move or go.
 */

import { outputTooLarge, VcsError } from '../../core/errors.js'
import { UNRECORDED_SAMPLE_MAX } from '../../core/files.js'
import type { FileFacts } from '../file-ops.js'
import type { GitRunner } from './runner.js'
import { literalPathspec } from '../paths.js'

const GITLINK_MODE = '160000'

/** Output of the index listing: room for every file of a large directory. */
const INDEX_MAX_BYTES = 32 * 1024 * 1024

/**
 * Inspect entries, named without a trailing slash. The index names submodules
 * and conflicts. The status against the index names content only the disk
 * holds: a blob the index records can always be checked out again.
 */
export async function gitFileFacts(git: GitRunner, root: string, paths: readonly string[], signal: AbortSignal): Promise<FileFacts> {
  const pathspecs = ['--', ...paths.map(literalPathspec)]
  const [index, status] = await Promise.all([
    git.run(['ls-files', '-z', '-s', ...pathspecs], { cwd: root, signal, maxBytes: INDEX_MAX_BYTES }),
    git.run(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching', ...pathspecs], { cwd: root, signal }),
  ])
  if (index.lossy) throw outputTooLarge()
  if (index.exitCode !== 0 || (status.exitCode !== 0 && !status.lossy)) {
    throw new VcsError('internal', 'The repository status could not be read.')
  }
  let nested: string | null = null
  let conflicted: string | null = null
  for (const record of index.stdout.split('\0')) {
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const [mode, , stage] = record.slice(0, tab).split(' ')
    if (mode === GITLINK_MODE) nested ??= record.slice(tab + 1)
    if (stage !== '0') conflicted ??= record.slice(tab + 1)
  }
  const records = status.stdout.split('\0')
  const unrecorded: string[] = []
  for (const record of status.lossy ? records.slice(0, -1) : records) {
    const [state, path] = [record.slice(0, 2), record.slice(3)]
    // With every untracked file listed, a directory among them is a repository of its own.
    if (state === '??' && path.endsWith('/')) nested ??= path.slice(0, -1)
    if (path !== '' && state[1] !== ' ' && state[1] !== 'D') unrecorded.push(path)
  }
  return {
    nested,
    conflicted,
    unrecorded: { paths: unrecorded.slice(0, UNRECORDED_SAMPLE_MAX), total: unrecorded.length, more: status.lossy },
  }
}

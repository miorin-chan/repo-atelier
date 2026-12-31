/** Review and execute a single local history operation in the selected workspace. */
import { badRequest, SharedChangeError, VcsError } from '../core/errors.js'
import { recordedDescription } from '../core/change.js'
import type { RevisionImpact, RevisionQuery, RevisionResult, RevisionWrite } from '../core/revision.js'
import { gitIndexDirty } from './jj-colocated.js'
import { currentJjOperation } from './jj-operations.js'
import { readState, staleChange, uncertain } from './jj-state.js'
import { jjFilePattern, type JujutsuRunner } from './jujutsu.js'
import { readAt, recordOf, records, unavailable } from './jujutsu-inspect.js'
import {
  commitId, independent, inspectRevision, readPoints, splitFiles, VISIBLE, type GraphPoint, type RevisionInspection,
} from './jujutsu-revision-impact.js'
import type { WorktreeChange } from './worktree-ops.js'

export async function readRevisionImpact(runner: JujutsuRunner, root: string, input: RevisionQuery, signal: AbortSignal, context?: string): Promise<RevisionImpact> {
  return (await inspectRevision(runner, root, signal, input, context)).impact
}

function difference(range: string, op: string) {
  const previous = `at_operation(${op}, ${range})`
  return `((${range} ~ ${previous}) | (${previous} ~ ${range}))`
}

// The source revset runs *after* jj's implicit snapshot and Git import. Put
// every assertion in the same argument so a failed one cannot select a subset.
function checkedSource({ view, range, revisions, impact }: RevisionInspection, input: RevisionWrite) {
  const required = [commitId(input.target), ...(input.destination ? [commitId(input.destination)] : [])]
  const invalid = [`((${required.join(' | ')}) ~ ${VISIBLE})`, `(${commitId(input.head)} ~ @)`]
  if (!independent(input)) {
    invalid.push(difference(range, view.op), `((${range} | @::) & (working_copies() ~ @))`, `(${range} & tags())`)
    // A new name on the same SHA is invisible to a graph comparison. Check
    // both directions: no undisclosed bookmark and no changed known target.
    const names: string[] = []
    for (const { sha, bookmarks } of revisions.values()) {
      for (const name of bookmarks) {
        const exact = `exact:${JSON.stringify(name)}`
        names.push(exact)
        invalid.push(`(${commitId(sha)} ~ exactly(bookmarks(${exact}), 1))`)
      }
    }
    invalid.push(`(${range} & bookmarks(${names.length ? `~(${names.join(' | ')})` : ''}))`)
    if ((input.action === 'insertBefore' || input.action === 'insertAfter') && !impact.mayAbandon
      && view.headEmpty && !view.headSubject && !view.discardable) {
      invalid.push('((@ & visible_heads() & description(exact:"")) ~ (bookmarks() | remote_bookmarks() | tags() | remote_tags()))')
    }
  }
  return `${commitId(input.target)} | exactly(${invalid.join(' | ')}, 0)`
}

function command(before: RevisionInspection, input: RevisionWrite): string[] {
  const source = checkedSource(before, input)
  switch (input.action) {
    case 'duplicate': return ['duplicate', source]
    case 'revert': return ['revert', '-r', source, '-o', commitId(input.head)]
    case 'insertBefore': return ['new', '-B', source]
    case 'insertAfter': return ['new', '-A', source]
    case 'abandon': return ['abandon', ...(input.retainBookmarks ? ['--retain-bookmarks'] : []), source]
    case 'rebase': return ['rebase', input.descendants ? '-s' : '-r', source, '-o', commitId(input.destination), '--keep-divergent']
    case 'squash': return ['squash', '--from', source, '--into', commitId(input.destination), `--message=${input.description}`]
    case 'split': {
      const paths = new Set(before.impact.files)
      if (input.files.length >= paths.size || !input.files.every(path => paths.has(path))) {
        throw badRequest('Select some, but not all, of the changed files.')
      }
      return ['split', '-r', source, `--message=${input.description}`, '--', ...input.files.map(jjFilePattern)]
    }
  }
}

function one(points: GraphPoint[]) {
  if (points.length !== 1) throw unavailable()
  return points[0]!
}

function sameParents(point: GraphPoint, parents: string[]) {
  if (point.parents.length !== parents.length || point.parents.some((id, i) => id !== parents[i])) throw unavailable()
}

/** New commits get different ids on every run. Follow rewrites by change id
 * within the operation's delta only, and new changes by their graph position. */
function outcome(before: RevisionInspection, input: RevisionWrite, after: RevisionInspection['view'],
  removed: Set<string>, added: GraphPoint[]): RevisionResult {
  const { action, target } = input
  const { source, destination, mayAbandon } = before.impact
  const { head, changeId } = after.impact
  const oldChanges = new Set<string>()
  for (const sha of removed) {
    const old = before.revisions.get(sha)
    if (old) oldChanges.add(old.changeId)
    else if (!mayAbandon || sha !== input.head) throw unavailable()
  }
  if (added.some(row => row.ambiguous || row.immutable)) throw unavailable()
  const fresh = added.filter(row => !oldChanges.has(row.changeId))
  const rewritten = (id: string) => one(added.filter(row => row.changeId === id))
  const mapped = (id: string) => {
    if (!removed.has(id)) return id
    const prior = before.revisions.get(id)
    if (!prior) throw unavailable()
    return rewritten(prior.changeId).sha
  }
  for (const [id, old] of before.revisions) {
    if (!removed.has(id) || (mayAbandon && id === input.head)
      || (id === target && (action === 'squash' || action === 'abandon'))) continue
    rewritten(old.changeId)
  }
  let focus: { sha: string; changeId: string }
  let remainder: string | undefined
  switch (action) {
    case 'duplicate':
    case 'revert': {
      if (head !== input.head || removed.size) throw unavailable()
      const copy = one(fresh)
      if (copy.changeId === source.changeId) throw unavailable()
      sameParents(copy, action === 'duplicate' ? source.parents : [input.head])
      focus = copy
      break
    }
    case 'insertBefore':
    case 'insertAfter': {
      const inserted = one(fresh)
      if (head !== inserted.sha || !inserted.empty) throw unavailable()
      sameParents(inserted, action === 'insertBefore' ? source.parents : [target])
      if (action === 'insertBefore' && !(mayAbandon && input.head === target)) sameParents(rewritten(source.changeId), [head])
      focus = inserted
      break
    }
    case 'abandon':
    case 'squash':
      if (!removed.has(target) || added.some(row => row.changeId === source.changeId)) throw unavailable()
      if (target === input.head) {
        const replacement = one(fresh)
        if (replacement.sha !== head || !after.headEmpty) throw unavailable()
        sameParents(replacement, source.parents.map(mapped))
      } else if (head !== mapped(input.head) || fresh.length) throw unavailable()
      if (input.action === 'squash') {
        if (!destination) throw unavailable()
        const combined = rewritten(destination.changeId)
        if (combined.description !== recordedDescription(input.description)) throw unavailable()
        focus = combined
      } else focus = { sha: head, changeId }
      break
    case 'rebase': {
      const moved = rewritten(source.changeId)
      if (head !== mapped(input.head) || fresh.length) throw unavailable()
      sameParents(moved, [mapped(input.destination)])
      focus = moved
      break
    }
    case 'split': {
      const selected = rewritten(source.changeId)
      const remaining = one(fresh)
      sameParents(selected, source.parents)
      sameParents(remaining, [selected.sha])
      if (selected.empty || remaining.empty || remaining.description !== source.description
        || selected.description !== recordedDescription(input.description)
        || head !== (input.head === target ? remaining.sha : mapped(input.head))) throw unavailable()
      remainder = remaining.sha
      focus = selected
      break
    }
  }
  return { action, target, head, changeId, focus: focus.sha, focusChangeId: focus.changeId,
    ...(remainder && { remainder }), conflicts: added.filter(row => row.conflict).map(row => row.sha) }
}

// Bookmarks on a consumed source move to its original parent, even when
// squashing into an unrelated line. On split they follow the second part.
async function verifyBookmarks(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string,
  before: RevisionInspection, input: RevisionWrite, added: GraphPoint[], result: RevisionResult) {
  const expected = new Map<string, string | null>()
  const rewritten = new Map(added.map(row => [row.changeId, row.sha]))
  for (const row of before.revisions.values()) {
    if (!row.bookmarks.length) continue
    let sha: string | null = rewritten.get(row.changeId) ?? row.sha
    if (row.sha === input.target) {
      if (input.action === 'split') sha = result.remainder!
      if (input.action === 'abandon' && !input.retainBookmarks) sha = null
      if (input.action === 'squash' || input.retainBookmarks) {
        const parent = row.parents[0]!
        const previous = before.revisions.get(parent)
        sha = previous ? rewritten.get(previous.changeId) ?? parent : parent
      }
    }
    for (const name of row.bookmarks) expected.set(name, sha)
  }
  if (!expected.size) return
  const template = 'if(!remote && present, json({"name"=>name,"id"=>if(normal_target,normal_target.commit_id(),"conflict")}) ++ "\\n")'
  const list = await readAt(runner, root, signal, op, ['bookmark', 'list', '-T', template, '--', ...[...expected.keys()].map(name => `exact:${name}`)])
  for (const { name, id } of records(list)) {
    if (typeof name !== 'string' || typeof id !== 'string' || expected.get(name) !== id) throw unavailable()
    expected.delete(name)
  }
  if ([...expected.values()].some(id => id !== null)) throw unavailable()
}

async function verify(runner: JujutsuRunner, root: string, signal: AbortSignal, before: RevisionInspection,
  input: RevisionWrite, operation: string) {
  const { view, roots } = before
  const info = recordOf(await readAt(runner, root, signal, operation, ['op', 'log', '-G', '-n', '1', '-T', 'json(self)']))
  if (typeof info.id !== 'string' || !info.id.startsWith(operation) || !/^[a-f0-9]{128}$/u.test(info.id)
    || info.is_snapshot !== false || info.workspace_name !== input.workspace) throw unavailable()
  if (!Array.isArray(info.parents) || info.parents.length !== 1 || info.parents[0] !== view.op) throw staleChange()
  const after = await readState(runner, root, signal, info.id)
  if (after.heads.size !== view.heads.size || after.impact.workspace !== input.workspace || after.impact.immutable) throw unavailable()
  const delta = difference('::(immutable_heads() | root())', view.op)
  for (const [name, path] of roots) {
    const current = name === input.workspace
    if (!current && after.heads.get(name) !== view.heads.get(name)) throw new SharedChangeError([name])
    const changed = await readAt(runner, path, signal, after.op, ['log', '-G', '-n', '1', '-r', current ? delta : `${delta} & ::@`, '-T', 'commit_id'])
    if (changed) throw current ? unavailable() : new SharedChangeError([name])
  }
  const previous = `at_operation(${view.op}, ${VISIBLE})`
  const gone = await readAt(runner, root, signal, after.op, ['log', '-G', '-r', `${previous} ~ ${VISIBLE}`, '-T', 'commit_id ++ "\\n"'])
  const added = [...(await readPoints(runner, root, signal, after.op, `${VISIBLE} ~ ${previous}`)).values()]
  const result = outcome(before, input, after, new Set(gone ? gone.split('\n') : []), added)
  await verifyBookmarks(runner, root, signal, after.op, before, input, added, result)
  if (input.action === 'split') {
    const selected = await splitFiles(runner, root, signal, after.op, result.focus)
    if (JSON.stringify(selected) !== JSON.stringify([...input.files].sort())) throw unavailable()
  }
  return result
}

export async function runRevision(runner: JujutsuRunner, root: string, input: RevisionWrite, signal: AbortSignal, changed: WorktreeChange, context?: string) {
  const before = await inspectRevision(runner, root, signal, input, context)
  const { guard, impact, view } = before
  if (impact.workspace !== input.workspace) throw staleChange()
  if (impact.blocked === 'gitIndex') throw gitIndexDirty()
  if (impact.blocked === 'shared') throw new SharedChangeError(impact.affectedWorkspaces)
  if (impact.blocked === 'unknown' || impact.blocked === 'immutable' || impact.blocked === 'conflict') throw unavailable()
  if (impact.fingerprint !== input.fingerprint) throw staleChange()
  if (impact.blocked) throw badRequest('This revision cannot be used with the selected options.')
  const args = command(before, input)
  const latest = () => currentJjOperation(runner, root, signal)
  await guard?.reviewDisk()
  const candidate = await runner.run(['--ignore-working-copy', `--at-op=${view.op}`, '--no-integrate-operation', ...args], { cwd: root, signal })
  const prefix = /Operation left uncommitted because --no-integrate-operation was requested: ([a-f0-9]{12,128})\s*$/u.exec(candidate.stderr)?.[1]
  if (await latest() !== view.op) throw staleChange()
  if (candidate.exitCode !== 0 || candidate.lossy || !prefix) throw new VcsError('worktree-failed', 'Could not prepare the revision operation.')
  const preview = await verify(runner, root, signal, before, input, prefix)

  // Re-run the constrained command. If checkout or export is necessary, take
  // the final snapshot and recheck its result immediately before dispatch.
  const config = guard ? ['--config', 'snapshot.auto-update-stale=false'] : ['--ignore-working-copy']
  if (guard) {
    await guard.snapshot(changed)
  } else {
    if (preview.head !== input.head) throw unavailable()
    await changed.recheck?.()
    if (await latest() !== view.op) throw staleChange()
  }
  changed()
  const result = await runner.run(['--at-op=@', ...config, ...args], { cwd: root, signal }).catch(() => { throw uncertain() })
  const op = await latest().catch(() => { throw uncertain() })
  if (result.lossy) throw uncertain()
  if (result.exitCode !== 0) {
    if (op !== view.op) throw guard?.colocated ? uncertain() : staleChange()
    await guard?.verify(op)
    throw new VcsError('worktree-failed', 'Jujutsu could not complete this revision operation.')
  }
  try {
    const verified = await verify(runner, root, signal, before, input, op)
    if (guard) await guard.verify(op)
    else if (await latest() !== op) throw uncertain()
    return verified
  } catch { throw uncertain() }
}

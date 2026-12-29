import { createHash } from 'node:crypto'
import { recordedDescription, type MergeReference } from '../core/change.js'
import { badRequest, SharedChangeError, VcsError } from '../core/errors.js'
import type { ChangeImpact, ChangeTargetImpact, ChangeTargetResult, ChangeWrite, NewChangeResult } from '../core/protocol.js'
import type { JujutsuRunner } from './jujutsu.js'
import { readAt, readProtection, recordOf, unavailable } from './jujutsu-inspect.js'
import { discoverJjWorkspaces } from './jujutsu-worktrees.js'
import { COMMIT_FILE_MAX } from './commit.js'
import { isFullSha, isRepositoryMetadataPath, sameRepoPath, validateRelPath } from './paths.js'

// One operation, including unselected workspaces and descendants outside the
// visible history. The normal picker intentionally drops inaccessible paths.
const WORKSPACE_IMPACT = [
  'json({"name" => name, "current" => current_workspace, "path" => root,',
  '"head" => target.commit_id(), "changeId" => target.change_id(),',
  '"conflict" => target.conflict(), "immutable" => target.immutable(),',
  '"empty" => current_workspace && target.empty(), "subject" => if(current_workspace, target.description().first_line(), ""),',
  '"discardable" => current_workspace && !target.description() && !target.bookmarks() && !target.tags()',
  '&& target.contained_in("visible_heads()") && target.empty(),',
  '"parents" => target.parents().map(|p| p.commit_id()),',
  '"related" => target.contained_in("@::")}) ++ "\\n"',
].join(' ')

export function staleChange(): VcsError {
  return new VcsError('worktree-stale', 'The working copy or selected revision changed. Refresh and review the new version.')
}

function currentOperation(runner: JujutsuRunner, root: string, signal: AbortSignal) {
  return readAt(runner, root, signal, '@', ['op', 'log', '-G', '-n', '1', '-T', 'id'])
}

export async function readState(runner: JujutsuRunner, root: string, signal: AbortSignal, pin: boolean | string) {
  // A target query also reads the graph. Pin both reads to one repository view.
  const op = typeof pin === 'string' ? pin : pin ? await currentOperation(runner, root, signal) : '@'
  if (pin && !/^[0-9a-f]{128}$/u.test(op)) throw unavailable()
  const data = await readAt(runner, root, signal, op, ['workspace', 'list', '-T', WORKSPACE_IMPACT])

  const heads = new Map<string, string>()
  const affectedWorkspaces: string[] = []
  let current: { impact: ChangeImpact, parents: string[], discardable: boolean, headEmpty: boolean, headSubject: string } | undefined
  for (const line of data.split('\n')) {
    const record = recordOf(line)
    const { name, head, changeId, conflict, immutable, related, path, parents, discardable, empty, subject } = record
    if (typeof name !== 'string' || !name || heads.has(name) || !isFullSha(head)
      || typeof record.current !== 'boolean' || typeof related !== 'boolean') throw unavailable()
    heads.set(name, head)
    if (!record.current) {
      if (related) affectedWorkspaces.push(name)
      continue
    }
    if (current || !related || typeof path !== 'string' || !sameRepoPath(root, path)
      || !Array.isArray(parents) || !parents.every(isFullSha) || typeof changeId !== 'string' || !/^[k-z]{32}$/u.test(changeId)
      || typeof empty !== 'boolean' || typeof subject !== 'string'
      || typeof conflict !== 'boolean' || typeof immutable !== 'boolean' || typeof discardable !== 'boolean') throw unavailable()
    current = { impact: { workspace: name, head, changeId, conflict, immutable, affectedWorkspaces }, parents, discardable,
      headEmpty: empty, headSubject: subject }
  }
  if (!current) throw unavailable()
  return { ...current, heads, op }
}

type State = Awaited<ReturnType<typeof readState>>

// Explicit commit ids extend all() to include hidden revisions. End the range
// at visible heads instead. Only the target needs more than a commit id.
async function readRange(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, revision: string) {
  const template = [
    `if(self.contained_in(${JSON.stringify(revision)}), json({"target" => commit_id, "targetChangeId" => change_id,`,
    '"descendant" => self.contained_in("@::"),',
    '"description" => description, "targetConflict" => conflict, "targetImmutable" => immutable}), commit_id) ++ "\\n"',
  ].join(' ')
  const data = await readAt(runner, root, signal, op, ['log', '-G', '-r', `(${revision})::visible_heads()`, '-T', template])
  if (!data) throw staleChange()
  const ids = new Set<string>()
  let detail: Pick<ChangeTargetImpact, 'target' | 'targetChangeId' | 'description' | 'targetConflict' | 'targetImmutable'> | undefined
  let descendant = false
  for (const line of data.split('\n')) {
    if (isFullSha(line)) {
      if (ids.has(line)) throw unavailable()
      ids.add(line)
      continue
    }
    const { target, targetChangeId, description, targetConflict, targetImmutable, descendant: follows } = recordOf(line)
    if (detail || !isFullSha(target) || ids.has(target) || typeof targetChangeId !== 'string' || !/^[k-z]{32}$/u.test(targetChangeId)
      || typeof follows !== 'boolean' || typeof description !== 'string' || typeof targetConflict !== 'boolean' || typeof targetImmutable !== 'boolean') throw unavailable()
    descendant = follows
    detail = { target, targetChangeId, description, targetConflict, targetImmutable }
    ids.add(target)
  }
  if (!detail) throw unavailable()
  return { detail, ids, descendant }
}

async function inspectTarget(runner: JujutsuRunner, root: string, signal: AbortSignal, state: State, target: string): Promise<ChangeTargetImpact> {
  const { detail, ids, descendant } = await readRange(runner, root, signal, state.op, `present(commit_id("${target}"))`)
  if (detail.target !== target) throw staleChange()
  const rewriteWorkspaces = [...state.heads].filter(([name, id]) => name !== state.impact.workspace && ids.has(id))
    .map(([name]) => name).sort()
  const relation: ChangeTargetImpact['relation'] = target === state.impact.head ? 'same'
    : ids.has(state.impact.head) ? 'ancestor' : descendant ? 'descendant' : 'unrelated'
  // An unchanged checkout can still become immutable when a merge appears.
  // Retain inaccessible workspaces and policies that depend on graph changes.
  const unchecked = new Set(state.heads.keys())
  for await (const tree of discoverJjWorkspaces(runner.ctx, runner, root, signal, { operation: state.op })) {
    if (!tree.name || !tree.head || state.heads.get(tree.name) !== tree.head) throw unavailable()
    if (await readProtection(runner, tree.path, signal, state.op) !== undefined) unchecked.delete(tree.name)
  }
  const impact = { ...state.impact, ...detail, descendants: ids.size - 1, rewriteWorkspaces, relation,
    ...(unchecked.size && { uncertainWorkspaces: [...unchecked].sort() }),
    headEmpty: state.headEmpty, headMerge: state.parents.length > 1, headSubject: state.headSubject,
    mayAbandon: state.discardable && !state.impact.immutable && relation !== 'same' && !state.impact.affectedWorkspaces.length }
  // Unrelated operations don't invalidate an open form. Replacing one descendant
  // with another at the same count must invalidate it.
  const fingerprint = createHash('sha256').update(JSON.stringify([impact, [...ids].sort()])).digest('hex')
  return { ...impact, fingerprint }
}

export async function readChangeImpact(
  runner: JujutsuRunner, root: string, expected: string, signal: AbortSignal, target?: string,
): Promise<ChangeImpact | ChangeTargetImpact> {
  const state = await readState(runner, root, signal, target !== undefined)
  if (state.impact.head !== expected) throw staleChange()
  return target === undefined ? state.impact : inspectTarget(runner, root, signal, state, target)
}

export function uncertain(): VcsError {
  return new VcsError('worktree-partial', 'Could not verify the result. Check history before trying again.')
}

// Conflicts belong to the tree. A new merge can have an empty diff against
// its automatically merged parents while still containing conflicted files.
// Path discovery is optional: never turn a verified write into a failed one.
export async function readConflictFiles(runner: JujutsuRunner, root: string, signal: AbortSignal, head: string, op = '@') {
  try {
    const json = await readAt(runner, root, signal, op, ['log', '-G', '-r', `commit_id("${head}")`,
      '-T', 'json(self.conflicted_files().map(|entry| entry.path()))'])
    const files: unknown = JSON.parse(json)
    if (Array.isArray(files) && files.length > 0 && files.length <= COMMIT_FILE_MAX
      && files.every((path): path is string => typeof path === 'string' && validateRelPath(path) === path && !isRepositoryMetadataPath(path))
      && new Set(files).size === files.length) return { conflictFiles: files }
  } catch (error) {
    if (signal.aborted) throw error
  }
  return {}
}

async function matchesReference(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, ref: MergeReference, target: string) {
  const template = 'if(!remote && present, if(normal_target, normal_target.commit_id(), "conflict"))'
  const id = await readAt(runner, root, signal, op, [ref.kind, 'list', '-T', template, '--', `exact:${ref.name}`])
  return id === target
}

// jj evaluates revisions *after* snapshotting. The root of the confirmed @
// reaches every visible revision if @ still matches, and none if it changed.
function guardedTarget(before: State, op: ChangeWrite) {
  const current = `@ & commit_id("${before.impact.head}")`
  if (op.target === undefined) return current
  const selected = `commit_id("${op.target}")`
  const ref = op.action === 'merge' ? op.reference : undefined
  const named = ref ? ` & exactly(${ref.kind}s(exact:${JSON.stringify(ref.name)}), 1)` : ''
  let guard = `exactly(${selected}${named} & ::visible_heads() & (root() & ::(${current}))::, 1)`
  // Losing the last name at execution could silently discard an empty merge
  // the user expected to keep. Only guard actions that can leave it behind.
  if ((op.action === 'edit' || op.action === 'new') && op.target !== before.impact.head
    && before.headEmpty && !before.headSubject && (!before.discardable || before.impact.immutable)) {
    guard += ' | exactly((@ & visible_heads() & empty() & description(exact:""))'
      + ' ~ (bookmarks() | remote_bookmarks() | tags() | remote_tags() | ::(immutable_heads() | root())), 0)'
  }
  if (op.action === 'new') return guard
  const range = `(${selected}::visible_heads())`
  const previous = `at_operation(${before.op}, ${range})`
  const changed = `(${range} ~ ${previous}) | (${previous} ~ ${range})`
  // The other parent of a merge can itself be a workspace checkout. Editing
  // or describing it would expose that workspace to a subsequent rewrite.
  const unsafe = op.action === 'merge' ? '@::' : `(${range} | @::)`
  return `${guard} | exactly(${changed} | (${unsafe} & (working_copies() ~ @)), 0)`
}

export async function runChange(
  runner: JujutsuRunner, root: string, expected: string, workspace: string, op: ChangeWrite, signal: AbortSignal, changed: () => void,
): Promise<NewChangeResult | ChangeTargetResult> {
  const before = await readState(runner, root, signal, op.target !== undefined)
  if (before.impact.head !== expected || before.impact.workspace !== workspace) throw staleChange()
  if (before.impact.affectedWorkspaces.length) throw new SharedChangeError(before.impact.affectedWorkspaces)

  const target = op.target === undefined ? undefined : await inspectTarget(runner, root, signal, before, op.target)
  if ((op.action === 'edit' || op.action === 'merge') && op.target === expected) throw badRequest('Choose a different revision.')
  if (op.action === 'merge' && (/^0+$/u.test(op.target) || /^0+$/u.test(expected))) throw badRequest('Select two non-root parents.')
  if ((op.action === 'edit' || op.action === 'merge') && target?.uncertainWorkspaces?.length) throw unavailable()
  if ((op.action === 'describe' || op.action === 'edit') && target) {
    if (target.rewriteWorkspaces.length) throw new SharedChangeError(target.rewriteWorkspaces)
    if (target.targetImmutable) throw new VcsError('worktree-protected', 'This revision is immutable.')
  }
  if (op.target !== undefined && target?.fingerprint !== op.fingerprint) throw staleChange()
  const reference = op.action === 'merge' ? op.reference : undefined
  if (reference && target && !await matchesReference(runner, root, signal, before.op, reference, target.target)) throw staleChange()
  const revision = guardedTarget(before, op)
  const description = op.action === 'describe' ? recordedDescription(op.description) : undefined
  if (target && description === recordedDescription(target.description)) throw badRequest('The description has not changed.')
  const args = op.action === 'merge' ? ['new', `exactly(@ & commit_id("${expected}"), 1)`, revision]
    : op.action === 'describe' ? ['describe', '--stdin', revision] : [op.action, revision]
  if (op.action === 'edit' || op.action === 'merge') {
    // Record pending files on the original change before attempting a switch.
    // Never let auto-update-stale silently repair a different checkout here.
    if (await currentOperation(runner, root, signal) !== before.op) throw staleChange()
    const config = ['--config', 'snapshot.auto-update-stale=false']
    changed()
    const snapshot = await runner.run([...config, 'log', '-G', '-r', '@', '-T', 'commit_id'], { cwd: root, signal })
      .catch(() => { throw uncertain() })
    if (snapshot.exitCode !== 0 || snapshot.lossy || snapshot.stdout !== expected
      || await currentOperation(runner, root, signal) !== before.op) throw staleChange()
    args.unshift(...config)
  }
  changed()
  const result = await runner.run(args, { cwd: root, signal, ...(op.action === 'describe' ? { stdin: op.description } : {}) })
    .catch(() => { throw uncertain() })
  const after = await readState(runner, root, signal, op.action !== 'new' || (target !== undefined && result.exitCode !== 0))
    .catch(() => { throw uncertain() })
  const { head, changeId, conflict } = after.impact
  if (after.impact.workspace !== workspace || after.heads.size !== before.heads.size) throw uncertain()
  for (const [name, id] of before.heads) {
    if (name !== workspace && after.heads.get(name) !== id) throw uncertain()
  }
  if (result.exitCode !== 0) {
    if (changeId !== before.impact.changeId) throw uncertain()
    if (head !== expected) throw staleChange()
    // A changed side branch can invalidate the revset without moving @.
    if (target && before.op !== after.op) {
      const latest = await inspectTarget(runner, root, signal, after, target.target)
      if (latest.fingerprint !== target.fingerprint) throw staleChange()
      if (reference && !await matchesReference(runner, root, signal, after.op, reference, target.target)) throw staleChange()
    }
    throw new VcsError('worktree-failed', 'Jujutsu could not complete the change operation.')
  }
  const resultHead = { head, changeId, conflict }
  if (op.action === 'new') {
    if (changeId === before.impact.changeId || after.parents.length !== 1 || after.parents[0] !== (op.target ?? expected)) throw uncertain()
    return target ? { ...resultHead, target: target.target, targetChangeId: target.targetChangeId, descendants: target.descendants } : resultHead
  }
  if (!target) throw uncertain()
  if (op.action === 'edit' || op.action === 'merge') {
    const { parents } = after
    if (op.action === 'edit') {
      if (head !== target.target || changeId !== target.targetChangeId || conflict !== target.targetConflict
        || after.impact.immutable || !parents.length || after.impact.affectedWorkspaces.length) throw uncertain()
    } else {
      if (head === expected || head === target.target || changeId === before.impact.changeId || changeId === target.targetChangeId
        || parents.length !== 2 || parents[0] !== expected || parents[1] !== target.target) throw uncertain()
      if (reference && !await matchesReference(runner, root, signal, after.op, reference, target.target).catch(() => false)) throw uncertain()
    }
    return { ...resultHead, target: target.target, targetChangeId: target.targetChangeId, descendants: target.descendants, parents,
      ...conflict && await readConflictFiles(runner, root, signal, head) }
  }
  if (changeId !== before.impact.changeId) throw uncertain()
  // A divergent change may have several visible revisions. Follow only the new
  // one, excluding every version that already existed at confirmation time.
  const change = `change_id("${target.targetChangeId}")`
  const rewritten = `(${change} & visible()) ~ at_operation(${before.op}, ${change})`
  const { detail, ids } = await readRange(runner, root, signal, after.op, rewritten).catch(() => { throw uncertain() })
  if (detail.targetChangeId !== target.targetChangeId || detail.description !== description || ids.size !== target.descendants + 1
    || (expected === target.target && detail.target !== head)) throw uncertain()
  return { ...resultHead, target: detail.target, targetChangeId: detail.targetChangeId, descendants: target.descendants }
}

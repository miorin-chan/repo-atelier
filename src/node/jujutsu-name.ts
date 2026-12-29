import { createHash } from 'node:crypto'
import { badRequest, SharedChangeError, VcsError } from '../core/errors.js'
import type { NameCandidate, NameImpact, NameQuery, NameResult, NameWrite } from '../core/protocol.js'
import type { JujutsuRunner } from './jujutsu.js'
import { readAt, readState, recordOf, staleChange, unavailable, uncertain } from './jujutsu-change.js'
import { discoverJjWorkspaces } from './jujutsu-worktrees.js'
import { isFullSha, sameRepoPath } from './paths.js'

// Names double as exact patterns on move. Keep all option, revset and pattern
// syntax out of the input, including control characters and ambiguous paths.
function validName(name: string): boolean {
  return Buffer.byteLength(name) <= 255 && /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}._+/-]*$/u.test(name)
    && !name.includes('..') && name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
    && name !== 'HEAD'
}

function records(data: string) {
  return data ? data.split('\n').map(recordOf) : []
}

function changeIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^[k-z]{32}$/u.test(value)
}

type View = Awaited<ReturnType<typeof readState>>

async function readNames(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, input: NameQuery) {
  const revision = `commit_id("${input.target}")`
  const template = [
    'if(!remote && present, if(normal_target, json({"name" => name, "commit" => normal_target.commit_id(),',
    '"changeId" => normal_target.change_id(), "subject" => normal_target.description().first_line(),',
    `"ancestor" => normal_target.contained_in(${JSON.stringify(`::${revision} ~ ${revision}`)})}),`,
    'json({"name" => name, "conflict" => conflict, "ids" => added_targets.filter(|c| c).map(|c| c.commit_id())}))) ++ "\\n"',
  ].join(' ')
  const kind = input.action === 'tag' ? 'tag' : 'bookmark'
  const query = input.action === 'advance' || !validName(input.name) ? [] : ['--', `exact:${input.name}`]
  const data = await readAt(runner, root, signal, op, [kind, 'list', '-T', template, ...query])
  const candidates: NameCandidate[] = []
  const existing: string[] = []
  let conflict = false
  for (const line of data.split('\n')) {
    if (!line) continue // synchronized remote or pending deletion
    const item = recordOf(line)
    const { name, commit, changeId, subject, ancestor } = item
    if (typeof name !== 'string') throw unavailable()
    if (item.conflict === true) {
      if (name === input.name) {
        if (!Array.isArray(item.ids) || !item.ids.every(isFullSha)) throw unavailable()
        conflict = true
        existing.push(...item.ids)
      }
      continue
    }
    if (!isFullSha(commit) || !changeIdentity(changeId) || typeof subject !== 'string' || typeof ancestor !== 'boolean') throw unavailable()
    if (name === input.name) existing.push(commit)
    if (input.action === 'advance' && ancestor && validName(name)) candidates.push({ name, commit, changeId, subject })
  }
  return { candidates, existing, conflict }
}

// For unions of positive selectors, a strict advance preserves every old
// protected ancestor. The only possible additions are the target's mutable
// ancestors. Reject expressions (e.g. latest, difference, custom aliases)
// where adding a name could instead remove protection or affect another line.
function protects(data: string, effective: string, input: NameQuery): boolean | undefined {
  const aliases = recordOf(effective)
  let expression: string | undefined
  for (const { name, value, source } of records(data)) {
    if (typeof name !== 'string' || typeof value !== 'string' || typeof source !== 'string') return undefined
    const key = name.slice('revset-aliases.'.length).replace(/^"|"$/gu, '')
    if (aliases[key] !== value) return undefined
    delete aliases[key]
    if (name === 'revset-aliases."immutable_heads()"') expression = value
    else if (source !== 'default' && /^revset-aliases\."?\s*(?:trunk|builtin_immutable_heads|bookmarks|tags|root|none|visible_heads|commit_id|exactly|working_copies|present|immutable_heads|at_operation|remote_bookmarks|untracked_remote_bookmarks|untracked_remote_tags|latest)\s*\(/u.test(name)) return undefined
  }
  if (!expression || Object.keys(aliases).length) return undefined
  let matches = false
  for (const term of expression.split('|').map(item => item.trim())) {
    if (/^(?:root|none|trunk|untracked_remote_bookmarks|untracked_remote_tags)\(\)$/u.test(term)) continue
    if (term === 'builtin_immutable_heads()') {
      matches ||= input.action === 'tag'
      continue
    }
    const selector = /^(tags|bookmarks)\(\s*(?:(?:(exact|glob):)?"([\p{L}\p{N}._+/*-]+)")?\s*\)$/u.exec(term)
    if (!selector) return undefined
    const pattern = selector[3]
    if ((selector[1] === 'tags') !== (input.action === 'tag')) continue
    if (!pattern) matches = true
    else if (selector[2] !== 'exact' && pattern.endsWith('*') && pattern.indexOf('*') === pattern.length - 1) {
      matches ||= input.name.startsWith(pattern.slice(0, -1))
    } else if (pattern.includes('*')) return undefined
    else matches ||= pattern === input.name
  }
  return matches
}

function additions(target: string): string {
  return `(::commit_id("${target}") ~ ::(immutable_heads() | root()))`
}

async function protection(runner: JujutsuRunner, root: string, signal: AbortSignal, view: View, input: NameQuery) {
  const { op, impact, heads } = view
  const selected = new Set(input.selected)
  const affectedWorkspaces: string[] = []
  const roots = new Map<string, string>()
  const protectedCommits: string[] = []
  let unknown = impact.immutable
  let guardsHistory = false
  // A workspace can override the repository policy. Only run commands in
  // canonical, registered roots verified to share this store and operation.
  for await (const tree of discoverJjWorkspaces(runner.ctx, runner, root, signal, { operation: op })) {
    if (!tree.name || !tree.head || heads.get(tree.name) !== tree.head || roots.has(tree.name)) throw unavailable()
    selected.delete(tree.path)
    // Conditional configuration may give `log` a different policy from
    // `config list`. Refuse a mismatch or aliases shadowing our read templates.
    const templates = await readAt(runner, tree.path, signal, op, ['config', 'list', 'template-aliases', '-T', 'self.name() ++ "\\n"'])
    const overrides = /^template-aliases\."?\s*(?:json|if|config|self|name|remote|target|change_id|commit_id|added_targets|normal_target|conflict|current_workspace|present|description|root|empty|id)\b/mu
    const config = await readAt(runner, tree.path, signal, op, ['config', 'list', '--include-defaults', 'revset-aliases', '-T', 'json(self) ++ "\\n"'])
    const effective = await readAt(runner, tree.path, signal, op, ['log', '-G', '-r', '@', '-T', 'json(config("revset-aliases"))'])
    const match = overrides.test(templates) ? undefined : protects(config, effective, input)
    roots.set(tree.name, tree.path)
    if (match === undefined) unknown = true
    if (!match) continue
    const current = tree.name === impact.workspace
    const delta = additions(input.target)
    const ids = await readAt(runner, tree.path, signal, op, ['log', '-G', '-r', current ? delta : `${delta} & ::@`, '-T', 'commit_id ++ "\\n"'])
    if (!ids) continue
    const changed = ids.split('\n')
    if (!changed.every(isFullSha)) throw unavailable()
    if (current) {
      protectedCommits.push(...changed)
      guardsHistory = true
    } else affectedWorkspaces.push(tree.name)
  }
  if (selected.size) throw new VcsError('not-a-repo', 'The selected workspace is no longer registered.')
  if (roots.size !== heads.size) unknown = true
  // Even if a sibling has different rules, the session's policy can change
  // its working-copy commit or shared ancestors in the session view.
  if (guardsHistory) {
    const template = `if(!current_workspace && target.contained_in(${JSON.stringify(`${additions(input.target)}::`)}), json({"name" => name}) ++ "\\n")`
    const hits = await readAt(runner, root, signal, op, ['workspace', 'list', '-T', template])
    for (const { name } of records(hits)) {
      if (typeof name !== 'string' || !heads.has(name)) throw unavailable()
      if (!affectedWorkspaces.includes(name)) affectedWorkspaces.push(name)
    }
  }
  const movesHead = protectedCommits.includes(impact.head)
  const single = input.selected.length === 1 && sameRepoPath(input.selected[0]!, root)
  const blocked = affectedWorkspaces.length ? 'shared' : unknown ? 'unknown' : movesHead && !single ? 'single' : null
  return { roots, protectedCommits: protectedCommits.sort(), affectedWorkspaces: affectedWorkspaces.sort(), movesHead, blocked } as const
}

async function inspect(runner: JujutsuRunner, root: string, input: NameQuery, signal: AbortSignal) {
  const view = await readState(runner, root, signal, true)
  const { head, changeId, workspace, conflict } = view.impact
  const { action, target, name, selected } = input
  const template = 'json({"target" => commit_id, "id" => change_id, "subject" => description.first_line(), "empty" => empty, "conflict" => conflict})'
  const row = await readAt(runner, root, signal, view.op, ['log', '-G', '-r', `present(commit_id("${target}")) & ::visible_heads()`, '-T', template])
  if (!row) throw staleChange()
  const record = recordOf(row)
  const { id: targetChangeId, subject, empty: targetEmpty, conflict: targetConflict } = record
  if (record.target !== target || !changeIdentity(targetChangeId) || typeof subject !== 'string'
    || typeof targetEmpty !== 'boolean' || typeof targetConflict !== 'boolean') throw unavailable()
  const refs = await readNames(runner, root, signal, view.op, input)
  const { candidates, existing } = refs
  const source = candidates.find(item => item.name === name)
  const reason = !name ? 'missing' : !validName(name) ? 'invalid' : action === 'advance'
    ? (!source || refs.conflict || existing.length !== 1 ? 'ineligible' : null) : refs.conflict || existing.length ? 'duplicate' : null
  const { roots, ...policy } = await protection(runner, root, signal, view, input)
  const blocked: NameImpact['blocked'] = reason ?? policy.blocked
  const summary = { head, changeId, workspace, conflict, target, targetChangeId, subject, targetEmpty, targetConflict, ...policy, blocked }
  const fingerprint = createHash('sha256').update(JSON.stringify([action, name, selected, source, summary])).digest('hex')
  const impact: NameImpact = { ...summary, candidates, existing, fingerprint }
  return { view, impact, source, roots }
}

export async function readNameImpact(runner: JujutsuRunner, root: string, input: NameQuery, signal: AbortSignal): Promise<NameImpact> {
  return (await inspect(runner, root, input, signal)).impact
}

// Inspect the detached operation with jj itself. In particular, working_copies()
// is a set of commits and cannot distinguish two workspaces sharing one commit.
async function verifyCandidate(runner: JujutsuRunner, root: string, signal: AbortSignal,
  before: Awaited<ReturnType<typeof inspect>>, input: NameWrite, prefix: string) {
  const { view, impact, roots } = before
  const info = recordOf(await readAt(runner, root, signal, prefix, ['op', 'log', '-G', '-n', '1', '-T', 'json(self)']))
  if (typeof info.id !== 'string' || !info.id.startsWith(prefix) || !/^[0-9a-f]{128}$/u.test(info.id)
    || info.is_snapshot !== false || info.workspace_name !== impact.workspace) throw unavailable()
  if (!Array.isArray(info.parents) || info.parents.length !== 1 || info.parents[0] !== view.op) throw staleChange()
  const staged = await readState(runner, root, signal, info.id)
  const refs = await readNames(runner, root, signal, info.id, input)
  if (refs.conflict || refs.existing.length !== 1 || refs.existing[0] !== input.target || staged.impact.immutable
    || staged.impact.workspace !== impact.workspace || staged.heads.size !== view.heads.size) throw unavailable()
  if (impact.movesHead ? staged.parents.length !== 1 || staged.parents[0] !== impact.head || staged.impact.head === impact.head
    : staged.impact.head !== impact.head) throw unavailable()

  const immutable = '::(immutable_heads() | root())'
  const previous = `at_operation(${view.op}, ${immutable})`
  for (const [name, path] of roots) {
    const current = name === impact.workspace
    if (!current && staged.heads.get(name) !== view.heads.get(name)) throw new SharedChangeError([name])
    // A protected name may only add the exact commits shown in the dialog.
    // No sibling may even lose permission to rewrite an ancestor of its @.
    const delta = current ? `(${immutable} ~ ${previous}) | exactly(${previous} ~ ${immutable}, 0)`
      : `((${immutable} ~ ${previous}) | (${previous} ~ ${immutable})) & ::@`
    const ids = await readAt(runner, path, signal, staged.op, ['log', '-G', '-r', delta, '-T', 'commit_id ++ "\\n"'])
    if (!current && ids) throw new SharedChangeError([name])
    if (current && ids.split('\n').sort().join('\n') !== impact.protectedCommits.join('\n')) throw staleChange()
  }
  return staged
}

export async function runName(runner: JujutsuRunner, root: string, input: NameWrite, signal: AbortSignal, changed: () => void): Promise<NameResult> {
  const { action, name, head, target, workspace } = input
  if (!validName(name)) throw badRequest('Choose a valid local name.')
  const before = await inspect(runner, root, input, signal)
  const { view, impact, source } = before
  if (workspace !== impact.workspace || head !== impact.head) throw staleChange()
  if (impact.blocked === 'shared') throw new SharedChangeError(impact.affectedWorkspaces)
  if (impact.blocked === 'single' || impact.blocked === 'unknown') throw unavailable()
  if (impact.blocked || input.fingerprint !== impact.fingerprint) throw staleChange()

  const revision = `exactly(commit_id("${target}") & ::visible_heads(), 1)`
  const args = action === 'advance' && source
    ? ['bookmark', 'move', '--from', `commit_id("${source.commit}")`, '--to', revision, '--', `exact:${name}`]
    : [action, action === 'tag' ? 'set' : 'create', '-r', revision, '--', name]
  // No live refs, imports, snapshots or checkouts until the candidate passes.
  const result = await runner.run(['--ignore-working-copy', '--no-integrate-operation', ...args], { cwd: root, signal })
  const prefix = /Operation left uncommitted because --no-integrate-operation was requested: ([a-f0-9]{12,128})\s*$/u.exec(result.stderr)?.[1]
  const latest = () => readAt(runner, root, signal, '@', ['op', 'log', '-G', '-n', '1', '-T', 'id'])
  if (result.exitCode !== 0 || !prefix) {
    if (await latest() !== view.op) throw staleChange()
    throw new VcsError('worktree-failed', 'Jujutsu could not prepare the local name.')
  }
  const staged = await verifyCandidate(runner, root, signal, before, input, prefix)
  if (impact.movesHead) {
    if (await latest() !== view.op) throw staleChange()
    // Only the session can move. Let jj snapshot this workspace normally,
    // leaving a late edit on its original change and retiring the candidate.
    changed()
    const snapshot = await runner.run(['log', '-G', '-r', '@', '-T', 'commit_id'], { cwd: root, signal })
    if (snapshot.exitCode !== 0 || snapshot.stdout.trim() !== head) throw staleChange()
  }
  if (await latest() !== view.op) throw staleChange()
  changed()
  const integrated = await runner.run(['--ignore-working-copy', 'op', 'integrate', staged.op], { cwd: root, signal })
    .catch(() => { throw uncertain() })
  if (integrated.exitCode !== 0) throw uncertain()
  const after = await readState(runner, root, signal, true).catch(() => { throw uncertain() })
  if (after.op !== staged.op || after.impact.workspace !== workspace || after.impact.head !== staged.impact.head || after.impact.immutable) throw uncertain()
  return { name, target, targetChangeId: impact.targetChangeId, workspace, head: after.impact.head,
    changeId: after.impact.changeId, conflict: after.impact.conflict }
}

import type { ExpectedCheckout } from '../core/protocol.js'
import type { BranchManagementRequest, MergeChoice, MergeOutcome, RefEntry, RefIdentity, RefKind, TagRequest, TagType } from '../core/refs.js'
import { ApiError, failureOf, type Api, type ApiFailure } from './api.js'
import { BRANCH_ACTION_META, BRANCH_BUSY_KEYS, branchActions, remoteBranchActions, type BranchMenuAction } from './branch.js'
import { branchOpMessage, commitOpMessage, shortSha, tagOpMessage } from './format.js'
import type { Translate } from './translate.js'

export type RefTarget = RefEntry | { kind: 'commit'; name: string; sha: string }
  | { kind: 'remote-tag'; name: string; remote: string; oid: string }

export type MergeAction = 'merge' | 'merge-remote' | 'pull-remote'
export type RefFormAction = 'push-to' | 'set-upstream' | 'create-local' | 'fast-forward' | 'create-tag'
  | 'rename-tag' | 'move-tag' | 'delete-tag' | 'push-tag' | 'fetch-tag' | 'delete-remote-tag'
  | 'delete' | MergeAction
export type RefAction = RefFormAction | BranchMenuAction | 'copy-name' | 'copy-id' | 'create-branch' | 'detach' | 'worktree'

/** Editing fields cannot renew a stale confirmation or undo a successful fetch. */
export function refConfirmationExpired(error: ApiFailure | null): boolean {
  return error?.fetched !== undefined || error?.code === 'ref-stale' || error?.code === 'checkout-stale'
    || error?.code === 'tag-missing' || error?.code === 'remote-branch-stale'
}

/** The dialog and progress line describe the same write, including a push-only retry. */
export function refBusyKey(action: string, retry: boolean): string {
  switch (action) {
    case 'create-tag': return retry ? 'tag.pushing' : 'commit.tagging'
    case 'push-tag': return 'tag.pushing'
    case 'delete-tag': case 'delete-remote-tag': return 'tag.deleting'
    case 'push-to': return 'branch.pushing'
    case 'create-local': return 'commit.creatingBranch'
    default: return BRANCH_BUSY_KEYS[action] ?? 'branch.working'
  }
}

export interface RefChoice<Action extends string = RefAction> {
  id: Action
  label: string
  disabled?: string
  danger?: boolean
}

export interface RefBrowserProps {
  api: Api
  repo: string
  t: Translate
  kind: RefKind
  initialName?: string
  initialSha?: string
  initialTags?: readonly { name: string; sha: string | null }[]
  readOnly?: boolean
  suspended?: boolean
  /** Open the menu for this exact name when entering from another view. */
  openMenu?: boolean
  busy: boolean
  choices: (target: RefTarget) => RefChoice[]
  onChoose: (action: RefAction, target: RefTarget) => void
  onLocate: (sha: string) => void
  onCancel: () => void
}

export type RefCommand =
  | { domain: 'branch'; request: BranchManagementRequest }
  | { domain: 'branch'; request: { action: 'delete'; branch: string; expectedTip: string; base: RefIdentity; force: boolean } }
  | { domain: 'branch'; request: { action: MergeAction; branch: string; expectedTip: string; strategy: MergeChoice; expected: ExpectedCheckout } }
  | { domain: 'tag'; request: TagRequest }
  | { domain: 'commit'; request: { action: 'merge'; sha: string; strategy: MergeChoice; expected: ExpectedCheckout }; publishTo?: never }
  | { domain: 'commit'; request: { action: 'tag'; sha: string; name: string; tagType: TagType; message?: string; source?: RefIdentity }; publishTo?: string }

export interface RefOperationProps {
  api: Api
  repo: string
  t: Translate
  action: RefFormAction
  target: RefTarget
  expected?: ExpectedCheckout
  busy: boolean
  blocked?: boolean
  error: ApiFailure | null
  /** Retry only publication after the local tag has been created. */
  created?: { name: string; oid: string; remote: string }
  onClearError: () => void
  onCancel: () => void
  onConfirm: (command: RefCommand) => void
}

/** Unlike a browser row, a history badge does not include a tag object or its annotation. */
export interface RefBadgeTarget {
  kind: RefKind
  name: string
  sha?: string | null
  current?: boolean
  remote?: string
  branch?: string
  checkout?: string | null
  upstream?: string | null
}

export type BrowseRefs = Pick<RefBrowserProps, 'kind' | 'initialName' | 'initialSha' | 'initialTags' | 'openMenu'>

export type RefDialog = { domain: 'refs'; repo: string } & (
  | { kind: 'browse'; options: BrowseRefs }
  | { kind: 'lookup'; target: RefBadgeTarget }
  | { kind: 'form'; action: RefFormAction; target: RefTarget; expected?: ExpectedCheckout; created?: RefOperationProps['created'] }
)

/** The badge and browser menus share labels, eligibility and target-specific actions. */
export function refChoices(
  target: RefTarget | RefBadgeTarget, currentBranch: string | null, worktree: boolean, t: Translate,
): RefChoice[] {
  if (target.kind === 'remote-tag') return [
    { id: 'fetch-tag', label: t('refForm.fetchTag') },
    { id: 'delete-remote-tag', label: t('refForm.deleteRemoteTag'), danger: true },
    { id: 'copy-name', label: t('refs.copyTag') },
    { id: 'copy-id', label: t('refs.copyObject') },
  ]
  if (target.kind === 'commit') return []
  const choices: RefChoice[] = []
  const tag = target.kind === 'tag'
  const remote = target.kind === 'remote'
  const notCommit = target.sha === null ? t('refs.nonCommit') : undefined
  if (target.kind === 'branch' || target.kind === 'remote') {
    const current = target.kind === 'branch' && (target.current === true || target.name === currentBranch)
    const occupied = !current && target.kind === 'branch' && target.checkout ? t('refs.checkedOut', { path: target.checkout }) : undefined
    const actions = remote ? remoteBranchActions({ currentBranch }) : branchActions({ current, currentBranch })
    for (const id of actions) {
      const meta = BRANCH_ACTION_META[id]
      const disabled = id === 'checkout' || id === 'delete' || id === 'rename' ? occupied
        : id === 'push' && target.kind === 'branch' && target.upstream === null ? t('top.syncNoUpstream') : undefined
      const label = t(meta.labelKey, id === 'merge' || id === 'rebase' ? { branch: target.name } : undefined)
      choices.push({ id, label: id === 'push' && target.kind === 'branch' && target.upstream ? `${label} → ${target.upstream}` : label,
        danger: meta.destructive, disabled })
    }
    if (remote) {
      choices.push({ id: 'create-local', label: t('refs.localFromRemote') }, { id: 'fast-forward', label: t('refForm.fastForward') })
    } else {
      choices.push({ id: 'push-to', label: t('refs.pushTo') }, { id: 'set-upstream', label: t('refForm.setUpstream') })
    }
  }
  if (!remote) choices.push({ id: 'create-branch', label: t('commit.createBranch'), disabled: notCommit })
  choices.push({ id: 'create-tag', label: t('commit.addTag'), disabled: notCommit })
  if (worktree) choices.push({ id: 'worktree', label: t('commit.checkoutWorktree'), disabled: notCommit })
  if (tag) choices.push({ id: 'detach', label: t('refs.detach'), disabled: notCommit },
    { id: 'push-tag', label: t('tag.push') }, { id: 'rename-tag', label: t('refForm.renameTag') },
    { id: 'move-tag', label: t('refForm.moveTag'), danger: true }, { id: 'delete-tag', label: t('tag.delete'), danger: true })
  choices.push({ id: 'copy-name', label: t(tag ? 'refs.copyTag' : 'refs.copyBranch') },
    { id: 'copy-id', label: t('commit.copySha'), disabled: notCommit })
  return choices
}

export type RefOutcome = { text: string; switched?: boolean; partial?: boolean; domain?: 'merge-pending' }
  | { created: NonNullable<RefOperationProps['created']>; error: ApiFailure }

/** A paused merge needs room for the instructions to finish or abort it. */
function refResult(text: string, result?: MergeOutcome): RefOutcome {
  return result === 'merge-pending' ? { text, domain: result } : { text }
}

/** Publication is a second command bound to the exact tag returned by creation. */
export async function executeRefCommand(api: Api, repo: string, command: RefCommand, t: Translate): Promise<RefOutcome> {
  if (command.domain === 'commit') {
    const { action, ...target } = command.request
    const result = await api.commitOp(repo, action, target)
    if (command.publishTo === undefined) return refResult(commitOpMessage(t, action, target, result), result?.result)
    const { name } = command.request
    if (!result.oid || result.tag !== name) throw new ApiError('ref-stale', 'No confirmed tag object.', 409)
    const remote = command.publishTo
    try {
      const pushed = await api.tagOp(repo, { action: 'push', tag: name, expectedTip: result.oid, remote })
      return { text: tagOpMessage(t, 'push', name, pushed) }
    } catch (error) {
      return { created: { remote, name, oid: result.oid }, error: failureOf(error) }
    }
  }
  if (command.domain === 'tag') {
    const request = command.request
    const result = await api.tagOp(repo, request)
    const { tag } = request
    switch (request.action) {
      case 'push': case 'delete': return { text: tagOpMessage(t, request.action, tag, result) }
      case 'rename': return { text: t('refs.tagRenamed', { tag, name: request.name }) }
      case 'move': return { text: t('refs.tagMoved', { tag, sha: shortSha(request.sha) }) }
      case 'delete-remote': return { text: t('refs.remoteDeleted', { tag, remote: request.remote }) }
      case 'fetch': return { text: t('refs.tagFetched', { tag, remote: request.remote }) }
    }
  }
  const request = command.request
  if (request.action === 'delete' || 'strategy' in request) {
    const { action, ...target } = request
    const result = await api.branchOp(repo, action, target)
    return refResult(branchOpMessage(t, action, request.branch, result), result?.result)
  }
  const result = await api.manageBranch(repo, request)
  const branch = result.branch
  switch (request.action) {
    case 'push-to': {
      const upstream = `${request.remote}/${request.destination}`
      return result.result === 'upstream-failed' ? { text: t('refs.pushPartial', { upstream }), partial: true }
        : { text: t(result.pushed === false ? 'branch.pushLevel' : 'branch.pushed', { branch, upstream }) }
    }
    case 'set-upstream': return { text: request.upstream === null ? t('refs.upstreamRemoved', { branch })
      : t('refs.upstreamSet', { branch, upstream: request.upstream }) }
    case 'fast-forward': return { text: t(result.result === 'up-to-date' ? 'branch.upToDate' : 'branch.fastForwarded',
      { current: branch, branch: request.branch }) }
    case 'create-local': return { text: t(result.switched ? 'commit.branchCreatedCheckedOut' : 'commit.branchCreated',
      { branch, sha: shortSha(request.expectedTip) }), switched: result.switched }
  }
}

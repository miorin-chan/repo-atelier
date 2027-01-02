/**
 * Git ref, branch, commit, stash, and clipboard actions.
 */

import { useCallback, useMemo } from 'react'
import type { MutableRefObject } from 'react'
import type { StashRequest } from '../../core/stash-types.js'
import { failureOf } from '../api.js'
import type {
  Api,
  ApiFailure,
  BranchOpTarget,
  CommitNode,
  RepositoryCapabilities,
  StatusData,
  WorktreeInfo,
} from '../api.js'
import { remoteDeletionExpired } from '../branch.js'
import type { BranchOpAction } from '../branch.js'
import { commitActions } from '../commit.js'
import { branchOpMessage, commitOpMessage, errorMessage, shortSha, switchMessage } from '../format.js'
import { commitBranchRelation, reachableCommits } from '../history/commits.js'
import { worktreeSummary } from '../history/timeline-model.js'
import { executeRefCommand, refChoices, refConfirmationExpired } from '../ref-management.js'
import type { BrowseRefs, RefAction, RefBadgeTarget, RefCommand, RefDialog, RefOutcome, RefTarget } from '../ref-management.js'
import { stashActions, stashNode, stashSaveReason } from '../stash.js'
import type { StashTarget } from '../stash.js'
import { worktreeNode } from '../state.js'
import type { PanelState } from '../state.js'
import type { Translate } from '../translate.js'
import { checkedOutBranch, expectedCheckout } from './types.js'
import type {
  BranchDialogRequest,
  CommitDialogRequest,
  CommitReachability,
  DialogConfirmValues,
  MenuPoint,
  MenuReturn,
  Notice,
  RefActionEvent,
  RefEntry,
  RefMenuTarget,
  RepoAction,
  RepoDialogRequest,
  RepoWrite,
  RunRepoWrite,
} from './types.js'

interface UseGitRefActionsParams {
  api: Api
  scopeId: string
  stateRef: MutableRefObject<PanelState>
  sessionRef: MutableRefObject<string>
  writeRootRef: MutableRefObject<string | null>
  inFlightRef: MutableRefObject<Map<string, RepoWrite>>
  menuReturnRef: MutableRefObject<MenuReturn | null>
  lookupRef: MutableRefObject<AbortController | null>
  statusData: StatusData | null
  worktrees?: readonly WorktreeInfo[] | undefined
  capabilities: RepositoryCapabilities | null
  commits: CommitNode[]
  commitIndex: Map<string, number>
  head: string | null
  dialog: RepoDialogRequest | null
  dialogWriting: boolean
  setDialog: (next: RepoDialogRequest | null) => void
  setDialogError: (error: ApiFailure | null) => void
  setMenu: (next: RefMenuTarget | null) => void
  setNotice: (notice: Notice | null, repo: string | null) => void
  refresh: (requester: string, repo: string | null, keepNotice?: boolean) => void
  restoreFocus: (cancelled?: boolean) => void
  resetReadingForNewHead: () => void
  clearBranches: () => void
  abortBranches: () => void
  selectStashResult: (node: string | null) => void
  runRepoWrite: RunRepoWrite
  openAction: (action: RepoAction, restore?: () => void) => boolean
  t: Translate
}

export function useGitRefActions({
  api,
  scopeId,
  stateRef,
  sessionRef,
  writeRootRef,
  inFlightRef,
  menuReturnRef,
  lookupRef,
  statusData,
  worktrees,
  capabilities,
  commits,
  commitIndex,
  head,
  dialog,
  dialogWriting,
  setDialog,
  setDialogError,
  setMenu,
  setNotice,
  refresh,
  restoreFocus,
  resetReadingForNewHead,
  clearBranches,
  abortBranches,
  selectStashResult,
  runRepoWrite,
  openAction,
  t,
}: UseGitRefActionsParams) {
  const reachability = useMemo<CommitReachability>(() => reachableCommits(commits, head), [commits, head])

  const browseRefs = useCallback((options: BrowseRefs, element?: HTMLElement | null) => {
    const root = stateRef.current.repo
    if (!root) return
    if (element) menuReturnRef.current = { domain: 'refs', element }
    setMenu(null)
    setDialogError(null)
    setDialog({ domain: 'refs', kind: 'browse', repo: root, options })
  }, [menuReturnRef, setDialog, setDialogError, setMenu, stateRef])

  const switchBranch = useCallback(async (branch: string, expectedTip?: string): Promise<void> => {
    const repo = writeRootRef.current
    if (capabilities?.branchSwitch !== true || repo === null || inFlightRef.current.has(repo)) return
    setNotice(null, repo)
    abortBranches()
    const run = await runRepoWrite(repo, 'switch', 'switch', () => api.switchBranch(repo, branch, expectedTip))
    if (!run.started || sessionRef.current !== scopeId) return
    if (!run.ok) {
      refresh('switch', repo)
      setNotice({ tone: 'error', text: errorMessage(t, run.error) }, repo)
      return
    }
    if (writeRootRef.current === repo) resetReadingForNewHead()
    if (stateRef.current.repo === repo) clearBranches()
    refresh('switch', repo)
    setNotice({ tone: 'info', text: switchMessage(t, run.value, branch) }, repo)
  }, [abortBranches, api, capabilities, clearBranches, inFlightRef, refresh, resetReadingForNewHead, runRepoWrite, scopeId, sessionRef, setNotice, stateRef, t, writeRootRef])

  const choices = useCallback((target: RefTarget | RefBadgeTarget) => (
    refChoices(target, checkedOutBranch(statusData), capabilities?.worktreeCreate === true, t)
  ), [capabilities, statusData, t])

  const openBranchActions = useCallback((entry: RefEntry, point: MenuPoint, returnElement?: HTMLElement | null) => {
    const kind = entry.kind
    if (kind !== 'branch' && kind !== 'remote' && kind !== 'tag') return
    if (kind === 'tag' ? !capabilities?.tagOps : !capabilities?.branchOps) return
    if (kind === 'remote' && (!entry.remote || !entry.branch)) return
    const current = kind === 'branch' && entry.name === checkedOutBranch(statusData)
    const target: RefBadgeTarget = {
      ...entry,
      kind,
      current,
      checkout: entry.checkout ?? (kind === 'branch' ? worktrees?.find(tree => tree.branch === entry.name)?.path : undefined),
      upstream: current ? statusData?.branch?.upstream ?? null : entry.upstream,
      sha: entry.sha ?? (current ? statusData?.branch?.oid : undefined),
    }
    const rows = choices(target)
    menuReturnRef.current = { element: returnElement ?? null, domain: 'refs' }
    setMenu({
      domain: 'refs',
      kind,
      target,
      current,
      name: entry.name,
      choices: kind === 'tag' ? [{ id: 'details', label: t('refs.tagDetails') }, ...rows] : rows,
      x: point.clientX,
      y: point.clientY,
    })
    return true
  }, [capabilities, choices, menuReturnRef, setMenu, statusData, t, worktrees])

  const openCommitActions = useCallback((commit: CommitNode, point: MenuPoint, returnElement?: HTMLElement | null): void => {
    if (capabilities?.commitOps !== true) return
    const currentBranch = checkedOutBranch(statusData)
    const oid = statusData?.branch?.oid
    const currentHead = typeof oid === 'string' && oid !== '' ? oid : null
    const relation = commitBranchRelation(commits, commitIndex, head, commit.sha, reachability)
    menuReturnRef.current = { element: returnElement ?? null, domain: 'commit' }
    setMenu({
      domain: 'commit',
      kind: 'commit',
      name: shortSha(commit.sha),
      detail: commit.subject ?? '',
      sha: commit.sha,
      subject: commit.subject ?? '',
      actions: commitActions({
        commit,
        currentBranch,
        head: currentHead,
        relation,
        worktree: capabilities.worktreeCreate === true && capabilities.workingCopy !== 'commit',
      }),
      x: point.clientX,
      y: point.clientY,
    })
  }, [capabilities, commitIndex, commits, head, menuReturnRef, reachability, setMenu, statusData])

  const openStashActions = useCallback((stash: StashTarget, point: MenuPoint, element: HTMLElement | null): void => {
    const offered = stashActions(capabilities?.stashOps === true && writeRootRef.current === stash.repo)
    if (offered.length === 0) return
    menuReturnRef.current = { element, domain: 'stash' }
    setMenu({ domain: 'stash', kind: 'stash', name: stash.selector, stash, actions: offered, x: point.clientX, y: point.clientY })
  }, [capabilities, menuReturnRef, setMenu, writeRootRef])

  const openStashSave = useCallback((element: HTMLElement): void => {
    const repo = writeRootRef.current
    if (repo === null || capabilities?.stashOps !== true || capabilities.stageOps !== true
      || stashSaveReason(statusData, inFlightRef.current.has(repo)) !== undefined) return
    menuReturnRef.current = { element, domain: 'stash' }
    setDialogError(null)
    setDialog({ domain: 'stash', kind: 'push', repo, current: statusData?.branch?.name ?? null, summary: worktreeSummary(statusData) })
  }, [capabilities, inFlightRef, menuReturnRef, setDialog, setDialogError, statusData, writeRootRef])

  const onRefActions = useCallback((reference: RefEntry, event: RefActionEvent, returnElement?: HTMLElement | null): void => {
    if (openBranchActions(reference, event, returnElement)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, [openBranchActions])

  const runDialogWrite = useCallback(async (
    domain: RefCommand['domain'],
    source: BranchOpAction | CommitDialogRequest['kind'] | Extract<RefDialog, { kind: 'form' }>,
    execute: (repo: string) => Promise<RefOutcome>,
  ): Promise<void> => {
    const repo = writeRootRef.current
    if (repo === null || inFlightRef.current.has(repo)) return
    const action = typeof source === 'string' ? source : `refs:${source.action}`
    const direct = action === 'push'
    setDialogError(null)
    setNotice(null, repo)
    await runRepoWrite(repo, domain, action, () => execute(repo), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === repo
      if (!run.ok) {
        if (direct || refConfirmationExpired(run.error) || remoteDeletionExpired(action, run.error.code)) refresh(domain, repo)
        if (direct || (!current && run.error.fetched !== undefined)) setNotice({ tone: 'error', text: errorMessage(t, run.error) }, repo)
        else if (current) setDialogError(run.error)
        return
      }
      refresh(domain, repo)
      const outcome = run.value
      if ('created' in outcome) {
        if (current && typeof source !== 'string') {
          setDialog({ ...source, created: outcome.created })
          setDialogError(outcome.error)
        } else setNotice({ tone: 'error', text: t('refForm.created', { remote: outcome.created.remote }) }, repo)
        return
      }
      if (current) {
        abortBranches()
        clearBranches()
        setDialog(null)
        if (outcome.switched && writeRootRef.current === repo) resetReadingForNewHead()
        if (!direct) restoreFocus(false)
      }
      setNotice({ tone: outcome.partial ? 'error' : 'info', text: outcome.text, domain: outcome.domain }, repo)
    })
  }, [abortBranches, clearBranches, inFlightRef, refresh, resetReadingForNewHead, restoreFocus, runRepoWrite, scopeId, sessionRef, setDialog, setDialogError, setNotice, stateRef, t, writeRootRef])

  const confirmRef = useCallback((command: RefCommand) => {
    if (dialog?.domain !== 'refs' || dialog.kind !== 'form' || dialog.repo !== writeRootRef.current) return
    void runDialogWrite(command.domain, dialog, repo => executeRefCommand(api, repo, command, t))
  }, [api, dialog, runDialogWrite, t, writeRootRef])

  const runBranchAction = useCallback((action: BranchDialogRequest['kind'] | 'push', target: BranchOpTarget) => (
    runDialogWrite('branch', action, async repo => {
      const result = await api.branchOp(repo, action, target)
      const switched = action === 'checkout-remote' && !(result?.result === 'up-to-date' && result.switched === false)
      return { text: branchOpMessage(t, action, target.branch, result), switched }
    })
  ), [api, runDialogWrite, t])

  const resolveRef = useCallback((target: RefBadgeTarget, accept: (entry: RefTarget) => void) => {
    const root = writeRootRef.current
    if (root === null) return
    lookupRef.current?.abort()
    const controller = new AbortController()
    lookupRef.current = controller
    setMenu(null)
    setDialogError(null)
    setDialog({ domain: 'refs', kind: 'lookup', repo: root, target })
    void api.refs(root, { kind: target.kind, name: target.name }, controller.signal).then(({ entries }) => {
      if (controller.signal.aborted || root !== writeRootRef.current || sessionRef.current !== scopeId) return
      const entry = entries.find(row => row.kind === target.kind && row.name === target.name)
      if (!entry || (target.sha && target.sha !== entry.sha)) {
        setDialogError({ code: 'ref-stale' })
        return
      }
      accept(entry)
    }).catch(error => {
      if (!controller.signal.aborted) setDialogError(failureOf(error))
    })
  }, [api, lookupRef, scopeId, sessionRef, setDialog, setDialogError, setMenu, writeRootRef])

  const copyText = useCallback(async (text: string) => {
    const repo = stateRef.current.repo
    const report = (ok: boolean) => {
      if (sessionRef.current === scopeId) setNotice({ tone: ok ? 'info' : 'error', text: t(ok ? 'status.copied' : 'refs.copyError') }, repo)
    }
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      return report(false)
    }
    report(true)
  }, [scopeId, sessionRef, setNotice, stateRef, t])

  const copyRef = useCallback((text: string) => {
    setMenu(null)
    setDialog(null)
    restoreFocus(true)
    void copyText(text)
  }, [copyText, restoreFocus, setDialog, setMenu])

  const chooseRef = useCallback(function choose(action: RefAction, target: RefTarget | RefBadgeTarget): void {
    const badge = target.kind !== 'commit' && !('oid' in target)
    if (action === 'copy-name' || action === 'copy-id') {
      const text = action === 'copy-name' ? target.name : target.kind === 'remote-tag' ? target.oid : target.sha
      if (text) copyRef(text)
      else if (badge) resolveRef(target, entry => choose(action, entry))
      return
    }
    const root = writeRootRef.current
    if (!root || stateRef.current.repo !== root) return
    setMenu(null)
    setDialogError(null)
    if (action === 'checkout' || action === 'rename' || action === 'push' || action === 'rebase'
      || action === 'checkout-remote' || action === 'delete-remote') {
      if (target.kind !== 'branch' && target.kind !== 'remote') return
      if (action === 'push' && (target.kind !== 'branch' || !target.upstream)) {
        if (badge) browseRefs({ kind: 'branch', initialName: target.name, initialSha: target.sha ?? undefined, openMenu: true })
        else setDialogError({ code: 'no-upstream' })
        return
      }
      if (badge && !target.sha) return resolveRef(target, entry => choose(action, entry))
      const expectedTip = badge ? target.sha ?? undefined : target.oid
      openAction({
        domain: 'branch',
        kind: action,
        branch: target.name,
        expectedTip,
        expectedUpstream: target.kind === 'branch' ? target.upstream ?? undefined : undefined,
        ...(target.kind === 'remote' ? { remote: target.remote, local: target.branch } : {}),
      })
      return
    }
    if (badge) return resolveRef(target, entry => choose(action, entry))
    if (action === 'create-branch' || action === 'worktree' || action === 'detach') {
      if (target.kind === 'remote-tag' || !target.sha) return
      const source = target.kind === 'commit' ? undefined : { ref: target.ref, oid: target.oid }
      openAction({
        domain: 'commit',
        kind: action === 'worktree' ? 'checkout-worktree' : action === 'detach' ? 'checkout' : action,
        sha: target.sha,
        subject: target.name,
        source,
      })
      return
    }
    setDialog({ domain: 'refs', kind: 'form', action, repo: root, target, expected: expectedCheckout(statusData, root) })
  }, [browseRefs, copyRef, openAction, resolveRef, setDialog, setDialogError, setMenu, stateRef, statusData, writeRootRef])

  const confirmDialog = useCallback((values: DialogConfirmValues): void => {
    if (!dialog || dialog.repo !== writeRootRef.current) return
    if (dialog.domain === 'branch' && values.domain === 'branch' && capabilities?.branchOps) {
      const { kind, branch, expectedTip, expected, remote } = dialog
      const target: BranchOpTarget = values.kind === 'rename'
        ? { name: values.name, branch, expectedTip, expected }
        : values.kind === 'checkout-remote'
          ? { local: values.local, fastForward: values.fastForward, localTip: values.localTip, localCurrent: values.localCurrent, branch, expectedTip, expected }
          : kind === 'delete-remote'
            ? { branch, expectedTip, remote }
            : { branch, expectedTip, expected }
      void runBranchAction(kind, target)
    } else if (dialog.domain === 'commit' && values.domain === 'commit' && capabilities?.commitOps) {
      const { kind, sha, expected, source } = dialog
      const payload = values.kind === 'branch'
        ? { name: values.name, checkout: values.checkout, sha, expected, source }
        : values.kind === 'reset'
          ? { mode: values.mode, sha, expected, source }
          : { sha, expected, source }
      void runDialogWrite('commit', kind, async repo => {
        const result = await api.commitOp(repo, kind, payload)
        const switched = kind === 'checkout'
          || (kind === 'reset' && values.kind === 'reset' && values.mode === 'hard')
          || (kind === 'branch' && values.kind === 'branch' && values.checkout)
        return { text: commitOpMessage(t, kind, dialog, result), switched }
      })
    }
  }, [api, capabilities, dialog, runBranchAction, runDialogWrite, t, writeRootRef])

  const branchFromStash = useCallback(() => {
    if (dialog?.domain !== 'stash' || dialog.kind !== 'apply' || dialogWriting) return
    setDialogError(null)
    setDialog({ ...dialog, kind: 'branch' })
  }, [dialog, dialogWriting, setDialog, setDialogError])

  const confirmStash = useCallback((request: StashRequest): void => {
    if (dialog?.domain !== 'stash' || dialog.kind !== request.action || capabilities?.stashOps !== true
      || writeRootRef.current !== dialog.repo) return
    if (request.action !== 'push' && (dialog.kind === 'push' || dialog.stash.sha !== request.sha)) return
    const { repo } = dialog
    if (inFlightRef.current.has(repo)) return
    const base = dialog.kind === 'push' ? null : dialog.stash.base
    setDialogError(null)
    setNotice(null, repo)
    void runRepoWrite(repo, 'stash', request.action, () => api.stashOp(repo, request), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === repo
      if (!run.ok) {
        const { error } = run
        if (error.code === 'stash-missing') refresh('stash-drop', repo)
        if (error.code === 'stash-failed') refresh('stash', repo)
        if (error.code === 'stash-conflict') {
          if (current) setDialog(null)
          refresh('stash', repo)
          const paths = error.stashPaths?.paths ?? []
          const list = paths.join(', ') + (error.stashPaths?.pathsTruncated ? ', …' : '')
          setNotice({ tone: 'error', text: paths.length > 0 ? t('stash.applyConflicted', { paths: list }) : errorMessage(t, error) }, repo)
          if (current) restoreFocus()
        } else if (current) setDialogError(error)
        return
      }
      const { value } = run
      if (current) {
        setDialog(null)
        if (request.action === 'push') selectStashResult(stashNode(value.sha))
        else if (request.action === 'apply') selectStashResult(worktreeNode(repo))
        else if (request.action === 'branch') {
          abortBranches()
          clearBranches()
          resetReadingForNewHead()
        } else if (stateRef.current.node === stashNode(value.sha)) {
          selectStashResult(base !== null && commitIndex.has(base) ? base : null)
        }
      }
      refresh(request.action === 'drop' ? 'stash-drop' : 'stash', repo)
      const params = { selector: value.selector, branch: 'branch' in value ? value.branch : '' }
      const key = request.action === 'push' ? 'stash.saved' : request.action === 'branch' ? 'stash.branched'
        : request.action === 'drop' ? 'stash.dropped' : 'dropped' in value && value.dropped ? 'stash.popped'
          : request.drop ? 'stash.appliedKept' : 'stash.applied'
      setNotice({ tone: 'info', text: t(key, params) }, repo)
      if (current) restoreFocus()
    })
  }, [abortBranches, api, capabilities, clearBranches, commitIndex, dialog, inFlightRef, refresh, resetReadingForNewHead, restoreFocus,
    runRepoWrite, selectStashResult, scopeId, sessionRef, setDialog, setDialogError, setNotice, stateRef, t, writeRootRef])

  return {
    browseRefs,
    switchBranch,
    choices,
    openBranchActions,
    openCommitActions,
    openStashActions,
    openStashSave,
    onRefActions,
    runBranchAction,
    resolveRef,
    confirmRef,
    copyText,
    copyRef,
    chooseRef,
    confirmDialog,
    branchFromStash,
    confirmStash,
  }
}

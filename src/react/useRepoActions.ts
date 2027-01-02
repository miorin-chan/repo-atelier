/**
 * Unified repository write, context-menu, and confirmation-dialog controller
 * composed from domain-scoped hooks under `./actions/`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiFailure } from './api.js'
import { COMMIT_ACTION_META } from './commit.js'
import { shortSha } from './format.js'
import { hasClass } from './keys.js'
import { refConfirmationExpired } from './ref-management.js'
import { isBatchSyncMode } from './sync.js'
import { worktreeNeedsRefresh } from './worktrees.js'
import { checkedOutBranch, expectedCheckout, isRevisionAction } from './actions/types.js'
import type {
  ChangeMenuSource,
  DialogStack,
  MenuReturn,
  RefMenuTarget,
  RepoAction,
  RepoActions,
  RepoDialogRequest,
  UseRepoActionsParams,
} from './actions/types.js'
import { useGitRefActions } from './actions/useGitRefActions.js'
import { useJujutsuActions } from './actions/useJujutsuActions.js'
import { useRepoWriteLock } from './actions/useRepoWriteLock.js'
import { useSyncActions } from './actions/useSyncActions.js'
import { useWorktreeAndFileActions } from './actions/useWorktreeAndFileActions.js'

export type {
  BranchDialogRequest,
  BranchMenuTarget,
  ChangeReference,
  ChangeTargetRequest,
  CommitDialogRequest,
  CommitMenuTarget,
  CommitReachability,
  DialogConfirmValues,
  MenuPoint,
  NameRequest,
  Notice,
  RefActionEvent,
  RefEntry,
  RefMenuTarget,
  RefMenuTargetBase,
  RepoAction,
  RepoActions,
  RepoDialogRequest,
  RepoWrite,
  RepoWriteDomain,
  RepoWriteResult,
  RepoWriteSettled,
  RevisionRequest,
  SnapshotRequest,
  StashDialogRequest,
  StashMenuTarget,
  SyncMenuOpenRequest,
  SyncMenuTarget,
  UseRepoActionsParams,
  WorktreeDialogRequest,
} from './actions/types.js'

/** Manage repository writes, shared ref/commit menus, and action dialogs. */
export function useRepoActions({
  api, scopeId, repo, stateRef, sessionRef, statusData, capabilities, worktrees, newChangeHead, selectChangedTarget,
  naming, locateName, pinReading, revisionHead, snapshotHead, onSnapshotRecorded, followRevision,
  historyBlocked, commits, commitIndex, head, rootRef, onRestoreFocus, t, locale,
  refresh, batchConcurrency, onBatchMode, onFetched, onIndexChange, onWorktreeChange, resetReadingForNewHead, setNotice, clearBranches, abortBranches, getStashDetail, selectStashResult,
}: UseRepoActionsParams): RepoActions {
  const [menu, setMenu] = useState<Exclude<RefMenuTarget, { domain: 'change' }> | ChangeMenuSource | null>(null)
  const [{ dialog, browser }, setStack] = useState<DialogStack>({ dialog: null, browser: null })
  const setDialog = useCallback((next: RepoDialogRequest | null) => {
    setStack(previous => ({
      dialog: next,
      browser: next === null ? null
        : next.kind === 'browse' ? next
          : previous.browser?.repo === next.repo ? previous.browser : null,
    }))
  }, [])
  const [dialogError, setDialogError] = useState<ApiFailure | null>(null)
  const menuReturnRef = useRef<MenuReturn | null>(null)
  const restoreFrame = useRef<number | null>(null)
  const lookupRef = useRef<AbortController | null>(null)
  const writeRootRef = useRef<string | null>(repo)
  writeRootRef.current = repo

  const cancelRestore = useCallback(() => {
    if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current)
    restoreFrame.current = null
  }, [])

  useEffect(() => () => {
    cancelRestore()
    lookupRef.current?.abort()
  }, [cancelRestore])

  const selectedRepo = stateRef.current.repo
  const lock = useRepoWriteLock(selectedRepo, dialog)

  const resetActionsUi = useCallback((): void => {
    cancelRestore()
    lookupRef.current?.abort()
    setMenu(null)
    setDialog(null)
    setDialogError(null)
    menuReturnRef.current = null
  }, [cancelRestore, setDialog])

  const restoreFocus = useCallback((cancelled = false): void => {
    cancelRestore()
    const entry = menuReturnRef.current
    menuReturnRef.current = null
    const domain = entry?.domain
    restoreFrame.current = requestAnimationFrame(() => {
      restoreFrame.current = null
      if (menuReturnRef.current !== null) return
      if (entry?.restore !== undefined) {
        entry.restore()
        return
      }
      if (
        (cancelled === true || domain === 'sync')
        && entry?.element !== null
        && entry?.element !== undefined
        && entry.element.isConnected === true
        && (
          hasClass(entry.element, 'vcs-checkout-button')
          || hasClass(entry.element, 'vcs-ref-button')
          || hasClass(entry.element, 'vcs-timeline-row')
          || hasClass(entry.element, 'vcs-sync')
          || domain === 'change'
          || domain === 'name'
          || domain === 'refs'
          || domain === 'stash'
        )
      ) {
        entry.element.focus({ preventScroll: true })
        return
      }
      if (typeof onRestoreFocus === 'function') {
        onRestoreFocus()
        return
      }
      const root = rootRef.current
      if (domain === 'branch') {
        root?.querySelector<HTMLElement>('.vcs-checkout-button')?.focus()
        return
      }
      const row = root?.querySelector<HTMLElement>('.vcs-timeline-row[aria-current="true"]')
        ?? root?.querySelector<HTMLElement>('.vcs-timeline-row')
      row?.focus({ preventScroll: true })
    })
  }, [cancelRestore, onRestoreFocus, rootRef])

  const closeMenu = useCallback((restore: boolean): void => {
    setMenu(null)
    if (browser?.domain === 'name') return
    if (restore) restoreFocus(true)
    else menuReturnRef.current = null
  }, [browser, restoreFocus])

  const syncActions = useSyncActions({
    api, scopeId, stateRef, sessionRef, writeRootRef, inFlightRef: lock.inFlightRef, menuReturnRef,
    capabilities, dialog, dialogError, setDialog, setDialogError, setMenu, setNotice,
    refresh, onFetched, restoreFocus, runRepoWrite: lock.runRepoWrite, batchConcurrency, t, locale,
  })

  // Forward ref holder breaks the circular reference between `openAction` and `gitRefActions`.
  const gitRefProxy = useRef<{
    runBranchAction: ReturnType<typeof useGitRefActions>['runBranchAction']
    resolveRef: ReturnType<typeof useGitRefActions>['resolveRef']
  } | null>(null)

  const openAction = useCallback((action: RepoAction, restore?: () => void): boolean => {
    const targetRepo = stateRef.current.repo
    if (targetRepo === null || capabilities === null
      || (action.domain !== 'worktree' && writeRootRef.current !== targetRepo)) return false
    const current = checkedOutBranch(statusData)
    const expected = expectedCheckout(statusData, targetRepo)
    const missingCheckout = (domain: 'commit' | 'branch') => {
      setMenu(null)
      restoreFocus(true)
      refresh(domain, targetRepo)
      setNotice({ tone: 'error', text: t('error.checkoutStale') }, targetRepo)
      return false
    }
    let request: RepoDialogRequest | undefined
    let run: (() => Promise<void>) | undefined
    switch (action.domain) {
      case 'sync':
        if (capabilities.sync !== true || current !== action.branch || statusData?.branch?.upstream == null) return false
        run = syncActions.sync
        break
      case 'branch': {
        const { kind, branch, remote, local, receiver } = action
        if (capabilities.branchOps !== true || (receiver !== undefined && receiver !== current)) return false
        if (kind === 'checkout') {
          if (capabilities.branchSwitch !== true) return false
          run = () => gitActions.switchBranch(branch, action.expectedTip)
        } else if (kind === 'push') {
          if (!action.expectedUpstream || !action.expectedTip) return false
          run = () => gitRefProxy.current!.runBranchAction(kind, {
            branch, expectedTip: action.expectedTip, expectedUpstream: action.expectedUpstream,
          })
        } else if (kind === 'merge' || kind === 'merge-remote' || kind === 'pull-remote' || kind === 'delete') {
          if (kind !== 'delete' && !expected) return missingCheckout('branch')
          if (restore !== undefined) menuReturnRef.current = { element: null, domain: 'refs', restore }
          const source = kind === 'merge' || kind === 'delete' ? 'branch' : 'remote'
          gitRefProxy.current!.resolveRef({ kind: source, name: branch, sha: action.expectedTip }, target => {
            setDialog({ domain: 'refs', kind: 'form', action: kind, target, expected, repo: targetRepo })
          })
          return true
        } else {
          if (kind === 'rebase' && expected === undefined) return missingCheckout('branch')
          request = {
            domain: 'branch',
            repo: targetRepo,
            kind,
            branch,
            current,
            remote,
            local,
            expected: kind === 'rebase' ? expected : undefined,
            expectedTip: action.expectedTip,
          }
        }
        break
      }
      case 'commit': {
        if (capabilities.commitOps !== true) return false
        const kind = COMMIT_ACTION_META[action.kind].dialogKind
        if (kind === null) {
          if (capabilities.worktreeCreate !== true) return false
          request = { domain: 'worktree', kind: 'create', repo: targetRepo, commitBased: false, detach: action.sha, source: action.source }
          break
        }
        const changesHistory = kind !== 'checkout' && kind !== 'branch' && kind !== 'tag'
        if (changesHistory && expected === undefined) return missingCheckout('commit')
        if (kind === 'tag' || kind === 'merge') {
          request = {
            domain: 'refs',
            kind: 'form',
            repo: targetRepo,
            action: kind === 'tag' ? 'create-tag' : 'merge',
            expected: kind === 'merge' ? expected : undefined,
            target: { kind: 'commit', name: action.subject || shortSha(action.sha), sha: action.sha },
          }
          break
        }
        request = {
          domain: 'commit',
          repo: targetRepo,
          kind,
          expected: changesHistory ? expected : undefined,
          sha: action.sha,
          shortSha: shortSha(action.sha),
          current,
          subject: action.subject,
          source: action.source,
        }
        break
      }
      case 'stash':
        if (capabilities.stashOps !== true || action.stash.repo !== targetRepo) return false
        request = { domain: 'stash', kind: action.kind, repo: targetRepo, current, stash: action.stash, detail: getStashDetail(action.stash) }
        break
      case 'worktree':
        if ((action.kind === 'remove' ? capabilities.worktreeRemove : capabilities.worktreeForget) !== true) return false
        request = { domain: 'worktree', kind: action.kind, repo: targetRepo, tree: action.tree, commitBased: capabilities.workingCopy === 'commit' }
        break
    }
    setMenu(null)
    setDialogError(null)
    if (run !== undefined) {
      setDialog(null)
      if (restore === undefined) restoreFocus(false)
      else menuReturnRef.current = null
      void run()
    } else if (request !== undefined) {
      if (restore !== undefined) menuReturnRef.current = { element: null, domain: request.domain, restore }
      setDialog(request)
    }
    return true
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capabilities, getStashDetail, refresh, restoreFocus, setDialog, setNotice, stateRef, statusData, syncActions.sync, t])

  const gitActions = useGitRefActions({
    api, scopeId, stateRef, sessionRef, writeRootRef, inFlightRef: lock.inFlightRef, menuReturnRef, lookupRef,
    statusData, worktrees, capabilities, commits, commitIndex, head, dialog, dialogWriting: lock.dialogWriting,
    setDialog, setDialogError, setMenu, setNotice, refresh, restoreFocus, resetReadingForNewHead,
    clearBranches, abortBranches, selectStashResult, runRepoWrite: lock.runRepoWrite, openAction, t,
  })
  gitRefProxy.current = { runBranchAction: gitActions.runBranchAction, resolveRef: gitActions.resolveRef }

  const jjActions = useJujutsuActions({
    api, scopeId, repo, selectedRepo, stateRef, sessionRef, writeRootRef, menuReturnRef, lookupRef,
    capabilities, newChangeHead, revisionHead, snapshotHead, onSnapshotRecorded, naming, locateName,
    pinReading, selectChangedTarget, followRevision, worktrees, historyBlocked, commits, commitIndex,
    menu, dialog, browser, dialogError, dialogWriting: lock.dialogWriting, activeWrite: lock.activeWrite,
    repoBusy: lock.repoBusy, isRepoWriting: lock.isRepoWriting, setMenu, setDialog, setDialogError, setNotice,
    refresh, restoreFocus, resetReadingForNewHead, closeMenu, runRepoWrite: lock.runRepoWrite, t, locale,
  })

  const wtFileActions = useWorktreeAndFileActions({
    api, scopeId, stateRef, sessionRef, writeRootRef, inFlightRef: lock.inFlightRef, menuReturnRef,
    capabilities, dialog, dialogError, setDialog, setDialogError, setMenu, setNotice,
    refresh, onIndexChange, onWorktreeChange, clearBranches, abortBranches, restoreFocus, runRepoWrite: lock.runRepoWrite, t,
  })

  const chooseMenuAction = (action: string): void => {
    const offered = jjActions.offeredMenu
    if (offered === null || offered.disabledActions?.[action] !== undefined) return
    const chosen = <T extends string,>(kinds: readonly T[]) => kinds.find(kind => kind === action)
    switch (offered.domain) {
      case 'change': {
        const kind = chosen(offered.actions)
        if (!kind || offered.repo !== stateRef.current.repo || sessionRef.current !== scopeId) return
        if (kind === 'locate') {
          if (!offered.locate) return
          resetActionsUi()
          locateName(offered.locate)
          return
        }
        if (kind === 'copy-id' || kind === 'copy-change-id' || kind === 'copy-name') {
          const value = kind === 'copy-id' ? offered.target : kind === 'copy-change-id' ? offered.changeId : offered.reference?.name
          if (value) gitActions.copyRef(value)
          return
        }
        if (lock.isRepoWriting(offered.repo)) return
        setMenu(null)
        setDialogError(null)
        if (kind === 'bookmark' || kind === 'advance' || kind === 'tag' || kind === 'advance-head') {
          if (!naming) return
          const target = kind === 'advance-head' ? naming.head : offered.target
          if (!target) return
          const commit = commits[commitIndex.get(target) ?? -1]
          const targetWorkspaces = commit?.workingCopies?.map(tree => tree.name) ?? []
          const request = { repo: naming.repo, selected: naming.selected, target, targetWorkspaces }
          if (kind === 'advance-head') {
            if (!offered.reference) return
            setDialog({ domain: 'name', kind: 'advance', ...request, fixedName: offered.reference.name, fixedCommit: offered.target })
          } else {
            const saved = jjActions.nameDraft.current
            const draft = saved?.scopeId === scopeId && saved.repo === naming.repo && saved.target === target && saved.kind === kind
              ? saved.value : undefined
            setDialog({ domain: 'name', kind, ...request, draft })
          }
          return
        }
        if (isRevisionAction(kind)) {
          if (!repo || !revisionHead || offered.repo !== repo || offered.reference) return
          setDialog({ domain: 'revision', kind, repo, head: revisionHead, target: offered.target })
          return
        }
        if (!repo || !jjActions.canTarget || offered.repo !== repo) return
        if (kind === 'new' && offered.target === newChangeHead) {
          if (browser) setDialog(null)
          jjActions.runChange({ element: menuReturnRef.current?.element ?? null })
          return
        }
        const target = { repo, head: newChangeHead!, target: offered.target }
        if (kind === 'merge' && offered.reference) {
          const { kind: source, name, remote, conflict } = offered.reference
          if (source === 'remote' || remote || conflict) return
          setDialog({ domain: 'change', kind, ...target, reference: { kind: source, name } })
        } else setDialog({ domain: 'change', kind: kind === 'new' ? 'from' : kind, ...target })
        break
      }
      case 'refs': {
        const choice = offered.choices.find(row => row.id === action)
        if (!choice || choice.disabled) return
        const target = offered.target
        if (choice.id === 'details') gitActions.browseRefs({ kind: 'tag', initialName: target.name, initialSha: target.sha ?? undefined })
        else gitActions.chooseRef(choice.id, target)
        break
      }
      case 'commit': {
        const kind = chosen(offered.actions)
        if (kind !== undefined) openAction({ domain: 'commit', kind, sha: offered.sha, subject: offered.subject })
        break
      }
      case 'stash': {
        const kind = chosen(offered.actions)
        if (kind !== undefined) openAction({ domain: 'stash', kind, stash: offered.stash })
        break
      }
      case 'worktree': {
        const kind = chosen(offered.actions)
        if (kind !== undefined) openAction({ domain: 'worktree', kind, tree: offered.tree })
        break
      }
      case 'sync': {
        const kind = chosen(offered.actions)
        if (kind === undefined) break
        setMenu(null)
        if (offered.scope === 'all' && offered.batch !== undefined) {
          if (isBatchSyncMode(kind)) {
            restoreFocus(true)
            onBatchMode(kind)
          } else {
            restoreFocus(false)
            void syncActions.syncRepositories(offered.batch.syncPaths, offered.batch.total, kind, offered.batch.range)
          }
        } else if (offered.repo !== null && kind === 'push' && offered.unpublished) {
          setDialogError(null)
          setDialog({ domain: 'sync', kind, repo: offered.repo })
        } else if (offered.repo !== null && kind !== 'sync') {
          restoreFocus(false)
          if (kind === 'fetch') void syncActions.fetchRepository(offered.repo)
          else void syncActions.syncRepository(offered.repo, kind)
        }
        break
      }
    }
  }

  const clearDialogError = useCallback(() => { setDialogError(null) }, [])

  const cancelDialog = useCallback((): void => {
    if (lock.dialogWriting) return
    lookupRef.current?.abort()
    setDialogError(null)
    const expiredListing = browser?.domain === 'refs' && ((dialog?.domain === 'refs' && dialog.kind === 'form' && dialog.created)
      || worktreeNeedsRefresh(dialogError?.code) || refConfirmationExpired(dialogError))
    if (browser && browser !== dialog && !expiredListing) {
      setDialog(browser)
      return
    }
    setDialog(null)
    restoreFocus(true)
  }, [browser, dialog, dialogError, lock.dialogWriting, restoreFocus, setDialog])

  return {
    menu: jjActions.offeredMenu,
    dialog,
    browser,
    browseNames: jjActions.browseNames,
    saveNameDraft: jjActions.saveNameDraft,
    confirmName: jjActions.confirmName,
    dialogError,
    browseRefs: gitActions.browseRefs,
    choices: gitActions.choices,
    chooseRef: gitActions.chooseRef,
    confirmRef: gitActions.confirmRef,
    inFlight: lock.inFlight,
    activeWrite: lock.activeWrite,
    repoBusy: lock.repoBusy,
    dialogWriting: lock.dialogWriting,
    onGuardRefusal: jjActions.onGuardRefusal,
    newChange: element => { jjActions.runChange({ element }) },
    snapshotOnOpen: jjActions.snapshotOnOpen,
    openSnapshot: jjActions.openSnapshot,
    confirmSnapshot: jjActions.confirmSnapshot,
    confirmChange: () => { if (dialog?.domain === 'change' && dialog.kind === 'new') jjActions.runChange(dialog) },
    openChangeActions: jjActions.openChangeActions,
    confirmChangeTarget: jjActions.confirmChangeTarget,
    confirmRevision: jjActions.confirmRevision,
    openWorktreeCreate: wtFileActions.openWorktreeCreate,
    openWorktreeActions: wtFileActions.openWorktreeActions,
    confirmWorktree: wtFileActions.confirmWorktree,
    resetActionsUi,
    sync: syncActions.sync,
    isRepoWriting: lock.isRepoWriting,
    fetchRepository: syncActions.fetchRepository,
    fetchRepositories: syncActions.fetchRepositories,
    openSyncActions: syncActions.openSyncActions,
    syncRepository: syncActions.syncRepository,
    batchSyncing: syncActions.batchSyncing,
    batchAction: syncActions.batchAction,
    batchRange: syncActions.batchRange,
    batchSyncResult: syncActions.batchSyncResult,
    syncRepositories: syncActions.syncRepositories,
    stage: wtFileActions.stage,
    stageHistory: wtFileActions.stageHistory,
    switchBranch: gitActions.switchBranch,
    openBranchActions: gitActions.openBranchActions,
    openCommitActions: gitActions.openCommitActions,
    openStashActions: gitActions.openStashActions,
    openStashSave: gitActions.openStashSave,
    confirmStash: gitActions.confirmStash,
    branchFromStash: gitActions.branchFromStash,
    saveFile: wtFileActions.saveFile,
    organizeFiles: wtFileActions.organizeFiles,
    clearDialogError,
    onRefActions: gitActions.onRefActions,
    closeMenu,
    chooseMenuAction,
    copyText: gitActions.copyText,
    openAction,
    confirmDialog: gitActions.confirmDialog,
    confirmPublish: syncActions.confirmPublish,
    cancelDialog,
  }
}

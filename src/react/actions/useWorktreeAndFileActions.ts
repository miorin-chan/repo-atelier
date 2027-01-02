/**
 * Worktree creation/removal, index staging/history, and file editing actions.
 */

import { useCallback } from 'react'
import type { MutableRefObject } from 'react'
import type { EditableFile } from '../../core/edit.js'
import type { FileAction } from '../../core/files.js'
import type {
  Api,
  ApiFailure,
  RepositoryCapabilities,
  StageHistoryAction,
  StageRequest,
  WorktreeCreateRequest,
  WorktreeInfo,
  WorktreeRemovalAction,
  WorktreeRequest,
} from '../api.js'
import type { SaveOutcome } from '../detail/FileView.jsx'
import type { OrganizeOutcome } from '../detail/organize.js'
import { errorMessage } from '../format.js'
import type { PanelState } from '../state.js'
import type { Translate } from '../translate.js'
import { worktreeActionReason, worktreeNeedsRefresh } from '../worktrees.js'
import { retiredWrite } from '../writeProtection.js'
import type {
  MenuPoint,
  MenuReturn,
  Notice,
  RefMenuTarget,
  RepoDialogRequest,
  RepoWrite,
  RepoWriteSettled,
  RunRepoWrite,
} from './types.js'

interface UseWorktreeAndFileActionsParams {
  api: Api
  scopeId: string
  stateRef: MutableRefObject<PanelState>
  sessionRef: MutableRefObject<string>
  writeRootRef: MutableRefObject<string | null>
  inFlightRef: MutableRefObject<Map<string, RepoWrite>>
  menuReturnRef: MutableRefObject<MenuReturn | null>
  capabilities: RepositoryCapabilities | null
  dialog: RepoDialogRequest | null
  dialogError: ApiFailure | null
  setDialog: (next: RepoDialogRequest | null) => void
  setDialogError: (error: ApiFailure | null) => void
  setMenu: (next: RefMenuTarget | null) => void
  setNotice: (notice: Notice | null, repo: string | null) => void
  refresh: (requester: string, repo: string | null, keepNotice?: boolean) => void
  onIndexChange: (repo: string) => void
  onWorktreeChange: (repo: string, createdPath?: string) => void
  clearBranches: () => void
  abortBranches: () => void
  restoreFocus: (cancelled?: boolean) => void
  runRepoWrite: RunRepoWrite
  t: Translate
}

export function useWorktreeAndFileActions({
  api,
  scopeId,
  stateRef,
  sessionRef,
  writeRootRef,
  inFlightRef,
  menuReturnRef,
  capabilities,
  dialog,
  dialogError,
  setDialog,
  setDialogError,
  setMenu,
  setNotice,
  refresh,
  onIndexChange,
  onWorktreeChange,
  clearBranches,
  abortBranches,
  restoreFocus,
  runRepoWrite,
  t,
}: UseWorktreeAndFileActionsParams) {
  const openWorktreeCreate = useCallback((restore: () => void): void => {
    const repo = stateRef.current.repo
    if (repo === null || capabilities?.worktreeCreate !== true || inFlightRef.current.has(repo)) return
    menuReturnRef.current = { element: null, domain: 'worktree', restore }
    setDialogError(null)
    setDialog({ domain: 'worktree', kind: 'create', repo, commitBased: capabilities.workingCopy === 'commit' })
  }, [capabilities, inFlightRef, menuReturnRef, setDialog, setDialogError, stateRef])

  const openWorktreeActions = useCallback((
    tree: WorktreeInfo,
    sessionPath: string | null | undefined,
    point: MenuPoint,
    restore: () => void,
  ): void => {
    if (capabilities === null) return
    const commitBased = capabilities.workingCopy === 'commit'
    const actions: WorktreeRemovalAction[] = commitBased ? ['forget', 'remove'] : ['remove']
    const disabledActions = Object.fromEntries(actions.flatMap(action => {
      const reason = worktreeActionReason(action, tree, sessionPath, capabilities)
      return reason === undefined ? [] : [[action, t(reason)]]
    }))
    menuReturnRef.current = { element: null, domain: 'worktree', restore }
    setMenu({
      domain: 'worktree',
      kind: 'worktree',
      name: tree.name,
      detail: tree.path,
      tree,
      commitBased,
      actions,
      disabledActions,
      x: point.clientX,
      y: point.clientY,
    })
  }, [capabilities, menuReturnRef, setMenu, t])

  const confirmWorktree = useCallback((create?: WorktreeCreateRequest): void => {
    if (dialog?.domain !== 'worktree' || stateRef.current.repo !== dialog.repo || (dialog.commitBased && retiredWrite(dialogError))) return
    const request: WorktreeRequest | undefined = dialog.kind === 'create'
      ? create
      : {
        action: dialog.kind,
        worktree: dialog.tree.path,
        ...(dialog.commitBased ? { expectedName: dialog.tree.name } : {
          expectedBranch: dialog.tree.branch,
          expectedHead: dialog.tree.branch === null ? dialog.tree.head ?? undefined : undefined,
        }),
      }
    const repo = dialog.repo
    if (request === undefined || inFlightRef.current.has(repo)) return
    setDialogError(null)
    setNotice(null, repo)
    void runRepoWrite(repo, 'worktree', request.action, () => api.worktree(repo, request), run => {
      if (sessionRef.current !== scopeId) return
      if (!run.ok && dialog.commitBased && retiredWrite(run.error)) refresh('readback', repo, true)
      else if (run.ok || worktreeNeedsRefresh(run.error.code)) {
        onWorktreeChange(repo, run.ok && request.action === 'create' ? run.value.path : undefined)
      }
      const current = stateRef.current.repo === repo
      if (!run.ok) {
        if (current) setDialogError(run.error)
        return
      }
      if (current) {
        abortBranches()
        clearBranches()
        setDialog(null)
      }
      const key = request.action === 'create' ? 'worktree.created'
        : request.action === 'forget' ? 'worktree.forgotten' : 'worktree.removed'
      setNotice({ tone: 'info', text: t(key, { path: run.value.path }), domain: 'worktree' }, repo)
      if (current) restoreFocus()
    })
  }, [abortBranches, api, clearBranches, dialog, dialogError, inFlightRef, onWorktreeChange, refresh, restoreFocus, runRepoWrite, scopeId, sessionRef, setDialog, setDialogError, setNotice, stateRef, t])

  const runStageWrite = useCallback(async (
    action: string,
    execute: (repo: string) => Promise<unknown>,
    successKey: string,
  ): Promise<boolean> => {
    const repo = writeRootRef.current
    if (capabilities?.stageOps !== true || repo === null || inFlightRef.current.has(repo)) return false
    const needsRefresh = (run: RepoWriteSettled<unknown>): boolean => (
      run.ok || ['stale-diff', 'stage-history-stale', 'stage-history-unavailable'].includes(run.error.code ?? '')
    )
    setNotice(null, repo)
    const result = await runRepoWrite(repo, 'stage', action, () => execute(repo), run => {
      if (sessionRef.current !== scopeId) return
      const reread = needsRefresh(run)
      if (reread) onIndexChange(repo)
      if (writeRootRef.current !== repo) return
      if (reread) refresh('stage', repo)
      setNotice(run.ok
        ? { tone: 'info', text: t(successKey) }
        : { tone: 'error', text: errorMessage(t, run.error) }, repo)
    })
    return result.started && needsRefresh(result)
  }, [capabilities, inFlightRef, onIndexChange, refresh, runRepoWrite, scopeId, sessionRef, setNotice, t, writeRootRef])

  const stage = useCallback((target: StageRequest): Promise<boolean> => (
    runStageWrite(target.scope, repo => api.stage(repo, target), target.scope === 'staged' ? 'stage.unstaged' : 'stage.staged')
  ), [api, runStageWrite])

  const stageHistory = useCallback((action: StageHistoryAction, id: string): Promise<boolean> => (
    runStageWrite(action, repo => api.stageHistory(repo, action, id), action === 'undo' ? 'stage.undone' : 'stage.redone')
  ), [api, runStageWrite])

  const saveFile = useCallback(async (file: EditableFile): Promise<SaveOutcome> => {
    const repo = writeRootRef.current
    if (repo === null || capabilities?.fileEdit !== true) return { status: 'busy' }
    const run = await runRepoWrite(repo, 'edit', 'save', () => api.saveFile(repo, file), result => {
      if (sessionRef.current !== scopeId) return
      if (result.ok) refresh('edit', repo)
      else if (capabilities.workingCopy === 'commit' && retiredWrite(result.error)) refresh('readback', repo, true)
    })
    if (!run.started) return { status: 'busy' }
    return run.ok ? { status: 'saved', version: run.value.version } : { status: 'failed', error: run.error }
  }, [api, capabilities, refresh, runRepoWrite, scopeId, sessionRef, writeRootRef])

  const organizeFiles = useCallback(async (action: FileAction): Promise<OrganizeOutcome> => {
    const repo = writeRootRef.current
    if (repo === null || capabilities?.fileEdit !== true) return { status: 'busy' }
    const run = await runRepoWrite(repo, 'edit', 'organize', () => api.organizeFiles(repo, action), result => {
      if (sessionRef.current !== scopeId) return
      if (result.ok && result.value.outcome !== 'confirm') refresh('edit', repo)
      else if (!result.ok && capabilities.workingCopy === 'commit' && retiredWrite(result.error)) refresh('readback', repo, true)
    })
    if (!run.started) return { status: 'busy' }
    return run.ok ? { status: 'answered', answer: run.value } : { status: 'failed', error: run.error }
  }, [api, capabilities, refresh, runRepoWrite, scopeId, sessionRef, writeRootRef])

  return {
    openWorktreeCreate,
    openWorktreeActions,
    confirmWorktree,
    stage,
    stageHistory,
    saveFile,
    organizeFiles,
  }
}

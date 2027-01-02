/**
 * Modal dialogs, floating ref/commit/change action menus, and ref/name
 * browsers rendered above the version control panel.
 */

import type { Api, ApiFailure, BranchesAnswer, CommitNode, RepositoryCapabilities, RepositoryInfo, WorktreeInfo } from './api.js'
import type { DiscoveryTruncation } from '../core/repository-config-limits.js'
import { BranchDialog } from './BranchDialogs.jsx'
import { ChangeTargetDialog } from './ChangeTargetDialog.jsx'
import { CommitDialog } from './CommitDialog.jsx'
import { Dialog } from './Dialog.jsx'
import { NameBrowser } from './NameBrowser.jsx'
import { NameDialog } from './NameDialog.jsx'
import { PublishDialog } from './PublishDialog.jsx'
import { RefActionsMenu } from './RefActionsMenu.jsx'
import { RefBrowser } from './RefBrowser.jsx'
import { RefOperationDialog } from './RefOperationDialog.jsx'
import { RepositoryConfigDialog } from './RepositoryConfigDialog.jsx'
import { RevisionDialog } from './RevisionDialog.jsx'
import { SnapshotDialog } from './SnapshotDialog.jsx'
import { StashDialog } from './StashDialog.jsx'
import { WorktreeDialog } from './WorktreeDialog.jsx'
import { errorMessage, shortChangeId } from './format.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'
import type { RepoActions } from './useRepoActions.js'

export interface RepoDialogsProps {
  api: Api
  actions: RepoActions
  repositoriesCwd: string | null | undefined
  repositoriesList: RepositoryInfo[]
  repositoriesTruncation: DiscoveryTruncation | null
  manageCurrentRepositories: boolean
  onCloseRepositoryManagement: () => void
  onRepositoriesSaved: () => void
  branches: readonly BranchesAnswer['branches'][number][]
  branchesStatus: string
  branchesError: ApiFailure | null
  branchesTruncated: boolean
  loadBranches: () => void
  worktrees: readonly WorktreeInfo[]
  commits: CommitNode[]
  repo: string | null
  tileAnchorActions: boolean
  showCurrentHead: boolean
  baseCapabilities: RepositoryCapabilities | null
  capabilities: RepositoryCapabilities | null
  newChangeHead: string | null
  colocatedWorkingCopy: boolean
  confirmingGit: boolean
  gitReviewAvailable: boolean
  gitStale: boolean
  onReviewGit: () => void
  onRefreshMissingStash: (repo: string) => void
  onLocateName: (sha: string) => void
  onLocateFromRefBrowser: (sha: string) => void
  hasMoreLog: boolean
  loadingMoreLog: boolean
  loadMoreLog: () => void
  t: Translate
  locale?: string
}

/** Render the panel's active action menu, modal dialog, and ref/name browser. */
export function RepoDialogs({
  api,
  actions,
  repositoriesCwd,
  repositoriesList,
  repositoriesTruncation,
  manageCurrentRepositories,
  onCloseRepositoryManagement,
  onRepositoriesSaved,
  branches,
  branchesStatus,
  branchesError,
  branchesTruncated,
  loadBranches,
  worktrees,
  commits,
  repo,
  tileAnchorActions,
  showCurrentHead,
  baseCapabilities,
  capabilities,
  newChangeHead,
  colocatedWorkingCopy,
  confirmingGit,
  gitReviewAvailable,
  gitStale,
  onReviewGit,
  onRefreshMissingStash,
  onLocateName,
  onLocateFromRefBrowser,
  hasMoreLog,
  loadingMoreLog,
  loadMoreLog,
  t,
  locale,
}: RepoDialogsProps) {
  const dialogCommon = {
    error: actions.dialogError,
    busy: actions.dialogWriting,
    blocked: actions.repoBusy && !actions.dialogWriting,
    onCancel: actions.cancelDialog,
    t,
  }
  const actionsMenu = actions.menu && (
    <RefActionsMenu
      target={actions.menu}
      busy={actions.menu.domain === 'sync'
        ? actions.menu.scope === 'all' ? actions.batchSyncing
          : actions.menu.repo !== null && actions.inFlight.has(actions.menu.repo)
        : actions.repoBusy}
      t={t}
      onChoose={actions.chooseMenuAction}
      onClose={actions.closeMenu}
    />
  )

  return (
    <>
      {manageCurrentRepositories ? (
        <RepositoryConfigDialog
          api={api}
          cwd={repositoriesCwd}
          repositories={repositoriesList}
          truncation={repositoriesTruncation}
          onCancel={onCloseRepositoryManagement}
          onSaved={onRepositoriesSaved}
          t={t}
          locale={locale}
        />
      ) : null}
      {actionsMenu && actions.browser?.domain === 'name' ? (
        <div className="vcs-ref-browser-menu" onKeyDown={event => {
          if (event.key !== 'Tab') return
          event.preventDefault()
          event.stopPropagation()
          actions.closeMenu(true)
        }}>{actionsMenu}</div>
      ) : actionsMenu}
      {actions.dialog === null ? null : actions.dialog.domain === 'branch' ? (
        <BranchDialog
          key={`${actions.dialog.kind}:${actions.dialog.branch}`}
          {...dialogCommon}
          api={api}
          request={actions.dialog}
          branches={branches}
          loadBranches={(tileAnchorActions ? baseCapabilities : capabilities)?.branchSwitch === true ? loadBranches : undefined}
          onClearError={actions.clearDialogError}
          onConfirm={actions.confirmDialog}
        />
      ) : actions.dialog.domain === 'sync' ? (
        <PublishDialog
          key={actions.dialog.repo}
          {...dialogCommon}
          blocked={actions.inFlight.has(actions.dialog.repo) && !actions.dialogWriting}
          api={api}
          repo={actions.dialog.repo}
          onConfirm={actions.confirmPublish}
        />
      ) : actions.dialog.domain === 'refs' ? (
        actions.dialog.kind === 'browse' ? null : actions.dialog.kind === 'form' ? (
          <RefOperationDialog {...dialogCommon} key={`${actions.dialog.action}:${actions.dialog.target.name}`}
            api={api} repo={actions.dialog.repo} target={actions.dialog.target} expected={actions.dialog.expected}
            created={actions.dialog.created} action={actions.dialog.action} onClearError={actions.clearDialogError} onConfirm={actions.confirmRef} />
        ) : (
          <Dialog titleId="vcs-ref-lookup" title={actions.dialog.target.name} busy={false}
            onCancel={actions.cancelDialog} onSubmit={() => {}}>
            {actions.dialogError ? <p role="alert" className="vcs-dialog-error">{errorMessage(t, actions.dialogError)}</p>
              : <p role="status" className="vcs-dialog-busy">{t('branch.working')}</p>}
            <div className="vcs-dialog-actions"><Button onClick={actions.cancelDialog}>{t('branch.cancel')}</Button></div>
          </Dialog>
        )
      ) : actions.dialog.domain === 'name' ? (
        actions.dialog.kind === 'browse' ? null : (
          <NameDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale} onRefusal={actions.onGuardRefusal}
            onConfirm={actions.confirmName} onClearError={actions.clearDialogError} onDraft={actions.saveNameDraft} />
        )
      ) : actions.dialog.domain === 'revision' ? (
        <RevisionDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale}
          onRefusal={colocatedWorkingCopy ? actions.onGuardRefusal : undefined}
          commits={commits} onConfirm={actions.confirmRevision} />
      ) : actions.dialog.domain === 'change' && actions.dialog.kind === 'snapshot' ? (
        <SnapshotDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale}
          invalidated={confirmingGit && gitStale}
          onReviewGit={gitReviewAvailable && confirmingGit ? onReviewGit : undefined}
          onConfirm={actions.confirmSnapshot} />
      ) : actions.dialog.domain === 'change' && actions.dialog.kind !== 'new' ? (
        <ChangeTargetDialog {...dialogCommon} request={actions.dialog} api={api} locale={locale} onRefusal={actions.onGuardRefusal}
          onConfirm={actions.confirmChangeTarget} />
      ) : actions.dialog.domain === 'change' ? (
        <Dialog {...dialogCommon} titleId="vcs-new-change-title" title={t('change.new')} repo={actions.dialog.repo}
          canSubmit={newChangeHead === actions.dialog.impact.head} cancelAutofocus
          busyLabel={t('change.working')} confirmLabel={t('change.new')} onSubmit={actions.confirmChange}>
          <p className="vcs-dialog-text">{t('change.conflict', {
            workspace: actions.dialog.impact.workspace, id: shortChangeId(actions.dialog.impact.changeId),
          })}</p>
        </Dialog>
      ) : actions.dialog.domain === 'worktree' ? (
        <WorktreeDialog
          key={`${actions.dialog.repo}:${actions.dialog.kind}:${actions.dialog.kind === 'create' ? actions.dialog.detach ?? '' : ''}`}
          {...dialogCommon}
          request={actions.dialog}
          branches={branches.filter(branch => !branch.current && !branch.occupied
            && !worktrees.some(tree => tree.branch === branch.name))}
          branchesStatus={branchesStatus}
          branchesError={branchesError}
          branchesTruncated={branchesTruncated}
          loadBranches={loadBranches}
          onConfirm={actions.confirmWorktree}
        />
      ) : actions.dialog.domain === 'stash' ? (
        <StashDialog
          key={actions.dialog.kind === 'push' ? actions.dialog.repo : `${actions.dialog.kind}:${actions.dialog.stash.sha}`}
          {...dialogCommon}
          api={api}
          request={actions.dialog}
          onConfirm={actions.confirmStash}
          onBranch={actions.branchFromStash}
          onClearError={actions.clearDialogError}
          onMissing={onRefreshMissingStash}
          locale={locale}
        />
      ) : (
        <CommitDialog
          key={`${actions.dialog.kind}:${actions.dialog.sha}`}
          {...dialogCommon}
          request={actions.dialog}
          onClearError={actions.clearDialogError}
          onConfirm={actions.confirmDialog}
        />
      )}
      {actions.browser?.domain === 'name' ? (
        <div hidden={actions.browser !== actions.dialog}>
          <NameBrowser repo={actions.browser.repo} commits={commits} t={t} onCancel={actions.cancelDialog}
            suspended={actions.browser !== actions.dialog || actions.menu !== null} open={actions.openChangeActions}
            onLocate={sha => { actions.resetActionsUi(); onLocateName(sha) }}
            hasMore={hasMoreLog} loading={loadingMoreLog} loadMore={loadMoreLog} />
        </div>
      ) : actions.browser && (
        <div key="ref-browser" hidden={actions.browser !== actions.dialog}>
          <RefBrowser {...actions.browser.options} repo={actions.browser.repo} api={api} busy={actions.repoBusy}
            suspended={actions.browser !== actions.dialog} readOnly={!showCurrentHead && !tileAnchorActions}
            choices={actions.choices} onChoose={actions.chooseRef} t={t} onCancel={actions.cancelDialog}
            onLocate={sha => {
              if (!repo) return
              actions.resetActionsUi()
              onLocateFromRefBrowser(sha)
            }} />
        </div>
      )}
    </>
  )
}

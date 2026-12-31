/**
 * The ref and commit actions menu, shared by the header's branch control,
 * the local/remote branch and tag ref badges in the timeline and detail
 * toolbar, and the commit rows in the timeline.
 *
 * The caller names the target, its kind, its actionable entries, optional
 * per-action disable reasons, and where it opened; this component paints the
 * items inside a {@link PointMenu}, which reports how it closed so focus can
 * return to the control that opened it.
 */

import type { Translate } from './translate.js'

import { branchActionMeta } from './branch.js'
import type { BranchActionMeta } from './branch.js'
import { commitActionMeta } from './commit.js'
import type { CommitActionMeta } from './commit.js'
import { stashActionMeta } from './stash.js'
import { BATCH_MODE_KEYS, isBatchSyncMode, syncActionMeta } from './sync.js'
import type { SyncActionMeta } from './sync.js'
import type { RefMenuTarget } from './useRepoActions.js'
import type { RefChoice } from './ref-management.js'
import { PointMenu } from './PointMenu.jsx'
import { Tooltip } from './primitives.js'
import { BatchModeIcon, CheckIcon, RefBadge } from './ui.jsx'

/** Fallback menu dimensions before DOM measurement (used in headless harnesses). */
const MENU_WIDTH = 252
const ITEM_HEIGHT = 28
const EXTRA_HEIGHT = 72

/** Descriptor metadata of any one action of any one target kind. */
type AnyActionMeta = CommitActionMeta | BranchActionMeta | SyncActionMeta | NonNullable<ReturnType<typeof stashActionMeta>>

/** Look up descriptor metadata for one action of one target kind. */
function actionMeta(kind: RefMenuTarget['kind'], action: string): AnyActionMeta | undefined {
  if (kind === 'change') return undefined
  if (kind === 'commit') return commitActionMeta(action)
  if (kind === 'stash') return stashActionMeta(action)
  if (kind === 'sync') return syncActionMeta(action)
  return branchActionMeta(action)
}

function actionGroup(kind: RefMenuTarget['kind'], action: string) {
  if (kind !== 'change') return actionMeta(kind, action)?.group
  switch (action) {
    case 'bookmark': case 'advance': case 'tag': case 'advance-head': return 'names'
    case 'merge': case 'duplicate': case 'insertBefore': case 'insertAfter': return 'create'
    case 'rebase': case 'squash': case 'split': return 'rewrite'
    case 'revert': case 'abandon': return 'undo'
    case 'locate': case 'copy-name': case 'copy-id': case 'copy-change-id': return 'inspect'
    default: return 'change'
  }
}

/** The localized row label for one action of one target kind. */
function actionLabel(target: RefMenuTarget, action: string, t: Translate): string {
  if (target.kind === 'change') {
    switch (action) {
      case 'new': return t('change.fromHere')
      case 'edit': return t('change.edit')
      case 'describe': return t('change.describe')
      case 'merge': return t('change.merge')
      case 'bookmark': return t('name.createBookmark')
      case 'advance': return t('name.advanceHere')
      case 'advance-head': return t('name.advanceHead')
      case 'tag': return t('name.createTag')
      case 'locate': return t(target.locate !== target.target ? 'change.relocate' : 'tile.openTimeline')
      case 'copy-name': return t('name.copy')
      case 'copy-id': return t('commit.copySha')
      case 'copy-change-id': return t('commit.copyChangeId')
      default: return t(`revision.${action}`)
    }
  }
  if (target.kind === 'worktree') {
    return t(action === 'forget' ? 'worktree.forgetWorkspace'
      : target.commitBased ? 'worktree.removeWorkspace' : 'worktree.removeWorktree')
  }
  if (target.kind === 'sync' && target.batch !== undefined) {
    return t(isBatchSyncMode(action) ? BATCH_MODE_KEYS[action].menu : 'all.menuPullRebaseOnce')
  }
  if (target.kind === 'sync') {
    const meta = syncActionMeta(action)
    return meta === undefined ? action : t(meta.labelKey)
  }
  const key = actionMeta(target.kind, action)?.labelKey
  return key === undefined ? action : t(key)
}

/** Target, busy state, and callbacks of the open actions menu. */
export interface RefActionsMenuProps {
  target: RefMenuTarget | null
  busy: boolean
  t: Translate
  onChoose: (action: string) => void
  onClose: (restoreFocus: boolean) => void
}

/** Render the open ref or commit actions menu. */
export function RefActionsMenu({ target, busy, t, onChoose, onClose }: RefActionsMenuProps) {
  if (target === null) return null

  const menuLabel = target.kind === 'change' ? t('change.actions', { id: target.name }) : target.kind === 'worktree'
    ? t('worktree.actions', { name: target.name })
    : target.kind === 'sync'
    ? (target.scope === 'all' ? t('all.syncMenuLabel') : t('sync.menuLabel', { target: target.name }))
    : target.kind === 'commit'
    ? t('commit.menuLabel', { sha: target.name })
    : target.kind === 'stash'
    ? t('stash.rowLabel', { selector: target.stash.selector, message: target.stash.message || t('stash.untitled') })
    : target.kind === 'tag'
      ? t('tag.menuLabel', { tag: target.name })
      : t('branch.menuLabel', { branch: target.name })

  const batch = target.kind === 'sync' ? target.batch : undefined
  const choices: RefChoice<string>[] = target.domain === 'refs' ? target.choices : target.actions.map(id => ({
    id, label: actionLabel(target, id, t), disabled: target.disabledActions?.[id],
    danger: target.kind === 'worktree' ? id === 'remove'
      : target.kind === 'change' ? id === 'abandon' : actionMeta(target.kind, id)?.destructive,
  }))
  const item = ({ id: action, label, danger, disabled: reason }: RefChoice<string>) => {
    // Keep display and clipboard actions available during a write.
    const mode = batch !== undefined && isBatchSyncMode(action) ? action : null
    const readOnly = (target.domain === 'refs' || target.domain === 'change')
      && (action === 'details' || action === 'locate' || action === 'copy-name' || action === 'copy-id' || action === 'copy-change-id')
    const disabledReason = mode !== null ? undefined
      : reason ?? ((target.kind === 'worktree' || target.kind === 'sync') && busy ? t('error.busy') : undefined)
    const disabled = mode === null && ((busy && !readOnly) || disabledReason !== undefined)
    return (
      <Tooltip
        label={disabledReason ?? label}
        side="right"
        delayMs={disabledReason === undefined ? 350 : 200}
        onlyWhenClipped={disabledReason === undefined}
        maxWidth={320}
      >
        <button
          type="button"
          role={mode === null ? 'menuitem' : 'menuitemradio'}
          className={`vcs-menu-item vcs-ref-ops-item${danger ? ' vcs-ref-ops-danger' : ''}`}
          data-ops-item=""
          data-change-action={target.kind === 'change' ? action : undefined}
          aria-checked={mode === null ? undefined : mode === batch?.mode}
          aria-disabled={disabled ? 'true' : undefined}
          aria-description={disabledReason}
          onClick={() => { if (!disabled) onChoose(action) }}
        >
          {mode === null ? null : <BatchModeIcon mode={mode} />}
          <span className="vcs-menu-item-name">{label}</span>
          {mode !== null && mode === batch?.mode ? <CheckIcon /> : null}
          {target.kind === 'worktree' && disabledReason !== undefined ? (
            <span className="vcs-worktree-action-reason" aria-hidden="true">{disabledReason}</span>
          ) : null}
        </button>
      </Tooltip>
    )
  }

  return (
    <PointMenu
      point={target}
      estimate={{ width: MENU_WIDTH, height: choices.length * ITEM_HEIGHT + EXTRA_HEIGHT }}
      label={menuLabel}
      kind={target.kind}
      onClose={onClose}
    >
      <p className="vcs-ref-ops-title">
        {target.kind === 'stash'
          ? <RefBadge reference={{ kind: 'stash', name: target.stash.selector }} />
          : <span className="vcs-ref-ops-name">{target.name}</span>}
        {target.kind === 'stash' ? (
          <Tooltip label={target.stash.message || t('stash.untitled')} side="top" delayMs={350} onlyWhenClipped maxWidth={360}>
            <span className="vcs-ref-ops-detail">{target.stash.message || t('stash.untitled')}</span>
          </Tooltip>
        ) : (target.kind === 'commit' || target.kind === 'change' || target.kind === 'worktree' || target.kind === 'sync') && target.detail ? (
          <Tooltip label={target.detail} side="top" delayMs={350} onlyWhenClipped maxWidth={360}>
            <span className="vcs-ref-ops-detail">{target.detail}</span>
          </Tooltip>
        ) : null}
        {target.kind === 'branch' && target.current ? <span className="vcs-ref-ops-current">{t('branch.current')}</span> : null}
        {target.kind === 'remote' ? <span className="vcs-ref-ops-remote">{t('branch.remoteTag')}</span> : null}
      </p>
      {target.kind === 'change' && target.hint && (
        <p className="vcs-change-scope" role="status">{target.hint}</p>
      )}
      {batch === undefined ? choices.map((choice, index) => {
        const group = actionGroup(target.kind, choice.id)
        const previousGroup = index > 0 ? actionGroup(target.kind, choices[index - 1].id) : group
        return (
          <div key={choice.id}>
            {index > 0 && group !== previousGroup ? <div className="vcs-ref-ops-sep" role="separator" /> : null}
            {item(choice)}
          </div>
        )
      }) : (
        <>
          {/* The modes pick the next left click; the one-off commands below run now. The group is named
              for assistive tech only: a visible heading would stack under the menu's own title. */}
          <div role="group" aria-label={t('all.modeHeading')}>
            {choices.filter(row => isBatchSyncMode(row.id)).map(row => <div key={row.id}>{item(row)}</div>)}
          </div>
          <div className="vcs-ref-ops-sep" role="separator" />
          {choices.filter(row => !isBatchSyncMode(row.id)).map(row => <div key={row.id}>{item(row)}</div>)}
        </>
      )}
    </PointMenu>
  )
}

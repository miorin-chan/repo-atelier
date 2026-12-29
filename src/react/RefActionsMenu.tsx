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
import { tagActionMeta } from './tag.js'
import type { TagActionMeta } from './tag.js'
import { stashActionMeta } from './stash.js'
import { BATCH_MODE_KEYS, isBatchSyncMode, syncActionMeta } from './sync.js'
import type { SyncActionMeta } from './sync.js'
import type { RefMenuTarget } from './useRepoActions.js'
import { PointMenu } from './PointMenu.jsx'
import { Tooltip } from './primitives.js'
import { BatchModeIcon, CheckIcon, RefBadge } from './ui.jsx'

/** Fallback menu dimensions before DOM measurement (used in headless harnesses). */
const MENU_WIDTH = 252
const ITEM_HEIGHT = 28
const EXTRA_HEIGHT = 72

/** Descriptor metadata of any one action of any one target kind. */
type AnyActionMeta = CommitActionMeta | TagActionMeta | BranchActionMeta | SyncActionMeta | NonNullable<ReturnType<typeof stashActionMeta>>

/** Look up descriptor metadata for one action of one target kind. */
function actionMeta(kind: RefMenuTarget['kind'], action: string): AnyActionMeta | undefined {
  if (kind === 'commit') return commitActionMeta(action)
  if (kind === 'tag') return tagActionMeta(action)
  if (kind === 'stash') return stashActionMeta(action)
  if (kind === 'sync') return syncActionMeta(action)
  return branchActionMeta(action)
}

/** The localized row label for one action of one target kind. */
function actionLabel(target: RefMenuTarget, action: string, t: Translate): string {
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
  if (target.kind === 'branch' && action === 'merge') {
    return t('branch.merge', { branch: target.name })
  }
  if (target.kind === 'branch' && action === 'rebase') {
    return t('branch.rebase', { branch: target.name })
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

  const menuLabel = target.kind === 'worktree'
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
  const item = (action: string) => {
    const label = actionLabel(target, action, t)
    const meta = actionMeta(target.kind, action)
    const destructive = target.kind === 'worktree' ? action === 'remove' : meta?.destructive === true
    // A mode changes no repository, so it stays available while a batch runs.
    const mode = batch !== undefined && isBatchSyncMode(action) ? action : null
    const disabledReason = mode !== null ? undefined
      : target.disabledActions?.[action] ?? ((target.kind === 'worktree' || target.kind === 'sync') && busy ? t('error.busy') : undefined)
    const disabled = mode === null && (busy || disabledReason !== undefined)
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
          className={`vcs-menu-item vcs-ref-ops-item${destructive ? ' vcs-ref-ops-danger' : ''}`}
          data-ops-item=""
          aria-checked={mode === null ? undefined : mode === batch?.mode}
          aria-disabled={disabled ? 'true' : undefined}
          aria-description={target.kind === 'worktree' || target.kind === 'sync' ? disabledReason : undefined}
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
      estimate={{ width: MENU_WIDTH, height: target.actions.length * ITEM_HEIGHT + EXTRA_HEIGHT }}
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
        ) : (target.kind === 'commit' || target.kind === 'worktree' || target.kind === 'sync') && target.detail ? (
          <Tooltip label={target.detail} side="top" delayMs={350} onlyWhenClipped maxWidth={360}>
            <span className="vcs-ref-ops-detail">{target.detail}</span>
          </Tooltip>
        ) : null}
        {target.kind === 'branch' && target.current ? <span className="vcs-ref-ops-current">{t('branch.current')}</span> : null}
        {target.kind === 'remote' ? <span className="vcs-ref-ops-remote">{t('branch.remoteTag')}</span> : null}
      </p>
      {batch === undefined ? target.actions.map((action, index) => {
        const group = actionMeta(target.kind, action)?.group
        const previousGroup = index > 0 ? actionMeta(target.kind, target.actions[index - 1])?.group : group
        return (
          <div key={action}>
            {index > 0 && group !== previousGroup ? <div className="vcs-ref-ops-sep" role="separator" /> : null}
            {item(action)}
          </div>
        )
      }) : (
        <>
          {/* The modes pick the next left click; the one-off commands below run now. The group is named
              for assistive tech only: a visible heading would stack under the menu's own title. */}
          <div role="group" aria-label={t('all.modeHeading')}>
            {target.actions.filter(isBatchSyncMode).map(action => <div key={action}>{item(action)}</div>)}
          </div>
          <div className="vcs-ref-ops-sep" role="separator" />
          {target.actions.filter(action => !isBatchSyncMode(action)).map(action => <div key={action}>{item(action)}</div>)}
        </>
      )}
    </PointMenu>
  )
}

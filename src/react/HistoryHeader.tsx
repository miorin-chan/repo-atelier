/**
 * The History column's header. Its title row names the repository the
 * history belongs to, after the names of folded columns. Its tools row starts
 * with one unified checkout/branch + sync segmented pill (or the checkout
 * pill plus Jujutsu bookmarks) and the panel's message, and ends with the
 * more-actions menu (refresh, plus repository management when Repositories
 * is folded).
 *
 * One menu trigger carries both the active checkout summary (branch name,
 * sibling worktree preview, multi-worktree count, or Jujutsu working copy)
 * and the single floating menu for history range, worktrees/workspaces, and
 * (when a single default Git worktree is switchable) local branches. When a
 * single protected Git worktree sits alongside local branches, the worktree
 * section collapses to its header with "+ New" so branch rows keep the menu
 * height. Right-click or Shift+F10 on the trigger still hands a writable
 * current branch straight to the shared ref-actions menu.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentPropsWithoutRef, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import type { Translate } from './translate.js'

import type {
  ApiFailure, BranchesAnswer, HistoryRange, RepositoryCapabilities, RepositoryInfo, StatusBranch, StatusData,
  WorktreeInfo, WorktreeRemovalAction,
} from './api.js'
import type { MenuPoint, Notice, RefEntry, RepoWrite } from './useRepoActions.js'
import type { RefActionsHandler } from './history/Timeline.jsx'
import {
  AheadBehind, AllRepositoriesIcon, BranchIcon, CheckIcon, FilterIcon, LockIcon, MoreIcon, PlusIcon, RefreshIcon,
  HistoryIcon, IconButton, RefBadge, SettingsIcon, SyncButton, Turning, WorkingCopyBadge,
} from './ui.jsx'
import { ColumnHeader } from './ColumnHeader.jsx'
import type { FoldedColumn } from './ColumnHeader.jsx'
import { RepositoryName } from './RepositoryName.jsx'
import { errorMessage, formatCount, formatPlural, sessionRelativePath, shortChangeId } from './format.js'
import { anchorMenuPoint, isContextMenuKey } from './keys.js'
import { writeReason } from './overview/directActions.js'
import { Tooltip, type ShortcutHint, type TooltipSide } from './primitives.js'
import { menuPosition, useFloatingMenu } from './useFloatingMenu.js'
import type { MenuPosition } from './useFloatingMenu.js'
import { workingCopyLabel, worktreeActionReason, worktreeRefLabel } from './worktrees.js'

/** Ref badges shown in the header before the rest are left to the timeline. */
const HEADER_REFS = 3

/** Width of the header menus in CSS pixels. */
const MENU_WIDTH = 260
const MORE_MENU_WIDTH = 220

/** Focusable controls traversed by ArrowUp/ArrowDown inside the checkout menu. */
const MENU_ITEMS = '[aria-checked], .vcs-worktree-create'

/** One local branch as the header menu lists it. */
type BranchChoice = BranchesAnswer['branches'][number]

/** Open the shared ref-actions menu for one branch. */
type BranchActionHandler = (entry: RefEntry, point: MenuPoint, returnElement?: HTMLElement | null) => void

/** Open the worktree actions menu for one checkout. */
type WorktreeActionHandler = (
  tree: WorktreeInfo,
  sessionPath: string | null | undefined,
  point: MenuPoint,
  restore: () => void,
) => void

/** Compact segmented range switch; `←` / `→` move between its segments. */
function RangeSwitch({
  options, value, onChange, label, t,
}: {
  options: readonly HistoryRange[]
  value: string
  onChange: (value: string) => void
  label: string
  t: Translate
}) {
  const moveSegment = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const radios = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])
    const index = radios.indexOf(event.currentTarget)
    if (index < 0 || radios.length < 2) return
    event.preventDefault()
    event.stopPropagation()
    const next = event.key === 'ArrowRight'
      ? (index + 1) % radios.length
      : (index - 1 + radios.length) % radios.length
    radios[next]?.focus()
  }
  return (
    <div className="vcs-picker-range" role="group" aria-label={label}>
      {options.map(option => (
        <Tooltip key={option.value} label={t(option.title)} side="bottom" delayMs={250} maxWidth={300}>
          <button
            type="button"
            role="menuitemradio"
            className="vcs-range-option"
            tabIndex={-1}
            aria-checked={option.value === value}
            onClick={() => { if (option.value !== value) onChange(option.value) }}
            onKeyDown={moveSegment}
          >
            {t(option.label)}
          </button>
        </Tooltip>
      ))}
    </div>
  )
}

interface PickerItemProps extends ComponentPropsWithoutRef<'button'> {
  checked: boolean
  detail?: string | null
  badge?: string
  tooltipSide?: TooltipSide
  tooltipDelayMs?: number
  tooltipMaxWidth?: number
  tooltipOnlyWhenClipped?: boolean
}

/** Compact selectable row shared by the worktree and branch sections. */
function PickerItem({
  checked, detail, badge, className, children, role = 'menuitemradio', title,
  tooltipSide = 'right', tooltipDelayMs = 400, tooltipMaxWidth = 360, tooltipOnlyWhenClipped = false,
  ...buttonProps
}: PickerItemProps) {
  return (
    <Tooltip
      label={title}
      side={tooltipSide}
      delayMs={tooltipDelayMs}
      maxWidth={tooltipMaxWidth}
      onlyWhenClipped={tooltipOnlyWhenClipped}
    >
      <button
        {...buttonProps}
        type="button"
        role={role}
        className={className ? `vcs-menu-item ${className}` : 'vcs-menu-item'}
        tabIndex={-1}
        aria-checked={checked}
      >
        <span className="vcs-menu-item-name">{children}</span>
        {detail ? <span className="vcs-picker-item-detail">{detail}</span> : null}
        {badge ? <span className="vcs-picker-item-badge">{badge}</span> : null}
        {checked ? <CheckIcon /> : null}
      </button>
    </Tooltip>
  )
}

/**
 * The History header's inputs. `refreshing` is a refresh the refresh button
 * started; `activeWrite` names the write in flight, so a sync keeps its icon
 * turning from the click until the counts it settles are back, and a branch
 * switch or branch action shows on the checkout control.
 */
export interface HistoryHeaderProps {
  /** The folded columns to the left of History. */
  folded?: readonly FoldedColumn[]
  /** Optional host-supplied actions at the end of the title row, before the layout control. */
  repositoryActions?: ReactNode
  /** The panel's layout control, when this is the rightmost shown column. */
  layout?: ReactNode
  /** How the diffs below are drawn, in the place the file layer has its own Render menu. */
  render?: ReactNode
  gitView?: ReactNode
  onSnapshot?: ((trigger: HTMLButtonElement) => void) | undefined
  repository: Pick<RepositoryInfo, 'name' | 'path' | 'worktrees'> | null
  cwd: string | null | undefined
  status: StatusData | null
  capabilities: RepositoryCapabilities | null
  refMode: string
  onRefMode: (ref: string) => void
  onRefresh: () => void
  refreshSnapshots?: 'none' | 'pure' | 'all'
  refreshing: boolean
  /** The host shortcut that runs the same refresh, named on the overflow menu's refresh item. */
  refreshShortcut?: ShortcutHint | undefined
  /** Manage repository discovery rules when Repositories is folded away. */
  onManageRepositories?: ((restoreFocus: () => void) => void) | undefined
  worktrees?: readonly WorktreeInfo[]
  checkedPaths?: readonly string[]
  onToggleWorktree: (path: string) => void
  onCreateWorktree: (restore: () => void) => void
  onWorktreeActions: WorktreeActionHandler
  repoBusy?: boolean
  activeWrite?: RepoWrite | null
  sessionPath?: string | null
  onNewChange?: (element: HTMLButtonElement) => void
  onSync: () => void
  onSyncMenu?: (point: MenuPoint, element: HTMLElement) => void
  branches?: readonly BranchChoice[]
  branchesStatus?: string
  branchesError?: ApiFailure | null
  branchesTruncated?: boolean
  onLoadBranches?: () => void
  onSwitchBranch?: (branch: string, expectedTip?: string) => void
  onBrowseRefs?: (element: HTMLElement) => void
  onOperations?: (() => void) | undefined
  onRelated?: (() => void) | undefined
  onWorkingCopyRef?: RefActionsHandler
  onBranchActions?: BranchActionHandler
  onRestoreFocus?: () => void
  notice?: Notice | null
  /** Repository count when looking at the read-only aggregate timeline. */
  allRepositoryCount?: number | null
  t: Translate
  locale?: string
}

interface CheckoutPickerProps extends Required<Pick<
  HistoryHeaderProps,
  | 'worktrees' | 'checkedPaths' | 'refMode' | 'onRefMode' | 'onToggleWorktree' | 'onCreateWorktree'
  | 'onWorktreeActions' | 'branches' | 'branchesStatus' | 'branchesTruncated' | 'onLoadBranches'
  | 'onSwitchBranch' | 'onBranchActions' | 'onRestoreFocus' | 't'
>>, Pick<HistoryHeaderProps, 'sessionPath' | 'branchesError' | 'locale'> {
  repositoryPath: string | null
  capabilities: RepositoryCapabilities | null
  branch: StatusBranch | null | undefined
  branchText: string
  workingCopy: StatusData['workingCopy']
  branchSwitchable: boolean
  syncable: boolean
  switching: boolean
  branchBusy: boolean
  repoBusy: boolean
  rangeFiltered: boolean
}

/**
 * The unified header checkout menu: one trigger button and one anchored menu
 * combining history range, worktrees/workspaces, and (for a switchable Git
 * checkout) local branches.
 */
function CheckoutPicker({
  repositoryPath, capabilities, worktrees, checkedPaths, sessionPath, branch, branchText, workingCopy,
  branchSwitchable, syncable, switching, branchBusy, repoBusy, refMode, rangeFiltered, onRefMode,
  onToggleWorktree, onCreateWorktree, onWorktreeActions, branches, branchesStatus, branchesError,
  branchesTruncated, onLoadBranches, onSwitchBranch, onBranchActions, onRestoreFocus, t, locale,
}: CheckoutPickerProps) {
  const [position, setPosition] = useState<MenuPosition | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const createRef = useRef<HTMLButtonElement | null>(null)
  const openedByKeyboardRef = useRef(false)
  const loadBranchesRef = useRef(onLoadBranches)
  loadBranchesRef.current = onLoadBranches
  const open = position !== null

  const commitBased = capabilities?.workingCopy === 'commit'
  const branchOps = capabilities?.branchOps === true
  const canCreate = capabilities?.worktreeCreate === true
  const checkedCount = checkedPaths.length
  const singleTree = checkedCount <= 1
    ? (worktrees.find(tree => tree.path === checkedPaths[0]) ?? worktrees[0])
    : undefined
  const isSiblingPreview = !commitBased && checkedCount === 1 && repositoryPath !== null && checkedPaths[0] !== repositoryPath
  const currentBranchName = branchSwitchable && branch?.detached !== true && typeof branch?.name === 'string'
    ? branch.name
    : null

  const ranges = capabilities?.ranges ?? []
  const menuRanges = branchSwitchable
    ? ranges.map(range => (range.value === 'HEAD' ? { ...range, label: 'history.head', title: 'history.headTitle' } : range))
    : ranges
  const currentRange = menuRanges.find(range => range.value === refMode)
  const worktreeLabel = t(commitBased ? 'worktree.workspaces' : 'top.worktrees')
  const worktreeSummary = t(commitBased ? 'worktree.workspaceSelection' : 'top.worktreeSelection', {
    count: formatCount(checkedCount, locale),
  })
  const createLabel = t(commitBased ? 'worktree.createWorkspace' : 'worktree.createWorktree')
  const keepOne = t(commitBased ? 'worktree.keepWorkspace' : 'top.keepWorktree')
  const disabledCreate = repoBusy ? t('error.busy') : !canCreate ? t('error.worktreeUnsupported') : undefined

  const removalActions: readonly WorktreeRemovalAction[] = commitBased ? ['forget', 'remove'] : ['remove']
  const removalCaps = {
    worktreeRemove: capabilities?.worktreeRemove === true,
    worktreeForget: capabilities?.worktreeForget === true,
  }
  // Collapse a single protected Git worktree to its section header (+ New) so local branches keep the menu height.
  const compactWorktrees = branchSwitchable && worktrees.length === 1
    && removalActions.every(action => worktreeActionReason(action, worktrees[0], sessionPath, removalCaps) !== undefined)

  const focusTrigger = useCallback(() => {
    triggerRef.current?.focus({ preventScroll: true })
  }, [])

  const close = useCallback((returnFocus: boolean, toNav = false) => {
    if (returnFocus && !toNav) focusTrigger()
    setPosition(null)
    if (returnFocus && toNav) onRestoreFocus()
  }, [focusTrigger, onRestoreFocus])

  // Ignore external scroll so toggling worktrees or range never dismisses the menu mid-interaction.
  const { onKeyDown: onMenuKeyDown, onBlur: onWrapBlur } = useFloatingMenu({
    open,
    menuRef,
    triggerRef,
    itemSelector: MENU_ITEMS,
    onClose: restore => { close(restore, false) },
    dismissOnScroll: false,
  })

  // Reload local branches whenever the menu opens in (or transitions into) a switchable Git state.
  const shouldLoadBranches = open && branchSwitchable
  useEffect(() => {
    if (shouldLoadBranches) loadBranchesRef.current()
  }, [shouldLoadBranches])

  // Move initial focus to the active branch (when switchable) or the active range / checked worktree.
  useEffect(() => {
    if (!open || (branchSwitchable && branchesStatus === 'loading')) return undefined
    const frame = requestAnimationFrame(() => {
      const menu = menuRef.current
      if (menu === null) return
      if (typeof document !== 'undefined' && menu.contains(document.activeElement) && document.activeElement !== menu) {
        return
      }
      const target = (branchSwitchable
        ? menu.querySelector<HTMLElement>('[data-branch-current="true"]')
          ?? menu.querySelector<HTMLElement>('[data-branch-item]')
        : null)
        ?? menu.querySelector<HTMLElement>('[aria-checked="true"]')
        ?? menu.querySelector<HTMLElement>('[aria-checked]')
        ?? menu
      target?.focus()
    })
    return () => { cancelAnimationFrame(frame) }
  }, [branchSwitchable, branchesStatus, open])

  const toggle = (event: MouseEvent<HTMLButtonElement> | undefined, keyboard = false) => {
    if (open) {
      close(true, !openedByKeyboardRef.current || (event !== undefined && event.detail > 0))
      return
    }
    openedByKeyboardRef.current = keyboard || (event !== undefined && event.detail === 0)
    setPosition(menuPosition(triggerRef.current, MENU_WIDTH))
  }

  const startCreate = () => {
    if (disabledCreate !== undefined) return
    close(false)
    onCreateWorktree(focusTrigger)
  }

  const openBranchOps = (entry: RefEntry, point: MenuPoint, returnElement: HTMLElement | null) => {
    if (!branchOps) return
    close(false)
    onBranchActions(entry, { clientX: point.clientX, clientY: point.clientY }, returnElement)
  }

  // Trigger summary, accessible label, and tooltip across multi-worktree, Jujutsu, sibling preview, and Git.
  let triggerContent: ReactNode = <span className="vcs-picker-label">{worktreeSummary}</span>
  let baseLabel = worktreeSummary
  let baseTitle = currentRange === undefined ? worktreeLabel : t(currentRange.title)
  if (checkedCount <= 1 && commitBased && workingCopy != null) {
    const copyLabel = singleTree === undefined ? '@' : workingCopyLabel(singleTree, worktrees.length > 1)
    const changeId = typeof workingCopy.changeId === 'string' && workingCopy.changeId !== ''
      ? shortChangeId(workingCopy.changeId)
      : null
    triggerContent = (
      <>
        <WorkingCopyBadge labels={[copyLabel]} title={t('top.workingCopyTitle')} tooltipDisabled />
        {changeId === null ? null : <code className="vcs-working-change">{changeId}</code>}
      </>
    )
    baseLabel = changeId === null ? copyLabel : `${copyLabel} ${changeId}`
    baseTitle = currentRange === undefined
      ? t('top.workingCopyTitle')
      : `${t('top.workingCopyTitle')}\n${t(currentRange.title)}`
  } else if (checkedCount <= 1 && !commitBased) {
    const resolvedBranch = branchText !== ''
      ? branchText
      : (singleTree === undefined ? '' : worktreeRefLabel(singleTree, t, false) ?? '')
    if (isSiblingPreview && singleTree !== undefined) {
      const previewText = resolvedBranch !== '' && resolvedBranch !== singleTree.name
        ? `${singleTree.name} · ${resolvedBranch}`
        : (resolvedBranch || singleTree.name)
      triggerContent = (
        <>
          <BranchIcon />
          <span className="vcs-branch-name">{previewText}</span>
          {branch == null ? null : <AheadBehind ahead={branch.ahead ?? 0} behind={branch.behind ?? 0} />}
        </>
      )
      baseLabel = previewText
      baseTitle = currentRange === undefined ? singleTree.path : `${singleTree.path}\n${t(currentRange.title)}`
    } else if (resolvedBranch !== '') {
      triggerContent = (
        <>
          <Turning turning={switching || branchBusy}><BranchIcon /></Turning>
          <span className="vcs-branch-name">{resolvedBranch}</span>
          {syncable || branch == null ? null : <AheadBehind ahead={branch.ahead ?? 0} behind={branch.behind ?? 0} />}
        </>
      )
      baseLabel = branchSwitchable
        ? t('top.switchBranchLabel', { branch: resolvedBranch })
        : `${worktreeLabel} · ${resolvedBranch}`
      if (branchSwitchable) {
        baseTitle = rangeFiltered && currentRange !== undefined
          ? `${t(currentRange.title)}\n${t('top.switchBranchHint')}`
          : t('top.switchBranchHint')
      }
    }
  }

  const buttonLabel = rangeFiltered && currentRange !== undefined
    ? `${baseLabel} · ${t(currentRange.label)}`
    : baseLabel

  return (
    <div className="vcs-picker-wrap" onBlur={onWrapBlur}>
      <Tooltip label={baseTitle} side="bottom" disabled={open} delayMs={250} maxWidth={340}>
        <button
          ref={triggerRef}
          type="button"
          className="vcs-picker-button vcs-checkout-button"
          aria-haspopup="menu"
          aria-expanded={open ? 'true' : undefined}
          aria-label={buttonLabel}
          data-filtered={rangeFiltered ? '' : undefined}
          aria-busy={switching || branchBusy ? 'true' : undefined}
          onClick={event => { toggle(event, false) }}
          onContextMenu={event => {
            if (!branchOps || currentBranchName === null) return
            event.preventDefault()
            openBranchOps({ kind: 'branch', name: currentBranchName, current: true }, event, null)
          }}
          onKeyDown={event => {
            if (isContextMenuKey(event)) {
              if (!branchOps || currentBranchName === null || triggerRef.current === null) return
              event.preventDefault()
              openBranchOps(
                { kind: 'branch', name: currentBranchName, current: true },
                anchorMenuPoint(triggerRef.current),
                triggerRef.current,
              )
              return
            }
            if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
            event.preventDefault()
            toggle(undefined, true)
          }}
        >
          {triggerContent}
          {rangeFiltered ? <FilterIcon /> : null}
        </button>
      </Tooltip>
      {open ? (
        <div
          ref={menuRef}
          className="vcs-picker-menu vcs-checkout-menu"
          data-branches={branchSwitchable ? '' : undefined}
          role="menu"
          aria-label={branchSwitchable ? t('top.switchBranch') : worktreeLabel}
          tabIndex={-1}
          style={position}
          onKeyDown={event => {
            if (event.key === 'Tab' && event.shiftKey) {
              event.preventDefault()
              close(true, false)
              return
            }
            if (event.key === '+') {
              event.preventDefault()
              event.stopPropagation()
              startCreate()
              return
            }
            onMenuKeyDown(event)
          }}
        >
          {menuRanges.length > 0 ? (
            <div className="vcs-picker-header">
              <span className="vcs-picker-header-title" aria-hidden="true">{t('history.commitsLabel')}</span>
              <RangeSwitch options={menuRanges} value={refMode} onChange={onRefMode} label={t('history.refLabel')} t={t} />
            </div>
          ) : null}
          <div className="vcs-picker-section vcs-worktree-section">
            <div className="vcs-picker-section-header">
              <span className="vcs-picker-header-title" aria-hidden="true">{worktreeLabel}</span>
              <span className="vcs-picker-actions">
                <Tooltip
                  label={disabledCreate === undefined ? createLabel : `${createLabel} · ${disabledCreate}`}
                  side="bottom"
                  delayMs={250}
                  maxWidth={320}
                >
                  <button
                    ref={createRef}
                    type="button"
                    role="menuitem"
                    className="vcs-menu-item vcs-picker-action vcs-worktree-create"
                    tabIndex={-1}
                    aria-label={createLabel}
                    aria-disabled={disabledCreate === undefined ? undefined : true}
                    aria-description={disabledCreate}
                    aria-keyshortcuts="+"
                    onClick={startCreate}
                  >
                    <PlusIcon />
                    <span className="vcs-picker-action-text" aria-hidden="true">{t('worktree.new')}</span>
                  </button>
                </Tooltip>
              </span>
            </div>
            {compactWorktrees ? null : (
              <>
                <div className="vcs-picker-choices vcs-worktree-choices">
                  {worktrees.map(tree => {
                    const { path, name } = tree
                    const refLabel = worktreeRefLabel(tree, t, commitBased)
                    const checked = checkedPaths.includes(path)
                    const last = checked && checkedCount === 1
                    const duplicate = worktrees.some(other => other.path !== path && other.name === name)
                    const detail = duplicate ? path : refLabel === name ? null : refLabel
                    const openActions = (anchor: HTMLElement) => {
                      const rect = anchor.getBoundingClientRect()
                      close(false)
                      onWorktreeActions(tree, sessionPath, { clientX: rect.left, clientY: rect.bottom }, focusTrigger)
                    }
                    const actionsLabel = t('worktree.actions', { name: duplicate ? path : name })
                    return (
                      <div key={path} className="vcs-worktree-choice" role="group" data-duplicate={duplicate || undefined}>
                        <PickerItem
                          role="menuitemcheckbox"
                          checked={checked}
                          detail={detail}
                          aria-label={duplicate ? `${name} · ${path}` : undefined}
                          badge={path === sessionPath ? t('top.sessionWorktree') : undefined}
                          aria-disabled={last || undefined}
                          aria-description={last ? keepOne : undefined}
                          title={refLabel === null || refLabel === name ? path : `${path}\n${refLabel}`}
                          onClick={() => { if (!last) onToggleWorktree(path) }}
                          onContextMenu={event => {
                            event.preventDefault()
                            openActions(event.currentTarget)
                          }}
                          onKeyDown={event => {
                            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                              event.preventDefault()
                              event.stopPropagation()
                              const action = event.key === 'ArrowLeft'
                                ? createRef.current
                                : event.currentTarget.parentElement?.querySelector<HTMLElement>('.vcs-worktree-icon-action')
                              action?.focus()
                              return
                            }
                            if (!isContextMenuKey(event)) return
                            event.preventDefault()
                            event.stopPropagation()
                            openActions(event.currentTarget)
                          }}
                        >
                          {name}
                        </PickerItem>
                        <Tooltip label={actionsLabel} side="right" delayMs={250}>
                          <button
                            type="button"
                            role="menuitem"
                            className="vcs-menu-item vcs-worktree-icon-action"
                            tabIndex={-1}
                            aria-haspopup="menu"
                            aria-label={actionsLabel}
                            aria-keyshortcuts="Shift+F10 ArrowRight"
                            onKeyDown={event => {
                              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
                              event.currentTarget.parentElement?.querySelector<HTMLElement>('[role="menuitemcheckbox"]')?.focus()
                              if (event.key === 'ArrowLeft') event.preventDefault()
                            }}
                            onClick={event => { openActions(event.currentTarget) }}
                          >
                            <MoreIcon />
                          </button>
                        </Tooltip>
                      </div>
                    )
                  })}
                </div>
                {worktrees.length > 1 && checkedCount === 1 ? (
                  <p className="vcs-picker-menu-note">{keepOne}</p>
                ) : null}
              </>
            )}
          </div>
          {branchSwitchable ? (
            <div className="vcs-picker-section vcs-branch-section">
              <div className="vcs-picker-section-header">
                <span className="vcs-picker-header-title" aria-hidden="true">{t('top.branches')}</span>
              </div>
              <div className="vcs-picker-choices vcs-branch-choices">
                {branchesStatus === 'loading' ? (
                  <p className="vcs-picker-menu-note">{t('switch.loading')}</p>
                ) : null}
                {branchesStatus === 'error' ? (
                  <p className="vcs-picker-menu-note" role="alert">{errorMessage(t, branchesError)}</p>
                ) : null}
                {branchesStatus === 'ready' && branches.length === 0 ? (
                  <p className="vcs-picker-menu-note">{t('switch.empty')}</p>
                ) : null}
                {branches.map(entry => (
                  <PickerItem
                    key={entry.name}
                    checked={entry.current}
                    data-branch-item=""
                    data-branch-current={entry.current ? 'true' : undefined}
                    aria-disabled={entry.occupied && !entry.current ? true : undefined}
                    detail={!entry.current ? entry.checkout : null}
                    title={entry.occupied && !entry.current ? (entry.checkout ? t('refs.checkedOut', { path: entry.checkout })
                      : t('error.branchInUse')) : entry.name}
                    tooltipOnlyWhenClipped={!entry.occupied || entry.current}
                    onClick={event => {
                      if (entry.occupied && !entry.current) return
                      const switched = !entry.current
                      if (switched) onSwitchBranch(entry.name, entry.sha)
                      close(true, switched || !openedByKeyboardRef.current || (event !== undefined && event.detail > 0))
                    }}
                    onContextMenu={event => {
                      if (!branchOps) return
                      event.preventDefault()
                      event.stopPropagation()
                      openBranchOps({ ...entry, kind: 'branch' }, event, null)
                    }}
                    onKeyDown={event => {
                      if (!isContextMenuKey(event)) return
                      event.preventDefault()
                      event.stopPropagation()
                      openBranchOps(
                        { ...entry, kind: 'branch' },
                        anchorMenuPoint(event.currentTarget),
                        openedByKeyboardRef.current ? triggerRef.current : null,
                      )
                    }}
                  >
                    {entry.name}
                  </PickerItem>
                ))}
              </div>
              {branchesTruncated ? (
                <p className="vcs-picker-menu-note">
                  {formatPlural(t, 'switch.truncated', branches.length, locale)}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Manual refresh, operation history and repository management when Repositories is folded. */
function HistoryMoreMenu({
  refreshLabel, refreshing, onRefresh, onSnapshot, refreshShortcut, onManageRepositories, onRestoreFocus, onOperations, onRelated, t,
}: {
  refreshLabel: string
  onSnapshot: HistoryHeaderProps['onSnapshot']
  onOperations?: (() => void) | undefined
  onRelated?: (() => void) | undefined
  refreshing: boolean
  onRefresh: () => void
  refreshShortcut?: ShortcutHint | undefined
  onManageRepositories?: ((restoreFocus: () => void) => void) | undefined
  onRestoreFocus: () => void
  t: Translate
}) {
  const [position, setPosition] = useState<MenuPosition | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const open = position !== null

  const close = useCallback((restore: 'trigger' | 'nav' | 'none') => {
    setPosition(null)
    if (restore === 'trigger') triggerRef.current?.focus({ preventScroll: true })
    else if (restore === 'nav') onRestoreFocus()
  }, [onRestoreFocus])

  const { onKeyDown, onBlur } = useFloatingMenu({
    open,
    menuRef,
    triggerRef,
    itemSelector: '[role="menuitem"]',
    onClose: restore => { close(restore ? 'trigger' : 'none') },
  })

  useEffect(() => {
    if (!open) return undefined
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true })
    })
    return () => { cancelAnimationFrame(frame) }
  }, [open])

  const toggle = () => {
    if (open) { close('none'); return }
    setPosition(menuPosition(triggerRef.current, MORE_MENU_WIDTH, 'end'))
  }

  const label = t('history.more')
  return (
    <div className="vcs-picker-wrap" onBlur={onBlur}>
      <Tooltip label={refreshing ? t('top.refreshing') : label} side="bottom" align="end" delayMs={250} disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          className="vcs-icon-button vcs-history-more"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open ? 'true' : undefined}
          aria-busy={refreshing ? 'true' : undefined}
          onClick={toggle}
          onKeyDown={event => {
            if (open || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
            event.preventDefault()
            toggle()
          }}
        >
          <MoreIcon />
        </button>
      </Tooltip>
      {position === null ? null : (
        <div
          ref={menuRef}
          className="vcs-picker-menu vcs-history-more-menu"
          role="menu"
          aria-label={label}
          tabIndex={-1}
          style={{ ...position, width: `${MORE_MENU_WIDTH}px` }}
          onKeyDown={onKeyDown}
        >
          <Tooltip label={refreshing ? t('top.refreshing') : refreshLabel} side="left" onlyWhenClipped={!refreshing} delayMs={300} maxWidth={340}>
            <button
              type="button"
              role="menuitem"
              className="vcs-menu-item"
              tabIndex={-1}
              aria-label={refreshLabel}
              aria-keyshortcuts={refreshShortcut?.aria}
              aria-busy={refreshing ? 'true' : undefined}
              aria-disabled={refreshing ? 'true' : undefined}
              onClick={event => {
                if (refreshing) return
                close((event?.detail ?? 0) > 0 ? 'nav' : 'trigger')
                onRefresh()
              }}
            >
              <Turning turning={refreshing}><RefreshIcon /></Turning>
              <span className="vcs-menu-item-name">{refreshing ? t('top.refreshing') : refreshLabel}</span>
              {refreshShortcut === undefined || refreshShortcut.keys.length === 0 ? null : (
                <span className="vcs-menu-item-keys" aria-hidden="true">
                  {refreshShortcut.keys.map((key, index) => <kbd key={index}>{key}</kbd>)}
                </span>
              )}
            </button>
          </Tooltip>
          {onSnapshot && (
            <button type="button" role="menuitem" className="vcs-menu-item" tabIndex={-1} data-snapshot-menu=""
              onClick={() => { close('none'); if (triggerRef.current) onSnapshot(triggerRef.current) }}>
              <RefreshIcon />
              <span className="vcs-menu-item-name">{t('snapshot.action')}</span>
            </button>
          )}
          {onOperations && (
            <button type="button" role="menuitem" className="vcs-menu-item" tabIndex={-1} data-operations=""
              onClick={() => { close('none'); onOperations() }}>
              <HistoryIcon />
              <span className="vcs-menu-item-name">{t('operations.title')}</span>
            </button>
          )}
          {onRelated && (
            <button type="button" role="menuitem" className="vcs-menu-item" tabIndex={-1} data-operation-related=""
              onClick={() => { close('none'); onRelated() }}>
              <HistoryIcon />
              <span className="vcs-menu-item-name">{t('operations.related')}</span>
            </button>
          )}
          {onManageRepositories === undefined ? null : (
            <button
              type="button"
              role="menuitem"
              className="vcs-menu-item"
              tabIndex={-1}
              aria-label={t('repositoryConfig.manage')}
              onClick={() => {
                close('none')
                onManageRepositories(() => { triggerRef.current?.focus({ preventScroll: true }) })
              }}
            >
              <SettingsIcon />
              <span className="vcs-menu-item-name">{t('repositoryConfig.manage')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** Render the History column's header. */
export function HistoryHeader({
  folded = [],
  repositoryActions = null,
  layout = null, render = null,
  gitView, onSnapshot,
  repository, cwd, status, capabilities, refMode, onRefMode, onRefresh, refreshSnapshots, refreshing, refreshShortcut, onManageRepositories,
  worktrees = [], checkedPaths = [], onToggleWorktree, onCreateWorktree, onWorktreeActions, repoBusy, activeWrite = null, sessionPath,
  onNewChange, onSync, onSyncMenu, branches = [], branchesStatus = 'idle', branchesError = null,
  branchesTruncated = false, onLoadBranches = () => {}, onSwitchBranch = () => {}, onBranchActions = () => {},
  onRestoreFocus = () => {}, onBrowseRefs, onOperations, onRelated, onWorkingCopyRef, notice, allRepositoryCount = null, t, locale,
}: HistoryHeaderProps) {
  const syncing = activeWrite?.domain === 'sync' || activeWrite?.domain === 'fetch'
  const switching = activeWrite?.domain === 'switch'
  const branchBusy = activeWrite?.domain === 'branch'
  const branch = status?.branch
  const workingCopy = status?.workingCopy
  const showsWorkingCopy = capabilities?.workingCopy === 'commit'
  let branchText = ''
  if (branch !== undefined && branch !== null) {
    if (branch.unborn) branchText = t('top.unborn')
    else if (branch.detached) branchText = t('top.detached')
    else branchText = branch.name ?? t('top.detached')
  }
  // Sync needs a named branch with commits; the button then owns the counts.
  const syncable = capabilities?.sync === true
    && branch !== undefined && branch !== null
    && !branch.unborn && !branch.detached && typeof branch.name === 'string'
  // Switching needs a repository with commits; a detached HEAD stays switchable.
  const branchSwitchable = capabilities?.branchSwitch === true
    && branch !== undefined && branch !== null
    && branch.unborn !== true
  const ranges = capabilities?.ranges ?? []
  const currentRange = ranges.find(range => range.value === refMode)
  const baselineRange = capabilities?.defaultRange ?? ranges[0]?.value
  const rangeFiltered = ranges.length > 1 && currentRange !== undefined && currentRange.value !== baselineRange
  const all = allRepositoryCount !== null
  const workspace = checkedPaths.length === 1 ? repository?.worktrees?.find(tree => tree.path === checkedPaths[0]) : null
  const context = !all && repository && showsWorkingCopy ? [capabilities.name, workspace?.name].filter(Boolean).join(' · ') : ''
  const repositoryName = all ? <span className="vcs-repo-name"><AllRepositoriesIcon /><span className="vcs-repo-base">{t('all.title')}</span></span>
    : repository == null ? t('top.noRepository') : <RepositoryName repository={repository} cwd={cwd} context={context} />
  const relativePath = repository == null ? '.' : sessionRelativePath(cwd, repository.path)
  const workingCopyExtras = !all && showsWorkingCopy && workingCopy != null
    && (workingCopy.refs.length > 0 || workingCopy.conflict === true)
  const titleDetail = all ? formatPlural(t, 'all.count', allRepositoryCount, locale)
    : context ? `${relativePath === '.' ? repository?.name : relativePath} · ${context}`
    : relativePath === '.' ? undefined : relativePath
  const repositoryTitle = (
    <Tooltip label={titleDetail} side="bottom" delayMs={250} maxWidth={360}>
      <span className="vcs-column-title vcs-repo-title">{repositoryName}</span>
    </Tooltip>
  )
  const refreshLabel = t(all || !capabilities?.snapshots || refreshSnapshots === 'none'
    ? 'top.refresh' : refreshSnapshots === 'pure' ? 'snapshot.refreshMixed' : 'top.refreshSnapshots')
  const end = (
    <>
      <HistoryMoreMenu
        refreshLabel={refreshLabel}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onSnapshot={onSnapshot}
        refreshShortcut={refreshShortcut}
        onManageRepositories={onManageRepositories}
        onOperations={repoBusy ? undefined : onOperations}
        onRelated={repoBusy ? undefined : onRelated}
        onRestoreFocus={onRestoreFocus}
        t={t}
      />
      {render}
    </>
  )
  const noticeContent = (
    <>
      <span className="vcs-sr-only" role="status">{notice?.tone === 'info' ? notice.text : ''}</span>
      {notice == null ? null : (
        <Tooltip label={notice.text} side="bottom" delayMs={350} onlyWhenClipped maxWidth={420}>
          <p
            className={notice.tone === 'info' ? 'vcs-notice vcs-notice-info' : 'vcs-notice'}
            aria-hidden={notice.tone === 'info' ? true : undefined}
            role={notice.tone === 'error' ? 'alert' : undefined}
          >
            {notice.text}
          </p>
        </Tooltip>
      )}
    </>
  )
  const subject = (
    <>
      {repositoryTitle}
      {gitView}
      {!all && onOperations && (
        <Tooltip label={t('operations.title')} side="bottom" delayMs={250}>
          <button type="button" className="vcs-icon-button" data-operation-history="" aria-label={t('operations.title')}
            disabled={repoBusy} onClick={onOperations}>
            <HistoryIcon />
          </button>
        </Tooltip>
      )}
      {!all && onBrowseRefs ? (
        <IconButton className="vcs-open-refs" label={t(showsWorkingCopy ? 'name.refs' : 'refs.title')} onClick={event => onBrowseRefs(event.currentTarget)}>
          <BranchIcon />
        </IconButton>
      ) : null}
      {all ? (
        <Tooltip label={t('all.readOnly')} side="bottom" delayMs={250}>
          <span className="vcs-activity-read-only" role="img" aria-label={t('all.readOnly')}><LockIcon /></span>
        </Tooltip>
      ) : null}
    </>
  )
  const start = (
    <>
      {!all && (worktrees.length > 0 || syncable) ? (
        <div className="vcs-checkout-group">
          {worktrees.length > 0 ? (
            <CheckoutPicker
              key={repository?.path}
              repositoryPath={repository?.path ?? null}
              capabilities={capabilities}
              worktrees={worktrees}
              checkedPaths={checkedPaths}
              sessionPath={sessionPath}
              branch={branch}
              branchText={branchText}
              workingCopy={workingCopy}
              branchSwitchable={branchSwitchable}
              syncable={syncable}
              switching={switching}
              branchBusy={branchBusy}
              repoBusy={repoBusy ?? activeWrite !== null}
              refMode={refMode}
              rangeFiltered={rangeFiltered}
              onRefMode={onRefMode}
              onToggleWorktree={onToggleWorktree}
              onCreateWorktree={onCreateWorktree}
              onWorktreeActions={onWorktreeActions}
              branches={branches}
              branchesStatus={branchesStatus}
              branchesError={branchesError}
              branchesTruncated={branchesTruncated}
              onLoadBranches={onLoadBranches}
              onSwitchBranch={onSwitchBranch}
              onBranchActions={onBranchActions}
              onRestoreFocus={onRestoreFocus}
              t={t}
              locale={locale}
            />
          ) : null}
          {onNewChange ? (
            <Tooltip label={t('change.newHint')} side="top" delayMs={250} disabled={repoBusy}>
              <button type="button" className="vcs-picker-button vcs-new-change" aria-label={t('change.newHint')}
                aria-disabled={repoBusy || undefined}
                aria-busy={(activeWrite?.domain === 'change' && activeWrite.action === 'new') || undefined}
                onClick={event => { if (!repoBusy) onNewChange(event.currentTarget) }}>
                <PlusIcon /><span className="vcs-picker-label">{t('change.new')}</span>
              </button>
            </Tooltip>
          ) : null}
          {syncable ? (
            <SyncButton
              upstream={branch?.upstream ?? null}
              ahead={branch?.ahead ?? 0}
              behind={branch?.behind ?? 0}
              syncing={syncing}
              busyLabel={syncing ? t(writeReason(activeWrite)) : undefined}
              onSync={onSync}
              onMenu={onSyncMenu}
              t={t}
              locale={locale}
            />
          ) : null}
        </div>
      ) : null}
      {workingCopyExtras ? (
        <span className="vcs-working-copy">
          {workingCopy.refs.slice(0, HEADER_REFS).map(reference => (
            <RefBadge key={`${reference.kind}:${reference.name}`} reference={reference} tooltipSide="bottom" remoteBookmarks
              onRefActivate={onWorkingCopyRef && ((ref, event, element) => {
                onWorkingCopyRef({ ...ref, sha: workingCopy.commitId }, event, element)
              })} />
          ))}
          {workingCopy.conflict === true ? <span className="vcs-conflict-badge">{t('status.conflict')}</span> : null}
        </span>
      ) : null}
      {noticeContent}
    </>
  )
  return (
    <ColumnHeader
      column="history"
      folded={folded}
      subject={subject}
      trailing={!all && repository !== null ? repositoryActions : null}
      layout={layout}
      tools={{ start, end }}
    />
  )
}

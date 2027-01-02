/**
 * Jujutsu change, revision, name, and snapshot actions.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { MutableRefObject } from 'react'
import type {
  ChangeImpact,
  ChangeTargetImpact,
  NameAction,
  NameImpact,
  SnapshotImpact,
} from '../../core/protocol.js'
import { REVISION_ACTIONS } from '../../core/revision.js'
import type { RevisionImpact, RevisionWrite } from '../../core/revision.js'
import type { Api, ApiFailure, ChangeCommand, CommitNode, RepositoryCapabilities, WorktreeInfo } from '../api.js'
import { formatCount, formatPlural, shortChangeId, shortSha } from '../format.js'
import type { PanelState } from '../state.js'
import type { Translate } from '../translate.js'
import { useRead } from '../useRefReads.js'
import { formatWorkspaceList, refusedInspection, uncertainWrite, withSnapshot } from '../writeProtection.js'
import { canMergeChange } from './types.js'
import type {
  ChangeAction,
  ChangeMenuSource,
  ChangeReference,
  ChangeTargetRequest,
  MenuPoint,
  MenuReturn,
  NameScope,
  Notice,
  RefBrowserRequest,
  RefMenuTarget,
  RepoDialogRequest,
  RepoWrite,
  RevisionRequest,
  RunRepoWrite,
  SnapshotRequest,
} from './types.js'

interface UseJujutsuActionsParams {
  api: Api
  scopeId: string
  repo: string | null
  selectedRepo: string | null
  stateRef: MutableRefObject<PanelState>
  sessionRef: MutableRefObject<string>
  writeRootRef: MutableRefObject<string | null>
  menuReturnRef: MutableRefObject<MenuReturn | null>
  lookupRef: MutableRefObject<AbortController | null>
  capabilities: RepositoryCapabilities | null
  newChangeHead: string | null
  revisionHead: string | null
  snapshotHead: string | null
  onSnapshotRecorded: (head: string) => void
  naming: NameScope | null
  locateName: (sha: string) => void
  pinReading: (sha: string) => void
  selectChangedTarget: (sha: string) => void
  followRevision: (focus: string, head: string) => void
  worktrees?: readonly WorktreeInfo[] | undefined
  historyBlocked: string | undefined
  commits: CommitNode[]
  commitIndex: Map<string, number>
  menu: Exclude<RefMenuTarget, { domain: 'change' }> | ChangeMenuSource | null
  dialog: RepoDialogRequest | null
  browser: RefBrowserRequest | null
  dialogError: ApiFailure | null
  dialogWriting: boolean
  activeWrite: RepoWrite | null
  repoBusy: boolean
  isRepoWriting: (repo: string) => boolean
  setMenu: (next: Exclude<RefMenuTarget, { domain: 'change' }> | ChangeMenuSource | null) => void
  setDialog: (next: RepoDialogRequest | null) => void
  setDialogError: (error: ApiFailure | null) => void
  setNotice: (notice: Notice | null, repo: string | null) => void
  refresh: (requester: string, repo: string | null, keepNotice?: boolean) => void
  restoreFocus: (cancelled?: boolean) => void
  resetReadingForNewHead: () => void
  closeMenu: (restoreFocus: boolean) => void
  runRepoWrite: RunRepoWrite
  t: Translate
  locale?: string | undefined
}

export function useJujutsuActions({
  api,
  scopeId,
  repo,
  selectedRepo,
  stateRef,
  sessionRef,
  writeRootRef,
  menuReturnRef,
  lookupRef,
  capabilities,
  newChangeHead,
  revisionHead,
  snapshotHead,
  onSnapshotRecorded,
  naming,
  pinReading,
  selectChangedTarget,
  followRevision,
  worktrees,
  historyBlocked,
  commits,
  commitIndex,
  menu,
  dialog,
  browser,
  dialogError,
  dialogWriting,
  activeWrite,
  repoBusy,
  isRepoWriting,
  setMenu,
  setDialog,
  setDialogError,
  setNotice,
  refresh,
  restoreFocus,
  resetReadingForNewHead,
  closeMenu,
  runRepoWrite,
  t,
  locale,
}: UseJujutsuActionsParams) {
  const nameDraft = useRef<{ scopeId: string; repo: string; kind: NameAction; target: string; value: string } | null>(null)
  const canTarget = newChangeHead !== null && capabilities?.changeTargets === true

  const saveNameDraft = useCallback((value: string) => {
    if (dialog?.domain !== 'name' || dialog.kind === 'browse' || dialog.fixedName !== undefined) return
    const { repo: targetRepo, kind, target } = dialog
    nameDraft.current = value ? { scopeId, repo: targetRepo, kind, target, value } : null
  }, [dialog, scopeId])

  const snapshotOnOpen = useCallback(async (root: string, currentHead: string, signal: AbortSignal) => {
    let submitted = false
    const result = await runRepoWrite(root, 'change', 'snapshot', async () => {
      const impact = await api.snapshotImpact(root, currentHead, signal)
      if (signal.aborted || root !== writeRootRef.current || scopeId !== sessionRef.current) return null
      submitted = true
      return (await api.writeSnapshot(root, impact)).head
    }, run => {
      if (submitted && scopeId === sessionRef.current && (!run.ok || run.value !== currentHead)) {
        refresh('readback', root, true)
      }
    })
    return { result, submitted }
  }, [api, refresh, runRepoWrite, scopeId, sessionRef, writeRootRef])

  const browseNames = (element: HTMLElement) => {
    if (!naming) return
    menuReturnRef.current = { element, domain: 'name' }
    setDialogError(null)
    setDialog({ domain: 'name', kind: 'browse', repo: naming.repo })
  }

  const openChangeActions = (sha: string, point: MenuPoint, element: HTMLElement | null, reference?: ChangeReference) => {
    if (!selectedRepo) return
    const index = commitIndex.get(sha)
    const commit = index === undefined ? undefined : commits[index]
    if (!reference && !commit?.changeId) return
    if (!browser) menuReturnRef.current = { element, domain: 'change' }
    setMenu({
      domain: 'change',
      kind: 'change',
      repo: selectedRepo,
      target: sha,
      reference,
      changeId: commit?.changeId ?? undefined,
      name: naming && reference ? reference.name : shortChangeId(commit?.changeId ?? sha),
      detail: reference?.conflict ? `${t('overview.operation.bookmarkConflict')} · ${shortSha(sha)}`
        : commit ? commit.subject || t('commit.noDescription') : shortSha(sha),
      x: point.clientX,
      y: point.clientY,
    })
  }

  const shortcut = useMemo(() => {
    if (historyBlocked || repoBusy || !naming?.head || menu?.domain !== 'change' || menu.repo !== naming.repo || menu.target === naming.head
      || menu.reference?.kind !== 'bookmark' || menu.reference.conflict || menu.reference.remote) return null
    const { repo: nameRepo, selected, head: nameHead } = naming
    const { reference, target } = menu
    return async (signal: AbortSignal) => {
      const impact = await api.nameImpact(nameRepo, selected, nameHead, 'advance', '', signal)
      return impact.blocked === 'missing' && impact.head === nameHead && impact.target === nameHead
        && impact.candidates.some(candidate => candidate.name === reference.name && candidate.commit === target)
    }
  }, [api, historyBlocked, repoBusy, menu, naming])
  const eligibility = useRead(shortcut)
  const eligible = eligibility.status === 'ready' && eligibility.data

  const offeredMenu = useMemo<RefMenuTarget | null>(() => {
    if (menu?.domain !== 'change') return menu
    if (menu.repo !== selectedRepo) return null
    const { target, reference, changeId } = menu
    const expired = !historyBlocked && changeId !== undefined && !commitIndex.has(target)
    const actions: ChangeAction[] = []
    const local = reference?.kind !== 'remote' && !reference?.remote && !reference?.conflict
    if (!expired) {
      if (canTarget && local) {
        actions.push('new')
        if (!reference && target !== newChangeHead) actions.push('edit')
        if (!reference || !naming) actions.push('describe')
      }
      if (!reference && naming) actions.push('bookmark', 'advance', 'tag')
      if (canTarget && local && canMergeChange(newChangeHead, target)) actions.push('merge')
      if (!reference && revisionHead && !/^0+$/u.test(target)) actions.push(...REVISION_ACTIONS)
      if (eligible) actions.push('advance-head')
    }
    const blocked = activeWrite ? t(activeWrite.action === 'snapshot' ? 'snapshot.working' : 'error.busy') : historyBlocked
    const disabledActions = blocked ? Object.fromEntries(actions.map(action => [action, blocked])) : undefined
    const workspace = local && naming && (naming.selected.length !== 1 || naming.selected[0] !== menu.repo)
      ? worktrees?.find(tree => tree.path === menu.repo)?.name : undefined
    const hint = expired ? t('change.expired') : blocked ?? (workspace ? t('change.single', { workspace })
      : !actions.length && !reference ? t('file.readOnly') : undefined)
    const matches = expired ? commits.filter(commit => commit.changeId === changeId) : []
    const locate = !expired ? target : matches.length === 1 ? matches[0].sha : undefined
    if (locate) actions.push('locate')
    if (reference) actions.push('copy-name')
    actions.push('copy-id')
    if (changeId && !reference) actions.push('copy-change-id')
    return { ...menu, actions, locate, hint, disabledActions }
  }, [menu, selectedRepo, historyBlocked, commitIndex, commits, canTarget, newChangeHead, naming, revisionHead, eligible, activeWrite, t, worktrees])

  const onGuardRefusal = useCallback((error: ApiFailure) => {
    if (!refusedInspection(error) || scopeId !== sessionRef.current) return
    setDialogError(error)
    refresh('readback', stateRef.current.repo, true)
  }, [refresh, scopeId, sessionRef, setDialogError, stateRef])

  useLayoutEffect(() => {
    if (newChangeHead === null) return
    return () => { lookupRef.current?.abort() }
  }, [lookupRef, scopeId, repo, newChangeHead])

  const staleName = dialog?.domain === 'name' && dialog.kind !== 'browse' && (
    !naming || naming.repo !== dialog.repo || naming.selected.length !== dialog.selected.length
    || naming.selected.some((path, i) => dialog.selected[i] !== path)
    || (dialog.fixedName !== undefined && naming.head !== dialog.target)
  )
  useEffect(() => {
    if (menu?.domain === 'change' && menu.repo !== selectedRepo) closeMenu(true)
    if (dialogWriting || dialogError) return
    if (staleName || (dialog?.domain === 'revision' && (dialog.head !== revisionHead || dialog.repo !== repo))
      || (dialog?.domain === 'change' && dialog.kind !== 'new' && (dialog.repo !== repo
        || (dialog.kind === 'snapshot' ? dialog.head !== snapshotHead : !canTarget || dialog.head !== newChangeHead)))) {
      setDialogError({ code: 'worktree-stale' })
    }
  }, [canTarget, closeMenu, dialog, dialogError, dialogWriting, menu, newChangeHead, repo, revisionHead, selectedRepo, setDialogError, snapshotHead, staleName])

  useEffect(() => {
    if (dialog?.domain !== 'change' || dialog.kind !== 'new' || dialogWriting || dialog.impact.head === newChangeHead) return
    setDialog(null)
    if (dialog.repo === repo && scopeId === sessionRef.current) {
      setNotice({ domain: 'change', tone: 'error', text: t('change.stale') }, repo)
      restoreFocus()
    }
  }, [dialog, dialogWriting, newChangeHead, repo, restoreFocus, scopeId, sessionRef, setDialog, setNotice, t])

  const runChange = (source: { element: HTMLElement | null } | { impact: ChangeImpact }): void => {
    if (!repo || !newChangeHead || repo !== writeRootRef.current || sessionRef.current !== scopeId || isRepoWriting(repo)) return
    const confirmed = 'impact' in source
    if (confirmed && source.impact.head !== newChangeHead) return
    const controller = new AbortController()
    lookupRef.current?.abort()
    lookupRef.current = controller
    setDialogError(null)
    let submitted = false
    const warnShared = (workspaces: string[], error: ApiFailure | null = null) => {
      const names = formatWorkspaceList(workspaces, locale)
      setNotice({ domain: 'change', tone: 'error', text: withSnapshot(t, error, t('change.shared', { names })) }, repo)
      refresh('readback', repo, true)
    }
    void runRepoWrite(repo, 'change', 'new', async () => {
      const impact = confirmed ? source.impact : await api.changeImpact(repo, newChangeHead, controller.signal)
      if (controller.signal.aborted || repo !== writeRootRef.current || sessionRef.current !== scopeId) return
      if (impact.affectedWorkspaces.length > 0) return warnShared(impact.affectedWorkspaces)
      if (impact.conflict && !confirmed) {
        menuReturnRef.current = { domain: 'change', element: source.element }
        setDialog({ domain: 'change', kind: 'new', repo, impact })
        return
      }
      submitted = true
      return api.newChange(repo, impact)
    }, run => {
      if (sessionRef.current !== scopeId || (!submitted && controller.signal.aborted)) return
      const current = stateRef.current.repo === repo
      if (confirmed && current) {
        setDialog(null)
        if (!controller.signal.aborted) restoreFocus()
      }
      if (!run.ok) {
        const { code, affectedWorkspaces } = run.error
        if (affectedWorkspaces?.length) return warnShared(affectedWorkspaces, run.error)
        const key = code === 'worktree-dirty' ? 'revision.blocked.gitIndex'
          : code === 'diverged' ? 'snapshot.diverged' : code === 'worktree-stale' ? 'change.stale'
          : code === 'worktree-protected' ? 'change.protected'
          : code === 'worktree-partial' || (submitted && uncertainWrite(run.error)) ? 'change.partial'
          : code === 'busy' ? 'error.busy' : 'change.failed'
        setNotice({ domain: 'change', tone: 'error', text: withSnapshot(t, submitted ? run.error : null, t(key)) }, repo)
        if (submitted || refusedInspection(run.error)) refresh('readback', repo, true)
        return
      }
      if (!run.value) return
      if (current && !controller.signal.aborted) resetReadingForNewHead()
      setNotice({ domain: 'change', tone: 'info', text: t('change.created', { id: shortChangeId(run.value.changeId) }) }, repo)
      refresh('change', repo, true)
    })
  }

  const writeTarget = <T,>(
    request: ChangeTargetRequest | RevisionRequest | SnapshotRequest,
    execute: (repo: string) => Promise<T>,
    select: (value: T) => void,
    result: (value: T) => Extract<Notice, { domain: 'change' }>,
  ) => {
    const { repo: targetRepo, domain, kind } = request
    if (dialogError || targetRepo !== writeRootRef.current || sessionRef.current !== scopeId) return
    const opener = menuReturnRef.current
    void runRepoWrite(targetRepo, domain, kind, () => execute(targetRepo), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === targetRepo && menuReturnRef.current === opener
      refresh(!run.ok || kind === 'snapshot' ? 'readback' : 'change', targetRepo, true)
      if (!run.ok) {
        if (current) setDialogError(run.error)
        return
      }
      if (current) {
        setDialog(null)
        select(run.value)
        restoreFocus()
      }
      setNotice(result(run.value), targetRepo)
    })
  }

  const confirmChangeTarget = (impact: ChangeTargetImpact, command: ChangeCommand) => {
    if (!canTarget || dialog?.domain !== 'change' || dialog.kind === 'new' || dialog.kind === 'snapshot'
      || impact.target !== dialog.target || impact.head !== newChangeHead || dialog.head !== newChangeHead
      || impact.affectedWorkspaces.length || command.action !== (dialog.kind === 'from' ? 'new' : dialog.kind)
      || ((command.action === 'edit' || command.action === 'merge') && impact.uncertainWorkspaces?.length)
      || ((command.action === 'describe' || command.action === 'edit') && (impact.targetImmutable || impact.rewriteWorkspaces.length))
      || (command.action === 'edit' && impact.target === impact.head)
      || (command.action === 'merge' && (!canMergeChange(impact.head, impact.target)
        || command.reference?.kind !== dialog.reference?.kind || command.reference?.name !== dialog.reference?.name))) return
    const follow = command.action === 'edit' || command.action === 'merge'
    writeTarget(dialog, root => api.changeTarget(root, impact, command), ({ target, head: nextHead }) => {
      if (command.action === 'describe') selectChangedTarget(target)
      else if (follow) followRevision(nextHead, nextHead)
      else resetReadingForNewHead()
    }, ({ target, changeId, descendants, head: nextHead, conflict, conflictFiles }) => {
      const text = command.action === 'describe'
        ? t('change.saved', { sha: shortSha(target), number: formatCount(descendants, locale) })
        : command.action === 'new' ? t('change.created', { id: shortChangeId(changeId) })
          : t(command.action === 'edit' ? 'change.edited' : 'change.merged', { id: `${shortChangeId(changeId)} · ${shortSha(nextHead)}` })
      const conflicts = follow && conflict ? { head: nextHead, changeId, files: conflictFiles } : undefined
      return { domain: 'change', tone: 'info', text, conflicts }
    })
  }

  const confirmRevision = (write: RevisionWrite, impact: RevisionImpact) => {
    if (!revisionHead || dialog?.domain !== 'revision'
      || dialog.head !== revisionHead || write.head !== revisionHead || write.target !== dialog.target
      || write.action !== dialog.kind || /^0+$/u.test(write.target) || impact.blocked !== null || impact.affectedWorkspaces.length
      || impact.head !== write.head || impact.source.sha !== write.target || impact.destination?.sha !== write.destination
      || impact.workspace !== write.workspace || impact.fingerprint !== write.fingerprint) return
    writeTarget(dialog, root => api.writeRevision(root, write, impact), ({ focus, head: nextHead }) => {
      followRevision(focus, nextHead)
    }, ({ action, focus, focusChangeId, remainder, conflicts }) => {
      const message = t(`revision.done.${action}`, {
        id: `${shortChangeId(focusChangeId)} · ${shortSha(focus)}`,
        ...(remainder && { remainder: shortSha(remainder) }),
      })
      const text = conflicts.length ? `${message} ${formatPlural(t, 'revision.conflictCount', conflicts.length, locale)}` : message
      return { domain: 'change', tone: 'info', text }
    })
  }

  const confirmName = (impact: NameImpact, name: string) => {
    if (dialog?.domain !== 'name' || dialog.kind === 'browse' || dialogError || !naming || staleName
      || stateRef.current.repo !== dialog.repo || sessionRef.current !== scopeId
      || !name || impact.target !== dialog.target || impact.blocked !== null || impact.affectedWorkspaces.length
      || (impact.movesHead && (naming.selected.length !== 1 || naming.selected[0] !== naming.repo))
      || (dialog.fixedName !== undefined && (name !== dialog.fixedName || impact.head !== dialog.target
        || !impact.candidates.some(row => row.name === name && row.commit === dialog.fixedCommit)))) return
    const { repo: nameRepo, selected, kind } = dialog
    const opener = menuReturnRef.current
    void runRepoWrite(nameRepo, 'name', kind, () => api.writeName(nameRepo, selected, kind, name, impact), run => {
      if (sessionRef.current !== scopeId) return
      const current = stateRef.current.repo === nameRepo && menuReturnRef.current === opener
      if (!run.ok) {
        if (current) setDialogError(run.error)
        refresh('name', nameRepo, true)
        return
      }
      const result = run.value
      const tag = kind === 'tag'
      const moved = result.head !== impact.head ? { target: result.target, head: result.head, tag } : null
      if (current) {
        if (dialog.draft) saveNameDraft('')
        setDialog(null)
        if (moved) pinReading(impact.head)
        restoreFocus(true)
      }
      const text = t(tag ? 'name.tagResult' : 'name.bookmarkResult', {
        name: result.name,
        workspace: result.workspace,
        target: `${shortChangeId(result.targetChangeId)} · ${shortSha(result.target)}`,
        head: `${shortChangeId(result.changeId)} · ${shortSha(result.head)}`,
      })
      setNotice({ domain: 'name', tone: 'info', text, moved }, nameRepo)
      refresh('name', nameRepo, true)
    })
  }

  const openSnapshot = (element: HTMLButtonElement | null) => {
    if (!repo || !snapshotHead || isRepoWriting(repo)) return
    menuReturnRef.current = { domain: 'change', element }
    setDialogError(null)
    setDialog({ domain: 'change', kind: 'snapshot', repo, head: snapshotHead })
  }

  const confirmSnapshot = (impact: SnapshotImpact) => {
    if (dialog?.domain !== 'change' || dialog.kind !== 'snapshot' || dialog.repo !== repo
      || dialog.head !== snapshotHead || impact.head !== snapshotHead) return
    writeTarget(dialog, root => api.writeSnapshot(root, impact), result => onSnapshotRecorded(result.head), result => ({
      domain: 'change',
      tone: 'info',
      text: t(result.changed ? 'snapshot.done' : 'snapshot.unchanged'),
    }))
  }

  return {
    nameDraft,
    canTarget,
    saveNameDraft,
    snapshotOnOpen,
    openSnapshot,
    confirmSnapshot,
    browseNames,
    openChangeActions,
    offeredMenu,
    onGuardRefusal,
    runChange,
    confirmChangeTarget,
    confirmRevision,
    confirmName,
  }
}

import type { OperationEntry, OperationSelection, OperationView } from '../core/operations.js'
import { PointMenu, type MenuPoint } from './PointMenu.jsx'
import type { RecoveryRequest } from './RecoveryDialog.jsx'
import { shortSha } from './format.js'
import type { Translate } from './translate.js'
import { CopyIcon } from './ui.jsx'

export type View = OperationView['view']
export interface OperationFocus {
  entry: OperationEntry
  view: View
  parent?: string
}

export function selectionOf({ entry, parent }: OperationFocus): OperationSelection {
  if (entry.kind === 'git') return { id: entry.id, selector: entry.selector }
  return parent ? { id: entry.id, parent } : { id: entry.id }
}

export function isRootOperation(entry: OperationEntry) {
  return entry.kind === 'jj' && entry.parents.length === 0
}

export function viewsFor(entry: OperationEntry): View[] {
  if (isRootOperation(entry)) return ['after']
  if (entry.kind === 'git' && !entry.before) return ['diff', 'after']
  return ['diff', 'before', 'after']
}

export function viewLabel(view: View, t: Translate) {
  switch (view) {
    case 'diff': return t('operations.view.diff')
    case 'before': return t('operations.view.before')
    case 'after': return t('operations.view.after')
    case 'compareBefore': return t('operations.view.compareBefore')
    case 'compareAfter': return t('operations.view.compareAfter')
  }
}

/** Bookmarks need a concrete revision from a historical graph, never a mixed diff. */
function recoveries(focus: OperationFocus): RecoveryRequest[] {
  const { entry } = focus
  const selection = selectionOf(focus)
  const description = entry.description
  const choices: RecoveryRequest[] = []
  if (entry.kind === 'git') {
    const targets: { side: 'before' | 'after'; target: string }[] = []
    if (entry.before && entry.before !== entry.after) targets.push({ side: 'before', target: entry.before })
    targets.push({ side: 'after', target: entry.after })
    for (const { side, target } of targets) {
      choices.push({ description, target, query: { ...selection, action: 'branch', side, name: '' } })
    }
    if (entry.ref.startsWith('refs/heads/')) {
      const branch = entry.ref.slice('refs/heads/'.length)
      for (const { side, target } of targets) {
        choices.push({ description, target, branch, query: { ...selection, action: 'moveBranch', side } })
      }
    }
  } else if (entry.parents.length) {
    const single = entry.parents.length === 1
    if (entry.current && single) {
      choices.push({ description, query: { ...selection, action: 'undo' } })
      choices.push({ description, query: { ...selection, action: 'redo' } })
    }
    if (single) choices.push({ description, query: { ...selection, action: 'revert' } })
    if (!entry.current) choices.push({ description, query: { ...selection, action: 'restore' } })
  }
  return choices
}

export function OperationActions({ focus, point, writable, onClose, onView, onCopy, onRecover, t }: {
  focus: OperationFocus
  point: MenuPoint
  writable: boolean
  onClose: (restore: boolean) => void
  onView: (focus: OperationFocus) => void
  onCopy: (text: string) => void
  onRecover: (request: RecoveryRequest) => void
  t: Translate
}) {
  const { entry } = focus
  const choices = writable ? recoveries(focus) : []
  const identity = entry.kind === 'git' ? entry.selector : entry.id
  const item = { type: 'button', role: 'menuitem', tabIndex: -1, 'data-ops-item': '', className: 'vcs-menu-item vcs-ref-ops-item' } as const
  return (
    <PointMenu point={point} estimate={{ width: 280, height: 320 }} label={t('operations.actions')}
      kind="operation" onClose={onClose}>
      <div className="vcs-ref-ops-title"><span className="vcs-ref-ops-name">{entry.selector ?? entry.id.slice(0, 12)}</span></div>
      {viewsFor(entry).map(view => (
        <button key={view} {...item} data-view={view} onClick={() => onView({ ...focus, view })}>{viewLabel(view, t)}</button>
      ))}
      <div className="vcs-ref-ops-sep" />
      <button {...item} data-copy="id" onClick={() => { onClose(true); onCopy(identity) }}>
        <CopyIcon />{entry.kind === 'git' ? t('operations.copySelector') : t('operations.copyId')}
      </button>
      <button {...item} data-copy="description" onClick={() => { onClose(true); onCopy(isRootOperation(entry) ? t('operations.root') : entry.description) }}>
        <CopyIcon />{t('operations.copyDescription')}
      </button>
      {choices.length > 0 && <div className="vcs-ref-ops-sep" />}
      {choices.map(request => {
        const { query, target } = request
        const side = 'side' in query ? query.side : undefined
        return (
          <button key={`${query.action}-${side}`} {...item} data-recovery={query.action} data-side={side}
            onClick={() => onRecover(request)}>
            <span className="vcs-menu-item-name">{t(`recovery.${query.action}`)}{side && ` · ${viewLabel(side, t)}`}</span>
            {target && <code>{shortSha(target)}</code>}
          </button>
        )
      })}
    </PointMenu>
  )
}

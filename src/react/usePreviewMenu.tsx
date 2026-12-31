import { useState, type KeyboardEvent, type MouseEvent } from 'react'
import { anchorMenuPoint, isContextMenuKey } from './keys.js'
import { PointMenu, type MenuPoint } from './PointMenu.jsx'
import { shortSha } from './format.js'
import type { Translate } from './translate.js'
import { CopyIcon, OpenRepositoryIcon } from './ui.jsx'

interface Preview {
  sha: string
  changeId?: string
  locate: () => void
  point: MenuPoint
  returnTo: HTMLElement
}

/** Preview rows can identify a revision but do not own a writable checkout. */
export function usePreviewMenu(t: Translate, onCopy: (text: string) => void) {
  const [target, setTarget] = useState<Preview | null>(null)
  function close(restore: boolean) {
    setTarget(null)
    if (restore) target?.returnTo.focus({ preventScroll: true })
  }
  function handlers(commit: { sha: string; changeId?: string }, locate: () => void) {
    function open({ clientX: x, clientY: y }: { clientX: number; clientY: number }, returnTo: HTMLElement) {
      setTarget({ sha: commit.sha, changeId: commit.changeId, point: { x, y }, returnTo, locate })
    }
    return {
      onContextMenu(event: MouseEvent<HTMLElement>) {
        event.preventDefault()
        event.stopPropagation()
        open(event, event.currentTarget)
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (!isContextMenuKey(event)) return
        event.preventDefault()
        event.stopPropagation()
        open(anchorMenuPoint(event.currentTarget), event.target as HTMLElement)
      },
    }
  }
  const item = { type: 'button', role: 'menuitem', tabIndex: -1, 'data-ops-item': '', className: 'vcs-menu-item vcs-ref-ops-item' } as const
  function copy(text: string) {
    close(true)
    onCopy(text)
  }
  const change = target?.changeId
  const menu = target && (
    <PointMenu point={target.point} estimate={{ width: 260, height: 156 }} label={shortSha(target.sha)} kind="preview" onClose={close}>
      <div className="vcs-ref-ops-title"><span className="vcs-ref-ops-name">{shortSha(target.sha)}</span></div>
      <button {...item} data-preview="locate" onClick={() => { close(false); target.locate() }}>
        <OpenRepositoryIcon />{t('tile.openTimeline')}
      </button>
      <button {...item} data-preview="sha" onClick={() => copy(target.sha)}>
        <CopyIcon />{t('commit.copySha')}
      </button>
      {change && <button {...item} data-preview="change" onClick={() => copy(change)}>
        <CopyIcon />{t('commit.copyChangeId')}
      </button>}
    </PointMenu>
  )
  return { handlers, menu }
}

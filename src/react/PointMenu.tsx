/**
 * A menu that opens at a point, delegated to `@miorin/workbench-ui/menu`.
 */

import { PointMenu as BasePointMenu } from '@miorin/workbench-ui/menu'
import type { MenuPoint, MenuSize } from '@miorin/workbench-ui/menu'
import { createElement as h } from 'react'
import type { ReactNode } from 'react'

export type { MenuPoint }

export interface PointMenuProps {
  point: MenuPoint
  estimate: MenuSize
  label: string
  kind: string
  onClose: (restoreFocus: boolean) => void
  children: ReactNode
}

/** Render the open point-anchored action menu inside `.vcs-root`. */
export function PointMenu({ point, estimate, label, kind, onClose, children }: PointMenuProps) {
  return h(BasePointMenu, {
    point,
    estimate,
    label,
    kind,
    className: 'vcs-ref-ops',
    itemSelector: '[data-ops-item]',
    scrollBoundarySelector: '.vcs-root',
    onClose,
    children,
  })
}

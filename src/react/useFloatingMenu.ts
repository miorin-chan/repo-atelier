/**
 * Shared floating-menu dismissal, blur-exit, and roving keyboard navigation
 * delegated to `@miorin/workbench-ui/menu` with the `.vcs-root` scroll boundary.
 */

import { menuPosition, useFloatingMenu as baseUseFloatingMenu } from '@miorin/workbench-ui/menu'
import type { FloatingMenuHandlers, FloatingMenuOptions, MenuPosition } from '@miorin/workbench-ui/menu'

export { menuPosition }
export type { FloatingMenuHandlers, FloatingMenuOptions, MenuPosition }

/**
 * Manage outside-click/resize/panel-scroll dismissal, Tab blur exit, and
 * roving keyboard navigation for one floating menu inside `.vcs-root`.
 */
export function useFloatingMenu(options: FloatingMenuOptions): FloatingMenuHandlers {
  return baseUseFloatingMenu({
    ...options,
    scrollBoundarySelector: options.scrollBoundarySelector ?? '.vcs-root',
  })
}

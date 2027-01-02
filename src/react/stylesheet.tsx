/**
 * The panel's stylesheet text.
 *
 * `scripts/build.mts` emits each stylesheet as `dist/react/*.css.js`
 * default-exporting its minified stylesheet text, so Node and browser callers can load it
 * without a CSS loader.
 */

import { diffStyles } from '@miorin/workbench-ui/diff'
import { workspaceRepositoriesStyles } from '@miorin/workspace-repositories/react'
import headerAndMenusStyles from './styles/header-and-menus.css'
import dialogsStyles from './styles/dialogs.css'
import columnsAndOperationsStyles from './styles/columns-and-operations.css'
import timelineStyles from './styles/timeline.css'
import changeTreeStyles from './styles/change-tree.css'
import fileLayerStyles from './styles/file-layer.css'
import controlsAndStatesStyles from './styles/controls-and-states.css'
import overviewStyles from './styles/overview.css'
import diffStagingStyles from './diff/staging.css'
import graphStyles from './history/graph.css'
import browserStyles from './RefBrowser.css'
import operationStyles from './RefOperationDialog.css'
import { ATELIER_TOKEN_PREFIX, normalizeTokenPrefix, withTokenPrefix } from './theme.js'

/** The panel's stylesheet, with token references under `prefix`. */
export function atelierStyles(prefix: string = ATELIER_TOKEN_PREFIX): string {
  const normalized = normalizeTokenPrefix(prefix)
  const panel = [
    headerAndMenusStyles,
    dialogsStyles,
    columnsAndOperationsStyles,
    timelineStyles,
    changeTreeStyles,
    fileLayerStyles,
    controlsAndStatesStyles,
    overviewStyles,
    diffStyles(normalized, 'vcs-diff'),
    diffStagingStyles,
    graphStyles,
    browserStyles,
    operationStyles,
  ].join('\n')
  return `${workspaceRepositoriesStyles(normalized)}\n${withTokenPrefix(panel, normalized)}`
}

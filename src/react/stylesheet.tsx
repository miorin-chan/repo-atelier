/**
 * The panel's stylesheet text.
 *
 * `scripts/build.mts` emits each stylesheet as `dist/react/*.css.js`
 * default-exporting its source text, so Node and browser callers can load it
 * without a CSS loader.
 */

import { workspaceRepositoriesStyles } from '@miorin/workspace-repositories/react'
import shellStyles from './styles.css'
import diffStyles from './diff/FileDiff.css'
import graphStyles from './history/graph.css'
import browserStyles from './RefBrowser.css'
import operationStyles from './RefOperationDialog.css'
import { ATELIER_TOKEN_PREFIX, normalizeTokenPrefix, withTokenPrefix } from './theme.js'

/** The panel's stylesheet, with token references under `prefix`. */
export function atelierStyles(prefix: string = ATELIER_TOKEN_PREFIX): string {
  const normalized = normalizeTokenPrefix(prefix)
  const panel = [shellStyles, diffStyles, graphStyles, browserStyles, operationStyles].join('\n')
  return `${workspaceRepositoriesStyles(normalized)}\n${withTokenPrefix(panel, normalized)}`
}

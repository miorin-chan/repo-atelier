/**
 * The panel's stylesheet text.
 *
 * Kept out of the Node-loadable `.ts` mirror because it imports the
 * stylesheets as text, which only the bundler resolves.
 */

import { workspaceRepositoriesStyles } from '@miorin/workspace-repositories/react'
import shellStyles from './styles.css'
import diffStyles from './diff/FileDiff.css'
import graphStyles from './history/graph.css'
import { ATELIER_TOKEN_PREFIX, withTokenPrefix } from './theme.js'

/** The panel's stylesheet, with token references under `prefix`. */
export function atelierStyles(prefix: string = ATELIER_TOKEN_PREFIX): string {
  return `${workspaceRepositoriesStyles(prefix)}\n${withTokenPrefix(`${shellStyles}\n${diffStyles}\n${graphStyles}`, prefix)}`
}

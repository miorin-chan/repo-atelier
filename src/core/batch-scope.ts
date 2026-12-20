/**
 * The batch sync's repository scope: every repository, or those one overview
 * rule keeps. Shared by the workspace configuration and the panel so both
 * validate and order the same three scopes.
 */

/** Which repositories a batch reaches: all of them, or those one rule keeps. */
export type BatchScope = 'all' | 'active' | 'clean'

/** The scopes in the order the scope toggle steps through them: all, then each rule. */
export const BATCH_SCOPES: readonly BatchScope[] = Object.freeze(['all', 'active', 'clean'])

/** Whether a stored value names a batch scope. */
export function isBatchScope(value: unknown): value is BatchScope {
  return (BATCH_SCOPES as readonly unknown[]).includes(value)
}

/** The scope one click on the toggle switches to: the next one, then all again. */
export function nextBatchScope(scope: BatchScope): BatchScope {
  return BATCH_SCOPES[(BATCH_SCOPES.indexOf(scope) + 1) % BATCH_SCOPES.length]
}

/** Feedback and formatting helpers for Jujutsu write-protection refusals. */
import type { ApiFailure } from './api.js'
import { errorMessage } from './format.js'
import type { Translate } from './translate.js'

/** Format a list of workspace or ref names using the active locale's list rules. */
export function formatWorkspaceList(names: Iterable<string>, locale?: string): string {
  return new Intl.ListFormat(locale).format(names)
}

export function refusedInspection(error: ApiFailure): boolean {
  return error.code === 'worktree-dirty' || error.code === 'worktree-stale' || error.code === 'worktree-protected'
    || error.code === 'diverged'
}

export function uncertainWrite(error: ApiFailure): boolean {
  return error.code === 'worktree-partial' || error.code === 'network' || error.code === 'timeout' || error.code === 'internal'
}

export function retiredWrite(error: ApiFailure | null): boolean {
  return !!error && (error.snapshotRecorded === true || refusedInspection(error) || uncertainWrite(error))
}

export function withSnapshot(t: Translate, error: ApiFailure | null, message: string): string {
  return error?.snapshotRecorded === true ? `${t('change.snapshotRecorded')} ${message}` : message
}

/** Shared refusal text for protected workspace lists, falling back to `change.unsafe`. */
export function sharedWorkspaceRefusal(
  t: Translate,
  key: string,
  names: readonly string[] | undefined,
  locale?: string,
): string {
  return names !== undefined && names.length > 0
    ? t(key, { names: formatWorkspaceList(names, locale) })
    : t('change.unsafe')
}

/** Map common Jujutsu inspection/write refusal codes shared across dialogs. */
export function commonJujutsuFailure(
  t: Translate,
  error: ApiFailure,
  protectedKey: string,
  locale?: string,
): string | null {
  switch (error.code) {
    case 'worktree-dirty': return t('revision.blocked.gitIndex')
    case 'diverged': return t('snapshot.diverged')
    case 'worktree-protected': return sharedWorkspaceRefusal(t, protectedKey, error.affectedWorkspaces, locale)
    case 'busy': return t('error.busy')
    default: return null
  }
}

/** A checkout may also contain unrecorded or ignored files, independently of its Git index. */
export function checkoutFailure(t: Translate, error: ApiFailure): string {
  const message = error.code === 'worktree-dirty' ? t('change.checkoutDirty')
    : uncertainWrite(error) ? t('change.checkoutUnknown') : errorMessage(t, error)
  return withSnapshot(t, error, message)
}

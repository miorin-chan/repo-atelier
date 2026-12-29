/** Feedback for Jujutsu writes that may have recorded the working copy before stopping. */
import type { ApiFailure } from './api.js'
import { errorMessage } from './format.js'
import type { Translate } from './translate.js'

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

/** A checkout may also contain unrecorded or ignored files, independently of its Git index. */
export function checkoutFailure(t: Translate, error: ApiFailure): string {
  const message = error.code === 'worktree-dirty' ? t('change.checkoutDirty')
    : uncertainWrite(error) ? t('change.checkoutUnknown') : errorMessage(t, error)
  return withSnapshot(t, error, message)
}

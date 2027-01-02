/**
 * Pure staging state derivation for change-tree rows.
 */

import type { DiffTarget, StageRequest } from '../api.js'
import type { Translate } from '../translate.js'
import { diffTargets } from './detail.js'
import { counterpartKey, isStageable, mergedStageState, STAGE, stageFiles, UNSTAGE } from './stage.js'
import type { StageDirection } from './stage.js'
import type { NavRow } from './tree.js'

/** What one row's staging controls would write, or why they cannot. */
export interface RowStaging {
  merged: boolean
  mixed?: boolean
  conflict?: boolean
  state?: boolean | 'mixed'
  label: string
  unstaging: boolean
  stage?: () => Promise<boolean>
  unstage?: () => Promise<boolean>
  stagedWrite?: () => Promise<boolean>
  primaryWrite?: () => Promise<boolean>
  disabled: boolean
}

export interface RowStagingParams {
  gutter: boolean
  rev: string | null
  onStage: unknown
  partiallyStaged?: ReadonlySet<string>
  stageDisabled: boolean
  t: Translate
  runStage: (
    key: string,
    target: StageRequest,
    alternate: string | undefined,
    options?: { focusRow?: boolean },
  ) => Promise<boolean>
}

/**
 * Derive one row's staging actions, label, and disabled state.
 * Separate groups give each row one direction; merged rows have both.
 */
export function buildRowStaging(row: NavRow, params: RowStagingParams): RowStaging | null {
  const { gutter, rev, onStage, partiallyStaged, stageDisabled, t, runStage } = params
  if (!gutter) return null
  const merged = row.group === 'merged'
  if (row.kind === 'file') {
    const targets = diffTargets(row.group, row.entry, rev)
    const stagedTarget = targets.find(target => target.scope === 'staged')
    const unstagedTarget = targets.find(target => target.scope !== 'staged')
    const primary = unstagedTarget ?? stagedTarget
    const mixed = row.entry.partiallyStaged === true || partiallyStaged?.has(row.entry.path) === true
    const unstaging = primary!.scope === 'staged' && (!merged || !mixed)
    const conflict = !isStageable(row.entry)
    const writable = onStage !== undefined && !conflict
    const alternate = merged ? undefined : counterpartKey(row.key)
    const isStagingTarget = (target: DiffTarget | undefined): target is DiffTarget & { scope: 'staged' | 'unstaged' | 'untracked' } => (
      target !== undefined && (target.scope === 'staged' || target.scope === 'unstaged' || target.scope === 'untracked')
    )
    const write = (target: DiffTarget | undefined) => (writable && isStagingTarget(target)
      ? () => runStage(row.key, target, alternate, { focusRow: true })
      : undefined)
    const label = t(mixed
      ? (unstaging ? 'stage.unstageAllFileChanges' : 'stage.stageRemainingFileChanges')
      : (unstaging ? 'stage.unstageFile' : 'stage.stageFile'))
    return {
      merged,
      mixed,
      conflict,
      label: `${label} · ${row.entry.path}`,
      unstaging,
      stagedWrite: write(stagedTarget),
      primaryWrite: write(primary),
      stage: merged ? write(unstagedTarget) : (unstaging ? undefined : write(primary)),
      unstage: merged ? write(stagedTarget) : (unstaging ? write(primary) : undefined),
      disabled: stageDisabled || !writable || (merged && mixed && unstagedTarget === undefined),
    }
  }
  if (row.kind !== 'dir' && row.kind !== 'group') return null
  const entries = row.entries ?? []
  const write = (direction: StageDirection) => {
    const files = stageFiles(row.group, entries, direction)
    if (onStage === undefined || files.length === 0) return undefined
    const scope = direction === STAGE ? 'unstaged' : 'staged'
    return () => runStage(row.key, { scope, files }, merged ? undefined : counterpartKey(row.key), { focusRow: true })
  }
  const stage = write(STAGE)
  const unstage = write(UNSTAGE)
  const state = merged ? mergedStageState(entries) : undefined
  const unstaging = merged ? state === true : row.group === 'staged'
  const key = row.kind === 'group'
    ? (unstaging ? 'stage.unstageAll' : 'stage.stageAll')
    : (unstaging ? 'stage.unstageFolder' : 'stage.stageFolder')
  const target = row.kind === 'group' ? '' : ` · ${row.path}`
  return {
    merged,
    state,
    unstaging,
    stage,
    unstage,
    label: `${t(key)}${target}`,
    disabled: stageDisabled || (unstaging ? unstage : stage) === undefined,
  }
}

/** The keys a row's staging answers to, for assistive technology. */
export function stageKeys(staging: RowStaging | null): string | undefined {
  return [staging?.stage === undefined ? null : 's', staging?.unstage === undefined ? null : 'u']
    .filter(key => key !== null).join(' ') || undefined
}

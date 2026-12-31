/**
 * How a timeline and its diffs are drawn, and the Render menu that sets it.
 *
 * The preferences hold for all steps, so the menu stands in the header above
 * the timeline, where the file layer has its own. A change goes through the
 * open step, which keeps the line being read in place.
 */

import type { RefObject } from 'react'
import type { PanelState } from '../state.js'
import type { Translate } from '../translate.js'
import type { DetailPaneControl } from './DetailPane.jsx'
import { RenderMenu } from './RenderMenu.jsx'

/** The preferences that every diff follows. */
export type DiffDisplay = Pick<PanelState, 'split' | 'wrap' | 'diffStyle' | 'cursorInView' | 'wholeFile'>

export interface DiffRenderMenuProps {
  display: DiffDisplay
  onDisplay: (patch: Partial<DiffDisplay>) => void
  /** Whether staged and unstaged changes show as one; absent where nothing is staged. */
  staging?: { merged: boolean; onMerged: (merged: boolean) => void } | undefined
  /** Whether authors show with their pictures from the web; absent where the host cannot look them up. */
  pictures?: { on: boolean; onToggle: () => void } | undefined
  /** Whether the backend can read whole files. */
  canWhole: boolean
  /** Whether the step last read is wide enough for a side-by-side diff. */
  splitFits: boolean
  /** The open step, while there is one. */
  step: RefObject<DetailPaneControl | null>
  t: Translate
}

export function DiffRenderMenu({ display, onDisplay, staging, pictures, canWhole, splitFits, step, t }: DiffRenderMenuProps) {
  const { split, wrap, diffStyle, cursorInView, wholeFile } = display
  /** Apply a change that moves lines, around the line being read. */
  const reflow = (patch: Partial<DiffDisplay>) => {
    const apply = () => { onDisplay(patch) }
    if (step.current === null) apply()
    else step.current.preserveLine(apply)
  }
  return (
    <RenderMenu
      t={t}
      options={[
        ...staging === undefined ? [] : [{
          id: 'staging' as const, label: t('changes.mergeStaging'), checked: staging.merged,
          // An open working tree carries its folds and its place into the other layout.
          onToggle: () => { if (step.current?.toggleStageLayout() !== true) staging.onMerged(!staging.merged) },
        }],
        ...canWhole
          ? [{ id: 'whole' as const, label: t('diff.wholeAria'), checked: wholeFile, onToggle: () => { reflow({ wholeFile: !wholeFile }) } }]
          : [],
        {
          id: 'split', label: t('diff.splitAria'), checked: split,
          // Too narrow for a side-by-side comparison, the option says what holds it back.
          description: splitFits ? undefined : `${t(split ? 'diff.splitNarrowOff' : 'diff.splitNarrowOn')} ${t('diff.splitNarrow')}`,
          onToggle: () => { onDisplay({ split: !split }) },
        },
        { id: 'wrap', label: t('diff.wrapAria'), checked: wrap, onToggle: () => { onDisplay({ wrap: !wrap }) } },
        {
          id: 'cursor', label: t('diff.cursorInViewAria'), checked: cursorInView,
          onToggle: () => { onDisplay({ cursorInView: !cursorInView }) },
        },
        ...pictures === undefined ? [] : [{
          id: 'pictures' as const, label: t('timeline.pictures'), notice: t('timeline.picturesNotice'), checked: pictures.on, onToggle: pictures.onToggle,
        }],
      ]}
      rewritten={{
        diffStyle, sideBySide: split && splitFits,
        onDiffStyle: style => { if (style !== diffStyle) reflow({ diffStyle: style }) },
      }}
    />
  )
}

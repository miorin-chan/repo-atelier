/**
 * VCS-aware `FileDiff` adapter layering Git line/hunk staging on top of
 * `@miorin/workbench-ui/diff`.
 *
 * Written without JSX syntax so `node --test` can import exported pure helpers
 * directly with a minimal `'react'` stub.
 */

import {
  FileDiff as BaseFileDiff,
  hunkRows,
  isOneSided,
  isValidDiff,
  MAX_RENDERED_LINES,
  renderedHunks,
  splitRows,
} from '@miorin/workbench-ui/diff'
import type {
  ContextBlock,
  DiffContext,
  DiffStyle,
  FileNotice,
  HunkRow,
  RenderSide,
  SplitCell,
  SplitRow,
  SplitRowKind,
  UnifiedRow,
} from '@miorin/workbench-ui/diff'
import { createElement as h } from 'react'
import { formatPlural } from '../format.js'
import type { Translate } from '../translate.js'
import { sameOriginSide, unifiedRows, useDiffLineSelection } from './useDiffLineSelection.js'
import type {
  DiffSide,
  HunkHandler,
  InteractionChange,
  LineCommands,
  LineDirection,
  LineOrigin,
  LineRangeChange,
  LineRangeEvent,
  LineRef,
  RegisterHunks,
  RegisterLines,
  RegisterSelectionClear,
  RowSpan,
  SelectionScope,
  SpanSide,
  StageLines,
  StageMeta,
  StageScope,
  StageSource,
  StageTarget,
  VcsHunk,
  VcsTextDiff,
} from './useDiffLineSelection.js'

export {
  hunkRows,
  isOneSided,
  isValidDiff,
  MAX_RENDERED_LINES,
  renderedHunks,
  splitRows,
  unifiedRows,
}
export type {
  ContextBlock,
  DiffContext,
  DiffSide,
  DiffStyle,
  HunkHandler,
  HunkRow,
  InteractionChange,
  LineCommands,
  LineDirection,
  LineOrigin,
  LineRangeChange,
  LineRangeEvent,
  LineRef,
  RegisterHunks,
  RegisterLines,
  RegisterSelectionClear,
  RenderSide,
  RowSpan,
  SelectionScope,
  SpanSide,
  SplitCell,
  SplitRow,
  SplitRowKind,
  StageLines,
  StageMeta,
  StageScope,
  StageSource,
  StageTarget,
  UnifiedRow,
  VcsHunk,
  VcsTextDiff,
}

export type VcsFileNotice = FileNotice
export type VcsFileDiff = VcsTextDiff | VcsFileNotice
export type FileDiffState = 'loading' | 'missing' | 'error' | VcsFileDiff | undefined

export interface FileDiffProps {
  state: FileDiffState
  split: boolean
  wrap: boolean
  diffStyle: DiffStyle
  retry: () => void
  onStageLines?: StageLines | undefined
  stageScope?: StageScope | undefined
  stageDisabled?: boolean
  stageSources?: Partial<Record<DiffSide, StageSource>> | undefined
  showStageState?: boolean
  onRegisterHunks?: RegisterHunks | undefined
  onRegisterSelectionClear?: RegisterSelectionClear | undefined
  onRegisterLines?: RegisterLines | undefined
  onLineRange?: LineRangeChange | undefined
  onInteractionChange?: InteractionChange | undefined
  selectionScope?: SelectionScope
  context?: DiffContext | undefined
  t: Translate
  locale?: string
}

function TextDiffAdapter({
  diff,
  split,
  wrap,
  diffStyle,
  onStageLines,
  stageScope,
  stageDisabled,
  stageSources,
  showStageState,
  onRegisterHunks,
  onRegisterSelectionClear,
  onRegisterLines,
  onLineRange,
  onInteractionChange,
  selectionScope,
  context,
  t,
  locale,
}: Omit<FileDiffProps, 'state' | 'retry'> & { diff: VcsTextDiff }) {
  const staging = useDiffLineSelection({
    diff,
    split,
    wrap,
    diffStyle,
    onStageLines,
    stageScope,
    stageDisabled,
    stageSources,
    showStageState,
    onRegisterHunks,
    onRegisterSelectionClear,
    onRegisterLines,
    onLineRange,
    onInteractionChange,
    selectionScope,
    t,
    locale,
  })
  return h(BaseFileDiff<VcsHunk>, {
    state: diff,
    split,
    wrap,
    diffStyle,
    retry: () => {},
    context,
    t,
    formatPlural: (key, count) => formatPlural(t, key, count, locale),
    classPrefix: 'vcs-diff',
    skeletonPrefix: 'vcs',
    tipAttribute: 'data-vcs-tip',
    formatHunkHeader: (hunk, range) => (hunk.side === undefined ? range : `${t(`changes.${hunk.side}`)}  ${range}`),
    mayPairRewrite: sameOriginSide,
    ...staging,
  })
}

/**
 * Render a VCS file comparison with staging controls layered on top of
 * `@miorin/workbench-ui/diff`.
 */
export function FileDiff(props: FileDiffProps) {
  const { state, split, wrap, diffStyle, retry, t, locale } = props
  if (state !== undefined && state !== 'loading' && state !== 'missing' && state !== 'error' && isValidDiff(state) && state.kind === 'text') {
    return h(TextDiffAdapter, { ...props, diff: state })
  }
  return h(BaseFileDiff<VcsHunk>, {
    state,
    split,
    wrap,
    diffStyle,
    retry,
    t,
    formatPlural: (key, count) => formatPlural(t, key, count, locale),
    classPrefix: 'vcs-diff',
    skeletonPrefix: 'vcs',
    tipAttribute: 'data-vcs-tip',
  })
}

export default FileDiff

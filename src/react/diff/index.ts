/**
 * Public VCS diff subpath (`@miorin/repo-atelier/react/diff`).
 */

export * from './FileDiff.js'
export { default } from './FileDiff.js'
export { mergeDiffs } from './merge.js'
export {
  compareLine,
  CONTEXT_FILES_MAX,
  CONTEXT_RANGES_MAX,
  CONTEXT_STEP,
  diffGaps,
  DIFF_STYLES,
  expandRange,
  isDiffStyle,
  isLocalChange,
  knownLineCount,
  lastHunkLine,
  layoutGaps,
  LOCAL_KEPT_MIN,
  LOCAL_PLACES_MAX,
  normalizeRanges,
  pairRewrites,
  pieceActions,
  rangeLines,
  sameContent,
  sliceSpans,
  textLines,
  wholeFileRanges,
  withContext,
} from '@miorin/workbench-ui/diff'
export type { Gap, GapPiece, HunkSpan, InlineSegment, LineComparison, LineRange, PieceActions, Rewrite } from '@miorin/workbench-ui/diff'

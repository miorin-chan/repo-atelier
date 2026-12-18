/**
 * How one changed file's card reads: what the step changed, or the file's
 * whole text at this version with the changed lines marked. The choice
 * belongs to the card, so it sits in the card head; `f` makes the same choice
 * for the file under the cursor.
 */

import type { Translate } from '../translate.js'
import { Tooltip } from '../primitives.js'

export type FileReading = 'diff' | 'source'

export interface ReadingToggleProps {
  reading: FileReading
  onChoose: (reading: FileReading) => void
  t: Translate
}

const READINGS: ReadonlyArray<{ value: FileReading, label: string, hint: string }> = [
  { value: 'diff', label: 'diff.readDiff', hint: 'diff.readDiffHint' },
  { value: 'source', label: 'diff.readSource', hint: 'diff.readSourceHint' },
]

export function ReadingToggle({ reading, onChoose, t }: ReadingToggleProps) {
  return (
    <div className="vcs-reading-toggle" role="radiogroup" aria-label={t('diff.reading')}>
      {READINGS.map(entry => {
        const checked = entry.value === reading
        return (
          <Tooltip key={entry.value} label={t(entry.hint)} side="top" delayMs={350} maxWidth={320}>
            <button
              type="button"
              role="radio"
              className="vcs-reading-option"
              data-reading={entry.value}
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              onClick={() => { if (!checked) onChoose(entry.value) }}
            >
              {t(entry.label)}
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}

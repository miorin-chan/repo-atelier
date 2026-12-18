/**
 * The followed file, named in the tree's scope row. The tree keeps that file
 * open on every node, and this chip keeps the follow in sight while its card
 * is scrolled away: its name returns to the card, and its close button stops
 * following.
 */

import type { Translate } from '../translate.js'
import { splitPath } from '../format.js'
import { Tooltip } from '../primitives.js'
import { IconButton, PinIcon, RemoveIcon } from '../ui.jsx'

export interface FollowChipProps {
  path: string
  onJump: () => void
  onStop: () => void
  t: Translate
}

export function FollowChip({ path, onJump, onStop, t }: FollowChipProps) {
  return (
    <span className="vcs-follow-chip">
      <Tooltip label={t('follow.jump', { path })} side="bottom" delayMs={300} maxWidth={420}>
        <button type="button" className="vcs-follow-chip-name" onClick={onJump}>
          <PinIcon />
          <span>{t('follow.chip', { name: splitPath(path).base })}</span>
        </button>
      </Tooltip>
      <IconButton className="vcs-follow-chip-stop" label={t('follow.stop')} tooltipSide="bottom" onClick={onStop}>
        <RemoveIcon />
      </IconButton>
    </span>
  )
}

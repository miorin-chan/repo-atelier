/** Who wrote a commit, as initials on a color of their own. No picture is fetched: that would tell an outside service who wrote what. */

import type { CSSProperties } from 'react'
import { Tooltip } from '../primitives.js'
import { resolveColor } from './layout.js'

/** The first letters of a name's first and last words. */
export function authorInitials(name: string): string {
  const letters = name.split(/\s+/u).flatMap(word => /[\p{L}\p{N}]/u.exec(word) ?? [])
  return [letters[0] ?? '?', ...letters.length > 1 ? [letters[letters.length - 1]] : []].join('').toUpperCase()
}

/** A name keeps its color wherever it appears, whatever else is loaded. */
export function authorColor(name: string): string {
  return resolveColor([...name].reduce((hash, char) => (hash * 31 + char.codePointAt(0)!) % 9973, 7))
}

const colored = (name: string) => ({ '--vcs-avatar-color': authorColor(name) }) as CSSProperties

/** An author by the avatar alone, where another one takes over. */
export function AuthorAvatar({ name }: { name: string }) {
  return (
    <Tooltip label={name} side="top" delayMs={250}>
      <span className="vcs-avatar" role="img" aria-label={name} style={colored(name)}>{authorInitials(name)}</span>
    </Tooltip>
  )
}

/** An author in full, which introduces the avatar. */
export function AuthorName({ name }: { name: string }) {
  return (
    <span className="vcs-timeline-byline">
      <span className="vcs-avatar" aria-hidden="true" style={colored(name)}>{authorInitials(name)}</span>
      <span className="vcs-timeline-author">{name}</span>
    </span>
  )
}

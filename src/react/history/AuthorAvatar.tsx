/** Who wrote a commit: their picture where the reader allowed looking it up, or their initials on a color of their own. */

import { useState } from 'react'
import type { CSSProperties } from 'react'
import { Tooltip } from '../primitives.js'
import { useAuthorPicture } from './author-pictures.js'
import type { AuthoredCommit } from './author-pictures.js'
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

interface AuthorProps {
  name: string
  /** The commit to look the author up by, or null while pictures are off. */
  commit: AuthoredCommit | null
}

/** The picture or the initials; `label` names the author where nothing beside it does. */
function Face({ name, commit, label }: AuthorProps & { label?: string }) {
  const picture = useAuthorPicture(name, commit)
  const [broken, setBroken] = useState<string | null>(null)
  const naming = label === undefined ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label }
  return picture !== null && picture !== broken ? (
    <span className="vcs-avatar" data-picture="" {...naming}>
      <img src={picture} alt="" draggable={false} onError={() => { setBroken(picture) }} />
    </span>
  ) : (
    <span className="vcs-avatar" style={{ '--vcs-avatar-color': authorColor(name) } as CSSProperties} {...naming}>{authorInitials(name)}</span>
  )
}

/** An author by the avatar alone, where another one takes over. */
export function AuthorAvatar({ name, commit }: AuthorProps) {
  return (
    <Tooltip label={name} side="top" delayMs={250}>
      <span className="vcs-avatar-frame"><Face name={name} commit={commit} label={name} /></span>
    </Tooltip>
  )
}

/** An author in full, which introduces the avatar. */
export function AuthorName({ name, commit }: AuthorProps) {
  return (
    <span className="vcs-timeline-byline">
      <Face name={name} commit={commit} />
      <span className="vcs-timeline-author">{name}</span>
    </span>
  )
}
